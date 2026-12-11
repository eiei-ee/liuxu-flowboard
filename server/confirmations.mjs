import { cardReferenceScope, cardScope, projectScope } from './visibility.mjs';

// Customer decisions are registered by a signed-in team member. A workflow
// move, an edited document or an imported card is never itself evidence.
export class ConfirmationError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const documentKeys = ['customer','goal','scope','exclusions','deliverables','acceptance'];
const changedSections = documentKeys.map(key =>
  `COALESCE(json_extract(OLD.requirementDoc,'$.${key}'),'') <> COALESCE(json_extract(NEW.requirementDoc,'$.${key}'),'')`).join(' OR ');
const projectDocumentChanged = `OLD.title <> NEW.title OR ${changedSections}`;
const cardDocumentChanged = `${projectDocumentChanged} OR OLD.description <> NEW.description OR OLD.projectId IS NOT NEW.projectId`;
const installed = new WeakSet();
const stageOrder = `(SELECT group_concat(id, '/') FROM (SELECT id FROM stages ORDER BY position))`;
const intakeOrder = `${stageOrder}='intake/backlog/dev/test/done'`;
const canonicalOrder = `${stageOrder} IN ('backlog/dev/test/done','intake/backlog/dev/test/done')`;
const adjacent = (from, to) => `(SELECT id FROM stages WHERE position>(SELECT position FROM stages WHERE id='${from}')
  ORDER BY position LIMIT 1)='${to}'`;
const triaging = `OLD.stage='intake' AND NEW.stage='backlog' AND ${adjacent('intake','backlog')}`;
const starting = `OLD.stage='backlog' AND ((NEW.stage='dev' AND ${adjacent('backlog','dev')})
  OR (NEW.stage='test' AND ${canonicalOrder}))`;
const delivering = `NEW.stage='done' AND ((OLD.stage='test' AND ${adjacent('test','done')})
  OR (OLD.stage IN ('backlog','dev') AND ${canonicalOrder}))`;

