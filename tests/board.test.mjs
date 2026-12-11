import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { d1Adapter } from '../server/local-db.mjs';
import { handleApi } from '../server/board.mjs';
import { demoCards } from '../server/seed.mjs';

const calendarCases = [
  ['2026-12-01T16:30:00Z', 'Asia/Shanghai', '2026-12-02', '2026-12-03'],
  ['2026-12-01T16:30:00Z', 'America/New_York', '2026-12-01', '2026-12-02'],
  ['2026-03-08T04:30:00Z', 'America/New_York', '2026-03-07', '2026-03-08'],
  ['2026-11-01T04:30:00Z', 'America/New_York', '2026-11-01', '2026-11-02'],
];
for (const [instant, timeZone, today, tomorrow] of calendarCases) {
  const cards = demoCards(Date.parse(instant), timeZone);
  assert.equal(cards.find(card => card.priority === 'P0').due, today);
  assert.equal(cards.find(card => card.stage === 'test').due, tomorrow);
}
assert.deepEqual(demoCards(1796142600000, 'invalid/zone'), demoCards(1796142600000));

function fixture(demo) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys=ON');
  const api = async (path='/api/board', method='GET', body, options={seedDemo:demo}) => {
    const response = await handleApi(new Request('http://test'+path, {
      method, headers:{'content-type':'application/json'}, body:body&&JSON.stringify(body),
    }), d1Adapter(sqlite), {...options, viewer:{name:'接手人', manager:true, demoIdentity:false}});
    return {status:response.status, body:await response.json()};
  };
  return {sqlite,api};
}
const {api} = fixture(true);
const snapshots = await Promise.all(Array.from({length:12},()=>api()));
for (const {status,body} of snapshots) {
  assert.equal(status,200);
  assert.equal(body.cards.length,11);
  assert.deepEqual(body.stages.map(s => [s.id, s.name]), [
    ['intake','客户需求'], ['backlog','待开发'], ['dev','开发中'], ['test','待客户验收'], ['done','已交付'],
  ]);
  assert.deepEqual(body.wipPolicy, { min: 1, max: 100, default: 10 });
  assert.deepEqual(body.stages.map(stage => stage.wip), [10, 20, 4, 3, 100]);
  assert.equal(new Set(body.cards.map(c=>c.stage)).size,5);
  assert.equal(body.demo,true);
  assert.equal(body.metrics.throughput7,2);
  assert.equal(body.metrics.cycleDays,3.5);
}
const board = snapshots[0].body;
const devCard = board.cards.find(c=>c.stage==='dev');
const patch = (id,body)=>api('/api/cards/'+id,'PATCH',body);
const devConfig = (wip,previousWip)=>api('/api/stages/dev','PATCH',{wip,previousWip});
assert.equal((await devConfig(1,4)).status,409);
assert.equal((await devConfig(5,4)).status,200);
assert.equal((await devConfig(5,4)).status,409);
assert.equal((await devConfig(4,5)).status,200);
assert.equal((await devConfig(0,4)).status,400);
const simultaneous = await Promise.all(['A','B'].map(title=>api('/api/cards','POST',{title,stage:'dev'})));
assert.deepEqual(simultaneous.map(r=>r.status).sort(),[201,409]);
const contended = await Promise.all(['甲','乙'].map(owner=>patch(devCard.id,{version:devCard.version,owner})));
assert.deepEqual(contended.map(r=>r.status).sort(),[200,409]);
const ready = board.cards.find(c=>c.ready);
assert.equal((await patch(ready.id,{version:ready.version,stage:'dev'})).status,409);
let fresh = (await api()).body.cards.find(c=>c.id===ready.id);
assert.equal(fresh.ready,true);
assert.equal(fresh.version,ready.version);
assert.equal((await patch(ready.id,{version:fresh.version,stage:'done',ready:true})).status,200);
let latest = (await api()).body;
fresh = latest.cards.find(c=>c.id===ready.id);
assert.equal(fresh.ready,false);
assert.equal(latest.metrics.throughput7,3);
assert.equal((await patch(fresh.id,{version:fresh.version,stage:'backlog'})).status,200);
assert.equal((await patch(fresh.id,{version:fresh.version+1,stage:'done'})).status,200);
assert.equal((await api()).body.metrics.throughput7,3);
assert.equal((await api('/api/cards/'+fresh.id,'DELETE',{version:fresh.version})).status,409);
assert.equal((await api('/api/cards/'+fresh.id,'DELETE',{version:fresh.version+2})).status,200);
assert.equal((await api()).body.metrics.throughput7,3);
const empty = fixture(false);
assert.deepEqual((await empty.api()).body.metrics,{throughput7:0,cycleDays:null});
assert.equal((await empty.api('/api/board','GET',undefined,{seedDemo:true})).body.cards.length,0);
for (const data of [{title:' '},{title:'x',stage:'other'},{title:'x',due:'2026-02-29'},{title:'x',ready:'true'},{title:'x',id:42}]) {
  assert.equal((await empty.api('/api/cards','POST',data)).status,400);
}
assert.equal((await empty.api('/api/cards','POST',{title:'直接上线',stage:'done'})).status,201);
assert.deepEqual((await empty.api()).body.metrics,{throughput7:1,cycleDays:null});
console.log('Passed: concurrent initialization, persisted sample preference, five service stages, WIP CAS and hard cap, card version conflict, readiness reset, validation, delivery history and cycle metrics.');

