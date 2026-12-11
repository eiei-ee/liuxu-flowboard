import { ApiError, creationFingerprint, receiptPattern, requireVersion } from './api-fields.mjs';
import { accountName } from './identity.mjs';
import { projectScope } from './visibility.mjs';

const projectFields = 'projectId,version,startDate,originalDue,agreedDue,forecastDue,closedAt,membersJson,contractDays,calendar';
const itemFields = 'id,projectId,version,kind,title,phase,owner,due,criteria,cardId,state,note,help,followUpBy,coordinationOwner,coordinationCardId,dailySource,updatedAt';
const stale = '这条记录或你的项目权限已变更，请刷新后重新核对。';
const dbTime = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const actor = "COALESCE((SELECT actor FROM workflow_action WHERE slot=1),'系统')";
const moveReason = "COALESCE((SELECT reason FROM workflow_action WHERE slot=1),'')";
const linkedState = "CASE WHEN (SELECT role FROM stage_meta WHERE stage_id=NEW.stage)='done' THEN 'done' ELSE 'open' END";
const unfinishedProjectCards = projectIdSql => `FROM cards c LEFT JOIN stage_meta m ON m.stage_id=c.stage
  WHERE c.projectId=${projectIdSql} AND m.role IS NOT 'done'`;
const deliveredProjectCards = projectIdSql => `FROM cards c JOIN stage_meta m ON m.stage_id=c.stage
  WHERE c.projectId=${projectIdSql} AND m.role='done'`;
const projectSnapshot = "json_object('startDate',NEW.startDate,'originalDue',NEW.originalDue,'agreedDue',NEW.agreedDue,'forecastDue',NEW.forecastDue,'members',json(NEW.membersJson),'contractDays',NEW.contractDays,'calendar',NEW.calendar,'closedAt',NEW.closedAt)";
const itemSnapshot = "json_patch(json_object('kind',NEW.kind,'title',NEW.title,'phase',NEW.phase,'owner',NEW.owner,'due',NEW.due,'criteria',NEW.criteria,'cardId',NEW.cardId,'state',NEW.state,'note',NEW.note,'help',NEW.help,'followUpBy',NEW.followUpBy,'coordinationOwner',NEW.coordinationOwner),json_object('coordinationCardId',NEW.coordinationCardId,'dailySource',json(NEW.dailySource)))";
const itemEvent = `INSERT INTO plan_events(projectId,itemId,at,actor,action,reason,snapshot)
  VALUES(NEW.projectId,NEW.id,NEW.updatedAt,NEW.actor,NEW.action,NEW.reason,${itemSnapshot});
  UPDATE project_memberships SET revision=revision+1 WHERE projectId=NEW.projectId;`;
const itemAuditTriggers = [
  `CREATE TRIGGER IF NOT EXISTS plan_item_created AFTER INSERT ON plan_items BEGIN ${itemEvent} END`,
  `CREATE TRIGGER IF NOT EXISTS plan_item_changed AFTER UPDATE OF version ON plan_items BEGIN ${itemEvent}
    UPDATE project_plans SET closedAt='',version=version+1,actor=NEW.actor,updatedAt=NEW.updatedAt,
      action='重新打开项目',reason='交付事项重新打开'
    WHERE projectId=NEW.projectId AND closedAt<>'' AND NEW.kind='delivery' AND NEW.state='open'; END`
];
const reopenForCard = `UPDATE project_plans SET closedAt='',version=version+1,actor=${actor},updatedAt=NEW.updated,
    action='重新打开项目',reason='项目还有未交付的工作卡 #'||NEW.id
    WHERE projectId=NEW.projectId AND closedAt<>'';`;
const projectCardReopenTriggers = [
  `CREATE TRIGGER IF NOT EXISTS plan_reopen_for_card_insert AFTER INSERT ON cards
    WHEN NEW.projectId IS NOT NULL AND ${linkedState}='open' BEGIN ${reopenForCard} END`,
  `CREATE TRIGGER IF NOT EXISTS plan_reopen_for_card_update AFTER UPDATE OF stage,projectId ON cards
    WHEN NEW.projectId IS NOT NULL AND (NEW.stage<>OLD.stage OR NEW.projectId IS NOT OLD.projectId)
      AND ${linkedState}='open' BEGIN ${reopenForCard} END`
];
const cardCoordinationSchema = [
  `CREATE UNIQUE INDEX IF NOT EXISTS plan_active_card_coordination
    ON plan_items(projectId,COALESCE(coordinationCardId,cardId))
    WHERE (coordinationCardId IS NOT NULL OR cardId IS NOT NULL) AND state<>'cancelled' AND help<>''`,
  `CREATE TRIGGER IF NOT EXISTS plan_coordination_card_moved AFTER UPDATE OF projectId ON cards
    WHEN NEW.projectId IS NOT OLD.projectId BEGIN UPDATE plan_items
    SET coordinationCardId=NULL,version=version+1,updatedAt=${dbTime},actor=${actor},
      action='协调工作卡移出项目',reason='保留原项目的协调记录'
    WHERE projectId=OLD.projectId AND coordinationCardId=OLD.id
      AND NOT EXISTS(SELECT 1 FROM project_memberships WHERE projectId=OLD.projectId AND deleting=1); END`,
  `CREATE TRIGGER IF NOT EXISTS plan_coordination_card_removed AFTER DELETE ON cards BEGIN UPDATE plan_items
    SET coordinationCardId=NULL,version=version+1,updatedAt=${dbTime},actor=${actor},
      action='协调工作卡已删除',reason='保留原项目的协调记录'
    WHERE projectId=OLD.projectId AND coordinationCardId=OLD.id; END`
];
const dailyCoordinationIndex = `CREATE UNIQUE INDEX IF NOT EXISTS plan_active_daily_coordination
  ON plan_items(projectId,dailySource) WHERE dailySource IS NOT NULL AND state<>'cancelled' AND help<>''`;

