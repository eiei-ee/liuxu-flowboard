import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { handleApi } from '../server/board.mjs';
import { d1Adapter } from '../server/local-db.mjs';

const owner = {name:'交付经办人', manager:false};
const manager = {name:'项目经理', manager:true};
const colleague = {name:'其他经办人', manager:false};
const scope = {type:'scope', result:'confirmed', customerContact:'何女士', confirmedOn:'2025-04-02', evidence:'客户邮件，主题《一期范围确认》'};
const pass = {type:'acceptance', result:'passed', customerContact:'何女士', confirmedOn:'2025-04-03', evidence:'签收邮件第 2 封', releaseVersion:'v1.2.0'};
const returned = {...pass, result:'returned', feedback:'请修正跨月退款', evidence:'客户复核邮件'};

function fixture(t, seedDemo=false) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(()=>sqlite.close());
  sqlite.exec('PRAGMA foreign_keys=ON');
  async function api(method='GET', path='/api/board', body, viewer=owner) {
    const response = await handleApi(new Request('https://test.invalid'+path, {
      method, headers:{'Content-Type':'application/json'}, body:body===undefined ? undefined : JSON.stringify(body),
    }),d1Adapter(sqlite),{seedDemo,viewer});
    return {status:response.status, body:await response.json()};
  }
  const register = (path,version,payload,actor) => api('POST',path+'/confirmations',{version,...payload},actor);
  const board = async () => {
    const result=await api(); assert.equal(result.status,200,JSON.stringify(result)); return result.body;
  };
  const card = async id => (await board()).cards.find(c=>c.id===id);
  const project = async id => (await board()).projects.find(p=>p.id===id);
  const create = async (entity,extra={}) => {
    const response=await api('POST','/api/'+entity,{title:'客户对账', ...extra});
    assert.equal(response.status,201,JSON.stringify(response));
    return response.body.id;
  };
  const advance = async (id,fromStage,stage) => api('POST','/api/cards/'+id+'/advance',{version:(await card(id)).version,fromStage,stage});
  return {sqlite,api,register,board,card,project,create,advance};
}

test('独立范围绑定文档修订，记录身份来自服务端，同一版本登记最多一次',async t=>{
  const {api,register,card,create,advance}=fixture(t);
  const id=await create('cards',{kind:'需求',owner:owner.name,description:'原约定',requirementDoc:{scope:'库龄报表'}});
  const path='/api/cards/'+id;
  assert.deepEqual((await card(id)).confirmationStatus,{scope:'missing',acceptance:'missing',required:true});
  assert.equal((await card(id)).stage,'intake');
  assert.equal((await advance(id,'intake','backlog')).status,409);
  for (const target of ['backlog','dev','test','done']) {
    assert.equal((await api('PATCH',path,{version:1,stage:target},manager)).status,409);
  }
  assert.equal((await register(path,1,scope,colleague)).status,404);
  assert.equal((await register(path,1,scope,{})).status,403);
  for (const bad of [{customerContact:' '},{confirmedOn:'2025-02-30'},{evidence:''},{recordedBy:'伪造'},{confirmedOn:'9999-01-01'}]) {
    assert.equal((await register(path,1,{...scope,...bad})).status,400);
  }
  const race=await Promise.all([register(path,1,scope),register(path,1,scope,manager)]);
  assert.deepEqual(race.map(r=>r.status).sort(),[201,409]);
  let c=await card(id);
  assert.equal(c.version,2);
  assert.equal(c.confirmations.length,1);
  const first=c.confirmations[0];
  const winner=race[0].status===201?owner.name:manager.name;
  assert.equal(first.recordedBy,winner);
  assert.equal(first.confirmedOn,scope.confirmedOn);
  assert.match(first.recordedAt,/^\d{4}-\d\d-\d\dT/);
  assert.equal(first.snapshot.version,1);
  assert.equal(first.snapshot.description,'原约定');
  assert.equal(first.snapshot.requirementDoc.scope,'库龄报表');
  assert.equal((await register(path,1,scope)).status,409);
  assert.equal((await api('PATCH',path,{version:2,priority:'P1'})).status,200);
  assert.equal((await card(id)).confirmationStatus.scope,'confirmed');
  assert.equal((await api('PATCH',path,{version:3,description:'增加批次'})).status,200);
  assert.equal((await api('PATCH',path,{version:4,description:'原约定'})).status,200);
  c=await card(id);
  assert.equal(c.confirmationStatus.scope,'stale');
  assert.deepEqual(c.confirmations[0],first);
  assert.equal((await advance(id,'intake','backlog')).status,409);
  assert.equal((await register(path,c.version,scope)).status,201);
  assert.ok((await card(id)).confirmations[0].documentVersion>first.documentVersion);
  assert.equal((await advance(id,'intake','backlog')).status,200);
  assert.equal((await advance(id,'backlog','dev')).status,200);
});