// Reproduce the previous schema, including its existing initialization marker,
// capacity triggers, customized limits and delivery ledger. Only in-memory data
// is used. Dropping the new table also removes all its indexes and triggers.
const legacy = fixture(true);
await legacy.api();
await legacy.api('/api/stages/dev', 'PATCH', { wip: 5, previousWip: 4 });
legacy.sqlite.exec('DROP TABLE work_items');
const oldCards = legacy.sqlite.prepare('SELECT * FROM cards ORDER BY id').all();
const oldDeliveries = legacy.sqlite.prepare('SELECT * FROM deliveries ORDER BY card_id').all();
const migrated = await Promise.all(Array.from({ length: 8 }, () => legacy.api()));
for (const { status, body } of migrated) {
  assert.equal(status, 200);
  assert.equal(body.cards.length, oldCards.length);
  assert.equal(body.demo, true);
  assert.equal(body.stages.find(stage => stage.id === 'dev').wip, 5);
  assert.ok(body.cards.every(card => card.items.length === 0));
}
assert.deepEqual(legacy.sqlite.prepare('SELECT * FROM cards ORDER BY id').all(), oldCards);
assert.deepEqual(legacy.sqlite.prepare('SELECT * FROM deliveries ORDER BY card_id').all(), oldDeliveries);

const team = fixture(false);
const newCard = async title => {
  const created = await team.api('/api/cards', 'POST', { title, stage: 'dev' });
  assert.equal(created.status, 201);
  assert.ok(Number.isSafeInteger(created.body.id));
  return created.body.id;
};
const first = await newCard('发布流程');
const other = await newCard('另一个流程');
const parentPath = '/api/cards/' + first;
const otherPath = '/api/cards/' + other;
const itemPath = parentPath + '/items';
const parent = async () => (await team.api()).body.cards.find(card => card.id === first);
assert.equal((await team.api('/api/stages/dev', 'PATCH', { wip: 2, previousWip: 4 })).status, 200);
const additions = await Promise.all([' 验证预览 ', '核对清单'].map(title => team.api(itemPath, 'POST', { title })));
assert.ok(additions.every(result => result.status === 201));
const [a, b] = additions.map(result => result.body.id);
let saved = await parent();
assert.equal(saved.version, 3);
assert.deepEqual(saved.items.find(item => item.id === a), { id: a, title: '验证预览', done: false, version: 1 });
assert.equal((await team.api(parentPath, 'DELETE', { version: 1 })).status, 409);
assert.equal((await team.api(otherPath + '/items/' + a, 'PATCH', { version: 1, done: true })).status, 409);
assert.equal((await team.api(otherPath + '/items/' + a, 'DELETE', { version: 1 })).status, 409);
assert.equal((await parent()).version, 3);

const concurrentItems = await Promise.all([
  team.api(itemPath + '/' + a, 'PATCH', { version: 1, title: '新的标题' }),
  team.api(itemPath + '/' + b, 'PATCH', { version: 1, done: true }),
]);
assert.deepEqual(concurrentItems.map(result => result.status), [200, 200]);
const competing = await Promise.all(['版本甲', '版本乙'].map(title =>
  team.api(itemPath + '/' + a, 'PATCH', { version: 2, title })));
