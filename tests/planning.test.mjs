import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {handleApi} from '../server/board.mjs';
import {d1Adapter} from '../server/local-db.mjs';

function fixture(t) {
  const sql=new DatabaseSync(':memory:');
  sql.exec('PRAGMA foreign_keys=ON');
  t.after(()=>sql.close());
  const db=d1Adapter(sql);
  const manager={name:'老板',manager:true}, lead={name:'项目主责'}, member={name:'小许'}, other={name:'外部人员'};
  async function call(viewer,path,method='GET',body) {
    const res=await handleApi(new Request('http://test'+path,{method,headers:{'Content-Type':'application/json'},
      body:body===undefined?undefined:JSON.stringify(body)}),db,{viewer,seedDemo:false,getCoordinationManagers:()=>['老板','老板二']});
    return {status:res.status,...await res.json()};
  }
  return {sql,manager,lead,member,other,call};
}
const newItem=(owner,extra={})=>({requestId:crypto.randomUUID(),title:'用正式模板导入一个班',owner:owner.name,
  due:'2026-12-07',criteria:'核对班级人数和成绩',...extra});

test('协调独立分派给两位老板；交付勾完仍待办结，同一版本仅办理一次',async t=>{
  const {manager,lead,member,other,call}=fixture(t), boss2={name:'老板二',manager:true};
  const {id}=await call(lead,'/api/projects','POST',{title:'成绩导入'});
  const base='/api/projects/'+id, items=base+'/deliverables', detail=base+'/plan';
  const delivery=await call(lead,items,'POST',newItem(member)), path=items+'/'+delivery.id;
  const mine=async who=>(await call(who,'/api/planning')).myCoordination.map(r=>r.id);
  assert.deepEqual((await call(member,detail)).coordinationManagers,[manager.name,boss2.name]);
  assert.equal((await call(other,detail)).coordinationManagers,undefined);
  const request={version:1,help:'学校尚未发模板',followUpBy:'2026-12-06',coordinationOwner:boss2.name};
  assert.equal((await call(member,path,'PATCH',{...request,coordinationOwner:other.name})).status,400);
  assert.equal((await call(other,path,'PATCH',request)).status,404);
  assert.equal((await call(member,path,'PATCH',request)).status,200);
  const assigned=(await call(member,detail)).items[0];
  assert.deepEqual([assigned.owner,assigned.coordinationOwner],[member.name,boss2.name]);
  const personal=await call(manager,items,'POST',newItem(manager,{kind:'coordination',coordinationOwner:manager.name,help:'给客户回电话'}));
  assert.equal(personal.status,201);
  assert.deepEqual(await mine(manager),[personal.id]);
  assert.deepEqual(await mine(boss2),[delivery.id]);
  assert.deepEqual(await mine(other),[]);
  assert.equal((await call(member,path,'PATCH',{version:2,help:'',reason:'代办结'})).status,403);
  assert.equal((await call(member,path,'PATCH',{version:2,state:'done'})).status,200);
  assert.equal((await call(manager,items+'/'+personal.id,'PATCH',{version:1,state:'done',reason:'已电话确认'})).status,200);
  const summary=(await call(boss2,'/api/planning')).projects[0];
  assert.deepEqual([summary.doneCount,summary.coordinationCount,summary.coordination.id],[1,1,delivery.id]);
  assert.deepEqual(await mine(boss2),[delivery.id]);
  assert.equal((await call(manager,detail,'PATCH',{version:1,closed:true,reason:'客户已确认交付'})).status,409);
  assert.equal((await call(boss2,path,'PATCH',{version:3,help:'',reason:'已收到学校模板'})).status,200);
  assert.equal((await call(manager,path,'PATCH',{version:3,help:'',reason:'已收到学校模板'})).status,409);
  assert.deepEqual(await mine(boss2),[]);
  assert.equal((await call(manager,detail,'PATCH',{version:1,closed:true,reason:'客户已确认交付'})).status,200);
});

