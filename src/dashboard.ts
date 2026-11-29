// The dashboard: accounts, queue, failures, clients. Agents don't need it;
// it is for a human who wants to look.
import type { Principal } from './auth';
import type { Account, Post } from './storage';

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const CSS = `
:root{--bg:#fafaf9;--fg:#1c1917;--muted:#78716c;--card:#fff;--line:#e7e5e4;--accent:#4f46e5;--ok:#15803d;--bad:#b91c1c;--warn:#a16207}
@media (prefers-color-scheme:dark){:root{--bg:#0c0a09;--fg:#f5f5f4;--muted:#a8a29e;--card:#1c1917;--line:#292524;--accent:#818cf8;--ok:#4ade80;--bad:#f87171;--warn:#facc15}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif}
main{max-width:880px;margin:0 auto;padding:24px 16px 64px}h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 10px}
.muted{color:var(--muted)}.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px;margin:8px 0}
.row{display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap}
a.btn,button{background:var(--accent);color:#fff;border:0;border-radius:8px;padding:7px 14px;font:inherit;text-decoration:none;cursor:pointer}
input{font:inherit;padding:7px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--fg);width:100%;max-width:440px}
code,pre{font:13px ui-monospace,monospace;background:var(--line);border-radius:6px}code{padding:1px 5px}pre{padding:12px;overflow:auto;white-space:pre-wrap;word-break:break-all}
.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}img.av{width:28px;height:28px;border-radius:50%;vertical-align:middle;margin-right:8px}
.table{overflow-x:auto}table{width:100%;border-collapse:collapse;font-size:14px}td,th{text-align:left;padding:6px 8px;border-top:1px solid var(--line);vertical-align:top}
`;