assert.deepEqual(competing.map(result => result.status).sort(), [200, 409]);
assert.equal((await team.api(itemPath + '/' + b, 'DELETE', { version: 1 })).status, 409);
for (const fields of [{ title: '' }, { done: 1 }, { id: other }, {}]) {
  assert.equal((await team.api(itemPath + '/' + a, 'PATCH', { version: 3, ...fields })).status, 400);
}
assert.equal((await team.api(itemPath, 'POST', { title: '非法', done: true })).status, 400);
saved = await parent();
assert.equal(saved.version, 6);
const metricsBefore = (await team.api()).body.metrics;
assert.deepEqual(metricsBefore, { throughput7: 0, cycleDays: null });
assert.equal((await team.api(parentPath, 'PATCH', { version: saved.version, stage: 'test', title: '回归流程' })).status, 200);
assert.deepEqual((await parent()).items, saved.items);
assert.deepEqual((await team.api()).body.metrics, metricsBefore);
assert.equal((await team.api(itemPath + '/' + b, 'DELETE', { version: 2 })).status, 200);
saved = await parent();
assert.equal(saved.items.length, 1);
assert.equal(saved.version, 8);
assert.equal((await team.api(parentPath, 'DELETE', { version: saved.version })).status, 200);
assert.equal((await team.api(itemPath, 'POST', { title: '已删除父卡' })).status, 409);
assert.equal(team.sqlite.prepare('SELECT COUNT(*) AS n FROM work_items').get().n, 0);

// A create racing a confirmed parent delete must never report success for both.
for (const reverse of [false, true]) {
  const cardId = await newCard('竞态');
  const collection = '/api/cards/' + cardId;
  const actions = [
    () => team.api(collection + '/items', 'POST', { title: '保留我的工作项' }),
    () => team.api(collection, 'DELETE', { version: 1 }),
  ];
  if (reverse) actions.reverse();
  const race = await Promise.all(actions.map(action => action()));
  const statuses = race.map(result => result.status);
  assert.equal(statuses.filter(status => status === 409).length, 1);
  const racedCard = (await team.api()).body.cards.find(card => card.id === cardId);
  if (racedCard) {
    assert.ok(statuses.includes(201));
    assert.equal(racedCard.items.length, 1);
    assert.equal((await team.api(collection, 'DELETE', { version: racedCard.version })).status, 200);
  } else {
    assert.ok(statuses.includes(200));
  }
}
console.log('Passed: old-schema migration, independent child writes, ownership, parent deletion races, cascading delete, and unchanged card metrics/WIP.');