test('验收录入不自动流转，退回后的新轮次和迟到的旧通过不能直接交付',async t=>{
  const {api,register,card,create,advance}=fixture(t);
  const id=await create('cards',{kind:'需求',owner:owner.name,requirementDoc:{scope:'仓库报表',acceptance:'核对十笔样例'}});
  const path='/api/cards/'+id;
  assert.equal((await register(path,1,scope)).status,201);
  assert.equal((await register(path,2,pass)).status,409);
  assert.equal((await advance(id,'intake','backlog')).status,200);
  assert.equal((await advance(id,'backlog','dev')).status,200);
  assert.equal((await advance(id,'dev','test')).status,200);
  assert.equal((await advance(id,'test','done')).status,409);
  let v=(await card(id)).version;
  assert.equal((await register(path,v,{...returned,feedback:' '})).status,400);
  assert.equal((await register(path,v,{...pass,releaseVersion:''})).status,400);
  assert.equal((await register(path,v,pass)).status,201);
  let c=await card(id);
  assert.equal(c.stage,'test'); assert.equal(c.confirmationStatus.acceptance,'passed');
  const reviewVersion=c.version;
  const acceptanceId=c.confirmationRecordIds.acceptance;
  const amend=path+'/confirmations/'+acceptanceId;
  assert.equal((await register(path,reviewVersion,returned)).status,409);
  assert.equal((await api('PATCH',amend,{version:reviewVersion,...returned})).status,200);
  assert.equal((await register(path,reviewVersion,pass)).status,409);
  assert.equal((await card(id)).confirmationStatus.acceptance,'returned');
  // An older client cannot append a late decision over the current rejection.
  assert.equal((await register(path,(await card(id)).version,{...pass,confirmedOn:'2025-03-31'})).status,409);
  assert.equal((await card(id)).confirmationStatus.acceptance,'returned');
  assert.equal((await advance(id,'test','done')).status,409);
  c=await card(id);
  assert.equal((await api('POST',path+'/return',{version:c.version,reason:'客户反馈需修复'})).status,200);
  assert.equal((await advance(id,'dev','test')).status,200);
  c=await card(id);
  assert.equal(c.confirmationStatus.acceptance,'stale'); assert.equal(c.confirmations.length,2);
  assert.equal((await api('PATCH',amend,{version:c.version,...pass})).status,409);
  assert.equal((await advance(id,'test','done')).status,409);
  assert.equal((await register(path,c.version,{...pass,releaseVersion:'v1.2.1'})).status,201);
  assert.equal((await advance(id,'test','done')).status,200);
  c=await card(id);
  assert.equal(c.confirmationStatus.acceptance,'passed');
  assert.equal(c.confirmations[0].releaseVersion,'v1.2.1');
  assert.equal(c.confirmations.find(r=>r.result==='returned').feedback,'请修正跨月退款');
  const signed=path+'/confirmations/'+c.confirmationRecordIds.acceptance;
  assert.equal((await api('PATCH',signed,{version:c.version,...returned})).status,409);
  assert.equal((await api('PATCH',signed,{version:c.version,...pass,releaseVersion:'v1.2.1 正式版'})).status,200);
  assert.equal((await card(id)).confirmationStatus.acceptance,'passed');
});