const schema = [
  `CREATE TABLE IF NOT EXISTS confirmation_projects (
    projectId INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, documentVersion INTEGER NOT NULL DEFAULT 1)`,
  `CREATE TABLE IF NOT EXISTS confirmation_cards (
    cardId INTEGER PRIMARY KEY REFERENCES cards(id) ON DELETE CASCADE, documentVersion INTEGER NOT NULL DEFAULT 1,
    acceptanceRound INTEGER NOT NULL DEFAULT 0, required INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS confirmation_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT, cardId INTEGER, projectId INTEGER, type TEXT NOT NULL,
    result TEXT NOT NULL, customerContact TEXT NOT NULL, confirmedOn TEXT NOT NULL, releaseVersion TEXT NOT NULL,
    feedback TEXT NOT NULL, evidence TEXT NOT NULL, recordedBy TEXT NOT NULL, recordedAt TEXT NOT NULL,
    documentVersion INTEGER NOT NULL, projectDocumentVersion INTEGER, acceptanceRound INTEGER, snapshot TEXT NOT NULL)`,
  'CREATE INDEX IF NOT EXISTS confirmation_by_card ON confirmation_records(cardId,type,id)',
  'CREATE INDEX IF NOT EXISTS confirmation_by_project ON confirmation_records(projectId,type,id) WHERE cardId IS NULL',
  // Keep the initial evidence and its ordering, even when the displayed
  // decision date is corrected on a board that already has duplicate rows.
  `CREATE TABLE IF NOT EXISTS confirmation_corrections (
    recordId INTEGER PRIMARY KEY REFERENCES confirmation_records(id) ON DELETE CASCADE,
    result TEXT NOT NULL, customerContact TEXT NOT NULL, confirmedOn TEXT NOT NULL, releaseVersion TEXT NOT NULL,
    feedback TEXT NOT NULL, evidence TEXT NOT NULL, updatedBy TEXT NOT NULL, updatedAt TEXT NOT NULL)`,
  'INSERT OR IGNORE INTO confirmation_projects(projectId) SELECT id FROM projects',
  'INSERT OR IGNORE INTO confirmation_cards(cardId,required) SELECT id,0 FROM cards',
  `CREATE TRIGGER IF NOT EXISTS confirmation_project_insert AFTER INSERT ON projects BEGIN
    INSERT INTO confirmation_projects(projectId) VALUES (NEW.id); END`,
  `CREATE TRIGGER IF NOT EXISTS confirmation_card_insert AFTER INSERT ON cards BEGIN
    INSERT INTO confirmation_cards(cardId,required) VALUES (NEW.id,1); END`,
  `CREATE TRIGGER IF NOT EXISTS confirmation_project_doc AFTER UPDATE OF title,requirementDoc ON projects
    WHEN ${projectDocumentChanged} BEGIN UPDATE confirmation_projects SET documentVersion=documentVersion+1 WHERE projectId=NEW.id; END`,
  `CREATE TRIGGER IF NOT EXISTS confirmation_card_doc AFTER UPDATE OF title,description,requirementDoc,projectId ON cards
    WHEN ${cardDocumentChanged} BEGIN UPDATE confirmation_cards SET documentVersion=documentVersion+1 WHERE cardId=NEW.id; END`,
  `CREATE TRIGGER IF NOT EXISTS confirmation_card_review AFTER UPDATE OF stage ON cards
    WHEN OLD.stage<>NEW.stage AND (NEW.stage='test' OR (OLD.stage IN ('test','done') AND NEW.stage<>'done'))
    BEGIN UPDATE confirmation_cards SET acceptanceRound=acceptanceRound+1 WHERE cardId=NEW.id; END`,
  `CREATE TRIGGER IF NOT EXISTS confirmation_record_insert AFTER INSERT ON confirmation_records BEGIN
    UPDATE projects SET version=version+1, updated=NEW.recordedAt WHERE NEW.cardId IS NULL AND id=NEW.projectId;
    UPDATE cards SET version=version+1, updated=NEW.recordedAt WHERE id=NEW.cardId; END`,
  `CREATE TRIGGER IF NOT EXISTS confirmation_correction_insert AFTER INSERT ON confirmation_corrections BEGIN
    UPDATE projects SET version=version+1, updated=NEW.updatedAt
      WHERE id=(SELECT projectId FROM confirmation_records WHERE id=NEW.recordId AND cardId IS NULL);
    UPDATE cards SET version=version+1, updated=NEW.updatedAt
      WHERE id=(SELECT cardId FROM confirmation_records WHERE id=NEW.recordId); END`,
  'DROP VIEW IF EXISTS confirmation_card_status',
  'DROP VIEW IF EXISTS confirmation_project_status',
  `CREATE VIEW IF NOT EXISTS confirmation_project_status AS
    SELECT p.projectId, p.documentVersion, r.id AS scopeId, CASE WHEN r.id IS NULL THEN 'missing'
      WHEN r.documentVersion=p.documentVersion THEN 'confirmed' ELSE 'stale' END AS scope
    FROM confirmation_projects p LEFT JOIN confirmation_records r ON r.id=(SELECT id FROM confirmation_records
      WHERE projectId=p.projectId AND cardId IS NULL AND type='scope' ORDER BY id DESC LIMIT 1)`,
  `CREATE VIEW IF NOT EXISTS confirmation_card_status AS
    SELECT c.id AS cardId, (s.required AND c.kind='需求') AS required, s.documentVersion, s.acceptanceRound,
      CASE WHEN c.projectId IS NULL THEN sc.id END AS scopeId, a.id AS acceptanceId,
      CASE WHEN c.projectId IS NOT NULL THEN COALESCE(p.scope,'missing') WHEN sc.id IS NULL THEN 'missing'
        WHEN sc.documentVersion=s.documentVersion AND sc.projectId IS NULL THEN 'confirmed' ELSE 'stale' END AS scope,
      CASE WHEN a.id IS NULL THEN 'missing' WHEN a.documentVersion<>s.documentVersion OR a.projectId IS NOT c.projectId
        OR a.projectDocumentVersion IS NOT p.documentVersion OR a.acceptanceRound<>s.acceptanceRound THEN 'stale'
        ELSE COALESCE(edit.result,a.result) END AS acceptance
    FROM cards c JOIN confirmation_cards s ON s.cardId=c.id
    LEFT JOIN confirmation_project_status p ON p.projectId=c.projectId
    LEFT JOIN confirmation_records sc ON sc.id=(SELECT id FROM confirmation_records WHERE cardId=c.id AND type='scope' ORDER BY id DESC LIMIT 1)
    LEFT JOIN confirmation_records a ON a.id=(SELECT id FROM confirmation_records WHERE cardId=c.id AND type='acceptance'
      ORDER BY documentVersion DESC, acceptanceRound DESC, projectDocumentVersion DESC, confirmedOn DESC, id DESC LIMIT 1)
    LEFT JOIN confirmation_corrections edit ON edit.recordId=a.id`,
  'DROP TRIGGER IF EXISTS confirmation_initial_stage',
  'DROP TRIGGER IF EXISTS confirmation_stage_guard',
  `CREATE TRIGGER IF NOT EXISTS confirmation_initial_stage_v2 BEFORE INSERT ON cards
    WHEN NEW.kind='需求' AND ${canonicalOrder} AND NEW.stage<>(SELECT id FROM stages ORDER BY position LIMIT 1)
    BEGIN SELECT RAISE(ABORT,'BOARD_REQUIREMENT_START'); END`,
  // Structural column migrations preserve existing work. User-initiated moves
  // use the current project and card revisions inside their write transaction.
  `CREATE TRIGGER IF NOT EXISTS confirmation_stage_guard_v2 BEFORE UPDATE OF stage ON cards
    WHEN NEW.stage<>OLD.stage AND (NEW.kind='需求' OR OLD.kind='需求')
      AND EXISTS (SELECT 1 FROM confirmation_cards WHERE cardId=OLD.id AND required=1)
      AND EXISTS (SELECT 1 FROM workflow_action WHERE action IN ('转入待开发','开始开发','确认已交付','更新'))
    BEGIN
      SELECT RAISE(ABORT,'BOARD_INTAKE_ORDER') WHERE OLD.stage='intake' AND NEW.stage<>'backlog' AND ${intakeOrder};
      SELECT RAISE(ABORT,'BOARD_INTAKE_BLOCKED') WHERE (${triaging}) AND NEW.blocked<>'';
      SELECT RAISE(ABORT,'BOARD_SCOPE_REQUIRED') WHERE ((${triaging}) OR (${starting}) OR (${delivering}))
        AND (COALESCE((SELECT scope FROM confirmation_card_status WHERE cardId=OLD.id),'missing')<>'confirmed'
          OR OLD.projectId IS NOT NEW.projectId OR (NEW.projectId IS NULL AND (${cardDocumentChanged})));
      SELECT RAISE(ABORT,'BOARD_ACCEPTANCE_REQUIRED') WHERE (${delivering}) AND
        (COALESCE((SELECT acceptance FROM confirmation_card_status WHERE cardId=OLD.id),'missing')<>'passed'
        OR (${cardDocumentChanged}));
    END`,
];

