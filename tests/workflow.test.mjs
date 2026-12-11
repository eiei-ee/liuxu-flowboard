import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { handleApi } from '../server/board.mjs';
import { d1Adapter } from '../server/local-db.mjs';

const dev = { name: '周宁', manager: false, demoIdentity: false };
const other = { name: '叶秋', manager: false, demoIdentity: false };
const manager = { name: '项目负责人', manager: true, demoIdentity: false };

function fixture(t, demo = false) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys=ON');
  t.after(() => sqlite.close());
  const db = d1Adapter(sqlite);
  async function api(viewer, path = '/api/board', method = 'GET', data) {
    const response = await handleApi(new Request('http://board.test' + path, {
      method, headers: { 'Content-Type': 'application/json' }, body: data && JSON.stringify(data),
    }), db, { viewer, seedDemo: demo });
    return { status: response.status, body: await response.json() };
  }
  const board = async () => (await api(manager)).body;
  const card = async id => (await board()).cards.find(row => row.id === id);
  const post = (viewer, path, data) => api(viewer, path, 'POST', data);
  const patch = (viewer, id, data) => api(viewer, '/api/cards/' + id, 'PATCH', data);
  const create = async (viewer, data) => {
    const result = await post(viewer, '/api/cards', data);
    assert.equal(result.status, 201, JSON.stringify(result));
    return result.body.id;
  };
  const sharedProject = async () => {
    const result = await post(dev,'/api/projects',{title:'共同交付的客户项目'});
    assert.equal(result.status,201);
    await create(manager,{title:'成员的项目工作', projectId:result.body.id, owner:other.name, stage:'backlog'});
    return result.body.id;
  };
  const advance = (viewer, id, fromStage, stage, version) =>
    post(viewer, '/api/cards/' + id + '/advance', { fromStage, stage, version });
  return { sqlite, api, board, card, post, patch, create, advance, sharedProject };
}

test('身份只读取自服务端，普通成员仅在首列建项并可认领无人负责的工作项', async t => {
  const { api, create, patch, card, post, sharedProject } = fixture(t);
  for (const viewer of [undefined, { name: ' ', manager: true }, { name: 'a\nb', manager: true }]) {
    assert.deepEqual((await api(viewer)).body.viewer, { name: '', manager: false, demoIdentity: false });
    assert.equal((await post(viewer, '/api/cards', { title: '只读', viewer: manager })).status, 403);
  }
  assert.deepEqual((await api(dev)).body.viewer, dev);
  for (const invalid of [{ stage: 'dev' }, { owner: other.name }, { ready: true }]) {
    assert.equal((await post(dev, '/api/cards', { title: '越权创建', ...invalid })).status, 403);
  }
  assert.equal((await post(dev, '/api/stages', { name: '新增列' })).status, 403);
  assert.equal((await api(dev, '/api/stages/dev', 'PATCH', { previousWip: 4, wip: 5 })).status, 403);
  assert.equal((await api(dev, '/api/stages/dev', 'DELETE', { expectedRevision: 1, targetStage: null })).status, 403);
  const first = (await post(manager, '/api/stages', { name: '售前交接', beforeStage: 'intake' })).body.id;
  const id = await create(dev, { title: '客户预约系统', projectId:await sharedProject() });
  assert.equal((await card(id)).stage, first);
  assert.equal((await card(id)).owner, '');
  assert.equal((await patch(dev, id, { version: 1, title: '未经认领的编辑' })).status, 403);
  assert.equal((await patch(dev, id, { version: 1, owner: dev.name, ready: true })).status, 403);
  const race = await Promise.all([dev, other].map(actor => patch(actor, id, { version: 1, owner: actor.name })));
  assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
  const won = await card(id);
  const referee = won.owner === dev.name ? other : dev;
  assert.deepEqual(won.history.map(e => e.action), ['认领', '创建']);
  assert.equal(won.history[0].actor, won.owner);
  assert.equal((await patch(referee, id, { version: 2, owner: referee.name })).status, 403);
  assert.equal((await patch(referee, id, { version: 2, blocked: '等待接口' })).status, 403);
  assert.equal((await post(referee, '/api/cards/' + id + '/items', { title: '更改他人清单' })).status, 403);
  assert.equal((await api(referee, '/api/cards/' + id, 'DELETE', { version: 2 })).status, 403);
  assert.deepEqual(await card(id), won);
});