async function upgradePlanItems(db) {
  const marker = await db.prepare("SELECT 1 FROM sqlite_master WHERE name='plan_item_changed' AND sql LIKE '%NEW.dailySource%'").first();
  if (marker) return;
  const columns = (await db.prepare("SELECT name FROM pragma_table_info('plan_items')").all()).results;
  for (const [name,type] of [['phase',"TEXT NOT NULL DEFAULT ''"],['coordinationOwner',"TEXT NOT NULL DEFAULT ''"],['coordinationCardId','INTEGER'],['dailySource','TEXT']]) {
    if (columns.some(column=>column.name===name)) continue;
    try { await db.prepare(`ALTER TABLE plan_items ADD COLUMN ${name} ${type}`).run(); }
    catch (error) {
      if (!/duplicate column name/i.test(String(error.message)+' '+String(error.cause?.message))) throw error;
    }
  }
  await db.batch(["UPDATE plan_items SET coordinationOwner=owner WHERE help<>'' AND coordinationOwner=''",
    'DROP TRIGGER IF EXISTS plan_item_created','DROP TRIGGER IF EXISTS plan_item_changed',
    ...itemAuditTriggers,...cardCoordinationSchema,dailyCoordinationIndex].map(sql=>db.prepare(sql)));
}

export async function installPlanning(db) {
  if (await db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='plan_archive_project'").first()) {
    await upgradePlanItems(db);
    const {count}=await db.prepare(`SELECT COUNT(*) AS count FROM sqlite_master WHERE type='trigger'
      AND name IN ('plan_reopen_for_card_insert','plan_reopen_for_card_update')`).first();
    if (count!==projectCardReopenTriggers.length)
      await db.batch(projectCardReopenTriggers.map(sql=>db.prepare(sql)));
    return;
  }
  // Records retain their original project identity after a project removal.
  // All normal reads join a live, authorized project (including manager reads).
  const schema = [
    `CREATE TABLE IF NOT EXISTS project_plans (
      projectId INTEGER PRIMARY KEY, version INTEGER NOT NULL DEFAULT 1, startDate TEXT NOT NULL DEFAULT '',
      originalDue TEXT NOT NULL DEFAULT '', agreedDue TEXT NOT NULL DEFAULT '', forecastDue TEXT NOT NULL DEFAULT '',
      contractDays INTEGER, calendar TEXT NOT NULL DEFAULT '', membersJson TEXT NOT NULL DEFAULT '[]',
      closedAt TEXT NOT NULL DEFAULT '', updatedAt TEXT NOT NULL DEFAULT '', actor TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '', action TEXT NOT NULL DEFAULT '')`,
    `CREATE TABLE IF NOT EXISTS project_participants (projectId INTEGER NOT NULL, name TEXT NOT NULL,PRIMARY KEY(projectId,name))`,
    'CREATE INDEX IF NOT EXISTS project_participants_name ON project_participants(name,projectId)',
    `CREATE TABLE IF NOT EXISTS plan_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT, projectId INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 1, kind TEXT NOT NULL,
      title TEXT NOT NULL, phase TEXT NOT NULL DEFAULT '', owner TEXT NOT NULL, due TEXT NOT NULL, criteria TEXT NOT NULL, cardId INTEGER,
      state TEXT NOT NULL DEFAULT 'open', note TEXT NOT NULL, help TEXT NOT NULL, followUpBy TEXT NOT NULL,
      coordinationOwner TEXT NOT NULL DEFAULT '',coordinationCardId INTEGER,dailySource TEXT,
      updatedAt TEXT NOT NULL,actor TEXT NOT NULL, action TEXT NOT NULL,reason TEXT NOT NULL,
      requestKey TEXT UNIQUE NOT NULL, fingerprint TEXT NOT NULL)`,
    'CREATE INDEX IF NOT EXISTS plan_items_project ON plan_items(projectId,state,due,id)',
    'CREATE INDEX IF NOT EXISTS plan_items_owner ON plan_items(owner,projectId)',
    'CREATE UNIQUE INDEX IF NOT EXISTS plan_item_card ON plan_items(projectId,cardId) WHERE cardId IS NOT NULL AND state<>\'cancelled\'',
    `CREATE TABLE IF NOT EXISTS plan_events (id INTEGER PRIMARY KEY AUTOINCREMENT,projectId INTEGER NOT NULL,
      itemId INTEGER,at TEXT NOT NULL,actor TEXT NOT NULL,action TEXT NOT NULL,reason TEXT NOT NULL,snapshot TEXT NOT NULL)`,
    'CREATE INDEX IF NOT EXISTS plan_events_project ON plan_events(projectId,id)',
    `CREATE TABLE IF NOT EXISTS plan_archives (projectId INTEGER PRIMARY KEY,title TEXT NOT NULL,archivedAt TEXT NOT NULL)`,
    'INSERT OR IGNORE INTO project_plans(projectId) SELECT id FROM projects',
    `CREATE TRIGGER IF NOT EXISTS plan_for_project AFTER INSERT ON projects BEGIN
       INSERT INTO project_plans(projectId) VALUES(NEW.id); END`,
    `CREATE TRIGGER IF NOT EXISTS plan_members_changed AFTER UPDATE OF membersJson ON project_plans
      WHEN NEW.membersJson<>OLD.membersJson BEGIN DELETE FROM project_participants WHERE projectId=NEW.projectId;
      INSERT INTO project_participants(projectId,name) SELECT NEW.projectId,value FROM json_each(NEW.membersJson); END`,
    `CREATE TRIGGER IF NOT EXISTS plan_saved AFTER UPDATE OF version ON project_plans BEGIN
      INSERT INTO plan_events(projectId,at,actor,action,reason,snapshot)
      VALUES(NEW.projectId,NEW.updatedAt,NEW.actor,NEW.action,NEW.reason,${projectSnapshot});
      UPDATE project_memberships SET revision=revision+1 WHERE projectId=NEW.projectId; END`,
    ...itemAuditTriggers,...projectCardReopenTriggers,
    ...cardCoordinationSchema,dailyCoordinationIndex,
    `CREATE TRIGGER IF NOT EXISTS plan_card_stage AFTER UPDATE OF stage ON cards
      WHEN OLD.stage<>NEW.stage AND OLD.projectId=NEW.projectId BEGIN UPDATE plan_items
      SET state=${linkedState},version=version+1,updatedAt=NEW.updated,actor=${actor},reason=${moveReason},
        action=CASE WHEN ${linkedState}='done' THEN '关联工作卡已交付' ELSE '关联工作卡重新打开' END
      WHERE projectId=NEW.projectId AND cardId=NEW.id AND state<>'cancelled' AND state<>${linkedState}; END`,
    `CREATE TRIGGER IF NOT EXISTS plan_card_project AFTER UPDATE OF projectId ON cards
      WHEN NEW.projectId IS NOT OLD.projectId BEGIN UPDATE plan_items SET cardId=NULL,
        state=CASE WHEN state='cancelled' THEN state ELSE 'open' END,version=version+1,
        updatedAt=${dbTime},actor=${actor},action='关联工作卡移出项目',reason='请核对后续承接事项'
      WHERE projectId=OLD.projectId AND cardId=OLD.id
        AND NOT EXISTS(SELECT 1 FROM project_memberships WHERE projectId=OLD.projectId AND deleting=1); END`,
    `CREATE TRIGGER IF NOT EXISTS plan_card_removed AFTER DELETE ON cards BEGIN UPDATE plan_items
      SET cardId=NULL,state=CASE WHEN state='cancelled' THEN state ELSE 'open' END,version=version+1,
        updatedAt=${dbTime},actor=${actor},action='关联工作卡已删除',reason='请核对事项结果'
      WHERE projectId=OLD.projectId AND cardId=OLD.id; END`,
    `CREATE TRIGGER IF NOT EXISTS plan_archive_project AFTER DELETE ON projects BEGIN
      INSERT INTO plan_archives(projectId,title,archivedAt) VALUES(OLD.id,OLD.title,${dbTime});
      DELETE FROM project_participants WHERE projectId=OLD.id; END`
  ];
  await db.batch(schema.map(sql => db.prepare(sql)));
}

