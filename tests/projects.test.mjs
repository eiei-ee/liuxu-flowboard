import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { d1Adapter } from '../server/local-db.mjs';
import { handleApi } from '../server/board.mjs';

const owner = { name: '周宁', manager: false };
const developer = { name: '叶青', manager: false };
const manager = { name: '陈川', manager: true };
const blank = { customer: '', goal: '', scope: '', exclusions: '', deliverables: '', acceptance: '' };
const brief = { ...blank, customer: '青禾门店', goal: '店长核对库存', scope: '入库和盘点', acceptance: '三家门店分别盘点并核对实物' };

function team(t, seedDemo = false) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys=ON');
  t.after(() => sqlite.close());
  const requests = (db = d1Adapter(sqlite)) => async (viewer = owner, path = '/api/board', method = 'GET', body) => {
    const res = await handleApi(new Request('http://board.test' + path, {
      method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    }), db, { seedDemo, viewer });
    return { status: res.status, body: await res.json() };
  };
  const api = requests();
  const post = (viewer, path, data) => api(viewer, path, 'POST', data);
  const patch = (viewer, path, data) => api(viewer, path, 'PATCH', data);
  const board = async (viewer = owner) => (await api(viewer)).body;
  const project = async (viewer, title) => {
    const res = await post(viewer, '/api/projects', { title, requirementDoc: brief });
    assert.equal(res.status, 201, JSON.stringify(res));
    return res.body.id;
  };
  return { sqlite, api, requests, post, patch, board, project };
}

function deletePayload(source, target) {
  const payload = {version:source.version, membershipVersion:source.membershipVersion};
  return target ? {...payload, targetProjectId:target.id, targetVersion:target.version} : payload;
}

test('管理员确认后可删除空项目；过期确认和旧创建回执均不能重新生效', async t => {
  const {api, board, post, patch} = team(t);
  const draft = {title:'误建的空项目', requestId:crypto.randomUUID()};
  const created = await post(owner,'/api/projects',draft);
  const path = '/api/projects/' + created.body.id;
  const [source] = (await board(manager)).projects;
  assert.ok(Number.isSafeInteger(source.membershipVersion));
  for (const member of [owner,developer,{}]) {
    assert.ok([403,404].includes((await api(member,path,'DELETE',deletePayload(source))).status));
  }
  assert.equal((await patch(manager,path,{version:source.version,title:'修正后名称'})).status,200);
  assert.equal((await api(manager,path,'DELETE',deletePayload(source))).status,409);
  const before = await board(manager);
  const current = before.projects[0];
  const result = await api(manager,path,'DELETE',deletePayload(current));
  assert.deepEqual(result,{status:200,body:{ok:true,movedCount:0,targetProjectId:null}});
  const after = await board(manager);
  assert.deepEqual(after.projects,[]);
  assert.deepEqual(after.cards,before.cards);
  assert.deepEqual(after.stages,before.stages);
  assert.deepEqual(after.metrics,before.metrics);
  assert.equal((await api(manager,path,'DELETE',deletePayload(current))).status,404);
  assert.equal((await post(owner,'/api/projects',draft)).status,410);
  assert.deepEqual((await board(manager)).projects,[]);
});

