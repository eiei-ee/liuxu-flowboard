import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { d1Adapter } from '../server/local-db.mjs';
import { handleApi } from '../server/board.mjs';

const manager={name:'老板',manager:true}, lead={name:'负责人',manager:false}, dev={name:'研发',manager:false}, other={name:'他人',manager:false};
const date='2026-12-02',tomorrow='2026-12-03';
async function setup(t) {
  const sql=new DatabaseSync(':memory:');sql.exec('PRAGMA foreign_keys=ON');t.after(()=>sql.close());
  const db=d1Adapter(sql);
  async function api(viewer,path,body,headers={}) {
    const res=await handleApi(new Request('http://test.local'+path,{method:body?'POST':'GET',
      headers:{'content-type':'application/json',...headers},body:body?JSON.stringify(body):undefined}),db,{viewer,seedDemo:false});
    return {status:res.status,body:await res.json()};
  }
  const project=await api(manager,'/api/projects',{title:'演示',owner:lead.name});
  assert.equal(project.status,201);
  const id=project.body.id;
  sql.prepare('INSERT INTO project_participants(projectId,name) VALUES(?,?)').run(id,dev.name);
  const get=(viewer, day=date,owner=dev.name,projectId=id)=>api(viewer,`/api/daily-work?date=${day}&projectId=${projectId}&owner=${encodeURIComponent(owner)}`);
  const post=(viewer,action,version,fields={})=>api(viewer,'/api/daily-work',{projectId:id,owner:dev.name,date,version,action,requestId:crypto.randomUUID(),...fields});
  return {sql,id,api,get,post};
}

test('每日原计划冻结、结果和额外工作分列，跨日续办只生成一条并保留历史',async t=>{
  const {get,post,api,id,sql}=await setup(t);
  const key=crypto.randomUUID(),item={requestId:key,title:'校验一班成绩',estimatedHours:2};
  assert.equal((await post(dev,'add',0,item)).status,200);
  assert.equal((await post(dev,'add',0,item)).body.version,1);
  assert.equal((await post(dev,'add',0,{...item,title:'偷偷改名'})).status,409);
  assert.equal((await post(dev,'add',0,{title:'过期草稿'})).status,409);
  const key2=crypto.randomUUID();
  await post(lead,'add',1,{title:'导入校方模板',requestId:key2});
  assert.equal((await post(lead,'submit',2)).status,403);
  assert.equal((await post(dev,'submit',2)).status,200);
  assert.equal((await post(dev,'edit',3,{itemId:key,title:'更改原承诺'})).status,409);
  assert.equal((await post(dev,'remove',3,{itemId:key})).status,409);
  await post(dev,'result',3,{itemId:key,result:'done',actualHours:3});
  assert.equal((await post(dev,'result',4,{itemId:key2,result:'partial',next:'明天联调'})).status,400);
  await post(dev,'result',4,{itemId:key2,result:'partial',reason:'缺正式模板',next:'收到模板后完成联调'});
  const extra=crypto.randomUUID();await post(dev,'add',5,{requestId:extra,title:'修复账号'});
  assert.equal((await post(dev,'close',6)).status,409);
  await post(dev,'result',6,{itemId:extra,result:'done'});
  assert.equal((await post(dev,'close',7)).status,200);
  const before=(await get(dev)).body.plans[0];assert.equal(before.state,'closed');
  assert.deepEqual(before.items.map(i=>[i.kind,i.result]),[['original','done'],['original','partial'],['extra','done']]);
  assert.equal((await post(dev,'carry',8,{itemId:key2,targetDate:tomorrow})).status,200);
  assert.equal((await post(dev,'carry',8,{itemId:key2,targetDate:'2026-12-04'})).status,409);
  const next=(await get(dev,tomorrow)).body.plans[0];assert.equal(next.items.length,1);assert.equal(next.items[0].title,'收到模板后完成联调');
  assert.deepEqual((await get(dev)).body.plans[0],before);
  assert.equal((await post(dev,'reopen',8,{reason:'纠正联调结果'})).status,200);
  const history=(await api(dev,`/api/daily-work?date=${date}&projectId=${id}&owner=${encodeURIComponent(dev.name)}&history=1`)).body.history;
  assert.equal(history[0].detail.reason,'纠正联调结果');assert.ok(history.some(e=>e.detail.item?.reason==='缺正式模板'));
  assert.equal(sql.prepare('SELECT COUNT(*) FROM daily_changes').get()['COUNT(*)'],10);
});

