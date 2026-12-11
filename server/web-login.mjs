import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { accountName, signedInViewer } from './identity.mjs';

const derive = promisify(scrypt);
const digest = value => createHash('sha256').update(value).digest('hex');
const lifetime = 12 * 60 * 60;

export function webLogin(db, managerName) {
  db.exec(`CREATE TABLE IF NOT EXISTS web_sessions (
    tokenHash TEXT PRIMARY KEY, name TEXT NOT NULL REFERENCES local_members(name) ON DELETE CASCADE,
    memberSalt TEXT NOT NULL, expires INTEGER NOT NULL
  ); CREATE INDEX IF NOT EXISTS web_sessions_expiry ON web_sessions(expires)`);
  const member = db.prepare('SELECT salt,digest FROM local_members WHERE name=?');
  const session = db.prepare(`SELECT m.name,a.name AS manager FROM web_sessions s
    JOIN local_members m ON m.name=s.name AND m.salt=s.memberSalt
    LEFT JOIN local_managers a ON a.name=m.name WHERE s.tokenHash=? AND s.expires>?`);
  const revoke = db.prepare('DELETE FROM web_sessions WHERE tokenHash=?');
  const hashFor = req => digest(/(?:^|;\s*)flow_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1] || '');
  function viewer(req) {
    const hash = hashFor(req);
    const found = session.get(hash, Date.now());
    return found && {viewer:signedInViewer(found.name,found.manager ?? managerName), pageKey:digest(hash).slice(0,32)};
  }
  async function loginPage(reply, invalid=false) {
    const page = await readFile(new URL('./login.html',import.meta.url),'utf8');
    reply(invalid ? 401 : 200,page.replace('<!--error-->',invalid ? '<p role="alert">账号或密码不正确，请重新输入。</p>' : ''),{'Content-Type':'text/html; charset=utf-8'});
  }
  async function route(req,url,reply) {
    if (!['/login','/logout'].includes(url.pathname)) return false;
    if (req.method==='GET' && url.pathname==='/login') {
      if (viewer(req)) reply(303,'',{Location:'/'});
      else await loginPage(reply);
      return true;
    }
    if (req.method!=='POST') {reply(405,'不支持此操作');return true;}
    const origin=req.headers.origin;
    if (!origin || !['https://'+url.host,'http://'+url.host].includes(origin) || req.headers['sec-fetch-site']==='cross-site') {
      reply(403,'请通过看板页面操作');return true;
    }
    const secure=url.protocol==='https:' || !['localhost','127.0.0.1','[::1]'].includes(url.hostname);
    const attrs='; Path=/; HttpOnly; SameSite=Lax'+(secure?'; Secure':'');
    if (url.pathname==='/logout') {
      revoke.run(hashFor(req));
      reply(303,'',{Location:'/login','Set-Cookie':'flow_session=; Max-Age=0'+attrs});return true;
    }
    if (req.headers['content-type']?.split(';')[0]!=='application/x-www-form-urlencoded') {reply(415,'表单格式不正确');return true;}
    const chunks=[];let size=0;
    for await (const chunk of req) {
      size+=chunk.length;
      if (size>8192) {reply(413,'表单过大');return true;}
      chunks.push(chunk);
    }
    const fields=new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    const name=(fields.get('username') || '').trim(), password=fields.get('password') || '';
    const account=accountName(name) && member.get(name);
    const candidate=await derive(password,account?.salt || 'flowboard-unregistered',32);
    if (!account || !timingSafeEqual(candidate,Buffer.from(account.digest,'hex'))) {
      await loginPage(reply,true);return true;
    }
    const token=randomBytes(32).toString('hex');
    db.prepare('DELETE FROM web_sessions WHERE expires<=?').run(Date.now());
    revoke.run(hashFor(req));
    db.prepare('INSERT INTO web_sessions VALUES(?,?,?,?)').run(digest(token),name,account.salt,Date.now()+lifetime*1000);
    reply(303,'',{Location:'/', 'Set-Cookie':'flow_session='+token+'; Max-Age='+lifetime+attrs});return true;
  }
  return {route,viewer};
}