// A working board with twelve work items and an old checklist.
const flows = fixture(true);
const twelfth = await flows.api('/api/cards', 'POST', { title: '现有用户创建的第十二项', stage: 'backlog', ready: true });
assert.equal(twelfth.status, 201);
const workId = twelfth.body.id;
assert.equal((await flows.api('/api/cards/' + workId + '/items', 'POST', { title: '以前保存的清单条目' })).status, 201);
const original = (await flows.api()).body;
assert.equal(original.cards.length, 12);
const addStage = body => flows.api('/api/stages', 'POST', body);
const review = await addStage({ name: ' 需求评审 ', beforeStage: 'dev', wip: 1 });
assert.equal(review.status, 201);
const reviewId = review.body.id;
assert.match(reviewId, /^stage-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
const beforeReady = await addStage({ name: '排期确认', beforeStage: reviewId });
const atFront = await addStage({ name: '需求收集', beforeStage: 'intake' });
const atDefault = await addStage({ name: '交付审批 QA' });
const atEnd = await addStage({ name: '上线观察', beforeStage: null });
assert.ok([beforeReady, atFront, atDefault, atEnd].every(result => result.status === 201));
let expanded = (await flows.api()).body;
assert.deepEqual(expanded.stages.map(s => s.id), [
  atFront.body.id, 'intake', 'backlog', beforeReady.body.id, reviewId, 'dev', 'test', atDefault.body.id, 'done', atEnd.body.id,
]);
assert.deepEqual(expanded.cards, original.cards);
assert.deepEqual(expanded.metrics, original.metrics);
assert.deepEqual(expanded.stages.filter(s => original.stages.some(originalStage => originalStage.id === s.id)), original.stages);
assert.deepEqual(expanded.stages.find(s => s.id === reviewId), { id: reviewId, name: '需求评审', wip: 1, role: 'active', revision: 1 });

const races = await Promise.all([
  addStage({ name: '风险评估', beforeStage: reviewId }),
  addStage({ name: ' 风险评估 ', beforeStage: reviewId }),
  addStage({ name: '原型验收', beforeStage: reviewId }),
  addStage({ name: '方案走查', beforeStage: reviewId }),
]);
assert.deepEqual(races.map(result => result.status).sort(), [201, 201, 201, 409]);
assert.equal((await addStage({ name: ' 交付审批 QA ' })).status, 409);
assert.equal((await addStage({ name: '交付审批 qa' })).status, 409);
for (const invalid of [
  { name: '不存在的目标位置', beforeStage: 'absent' }, { name: '失效', beforeStage: 1 },
  { name: ' ' }, { name: '负上限', wip: -1 }, { name: '无效上限', wip: 0.5 },
]) assert.equal((await addStage(invalid)).status, 400);
const sorted = flows.sqlite.prepare('SELECT name, position FROM stages ORDER BY position').all();
assert.equal(sorted.length, expanded.stages.length + 3);
assert.deepEqual(sorted.map(stage => stage.position), sorted.map((_, position) => position));
const slot = sorted.findIndex(stage => stage.name === '需求评审');
assert.deepEqual(sorted.slice(slot - 3, slot).map(stage => stage.name).sort(), ['风险评估', '原型验收', '方案走查'].sort());

const addedWork = await flows.api('/api/cards', 'POST', { title: '评审新交互', stage: reviewId });
assert.equal(addedWork.status, 201);
const initialWork = original.cards.find(card => card.id === workId);
const moveWork = (id, version, stage) => flows.api('/api/cards/' + id, 'PATCH', { version, stage });
assert.equal((await moveWork(workId, initialWork.version, reviewId)).status, 409);
assert.deepEqual((await flows.api()).body.cards.find(card => card.id === workId), initialWork);
const stagePath = '/api/stages/' + reviewId;
assert.equal((await flows.api(stagePath, 'PATCH', { wip: 2, previousWip: 1 })).status, 200);
assert.equal((await moveWork(workId, initialWork.version, reviewId)).status, 200);
assert.equal((await flows.api(stagePath, 'PATCH', { wip: 1, previousWip: 2 })).status, 409);
expanded = (await flows.api()).body;
const pulled = expanded.cards.find(card => card.id === initialWork.id);
assert.equal(pulled.stage, reviewId);
assert.equal(pulled.version, initialWork.version + 1);
assert.equal(pulled.ready, false);
assert.deepEqual(pulled.items, initialWork.items);
assert.deepEqual(expanded.metrics, original.metrics);
console.log('Passed: configurable stage order across existing and custom columns, concurrent insert/duplicate checks, twelve historical work items preserved, and custom WIP enforcement and pulls.');

const lifecycle = fixture(false);
const call = lifecycle.api;
const read = async () => (await call()).body;
const findStage = async id => (await read()).stages.find(s => s.id === id);
const remove = (id, expectedRevision, targetStage = null) => call('/api/stages/' + id, 'DELETE', { expectedRevision, targetStage });
const discardEmpty = async id => assert.equal((await remove(id, (await findStage(id)).revision)).status, 200);
const addFlow = (name, role, wip) => call('/api/stages', 'POST', { name, role, wip });
const addWork = (title, extra = {}) => call('/api/cards', 'POST', { title, ...extra });
assert.deepEqual((await read()).stages.map(s => s.role), ['queued', 'queued', 'development', 'active', 'done']);
assert.equal((await addFlow('未知类别', 'testing')).status, 400);
const receivingQueue = (await call('/api/stages', 'POST', {name:'交付队列',beforeStage:'dev',role:'queued'})).body.id;
await discardEmpty('intake');
await discardEmpty('backlog');
const record = await addWork('转移保留全部字段', { owner: '小李', kind: '故事', priority: 'P1', due: '2027-03-01', ready: true, blocked: '待评审' });
assert.equal(record.status, 201);
const primary = record.body.id;
const primaryPath = '/api/cards/' + primary;
assert.equal((await read()).cards[0].stage, receivingQueue);
const readyBefore = await findStage(receivingQueue);
assert.equal((await call(primaryPath + '/items', 'POST', { title: '原有清单' })).status, 201);
assert.equal((await remove(receivingQueue, readyBefore.revision, 'test')).status, 409);
const next = await addWork('需同时转移', { stage: receivingQueue });
assert.equal(next.status, 201);
const full = await addFlow('仅一个名额', 'active', 1);
const sourceRev = (await findStage(receivingQueue)).revision;
assert.equal((await remove(receivingQueue, sourceRev)).status, 409);
assert.equal((await remove(receivingQueue, sourceRev, receivingQueue)).status, 400);
assert.equal((await remove(receivingQueue, sourceRev, 'absent')).status, 409);
const beforeFull = await read();
assert.equal((await remove(receivingQueue, sourceRev, full.body.id)).status, 409);
assert.deepEqual(await read(), beforeFull);
assert.equal(lifecycle.sqlite.prepare('SELECT COUNT(*) AS count FROM stage_meta WHERE deleting <> 0').get().count, 0);
await discardEmpty('dev');
await discardEmpty('done');
const development = (await addFlow('正在实现', 'development')).body.id;
const completed = (await addFlow('正式交付', 'done')).body.id;
assert.deepEqual((await read()).stages.slice(-2).map(s => s.id), [development, completed]);
assert.equal((await call('/api/stages', 'POST', { name: '无效旧位置', beforeStage: 'done' })).status, 400);
assert.equal((await remove(receivingQueue, sourceRev, development)).status, 200);
let afterMove = await read();
assert.ok(!afterMove.stages.some(s => s.id === receivingQueue));
for (const originalCard of beforeFull.cards) {
  const transferred = afterMove.cards.find(c => c.id === originalCard.id);
  const { stage, version, ready: cleared, updated } = transferred;
  const expected = { ...originalCard, stage, version, ready: cleared, updated, history: transferred.history };
  assert.deepEqual(transferred, expected);
  assert.equal(transferred.history.length, originalCard.history.length + 1);
  assert.ok(transferred.history.some(event => event.action === '流程列迁移' && event.actor === '接手人' &&
    event.fromStage === '交付队列' && event.toStage === '正在实现' && event.at === updated));
  assert.equal(stage, development);
  assert.equal(version, originalCard.version + 1);
  assert.equal(cleared, false);
  assert.ok(updated >= originalCard.updated);
}
assert.equal(lifecycle.sqlite.prepare('SELECT COUNT(*) AS count FROM cards WHERE started IS NOT NULL').get().count, 2);
const concurrentDeletion = await Promise.all([0, 1].map(() =>
  remove(development, afterMove.stages.find(s => s.id === development).revision, completed)));
assert.deepEqual(concurrentDeletion.map(result => result.status).sort(), [200, 409]);
afterMove = await read();
assert.deepEqual(afterMove.metrics, { throughput7: 2, cycleDays: 0 });
const one = afterMove.cards.find(c => c.id === primary);
assert.equal((await call(primaryPath, 'PATCH', { version: one.version, stage: 'test' })).status, 200);
assert.equal((await call(primaryPath, 'PATCH', { version: one.version + 1, stage: completed })).status, 409);
assert.equal((await call(primaryPath, 'PATCH', { version: one.version + 1, stage: completed, blocked: '' })).status, 200);
assert.equal((await call(primaryPath, 'PATCH', { version: one.version + 2, blocked: '新的阻塞原因' })).status, 409);
assert.equal((await addWork('阻塞时不能直接交付', { stage: completed, blocked: '等待客户' })).status, 409);
assert.deepEqual((await read()).metrics, afterMove.metrics);
assert.equal((await addWork('直接完成且未进开发', { stage: completed })).status, 201);
assert.deepEqual((await read()).metrics, { throughput7: 3, cycleDays: 0 });
const history = lifecycle.sqlite.prepare('SELECT * FROM deliveries ORDER BY card_id').all();
for (const card of (await read()).cards) assert.equal((await call('/api/cards/' + card.id, 'DELETE', { version: card.version })).status, 200);
for (const stage of (await read()).stages) await discardEmpty(stage.id);
assert.deepEqual((await read()).stages, []);
assert.equal((await addWork('尚无流程列')).status, 409);
const restarted = await addFlow('重新开始', 'development');
assert.equal(restarted.status, 201);
assert.equal((await read()).stages.length, 1);
assert.equal((await addWork('默认进入新列')).status, 201);
assert.equal((await read()).cards[0].stage, restarted.body.id);
assert.ok(lifecycle.sqlite.prepare('SELECT started FROM cards').get().started);
assert.deepEqual(lifecycle.sqlite.prepare('SELECT * FROM deliveries ORDER BY card_id').all(), history);
const revised = await findStage(restarted.body.id);
assert.equal((await call('/api/stages/' + revised.id, 'PATCH', { wip: 2, previousWip: 10 })).status, 200);
assert.equal((await remove(revised.id, revised.revision)).status, 409);

// Simulate the immediately preceding schema with legacy hard-coded release
// triggers and no stage metadata, then cold-start from concurrent requests.
const upgrade = fixture(true);
await upgrade.api();
const oldState = (await upgrade.api()).body;
upgrade.sqlite.exec(`DROP TRIGGER stage_meta_insert; DROP TRIGGER stage_rev_card_insert;
  DROP TRIGGER stage_rev_card_update; DROP TRIGGER stage_rev_card_delete; DROP TRIGGER stage_rev_wip;
  DROP TABLE stage_meta; DROP TRIGGER delivery_insert; DROP TRIGGER delivery_move;
  CREATE TRIGGER delivery_insert AFTER INSERT ON cards WHEN NEW.stage = 'done' BEGIN
    INSERT OR IGNORE INTO deliveries VALUES (NEW.id, NEW.updated, NEW.started); END;
  CREATE TRIGGER delivery_move AFTER UPDATE OF stage ON cards WHEN NEW.stage = 'done' BEGIN
    INSERT OR IGNORE INTO deliveries VALUES (NEW.id, NEW.updated, NEW.started); END;`);
const upgraded = await Promise.all(Array.from({ length: 5 }, () => upgrade.api()));
for (const result of upgraded) {
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.cards, oldState.cards);
  assert.deepEqual(result.body.metrics, oldState.metrics);
  assert.deepEqual(result.body.stages.map(s => s.role), oldState.stages.map(s => s.role));
  assert.ok(result.body.stages.every(s => s.revision === 1));
}
console.log('Passed: preset deletion, transactional all-or-nothing transfers, stale revisions, full deletion/rebuild, custom development and delivery roles, and old-schema metrics migration.');

