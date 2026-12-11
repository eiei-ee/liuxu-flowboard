import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { publicAssets } from '../server/public-assets.mjs';
const root = new URL('../', import.meta.url);
const read = file => readFile(new URL(file, root), 'utf8');
const assets = {};
for (const [name, type] of publicAssets) {
  const bytes = await readFile(new URL('public/' + name, root));
  assets['/' + name] = {type, body: bytes.toString(type.startsWith('text/') ? 'utf8' : 'base64')};
}
// The host takes one ES module. Inline our server modules in dependency order,
// keeping their private names scoped. Reject unsupported imports at build time.
const modules = new Map();
const chunks = [];
async function include(name) {
  if (modules.has(name)) return modules.get(name);
  const binding = 'flowModule' + modules.size;
  modules.set(name, binding);
  let source = await read('server/' + name);
  const namedImport = /^import\s*\{([^}]+)\}\s*from\s*['"]\.\/([\w-]+\.mjs)['"];?\s*$/gm;
  for (const [declaration, names, dependency] of source.matchAll(namedImport)) {
    const imported = await include(dependency);
    source = source.replace(declaration, 'const {' + names + '} = ' + imported + ';\n');
  }
  if (/^import\s/m.test(source)) throw new Error('Worker 构建遇到不支持的导入：' + name);
  if (name === 'site.mjs') {
    chunks.push(source);
    return binding;
  }
  const exports = [];
  source = source.replace(/^export (const|class|(?:async )?function) (\w+)/gm, (_, kind, key) => {
    exports.push(key);
    return kind + ' ' + key;
  });
  if (/^export\s/m.test(source)) throw new Error('Worker 构建遇到不支持的导出：' + name);
  chunks.push('const ' + binding + ' = (() => {\n' + source + '\nreturn {' + exports.join(', ') + '};\n})();');
  return binding;
}
await include('site.mjs');
const code = ['const SITES_ASSETS = ' + JSON.stringify(assets) + ';', ...chunks].join('\n');
await mkdir(new URL('dist/server/', root), {recursive:true});
await mkdir(new URL('dist/.openai/', root), {recursive:true});
const worker = new URL('dist/server/index.js', root);
await writeFile(worker, code);
await copyFile(new URL('.openai/hosting.json', root), new URL('dist/.openai/hosting.json', root));
const bundle = (await import(worker)).default;
const test = await bundle.fetch(new Request('https://test.invalid/'), {});
if (!test.ok || !(await test.text()).includes('研发看板')) throw new Error('云端首页构建校验失败');
console.log('云端看板构建完成');