test('项目仅维护一份当期登记，修改保留原快照及登记人，修订和权限在保存时核对',async t=>{
  const {api,register,project,card,create}=fixture(t);
  const pid=await create('projects',{requirementDoc:{scope:'本期成绩导入'}});
  const pp='/api/projects/'+pid;
  const assigned=await api('POST','/api/cards',{title:'成绩录入',kind:'需求',owner:colleague.name,projectId:pid},manager);
  assert.equal(assigned.status,201);
  const feature=assigned.body.id;
  const first=await register(pp,1,scope);
  const path=pp+'/confirmations/'+first.body.id;
  const initial=await project(pid);
  assert.deepEqual(initial.confirmationRecordIds,{scope:first.body.id,acceptance:null});
  assert.equal(initial.confirmationContext.documentVersion,1);
  assert.equal((await api('PATCH',path,{...scope,version:initial.version},colleague)).status,403);
  const unrelated=await create('projects',{requirementDoc:{scope:'另外一所学校'}});
  const other=await register('/api/projects/'+unrelated,1,scope);
  assert.equal((await api('PATCH',pp+'/confirmations/'+other.body.id,{...scope,version:initial.version},manager)).status,409);
  const changes={...scope,customerContact:'李老师',version:initial.version};
  const firstSave=await api('PATCH',path,changes,manager);
  assert.equal(firstSave.status,200);assert.equal(firstSave.body.id,first.body.id);
  assert.equal((await api('PATCH',path,{...changes,evidence:'其他窗口的旧值'})).status,409);
  const after=await project(pid), saved=after.confirmations[0];
  assert.equal(after.confirmations.length,1);
  assert.equal(saved.customerContact,'李老师');
  assert.equal(saved.updatedBy,manager.name);assert.ok(saved.updatedAt);
  assert.equal(saved.recordedBy,owner.name);assert.equal(saved.recordedAt,initial.confirmations[0].recordedAt);
  assert.deepEqual(saved.snapshot,initial.confirmations[0].snapshot);
  assert.equal((await card(feature)).confirmationStatus.scope,'confirmed');
  assert.equal((await api('PATCH',pp,{version:after.version,requirementDoc:{scope:'追加成绩复核'}})).status,200);
  const revised=await project(pid);
  assert.equal((await api('PATCH',path,{...scope,version:revised.version})).status,409);
  const next=await register(pp,revised.version,scope);
  assert.equal(next.status,201);assert.notEqual(next.body.id,first.body.id);
  const latest=await project(pid);
  assert.equal(latest.confirmationRecordIds.scope,next.body.id);
  assert.equal(latest.confirmations.length,2);
  assert.deepEqual(latest.confirmations.find(r=>r.id===first.body.id),saved);
});

test('一个项目范围供关联功能复用，项目修订使旧范围及关联验收过期，双对象校验防交叉覆盖',async t=>{
  const {api,register,card,project,create,advance}=fixture(t);
  const pid=await create('projects',{requirementDoc:{scope:'仓储一期'}});
  const pp='/api/projects/'+pid;
  const a=await create('cards',{kind:'需求',owner:owner.name,projectId:pid,requirementDoc:{acceptance:'核对库位和数量'}});
  const b=await create('cards',{kind:'需求',owner:owner.name,projectId:pid});
  const path='/api/cards/'+a;
  assert.equal((await register(path,1,scope)).status,400);
  assert.equal((await register(pp,1,scope,colleague)).status,404);
  assert.equal((await api('POST','/api/cards',{title:'同项目交付协作',projectId:pid,owner:colleague.name},manager)).status,201);
  assert.equal((await register(pp,1,scope,colleague)).status,403);
  assert.equal((await register(pp,1,pass)).status,400);
  assert.equal((await register(pp,1,scope)).status,201);
  assert.equal((await project(pid)).confirmations[0].snapshot.requirementDoc.scope,'仓储一期');
  for (const id of [a,b]) {
    const c=await card(id);
    assert.equal(c.confirmationStatus.scope,'confirmed');
    assert.deepEqual(c.confirmations,[]);
  }
  assert.equal((await advance(a,'intake','backlog')).status,200);
  assert.equal((await advance(b,'intake','backlog')).status,200);
  assert.equal((await advance(a,'backlog','dev')).status,200);
  assert.equal((await advance(a,'dev','test')).status,200);
  let c=await card(a);
  assert.equal((await register(path,c.version,pass)).status,400);
  assert.equal((await register(path,c.version,{...pass,projectVersion:1})).status,409);
  assert.equal((await register(path,c.version,{...pass,projectVersion:2})).status,201);
  c=await card(a);
  const first=c.confirmations[0];
  assert.equal(first.snapshot.project.id,pid);
  assert.equal(first.snapshot.project.requirementDoc.scope,'仓储一期');
  assert.equal((await api('PATCH',pp,{version:2,requirementDoc:{scope:'库存与调拨'}})).status,200);
  assert.equal((await card(a)).confirmationStatus.scope,'stale');
  assert.equal((await card(a)).confirmationStatus.acceptance,'stale');
  assert.equal((await advance(b,'backlog','dev')).status,409);
  assert.equal((await register(path,c.version,{...pass,projectVersion:2})).status,409);
  assert.equal((await register(pp,3,scope)).status,201);
  assert.equal((await card(a)).confirmationStatus.acceptance,'stale');
  assert.equal((await advance(a,'test','done')).status,409);
  assert.deepEqual((await card(a)).confirmations[0],first);
  assert.equal((await register(path,c.version,{...pass,projectVersion:4})).status,201);
  assert.equal((await advance(a,'test','done')).status,200);
  assert.equal((await advance(b,'backlog','dev')).status,200);
  // Acceptance snapshots retain a copy of the original project's customer brief.
  const nextOwner = {name:'下期对接人'};
  const next = await api('POST','/api/projects',{title:'新客户项目'},nextOwner);
  assert.equal(next.status,201);
  assert.equal((await api('PATCH',path,{version:(await card(a)).version,projectId:next.body.id},manager)).status,200);
  const newView = (await api('GET','/api/board',undefined,nextOwner)).body;
  assert.deepEqual(newView.cards.find(c=>c.id===a).confirmations,[]);
  assert.ok(!JSON.stringify(newView).includes('仓储一期'));
  const full = (await api('GET','/api/board',undefined,manager)).body;
  assert.ok(full.cards.find(c=>c.id===a).confirmations.some(record=>record.snapshot.project.id===pid));
});