test('同一工作卡的协调可跨入口查看，并发登记只留一条待办',async t=>{
  const {manager,lead,member,call}=fixture(t);
  const {id:project}=await call(lead,'/api/projects','POST',{title:'成绩分析'});
  const {id:other}=await call(lead,'/api/projects','POST',{title:'另一个项目'});
  const {id:card}=await call(manager,'/api/cards','POST',{title:'成绩分析接口',stage:'dev',owner:member.name,projectId:project});
  const path='/api/projects/'+project;
  const endpoint=path+'/deliverables';
  const ask=newItem(manager,{kind:'coordination',help:'学校接口尚未开放',followUpBy:'2026-12-06',
    coordinationOwner:manager.name,coordinationCardId:card});
  assert.equal((await call(lead,'/api/projects/'+other+'/deliverables','POST',ask)).status,409);
  const drafts=[ask,{...ask,requestId:crypto.randomUUID()}];
  const raced=await Promise.all(drafts.map(input=>call(member,endpoint,'POST',input)));
  assert.deepEqual(raced.map(r=>r.status).sort(),[201,409]);
  const winner=raced.findIndex(r=>r.status===201);
  const {id}=raced[winner];
  assert.equal((await call(member,endpoint,'POST',drafts[winner])).status,200);
  const delivery=await call(lead,endpoint,'POST',newItem(member,{cardId:card}));
  const attachHelp={version:1,help:ask.help,followUpBy:ask.followUpBy,coordinationOwner:manager.name};
  assert.equal((await call(member,endpoint+'/'+delivery.id,'PATCH',attachHelp)).status,409);
  assert.equal((await call(manager,endpoint+'/'+id,'PATCH',{version:1,state:'done',reason:'已开放接口'})).status,200);
  assert.equal((await call(member,endpoint+'/'+delivery.id,'PATCH',attachHelp)).status,200);
  const {items,history}=await call(member,path+'/plan');
  assert.equal(items.find(i=>i.id===id).coordinationCardId,card);
  assert.equal(history.find(h=>h.itemId===id).reason,'已开放接口');
});

test('每日独立事项按来源去重，核对项目、日期、成员和关联，办结后可单独再开',async t=>{
  const {manager,lead,member,call}=fixture(t);
  const {id}=await call(lead,'/api/projects','POST',{title:'教务系统'});
  const {id:otherId}=await call(lead,'/api/projects','POST',{title:'另一个项目'});
  const path='/api/projects/'+id, endpoint=path+'/deliverables', date='2026-12-07';
  assert.equal((await call(lead,path+'/plan','PATCH',{version:1,members:[member.name]})).status,200);
  const daily=(action,version,fields={})=>call(member,'/api/daily-work','POST',
    {projectId:id,owner:member.name,date,action,version,requestId:crypto.randomUUID(),...fields});
  const title='等待正式模板', itemId=crypto.randomUUID(),secondId=crypto.randomUUID(),linkedId=crypto.randomUUID();
  const dailySource={owner:member.name,date,itemId};
  const ask=(extra={})=>newItem(manager,{kind:'coordination',coordinationOwner:manager.name,title,help:'联系教务处',dailySource,...extra});
  const created=await call(manager,'/api/cards','POST',{title,stage:'dev',owner:member.name,projectId:id});
  assert.equal(created.status,201);
  const card=created.id;
  assert.equal((await daily('add',0,{title,requestId:itemId})).status,200);
  assert.equal((await daily('add',1,{title,requestId:secondId})).status,200);
  assert.equal((await daily('add',2,{title,requestId:linkedId,cardId:card})).status,200);
  assert.equal((await call(member,endpoint,'POST',ask())).status,409);
  assert.equal((await daily('submit',3)).status,200);
  assert.equal((await call(lead,endpoint,'POST',ask())).status,403);
  assert.equal((await call(lead,'/api/projects/'+otherId+'/deliverables','POST',ask({dailySource:{...dailySource,owner:lead.name}}))).status,409);
  assert.equal((await call(member,endpoint,'POST',ask({dailySource:{...dailySource,date:'2026-12-08'}}))).status,409);
  assert.equal((await call(member,endpoint,'POST',ask({dailySource:{...dailySource,itemId:linkedId}}))).status,409);
  assert.equal((await call(member,endpoint,'POST',ask({coordinationCardId:card}))).status,400);
  assert.equal((await call(member,endpoint,'POST',ask({dailySource:null}))).status,201);

  const drafts=[ask(),ask()];
  const race=await Promise.all(drafts.map(input=>call(member,endpoint,'POST',input)));
  assert.deepEqual(race.map(r=>r.status).sort(),[201,409]);
  const winner=race.findIndex(r=>r.status===201),coordId=race[winner].id;
  assert.equal((await call(member,endpoint,'POST',drafts[winner])).id,coordId);
  assert.equal((await call(member,endpoint,'POST',ask({dailySource:{...dailySource,itemId:secondId}}))).status,201);
  assert.equal((await call(manager,endpoint+'/'+coordId,'PATCH',{version:1,state:'done',reason:'模板已送达'})).status,200);
  assert.equal((await call(member,endpoint,'POST',ask())).status,201);
  const {items,history}=await call(member,path+'/plan');
  assert.equal(items.filter(i=>i.dailySource?.itemId===itemId && i.state==='open').length,1);
  assert.equal(items.filter(i=>i.dailySource===null).length,1);
  assert.deepEqual(items.find(i=>i.id===coordId).dailySource,dailySource);
  assert.deepEqual(history.find(h=>h.itemId===coordId && h.reason==='模板已送达').snapshot.dailySource,dailySource);
});

