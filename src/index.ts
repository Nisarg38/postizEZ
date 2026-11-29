// Worker entry: HTTP routes and the cron.
//
// Public:        /health, /llms.txt, /media/*, OAuth callbacks (authorised by
//                their single-use state), /connect/<p>?ticket= (one-time link)
// Client token:  /mcp, /api/<operation>   (Authorization: Bearer only)
//                /mcp/<token> — the same MCP server with the token in the URL, for
//                apps that only take a connector URL (Claude, ChatGPT)
//                / (dashboard)            (bearer, or the sign-in cookie)
import { COOKIE, HttpError, type Principal, authenticate, can, tokenFrom } from './auth';
import { dashboard, errorPage, login, pagePicker } from './dashboard';
import { housekeeping } from './housekeeping';
import { handleMcp } from './mcp';
import { type Ctx, MAX_UPLOAD_BYTES, MEDIA_TYPES, OPERATIONS, runOperation } from './operations';
import { PLATFORMS, SOURCE_URL } from './platforms';
import { consumeTicket, finishConnect, pickPage, startConnect } from './platforms/connect';
import { runDue } from './scheduler';
import lock from '../upstream/postiz.lock.json';
import pkg from '../package.json';

const POSTIZ = `${lock.tag} (${lock.sha.slice(0, 7)})`;

const llmsTxt = (origin: string, source: string) => `# postizEZ

Schedules and publishes social posts (Facebook, Instagram, X, Reddit) for AI agents.

- MCP endpoint (Streamable HTTP): ${origin}/mcp
- Auth: header "Authorization: Bearer <client token>" (tokens look like pez_<id>_<secret>; ask the owner's admin client for one)
- First call: get_status, then list_accounts
- HTTP API: POST ${origin}/api/<operation> with a JSON body; operations: ${Object.keys(OPERATIONS).join(', ')}
- Source code (AGPL-3.0): ${source}
`;

/** Uploaded media is served so it can't run as a page on this origin. */
const MEDIA_SAFE = new Set(Object.values(MEDIA_TYPES));
function mediaResponse(obj: R2ObjectBody) {
  const type = obj.httpMetadata?.contentType || '';
  const safe = MEDIA_SAFE.has(type);
  return new Response(obj.body, {
    headers: {
      'content-type': safe ? type : 'application/octet-stream',
      'content-disposition': safe ? 'inline' : 'attachment',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'cache-control': 'public, max-age=31536000, immutable',
      etag: obj.httpEtag,
    },
  });
}