test('旧库同轮多次验收按原规则选中当期记录，更正日期不会让旧结论复活',async t=>{
  const {sqlite,api,register,card,create,advance}=fixture(t);
  const id=await create('cards',{kind:'需求',owner:owner.name,requirementDoc:{scope:'成绩',acceptance:'核对成绩单'}});
  const path='/api/cards/'+id;
  assert.equal((await register(path,1,scope)).status,201);
  for (const [from,to] of [['intake','backlog'],['backlog','dev'],['dev','test']]) {
    assert.equal((await advance(id,from,to)).status,200);
  }
  const first=await register(path,(await card(id)).version,pass);
  assert.equal(first.status,201);
  // A pre-upgrade board could append a later registration of an earlier decision.
  const fields=sqlite.prepare('PRAGMA table_info(confirmation_records)').all().map(r=>r.name).filter(name=>name!=='id');
  sqlite.prepare(`INSERT INTO confirmation_records (${fields.join(',')}) SELECT ${fields.join(',')}
    FROM confirmation_records WHERE id=?`).run(first.body.id);
  const old=sqlite.prepare('SELECT max(id) AS id FROM confirmation_records').get().id;
  sqlite.prepare('UPDATE confirmation_records SET confirmedOn=?,result=?,feedback=? WHERE id=?')
    .run('2025-03-20','returned','先前的意见',old);
  // Leave the existing source rows and v2 workflow guard in place. The next
  // request needs to install the extension before serving a previously populated board.
  sqlite.exec('DROP TRIGGER confirmation_correction_insert; DROP TABLE confirmation_corrections');
  let c=await card(id);
  assert.equal(c.confirmationRecordIds.acceptance,first.body.id);
  assert.equal(c.confirmationStatus.acceptance,'passed');
  assert.equal((await api('PATCH',path+'/confirmations/'+old,{version:c.version,...returned})).status,409);
  const amend=path+'/confirmations/'+first.body.id;
  assert.equal((await api('PATCH',amend,{version:c.version,...pass,confirmedOn:'2025-03-01'})).status,200);
  c=await card(id);
  assert.equal(c.confirmationRecordIds.acceptance,first.body.id);assert.equal(c.confirmationStatus.acceptance,'passed');
  assert.equal(c.confirmations.find(r=>r.id===old).feedback,'先前的意见');
  const attempts=await Promise.all([api('PATCH',amend,{version:c.version,...returned}),
    api('PATCH',amend,{version:c.version,...pass},manager)]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,409]);
  c=await card(id);
  assert.equal(c.confirmations.length,3);
  assert.equal(c.confirmationStatus.acceptance,attempts[0].status===200?'returned':'passed');
});

