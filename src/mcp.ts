// Stateless MCP server (Streamable HTTP, JSON responses). Tools come from the
// operations table, filtered to what the caller's role may use.
import { HttpError } from './auth';
import { type Ctx, operationsFor, runOperation } from './operations';

/** Protocol versions this server speaks, newest first. */
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

type Rpc = { jsonrpc: '2.0'; id?: string | number; method: string; params?: any };

const INSTRUCTIONS =
  'postizEZ schedules and publishes social posts. Start with get_status. Account ids come from list_accounts. Times are ISO 8601 UTC. ' +
  'Instagram posts need media (upload_media first). After publishing, check list_posts {status:"failed"}.';

export async function handleMcp(req: Request, ctx: Ctx): Promise<Response> {
  if (req.method !== 'POST') return new Response('MCP endpoint: POST JSON-RPC', { status: 405, headers: { Allow: 'POST' } });
  const body = (await req.json().catch(() => null)) as Rpc | Rpc[] | null;
  if (!body || typeof body !== 'object') return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }, { status: 400 });
  const batch = Array.isArray(body) ? body : [body];
  const out = (await Promise.all(batch.map((m) => handle(m, ctx)))).filter(Boolean);
  if (!out.length) return new Response(null, { status: 202 });
  return Response.json(Array.isArray(body) ? out : out[0]);
}

async function handle(m: Rpc, ctx: Ctx) {
  if (m.id === undefined) return null; // notification
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id: m.id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: m.id, error: { code, message } });
  switch (m.method) {
    case 'initialize':
      return ok({
        protocolVersion: VERSIONS.includes(m.params?.protocolVersion) ? m.params.protocolVersion : VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'postizEZ', version: ctx.version },
        instructions: INSTRUCTIONS,
      });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({
        tools: operationsFor(ctx.who).map((o) => ({
          name: o.tool,
          description: o.description,
          inputSchema: { type: 'object', properties: o.input || {}, required: o.required || [] },
          annotations: {
            readOnlyHint: o.perm === 'read',
            destructiveHint: o.perm === 'publish' || ['revoke_client_token', 'cancel_post', 'disconnect_account'].includes(o.tool),
            openWorldHint: o.perm === 'publish',
          },
        })),
      });
    case 'tools/call': {
      try {
        const result = await runOperation(ctx, m.params?.name, m.params?.arguments);
        return ok({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result });
      } catch (err: any) {
        if (err instanceof HttpError && err.status === 404 && /unknown operation/.test(err.message)) return fail(-32602, err.message);
        return ok({ content: [{ type: 'text', text: String(err?.message || err) }], isError: true });
      }
    }
    default:
      return fail(-32601, `method not found: ${m.method}`);
  }
}