test('合并项目保留原卡、清单、操作历史和交付指标，新的项目范围与原验收相互独立', async t => {
  const {api, board, post, patch, project} = team(t);
  const sourceId = await project(owner,'旧客户甲');
  const targetId = await project(developer,'接收项目乙');
  const projectsPath = '/api/projects/';
  const path = projectsPath + sourceId;
  const scope = {type:'scope', result:'confirmed', customerContact:'旧客户联系人', confirmedOn:'2025-04-01', evidence:'仅原项目可见的范围依据'};
  assert.equal((await post(manager,path+'/confirmations',{...scope,version:1})).status,201);
  const draft = {title:'待客户验收的成绩录入',kind:'需求',projectId:sourceId,owner:manager.name,requestId:crypto.randomUUID(),
    description:'分年级录入成绩',due:'2027-01-20',priority:'P1',
    requirementDoc:{scope:'成绩录入',acceptance:'可查询本班成绩'}};
  const ticket = await post(manager,'/api/cards',draft);
  const cardId = ticket.body.id;
  const ticketPath = '/api/cards/'+cardId;
  const getCard = async () => (await board(manager)).cards.find(c=>c.id===cardId);
  for (const [fromStage,stage] of [['intake','backlog'],['backlog','dev'],['dev','test']]) {
    assert.equal((await post(manager,ticketPath+'/advance',{fromStage,stage,version:(await getCard()).version})).status,200);
  }
  assert.equal((await post(manager,ticketPath+'/items',{title:'复核测试数据'})).status,201);
  const readProject = async id => (await board(manager)).projects.find(p=>p.id===id);
  const accept = {...scope,type:'acceptance',result:'passed',releaseVersion:'一期',evidence:'仅旧项目可见的验收签收件',
    version:(await getCard()).version,projectVersion:(await readProject(sourceId)).version};
  assert.equal((await post(manager,ticketPath+'/confirmations',accept)).status,201);
  const delivered = await post(manager,'/api/cards',{title:'已交付的培训',owner:manager.name,projectId:sourceId,stage:'dev'});
  const secondPath = '/api/cards/'+delivered.body.id;
  assert.equal((await patch(manager,secondPath,{version:1,stage:'done'})).status,200);
  const before = await board(manager);
  const source = before.projects.find(p=>p.id===sourceId);
  const target = before.projects.find(p=>p.id===targetId);
  const move = deletePayload(source,target);
  assert.equal((await api(manager,path,'DELETE',deletePayload(source))).status,400);
  for (const wrong of [sourceId, 99999999, 0, String(targetId)]) {
    assert.ok([400,404].includes((await api(manager,path,'DELETE',{...move,targetProjectId:wrong})).status));
  }
  assert.deepEqual((await board(manager)).cards,before.cards);
  assert.deepEqual(await api(manager,path,'DELETE',move),{status:200,body:{ok:true,movedCount:2,targetProjectId:targetId}});
  const after = await board(manager);
  assert.deepEqual(after.projects.map(p=>p.id),[targetId]);
  assert.deepEqual(after.cards.map(c=>c.id),before.cards.map(c=>c.id));
  const columns = snapshot => snapshot.stages.map(({id,name,role,wip})=>({id,name,role,wip}));
  assert.deepEqual(columns(after),columns(before));
  assert.deepEqual(after.metrics,before.metrics);
  assert.deepEqual(after.projects[0].requirementDoc,target.requirementDoc);
  assert.deepEqual(after.projects[0].confirmations,target.confirmations);
  for (const original of before.cards) {
    const moved = after.cards.find(c=>c.id===original.id);
    assert.equal(moved.projectId,targetId);
    assert.ok(moved.version>original.version);
    for (const key of ['stage','owner','kind','title','description','priority','blocked','ready','due','created','items','requirementDoc']) {
      assert.deepEqual(moved[key],original[key],key);
    }
    assert.deepEqual(moved.history.slice(-original.history.length),original.history);
    assert.equal(moved.history[0].action,'项目迁移');
    assert.equal(moved.history[0].actor,manager.name);
  }
  const moved = await getCard();
  assert.equal(moved.confirmationStatus.scope,'missing');
  assert.notEqual(moved.confirmationStatus.acceptance,'passed');
  assert.ok(moved.confirmations.some(row => row.projectId===sourceId && row.evidence===accept.evidence));
  assert.equal(moved.confirmationRecordIds.acceptance,null);
  assert.equal((await post(manager,ticketPath+'/advance',{fromStage:'test',stage:'done',version:moved.version})).status,409);
  assert.deepEqual((await board(owner)).cards,[]);
  const targetMember = await board(developer);
  assert.equal(targetMember.cards.length,2);
  assert.doesNotMatch(JSON.stringify(targetMember),/仅原项目可见的范围依据|仅旧项目可见的验收签收件/);
  assert.equal((await api(manager,'/api/card-creations/'+draft.requestId)).body.id,cardId);
  assert.deepEqual(await post(manager,'/api/cards',draft),{status:200,body:{ok:true,id:cardId}});
  const fresh = await post(manager,'/api/cards',{...draft,requestId:crypto.randomUUID()});
  assert.equal(fresh.status,400);
  const hiddenReceipt = await api(owner,'/api/card-creations/'+draft.requestId);
  const hiddenRetry = await post(owner,'/api/cards',draft);
  for (const hidden of [hiddenReceipt,hiddenRetry]) {
    assert.ok(hidden.status>=400,JSON.stringify(hidden));
    assert.equal(hidden.body.id,undefined);
    assert.ok(!hidden.body.error.includes('#'+cardId),hidden.body.error);
  }
  assert.equal((await board(manager)).cards.length,2);
});