test('集中日结一次核对原定和计划外事项，校验失败不写入，重复提交不重复登记',async t=>{
  const {post,get}=await setup(t);
  const first=crypto.randomUUID(),extra=crypto.randomUUID();
  await post(dev,'add',0,{title:'导入',requestId:first});
  await post(dev,'submit',1);
  await post(dev,'add',2,{title:'导出',requestId:extra});
  const partial={itemId:first,result:'partial',reason:'还缺样本',next:'明早补测'};
  const cancelled={itemId:extra,result:'cancelled',reason:'客户撤销'};
  for(const outcomes of [[partial],[partial,partial],[partial,{...cancelled,reason:''}]]){
    assert.ok((await post(dev,'close',3,{outcomes})).status>=400);
    const plan=(await get(dev)).body.plans[0];
    assert.equal(plan.version,3);
    assert.deepEqual(plan.items.map(i=>i.result),['pending','pending']);
  }
  const payload={requestId:crypto.randomUUID(),outcomes:[partial,cancelled]};
  assert.equal((await post(lead,'close',3,payload)).status,403);
  assert.equal((await post(dev,'close',2,payload)).status,409);
  for(let n=0;n<2;n++) assert.equal((await post(dev,'close',3,payload)).body.version,4);
  const plan=(await get(dev)).body.plans[0];
  assert.equal(plan.state,'closed');
  assert.deepEqual(plan.items.map(i=>[i.result,i.reason,i.next]),[['partial','还缺样本','明早补测'],['cancelled','客户撤销','']]);
});

test('权限、参会人草稿与内部工作按归属隔离，删除项目后原日报不出现在接收方',async t=>{
  const {get,post,api,id,sql}=await setup(t);
  const card=(await api(manager,'/api/cards',{projectId:id,stage:'intake',title:'原功能需求',owner:dev.name})).body.id;
  assert.ok(card);
  await post(dev,'add',0,{title:'项目内研发',cardId:card});
  assert.equal((await get(manager)).body.plans[0].state,'draft');
  assert.equal((await post(manager,'add',1,{title:'替员工安排'})).status,403);
  assert.equal((await post(manager,'submit',1)).status,403);
  assert.equal((await post(manager,'none',0,{owner:manager.name,projectId:0})).status,403);
  assert.equal((await get(other)).status,404);assert.equal((await post(other,'none',0,{owner:other.name})).status,403);
  assert.equal((await post(dev,'add',0,{owner:lead.name,title:'冒充负责人'})).status,403);
  assert.equal((await get(lead)).body.plans.length,1);
  sql.prepare('INSERT INTO project_participants(projectId,name) VALUES(?,?)').run(id,other.name);
  assert.equal((await get(other)).body.plans.length,0);
  await post(dev,'submit',1);assert.equal((await get(other)).body.plans.length,1);
  assert.equal((await post(manager,'close',2)).status,403);
  assert.equal((await get(manager)).body.plans[0].state,'planned');
  await post(dev,'none',0,{projectId:0});assert.equal((await get(other,date,dev.name,0)).status,403);
  assert.equal((await get(manager,date,dev.name,0)).body.plans[0].state,'none');
  const receipt=crypto.randomUUID();
  await post(other,'add',0,{owner:other.name,title:'临时成员的草稿',requestId:receipt});
  sql.prepare('DELETE FROM project_participants WHERE projectId=? AND name=?').run(id,other.name);
  assert.equal((await post(other,'add',0,{owner:other.name,title:'临时成员的草稿',requestId:receipt})).status,403);
  const target=(await api(manager,'/api/projects',{title:'接收项目',owner:other.name})).body.id;
  sql.prepare('UPDATE cards SET projectId=? WHERE id=?').run(target,card);sql.prepare('DELETE FROM projects WHERE id=?').run(id);
  assert.equal((await get(manager)).status,404);
  assert.deepEqual((await api(other,'/api/daily-work?date='+date)).body.plans,[]);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM daily_plans WHERE projectId=?').get(id).n,2);
});

