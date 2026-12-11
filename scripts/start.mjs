import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { databaseLocation, launcherProof, localSettings } from '../server/local-settings.mjs';

const env = {...process.env, HOST:'127.0.0.1', FLOW_LAUNCH_IPC:'1'};
if (databaseLocation(env) === ':memory:') env.FLOW_LAUNCH_MEMORY_ID = randomUUID();
const {identity} = localSettings(env);
let port = Number(env.PORT || 8743);
const address = () => 'http://127.0.0.1:' + port;

async function probe() {
  const challenge = randomBytes(16).toString('hex');
  try {
    const result = await fetch(address() + '/healthz', {
      signal:AbortSignal.timeout(700), redirect:'error', headers:{'X-Flowboard-Challenge':challenge},
    });
    if (result.ok && result.headers.get('x-flowboard-proof') === launcherProof(identity,challenge)
        && await result.text() === 'liuxu-flowboard') return 'matching';
    await result.body?.cancel();
    return 'occupied';
  } catch (error) {
    return error.cause?.code === 'ECONNREFUSED' ? 'free' : 'unverified';
  }
}

async function main() {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('PORT 应为 0 至 65535 的整数。');
    return 1;
  }
  let status = port ? await probe() : 'free';
  let child;
  if (status === 'free') {
    const script = fileURLToPath(new URL('../server/local.mjs',import.meta.url));
    child = spawn(process.execPath,[script],{env,stdio:['inherit','inherit','inherit','ipc']});
    let failed = false;
    child.on('error',() => {failed = true;});
    child.on('message',message => {
      if (!port && message?.type === 'flowboard-listening' && Number.isInteger(message.port)) port = message.port;
    });
    for (let attempt = 0; attempt < 60; attempt++) {
      await delay(120);
      if (port) status = await probe();
      if (status !== 'free' || failed || child.exitCode !== null || child.signalCode !== null) break;
    }
    if (child.connected) child.disconnect();
  }
  if (status !== 'matching') {
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    console.error(status === 'free' ? '未能启动看板，请查看上方的错误。'
      : '端口上的服务与本次数据库或启动配置不匹配，或无法验证。请停止旧服务或更换 PORT。');
    return 1;
  }
  console.log('打开看板 ' + address());
  const opener = spawn('rundll32.exe',['url.dll,FileProtocolHandler',address()],{detached:true,stdio:'ignore',windowsHide:true});
  opener.on('error',() => {console.error('请在浏览器中打开 ' + address());});
  opener.unref();
  return 0;
}

process.exitCode = await main();