test('删除按已核对的卡片集合和接收项目版本执行，事务中途失败会回滚所有迁移', async t => {
  const {sqlite, api, board, project, post, patch} = team(t);
  const id = await project(owner,'待迁移的项目'), targetId = await project(manager,'接收项目');
  const path = '/api/projects/'+id;
  const preview = async () => {
    const all = (await board(manager)).projects;
    return deletePayload(all.find(p=>p.id===id),all.find(p=>p.id===targetId));
  };
  const original = await post(manager,'/api/cards',{title:'先登记的工作项',projectId:id});
  const first = await preview();
  await post(manager,'/api/cards',{title:'确认窗口打开后增加的工作项',projectId:id});
  await patch(manager,'/api/cards/'+original.body.id,{version:1,projectId:targetId});
  assert.equal((await api(manager,path,'DELETE',first)).status,409);
  const second = await preview();
  await patch(manager,'/api/projects/'+targetId,{version:second.targetVersion,title:'接收项目改名'});
  assert.equal((await api(manager,path,'DELETE',second)).status,409);
  const valid = await preview();
  const before = await board(manager);
  sqlite.exec("CREATE TRIGGER fail_final_project_delete BEFORE DELETE ON projects BEGIN SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed'); END");
  const rejected = await api(manager,path,'DELETE',valid);
  assert.ok(rejected.status>=400);
  assert.deepEqual((await board(manager)).projects,before.projects);
  assert.deepEqual((await board(manager)).cards,before.cards);
  sqlite.exec('DROP TRIGGER fail_final_project_delete');
  const race = await Promise.all([api(manager,path,'DELETE',valid),api(manager,path,'DELETE',valid)]);
  assert.equal(race.filter(response=>response.status===200).length,1);
  assert.ok(race.every(response=>[200,404,409].includes(response.status)));
  assert.ok((await board(manager)).cards.every(c=>c.projectId===targetId));
});

test('实名成员新建总需求，项目负责人和管理员可修改，CAS 保护并发编辑', async t => {
  const { api, requests, project, post, patch, board } = team(t);
  const before = await board();
  assert.deepEqual(before.projects, []);
  assert.equal((await post({}, '/api/projects', { title: '访客不能建项' })).status, 403);
  assert.equal((await post(owner, '/api/projects', { title: 'x', owner: '冒用他人' })).status, 403);
  for (const body of [{}, { title: '' }, { title: '长'.repeat(161) },
    { title: 'x', requirementDoc: { extra: '未知' } }, { title: 'x', requirementDoc: null }, { title: 'x', requestId: '错' }]) {
    assert.equal((await post(owner, '/api/projects', body)).status, 400);
  }
  const id = await project(owner, '门店库存系统');
  const path = '/api/projects/' + id;
  let snapshot = await board();
  assert.deepEqual(snapshot.cards, before.cards);
  assert.deepEqual(snapshot.stages, before.stages);
  assert.deepEqual(snapshot.metrics, before.metrics);
  const [record] = snapshot.projects;
  assert.equal(record.owner, owner.name);
  assert.equal(record.version, 1);
  assert.deepEqual(record.requirementDoc, brief);
  assert.ok(Number.isFinite(Date.parse(record.created)));
  assert.ok(Number.isFinite(Date.parse(record.updated)));
  assert.ok(!('creation_fingerprint' in record) && !('request_key' in record));
  assert.equal((await patch(developer, path, { version: 1, title: '由其他人代改' })).status, 404);
  assert.equal((await patch(manager, path, { version: 1, owner: '' })).status, 400);
  assert.equal((await patch(owner, path, { version: 1 })).status, 400);
  const races = await Promise.all([
    patch(owner, path, { version: 1, title: '店管系统' }),
    requests()(manager, path, 'PATCH', { version: 1, title: '仓储系统' }),
  ]);
  assert.deepEqual(races.map(r => r.status).sort(), [200,409]);
  snapshot = await board();
  assert.equal(snapshot.projects[0].version, 2);
  assert.deepEqual(snapshot.projects[0].requirementDoc, brief);
  assert.equal((await patch(manager, path, { version: 2, requirementDoc: { scope: '入库' } })).status, 200);
  assert.deepEqual((await board()).projects[0].requirementDoc, { ...blank, scope: '入库' });
  assert.equal((await api(owner, '/api/projects/999999', 'PATCH', { version: 1, title: '已删除' })).status, 404);
});

