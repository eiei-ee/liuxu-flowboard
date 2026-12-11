import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { handleApi } from '../server/board.mjs';
import { d1Adapter } from '../server/local-db.mjs';

const owner = { name: '周宁' };
const colleague = { name: '叶青' };
const manager = { name: '陈川', manager: true };
const blank = { customer: '', goal: '', scope: '', exclusions: '', deliverables: '', acceptance: '' };
const draft = {
  customer: '青禾门店', goal: '店长每晚盘点各店存量。', scope: '筛选门店\n导出库存表',
  exclusions: '二期再对接收银系统。', deliverables: '导出页面与样表', acceptance: '选择门店 A 导出后，数据与库存台账逐行一致。',
};

function setup(t, seedDemo = false) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys=ON');
  t.after(() => sqlite.close());
  function client() {
    const db = d1Adapter(sqlite);
    return async (method = 'GET', path = '/api/board', body, viewer = owner) => {
      const res = await handleApi(new Request('http://test' + path, {
        method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
      }), db, { viewer, seedDemo });
      return { status: res.status, body: await res.json() };
    };
  }
  const api = client();
  const read = async id => (await api()).body.cards.find(card => card.id === id);
  return { api, client, sqlite, read };
}

test('同卡保存完整需求文档，缺省保留旧描述，省略文档的 PATCH 和流转不丢字段', async t => {
  const { api, client, read } = setup(t);
  const created = await api('POST', '/api/cards', {
    title: '导出门店库存表', kind: '需求', owner: owner.name, description: '最初客户来信', requirementDoc: { ...draft, goal: ' ' + draft.goal + ' ' },
  });
  assert.equal(created.status, 201, JSON.stringify(created));
  const id = created.body.id;
  const path = '/api/cards/' + id;
  let card = await read(id);
  assert.deepEqual(card.requirementDoc, draft);
  assert.equal(card.description, '最初客户来信');
  assert.equal((await api('PATCH', path, { version: 1, priority: 'P1' })).status, 200);
  assert.equal((await api('POST', path + '/confirmations', { version: 2, type: 'scope', result: 'confirmed',
    customerContact: '客户经办人', confirmedOn: '2026-01-01', evidence: '客户邮件确认' })).status, 201);
  assert.equal((await api('POST', path + '/advance', { version: 3, fromStage: 'intake', stage: 'backlog' })).status, 200);
  assert.equal((await api('POST', path + '/advance', { version: 4, fromStage: 'backlog', stage: 'dev' })).status, 200);
  assert.deepEqual((await client()()).body.cards.find(c => c.id === id).requirementDoc, draft);
  assert.equal((await api('PATCH', path, { version: 5, requirementDoc: { customer: '青禾商贸' } })).status, 200);
  card = await read(id);
  assert.deepEqual(card.requirementDoc, { ...blank, customer: '青禾商贸' });
  assert.equal(card.kind, '需求');
  assert.equal(card.description, '最初客户来信');
  assert.equal((await api('PATCH', path, { version: 6, requirementDoc: {} })).status, 200);
  assert.deepEqual((await read(id)).requirementDoc, blank);
  const task = await api('POST', '/api/cards', { title: '常规维护' });
  assert.equal(task.status, 201);
  assert.equal((await read(task.body.id)).kind, '任务');
  assert.deepEqual((await read(task.body.id)).requirementDoc, blank);
  assert.equal((await api('POST', '/api/cards/' + task.body.id + '/advance', { version: 1, fromStage: 'intake', stage: 'backlog' })).status, 200);
  assert.equal((await api('POST', '/api/cards/' + task.body.id + '/advance', { version: 2, fromStage: 'backlog', stage: 'dev' })).status, 200);
});

test('建卡后类型固定；负责人和管理员仍可编辑标题、优先级和阻塞原因', async t => {
  const { api, read } = setup(t);
  for (const [kind, otherKind] of [['需求', '任务'], ['任务', 'Bug']]) {
    const created = await api('POST', '/api/cards', { title: '待跟进', kind, owner: owner.name });
    assert.equal(created.status, 201);
    const id = created.body.id;
    const path = '/api/cards/' + id;
    const original = await read(id);
    for (const actor of [owner, manager]) {
      const rejected = await api('PATCH', path, { version: original.version, kind: otherKind, title: '误操作' }, actor);
      assert.equal(rejected.status, 400);
      assert.match(rejected.body.error, /类型固定/);
    }
    assert.deepEqual(await read(id), original);
    const update = { title: '导入成绩', priority: 'P1', blocked: '等待客户提供样表' };
    assert.equal((await api('PATCH', path, { version: original.version, kind, ...update }, owner)).status, 200);
    const saved = await read(id);
    for (const [key, value] of Object.entries(update)) assert.equal(saved[key], value);
    assert.equal((await api('PATCH', path, { version: saved.version, blocked: '' }, manager)).status, 200);
    const resolved = await read(id);
    assert.equal(resolved.blocked, '');
    assert.equal(resolved.kind, kind);
    assert.equal(resolved.confirmationStatus.required, kind === '需求');
  }
});