export async function installConfirmations(db) {
  if (installed.has(db)) return;
  const markers = await db.prepare(`SELECT count(*) AS found FROM sqlite_master WHERE type='trigger'
    AND name IN ('confirmation_stage_guard_v2','confirmation_correction_insert')`).first();
  if (markers.found!==2) await db.batch(schema.map(statement => db.prepare(statement)));
  installed.add(db);
}

export function confirmationReads(db, viewer) {
  const project = projectScope(viewer,'projectId');
  const card = cardReferenceScope(viewer,'cardId');
  // A card may be moved to another project. Its old records contain a frozen
  // project document, which still belongs to the project that supplied it.
  return [
    db.prepare(`SELECT * FROM confirmation_project_status WHERE ${project.sql}`).bind(...project.args),
    db.prepare(`SELECT * FROM confirmation_card_status WHERE ${card.sql}`).bind(...card.args),
    db.prepare(`SELECT r.id,r.type,r.cardId,r.projectId,r.documentVersion,r.projectDocumentVersion,r.acceptanceRound,
      r.snapshot,r.recordedBy,r.recordedAt,e.updatedBy,e.updatedAt,
      ${decisionFields.map(field => `COALESCE(e.${field},r.${field}) AS ${field}`).join(',')}
      FROM confirmation_records r LEFT JOIN confirmation_corrections e ON e.recordId=r.id
      WHERE (cardId IS NULL OR ${card.sql}) AND (projectId IS NULL OR ${project.sql})
      ORDER BY r.id DESC`).bind(...card.args,...project.args),
  ];
}