test('管理员按账号指派与改派项目负责人，保留客户确认、其他文档和重试回执', async t => {
  const { sqlite, api, post, patch } = team(t);
  const data = { title: '校务系统', requirementDoc: brief, requestId: crypto.randomUUID(), owner: owner.name };
  const { status, body } = await post(manager, '/api/projects', data);
  assert.equal(status, 201);
  const path = '/api/projects/' + body.id;
  const read = async () => (await api(manager)).body.projects.find(p => p.id === body.id);
  assert.equal((await read()).owner, owner.name);
  assert.equal((await patch(owner, path, { version: 1, owner: developer.name })).status, 403);
  for (const invalid of [null, '', '  ', '名:字', '长'.repeat(81)]) {
    assert.equal((await patch(manager, path, { version: 1, owner: invalid })).status, 400);
  }
  assert.equal((await post(owner, path + '/confirmations', { type: 'scope', result: 'confirmed',
    version: 1, customerContact: '教务主任', confirmedOn: '2026-11-30', evidence: '已确认的验收单' })).status, 201);
  const previous = await read();
  assert.equal((await patch(manager, path, { owner: developer.name, version: previous.version })).status, 200);
  assert.equal((await patch(manager, path, { owner: manager.name, version: previous.version })).status, 409);
  const next = await read();
  assert.equal(next.owner, developer.name);
  assert.deepEqual(next.requirementDoc, previous.requirementDoc);
  assert.deepEqual(next.confirmations, previous.confirmations);
  assert.deepEqual(next.confirmationStatus, previous.confirmationStatus);
  assert.equal((await patch(developer, path, { title: '校务系统二期', version: next.version })).status, 200);
  assert.equal((await read()).owner, developer.name);
  assert.deepEqual(await post(manager, '/api/projects', data), { status: 200, body: { ok: true, id: body.id } });
  assert.equal((await post(manager, '/api/projects', { ...data, owner: developer.name })).status, 409);
  const oldDraft = { title: '旧草稿', requestId: crypto.randomUUID() };
  const old = await post(manager, '/api/projects', oldDraft);
  assert.equal(old.status, 201);
  const legacySignature = createHash('sha256').update(JSON.stringify([manager.name, oldDraft.title, blank])).digest('hex');
  assert.equal(sqlite.prepare('SELECT creation_fingerprint FROM projects WHERE id=?').get(old.body.id).creation_fingerprint, legacySignature);
  assert.deepEqual(await post(manager, '/api/projects', { ...oldDraft, owner: manager.name }), { status: 200, body: old.body });
});