test('经办人在确认记录写入前失去项目归属，未改版的需求也不会登记',async t=>{
  const {api,sqlite,card,create,advance,register,project}=fixture(t);
  const projectId=await create('projects',{requirementDoc:{scope:'财务报表'}});
  const feature=await create('cards',{projectId,kind:'需求',requirementDoc:{acceptance:'核对金额'}});
  assert.equal((await register('/api/projects/'+projectId,1,scope)).status,201);
  assert.equal((await advance(feature,'intake','backlog')).status,200);
  assert.equal((await advance(feature,'backlog','dev')).status,200);
  assert.equal((await advance(feature,'dev','test')).status,200);
  const path='/api/cards/'+feature;
  assert.equal((await api('PATCH',path,{version:(await card(feature)).version,owner:''},manager)).status,200);
  const assignment=await api('POST','/api/cards',{title:'原经办工作',projectId,owner:colleague.name},manager);
  assert.equal(assignment.status,201);
  const payload={version:(await card(feature)).version,projectVersion:(await project(projectId)).version,...pass};
  const db=d1Adapter(sqlite);
  let reassigned=false;
  const connection={...db,prepare(sql){
    if (sql.startsWith('INSERT INTO confirmation_records (')) {
      sqlite.prepare('UPDATE cards SET owner=?,version=version+1 WHERE id=?').run(owner.name,assignment.body.id);
      reassigned=true;
    }
    return db.prepare(sql);
  }};
  const result=await handleApi(new Request('https://test.invalid'+path+'/confirmations',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),
  }),connection,{viewer:colleague});
  assert.ok(reassigned);
  assert.equal(result.status,409);
  assert.deepEqual((await card(feature)).confirmations,[]);
});

test('空白项目或卡片不能确认范围，缺少本卡验收标准不可通过，标准流程新需求不可从中途新建',async t=>{
  const {api,register,create,card,advance}=fixture(t);
  const pid=await create('projects');
  assert.equal((await register('/api/projects/'+pid,1,scope)).status,409);
  const id=await create('cards',{kind:'需求',owner:owner.name});
  const path='/api/cards/'+id;
  assert.equal((await register(path,1,scope)).status,409);
  for (const stage of ['backlog','dev','test','done']) {
    assert.equal((await api('POST','/api/cards',{title:'越过登记',kind:'需求',stage},manager)).status,409);
    assert.equal((await api('POST','/api/cards',{title:'普通工作',kind:'任务',stage},manager)).status,201);
  }
  assert.equal((await api('PATCH',path,{version:1,requirementDoc:{scope:'一期范围'}})).status,200);
  assert.equal((await register(path,2,scope)).status,201);
  assert.equal((await advance(id,'intake','backlog')).status,200);
  assert.equal((await advance(id,'backlog','dev')).status,200);
  assert.equal((await advance(id,'dev','test')).status,200);
  assert.equal((await register(path,6,{...pass,feedback:'代填普通反馈'})).status,409);
  assert.equal((await card(id)).confirmationStatus.acceptance,'missing');
  const custom=await api('POST','/api/stages',{name:'实施核对',beforeStage:'test'},manager);
  assert.equal(custom.status,201);
  assert.equal((await api('POST','/api/cards',{title:'自定义流程单',kind:'需求',stage:custom.body.id},manager)).status,201);
});

test('兼容历史与普通工作项，自定义下游不套用标准流程的确认门槛',async t=>{
  const {api,board,create,advance}=fixture(t,true);
  const initial=(await api('GET','/api/board',undefined,manager)).body;
  assert.ok(initial.cards.length>0 && initial.cards.every(c=>!c.confirmationStatus.required && c.confirmations.length===0));
  const ordinary=await create('cards',{kind:'任务'});
  assert.equal((await advance(ordinary,'intake','backlog')).status,200);
  assert.equal((await advance(ordinary,'backlog','dev')).status,200);
  const custom=await api('POST','/api/stages',{name:'方案评审',beforeStage:'backlog'},manager);
  const id=await create('cards',{kind:'需求',owner:owner.name});
  assert.equal((await api('PATCH','/api/cards/'+id,{version:1,ready:true})).status,200);
  assert.equal((await api('POST','/api/cards/'+id+'/pull',{fromStage:'intake',stage:custom.body.id,version:2})).status,200);
  assert.equal((await board()).cards.find(c=>c.id===id).confirmations.length,0);
});