test('旧项目补计划、成员范围、约定改期审计和独立协调',async t=>{
  const {manager,lead,member,other,call}=fixture(t);
  const {id}=await call(lead,'/api/projects','POST',{title:'教务系统'});
  const detail='/api/projects/'+id+'/plan',items='/api/projects/'+id+'/deliverables';
  const get=(actor=lead)=>call(actor,detail);
  assert.deepEqual((await get()).items,[]);
  assert.equal((await get(member)).status,404);
  assert.equal((await call(other,'/api/planning?date=2026-12-07')).projects.length,0);
  assert.equal((await get({})).status,403);
  assert.equal((await call(lead,detail,'PATCH',{version:1,startDate:'2026-12-01',agreedDue:'2026-12-31',
    members:[member.name],contractDays:21,calendar:'周一至周五'})).status,200);
  const first=await get(member);
  assert.equal(first.plan.originalDue,'2026-12-31');
  assert.deepEqual(first.plan.members,[member.name]);
  assert.equal((await call(member,detail,'PATCH',{version:2,forecastDue:'2027-01-02'})).status,403);
  assert.equal((await call(lead,detail,'PATCH',{version:2,agreedDue:'2027-01-02',reason:'客户同意'})).status,403);
  assert.equal((await call(manager,detail,'PATCH',{version:2,agreedDue:'2027-01-02'})).status,400);
  assert.equal((await call(manager,detail,'PATCH',{version:2,agreedDue:'2027-01-02',reason:'客户邮件确认'})).status,200);
  assert.equal((await call(lead,detail,'PATCH',{version:2,forecastDue:'2027-01-01'})).status,409);
  const revised=await get();
  assert.equal(revised.plan.originalDue,'2026-12-31');
  assert.equal(revised.history[0].snapshot.agreedDue,'2027-01-02');
  assert.equal(revised.history[0].reason,'客户邮件确认');
  const help=await call(member,items,'POST',newItem(lead,{kind:'coordination',help:'请老板向学校索要模板',followUpBy:'2026-12-06'}));
  assert.equal(help.status,201);
  const overview=(await call(lead,'/api/planning?date=2026-12-08')).projects[0];
  assert.equal(overview.openCount,0);assert.equal(overview.coordinationCount,1);
  assert.equal(overview.coordination.followUpBy,'2026-12-06');assert.equal(overview.nextItem,null);
  assert.equal((await call(member,items+'/'+help.id,'PATCH',{version:1,state:'done',reason:'收到正式模板'})).status,403);
  assert.equal((await call(lead,items+'/'+help.id,'PATCH',{version:1,state:'done',reason:'收到正式模板'})).status,200);
  assert.equal((await get()).history[0].reason,'收到正式模板');
  assert.equal((await call(lead,detail,'PATCH',{version:3,members:[]})).status,200);
  assert.equal((await get(member)).status,404);
});