function reject(message) { throw new ApiError(400,message); }
function keys(body,allowed) {
  if (Object.keys(body).some(k => !allowed.includes(k))) reject('提交内容含不支持的字段。');
}
function textValue(value,label,limit,required=false) {
  if (typeof value!=='string' || value.length>limit || (required && !value.trim())) reject('请填写有效的'+label+'。');
  return value.trim();
}
function date(value,label,required=false) {
  if (!required && value==='') return '';
  if (typeof value!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10)!==value) reject('请填写有效的'+label+'。');
  return value;
}
function visible(viewer,projectId,edit=false) {
  const scope=projectScope(viewer,'p.id');
  return {sql:`EXISTS(SELECT 1 FROM projects p WHERE p.id=? AND ${scope.sql}${edit?' AND (p.owner=? OR ?=1)':''})`,
    args:[projectId,...scope.args,...(edit?[viewer.name,Number(viewer.manager)]:[])]};
}
function unpackPlan(row) {
  const {membersJson,...fields}=row;
  return {...fields,members:JSON.parse(membersJson)};
}
function parseHistory(rows) {
  return rows.map(({snapshot,...row})=>({...row,snapshot:JSON.parse(snapshot)}));
}
async function details(db,viewer,id,archived,getManagers) {
  const access=archived?{sql:'EXISTS(SELECT 1 FROM plan_archives WHERE projectId=?) AND ?=1',args:[id,Number(viewer.manager)]}:visible(viewer,id);
  const read=(fields,table,ordering='')=>db.prepare(`SELECT ${fields} FROM ${table}
    WHERE projectId=? AND ${access.sql} ${ordering}`).bind(id,...access.args);
  const [plan,items,history,daily]=await db.batch([
    read(projectFields,'project_plans'),read(itemFields,'plan_items','ORDER BY due,id'),
    read('at,actor,action,reason,itemId,snapshot','plan_events','ORDER BY id DESC'),
    ...(archived?[read('owner,workDate,state,items,updated,actor','daily_plans','ORDER BY workDate DESC,owner')]:[])]);
  if (!plan.results.length) throw new ApiError(404,'项目不存在或当前账号无权查看。');
  return {plan:unpackPlan(plan.results[0]),items:items.results.map(i=>({...i,dailySource:JSON.parse(i.dailySource)})),history:parseHistory(history.results),
    ...(!archived ? {coordinationManagers:getManagers()} : {}),
    ...(daily?{dailyRecords:daily.results.map(row=>({...row,items:JSON.parse(row.items)}))}:{})};
}
async function overview(db,viewer,today) {
  const scope=projectScope(viewer,'p.id');
  const [rows,mine]=await db.batch([db.prepare(`SELECT pp.projectId,pp.startDate,pp.originalDue,pp.agreedDue,pp.forecastDue,pp.closedAt,
    COUNT(CASE WHEN i.kind='delivery' AND i.state='open' THEN 1 END) AS openCount,
    COUNT(CASE WHEN i.kind='delivery' AND i.state='done' THEN 1 END) AS doneCount,
    COUNT(CASE WHEN i.kind='delivery' AND i.state='cancelled' THEN 1 END) AS cancelledCount,
    COUNT(CASE WHEN i.kind='delivery' AND i.state='open' AND i.due<? THEN 1 END) AS overdueCount,
    COUNT(CASE WHEN i.kind='delivery' AND i.state='open' AND i.due=? THEN 1 END) AS dueTodayCount,
    MAX(CASE WHEN i.kind='delivery' AND i.state='open' THEN i.due END) AS latestOpenDue,
    (SELECT COUNT(*) ${unfinishedProjectCards('p.id')}) AS unfinishedCardCount,
    (SELECT COUNT(*) ${deliveredProjectCards('p.id')}) AS deliveredCardCount,
    (SELECT MAX(c.due) ${unfinishedProjectCards('p.id')}
      AND NOT EXISTS(SELECT 1 FROM plan_items linked WHERE linked.projectId=p.id
        AND linked.cardId=c.id AND linked.kind='delivery' AND linked.state<>'cancelled')) AS latestOpenCardDue,
    (SELECT json_object('id',c.id,'title',c.title,'due',c.due) ${unfinishedProjectCards('p.id')}
      ORDER BY c.due='',c.due,c.id LIMIT 1) AS nextCard,
    COUNT(CASE WHEN pp.closedAt='' AND i.state<>'cancelled' AND i.help<>'' THEN 1 END) AS coordinationCount,
    (SELECT json_object('id',n.id,'title',n.title,'due',n.due,'owner',n.owner) FROM plan_items n
      WHERE n.projectId=p.id AND n.kind='delivery' AND n.state='open' ORDER BY n.due,n.id LIMIT 1) AS nextItem,
    (SELECT json_object('id',n.id,'title',n.title,'help',n.help,'due',n.due,'owner',n.owner,'followUpBy',n.followUpBy,'coordinationOwner',n.coordinationOwner)
      FROM plan_items n WHERE n.projectId=p.id AND pp.closedAt='' AND n.state<>'cancelled' AND n.help<>''
      ORDER BY COALESCE(NULLIF(n.followUpBy,''),n.due),n.id LIMIT 1) AS coordination,
    COALESCE(MAX(i.updatedAt),'') AS lastItemUpdate,
    (SELECT COUNT(*) FROM daily_plans d WHERE d.projectId=p.id AND d.workDate=? AND d.state='closed') AS dailyReported,
    (SELECT COUNT(*) FROM daily_plans d WHERE d.projectId=p.id AND d.workDate=? AND d.state='none') AS dailyNoWork,
    (SELECT COUNT(*) FROM daily_plans d WHERE d.projectId=p.id AND d.workDate=? AND pp.closedAt='' AND d.state IN ('draft','planned')) AS dailyPending
    FROM projects p JOIN project_plans pp ON pp.projectId=p.id LEFT JOIN plan_items i ON i.projectId=p.id
    WHERE ${scope.sql} GROUP BY p.id ORDER BY p.id`).bind(today,today,today,today,today,...scope.args),
    db.prepare(`SELECT i.id,i.projectId,p.title AS projectTitle,i.title,i.help,i.followUpBy,i.due,i.coordinationOwner
      FROM plan_items i JOIN projects p ON p.id=i.projectId JOIN project_plans pp ON pp.projectId=p.id
      WHERE i.coordinationOwner=? AND i.state<>'cancelled' AND i.help<>'' AND pp.closedAt='' AND ${scope.sql}
      ORDER BY COALESCE(NULLIF(i.followUpBy,''),i.due),i.id`).bind(viewer.name,...scope.args)]);
  return {myCoordination:mine.results, projects:rows.results.map(p=>({...p,nextItem:JSON.parse(p.nextItem),
    nextCard:JSON.parse(p.nextCard),coordination:JSON.parse(p.coordination)}))};
}