// Run against an actual old-style stages table as well as freshly created
// databases. Its SQLite column affinity permitted non-integer values.
const bounded = fixture(false);
bounded.sqlite.exec(`CREATE TABLE stages (id TEXT PRIMARY KEY, name TEXT NOT NULL, position INTEGER NOT NULL,
  wip INTEGER NOT NULL CHECK(wip >= 0))`);
await bounded.api();
const defaultStage = await bounded.api('/api/stages', 'POST', { name: '编辑校对' });
const customId = defaultStage.body.id;
const customPath = '/api/stages/' + customId;
assert.equal((await bounded.api()).body.stages.find(s => s.id === customId).wip, 10);
for (const bad of [0, -1, 101, 10_000_000, 3.5, '10', null, true]) {
  assert.equal((await bounded.api('/api/stages', 'POST', { name: '无效设置', wip: bad })).status, 400);
  assert.equal((await bounded.api(customPath, 'PATCH', { wip: bad, previousWip: 10 })).status, 400);
  assert.equal((await bounded.api(customPath, 'PATCH', { wip: 10, previousWip: bad })).status, 400);
}
assert.equal((await bounded.api(customPath, 'PATCH', { wip: 1, previousWip: 10 })).status, 200);
assert.equal((await bounded.api(customPath, 'PATCH', { wip: 100, previousWip: 1 })).status, 200);