test('创建回执持久保留，首次创建后修改内容也能安全回放，独立同名项目各有编号', async t => {
  const { sqlite, post, patch, board, requests } = team(t);
  const requestId = crypto.randomUUID();
  const data = { title: '同名客户门户', requirementDoc: brief, requestId };
  const races = await Promise.all(Array.from({ length: 6 }, () => requests()(owner, '/api/projects', 'POST', data)));
  assert.deepEqual(races.map(r => r.status).sort(), [200,200,200,200,200,201]);
  const id = races[0].body.id;
  assert.ok(races.every(r => r.body.id === id));
  assert.equal((await patch(owner, '/api/projects/' + id, { version: 1, title: '项目名称已变更' })).status, 200);
  const reopened = requests(d1Adapter(sqlite));
  const reorder = Object.fromEntries(Object.entries(brief).reverse());
  assert.deepEqual(await reopened(owner, '/api/projects', 'POST', { ...data, requirementDoc: reorder }),
    { status: 200, body: { ok: true, id } });
  assert.equal((await post(owner, '/api/projects', { ...data, title: '新输入' })).status, 409);
  assert.equal((await post(developer, '/api/projects', data)).status, 409);
  assert.equal((await board()).projects.length, 1);
  const other = await post(developer, '/api/projects', { ...data, requestId: crypto.randomUUID() });
  assert.equal(other.status, 201);
  assert.notEqual(other.body.id, id);
});

test('项目负责人及项目成员能看全项目；卡片操作、创建回执和交付指标遵循可见范围', async t => {
  const { project, post, patch, board, api } = team(t);
  const outsider = {name: '非项目成员'};
  const own = await project(owner, '参与的项目');
  const other = await project(manager, '另一个客户的项目');
  const add = async (title, projectId, extra = {}) => {
    const created = await post(manager, '/api/cards', {title, projectId, ...extra});
    assert.equal(created.status, 201, JSON.stringify(created));
    return created.body.id;
  };
  const assigned = await add('本人负责的阶段', own, {owner: developer.name, stage:'dev'});
  const sibling = await add('同项目其他人负责的阶段', own, {owner:owner.name});
  const requestId = crypto.randomUUID();
  const hidden = await add('仅限另一项目的卡片', other, {stage:'dev', requestId});
  const hiddenPath = '/api/cards/' + hidden;
  const record = await post(manager, hiddenPath + '/items', { title:'另一项目的交付清单' });
  assert.equal(record.status, 201);
  const confirmation = {version:1, type:'scope', result:'confirmed', confirmedOn:'2026-01-01', customerContact:'联系人', evidence:'另一项目的确认邮件'};
  assert.equal((await post(manager, '/api/projects/' + other + '/confirmations', confirmation)).status, 201);

  for (const member of [owner, developer]) {
    const snapshot = await board(member);
    assert.deepEqual(snapshot.projects.map(p => p.id), [own]);
    assert.deepEqual(snapshot.cards.map(c => c.id), [assigned,sibling]);
    assert.doesNotMatch(JSON.stringify(snapshot), /另一个客户|仅限另一项目|另一项目的/);
  }
  const boss = await board(manager);
  assert.deepEqual(boss.projects.map(p => p.id), [own,other]);
  assert.deepEqual(boss.cards.map(c => c.id), [assigned,sibling,hidden]);
  for (const viewer of [outsider, {}]) {
    const snapshot = await board(viewer);
    assert.deepEqual(snapshot.projects, []);
    assert.deepEqual(snapshot.cards, []);
  }
  const denied = response => assert.ok([403,404].includes(response.status), JSON.stringify(response));
  assert.equal((await patch(developer, '/api/cards/' + sibling, {version:1, blocked:'他人卡片'})).status, 403);
  denied(await api(developer, '/api/card-creations/' + requestId));
  assert.equal((await post(developer, '/api/cards', {title:'无关联', projectId:other})).status,400);
  assert.equal((await patch(developer, '/api/cards/' + assigned, {version:1, projectId:other})).status,400);
  denied(await patch(developer, hiddenPath, {version:2, owner:developer.name}));
  denied(await post(developer, hiddenPath + '/items', {title:'无关联'}));
  denied(await post(developer, hiddenPath + '/advance', {version:2, fromStage:'dev', stage:'test'}));
  denied(await post(developer, '/api/projects/' + other + '/confirmations', {...confirmation,version:2}));
  assert.deepEqual((await board(manager)).cards, boss.cards);

  assert.equal((await patch(manager, '/api/stages/dev', {previousWip:4,wip:2})).status, 200);
  assert.equal((await board(developer)).stages.find(s => s.id === 'dev').atCapacity, true);
  assert.equal((await patch(manager, hiddenPath, {version:2, stage:'done'})).status, 200);
  assert.equal((await board(developer)).metrics.throughput7, 0);
  assert.equal((await board(manager)).metrics.throughput7, 1);
  assert.equal((await patch(manager, '/api/cards/' + assigned, {version:1, owner:owner.name})).status, 200);
  assert.deepEqual((await board(developer)).projects, []);
  assert.deepEqual((await board(developer)).cards, []);
});