async function savedProject(db,viewer,id) {
  const scope=projectScope(viewer,'p.id');
  const p=await db.prepare(`SELECT pp.*,p.owner FROM project_plans pp JOIN projects p ON pp.projectId=p.id
    WHERE p.id=? AND ${scope.sql}`).bind(id,...scope.args).first();
  if(!p)throw new ApiError(404,'项目不存在或当前账号无权查看。');
  return p;
}
function isLead(viewer,project) { return viewer.manager || viewer.name===project.owner; }
function permittedLead(viewer,project) {
  if(!isLead(viewer,project)) throw new ApiError(403,'由项目负责人或看板管理员维护项目计划。');
}
function changed(result) { if(!result.meta.changes) throw new ApiError(409,stale); }
async function savePlan(db,viewer,id,body) {
  keys(body,['version','startDate','agreedDue','forecastDue','members','contractDays','calendar','reason','closed']);
  requireVersion(body.version);
  const old=await savedProject(db,viewer,id);
  permittedLead(viewer,old);
  if(old.version!==body.version)throw new ApiError(409,stale);
  const next={...old};
  for(const k of ['startDate','agreedDue','forecastDue'])if(k in body)next[k]=date(body[k],'日期');
  if(next.startDate&&[next.agreedDue,next.forecastDue].some(d=>d&&d<next.startDate))reject('交付日不能早于开工日。');
  if ('members' in body) {
    if (!Array.isArray(body.members)||body.members.length>80||body.members.some(v=>!accountName(v))) reject('请填写有效的项目成员。');
    next.membersJson=JSON.stringify([...new Set(body.members)].sort());
  }
  if ('contractDays' in body){
    if(body.contractDays!==null&&(!Number.isInteger(body.contractDays)||body.contractDays<=0||body.contractDays>36500))reject('请填写有效的约定工期。');
    next.contractDays=body.contractDays;
  }
  if ('calendar' in body)next.calendar=textValue(body.calendar,'工作日历',150);
  const reason=textValue(body.reason??'','变更或交接说明',1000);
  if(old.agreedDue && next.agreedDue!==old.agreedDue){
    if(!viewer.manager)throw new ApiError(403,'请由看板管理员登记对客改期依据。');
    if(!next.agreedDue || !reason)reject('请填写新的约定交付日和改期依据。');
  }
  if('closed' in body && typeof body.closed!=='boolean')reject('请选择是否结项。');
  const close=body.closed===true&&!old.closedAt;
  const reopen=body.closed===false&&!!old.closedAt;
  if((close||reopen)&&!reason)reject(close?'请填写验收和交接依据。':'请填写重新打开项目的原因。');
  if(old.closedAt&&!reopen)throw new ApiError(409,'请先重新打开已交付项目。');
  const now=new Date().toISOString(), access=visible(viewer,id,true);
  if(!close&&!reopen && ['startDate','agreedDue','forecastDue','contractDays','calendar','membersJson'].every(k=>next[k]===old[k]))
    return {ok:true};
  const closeGuard=close?` AND (EXISTS(SELECT 1 FROM plan_items WHERE projectId=? AND kind='delivery' AND state='done')
      OR EXISTS(SELECT 1 ${deliveredProjectCards('?')}))
    AND NOT EXISTS(SELECT 1 FROM plan_items WHERE projectId=? AND (state='open' OR (state='done' AND help<>'')))
    AND NOT EXISTS(SELECT 1 ${unfinishedProjectCards('?')})`:'';
  const write=await db.prepare(`UPDATE project_plans SET version=version+1,startDate=?,originalDue=?,agreedDue=?,forecastDue=?,
     membersJson=?,contractDays=?,calendar=?,closedAt=?,updatedAt=?,actor=?,reason=?,action=?
     WHERE projectId=? AND version=? AND ${access.sql}${closeGuard}`).bind(next.startDate,old.originalDue||next.agreedDue,
     next.agreedDue,next.forecastDue,next.membersJson,next.contractDays,next.calendar,close?now:reopen?'':old.closedAt,now,
      viewer.name,reason,close?'确认项目交付':reopen?'重新打开项目':'更新项目计划',id,body.version,...access.args,...(close?[id,id,id,id]:[])).run();
  if(close&&!write.meta.changes){
    const {results:cards}=await db.prepare(`SELECT c.id,c.title ${unfinishedProjectCards('?')}
      AND ${access.sql} ORDER BY c.id LIMIT 4`).bind(id,...access.args).all();
    if(cards.length){
      const titles=cards.slice(0,3).map(card=>'#'+card.id+' '+card.title).join('、');
      throw new ApiError(409,'请先交付工作卡 '+titles+(cards.length>3?' 等。':'。'));
    }
    throw new ApiError(409,'请完成必交事项、处理待协调工作，并核对当前版本再结项。');
  }
  changed(write);
  return {ok:true};
}