// Recreate the previous capacity trigger and legacy data. The old rule rejects
// lowering an overfull column during migration, so this also checks transactional
// trigger replacement. ignore_check_constraints is used only to exercise repairs
// for damaged legacy data in this throwaway, in-memory fixture.
bounded.sqlite.exec(`DROP TRIGGER stages_wip_bounds_insert; DROP TRIGGER stages_wip_bounds_update;
  DROP TRIGGER stages_capacity_update;
  CREATE TRIGGER stages_capacity_update BEFORE UPDATE OF wip ON stages
    WHEN NEW.wip > 0 AND NEW.wip < (SELECT COUNT(*) FROM cards WHERE stage = NEW.id)
    BEGIN SELECT RAISE(ABORT, 'BOARD_WIP_LOW'); END;
  DROP TRIGGER cards_capacity_insert;
  CREATE TRIGGER cards_capacity_insert BEFORE INSERT ON cards
    WHEN EXISTS (SELECT 1 FROM stages WHERE id = NEW.stage AND wip > 0
      AND (SELECT COUNT(*) FROM cards WHERE stage = NEW.stage) >= wip)
    BEGIN SELECT RAISE(ABORT, 'BOARD_WIP_FULL'); END;
  PRAGMA ignore_check_constraints=ON;
  UPDATE stages SET wip = CASE id WHEN 'backlog' THEN 0 WHEN 'dev' THEN 41
    WHEN 'test' THEN 'unlimited' WHEN 'done' THEN 999999 ELSE 0 END;
  PRAGMA ignore_check_constraints=OFF;`);