test('清单按件去重、到期与逾期独立，完成/重开/取消/交付均保留操作记录',async t=>{
  const {manager,lead,member,other,call}=fixture(t);
  const {id}=await call(lead,'/api/projects','POST',{title:'教务'});
  const detail='/api/projects/'+id+'/plan',items='/api/projects/'+id+'/deliverables';
  const input=newItem(member,{phase:'联调'});
  const made=await call(lead,items,'POST',input);
  assert.equal(made.status,201);
  assert.equal((await call(lead,items,'POST',input)).id,made.id);
  assert.equal((await call(lead,items,'POST',{...input,title:'不一致草稿'})).status,409);
  const path=items+'/'+made.id;
  const next=await call(lead,items,'POST',newItem(lead,{title:'下一次交付',due:'2026-12-08'}));
  const summary=async day=>(await call(manager,'/api/planning?date='+day)).projects[0];
  const now=await summary('2026-12-07');
  const planned=await call(lead,detail);
  assert.equal(planned.items.find(i=>i.id===made.id).phase,'联调');
  assert.equal(planned.history.find(e=>e.itemId===made.id).snapshot.phase,'联调');
  assert.deepEqual([now.openCount,now.doneCount,now.overdueCount,now.dueTodayCount,now.nextItem.id],[2,0,0,1,made.id]);
  assert.equal((await summary('2026-12-08')).overdueCount,1);
  assert.equal((await call(lead,detail,'PATCH',{version:1,closed:true,reason:'交接'})).status,409);
  assert.equal((await call(other,path,'PATCH',{version:1,state:'done'})).status,404);
  assert.equal((await call(member,path,'PATCH',{version:1,state:'done',note:'已验人数'})).status,200);
  assert.equal((await call(member,path,'PATCH',{version:1,state:'done'})).status,409);
  assert.equal((await call(member,path,'PATCH',{version:2,state:'open'})).status,400);
  assert.equal((await call(member,path,'PATCH',{version:2,state:'open',reason:'增加一班复测'})).status,200);
  assert.equal((await call(member,path,'PATCH',{version:3,state:'done'})).status,200);
  assert.equal((await call(lead,items+'/'+next.id,'PATCH',{version:1,state:'cancelled',reason:'客户取消'})).status,200);
  const finished=await summary('2026-12-10');
  assert.deepEqual([finished.openCount,finished.doneCount,finished.cancelledCount],[0,1,1]);
  assert.equal((await call(lead,detail,'PATCH',{version:1,closed:true,reason:'客户已签交接单'})).status,200);
  assert.equal((await call(member,path,'PATCH',{version:4,state:'open',reason:'重测'})).status,409);
  assert.equal((await call(lead,detail,'PATCH',{version:2,closed:false,reason:'客户补充'})).status,200);
  const actual=await call(lead,detail);
  assert.equal(actual.history.filter(e=>e.itemId===made.id&&e.action==='完成事项').length,2);
  assert.equal(actual.items[0].due,'2026-12-07');
});