test('标准三步一击推进，认领、理由、经办人与交付指标保持一致', async t => {
  const { create, advance, card, board, post, patch, sharedProject } = fixture(t);
  const id = await create(manager, { title: '设备维保工单系统', stage: 'backlog', projectId:await sharedProject() });
  const path = '/api/cards/' + id;
  const race = await Promise.all([dev, other].map(actor => advance(actor, id, 'backlog', 'dev', 1)));
  assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
  const actor = race[0].status === 200 ? dev : other;
  const stranger = actor === dev ? other : dev;
  assert.equal((await card(id)).owner, actor.name);
  assert.equal((await patch(actor, id, { stage: 'done', version: 2 })).status, 403);
  assert.equal((await patch(actor, id, { ready: true, version: 2 })).status, 409);
  assert.equal((await post(stranger, path + '/pull', { version: 2, fromStage: 'dev', stage: 'test' })).status, 409);
  assert.equal((await advance(stranger, id, 'dev', 'test', 2)).status, 403);
  assert.equal((await advance(actor, id, 'dev', 'done', 2)).status, 409);
  assert.equal((await advance(actor, id, 'dev', 'test', 2)).status, 200);
  assert.equal((await post(stranger, path + '/return', { version: 3, reason: '签名缺失' })).status, 403);
  assert.equal((await post(manager, path + '/return', { version: 3, reason: '   ' })).status, 400);
  assert.equal((await post(manager, path + '/return', { version: 3, reason: '  现场签字需支持手写  ' })).status, 200);
  assert.equal((await post(manager, path + '/return', { version: 3, reason: '重复点击' })).status, 409);
  let saved = await card(id);
  assert.equal(saved.stage, 'dev');
  assert.equal(saved.owner, actor.name);
  assert.equal(saved.ready, false);
  const { at, ...event } = saved.history[0];
  assert.ok(Number.isFinite(Date.parse(at)));
  assert.deepEqual(event, { actor: manager.name, action: '客户退回', fromStage: '待客户验收', toStage: '开发中', reason: '现场签字需支持手写' });
  assert.equal((await advance(manager, id, 'dev', 'test', 4)).status, 200);
  assert.equal((await advance(stranger, id, 'test', 'done', 5)).status, 403);
  assert.equal((await advance(manager, id, 'test', 'done', 5)).status, 200);
  saved = await card(id);
  assert.equal(saved.owner, actor.name);
  assert.deepEqual(saved.history.map(e => e.action), ['确认已交付', '提交客户验收', '客户退回', '提交客户验收', '开始开发', '创建']);
  assert.deepEqual((await board()).metrics, { throughput7: 1, cycleDays: 0 });
  assert.equal((await patch(manager, id, { stage: 'test', version: 6 })).status, 200);
  assert.equal((await advance(actor, id, 'test', 'done', 7)).status, 200);
  assert.deepEqual((await board()).metrics, { throughput7: 1, cycleDays: 0 });
});