export function attachConfirmations(projects, cards, [projectStates, cardStates, records]) {
  const projectById = new Map(projects.map(p => [p.id,p]));
  const cardById = new Map(cards.map(c => [c.id,c]));
  for (const project of projects) project.confirmations = [];
  for (const card of cards) card.confirmations = [];
  for (const row of projectStates.results) {
    const project = projectById.get(row.projectId);
    project.confirmationStatus = {scope:row.scope, acceptance:'missing', required:true};
    project.confirmationRecordIds = {scope:row.scopeId,acceptance:null};
    project.confirmationContext = {documentVersion:row.documentVersion,acceptanceRound:null};
  }
  for (const row of cardStates.results) {
    const card = cardById.get(row.cardId);
    card.confirmationStatus = {scope:row.scope, acceptance:row.acceptance, required:!!row.required};
    card.confirmationRecordIds = {scope:row.scopeId,acceptance:row.acceptanceId};
    card.confirmationContext = {documentVersion:row.documentVersion,acceptanceRound:row.acceptanceRound};
  }
  for (const row of records.results) {
    const subject = row.cardId == null ? projectById.get(row.projectId) : cardById.get(row.cardId);
    if (subject) subject.confirmations.push({...row, snapshot:JSON.parse(row.snapshot)});
  }
  for (const card of cards) {
    for (const type of ['scope','acceptance']) {
      if (!card.confirmations.some(row => row.id===card.confirmationRecordIds[type] && row.projectId===card.projectId)) {
        card.confirmationRecordIds[type] = null;
      }
    }
  }
}

export function matchConfirmationRoute(path, method) {
  const match = /^\/api\/(projects|cards)\/([1-9]\d*)\/confirmations(?:\/([1-9]\d*))?$/.exec(path);
  if (!match || method!==(match[3] ? 'PATCH' : 'POST')) return null;
  const id = Number(match[2]), recordId = match[3] ? Number(match[3]) : null;
  if (!Number.isSafeInteger(id) || (recordId!==null && !Number.isSafeInteger(recordId))) return null;
  return {project:match[1]==='projects',id,recordId};
}

function bad(message) { throw new ConfirmationError(400, message); }
function stringField(value, label, max, required) {
  if (value == null && !required) return '';
  if (typeof value !== 'string' || value.trim().length > max || (required && !value.trim())) {
    bad(`${label}须为${required ? '非空且' : ''}不超过 ${max} 字的文本。`);
  }
  return value.trim();
}
function validate(body, project) {
  const keys = ['version','projectVersion','type','customerContact','confirmedOn','evidence','releaseVersion','result','feedback'];
  if (Object.keys(body).some(key => !keys.includes(key))) bad('确认记录含有不支持的字段。');
  if (!Number.isSafeInteger(body.version) || body.version<1 ||
      (body.projectVersion!==undefined && (!Number.isSafeInteger(body.projectVersion) || body.projectVersion<1))) bad('缺少有效的版本号。');
  const scope = body.type==='scope';
  if ((!scope && body.type!=='acceptance') || (project && !scope)) bad('确认类型无效，项目级仅支持范围确认。');
  if (scope ? body.result!=='confirmed' : !['passed','returned'].includes(body.result)) bad('请选择有效的客户确认结果。');
  const day = body.confirmedOn;
  const date = typeof day==='string' && /^\d{4}-\d{2}-\d{2}$/.test(day) ? new Date(day) : null;
  if (!date || !Number.isFinite(date.getTime()) || date.toISOString().slice(0,10)!==day) bad('请填写有效的实际确认日期。');
  const latestLocalDate = new Date(Date.now()+14*3_600_000).toISOString().slice(0,10);
  if (day > latestLocalDate) bad('实际确认日期不能晚于今天。');
  return [body.type,body.result,stringField(body.customerContact,'客户确认人',120,true),day,
    stringField(body.releaseVersion,'验收版本',160,!scope),stringField(body.feedback,'客户反馈',2000,body.result==='returned'),
    stringField(body.evidence,'确认依据摘要或链接',4000,true)];
}

const decisionFields = ['result','customerContact','confirmedOn','releaseVersion','feedback','evidence'];
const recordColumns = `type,${decisionFields.join(',')},recordedBy,recordedAt,
  cardId,projectId,documentVersion,projectDocumentVersion,acceptanceRound,snapshot`;
const projectSnapshot = `json_object('id',p.id,'title',p.title,'version',p.version,'documentVersion',ps.documentVersion,
  'requirementDoc',json(p.requirementDoc))`;

