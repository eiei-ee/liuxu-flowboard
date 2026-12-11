import { randomBytes, scryptSync } from 'node:crypto';
import { ensureMemberTables, openLocalDB } from './local-db.mjs';
import { accountName } from './identity.mjs';

const [account, roleFlag, ...extra] = process.argv.slice(2);
const name = account?.trim();
if (!accountName(name) || (roleFlag !== undefined && roleFlag !== '--manager') || extra.length) {
  console.error('用法：npm run member -- 用户名 [--manager]。可使用中文姓名，最多 80 个字符。');
  process.exit(1);
}
const db = openLocalDB();
ensureMemberTables(db);
const password = randomBytes(18).toString('base64url');
const salt = randomBytes(16).toString('hex');
const digest = scryptSync(password, salt, 32).toString('hex');
db.exec('BEGIN IMMEDIATE');
try {
  const result = db.prepare('INSERT INTO local_members(name,salt,digest) VALUES(?,?,?) ON CONFLICT(name) DO NOTHING').run(name, salt, digest);
  if (!result.changes) throw new Error('该用户名已存在。');
  if (roleFlag === '--manager') db.prepare('INSERT INTO local_managers(name) VALUES(?)').run(name);
  db.exec('COMMIT');
} catch (err) {
  db.exec('ROLLBACK');
  console.error(err.message);
  process.exitCode = 1;
} finally {
  db.close();
}
if (!process.exitCode) console.log('成员已创建。请单独保存这次生成的密码。\n' + name + '  ' + password);