function insertLegacyWork(stage, count) {
  bounded.sqlite.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < ?)
    INSERT INTO cards (stage, title, description, kind, owner, priority, due, blocked, ready, created, updated)
    SELECT ?, '旧工作项 ' || i, '', '任务', '', 'P2', '', '', 0, '2026-01-01', '2026-01-01' FROM n`).run(count, stage);
}
insertLegacyWork('backlog', 103);
insertLegacyWork(customId, 15);
const previously = bounded.sqlite.prepare('SELECT * FROM cards ORDER BY id').all();
const revisionBefore = bounded.sqlite.prepare("SELECT revision FROM stage_meta WHERE stage_id = 'backlog'").get().revision;
const migratedBounds = await Promise.all(Array.from({ length: 7 }, () => bounded.api()));
for (const { status, body } of migratedBounds) {
  assert.equal(status, 200);
  const limits = Object.fromEntries(body.stages.map(s => [s.id, s.wip]));
  assert.deepEqual(limits, { intake: 10, backlog: 100, dev: 41, test: 3, done: 100, [customId]: 15 });
  assert.equal(body.stages.find(s => s.id === 'backlog').revision, revisionBefore + 1);
  assert.equal(body.cards.length, previously.length);
}
assert.deepEqual(bounded.sqlite.prepare('SELECT * FROM cards ORDER BY id').all(), previously);
for (const invalid of [0, 101, -3, 8.25, 'many', null]) {
  assert.throws(() => bounded.sqlite.prepare('UPDATE stages SET wip=? WHERE id=?').run(invalid, customId), /BOARD_WIP_RANGE/);
  assert.throws(() => bounded.sqlite.prepare('INSERT INTO stages VALUES (?,?,?,?)').run('bad', '无效', 80, invalid), /BOARD_WIP_RANGE/);
}
const inBacklog = migratedBounds[0].body.cards.filter(c => c.stage === 'backlog');
const free = await bounded.api('/api/cards', 'POST', { title: '等待进入', stage: 'test' });
assert.equal(free.status, 201);
assert.equal((await bounded.api('/api/cards', 'POST', { title: '超额期间禁止进入', stage: 'backlog' })).status, 409);
assert.equal((await bounded.api('/api/cards/' + free.body.id, 'PATCH', { stage: 'backlog', version: 1 })).status, 409);
assert.equal((await bounded.api('/api/cards/' + inBacklog[0].id, 'PATCH', { owner: '仍可编辑', version: 1 })).status, 200);
for (const work of inBacklog.slice(1, 5)) {
  assert.equal((await bounded.api('/api/cards/' + work.id, 'PATCH', { stage: 'dev', version: work.version })).status, 200);
}
assert.equal((await bounded.api('/api/cards/' + free.body.id, 'PATCH', { stage: 'backlog', version: 1 })).status, 200);
assert.equal((await bounded.api('/api/cards', 'POST', { title: '再次达到上限', stage: 'backlog' })).status, 409);
console.log('Passed: hard WIP range for API and SQL, preset and custom defaults, concurrent legacy repairs, 103-item overcapacity retention, edits, outflow and subsequent capped intake.');

const replay = fixture(false);
const create = body => replay.api('/api/cards','POST',body);
const createStage = async (name,wip=10) => (await replay.api('/api/stages','POST',{name,wip})).body.id;
const requestId = crypto.randomUUID();
assert.equal((await replay.api('/api/card-creations/'+requestId)).status,404);
const onePlace = await createStage('仅一个名额',1);
const initialDraft = {requestId, title:'同一份草稿', stage:onePlace};
const attempts = await Promise.all(Array.from({length:8},()=>create(initialDraft)));
assert.deepEqual(attempts.map(a=>a.status).sort(),[200,200,200,200,200,200,200,201]);
const id = attempts[0].body.id;
assert.ok(attempts.every(a=>a.body.id===id));
const snapshot = (await replay.api()).body;
assert.equal(snapshot.cards.length,1);
assert.equal((await create({...initialDraft,title:'已修改的草稿'})).status,409);
assert.deepEqual((await replay.api()).body,snapshot);
assert.equal((await replay.api('/api/card-creations/'+requestId)).body.id,id);
const canTryAgain = {requestId:crypto.randomUUID(),title:'容量不足未提交',stage:onePlace};
assert.equal((await create(canTryAgain)).status,409);
assert.equal((await replay.api('/api/card-creations/'+canTryAgain.requestId)).status,404);
assert.equal((await create({...canTryAgain,title:'修订内容',stage:'test'})).status,201);
const source = snapshot.stages.find(s=>s.id===onePlace);
assert.equal((await replay.api('/api/stages/'+onePlace,'DELETE',{targetStage:'backlog',expectedRevision:source.revision})).status,200);
assert.deepEqual(await create(initialDraft),{status:200,body:{ok:true,id}});
const moved = (await replay.api()).body.cards.find(c=>c.id===id);
assert.equal((await replay.api('/api/cards/'+id,'PATCH',{version:moved.version,title:'其他用户已编辑'})).status,200);
assert.deepEqual(await create(initialDraft),{status:200,body:{ok:true,id}});
assert.equal((await replay.api()).body.cards.find(c=>c.id===id).title,'其他用户已编辑');
assert.equal((await replay.api('/api/cards/'+id,'DELETE',{version:moved.version+1})).status,200);
assert.equal((await create(initialDraft)).status,410);
assert.equal((await replay.api('/api/card-creations/'+requestId)).status,410);
assert.equal((await replay.api()).body.cards.some(c=>c.id===id),false);
const independentSameTitle = await Promise.all([crypto.randomUUID(),crypto.randomUUID()].map(key=>create({requestId:key,title:'相同标题'})));
assert.ok(independentSameTitle.every(r=>r.status===201));
assert.notEqual(independentSameTitle[0].body.id,independentSameTitle[1].body.id);
const reorderedKey = crypto.randomUUID();
const canonical = await create({requestId:reorderedKey,title:' 示例 '});
assert.deepEqual(await create({kind:'任务',title:'示例',requestId:reorderedKey,owner:''}),{status:200,body:{ok:true,id:canonical.body.id}});
assert.equal((await create({requestId:'broken-id',title:'无效键'})).status,400);
console.log('Passed: durable creation receipts, concurrent retries at WIP 1, changed drafts, zero writes on replay, deletion tombstones, and distinct drafts with identical content.');

const pulls = fixture(false);
const pulling = (id,payload)=>pulls.api('/api/cards/'+id+'/pull','POST',payload);
const transferable = (await pulls.api('/api/cards','POST',{title:'就绪项',stage:'backlog',ready:true})).body.id;
const originalPull = {fromStage:'backlog',stage:'dev',owner:'接手人',version:1};
const check = (await pulls.api('/api/stages','POST',{name:'需求评审',beforeStage:'dev',wip:1})).body.id;
assert.equal((await pulling(transferable,originalPull)).status,409);
let pullCard = (await pulls.api()).body.cards.find(c=>c.id===transferable);
assert.equal(pullCard.stage,'backlog'); assert.equal(pullCard.version,1); assert.equal(pullCard.owner,''); assert.equal(pullCard.ready,true);
assert.equal((await pulling(transferable,{...originalPull,fromStage:'dev',stage:check})).status,409);
const twoPulls = await Promise.all([0,1].map(()=>pulling(transferable,{...originalPull,stage:check})));
assert.deepEqual(twoPulls.map(r=>r.status).sort(),[200,409]);
pullCard = (await pulls.api()).body.cards.find(c=>c.id===transferable);
assert.equal(pullCard.stage,check); assert.equal(pullCard.owner,'接手人'); assert.equal(pullCard.ready,false); assert.equal(pullCard.version,2);
const another = (await pulls.api('/api/cards','POST',{title:'排队中',stage:'backlog',ready:true})).body.id;
assert.equal((await pulling(another,{...originalPull,stage:check})).status,409);
assert.equal((await pulls.api('/api/cards/'+transferable,'PATCH',{stage:'test',version:2})).status,200);
assert.equal((await pulls.api('/api/cards/'+another,'PATCH',{blocked:'等待签字',version:1})).status,200);
assert.equal((await pulling(another,{...originalPull,stage:check,version:2})).status,409);
assert.equal((await pulls.api('/api/cards/'+another,'PATCH',{ready:false,blocked:'',version:2})).status,200);
assert.equal((await pulling(another,{...originalPull,stage:check,version:3})).status,409);
assert.equal((await pulls.api('/api/cards/'+another,'PATCH',{ready:true,version:3})).status,200);
assert.equal((await pulling(another,{...originalPull,stage:check,version:3})).status,409);
assert.equal((await pulling(another,{...originalPull,stage:check,version:4})).status,200);
console.log('Passed: atomic pull checks successor, source, readiness, blocker, version and WIP; ordinary manual cross-stage moves remain possible.');