const inputFields=['title','owner','due','criteria','cardId','note','help','followUpBy','phase','coordinationOwner'];
function itemValues(body,getManagers,old={kind:'delivery',cardId:null,state:'open',criteria:'',note:'',help:'',followUpBy:'',phase:'',coordinationOwner:''}) {
  const v={...old,...body};
  if(!['delivery','coordination'].includes(v.kind))reject('请选择事项用途。');
  v.title=textValue(v.title,'事项名称',200,true);
  v.phase=textValue(v.phase,'阶段名称',80);
  if(v.kind==='coordination'&&v.phase)reject('只有交付事项可以分组。');
  if(!accountName(v.owner))reject('请指定有效的事项负责人。');
  v.due=date(v.due,'事项到期日',true);
  v.criteria=textValue(v.criteria,'完成条件',1500,v.kind==='delivery');
  v.note=textValue(v.note,'说明',1600);
  v.help=textValue(v.help,'协调内容',1000,v.kind==='coordination'&&v.state==='open');
  v.followUpBy=date(v.followUpBy,'最晚答复日');
  if (!v.help) {
    if (body.coordinationOwner) reject('请先填写协调事项。');
    v.followUpBy='';v.coordinationOwner='';
  } else if ('coordinationOwner' in body) {
    if (!accountName(v.coordinationOwner) || (v.coordinationOwner!==old.coordinationOwner && !getManagers().includes(v.coordinationOwner)))
      reject('请选择有效的协调跟进人。');
  } else {
    // Old clients shared the delivery owner with coordination. Preserve that routing.
    v.coordinationOwner=v.kind==='coordination' ? v.owner : old.coordinationOwner||v.owner;
  }
  if(v.cardId!==null && (!Number.isSafeInteger(v.cardId)||v.cardId<1||v.kind!=='delivery'))reject('请选择本项目的工作卡。');
  if(!['open','done','cancelled'].includes(v.state))reject('无效的事项状态。');
  return v;
}
const statusOfCard=`(SELECT CASE WHEN m.role='done' THEN 'done' ELSE 'open' END
  FROM cards c JOIN stage_meta m ON m.stage_id=c.stage WHERE c.id=? AND c.projectId=?)`;