test('确认后的同一张需求卡排入待开发，不占开发周期；入列受权限、阻塞、容量与版本保护', async t => {
  const { sqlite, create, api, advance, board, card, post, patch } = fixture(t);
  const request = { title: '现场扫码登记', kind: '需求', requestId: crypto.randomUUID(),
    description: '现场交付范围', requirementDoc: { scope: '登记设备扫码记录' } };
  const workId = await create(dev, request);
  const path = '/api/cards/' + workId;
  const started = () => sqlite.prepare('SELECT started FROM cards WHERE id=?').get(workId).started;
  const intake = await card(workId);
  assert.equal(intake.stage, 'intake');
  assert.equal(started(), null);
  assert.equal((await api(manager, '/api/stages/intake', 'PATCH', { previousWip: 10, wip: 1 })).status, 200);
  assert.equal((await post(dev, '/api/cards', { title: '已无空位', kind: '需求' })).status, 409);
  assert.equal((await advance(dev, workId, 'intake', 'backlog', 1)).status, 409);
  assert.equal((await post(manager, path + '/confirmations', { version: 1, type: 'scope', result: 'confirmed',
    customerContact: '刘主管', confirmedOn: '2026-01-01', evidence: '客户答复已核准试点范围' })).status, 201);
  const confirmed = await card(workId);
  for (const stage of ['dev','test','done']) {
    assert.equal((await patch(manager, workId, { version: 2, stage })).status, 409);
    assert.equal((await advance(manager, workId, 'intake', stage, 2)).status, 409);
  }
  assert.equal((await api(manager, '/api/stages/backlog', 'PATCH', { previousWip: 20, wip: 1 })).status, 200);
  const occupied = await create(manager, { title: '先前已排期', stage: 'backlog' });
  assert.equal((await advance(manager, workId, 'intake', 'backlog', 2)).status, 409);
  assert.deepEqual(await card(workId), confirmed);
  assert.equal((await advance(manager, occupied, 'backlog', 'dev', 1)).status, 200);
  assert.equal((await patch(manager, workId, { version: 2, blocked: '待补资料' })).status, 200);
  assert.equal((await advance(manager, workId, 'intake', 'backlog', 3)).status, 409);
  assert.equal((await patch(manager, workId, { version: 3, blocked: '' })).status, 200);
  const moves = await Promise.all([dev, manager].map(actor => advance(actor, workId, 'intake', 'backlog', 4)));
  assert.deepEqual(moves.map(result => result.status).sort(), [200,409]);
  const after = await card(workId);
  assert.equal(after.id, workId);
  assert.equal(after.stage, 'backlog');
  assert.equal(after.owner, '');
  assert.equal(started(), null);
  assert.deepEqual(after.requirementDoc, confirmed.requirementDoc);
  assert.deepEqual(after.confirmations, confirmed.confirmations);
  assert.deepEqual(after.history[0], { ...after.history[0], action: '转入待开发',
    actor: moves[0].status === 200 ? dev.name : manager.name, fromStage: '客户需求', toStage: '待开发' });
  assert.deepEqual((await board()).metrics, { throughput7: 0, cycleDays: null });
  assert.equal((await post(dev, '/api/cards', request)).body.id, workId);
  assert.equal((await advance(dev, workId, 'backlog', 'dev', after.version)).status, 200);
  assert.equal((await card(workId)).owner, dev.name);
  assert.ok(Number.isFinite(Date.parse(started())));
});

