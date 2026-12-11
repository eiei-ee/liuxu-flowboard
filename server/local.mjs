import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { webLogin } from './web-login.mjs';
import { handleApi } from './board.mjs';
import { d1Adapter, ensureMemberTables, openLocalDB } from './local-db.mjs';
import { localSettings, launcherProof } from './local-settings.mjs';
import { localTrialViewer } from './identity.mjs';
import { publicAssets } from './public-assets.mjs';

const {host,local,auth,seedDemo,identity} = localSettings();
const port = Number(process.env.PORT || 8743);
const sqlite = openLocalDB();
const db = d1Adapter(sqlite);
if (auth) ensureMemberTables(sqlite);
const login = auth ? webLogin(sqlite,process.env.FLOW_MANAGER) : null;
const files = new Map(publicAssets.map(asset => ['/' + asset[0], asset]));
files.set('/', files.get('/index.html'));


function getCoordinationManagers() {
  if (!auth) return [localTrialViewer().name];
  return sqlite.prepare(`SELECT m.name FROM local_members m LEFT JOIN local_managers a ON a.name=m.name
    WHERE a.name IS NOT NULL OR m.name=? ORDER BY m.name`).all(process.env.FLOW_MANAGER || '').map(row=>row.name);
}

const server = http.createServer(async (req, res) => {
  function reply(status, message, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff', ...headers });
    res.end(message);
  }
  try {
    const authority = req.headers.host || '';
    const url = new URL(req.url, 'http://' + authority);
    if (local && !auth && !['127.0.0.1','localhost','[::1]'].includes(url.hostname)) return reply(403, '仅限本机访问');
    if (url.pathname === '/healthz' && req.method === 'GET') {
      const challenge = req.headers['x-flowboard-challenge'];
      const localPeer = ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
      const proof = localPeer && typeof challenge === 'string' && /^[0-9a-f]{32}$/.test(challenge)
        ? {'X-Flowboard-Proof':launcherProof(identity,challenge)} : {};
      return reply(200, 'liuxu-flowboard', proof);
    }
    if (login && await login.route(req,url,reply)) return;
    const session = login?.viewer(req);
    const viewer = auth ? session?.viewer : localTrialViewer(req.headers['x-flow-actor']);
    if (!viewer) {
      if (!auth) return reply(400, JSON.stringify({error:'请输入有效的本机试用姓名。'}), {'Content-Type':'application/json; charset=utf-8'});
      if (['/','/index.html'].includes(url.pathname)) return reply(303,'',{Location:'/login'});
      return reply(401,JSON.stringify({error:'请重新登录。'}),{'Content-Type':'application/json; charset=utf-8','X-Flow-Login':'required'});
    }
    if (session && req.headers['x-flow-page'] && req.headers['x-flow-page']!==session.pageKey)
      return reply(409,'账号已切换，请重新打开看板',{'X-Flow-Login':'changed'});
    if (url.pathname.startsWith('/api/')) {
      if (!['GET','HEAD'].includes(req.method)) {
        if (req.headers.origin && new URL(req.headers.origin).host !== authority) return reply(403, '请通过看板所在网址操作');
        if (!req.headers['content-type']?.startsWith('application/json')) return reply(415, '需要 JSON 请求');
      }
      const chunks = [];
      let bytes = 0;
      for await (const part of req) {
        bytes += part.length;
        if (bytes > 65536) return reply(413, '请求过大');
        chunks.push(part);
      }
      const headers = {'Content-Type':'application/json'};
      if (req.headers['x-flow-time-zone']) headers['X-Flow-Time-Zone'] = req.headers['x-flow-time-zone'];
      const request = new Request(url, { method:req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined });
      const result = await handleApi(request, db, { seedDemo, viewer, getCoordinationManagers });
      return reply(result.status, Buffer.from(await result.arrayBuffer()), Object.fromEntries(result.headers));
    }
    const asset = files.get(url.pathname);
    if (!asset || !['GET','HEAD'].includes(req.method)) return reply(404,'页面不存在');
    let body = await readFile(new URL('../public/' + asset[0], import.meta.url));
    if (session && asset[0]==='index.html') {
      body=body.toString('utf8').replace('<!--session-meta-->','<meta name="flow-page" content="'+session.pageKey+'">')
        .replace('<!--account-actions-->','<form method="post" action="/logout"><button class="identity-button" type="submit">退出账号</button></form>');
    }
    const type = asset[1];
    return reply(200, req.method === 'HEAD' ? undefined : body, { 'Content-Type':type.startsWith('text/') ? type + '; charset=utf-8' : type });
  } catch (err) {
    console.error('看板请求失败', err.message);
    if (!res.headersSent) reply(500, JSON.stringify({error:'服务暂时不可用，请刷新重试。'}),{'Content-Type':'application/json; charset=utf-8'});
    else res.end();
  }
});
server.on('error', error => {
  console.error(error.code === 'EADDRINUSE' ? '端口已被占用，可用 PORT 指定其他端口。' : error.message);
  process.exitCode = 1;
});
server.listen(port, host, () => {
  const actualPort = server.address().port;
  console.log('流序研发看板  http://' + host + ':' + actualPort);
  if (process.env.FLOW_LAUNCH_IPC === '1' && process.connected) process.send({type:'flowboard-listening',port:actualPort});
});