const projectOpen="EXISTS(SELECT 1 FROM project_plans WHERE projectId=? AND closedAt='')";

function dailyCoordinationSource(raw,viewer,kind,linkedCardId) {
  if(raw==null)return null;
  if(kind!=='coordination'||linkedCardId!=null||typeof raw!=='object'||Array.isArray(raw))reject('请选择独立填写的每日事项发起协调。');
  keys(raw,['owner','date','itemId']);
  if(!accountName(raw.owner)||typeof raw.itemId!=='string'||!receiptPattern.test(raw.itemId))reject('每日事项来源无效，请重新选择。');
  if(raw.owner!==viewer.name)throw new ApiError(403,'请在自己的每日事项上发起协调。');
  return {owner:raw.owner,date:date(raw.date,'工作日期',true),itemId:raw.itemId};
}

async function addItem(db,viewer,id,body,getManagers){
  keys(body,['kind','requestId','coordinationCardId','dailySource',...inputFields]);
  if(typeof body.requestId!=='string'||!receiptPattern.test(body.requestId))reject('缺少有效的新增事项标识，请重试。');
  const project=await savedProject(db,viewer,id);
  const values=itemValues(body,getManagers);
  const coordinationCardId=body.coordinationCardId??null;
  if (coordinationCardId!==null && (values.kind!=='coordination'||!Number.isSafeInteger(coordinationCardId)||coordinationCardId<1))
    reject('请选择本项目的工作卡发起协调。');
  if (values.kind==='coordination' && values.owner!==values.coordinationOwner) reject('独立协调事项的负责人和跟进人须一致。');
  const linkedCardId=values.cardId??coordinationCardId;
  const dailySource=dailyCoordinationSource(body.dailySource,viewer,values.kind,linkedCardId);
  const editor=values.kind==='delivery';
  if(editor)permittedLead(viewer,project);
  const access=visible(viewer,id,editor);
  const requestKey=body.requestId.toLowerCase();
  const draft=[id,viewer.name,values.kind,...inputFields.filter(k=>k!=='phase'&&k!=='coordinationOwner').map(k=>values[k])];
  // Old receipts predate the optional phase and separately assigned coordinator.
  if(values.phase)draft.push(values.phase);
  if(values.help && values.coordinationOwner!==values.owner)draft.push({coordinationOwner:values.coordinationOwner});
  if(coordinationCardId!==null)draft.push({coordinationCardId});
  if(dailySource)draft.push({dailySource});
  const fingerprint=await creationFingerprint(draft);
  const state=values.cardId?statusOfCard:"'open'";
  const cardArgs=values.cardId?[values.cardId,id]:[];
  let guard='',guardArgs=[];
  if(linkedCardId){
    guard=' AND EXISTS(SELECT 1 FROM cards WHERE id=? AND projectId=?)';
    guardArgs=[linkedCardId,id];
  }else if(dailySource){
    guard=` AND EXISTS(SELECT 1 FROM daily_plans d,json_each(d.items) j
      WHERE d.projectId=? AND d.owner=? AND d.workDate=? AND d.state IN ('planned','closed')
      AND json_extract(j.value,'$.id')=? AND json_extract(j.value,'$.result')<>'done'
      AND json_extract(j.value,'$.cardId') IS NULL AND json_extract(j.value,'$.deliveryItemId') IS NULL)`;
    guardArgs=[id,dailySource.owner,dailySource.date,dailySource.itemId];
  }
  const [ins,receipt]=await db.batch([
    db.prepare(`INSERT INTO plan_items(projectId,kind,title,phase,owner,due,criteria,cardId,state,note,help,followUpBy,coordinationOwner,coordinationCardId,dailySource,updatedAt,actor,action,reason,requestKey,fingerprint)
      SELECT ?,?,?,?,?,?,?,?,${state},?,?,?,?,?,?,?,?,'登记事项','',?,? WHERE ${projectOpen} AND ${access.sql}${guard}
      ON CONFLICT DO NOTHING`)
      .bind(id,values.kind,values.title,values.phase,values.owner,values.due,values.criteria,values.cardId,...cardArgs,
        values.note,values.help,values.followUpBy,values.coordinationOwner,coordinationCardId,dailySource?JSON.stringify(dailySource):null,new Date().toISOString(),viewer.name,requestKey,fingerprint,id,...access.args,...guardArgs),
    db.prepare(`SELECT id,fingerprint FROM plan_items WHERE requestKey=? AND projectId=? AND ${access.sql}`).bind(requestKey,id,...access.args)
  ]);
  const row=receipt.results[0];
  if ((!row || row.fingerprint!==fingerprint) && dailySource)throw new ApiError(409,'请刷新后核对每日事项及已有协调记录。');
  if(!row || row.fingerprint!==fingerprint)throw new ApiError(409,coordinationCardId
    ? '未能登记。请刷新后核对工作卡的归属和已有协调事项。'
    : '未能登记。请核对项目仍开放、关联卡属于本项目且未被其他交付事项占用，再刷新重试。');
  return {id:row.id,ok:true,created:!!ins.meta.changes};
}