test('计划外续办、特殊日期、同版本抢写与事务回滚',async t=>{
  const {get,post,sql}=await setup(t);
  assert.equal((await post(dev,'add',0,{date:'2026-02-30',title:'无效日期'})).status,400);
  assert.equal((await post(dev,'add',0,{estimatedHours:-1,title:'无效工时'})).status,400);
  const source=crypto.randomUUID();await post(dev,'add',0,{requestId:source,title:'待协调事项',estimatedHours:0});
  const results=await Promise.all([post(dev,'edit',1,{itemId:source,title:'核对字段'}),post(dev,'edit',1,{itemId:source,title:'核对模板'})]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  await post(dev,'submit',2);await post(dev,'result',3,{result:'deferred',reason:'校方还未回信',next:'联络客户',itemId:source});
  await post(dev,'submit',0,{date:tomorrow});
  sql.exec("CREATE TRIGGER fail_test BEFORE INSERT ON daily_carries BEGIN SELECT RAISE(ABORT,'test rollback'); END");
  const log=t.mock.method(console,'error',()=>{});
  assert.equal((await post(dev,'carry',4,{targetDate:tomorrow,itemId:source})).status,500);
  log.mock.restore();
  assert.equal((await get(dev,tomorrow)).body.plans[0].items.length,0);
  sql.exec('DROP TRIGGER fail_test');
  await post(dev,'carry',4,{targetDate:tomorrow,itemId:source});
  const target=(await get(dev,tomorrow)).body.plans[0];assert.equal(target.items[0].kind,'extra');
  assert.equal((await post(dev,'result',target.version,{date:tomorrow,itemId:target.items[0].id,result:'cancelled',reason:'客户撤销'})).status,200);
  assert.equal((await post(dev,'close',target.version+1,{date:tomorrow})).status,200);
});

test('已交付项目可以补交历史日结，交付后的空日期不会产生新计划',async t=>{
  const {sql,id,api,post,get}=await setup(t);
  const existing=crypto.randomUUID();
  await post(dev,'add',0,{date:'2026-12-05',requestId:existing,title:'已排好的收尾'});
  const closedAt='2026-12-02T16:15:00.000Z';
  sql.prepare('UPDATE project_plans SET closedAt=? WHERE projectId=?').run(closedAt,id);
  assert.equal((await get(dev)).body.projects[0].closedAt,closedAt);
  assert.equal((await post(dev,'add',0,{title:'交付当天的工作'})).status,200);
  assert.equal((await post(dev,'none',0,{date:tomorrow})).status,409);
  assert.equal((await get(dev,tomorrow)).body.plans.length,0);
  const shanghai=await api(dev,'/api/daily-work',{projectId:id,owner:dev.name,date:tomorrow,
    version:0,action:'add',title:'当地交付日',requestId:crypto.randomUUID()},{'X-Flow-Time-Zone':'Asia/Shanghai'});
  assert.equal(shanghai.status,200);
  assert.equal((await post(dev,'submit',1,{date:'2026-12-05'})).status,200);
  assert.equal((await post(dev,'close',2,{date:'2026-12-05',outcomes:[{itemId:existing,result:'done'}]})).status,200);
  assert.equal((await post(dev,'none',0,{date:tomorrow,projectId:0})).status,200);
  sql.prepare("UPDATE project_plans SET closedAt='' WHERE projectId=?").run(id);
  assert.equal((await post(dev,'add',0,{date:'2026-12-04',title:'重新开工'})).status,200);
});