test('需求文档由卡片负责人或看板管理员编辑，同一版本最多接受一个修改', async t => {
  const { api, client, read } = setup(t);
  const { body: { id } } = await api('POST', '/api/cards', { title: '权限检查', owner: owner.name, requirementDoc: draft });
  const path = '/api/cards/' + id;
  const previous = await read(id);
  const edit = { version: 1, requirementDoc: { ...draft, goal: '第一版目标' } };
  assert.equal((await api('PATCH', path, edit, colleague)).status, 404);
  assert.equal((await api('PATCH', path, edit, {})).status, 403);
  assert.deepEqual(await read(id), previous);
  const races = await Promise.all([
    api('PATCH', path, edit, owner),
    client()('PATCH', path, { version: 1, requirementDoc: { ...draft, goal: '第二版目标' } }, manager),
  ]);
  assert.deepEqual(races.map(r => r.status).sort(), [200, 409]);
  const saved = await read(id);
  assert.equal(saved.version, 2);
  assert.deepEqual(saved.requirementDoc, { ...draft, goal: races[0].status === 200 ? '第一版目标' : '第二版目标' });
  assert.equal(saved.history.length, previous.history.length + 1);
  assert.equal((await api('PATCH', path, { version: 2, requirementDoc: draft }, manager)).status, 200);
});

test('拒绝陌生键、嵌套对象和过长内容，每项长度上限可正常提交', async t => {
  const { api, read } = setup(t);
  const limits = { customer: 120, goal: 2000, scope: 4000, exclusions: 2000, deliverables: 3000, acceptance: 4000 };
  const boundary = Object.fromEntries(Object.entries(limits).map(([key, limit]) => [key, '字'.repeat(limit)]));
  const good = await api('POST', '/api/cards', { title: '边界文档', owner: owner.name, requirementDoc: boundary });
  assert.equal(good.status, 201);
  const snapshot = await read(good.body.id);
  assert.deepEqual(snapshot.requirementDoc, boundary);
  const invalid = [null, '描述', [], true, { price: '100' }, { customer: null }, { acceptance: [] }, { scope: 3 },
    { deliverables: { doc: '文本' } }, JSON.parse('{"__proto__":"非法键"}')];
  for (const [key, limit] of Object.entries(limits)) invalid.push({ [key]: '字'.repeat(limit + 1) });
  for (const requirementDoc of invalid) {
    assert.equal((await api('POST', '/api/cards', { title: '无效请求', requirementDoc })).status, 400);
    assert.equal((await api('PATCH', '/api/cards/' + good.body.id, { version: 1, requirementDoc })).status, 400);
  }
  assert.deepEqual(await read(good.body.id), snapshot);
  assert.equal((await api()).body.cards.length, 1);
});

test('旧数据库并发冷启动补齐空文档，旧创建回执仍可重试，新回执区分文档内容', async t => {
  const { api, client, sqlite } = setup(t);
  const requestId = crypto.randomUUID();
  const original = { title: '升级前的工作项', description: '保留原文字', requestId };
  const old = await api('POST', '/api/cards', original);
  assert.equal(old.status, 201);
  // Reproduce the previous physical schema and its pre-document fingerprint.
  for (const type of ['trigger', 'view', 'table']) {
    const objects = sqlite.prepare("SELECT name FROM sqlite_master WHERE type=? AND name GLOB 'confirmation_*'").all(type);
    for (const { name } of objects) sqlite.exec('DROP ' + type + ' "' + name.replaceAll('"', '""') + '"');
  }
  sqlite.exec('ALTER TABLE cards DROP COLUMN requirementDoc');
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([original.title, original.description, '任务', '', 'P2', '', '', 0, null])).digest('hex');
  sqlite.prepare('UPDATE card_creation_receipts SET fingerprint=? WHERE request_key=?').run(fingerprint, requestId);
  const cold = Array.from({ length: 8 }, () => client());
  const reads = await Promise.all(cold.map(call => call()));
  for (const result of reads) {
    assert.equal(result.status, 200, JSON.stringify(result));
    const [card] = result.body.cards;
    assert.deepEqual(card.requirementDoc, blank);
    assert.equal(card.description, original.description);
    assert.equal(card.version, 1);
    assert.equal(card.history.length, 1);
  }
  for (const data of [original, { ...original, requirementDoc: {} }, { ...original, requirementDoc: blank }]) {
    assert.deepEqual(await cold[0]('POST', '/api/cards', data), { status: 200, body: { ok: true, id: old.body.id } });
  }
  assert.equal((await cold[0]('POST', '/api/cards', { ...original, requirementDoc: draft })).status, 409);
  const newDraft = { title: '升级后', requestId: crypto.randomUUID(), requirementDoc: draft };
  const reversed = { ...newDraft, requirementDoc: Object.fromEntries(Object.entries(draft).reverse()) };
  const results = await Promise.all([cold[1]('POST', '/api/cards', newDraft), cold[2]('POST', '/api/cards', reversed)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 201]);
  assert.equal(results[0].body.id, results[1].body.id);
  assert.equal((await cold[3]('POST', '/api/cards', { ...newDraft, requirementDoc: { ...draft, scope: '改范围' } })).status, 409);
  const cards = (await cold[3]()).body.cards;
  assert.equal(cards.length, 2);
  assert.equal(cards.find(c => c.id === old.body.id).history.length, 1);
  assert.deepEqual(cards.find(c => c.id === results[0].body.id).requirementDoc, draft);
});

test('首次初始化的示例需求包含可阅读文档，关闭示例后新看板保持空白', async t => {
  const { api } = setup(t, true);
  const board = (await api('GET','/api/board',undefined,manager)).body;
  const example = board.cards.find(c => c.title === '青禾门店 · 导出商品库存表');
  assert.ok(example);
  assert.deepEqual(Object.keys(example.requirementDoc).sort(), Object.keys(blank).sort());
  assert.ok(Object.values(example.requirementDoc).every(value => typeof value === 'string' && value.trim().length > 0));
  assert.ok(board.cards.every(c => c.history.length === 0));
  assert.deepEqual((await setup(t).api()).body.cards, []);
});
