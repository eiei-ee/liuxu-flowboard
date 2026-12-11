import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { handleApi } from '../server/board.mjs';
import { d1Adapter } from '../server/local-db.mjs';
import worker from '../server/site.mjs';

const seven = [
  ['backlog','待办',21], ['ready','就绪',8], ['dev','开发中',1], ['selftest','自测',2],
  ['test','测试',3], ['uat','UAT 验收',2], ['done','已上线',77],
];
const six = [
  ['backlog','需求池',13], ['ready','待开发',7], ['dev','开发中',1],
  ['test','测试验收',3], ['release','待发布',2], ['done','已上线',48],
];
const viewer = {name:'项目经理', manager:true, demoIdentity:false};
function oldBoard(t, stages, cardStages) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE board_settings (singleton INTEGER PRIMARY KEY, demo INTEGER NOT NULL);
    INSERT INTO board_settings VALUES (1,0);
    CREATE TABLE stages (id TEXT PRIMARY KEY, name TEXT NOT NULL, position INTEGER NOT NULL, wip INTEGER NOT NULL);
    CREATE TABLE cards (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, description TEXT NOT NULL,
      kind TEXT NOT NULL, owner TEXT NOT NULL, priority TEXT NOT NULL, due TEXT NOT NULL, blocked TEXT NOT NULL,
      ready INTEGER NOT NULL, stage TEXT NOT NULL REFERENCES stages(id), version INTEGER NOT NULL DEFAULT 1,
      created TEXT NOT NULL, updated TEXT NOT NULL, started TEXT);
    CREATE TABLE work_items (id INTEGER PRIMARY KEY, card_id INTEGER REFERENCES cards(id) ON DELETE CASCADE,
      title TEXT NOT NULL, done INTEGER NOT NULL, version INTEGER NOT NULL);
    CREATE TABLE deliveries (card_id INTEGER PRIMARY KEY, released TEXT NOT NULL, started TEXT);
    INSERT INTO deliveries VALUES (913,'2026-02-03','2026-01-01');`);
  stages.forEach(([id,name,wip],i) => db.prepare('INSERT INTO stages VALUES (?,?,?,?)').run(id,name,i,wip));
  cardStages.forEach((id,i) => db.prepare(`INSERT INTO cards
    (id,title,description,kind,owner,priority,due,blocked,ready,stage,version,created,updated,started)
    VALUES (?,?,'保留交付说明','Bug','旧负责人','P1','2027-03-01','等客户提供日志',1,?,7,
    '2025-05-01T14:00:00Z','2025-05-03T15:00:00Z','2025-05-02T16:00:00Z')`).run(100+i, '历史工作项'+i, id));
  if (cardStages.length) db.exec("INSERT INTO work_items VALUES (1009,100,'已填写的验收检查',1,4)");
  db.exec(`CREATE TRIGGER cards_capacity_move BEFORE UPDATE OF stage ON cards
    WHEN NEW.stage<>OLD.stage AND (SELECT count(*) FROM cards WHERE stage=NEW.stage)>=(SELECT wip FROM stages WHERE id=NEW.stage)
    BEGIN SELECT RAISE(ABORT,'BOARD_WIP_FULL'); END;`);
  const rows = table => db.prepare('SELECT * FROM '+table+' ORDER BY 1').all();
  const api = async (path='/api/board', method='GET', body) => {
    const response = await handleApi(new Request('https://test.invalid'+path, {
      method, headers:{'Content-Type':'application/json'}, body:body && JSON.stringify(body),
    }), d1Adapter(db), {seedDemo:true, viewer});
    return {status:response.status, board:await response.json()};
  };
  return {db,rows,api};
}

for (const [label,layout,sources] of [
  ['seven-column',seven,['ready','dev','selftest','test','uat','done']],
  ['six-column',six,['ready','dev','test','release','done']],
]) {
  test(label+' upgrades preserve work, configured capacity and history across concurrent cold starts', async t => {
    const beforeCustom = ['stage-before-test','交付报价核查',17], endCustom = ['stage-end','收款确认',5];
    const cols = [...layout];
    cols.splice(cols.findIndex(s => s[0]==='test'),0,beforeCustom);
    const {db,api,rows} = oldBoard(t,[...cols,endCustom], [...sources,'stage-before-test','stage-end']);
    const original = rows('cards'), deliveries = rows('deliveries'), items = rows('work_items');
    const destinations = {ready:'backlog',selftest:'dev',test:'dev',uat:'test',release:'test'};
    const reads = await Promise.all(Array.from({length:8}, () => api()));
    for (const {status,board} of reads) {
      assert.equal(status,200);
      assert.deepEqual(board.stages.map(s => [s.id,s.name,s.wip]), [
        ['backlog','待开发',layout[0][2]], ['dev','开发中',1], beforeCustom,
        ['test','待客户验收',3], ['done','已交付',layout.at(-1)[2]], endCustom,
      ]);
      assert.equal(board.demo,false);
      assert.equal(board.cards.length,original.length);
      assert.ok(board.cards.every(c => c.history.length===0));
    }
    const result = rows('cards');
    original.forEach((c,i) => {
      // The custom column immediately before internal testing must recheck the new handoff.
      const recheck = c.stage!=='stage-end';
      assert.deepEqual({...result[i]}, {...c, stage:destinations[c.stage]??c.stage,
        version:c.version+Number(recheck), ready:recheck?0:c.ready, requirementDoc:'{}', projectId:null});
    });
    assert.deepEqual(rows('deliveries'),deliveries);
    assert.deepEqual(rows('work_items'),items);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
    assert.ok(result.filter(c => c.stage==='dev').length>1);
    const waiting = original.find(c => c.stage==='ready');
    assert.equal((await api('/api/cards/'+waiting.id,'PATCH',{stage:'dev',version:waiting.version+1})).status,409);
    assert.equal((await api('/api/cards/'+waiting.id,'PATCH',{title:'过期的更改',version:waiting.version})).status,409);
    const native = (await api('/api/cards','POST',{title:'新交付单',stage:'test'})).board.id;
    assert.ok(native);
    assert.equal((await api()).board.cards.find(c=>c.id===native).stage,'test');
    assert.deepEqual(rows('cards').slice(0,result.length),result);
  });
}

test('deleted presets, empty boards and conflicting custom names stay intact', async t => {
  const {db,api} = oldBoard(t,[
    ['stage-own','待开发',9], ['backlog','待办',12], ['test','内部测试',2], ['uat','UAT 验收',2], ['done','已上线',25],
  ], ['test','uat']);
  let board = (await api()).board;
  assert.deepEqual(board.stages.map(s=>s.id), ['stage-own','backlog','legacy-internal-test','test','done']);
  assert.equal(board.stages[0].name,'待开发');
  assert.equal(board.stages[1].name,'待开发（预设）');
  assert.equal(board.stages[2].wip,2);
  assert.deepEqual(board.cards.map(c=>c.stage),['legacy-internal-test','test']);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  const removedTargets = oldBoard(t,[seven[1],seven[5]],['ready','uat']);
  board = (await removedTargets.api()).board;
  assert.deepEqual(board.stages.map(s=>s.id),['ready','uat']);
  assert.deepEqual(board.cards.map(c=>c.stage),['ready','uat']);
  assert.ok(board.cards.every(c=>!c.ready));
  const empty = oldBoard(t,[],[]);
  assert.deepEqual((await empty.api()).board.stages,[]);
  assert.deepEqual((await empty.api()).board.cards,[]);
});

test('Worker API initializes an old board through its D1 binding', async t => {
  const {db,rows} = oldBoard(t,seven,['ready','selftest','test','uat','done']);
  const deliveries = rows('deliveries');
  const env = {DB:d1Adapter(db),FLOW_SITE_MEMBERS:JSON.stringify({admin:'test-fixture'}),FLOW_MANAGER:'admin'};
  const request = () => worker.fetch(new Request('https://test.invalid/api/board',{
    headers:{Authorization:'Basic '+btoa('admin:test-fixture')},
  }),env);
  const snapshots = await Promise.all(Array.from({length:4},request));
  for (const response of snapshots) {
    assert.equal(response.status,200);
    const board = await response.json();
    assert.deepEqual(board.stages.map(s=>s.id),['intake','backlog','dev','test','done']);
    assert.deepEqual(board.cards.map(c=>c.stage),['backlog','dev','dev','test','done']);
    assert.deepEqual(board.cards.map(c=>c.version),[8,8,8,8,8]);
  }
  assert.deepEqual(rows('deliveries'),deliveries);
});

test('已经定制的服务流程保留原首列和排列顺序', async t => {
  const standard = [['backlog','待开发',17],['dev','开发中',4],['test','待客户验收',3],['done','已交付',11]];
  const layouts = [
    [['stage-customer','客户需求',7], ...standard],
    [standard[0], standard[2], standard[1], standard[3]],
    standard.slice(1),
    [],
  ];
  for (const layout of layouts) {
    const { db, api } = oldBoard(t,layout,layout.length ? [layout[0][0]] : []);
    db.exec('CREATE TABLE service_workflow_v1 (applied INTEGER PRIMARY KEY); INSERT INTO service_workflow_v1 VALUES (1)');
    const reads = await Promise.all([api(),api()]);
    for (const { status,board } of reads) {
      assert.equal(status,200);
      assert.deepEqual(board.stages.map(s=>[s.id,s.name,s.wip]),layout);
      assert.deepEqual(board.cards.map(c=>c.stage),layout.length ? [layout[0][0]] : []);
    }
  }
});

test('an interrupted upgrade rolls back the item moves, capacity trigger and completion marker', async t => {
  const {db,api,rows} = oldBoard(t,seven,['dev','test','uat']);
  const oldCards = rows('cards'), oldStages = rows('stages');
  db.exec(`CREATE TRIGGER simulate_failure BEFORE DELETE ON stages WHEN OLD.id='uat'
    BEGIN SELECT RAISE(ABORT,'forced test failure'); END`);
  const logged = t.mock.method(console,'error',()=>{});
  assert.equal((await api()).status,500);
  assert.match(String(logged.mock.calls[0].arguments[1]),/forced test failure/);
  assert.deepEqual(rows('cards'),oldCards);
  assert.deepEqual(rows('stages'),oldStages);
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('service_workflow_v1','service_stage_plan')").get().n,0);
  assert.throws(()=>db.prepare("UPDATE cards SET stage='dev' WHERE stage='test'").run(),/BOARD_WIP_FULL/);
  db.exec('DROP TRIGGER simulate_failure');
  assert.equal((await api()).status,200);
  assert.deepEqual(rows('cards').map(c=>c.stage),['dev','dev','test']);
});
