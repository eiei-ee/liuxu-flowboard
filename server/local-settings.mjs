import { createHmac, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function databaseLocation(env = process.env) {
  return env.FLOW_DB || fileURLToPath(new URL('../data/board.sqlite', import.meta.url));
}

function canonicalPath(location) {
  try {
    return realpathSync.native(location);
  } catch (error) {
    // A first launch may target a new database under an existing junction.
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    const parent = path.dirname(location);
    if (parent === location) return location;
    return path.join(canonicalPath(parent), path.basename(location));
  }
}

export function localSettings(env = process.env) {
  const host = env.HOST || '127.0.0.1';
  const local = ['localhost', '127.0.0.1', '::1'].includes(host);
  const auth = env.FLOW_AUTH === '1' || !local;
  const seedDemo = env.FLOW_DEMO !== '0';
  const file = databaseLocation(env);
  const database = file === ':memory:'
    ? ':memory:' + (env.FLOW_LAUNCH_MEMORY_ID || randomUUID())
    : canonicalPath(path.resolve(file));
  const identity = JSON.stringify(['flowboard-local-v2',database,local ? 'loopback' : host,auth,seedDemo,auth ? env.FLOW_MANAGER || '' : '']);
  return {host,local,auth,seedDemo,identity};
}

export function launcherProof(identity, challenge) {
  return createHmac('sha256',identity).update(challenge).digest('hex');
}