test('旧版事项补齐阶段字段，保留历史、原创建回执和已有版本',async t=>{
  const {sql,lead,call}=fixture(t);
  const {id}=await call(lead,'/api/projects','POST',{title:'老项目'});
  const base='/api/projects/'+id, input=newItem(lead,{help:'等待客户',followUpBy:'2026-12-06'});
  const created=await call(lead,base+'/deliverables','POST',input);
  const original=await call(lead,base+'/plan');
  sql.exec(`DROP TRIGGER plan_item_created; DROP TRIGGER plan_item_changed;
    DROP INDEX plan_active_daily_coordination; ALTER TABLE plan_items DROP COLUMN dailySource;
    ALTER TABLE plan_items DROP COLUMN phase; ALTER TABLE plan_items DROP COLUMN coordinationOwner;
    CREATE TRIGGER plan_item_changed AFTER UPDATE ON plan_items WHEN 0 BEGIN SELECT 1; END;`);
  // New request handlers simulate independent cold starts on the original DB.
  const request=(path,method='GET',body)=>handleApi(new Request('http://test'+path,{
    method,headers:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)
  }),d1Adapter(sql),{viewer:lead,seedDemo:false});
  const responses=await Promise.all([request(base+'/plan'),request(base+'/plan')]);
  const after=await responses[0].json();
  assert.equal(responses[1].status,200);
  assert.deepEqual(after.items,original.items);assert.deepEqual(after.history,original.history);
  const replay=await request(base+'/deliverables','POST',input);
  assert.equal((await replay.json()).id,created.id);assert.equal(replay.status,200);
  assert.equal((await request(base+'/deliverables/'+created.id,'PATCH',{version:1,phase:'验收'})).status,200);
  const updated=await (await request(base+'/plan')).json();
  assert.equal(updated.history[0].snapshot.phase,'验收');assert.equal(updated.items[0].version,2);
});

test('关联卡交付后自动勾选，退回自动重开，迁移存档不暴露原客户数据',async t=>{
  const {manager,lead,member,other,call}=fixture(t);
  const src=(await call(lead,'/api/projects','POST',{title:'原学校'})).id;
  const dst=(await call(other,'/api/projects','POST',{title:'接收学校'})).id;
  const base='/api/projects/'+src,items=base+'/deliverables';
  const card=(await call(manager,'/api/cards','POST',{title:'导入联调',stage:'dev',owner:lead.name,projectId:src})).id;
  const {id}=await call(lead,items,'POST',newItem(member,{cardId:card}));
  assert.equal((await call(lead,items,'POST',newItem(member,{cardId:card}))).status,409);
  assert.equal((await call(lead,items+'/'+id,'PATCH',{version:1,state:'done'})).status,400);
  assert.equal((await call(manager,'/api/cards/'+card,'PATCH',{version:1,stage:'done'})).status,200);
  const completed=await call(lead,base+'/plan');
  assert.equal(completed.items[0].state,'done');
  assert.equal(completed.history[0].actor,manager.name);
  assert.equal((await call(lead,base+'/plan','PATCH',{version:1,closed:true,reason:'首期签收'})).status,200);
  assert.equal((await call(manager,'/api/cards/'+card,'PATCH',{version:2,stage:'dev'})).status,200);
  const reopened=await call(lead,base+'/plan');
  assert.equal(reopened.items[0].state,'open');assert.equal(reopened.plan.closedAt,'');
  const board=await call(manager,'/api/board');
  const source=board.projects.find(p=>p.id===src),target=board.projects.find(p=>p.id===dst);
  assert.equal(source.plannedItemCount,1);
  assert.equal((await call(manager,base,'DELETE',{version:source.version,membershipVersion:source.membershipVersion,
    targetProjectId:dst,targetVersion:target.version})).status,200);
  assert.equal((await call(manager,base+'/plan')).status,404);
  assert.equal((await call(other,'/api/planning/archives/'+src)).status,404);
  const archive=await call(manager,'/api/planning/archives/'+src);
  assert.equal(archive.items[0].cardId,card);assert.ok(archive.history.length>=3);
  assert.deepEqual((await call(other,'/api/projects/'+dst+'/plan')).items,[]);
  assert.equal((await call(member,'/api/planning')).projects.length,0);
});