test('卡片可加入、切换或退出可见项目，文档和旧回执不变，跨项目写按卡权限检查', async t => {
  const { sqlite, project, post, patch, board } = team(t);
  const first = await project(owner, '一期');
  const second = await project(manager, '二期');
  for (const projectId of [first,second]) {
    assert.equal((await post(manager,'/api/cards',{title:'分配给项目成员',projectId,owner:developer.name})).status,201);
  }
  const requestId = crypto.randomUUID();
  const payload = { title: '扫码入库', owner: developer.name, requestId };
  const created = await post(developer, '/api/cards', payload);
  assert.equal(created.status, 201);
  const id = created.body.id;
  const path = '/api/cards/' + id;
  const before = (await board(manager)).cards.find(c => c.id === id);
  assert.equal(before.projectId, null);
  const originalDigest = createHash('sha256').update(JSON.stringify([payload.title,'','任务',developer.name,'P2','','',0,null])).digest('hex');
  assert.equal(sqlite.prepare('SELECT fingerprint FROM card_creation_receipts WHERE request_key=?').get(requestId).fingerprint, originalDigest);
  assert.deepEqual(await post(developer, '/api/cards', { ...payload, projectId: null }), { status: 200, body: { ok: true, id } });
  assert.equal((await patch(owner, path, { version: 1, projectId: first })).status, 404);
  for (const projectId of ['1', 0, 1.5, true, 912345]) {
    assert.equal((await patch(developer, path, { version: 1, projectId })).status, 400);
    assert.equal((await post(developer, '/api/cards', { title: '非法归属', projectId })).status, 400);
  }
  assert.deepEqual((await board(manager)).cards.find(c => c.id === id), before);
  assert.equal((await patch(developer, path, { version: 1, projectId: first })).status, 403);
  assert.equal((await patch(manager, path, { version: 1, projectId: first })).status, 200);
  assert.equal((await patch(manager, path, { version: 1, projectId: second })).status, 409);
  assert.equal((await patch(manager, path, { version: 2, projectId: second })).status, 200);
  assert.equal((await patch(developer, path, { version: 3, description: '设备流程' })).status, 200);
  assert.equal((await board(manager)).cards.find(c => c.id === id).projectId, second);
  assert.equal((await patch(developer, path, { version: 4, projectId: null })).status, 403);
  assert.equal((await patch(manager, path, { version: 4, projectId: null })).status, 200);
  assert.equal((await board(manager)).cards.find(c => c.id === id).projectId, null);
  const linked = { title: '盘点清单', owner: developer.name, requirementDoc: { scope: '单卡范围' }, requestId: crypto.randomUUID(), projectId: first };
  const direct = await post(developer, '/api/cards', linked);
  assert.equal(direct.status, 201);
  assert.equal((await post(developer, '/api/cards', linked)).status, 200);
  assert.equal((await post(developer, '/api/cards', { ...linked, projectId: second })).status, 409);
  const finalState = await board(manager);
  assert.deepEqual(finalState.projects.map(p => p.version), [1,1]);
  assert.equal(finalState.projects[0].requirementDoc.scope, brief.scope);
  const card = finalState.cards.find(c => c.id === direct.body.id);
  assert.equal(card.projectId, first);
  assert.equal(card.requirementDoc.scope, '单卡范围');
  assert.deepEqual(finalState.metrics, { throughput7: 0, cycleDays: null });
  assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(), []);
});

