import { ApiError, creationFingerprint, receiptPattern } from './api-fields.mjs';
import { accountName } from './identity.mjs';
import { projectScope } from './visibility.mjs';

const planColumns = 'projectId,owner,workDate,version,state,items,updated,actor';
const memberSql = `SELECT id AS projectId,owner AS name FROM projects
  UNION SELECT projectId,owner FROM cards WHERE projectId IS NOT NULL AND owner!=''
  UNION SELECT projectId,owner FROM plan_items WHERE kind='delivery' AND state<>'cancelled' AND owner!=''
  UNION SELECT projectId,name FROM project_participants`;
// A draft item can be removed after it is carried. Older carry receipts still exist.
const carryTargetExists=`EXISTS (SELECT 1 FROM daily_plans target, json_each(target.items) item
  WHERE target.projectId=c.projectId AND target.owner=c.owner AND target.workDate=c.targetDate
    AND json_extract(item.value,'$.fromItem')=c.fromItem AND json_extract(item.value,'$.fromDate')=c.fromDate)`;

export async function installDailyWork(db) {
  if (await db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='daily_plan_project_edit'").first()) return;
  await db.batch([
    `CREATE TABLE IF NOT EXISTS daily_plans (
      projectId INTEGER NOT NULL, owner TEXT NOT NULL, workDate TEXT NOT NULL, version INTEGER NOT NULL,
      state TEXT NOT NULL, items TEXT NOT NULL, updated TEXT NOT NULL, actor TEXT NOT NULL, lastKey TEXT NOT NULL,
      PRIMARY KEY(projectId,owner,workDate))`,
    'CREATE INDEX IF NOT EXISTS daily_date_idx ON daily_plans(workDate,projectId,owner)',
    `CREATE TABLE IF NOT EXISTS daily_changes (requestId TEXT PRIMARY KEY, signature TEXT NOT NULL,
      projectId INTEGER NOT NULL,owner TEXT NOT NULL,workDate TEXT NOT NULL,version INTEGER NOT NULL,
      actor TEXT NOT NULL,at TEXT NOT NULL,action TEXT NOT NULL,detail TEXT NOT NULL)`,
    'CREATE INDEX IF NOT EXISTS daily_changes_date_idx ON daily_changes(projectId,owner,workDate,version)',
    `CREATE TABLE IF NOT EXISTS daily_carries (projectId INTEGER NOT NULL,owner TEXT NOT NULL,
      fromDate TEXT NOT NULL,fromItem TEXT NOT NULL,targetDate TEXT NOT NULL,
      PRIMARY KEY(projectId,owner,fromDate,fromItem))`,
    `CREATE TRIGGER IF NOT EXISTS daily_plan_project_create AFTER INSERT ON daily_plans WHEN NEW.projectId>0
      BEGIN UPDATE project_memberships SET revision=revision+1 WHERE projectId=NEW.projectId; END`,
    `CREATE TRIGGER IF NOT EXISTS daily_plan_project_edit AFTER UPDATE ON daily_plans WHEN NEW.projectId>0
      BEGIN UPDATE project_memberships SET revision=revision+1 WHERE projectId=NEW.projectId; END`
  ].map(q=>db.prepare(q)));
}

function fail(message,status=400) { throw new ApiError(status,message); }
function str(value,label,max,needed=false) {
  if (value == null && !needed) return '';
  if (typeof value!=='string' || value.length>max || (needed && !value.trim())) fail('请填写有效的'+label+'（最多 '+max+' 字）。');
  return value.trim();
}
function dateValue(value) {
  if (typeof value!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value<'1900-01-01' ||
      !Number.isFinite(Date.parse(value+'T00:00:00Z')) || new Date(value+'T00:00:00Z').toISOString().slice(0,10)!==value) fail('请选择有效的工作日期。');
  return value;
}
function hours(value) {
  if (value == null || value==='') return null;
  if (typeof value!=='number' || !Number.isFinite(value) || value<0 || value>24) fail('单个事项的工时应在 0 到 24 小时之间。');
  return value;
}
function refId(v) {
  if (v==null) return null;
  if (!Number.isSafeInteger(v) || v<1) fail('引用的工作项无效。');
  return v;
}
function assertKeys(object,names) {
  if (Object.keys(object).some(k=>!names.includes(k))) fail('提交包含不支持的每日工作字段。');
}
function decode(row) { return {...row,date:row.workDate,items:JSON.parse(row.items)}; }
function planAccess(viewer, alias='d') {
  const scope=projectScope(viewer,'p.id');
  return {
    sql:`((${alias}.projectId=0 AND (${alias}.owner=? OR ?=1)) OR
      EXISTS (SELECT 1 FROM projects p WHERE p.id=${alias}.projectId AND ${scope.sql}
        AND (${alias}.state!='draft' OR ${alias}.owner=? OR p.owner=? OR ?=1)))`,
    args:[viewer.name,Number(viewer.manager),...scope.args,viewer.name,viewer.name,Number(viewer.manager)]
  };
}
async function dailyRead(db, viewer, qs) {
  const date=dateValue(qs.get('date')), rawProject=qs.get('projectId'), owner=qs.get('owner')||'';
  if (rawProject!==null && !/^(0|[1-9]\d*)$/.test(rawProject)) fail('项目编号无效。');
  const projectId=rawProject===null?null:Number(rawProject);
  if (owner&&!accountName(owner)) fail('成员账号无效。');
  const scope=projectScope(viewer,'p.id'), access=planAccess(viewer);
  const withHistory=qs.get('history')==='1';
  if (withHistory&&(projectId===null||!owner)) fail('请选择需要查看记录的成员和项目。');
  const [projects,members,records,carried,references,history]=await db.batch([
    db.prepare(`SELECT p.id,p.title,p.owner,COALESCE(pp.closedAt,'') AS closedAt FROM projects p
      LEFT JOIN project_plans pp ON pp.projectId=p.id WHERE ${scope.sql} AND (? IS NULL OR p.id=?) ORDER BY p.id`).bind(...scope.args,projectId,projectId),
    db.prepare(`SELECT m.projectId,m.name FROM (${memberSql}) m JOIN projects p ON p.id=m.projectId
      WHERE ${scope.sql} AND (? IS NULL OR p.id=?) ORDER BY m.name`).bind(...scope.args,projectId,projectId),
    db.prepare(`SELECT ${planColumns} FROM daily_plans d WHERE workDate=? AND (? IS NULL OR d.projectId=?)
      AND (?='' OR d.owner=?) AND ${access.sql} ORDER BY d.projectId,d.owner`).bind(date,projectId,projectId,owner,owner,...access.args),
    db.prepare(`SELECT c.projectId,c.owner,c.fromItem,c.targetDate FROM daily_carries c JOIN daily_plans d
      ON c.projectId=d.projectId AND c.owner=d.owner AND c.fromDate=d.workDate WHERE d.workDate=?
      AND (? IS NULL OR d.projectId=?) AND (?='' OR d.owner=?) AND ${access.sql} AND ${carryTargetExists}`)
      .bind(date,projectId,projectId,owner,owner,...access.args),
    db.prepare(`SELECT i.id,i.title,i.projectId,i.state,i.kind,i.cardId FROM plan_items i JOIN projects p ON p.id=i.projectId WHERE
      ${scope.sql} AND (? IS NULL OR p.id=?) ORDER BY i.id`).bind(...scope.args,projectId,projectId),
    ...(withHistory?[db.prepare(`SELECT c.action,c.actor,c.at,c.detail FROM daily_changes c JOIN daily_plans d
      ON d.projectId=c.projectId AND d.owner=c.owner AND d.workDate=c.workDate
      WHERE d.projectId=? AND d.owner=? AND d.workDate=? AND ${access.sql} ORDER BY c.version DESC`)
      .bind(projectId,owner,date,...access.args)]:[])
  ]);
  if (projectId>0&&!projects.results.length) fail('项目不存在或不可见。',404);
  if (projectId===0&&owner&&owner!==viewer.name&&!viewer.manager) fail('不能查看其他成员的内部工作。',403);
  const byProject=new Map(projects.results.map(p=>[p.id,{...p,members:[]}]));
  for (const m of members.results) byProject.get(m.projectId)?.members.push(m.name);
  return {date,projects:[...byProject.values()],plans:records.results.map(decode),carries:carried.results,
    references:references.results,...(history?{history:history.results.map(r=>({...r,detail:JSON.parse(r.detail)}))}:{})};
}

// This predicate is evaluated again inside the write transaction, so a departed
// member, a removed source project, or a moved linked card cannot authorize an old form.
function writeAccess(viewer,projectId,owner,planning) {
  if (projectId===0) return {sql:'?=1',args:[Number(viewer.name===owner)]};
  const scope=projectScope(viewer,'p.id');
  return {sql:`EXISTS (SELECT 1 FROM projects p WHERE p.id=? AND ${scope.sql}
    AND (p.owner=? OR ? IN (SELECT name FROM (${memberSql}) m WHERE m.projectId=p.id))
    AND (?=? OR (?=1 AND p.owner=?)))`,
    args:[projectId,...scope.args,owner,owner,viewer.name,owner,Number(planning),viewer.name]};
}
const actionFields={
  add:['title','cardId','deliveryItemId','estimatedHours'], edit:['itemId','title','cardId','deliveryItemId','estimatedHours'],
  remove:['itemId'],submit:[],none:[],result:['itemId','result','reason','next','actualHours'], close:['outcomes'],
  reopen:['reason'], carry:['itemId','targetDate']
};
const planningActions=['add','edit','remove'];
function setResult(item,body) {
  if (!['done','partial','unmet','cancelled','deferred','pending'].includes(body.result)) fail('请选择有效的事项结果。');
  const missing=['partial','unmet','cancelled','deferred'].includes(body.result);
  item.result=body.result;item.reason=str(body.reason,'原因或产出',1000,missing);
  item.next=str(body.next,'后续安排',1000,missing&&body.result!=='cancelled');item.actualHours=hours(body.actualHours);
}
function updatePlan(plan,body) {
  const a=body.action, items=plan.items, item=body.itemId && items.find(i=>i.id===body.itemId);
  if (body.itemId&&!item) fail('未找到这个每日事项。',404);
  if (['closed','none'].includes(plan.state)&&a!=='reopen') fail('这份日结已提交，修改前请先更正日结。',409);
  if (a==='add'||a==='edit') {
    if (a==='edit'&&(!item||plan.state!=='draft')) fail('已提交的原计划保留原文，可追加或说明变更。',409);
    const fields={title:str(body.title,'当天要完成的事情',240,true),estimatedHours:hours(body.estimatedHours),
      cardId:refId(body.cardId),deliveryItemId:refId(body.deliveryItemId)};
    if (fields.cardId && fields.deliveryItemId) fail('每个每日事项请选择一个关联对象。');
    if (item) Object.assign(item,fields);
    else items.push({...fields,id:body.requestId,kind:plan.state==='draft'?'original':'extra',result:'pending',reason:'',next:'',actualHours:null});
    return fields;
  }
  if (a==='remove') {
    if (!item||plan.state!=='draft') fail('仅能移除草稿中的事项。',409);
    items.splice(items.indexOf(item),1);
  } else if (a==='submit'||a==='none') {
    if ((plan.state!=='draft'&&!(a==='none'&&plan.state==='planned'))||(a==='none'&&items.length)) fail('请先核对当前草稿，已有事项时请提交原计划。',409);
    plan.state=a==='submit'?'planned':'none';
  } else if (a==='result') {
    if (!item||plan.state!=='planned') fail('请先提交原计划，再登记执行结果。',409);
    setResult(item,body);
  } else if (a==='close') {
    if (plan.state!=='planned'||!items.length) fail('请先提交原计划。没有安排时可登记无安排。',409);
    if (body.outcomes!==undefined) {
      if (!Array.isArray(body.outcomes)) fail('日结事项格式无效。');
      const pending=new Map(items.filter(i=>i.result==='pending').map(i=>[i.id,i]));
      for (const outcome of body.outcomes) {
        if (!outcome || typeof outcome!=='object' || Array.isArray(outcome)) fail('日结事项格式无效。');
        assertKeys(outcome,actionFields.result);
        const target=pending.get(outcome.itemId);
        if (!target) fail('只能补充仍待核对的事项，每项限填一次。',409);
        setResult(target,outcome);
        pending.delete(target.id);
      }
    }
    if (items.some(i=>i.result==='pending')) fail('请逐项核对当天结果。',409);
    plan.state='closed';
  } else if (a==='reopen') {
    str(body.reason,'更正原因',500,true);
    if (!['closed','none'].includes(plan.state)) fail('这份日结没有关闭。',409);
    plan.state=plan.state==='none'?'draft':'planned';
  }
  return {};
}
function historyDetail(a,body,plan) {
  const item=plan.items.find(i=>i.id===(a==='add'?body.requestId:body.itemId));
  const checked=new Set((body.outcomes||[]).map(i=>i.itemId));
  return JSON.stringify({state:plan.state,item:item||null,itemId:body.itemId||null,reason:body.reason||'',targetDate:body.targetDate||'',
    ...(checked.size?{outcomes:plan.items.filter(i=>checked.has(i.id))}:{})});
}
function closureDay(closedAt,timeZone) {
  let calendar;
  try { calendar=new Intl.DateTimeFormat('en-CA',{timeZone:timeZone||'UTC',year:'numeric',month:'2-digit',day:'2-digit'}); }
  catch { calendar=new Intl.DateTimeFormat('en-CA',{timeZone:'UTC',year:'numeric',month:'2-digit',day:'2-digit'}); }
  return calendar.format(new Date(closedAt));
}
async function dailyWrite(db,viewer,b,timeZone) {
  if (viewer.manager) fail('老板账号可查看每日工作，计划和日结由员工填报。',403);
  if (!b||typeof b!=='object'||Array.isArray(b)||!Object.hasOwn(actionFields,b.action)) fail('请选择有效的日报操作。');
  assertKeys(b,['projectId','owner','date','version','requestId','action',...actionFields[b.action]]);
  const date=dateValue(b.date), owner=b.owner||viewer.name, projectId=b.projectId;
  if (!Number.isSafeInteger(projectId)||projectId<0||!accountName(owner)||!Number.isSafeInteger(b.version)||b.version<0) fail('项目、成员或日计划版本无效。');
  if (!receiptPattern.test(b.requestId||'')||(actionFields[b.action].includes('itemId')&&!receiptPattern.test(b.itemId||''))) fail('缺少有效的提交或事项编号。');
  const signature=await creationFingerprint([viewer.name,...Object.keys(b).sort().map(k=>[k,b[k]])]);
  const access=writeAccess(viewer,projectId,owner,planningActions.includes(b.action));
  const scopeCheck=db.prepare('SELECT 1 WHERE '+access.sql).bind(...access.args);
  const receipt=db.prepare('SELECT signature,version FROM daily_changes WHERE requestId=?').bind(b.requestId);
  const fetchPlan=day=>db.prepare(`SELECT ${planColumns} FROM daily_plans WHERE projectId=? AND owner=? AND workDate=?`).bind(projectId,owner,day);
  const current=await db.batch([scopeCheck,receipt,fetchPlan(date),
    db.prepare('SELECT closedAt FROM project_plans WHERE projectId=?').bind(projectId)]);
  if (!current[0].results.length) fail('只有本人或获授权的项目负责人能执行这个操作。',403);
  function replay(row) {
    if(row.signature!==signature) fail('该提交编号已被其他操作使用。',409);
    return {ok:true,version:row.version};
  }
  if (current[1].results[0]) return replay(current[1].results[0]);
  function draft(row) { return row?decode(row):{state:'draft',version:0,items:[]}; }
  const source=draft(current[2].results[0]);
  if (source.version!==b.version) fail('日计划已更新，请重新核对后保存。',409);
  let workDate=date,plan=source,linked={},extraGuard='',extraArgs=[],carryInsert=null;
  if (b.action==='carry') {
    workDate=dateValue(b.targetDate);
    if(workDate<=date) fail('续办日期必须晚于原工作日期。');
    const from=source.items.find(i=>i.id===b.itemId);
    if (!from||!['partial','unmet','deferred'].includes(from.result)||source.state==='draft') fail('请选择仍有剩余工作的事项。',409);
    plan=draft(await fetchPlan(workDate).first());
    if(['closed','none'].includes(plan.state)) fail('目标日期的日结已关闭，请选择其他日期。',409);
    const to={id:b.requestId,kind:plan.state==='draft'?'original':'extra',title:from.next.length>240?from.title:(from.next||from.title),
      result:'pending',reason:'',next:'',estimatedHours:null,actualHours:null,cardId:from.cardId,
      deliveryItemId:from.deliveryItemId,fromDate:date,fromItem:from.id};
    plan.items.push(to);linked=to;
    extraGuard=` AND EXISTS (SELECT 1 FROM daily_plans WHERE projectId=? AND owner=? AND workDate=? AND version=?)
      AND NOT EXISTS (SELECT 1 FROM daily_carries c WHERE projectId=? AND owner=? AND fromDate=? AND fromItem=? AND ${carryTargetExists})`;
    extraArgs=[projectId,owner,date,b.version,projectId,owner,date,b.itemId];
    carryInsert=db.prepare(`INSERT INTO daily_carries SELECT ?,?,?,?,? WHERE
      EXISTS (SELECT 1 FROM daily_plans WHERE projectId=? AND owner=? AND workDate=? AND lastKey=?)
      ON CONFLICT(projectId,owner,fromDate,fromItem) DO UPDATE SET targetDate=excluded.targetDate`)
      .bind(projectId,owner,date,b.itemId,workDate,projectId,owner,workDate,b.requestId);
  } else linked=updatePlan(plan,b);
  if (linked.cardId) {
    const scope=projectScope(viewer,'c.projectId');
    extraGuard+=` AND EXISTS (SELECT 1 FROM cards c WHERE c.id=? AND ((?=0 AND c.projectId IS NULL
      AND (c.owner=? OR (c.owner='' AND EXISTS (SELECT 1 FROM workflow_events e WHERE e.card_id=c.id AND e.action='创建' AND e.actor=?)))) OR (c.projectId=? AND ${scope.sql})))`;
    extraArgs.push(linked.cardId,projectId,owner,owner,projectId,...scope.args);
  }
  if (linked.deliveryItemId) {
    extraGuard+=' AND EXISTS (SELECT 1 FROM plan_items WHERE id=? AND projectId=?)';
    extraArgs.push(linked.deliveryItemId,projectId);
  }
  // Reports already started and dates through the delivery day can still be completed.
  if (projectId && !plan.version) {
    const closedAt=current[3].results[0]?.closedAt||'';
    if (closedAt && workDate>closureDay(closedAt,timeZone)) fail('项目已交付，不能为交付后的日期新建日计划。',409);
    extraGuard+=" AND COALESCE((SELECT closedAt FROM project_plans WHERE projectId=?),'')=?";
    extraArgs.push(projectId,closedAt);
  }
  const now=new Date().toISOString(),v=plan.version+1;
  const save=db.prepare(`INSERT INTO daily_plans(projectId,owner,workDate,version,state,items,updated,actor,lastKey)
    SELECT ?,?,?,?,?,?,?,?,? WHERE ${access.sql} AND NOT EXISTS (SELECT 1 FROM daily_changes WHERE requestId=?)
    AND COALESCE((SELECT version FROM daily_plans WHERE projectId=? AND owner=? AND workDate=?),0)=?${extraGuard}
    ON CONFLICT(projectId,owner,workDate) DO UPDATE SET version=excluded.version,state=excluded.state,items=excluded.items,
    updated=excluded.updated,actor=excluded.actor,lastKey=excluded.lastKey`)
    .bind(projectId,owner,workDate,v,plan.state,JSON.stringify(plan.items),now,viewer.name,b.requestId,...access.args,b.requestId,projectId,owner,workDate,plan.version,...extraArgs);
  const audit=db.prepare(`INSERT INTO daily_changes(requestId,signature,projectId,owner,workDate,version,actor,at,action,detail)
    SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM daily_plans WHERE projectId=? AND owner=? AND workDate=? AND lastKey=?)
    ON CONFLICT DO NOTHING`).bind(b.requestId,signature,projectId,owner,workDate,v,viewer.name,now,b.action,historyDetail(b.action,b,plan),projectId,owner,workDate,b.requestId);
  const results=await db.batch([save,audit,...(carryInsert?[carryInsert]:[]),receipt]);
  const recorded=results.at(-1).results[0];
  if(recorded) return replay(recorded);
  fail('日计划、所属项目或关联事项已变化，或该事项已续办。请重新核对。',409);
}
export async function handleDailyWork(db,request,viewer,path) {
  if (path!=='/api/daily-work') fail('未找到此日报接口。',404);
  if (!viewer.name) fail('请先登录后查看每日工作。',403);
  let data;
  if (request.method==='GET') data=await dailyRead(db,viewer,new URL(request.url).searchParams);
  else if(request.method==='POST') {
    if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type')||'')) fail('请使用 JSON 格式提交。',415);
    const raw=await request.text();if(raw.length>32000) fail('提交的内容过长。',413);
    let body;try { body=JSON.parse(raw); } catch { fail('提交的格式无效。'); }
    data=await dailyWrite(db,viewer,body,request.headers.get('X-Flow-Time-Zone'));
  } else fail('未找到此日报接口。',404);
  return Response.json(data,{headers:{'Cache-Control':'no-store'}});
}