test('容量、阻塞、归属和自定义列变更在数据库写入时生效，失败不留下历史', async t => {
  const { create, advance, card, api, post, patch, sqlite, sharedProject } = fixture(t);
  const projectId = await sharedProject();
  const id = await create(manager, { title: '移动验房端', owner: dev.name, stage: 'backlog', projectId });
  assert.equal((await advance(other, id, 'backlog', 'dev', 1)).status, 403);
  const full = await create(manager, { title: '占用开发名额', stage: 'dev', projectId });
  assert.equal((await api(manager, '/api/stages/dev', 'PATCH', { previousWip: 4, wip: 1 })).status, 200);
  const before = await card(id);
  assert.equal((await advance(dev, id, 'backlog', 'dev', 1)).status, 409);
  assert.deepEqual(await card(id), before);
  assert.equal((await advance(dev, full, 'dev', 'test', 1)).status, 403);
  assert.equal((await advance(manager, full, 'dev', 'test', 1)).status, 200);
  assert.equal((await card(full)).owner, manager.name);
  const assigned = await create(manager, { title: '经理代办不改变经办人', owner: other.name, stage: 'backlog' });
  assert.equal((await advance(manager, assigned, 'backlog', 'dev', 1)).status, 200);
  assert.equal((await card(assigned)).owner, other.name);
  assert.equal((await advance(manager, assigned, 'dev', 'test', 2)).status, 200);
  assert.equal((await patch(dev, id, { version: 1, blocked: '缺少客户账号' })).status, 200);
  assert.equal((await advance(dev, id, 'backlog', 'dev', 2)).status, 409);
  assert.equal((await patch(dev, id, { version: 2, blocked: '' })).status, 200);
  const custom = (await post(manager, '/api/stages', { name: '技术评审', beforeStage: 'dev' })).body.id;
  assert.equal((await advance(dev, id, 'backlog', 'dev', 3)).status, 409);
  assert.equal((await patch(dev, id, { version: 3, ready: true })).status, 200);
  const payload = { fromStage: 'backlog', stage: custom, version: 4 };
  const pull = '/api/cards/' + id + '/pull';
  assert.equal((await post(other, pull, { ...payload, owner: dev.name })).status, 403);
  const race = await Promise.all([other, dev].map(actor => post(actor, pull, payload)));
  assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
  const current = await card(id);
  const winner = race[0].status === 200 ? other.name : dev.name;
  assert.equal(current.stage, custom);
  assert.equal(current.owner, winner);
  assert.equal(current.ready, false);
  assert.deepEqual(current.history.map(e => e.action), ['接手', '标记可接手', '解除阻塞', '标记阻塞', '创建']);
  assert.equal(current.history[0].toStage, '技术评审');
  assert.equal(current.history[0].actor, winner);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM workflow_action').get().n, 0);
});

test('重试创建不重复登记，合并列保留名称和经办人；演示历史没有伪造操作者', async t => {
  const { post, card, api, board } = fixture(t, true);
  assert.ok((await board()).cards.every(c => c.history.length === 0));
  const custom = (await post(manager, '/api/stages', { name: '试运行阶段' })).body.id;
  const entry = { title: '客户试点', stage: custom, requestId: crypto.randomUUID() };
  const results = await Promise.all([post(manager, '/api/cards', entry), post(manager, '/api/cards', entry)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 201]);
  const id = results[0].body.id;
  assert.equal((await card(id)).history.length, 1);
  const source = (await board()).stages.find(s => s.id === custom);
  assert.equal((await api(manager, '/api/stages/' + custom, 'DELETE', { expectedRevision: source.revision, targetStage: 'backlog' })).status, 200);
  const saved = await card(id);
  assert.equal(saved.history[0].fromStage, '试运行阶段');
  assert.equal(saved.history[0].toStage, '待开发');
  assert.equal(saved.history[0].actor, manager.name);
  assert.equal(saved.history[0].action, '流程列迁移');
});

test('退回受开发容量和版本约束；空主退回后仍可认领，无上游开发列时保持原样', async t => {
  const { api, create, post, patch, card, board, sharedProject } = fixture(t);
  const occupied = await create(manager, { title: '占开发位', stage: 'dev' });
  const id = await create(manager, { title: '无主验收单', stage: 'test', projectId:await sharedProject() });
  await api(manager, '/api/stages/dev', 'PATCH', { previousWip: 4, wip: 1 });
  const path = '/api/cards/' + id + '/return';
  const request = { version: 1, reason: '请补充验收附件' };
  const original = await card(id);
  assert.equal((await post(manager, path, request)).status, 409);
  assert.deepEqual(await card(id), original);
  assert.equal((await patch(manager, occupied, { version: 1, stage: 'done' })).status, 200);
  const returns = await Promise.all([post(manager, path, request), post(manager, path, request)]);
  assert.deepEqual(returns.map(r => r.status).sort(), [200, 409]);
  assert.equal((await card(id)).owner, '');
  assert.equal((await patch(dev, id, { version: 2, owner: dev.name })).status, 200);
  const source = (await board()).stages.find(s => s.id === 'dev');
  assert.equal((await api(manager, '/api/stages/dev', 'DELETE', { expectedRevision: source.revision, targetStage: 'test' })).status, 200);
  const waiting = await card(id);
  assert.equal((await post(dev, path, { ...request, version: waiting.version })).status, 409);
  assert.deepEqual(await card(id), waiting);
});
