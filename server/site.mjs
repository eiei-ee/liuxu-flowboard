import { accountName, basicCredentials, readOnlyViewer, signedInViewer } from './identity.mjs';
import { handleApi } from './board.mjs';

// The platform gates access to the site. Writes additionally need an identified
// member; clients cannot choose their role or impersonate a demo persona.
async function siteViewer(request, env) {
  // Sites sets these verified identity headers at its authenticated edge. The
  // native local HTTP server uses its own account store, never these headers.
  if (env.FLOW_SITE_ACCOUNTS && request.headers.get('oai-authenticated-user-id')) {
    const email = request.headers.get('oai-authenticated-user-email')?.trim().toLowerCase();
    let accounts;
    try { accounts = JSON.parse(env.FLOW_SITE_ACCOUNTS); } catch { return readOnlyViewer(); }
    if (email && accounts && typeof accounts === 'object' && !Array.isArray(accounts) &&
        Object.hasOwn(accounts,email) && accountName(accounts[email])) {
      return signedInViewer(accounts[email],env.FLOW_MANAGER);
    }
  }
  if (!env.FLOW_SITE_MEMBERS) return readOnlyViewer();
  const login = basicCredentials(request.headers.get('Authorization'));
  if (!login) return null;
  let members;
  try { members = JSON.parse(env.FLOW_SITE_MEMBERS); } catch { return null; }
  if (!members || typeof members !== 'object' || Array.isArray(members) || !Object.hasOwn(members, login.name)) return null;
  const expected = members[login.name];
  if (typeof expected !== 'string' || !expected) return null;
  const encoder = new TextEncoder();
  const hashes = await Promise.all([login.password, expected].map(value => crypto.subtle.digest('SHA-256',encoder.encode(value))));
  const actual = new Uint8Array(hashes[0]), stored = new Uint8Array(hashes[1]);
  let mismatch = 0;
  for (let i=0; i<actual.length; i++) mismatch |= actual[i] ^ stored[i];
  return mismatch === 0 ? signedInViewer(login.name, env.FLOW_MANAGER) : null;
}

function coordinationManagers(env) {
  const manager=env.FLOW_MANAGER;
  if (!accountName(manager)) return [];
  for (const [source,byEmail] of [[env.FLOW_SITE_ACCOUNTS,true],[env.FLOW_SITE_MEMBERS,false]]) {
    try {
      const accounts=JSON.parse(source||'{}');
      if (accounts && typeof accounts==='object' && !Array.isArray(accounts) && (byEmail
        ? Object.values(accounts).includes(manager)
        : Object.hasOwn(accounts,manager) && typeof accounts[manager]==='string' && accounts[manager]))
        return [manager];
    } catch { /* An unconfigured directory cannot receive follow-ups. */ }
  }
  return [];
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/healthz') return new Response('liuxu-flowboard');
    const viewer = await siteViewer(request,env);
    if (!viewer) return new Response('请用看板成员账号登录', {status:401,headers:{
      'WWW-Authenticate':'Basic realm="Flowboard", charset="UTF-8"', 'Cache-Control':'no-store'
    }});
    if (url.pathname.startsWith('/api/')) {
      if (!env.DB) return Response.json({error:'云端数据库尚未连接。'}, {status:503});
      if (!['GET','HEAD'].includes(request.method)) {
        const origin = request.headers.get('Origin');
        if (origin && origin !== url.origin) return Response.json({error:'请通过看板所在网址操作。'}, {status:403});
        if (!request.headers.get('Content-Type')?.startsWith('application/json')) {
          return Response.json({error:'请求的数据格式须为 JSON。'}, {status:415});
        }
      }
      return handleApi(request, env.DB, { seedDemo: env.FLOW_DEMO !== '0', viewer,
        getCoordinationManagers:()=>coordinationManagers(env) });
    }
    const name = url.pathname === '/' ? '/index.html' : url.pathname;
    const asset = Object.hasOwn(SITES_ASSETS, name) && SITES_ASSETS[name];
    if (!asset || !['GET','HEAD'].includes(request.method)) return new Response('页面不存在', {status:404});
    const textual = asset.type.startsWith('text/');
    const body = request.method === 'HEAD' ? null : textual ? asset.body : Uint8Array.from(atob(asset.body), char => char.charCodeAt(0));
    return new Response(body, {
      headers:{'Content-Type': textual ? asset.type + '; charset=utf-8' : asset.type, 'Cache-Control':'no-cache', 'X-Content-Type-Options':'nosniff'}
    });
  }
};