test('未关联的本期工作卡阻止结项，退回或新建后重新打开项目',async t=>{
  const {manager,lead,other,call}=fixture(t);
  const {id}=await call(lead,'/api/projects','POST',{title:'本期项目'});
  const separate=(await call(other,'/api/projects','POST',{title:'下一期项目'})).id;
  const detail='/api/projects/'+id+'/plan', items='/api/projects/'+id+'/deliverables';
  const delivery=await call(lead,items,'POST',newItem(lead,{title:'保存签收单'}));
  assert.equal((await call(lead,items+'/'+delivery.id,'PATCH',{version:1,state:'done'})).status,200);
  const addCard=(projectId,title)=>call(manager,'/api/cards','POST',{title,stage:'dev',owner:lead.name,projectId});
  const card=await addCard(id,'成绩分析功能');
  assert.equal(card.status,201);
  assert.equal((await addCard(separate,'下一期需求')).status,201);
  const close=version=>call(lead,detail,'PATCH',{version,closed:true,reason:'客户已签交接单'});

  const blocked=await close(1);
  assert.equal(blocked.status,409);
  assert.match(blocked.error,/成绩分析功能/);
  assert.doesNotMatch(blocked.error,/下一期需求/);
  const unchanged=await call(lead,detail);
  assert.equal(unchanged.plan.closedAt,'');
  assert.equal(unchanged.plan.version,1);
  const move=(version,stage)=>call(manager,'/api/cards/'+card.id,'PATCH',{version,stage});
  assert.equal((await move(1,'done')).status,200);
  assert.equal((await close(1)).status,200);
  assert.notEqual((await call(lead,detail)).plan.closedAt,'');
  assert.equal((await move(2,'dev')).status,200);
  const afterReturn=await call(lead,detail);
  assert.equal(afterReturn.plan.closedAt,'');
  assert.equal(afterReturn.history[0].action,'重新打开项目');
  assert.equal(afterReturn.history[0].actor,manager.name);
  assert.equal((await move(3,'done')).status,200);
  assert.equal((await close(3)).status,200);
  assert.equal((await addCard(id,'补充功能')).status,201);
  const afterNew=await call(lead,detail);
  assert.equal(afterNew.plan.closedAt,'');
  assert.equal(afterNew.plan.version,5);
});

test('只使用工作卡的项目可凭已交付卡结项，总览按截止日期列出下一张未交卡',async t=>{
  const {manager,lead,call}=fixture(t);
  const {id}=await call(lead,'/api/projects','POST',{title:'只用工作卡的项目'});
  const path='/api/projects/'+id, deliveries=path+'/deliverables';
  const close=()=>call(lead,path+'/plan','PATCH',{version:1,closed:true,reason:'客户已签收'});
  const overview=async()=> (await call(manager,'/api/planning')).projects.find(s=>s.projectId===id);
  assert.equal((await close()).status,409);
  const cancelled=await call(lead,deliveries,'POST',newItem(lead));
  assert.equal((await call(lead,deliveries+'/'+cancelled.id,'PATCH',{version:1,state:'cancelled',reason:'客户取消'})).status,200);
  assert.equal((await close()).status,409);

  const addCard=async(title,due)=>{
    const card=await call(manager,'/api/cards','POST',{title,due,stage:'dev',owner:lead.name,projectId:id});
    assert.equal(card.status,201);
    return card.id;
  };
  const finish=async cardId=>assert.equal((await call(manager,'/api/cards/'+cardId,'PATCH',{version:1,stage:'done'})).status,200);
  const undated=await addCard('校方交接','');
  const first=await addCard('成绩导入','2026-12-07'),second=await addCard('成绩导出','2026-12-07');
  const later=await addCard('班级统计','2026-12-10');
  assert.deepEqual((await overview()).nextCard,{id:first,title:'成绩导入',due:'2026-12-07'});
  await finish(first);
  assert.equal((await overview()).nextCard.id,second);
  await finish(second);
  assert.equal((await overview()).nextCard.id,later);
  await finish(later);
  assert.equal((await overview()).nextCard.id,undated);
  assert.equal((await close()).status,409);
  await finish(undated);

  const followup=await call(lead,deliveries,'POST',newItem(manager,{kind:'coordination',help:'等待回函',coordinationOwner:manager.name}));
  assert.equal(followup.status,201);
  const ready=await overview();
  assert.deepEqual([ready.doneCount,ready.unfinishedCardCount,ready.deliveredCardCount,ready.nextCard],[0,0,4,null]);
  assert.equal((await close()).status,409);
  assert.equal((await call(manager,deliveries+'/'+followup.id,'PATCH',{version:1,state:'done',reason:'已收回函'})).status,200);
  const competing=await Promise.all([close(),close()]);
  assert.deepEqual(competing.map(r=>r.status).sort(),[200,409]);
});