test('独立工作项按负责人或未指派时的创建人显示，改派后立即更新可见范围', async t => {
  const { post, patch, board, api } = team(t);
  const requestId = crypto.randomUUID();
  const unassigned = await post(owner, '/api/cards', {title:'独立需求草稿', requestId});
  const assigned = await post(manager, '/api/cards', {title:'已指派工单', owner:developer.name});
  assert.equal(unassigned.status,201);
  assert.equal(assigned.status,201);
  const id = unassigned.body.id;
  const delegated = assigned.body.id;
  const ids = async viewer => (await board(viewer)).cards.map(card => card.id);
  assert.deepEqual(await ids(owner), [id]);
  assert.deepEqual(await ids(developer), [delegated]);
  assert.deepEqual(await ids(manager), [id, delegated]);
  assert.deepEqual(await ids({}), []);
  assert.equal((await api(owner, '/api/card-creations/' + requestId)).status,200);
  assert.equal((await patch(manager,'/api/cards/' + id,{version:1, owner:developer.name})).status,200);
  assert.deepEqual(await ids(owner), []);
  assert.deepEqual(await ids(developer), [id, delegated]);
  assert.equal((await api(owner, '/api/card-creations/' + requestId)).status,404);
  assert.equal((await patch(manager,'/api/cards/' + id,{version:2, owner:''})).status,200);
  assert.deepEqual(await ids(owner), [id]);
  assert.deepEqual(await ids(developer), [delegated]);
});

test('旧项目字段并发升级，仅增加未分配归属，旧卡版本、内容与交付记录全部保持', async t => {
  const { sqlite, board, requests } = team(t, true);
  const previous = await board(manager);
  // Remove only features absent from the previous release, inside this in-memory fixture.
  for (const type of ['trigger', 'view', 'table']) {
    const objects = sqlite.prepare(`SELECT name FROM sqlite_master WHERE type=? AND
      (name GLOB 'confirmation_*' OR name GLOB 'plan_*' OR name GLOB 'daily_*' OR name IN ('project_plans','project_participants'))`).all(type);
    for (const { name } of objects) sqlite.exec('DROP ' + type + ' "' + name.replaceAll('"', '""') + '"');
  }
  sqlite.exec(`DROP TRIGGER IF EXISTS card_membership_insert; DROP TRIGGER IF EXISTS card_membership_update;
    DROP TRIGGER IF EXISTS card_membership_delete; DROP TRIGGER IF EXISTS project_membership_insert;
    DROP TRIGGER IF EXISTS remember_deleted_project;
    DROP TABLE IF EXISTS project_memberships; DROP TABLE IF EXISTS deleted_project_requests;
    DROP INDEX IF EXISTS cards_owner_project_idx; ALTER TABLE cards DROP COLUMN projectId; DROP TABLE projects`);
  const original = sqlite.prepare('SELECT * FROM cards ORDER BY id').all();
  const snapshots = await Promise.all(Array.from({ length: 8 }, () => requests()(manager)));
  for (const { status, body } of snapshots) {
    assert.equal(status, 200);
    assert.deepEqual(body.projects, []);
    assert.deepEqual(body.metrics, previous.metrics);
    assert.deepEqual(body.stages, previous.stages);
    assert.deepEqual(body.cards.map(c => [c.id, c.projectId, c.version]), original.map(c => [c.id, null, c.version]));
    assert.ok(body.cards.every(c => c.confirmations.length === 0));
  }
  const migrated = sqlite.prepare('SELECT * FROM cards ORDER BY id').all().map(({ projectId, ...rest }) => rest);
  assert.deepEqual(migrated, original.map(c => ({ ...c })));
  assert.ok(sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='cards_owner_project_idx'").get());
});

test('标准四列只前置一次客户需求；保留已排期卡、客户依据、项目、列限额和创建回执', async t => {
  const { sqlite, api, requests, project, post, patch, board } = team(t);
  const projectId = await project(owner, '仓储一期');
  const request = { title: '库位盘点', kind: '需求', projectId, requestId: crypto.randomUUID(), owner: owner.name,
    requirementDoc: { scope: '按库位盘点', acceptance: '核对三种货物' } };
  const first = await post(owner, '/api/cards', request);
  assert.equal(first.status, 201);
  const path = '/api/cards/' + first.body.id;
  assert.equal((await post(owner, '/api/projects/' + projectId + '/confirmations', { type: 'scope',
    result: 'confirmed', version: 1, customerContact: '王主管', confirmedOn: '2026-01-01', evidence: '客户邮件确认' })).status, 201);
  assert.equal((await post(owner, path + '/advance', { fromStage: 'intake', stage: 'backlog', version: 1 })).status, 200);
  assert.equal((await post(owner, path + '/items', { title: '准备盘点样单' })).status, 201);
  assert.equal((await patch(manager, '/api/stages/backlog', { previousWip: 20, wip: 39 })).status, 200);
  const removeIntake = state => api(manager, '/api/stages/intake', 'DELETE', {
    expectedRevision: state.stages.find(s => s.id === 'intake').revision,
    targetStage: null,
  });
  assert.equal((await removeIntake(await board(manager))).status, 200);
  const previous = await board(manager);
  assert.deepEqual(previous.stages.map(s => s.id), ['backlog','dev','test','done']);
  // Simulate the legacy confirmation trigger names and stage-role trigger,
  // alongside the populated old schema and the missing intake migration.
  sqlite.exec(`DROP TABLE service_intake_v1;
    DROP TRIGGER confirmation_initial_stage_v2; DROP TRIGGER confirmation_stage_guard_v2;
    CREATE TRIGGER confirmation_initial_stage BEFORE INSERT ON cards WHEN 0 BEGIN SELECT 1; END;
    CREATE TRIGGER confirmation_stage_guard BEFORE UPDATE OF stage ON cards WHEN 0 BEGIN SELECT 1; END;
    DROP TRIGGER stage_meta_insert;
    CREATE TRIGGER stage_meta_insert AFTER INSERT ON stages BEGIN
      INSERT INTO stage_meta(stage_id,role) VALUES (NEW.id,'active'); END;`);
  const snapshots = await Promise.all(Array.from({ length: 6 }, () => requests()(manager)));
  for (const result of snapshots) {
    assert.equal(result.status, 200);
    const { stages, ...unchanged } = result.body;
    assert.deepEqual(stages.slice(1), previous.stages);
    assert.deepEqual(unchanged, Object.fromEntries(Object.entries(previous).filter(([key]) => key !== 'stages')));
    const [entry] = stages;
    assert.deepEqual([entry.id,entry.name,entry.role,entry.wip], ['intake','客户需求','queued',10]);
  }
  assert.deepEqual(await post(owner, '/api/cards', request), { status: 200, body: { ok: true, id: first.body.id } });
  assert.equal((await post(manager, '/api/cards', { title: '不得绕开新入口', kind: '需求', stage: 'backlog' })).status, 409);
  assert.equal((await removeIntake(snapshots[0].body)).status, 200);
  const restarted = await requests()(manager);
  assert.deepEqual(restarted.body, previous);
  assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(), []);
});