async function editItem(db,viewer,id,itemId,body,getManagers) {
  keys(body,['version','state','reason',...inputFields]);requireVersion(body.version);
  const project=await savedProject(db,viewer,id),lead=isLead(viewer,project);
  const access=visible(viewer,id);
  const old=await db.prepare(`SELECT ${itemFields} FROM plan_items WHERE id=? AND projectId=? AND ${access.sql}`)
    .bind(itemId,id,...access.args).first();
  if(!old)throw new ApiError(404,'事项不存在或当前账号无权查看。');
  if(old.version!==body.version)throw new ApiError(409,stale);
  if(project.closedAt)throw new ApiError(409,'请先重新打开已交付项目。');
  const v=itemValues(body,getManagers,old), reason=textValue(body.reason??'','变更说明',1000);
  if (old.kind==='coordination' && v.help && v.owner!==v.coordinationOwner) reject('独立协调事项的负责人和跟进人须一致。');
  if (!old.help && v.help && (old.state!=='open'||v.state!=='open')) reject('请在待办事项上发起协调。');
  const structure=['title','phase','owner','due','criteria','cardId'].some(k=>v[k]!==old[k]);
  const cancelling=v.state!==old.state && (v.state==='cancelled'||old.state==='cancelled');
  const stateChanged=v.state!==old.state;
  const needLead=structure||cancelling;
  const needsOwner=stateChanged||v.note!==old.note;
  const needsCoordinator=old.help && (v.help!==old.help || v.followUpBy!==old.followUpBy || v.coordinationOwner!==old.coordinationOwner);
  if(needLead)permittedLead(viewer,project);
  else if(needsOwner&&!lead&&old.owner!==viewer.name)throw new ApiError(403,'由事项负责人、项目负责人或管理员处理此事项。');
  if(needsCoordinator&&!lead&&old.coordinationOwner!==viewer.name)throw new ApiError(403,'由协调跟进人、项目负责人或管理员处理此协调。');
  if(v.cardId && stateChanged && v.state!=='cancelled' && old.state!=='cancelled')reject('关联事项请通过工作卡的交付流程勾选或重新打开。');
  if(old.state==='done' && ['title','criteria','cardId'].some(k=>v[k]!==old[k]))
    reject('请先重新打开已完成事项，再调整完成内容或关联工作卡。');
  if(old.cardId && v.cardId!==old.cardId && stateChanged)reject('请先单独调整关联工作卡，再核对事项结果。');
  if((cancelling||(stateChanged&&v.state==='open')||v.due!==old.due||(old.help&&!v.help)||
      (old.cardId&&v.cardId!==old.cardId)||
      (old.kind==='coordination'&&stateChanged&&v.state==='done'))&&!reason)
    reject('请填写改期、重新打开、调整关联、取消或协调办结的原因。');
  if(v.state==='done'&&old.kind==='coordination'){v.help='';v.followUpBy='';v.coordinationOwner='';}
  if(!stateChanged && inputFields.every(k=>v[k]===old[k]))return {ok:true};
  const guard=visible(viewer,id,needLead||(needsOwner&&old.owner!==viewer.name)||(needsCoordinator&&old.coordinationOwner!==viewer.name));
  const status=v.cardId&&v.state!=='cancelled'?statusOfCard:'?';
  const updateState=v.cardId&&v.state!=='cancelled'?[v.cardId,id]:[v.state];
  const cardGuard=v.cardId?' AND EXISTS(SELECT 1 FROM cards WHERE id=? AND projectId=?)':'';
  const action=cancelling?(v.state==='cancelled'?'取消事项':'恢复事项'):stateChanged?
    (v.state==='done'?'完成事项':'重新打开事项'):old.help&&!v.help?'办结协调':!old.help&&v.help?'发起协调':'更新事项';
  try {
    changed(await db.prepare(`UPDATE plan_items SET title=?,phase=?,owner=?,due=?,criteria=?,cardId=?,state=${status},note=?,
      help=?,followUpBy=?,coordinationOwner=?,actor=?,action=?,reason=?,updatedAt=?,version=version+1 WHERE id=? AND projectId=? AND version=?
      AND ${guard.sql} AND ${projectOpen}${cardGuard}`)
      .bind(v.title,v.phase,v.owner,v.due,v.criteria,v.cardId,...updateState,v.note,v.help,v.followUpBy,v.coordinationOwner,viewer.name,action,reason,
        new Date().toISOString(),itemId,id,body.version,...guard.args,id,...(v.cardId?[v.cardId,id]:[])).run());
  }catch(error){
    if(String(error.message).includes('plan_items.dailySource'))throw new ApiError(409,'这项每日工作已有待办协调，请刷新后查看。');
    if(String(error.message).includes('plan_active_card_coordination'))throw new ApiError(409,'这张工作卡已有待办协调，请刷新后查看。');
    if(String(error.message).includes('UNIQUE constraint'))throw new ApiError(409,'这张工作卡已关联另一项交付。');
    throw error;
  }
  return {ok:true};
}