export async function writeConfirmation(db, viewer, route, body) {
  if (!viewer?.name) throw new ConfirmationError(403,'请先使用团队成员身份登录。');
  const values = validate(body,route.project);
  const access = route.project ? projectScope(viewer,'p.id') : cardScope(viewer,'c');
  const subject = await db.prepare(route.project ? `SELECT owner,version,requirementDoc,s.scope,s.scopeId
      FROM projects p JOIN confirmation_project_status s ON p.id=s.projectId WHERE p.id=? AND ${access.sql}`
    : `SELECT c.owner,c.version,c.kind,c.stage,c.projectId,c.requirementDoc,s.required,s.scope,s.scopeId,s.acceptance,s.acceptanceId
      FROM cards c JOIN confirmation_card_status s ON s.cardId=c.id WHERE c.id=? AND ${access.sql}`).bind(route.id,...access.args).first();
  if (!subject && !viewer.manager) throw new ConfirmationError(404,'未找到可访问的项目或工作项。');
  if (!subject || subject.version!==body.version) throw new ConfirmationError(409,'对象已变更或记录已经登记，请刷新并重新核对。');
  if (subject.owner && !viewer.manager && subject.owner!==viewer.name) throw new ConfirmationError(403,'请由经办人或项目负责人登记客户确认。');
  if (!route.project) {
    if (subject.kind!=='需求') bad('只有需求卡可以登记客户范围或验收确认。');
    if (body.type==='scope' && subject.projectId!=null) bad('关联功能卡的范围确认请登记在所属项目。');
    if (body.type==='acceptance' && !['test','done'].includes(subject.stage)) throw new ConfirmationError(409,'请先将需求卡提交客户验收。');
    if (body.result==='returned' && subject.stage==='done' && !(route.recordId && subject.acceptance==='returned')) {
      throw new ConfirmationError(409,'这张需求卡已交付。请先退回相应流程，再登记验收退回。');
    }
    if (subject.projectId!=null && body.projectVersion==null) bad('请带上所属项目的当前版本。');
  }
  const current = !['missing','stale'].includes(subject[body.type]);
  if (route.recordId && (!current || route.recordId!==subject[body.type+'Id'])) {
    throw new ConfirmationError(409,'该登记已过期或与当前对象不符，请重新核对。');
  }
  if (!route.recordId && current) throw new ConfirmationError(409,'已有当期登记，请修改现有登记。');
  const doc = JSON.parse(subject.requirementDoc);
  if (body.type==='scope' && !doc.scope?.trim()) throw new ConfirmationError(409,'请先在需求文档填写本期功能范围，再登记客户确认。');
  if (body.result==='passed' && !doc.acceptance?.trim() && (subject.required || !body.feedback?.trim())) {
    throw new ConfirmationError(409,subject.required ? '请先在本需求卡填写可验证验收标准，再登记验收通过。' : '请填写验收标准，或在反馈中补记本次验收依据。');
  }
  const source = route.project
    ? `FROM projects p JOIN confirmation_projects ps ON ps.projectId=p.id WHERE p.id=? AND p.version=?`
    : `FROM cards c JOIN confirmation_cards cs ON cs.cardId=c.id LEFT JOIN projects p ON p.id=c.projectId
       LEFT JOIN confirmation_projects ps ON ps.projectId=p.id WHERE c.id=? AND c.version=?
       AND (c.projectId IS NULL OR p.version=?)`;
  const guards = [route.id,body.version];
  if (!route.project) guards.push(body.projectVersion??null);
  const now = new Date().toISOString();
  let statement, args;
  if (route.recordId) {
    // Corrections retain the original record id, document snapshot and author.
    // The trigger advances the subject version in the same guarded statement.
    statement = `INSERT OR REPLACE INTO confirmation_corrections (recordId,${decisionFields.join(',')},updatedBy,updatedAt)
      SELECT ?,?,?,?,?,?,?,?,?`;
    args = [route.recordId,...values.slice(1),viewer.name,now];
  } else {
    const context = route.project ? `NULL,p.id,ps.documentVersion,ps.documentVersion,NULL,${projectSnapshot}`
      : `c.id,c.projectId,cs.documentVersion,ps.documentVersion,cs.acceptanceRound,
         json_object('id',c.id,'title',c.title,'description',c.description,'version',c.version,'documentVersion',cs.documentVersion,
           'requirementDoc',json(c.requirementDoc),'project',json(CASE WHEN p.id IS NOT NULL THEN ${projectSnapshot} END))`;
    statement = `INSERT INTO confirmation_records (${recordColumns}) SELECT ?,?,?,?,?,?,?,?,?,${context}`;
    args = [...values,viewer.name,now];
  }
  const result = await db.prepare(statement+' '+source+' AND '+access.sql).bind(...args,...guards,...access.args).run();
  if (!result.meta.changes) throw new ConfirmationError(409,'需求、所属项目或确认记录已变更，请刷新并重新核对。');
  return route.recordId ?? result.meta.last_row_id;
}