export const page = (title: string, body: string, status = 200) =>
  new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style></head><body><main>${body}</main></body></html>`,
    {
      status,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'x-frame-options': 'DENY',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; form-action 'self' https:; frame-ancestors 'none'",
        'referrer-policy': 'no-referrer',
      },
    }
  );

export const login = (problem?: string) =>
  page('postizEZ', `<h1>postizEZ</h1>
  <p class="muted">Sign in with a client token (<code>pez_…</code>). Get one from your admin client: <code>postizez token create --name my-browser --role viewer</code></p>
  ${problem ? `<p class="bad">${esc(problem)}</p>` : ''}
  <form method="post" action="/"><input name="token" type="password" autocomplete="off" autofocus> <button>Sign in</button></form>`, problem ? 401 : 200);

export const errorPage = (msg: string, status = 500, title = 'Something went wrong') =>
  page(title, `<h1>${esc(title)}</h1><p class="${status < 400 ? 'ok' : 'bad'}">${esc(msg)}</p>`, status);

type Data = {
  origin: string; postiz: string; version: string; source: string; who: Principal;
  platforms: { platform: string; appConfigured: boolean; appSecrets: string[]; redirectUrl: string; accounts: number }[];
  accounts: (Omit<Account, 'token' | 'refreshToken'> & { health: string })[];
  queue: Post[]; failed: Post[]; done: Post[];
  clients?: { id: string; name: string; role: string; accounts?: string[]; allowIps?: string[]; expiresAt?: string; expired: boolean; createdBy: string }[];
};

export function dashboard(d: Data) {
  const admin = d.who.role === 'admin';
  const name = (id: string) => d.accounts.find((a) => a.id === id)?.name || id;
  const posts = (list: Post[], extra: (p: Post) => string) =>
    list.length
      ? `<div class="table"><table>${list.map((p) => `<tr><td style="white-space:nowrap">${esc(p.at.replace('T', ' ').slice(0, 16))}</td><td>${esc(name(p.account))}</td><td>${esc(p.text.slice(0, 140))}</td><td class="muted">${esc(p.createdBy || '')}</td><td>${extra(p)}</td></tr>`).join('')}</table></div>`
      : '<p class="muted">None.</p>';

  return page('postizEZ', `
  <div class="row"><div><h1>postizEZ</h1><div class="muted">Postiz ${esc(d.postiz)} · signed in as <b>${esc(d.who.name)}</b> (${esc(d.who.role)}) · <a href="/logout">sign out</a></div></div></div>

  <h2>Accounts</h2>
  ${d.accounts.map((a) => `<div class="card row"><span>${a.picture ? `<img class="av" src="${esc(a.picture)}" alt="">` : ''}<b>${esc(a.name)}</b> <span class="muted">${esc(a.platform)} · <code>${esc(a.id)}</code></span></span>${a.health === 'ok' ? '<span class="ok">connected</span>' : `<span class="bad">${esc(a.health)}</span>`}</div>`).join('') || '<p class="muted">No accounts yet.</p>'}

  ${admin ? `<h2>Platforms</h2>
  ${d.platforms.map((p) => `<div class="card"><div class="row"><b>${esc(p.platform)}</b>
    ${p.appConfigured ? `<a class="btn" href="/connect/${p.platform}">Connect ${esc(p.platform)}</a>` : `<span class="warn">set ${p.appSecrets.map((s) => `<code>${s}</code>`).join(' ')}</span>`}</div>
    <div class="muted" style="font-size:13px;margin-top:6px">Redirect URL for the developer app: <code>${esc(p.redirectUrl)}</code></div></div>`).join('')}` : ''}

  <h2>Scheduled</h2>${posts(d.queue, (p) => `<code>${esc(p.id)}</code>`)}
  <h2>Failed</h2>${posts(d.failed, (p) => `<span class="bad">${esc((p.error || '').slice(0, 200))}</span>`)}
  <h2>Recently published</h2>${posts(d.done, (p) => (p.deletedAt ? '<span class="muted">deleted</span>' : p.result?.url ? `<a href="${esc(p.result.url)}" target="_blank" rel="noopener">open</a>` : ''))}

  ${d.clients ? `<h2>Clients</h2><div class="table"><table><tr><th>Name</th><th>Role</th><th>Limits</th><th>Expires</th><th>Issued by</th></tr>
  ${d.clients.map((c) => `<tr><td><b>${esc(c.name)}</b> <span class="muted">${esc(c.id)}</span></td><td>${esc(c.role)}</td>
    <td class="muted">${[c.accounts ? `accounts: ${c.accounts.join(', ')}` : '', c.allowIps ? `IPs: ${c.allowIps.join(', ')}` : ''].filter(Boolean).map(esc).join('<br>') || 'none'}</td>
    <td class="${c.expired ? 'bad' : 'muted'}">${c.expiresAt ? esc(c.expiresAt.replace('T', ' ').slice(0, 16)) : 'never'}</td><td class="muted">${esc(c.createdBy)}</td></tr>`).join('')}
  </table></div><p class="muted" style="font-size:13px">Issue and revoke with <code>postizez token create|revoke</code> or the <code>create_client_token</code> MCP tool.</p>` : ''}

  <h2>Connect an agent</h2>
  <pre>claude mcp add --transport http postizez ${esc(d.origin)}/mcp --header "Authorization: Bearer $POSTIZEZ_TOKEN"</pre>
  <p class="muted" style="font-size:13px">Other harnesses, sandboxes and security: <code>docs/clients.md</code> in the repo.</p>
  <p class="muted" style="font-size:13px;margin-top:40px">postizEZ ${esc(d.version)} · <a href="${esc(d.source)}">source code</a> (AGPL-3.0) · built on <a href="https://github.com/gitroomhq/postiz-app">Postiz</a>; not affiliated with it</p>`);
}

export function pagePicker(platform: string, state: string, pages: any[]) {
  return page('Choose an account', `<h1>Choose a ${esc(platform)} account</h1>
  ${pages.length ? pages.map((p, i) => `<form method="post" action="/connect/${esc(platform)}/page" class="card row">
    <input type="hidden" name="state" value="${esc(state)}"><input type="hidden" name="index" value="${i}">
    <span>${p.picture?.data?.url ? `<img class="av" src="${esc(p.picture.data.url)}" alt="">` : ''}<b>${esc(p.name || p.username || p.id)}</b></span>
    ${p.disabledReason ? `<span class="muted">${esc(p.disabledReason)}</span>` : '<button>Use this</button>'}</form>`).join('')
    : '<p>No pages found. For Instagram, the account must be Business or Creator and linked to a Facebook Page you manage.</p>'}`);
}