test('整板返回项目、工作项和客户确认的同一数据库快照', async t => {
  const { sqlite, project, requests, post } = team(t);
  const id = await project(owner, '官网改版');
  const result = await post(owner, '/api/projects/' + id + '/confirmations', {
    type: 'scope', result: 'confirmed', version: 1, customerContact: '王主管', confirmedOn: '2026-01-01', evidence: '王主管邮件确认',
  });
  assert.equal(result.status, 201);
  assert.equal((await post(owner, '/api/cards', { title: '首页', kind: '需求', projectId: id })).status, 201);
  const adapter = d1Adapter(sqlite);
  const batches = [];
  const client = requests({
    ...adapter, batch(statements) {
      batches.push(statements.map(stmt => stmt.sql));
      return adapter.batch(statements);
    },
  });
  const { body } = await client();
  assert.equal(body.cards[0].confirmationStatus.scope, 'confirmed');
  assert.equal(body.projects[0].confirmations[0].id, result.body.id);
  const [snapshot] = batches.filter(batch => batch.some(sql => sql.includes('FROM deliveries')));
  for (const source of ['FROM projects', 'FROM cards', 'FROM confirmation_project_status',
    'FROM confirmation_card_status', 'FROM confirmation_records']) {
    assert.ok(snapshot.some(sql => sql.includes(source)), source);
  }
});