export default {
  async fetch(req, env): Promise<Response> {
    const url = new URL(req.url);
    const origin = env.PUBLIC_URL || url.origin;
    const source = env.SOURCE_URL || SOURCE_URL;
    process.env.FRONTEND_URL = origin; // Postiz builds OAuth redirect URLs from it
    const path = url.pathname;
    const html = !path.startsWith('/api/') && !path.startsWith('/mcp');

    try {
      // ── public ──────────────────────────────────────────────────────────
      if (path === '/health') return Response.json({ ok: true, version: pkg.version, postiz: POSTIZ, source });
      if (path === '/llms.txt') return new Response(llmsTxt(origin, source), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
      if (path.startsWith('/media/') && (req.method === 'GET' || req.method === 'HEAD')) {
        const file = path.slice('/media/'.length);
        const obj = /^[\w-]+\.\w+$/.test(file) ? await env.BUCKET.get(`media/${file}`) : null;
        if (!obj) return new Response('not found', { status: 404 });
        return mediaResponse(obj);
      }
      const callback = path.match(/^\/integrations\/social\/([\w-]+)$/);
      if (callback && PLATFORMS.includes(callback[1])) {
        const r = await finishConnect(env.BUCKET, callback[1], url.searchParams);
        if ('pick' in r && r.pick) return pagePicker(r.pick.platform, r.pick.state, r.pick.pages);
        return connected(r.account?.name || callback[1]);
      }
      const connect = path.match(/^\/connect\/([\w-]+)(\/page)?$/);
      if (connect && PLATFORMS.includes(connect[1])) {
        if (connect[2] && req.method === 'POST') {
          const form = await req.formData();
          const account = await pickPage(env.BUCKET, String(form.get('state')), Number(form.get('index')));
          return connected(account.name);
        }
        const ticket = url.searchParams.get('ticket');
        if (ticket) {
          if (!(await consumeTicket(env.BUCKET, ticket, connect[1]))) return errorPage('This connect link expired or was already used. Ask for a new one.', 410);
          return startConnect(env.BUCKET, connect[1]);
        }
      }

      // ── dashboard sign-in: POST / with a client token sets a cookie ─────
      if (path === '/' && req.method === 'POST') {
        const t = String((await req.formData()).get('token') || '').trim();
        if (!(await authenticate(t, req, env))) return login('That token is not valid.');
        return new Response(null, {
          status: 303,
          headers: { location: '/', 'set-cookie': `${COOKIE}=${encodeURIComponent(t)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000` },
        });
      }
      if (path === '/logout') {
        return new Response(null, { status: 303, headers: { location: '/', 'set-cookie': `${COOKIE}=; Path=/; Max-Age=0` } });
      }

      // ── everything else needs a client token ────────────────────────────
      const urlToken = path.match(/^\/mcp\/(pez_[\w-]+)$/)?.[1];
      const who = await authenticate(urlToken ?? tokenFrom(req, { cookie: html }), req, env);
      if (!who) return html ? login() : Response.json({ error: 'unauthorized: send Authorization: Bearer <client token>' }, { status: 401 });
      const ctx: Ctx = { bucket: env.BUCKET, env, origin, who, version: pkg.version, postiz: POSTIZ };

      if (path === '/mcp' || urlToken) return handleMcp(req, ctx);

      const apiOp = path.match(/^\/api\/(\w+)$/)?.[1];
      if (apiOp && req.method === 'POST') {
        const raw = apiOp === 'uploadMedia' && !req.headers.get('content-type')?.includes('json');
        if (raw && Number(req.headers.get('content-length') || 0) > MAX_UPLOAD_BYTES) throw new HttpError(413, `the file is over ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
        const args = raw
          ? { filename: url.searchParams.get('filename') || 'file', body: await req.arrayBuffer() }
          : await req.json().catch(() => ({}));
        return Response.json(await runOperation(ctx, apiOp, args));
      }

      if (connect && PLATFORMS.includes(connect[1]) && !connect[2]) {
        if (!can(who, 'admin')) throw new HttpError(403, 'only admin clients can connect accounts');
        return startConnect(env.BUCKET, connect[1]);
      }
      if (path === '/') return dashboard(await dashboardData(ctx, who, source));
      return html ? errorPage('Not found.', 404, 'Not found') : Response.json({ error: 'not found' }, { status: 404 });
    } catch (err: any) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      return html ? errorPage(String(err?.message || err), status) : Response.json({ error: String(err?.message || err) }, { status });
    }
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        const log = await runDue(env.BUCKET, env);
        if (log.length) console.log(log.join('\n'));
        if (new Date().getUTCMinutes() === 0) console.log('housekeeping', JSON.stringify(await housekeeping(env.BUCKET, env)));
      })()
    );
  },
} satisfies ExportedHandler<Env>;

const connected = (name: string) =>
  errorPage(`Connected ${name}. You can close this tab.`, 200, 'Connected');

async function dashboardData(ctx: Ctx, who: Principal, source: string) {
  const run = (op: string, args: unknown = {}) => runOperation(ctx, op, args) as Promise<any>;
  const status = await run('status');
  const accounts = (await run('accounts')).accounts;
  const posts = async (s: string, limit: number) => (await run('list', { status: s, limit })).posts;
  return {
    origin: ctx.origin, postiz: ctx.postiz, version: ctx.version, source, who, platforms: status.platforms, accounts,
    queue: await posts('queue', 50), failed: await posts('failed', 20), done: await posts('done', 20),
    clients: can(who, 'admin') ? (await run('listClients')).clients : undefined,
  };
}