export function planningRoute(path,method){
  if(path==='/api/planning'&&method==='GET')return {action:'overview'};
  if(path==='/api/planning/archives'&&method==='GET')return {action:'archives'};
  const archived=path.match(/^\/api\/planning\/archives\/([1-9]\d*)$/);
  if(archived&&method==='GET')return {action:'archive',id:Number(archived[1])};
  const match=path.match(/^\/api\/projects\/([1-9]\d*)\/(plan|deliverables)(?:\/([1-9]\d*))?$/);
  if(!match)return null;
  const id=Number(match[1]),itemId=Number(match[3]);
  if(!Number.isSafeInteger(id))return null;
  if(match[2]==='plan'&&!match[3]&&['GET','PATCH'].includes(method))return {id,action:method==='GET'?'detail':'save'};
  if(match[2]==='deliverables'&&!match[3]&&method==='POST')return {id,action:'add'};
  if(match[2]==='deliverables'&&Number.isSafeInteger(itemId)&&method==='PATCH')return {id,itemId,action:'edit'};
  return null;
}

export async function handlePlanning(db,viewer,route,url,body,getManagers=()=>viewer.manager?[viewer.name]:[]){
  if(!viewer.name)throw new ApiError(403,'请登录后查看项目。');
  const {action,id,itemId}=route;
  if(action==='overview')return overview(db,viewer,date(url.searchParams.get('date')||new Date().toISOString().slice(0,10),'查看日期',true));
  if(action==='archives'){
    if(!viewer.manager)throw new ApiError(403,'只有管理员可以查看项目留档。');
    return {projects:(await db.prepare('SELECT projectId,title,archivedAt FROM plan_archives ORDER BY archivedAt DESC').all()).results};
  }
  if(action==='detail'||action==='archive')return details(db,viewer,id,action==='archive',getManagers);
  if(action==='save')return savePlan(db,viewer,id,body);
  if(action==='add')return addItem(db,viewer,id,body,getManagers);
  return editItem(db,viewer,id,itemId,body,getManagers);
}
