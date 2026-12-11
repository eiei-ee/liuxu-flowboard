import { demoCards, stages } from './seed.mjs';
import { ApiError, creationFingerprint, emptyRequirement, normalizeRequirement, receiptPattern, requireVersion } from './api-fields.mjs';
import { createProject, installProjectMemberships, projectSchema, projectSelect, updateProject } from './projects.mjs';
import { handlePlanning, installPlanning, planningRoute } from './planning.mjs';
import { handleDailyWork, installDailyWork } from './daily-work.mjs';
import { cardReferenceScope, cardScope, projectScope } from './visibility.mjs';
import { attachConfirmations, ConfirmationError, confirmationReads, installConfirmations, matchConfirmationRoute, writeConfirmation } from './confirmations.mjs';

const kinds = new Set(['需求', '故事', 'Bug', '任务']);
const priorities = new Set(['P0', 'P1', 'P2', 'P3']);
const roles = new Set(['queued', 'active', 'development', 'done']);
const wipPolicy = Object.freeze({ min: 1, max: 100, default: 10 });
const wipError = `WIP 上限须为 ${wipPolicy.min} 至 ${wipPolicy.max} 的整数。`;
const initialized = new WeakSet();
const fields = ['title', 'description', 'kind', 'owner', 'priority', 'due', 'blocked', 'ready', 'stage'];
const storedFields = [...fields, 'requirementDoc', 'projectId', 'created', 'updated', 'started'];
const defaults = { description: '', kind: '任务', owner: '', priority: 'P2', due: '', blocked: '', ready: 0 };
const requirementColumn = "requirementDoc TEXT NOT NULL DEFAULT '{}'";
const projectColumn = 'projectId INTEGER REFERENCES projects(id)';

function fieldValue(card, key) {
  if (key === 'projectId') return card.projectId ?? null;
  if (key !== 'requirementDoc') return card[key];
  return JSON.stringify(card.requirementDoc ?? {});
}

function validStoredWip(column) {
  return `typeof(${column}) = 'integer' AND ${column} BETWEEN ${wipPolicy.min} AND ${wipPolicy.max}`;
}

function requireWip(value) {
  if (!Number.isInteger(value) || value < wipPolicy.min || value > wipPolicy.max) throw new ApiError(400, wipError);
}

const tables = [
  projectSchema,
  `CREATE TABLE IF NOT EXISTS board_settings (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1), demo INTEGER NOT NULL CHECK(demo IN (0, 1))
  )`,
  `CREATE TABLE IF NOT EXISTS stages (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, position INTEGER NOT NULL,
    wip INTEGER NOT NULL CHECK(${validStoredWip('wip')})
  )`,
  `CREATE TABLE IF NOT EXISTS cards (
    id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, description TEXT NOT NULL,
    kind TEXT NOT NULL, owner TEXT NOT NULL, priority TEXT NOT NULL, due TEXT NOT NULL,
    blocked TEXT NOT NULL, ready INTEGER NOT NULL CHECK(ready IN (0, 1)), stage TEXT NOT NULL REFERENCES stages(id),
    version INTEGER NOT NULL DEFAULT 1, created TEXT NOT NULL, updated TEXT NOT NULL, started TEXT,
    ${requirementColumn}, ${projectColumn}
  )`,
  // Keep the first release even if the card is later reopened or deleted.
  `CREATE TABLE IF NOT EXISTS deliveries (
    card_id INTEGER PRIMARY KEY, released TEXT NOT NULL, started TEXT
  )`,
];

const capacity = `EXISTS (SELECT 1 FROM stages WHERE id = NEW.stage
  AND (SELECT COUNT(*) FROM cards WHERE stage = NEW.stage) >= wip)`;
const recordDelivery = `INSERT INTO deliveries (card_id, released, started)
  VALUES (NEW.id, NEW.updated, NEW.started) ON CONFLICT(card_id) DO NOTHING;`;
const capacityMove = `CREATE TRIGGER IF NOT EXISTS cards_capacity_move BEFORE UPDATE OF stage ON cards
  WHEN NEW.stage <> OLD.stage AND ${capacity} BEGIN SELECT RAISE(ABORT, 'BOARD_WIP_FULL'); END`;
const constraints = [
  'CREATE INDEX IF NOT EXISTS cards_stage_idx ON cards(stage)',
  'CREATE INDEX IF NOT EXISTS deliveries_released_idx ON deliveries(released)',
  `CREATE TRIGGER IF NOT EXISTS cards_capacity_insert BEFORE INSERT ON cards WHEN ${capacity}
    BEGIN SELECT RAISE(ABORT, 'BOARD_WIP_FULL'); END`,
  capacityMove,
];

async function installWipBounds(db) {
  const defaultsById = [...stages.map(([id, , wip]) => [id, wip]), ['ready', 8], ['selftest', 2], ['uat', 2], ['release', 2]];
  const fallback = `CASE id ${defaultsById.map(() => 'WHEN ? THEN ?').join(' ')} ELSE ? END`;
  // The previous trigger rejected setting 100 when a formerly unlimited column
  // already held more. Install the corrected limits and guards atomically, leaving
  // every work item in place. Valid limits are never rewritten on concurrent starts.
  await db.batch([
    db.prepare('DROP TRIGGER IF EXISTS stages_capacity_update'),
    db.prepare(`UPDATE stages SET wip = CASE
      WHEN typeof(wip) IN ('integer','real') AND wip > ? THEN ?
      ELSE MIN(?, MAX(${fallback}, (SELECT COUNT(*) FROM cards WHERE stage = stages.id))) END
      WHERE NOT (${validStoredWip('wip')})`).bind(wipPolicy.max, wipPolicy.max, wipPolicy.max, ...defaultsById.flat(), wipPolicy.default),
    db.prepare(`CREATE TRIGGER stages_capacity_update BEFORE UPDATE OF wip ON stages
      WHEN ${validStoredWip('NEW.wip')} AND NEW.wip <> OLD.wip AND NEW.wip < (SELECT COUNT(*) FROM cards WHERE stage = NEW.id)
      BEGIN SELECT RAISE(ABORT, 'BOARD_WIP_LOW'); END`),
    ...['INSERT', 'UPDATE OF wip'].map((event, index) => db.prepare(`CREATE TRIGGER IF NOT EXISTS
      stages_wip_bounds_${index ? 'update' : 'insert'} BEFORE ${event} ON stages WHEN NOT (${validStoredWip('NEW.wip')})
      BEGIN SELECT RAISE(ABORT, 'BOARD_WIP_RANGE'); END`)),
  ]);
}

function initialRole(id) {
  return `CASE ${id} WHEN 'intake' THEN 'queued' WHEN 'backlog' THEN 'queued' WHEN 'ready' THEN 'queued'
    WHEN 'dev' THEN 'development' WHEN 'done' THEN 'done' ELSE 'active' END`;
}

// The oldest databases have no role metadata or revision triggers.
const insertStageMeta = `CREATE TRIGGER IF NOT EXISTS stage_meta_insert AFTER INSERT ON stages BEGIN
  INSERT INTO stage_meta (stage_id, role) VALUES (NEW.id, ${initialRole('NEW.id')}); END`;
const stageSchema = [
  `CREATE TABLE IF NOT EXISTS stage_meta (
    stage_id TEXT PRIMARY KEY REFERENCES stages(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK(role IN ('queued','active','development','done')),
    revision INTEGER NOT NULL DEFAULT 1, deleting INTEGER NOT NULL DEFAULT 0
  )`,
  `INSERT OR IGNORE INTO stage_meta (stage_id, role) SELECT id, ${initialRole('id')} FROM stages`,
  insertStageMeta,
  `CREATE TRIGGER IF NOT EXISTS stage_rev_wip AFTER UPDATE OF wip ON stages WHEN NEW.wip <> OLD.wip BEGIN
    UPDATE stage_meta SET revision = revision + 1 WHERE stage_id = NEW.id; END`,
  `CREATE TRIGGER IF NOT EXISTS stage_rev_card_insert AFTER INSERT ON cards BEGIN
    UPDATE stage_meta SET revision = revision + 1 WHERE stage_id = NEW.stage; END`,
  `CREATE TRIGGER IF NOT EXISTS stage_rev_card_delete AFTER DELETE ON cards BEGIN
    UPDATE stage_meta SET revision = revision + 1 WHERE stage_id = OLD.stage; END`,
  `CREATE TRIGGER IF NOT EXISTS stage_rev_card_update AFTER UPDATE ON cards BEGIN
    UPDATE stage_meta SET revision = revision + 1 WHERE stage_id IN (NEW.stage, OLD.stage); END`,
  'DROP TRIGGER IF EXISTS delivery_insert',
  'DROP TRIGGER IF EXISTS delivery_move',
  `CREATE TRIGGER delivery_insert AFTER INSERT ON cards
    WHEN (SELECT role FROM stage_meta WHERE stage_id = NEW.stage) = 'done' BEGIN ${recordDelivery} END`,
  `CREATE TRIGGER delivery_move AFTER UPDATE OF stage ON cards
    WHEN NEW.stage <> OLD.stage AND (SELECT role FROM stage_meta WHERE stage_id = NEW.stage) = 'done'
    BEGIN ${recordDelivery} END`,
];

// An existing installation already has its seed marker. Install the additive
// schema independently, leaving its cards, history and WIP limits intact.
const itemsSchema = [
  `CREATE TABLE IF NOT EXISTS work_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT, card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    title TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0 CHECK(done IN (0, 1)),
    version INTEGER NOT NULL DEFAULT 1
  )`,
  'CREATE INDEX IF NOT EXISTS work_items_card_idx ON work_items(card_id, id)',
  ...['INSERT', 'UPDATE', 'DELETE'].map(event => {
    const row = event === 'DELETE' ? 'OLD' : 'NEW';
    return `CREATE TRIGGER IF NOT EXISTS work_items_parent_${event.toLowerCase()} AFTER ${event} ON work_items
      BEGIN UPDATE cards SET version = version + 1, updated = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id = ${row}.card_id; END`;
  }),
];

function diagnostic(error) {
  return [error?.message, error?.cause?.message].filter(Boolean).join(' ');
}

const serviceWorkflowMarker = 'CREATE TABLE IF NOT EXISTS service_workflow_v1 (applied INTEGER PRIMARY KEY CHECK(applied = 1))';
const completeServiceWorkflow = 'INSERT OR IGNORE INTO service_workflow_v1 (applied) VALUES (1)';
const intakeMarker = 'CREATE TABLE IF NOT EXISTS service_intake_v1 (applied INTEGER PRIMARY KEY CHECK(applied = 1))';
const completeIntake = 'INSERT OR IGNORE INTO service_intake_v1 (applied) VALUES (1)';

async function migrateIntake(db) {
  // Keep the existing positions and revisions. A negative first position is
  // valid: insertion, adjacency and deletion all use the stored ordering.
  // Mark even a custom/empty board so user edits never cause it to be reseeded.
  const [id, name, limit] = stages[0];
  const previousPresets = stages.slice(1).map(([key, label]) => [key, label]);
  await db.batch([
    db.prepare(intakeMarker),
    // The earlier insert trigger treated the new preset as an active column.
    db.prepare('DROP TRIGGER IF EXISTS stage_meta_insert'),
    db.prepare(insertStageMeta),
    db.prepare(`INSERT INTO stages(id,name,position,wip)
      SELECT ?,?,(SELECT MIN(position)-1 FROM stages),?
      WHERE NOT EXISTS (SELECT 1 FROM service_intake_v1)
        AND (SELECT group_concat(id,'/') FROM (SELECT id FROM stages ORDER BY position))='backlog/dev/test/done'
        AND NOT EXISTS (SELECT id,name FROM stages EXCEPT VALUES ${previousPresets.map(() => '(?,?)').join(',')})
        AND NOT EXISTS (SELECT 1 FROM stages LEFT JOIN stage_meta ON stage_id=id
          WHERE role IS NOT (${initialRole('id')}))`).bind(id, name, limit, ...previousPresets.flat()),
    db.prepare(completeIntake),
  ]);
}

// Keep a user-created column with a matching name intact. Only the preset
// receives a suffix when its desired label is taken.
const availablePresetName = `WITH RECURSIVE labels(label, n) AS (
  SELECT ?, 0 UNION ALL SELECT ? || '（预设' || CASE WHEN n=0 THEN '' ELSE n+1 END || '）', n+1
  FROM labels WHERE EXISTS (SELECT 1 FROM stages WHERE id <> ? AND name=labels.label COLLATE NOCASE)
) SELECT label FROM labels ORDER BY n DESC LIMIT 1`;

async function migrateServiceWorkflow(db) {
  // Every statement shares one write transaction in SQLite and D1. The plan
  // is empty if another cold start has already committed this migration.
  const statements = [
    db.prepare(serviceWorkflowMarker),
    db.prepare(`CREATE TABLE service_stage_plan (
      id TEXT PRIMARY KEY, old_next TEXT, destination TEXT NOT NULL, retire INTEGER NOT NULL DEFAULT 0,
      recheck INTEGER NOT NULL DEFAULT 0)`),
    db.prepare(`INSERT INTO service_stage_plan (id, old_next, destination)
      SELECT id, lead(id) OVER (ORDER BY position, id), id FROM stages
      WHERE NOT EXISTS (SELECT 1 FROM service_workflow_v1)`),
    // If the team had deleted development, keep internal test work distinct
    // from items awaiting customer sign-off without restoring that deleted column.
    db.prepare(`INSERT INTO stages (id, name, position, wip)
      SELECT 'legacy-internal-test', (${availablePresetName}), position, wip FROM stages
      WHERE id='test' AND id IN (SELECT id FROM service_stage_plan)
        AND NOT EXISTS (SELECT 1 FROM stages WHERE id='dev')
        AND EXISTS (SELECT 1 FROM cards WHERE stage='test')`)
      .bind('内部测试（历史）', '内部测试（历史）', 'legacy-internal-test'),
    db.prepare(`UPDATE service_stage_plan SET destination = COALESCE((SELECT id FROM stages
      WHERE id=CASE service_stage_plan.id WHEN 'ready' THEN 'backlog' WHEN 'selftest' THEN 'dev'
        WHEN 'test' THEN CASE WHEN EXISTS (SELECT 1 FROM stages WHERE id='dev') THEN 'dev' ELSE 'legacy-internal-test' END
        WHEN 'uat' THEN 'test' WHEN 'release' THEN 'test' END), id)`),
    // A nonempty legacy column whose destination was explicitly removed stays
    // in place. A board that was emptied by its users stays empty.
    db.prepare(`UPDATE service_stage_plan SET retire=1 WHERE id IN ('ready','selftest','uat','release')
      AND (destination<>id OR NOT EXISTS (SELECT 1 FROM cards WHERE stage=service_stage_plan.id))`),
    db.prepare(`UPDATE service_stage_plan SET recheck=1 WHERE id IN ('backlog','ready','dev','selftest','test','uat','release','done')
      OR old_next='test' OR old_next IN (SELECT id FROM service_stage_plan WHERE retire=1)`),
    db.prepare('DROP TRIGGER IF EXISTS cards_capacity_move'),
    db.prepare(`UPDATE cards SET stage=(SELECT destination FROM service_stage_plan WHERE id=cards.stage),
      ready=0, version=version+1 WHERE stage IN (SELECT id FROM service_stage_plan WHERE recheck=1)`),
    db.prepare(capacityMove),
    db.prepare('DELETE FROM stages WHERE id IN (SELECT id FROM service_stage_plan WHERE retire=1)'),
  ];
  for (const [id, name] of stages) {
    statements.push(db.prepare(`UPDATE stages SET name=(${availablePresetName})
      WHERE id=? AND id IN (SELECT id FROM service_stage_plan)`).bind(name, name, id, id));
  }
  statements.push(
    db.prepare(`UPDATE stage_meta SET revision=revision+1 WHERE stage_id IN (SELECT id FROM service_stage_plan WHERE recheck=1)`),
    db.prepare(`WITH ranked AS MATERIALIZED (SELECT id, row_number() OVER
      (ORDER BY position, CASE id WHEN 'legacy-internal-test' THEN 0 ELSE 1 END, id)-1 AS slot FROM stages)
      UPDATE stages SET position=(SELECT slot FROM ranked WHERE id=stages.id)
      WHERE EXISTS (SELECT 1 FROM service_stage_plan)`),
    db.prepare('DROP TABLE service_stage_plan'),
    db.prepare(completeServiceWorkflow),
  );
  await db.batch(statements);
}

async function initialize(db, seedDemo, timeZone) {
  if (initialized.has(db)) return;
  try {
    const settings = await db.prepare(`SELECT demo,
      EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'work_items') AS has_items,
      EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'projects') AS has_projects,
      EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'stage_meta') AS has_stage_meta,
      EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'stages_wip_bounds_update') AS has_wip_bounds,
      EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'service_workflow_v1') AS has_service_workflow,
      EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'service_intake_v1') AS has_intake
      FROM board_settings WHERE singleton = 1`).first();
    if (settings) {
      if (!settings.has_items) await db.batch(itemsSchema.map(sql => db.prepare(sql)));
      if (!settings.has_stage_meta) await db.batch(stageSchema.map(sql => db.prepare(sql)));
      if (!settings.has_wip_bounds) await installWipBounds(db);
      if (!settings.has_service_workflow) await migrateServiceWorkflow(db);
      if (!settings.has_intake) await migrateIntake(db);
      if (!settings.has_projects) await db.prepare(projectSchema).run();
      await ensureCardColumns(db);
      initialized.add(db);
      return;
    }
  } catch (error) {
    if (!/no such table[^\n]*board_settings/i.test(diagnostic(error))) throw error;
  }
  await db.batch(tables.map(sql => db.prepare(sql)));
  await ensureCardColumns(db);
  await db.batch(constraints.map(sql => db.prepare(sql)));
  await db.batch(itemsSchema.map(sql => db.prepare(sql)));
  await db.batch(stageSchema.map(sql => db.prepare(sql)));
  await installWipBounds(db);

  // The marker and all seed rows commit in one transaction. Concurrent cold
  // starts cannot duplicate examples or repopulate a board emptied by its users.
  const uninitialized = 'NOT EXISTS (SELECT 1 FROM board_settings WHERE singleton = 1)';
  const statements = stages.map(([id, name, wip], position) =>
    db.prepare(`INSERT INTO stages (id, name, position, wip) SELECT ?, ?, ?, ? WHERE ${uninitialized}`)
      .bind(id, name, position, wip));
  if (seedDemo) {
    const seed = db.prepare(`INSERT INTO cards (${storedFields.join(', ')})
      SELECT ${storedFields.map(() => '?').join(', ')} WHERE ${uninitialized}`);
    for (const card of demoCards(Date.now(), timeZone)) statements.push(seed.bind(...storedFields.map(field => fieldValue(card, field))));
  }
  statements.push(db.prepare('INSERT OR IGNORE INTO board_settings (singleton, demo) VALUES (1, ?)').bind(seedDemo ? 1 : 0));
  statements.push(db.prepare(serviceWorkflowMarker), db.prepare(completeServiceWorkflow),
    db.prepare(intakeMarker), db.prepare(completeIntake));
  await db.batch(statements);
  initialized.add(db);
}

async function ensureCardColumns(db) {
  for (const [name, definition] of [['requirementDoc', requirementColumn], ['projectId', projectColumn]]) {
    const probe = () => db.prepare(`SELECT ${name} FROM cards LIMIT 0`).all();
    try {
      await probe();
      continue;
    } catch (error) {
      if (!/no such column/i.test(diagnostic(error))) throw error;
    }
    try {
      await db.prepare(`ALTER TABLE cards ADD COLUMN ${definition}`).run();
    } catch (error) {
      // Another cold start may have installed the column after the probe.
      if (!/duplicate column name/i.test(diagnostic(error))) throw error;
      await probe();
    }
  }
  // Install after the legacy projectId column is available. These covering
  // indexes serve both membership lookups without rescanning all projects/cards.
  const scopes = await db.prepare(`SELECT COUNT(*) AS count FROM sqlite_master WHERE type='index'
    AND name IN ('projects_owner_idx','cards_owner_project_idx')`).first();
  if (scopes.count !== 2) await db.batch([
    db.prepare('CREATE INDEX IF NOT EXISTS projects_owner_idx ON projects(owner)'),
    db.prepare('CREATE INDEX IF NOT EXISTS cards_owner_project_idx ON cards(owner,projectId)'),
  ]);
  await installProjectMemberships(db);
}

function normalizeViewer(identity) {
  const name = typeof identity?.name === 'string' ? identity.name.trim() : '';
  if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/u.test(name)) {
    return { name: '', manager: false, demoIdentity: false };
  }
  return { name, manager: identity.manager === true, demoIdentity: identity.demoIdentity === true };
}

const historyInstalled = new WeakSet();
async function installHistory(db) {
  if (historyInstalled.has(db)) return;
  const exists = await db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='workflow_card_update'").first();
  if (!exists) {
    const context = 'EXISTS (SELECT 1 FROM workflow_action WHERE slot=1)';
    const stageName = row => `(SELECT name FROM stages WHERE id=${row}.stage)`;
    await db.batch([
      `CREATE TABLE IF NOT EXISTS workflow_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        actor TEXT NOT NULL, action TEXT NOT NULL, from_stage TEXT NOT NULL, to_stage TEXT NOT NULL,
        at TEXT NOT NULL, reason TEXT NOT NULL)`,
      'CREATE INDEX IF NOT EXISTS workflow_card_events ON workflow_events(card_id,id)',
      `CREATE TABLE IF NOT EXISTS workflow_action (
        slot INTEGER PRIMARY KEY CHECK(slot=1), actor TEXT NOT NULL, action TEXT NOT NULL, reason TEXT NOT NULL)`,
      `CREATE TRIGGER IF NOT EXISTS workflow_card_insert AFTER INSERT ON cards WHEN ${context} BEGIN
        INSERT INTO workflow_events (card_id,actor,action,from_stage,to_stage,at,reason)
        SELECT NEW.id, actor, '创建', '', ${stageName('NEW')}, NEW.updated, reason FROM workflow_action;
      END`,
      `CREATE TRIGGER IF NOT EXISTS workflow_card_update AFTER UPDATE ON cards WHEN ${context} BEGIN
        INSERT INTO workflow_events (card_id,actor,action,from_stage,to_stage,at,reason)
        SELECT NEW.id, actor, CASE
          WHEN action <> '更新' THEN action WHEN OLD.stage <> NEW.stage THEN '负责人调列'
          WHEN OLD.owner = '' AND NEW.owner = actor THEN '认领'
          WHEN OLD.owner <> NEW.owner THEN '重新指派'
          WHEN OLD.ready <> NEW.ready THEN CASE NEW.ready WHEN 1 THEN '标记可接手' ELSE '撤销可接手' END
          WHEN OLD.blocked <> NEW.blocked THEN CASE WHEN NEW.blocked = '' THEN '解除阻塞' ELSE '标记阻塞' END
          ELSE action END, ${stageName('OLD')}, ${stageName('NEW')}, NEW.updated, reason FROM workflow_action;
      END`,
    ].map(sql => db.prepare(sql)));
  }
  await installPlanning(db);
  await installDailyWork(db);
  historyInstalled.add(db);
}

// The actor exists only inside this write transaction. Triggers log exactly
// the affected cards, including bulk moves, and roll back with the mutation.
async function actionBatch(db, viewer, action, statements, reason = '') {
  const results = await db.batch([
    db.prepare('INSERT INTO workflow_action (slot,actor,action,reason) VALUES (1,?,?,?)').bind(viewer.name, action, reason),
    ...statements,
    db.prepare('DELETE FROM workflow_action WHERE slot=1'),
  ]);
  return results.slice(1, -1);
}

async function readBoard(db, viewer) {
  const current = Date.now();
  const since = new Date(current - 7 * 86_400_000).toISOString();
  const cardAccess = cardScope(viewer,'cards');
  const related = cardReferenceScope(viewer,'card_id');
  const projectAccess = projectScope(viewer,'p.id');
  let stageFields = '';
  if (viewer.manager) stageFields = ',revision';
  else if (viewer.name) stageFields = ',(SELECT COUNT(*) FROM cards WHERE stage=stages.id)>=wip AS atCapacity';
  const [stageRows, cardRows, itemRows, settings, stats, events, projectRows, ...confirmationRows] = await db.batch([
    db.prepare(`SELECT id,name,wip,role${stageFields} FROM stages JOIN stage_meta ON stage_id=id ORDER BY position`),
    db.prepare(`SELECT id, ${fields.join(', ')}, requirementDoc, projectId, version, created, updated
      FROM cards WHERE ${cardAccess.sql} ORDER BY id`).bind(...cardAccess.args),
    db.prepare(`SELECT card_id, id, title, done, version FROM work_items WHERE ${related.sql} ORDER BY card_id,id`).bind(...related.args),
    db.prepare('SELECT demo FROM board_settings WHERE singleton = 1'),
    db.prepare(`SELECT COUNT(*) AS throughput7,
      ROUND(AVG(julianday(released) - julianday(started)), 1) AS cycleDays
      FROM deliveries WHERE released >= ? AND released <= ? AND ${related.sql}`).bind(since, new Date(current).toISOString(),...related.args),
    db.prepare(`SELECT card_id,actor,action,from_stage AS fromStage,to_stage AS toStage,at,reason
      FROM workflow_events WHERE ${related.sql} ORDER BY card_id,id DESC`).bind(...related.args),
    db.prepare(`SELECT * FROM (${projectSelect}) p WHERE ${projectAccess.sql} ORDER BY id`).bind(...projectAccess.args),
    ...confirmationReads(db,viewer),
  ]);
  const cards = cardRows.results.map(card => ({
    ...card, requirementDoc: { ...emptyRequirement, ...JSON.parse(card.requirementDoc) }, ready: !!card.ready, items: [], history: [],
  }));
  const byId = new Map(cards.map(card => [card.id, card]));
  for (const { card_id, id, title, done, version } of itemRows.results) {
    byId.get(card_id).items.push({ id, title, done: !!done, version });
  }
  for (const { card_id, ...event } of events.results) byId.get(card_id).history.push(event);
  const projects = projectRows.results.map(project => ({
    ...project, requirementDoc: { ...emptyRequirement, ...JSON.parse(project.requirementDoc) },
  }));
  attachConfirmations(projects, cards, confirmationRows);
  return {
    viewer,
    projects,
    stages: viewer.manager || !viewer.name ? stageRows.results : stageRows.results.map(stage => ({...stage,atCapacity:!!stage.atCapacity})),
    cards,
    demo: !!settings.results[0].demo,
    metrics: stats.results[0],
    wipPolicy,
  };
}

async function requireStage(db, id, status = 400) {
  if (typeof id !== 'string' || id.length > 48 || !await db.prepare('SELECT id FROM stages WHERE id = ?').bind(id).first()) {
    throw new ApiError(status, '选中的流程列不存在，请刷新后重试。');
  }
}

async function validateFields(db, body, viewer, editing = false) {
  const clean = {};
  const strings = { title: 160, description: 4000, owner: 80, blocked: 500 };
  const names = { title: '标题', description: '描述', owner: '负责人', blocked: '阻塞原因' };
  for (const [key, value] of Object.entries(body)) {
    if (editing && key === 'version') continue;
    if (key === 'requirementDoc') {
      clean.requirementDoc = normalizeRequirement(value);
      continue;
    }
    if (key === 'projectId') {
      const scope = projectScope(viewer,'projects.id');
      if (value !== null && (!Number.isSafeInteger(value) || value < 1 ||
          (editing && !await db.prepare(`SELECT id FROM projects WHERE id=? AND ${scope.sql}`).bind(value,...scope.args).first()))) {
        throw new ApiError(400, '请选择已有项目，或将项目留空。');
      }
      clean.projectId = value;
      continue;
    }
    if (!fields.includes(key)) throw new ApiError(400, '提交的数据含有不支持的工作项字段。');
    if (Object.hasOwn(strings, key)) {
      if (typeof value !== 'string' || value.trim().length > strings[key]) {
        throw new ApiError(400, `${names[key]}须为不超过 ${strings[key]} 字的文本。`);
      }
      clean[key] = value.trim();
    } else if (key === 'ready') {
      if (typeof value !== 'boolean') throw new ApiError(400, '可拉取标记须为布尔值。');
      clean.ready = value ? 1 : 0;
    } else if (key === 'due') {
      if (value !== '') {
        const date = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(value) : null;
        if (!date || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
          throw new ApiError(400, '截止日期请使用有效的 YYYY-MM-DD 格式。');
        }
      }
      clean.due = value;
    } else if (key === 'stage') {
      if (typeof value !== 'string' || !value || value.length > 48) throw new ApiError(400, '请选择有效的流程列。');
      if (editing) await requireStage(db, value);
      clean.stage = value;
    } else {
      const choices = { kind: kinds, priority: priorities };
      if (!choices[key].has(value)) throw new ApiError(400, '工作项类型或优先级无效。');
      clean[key] = value;
    }
  }
  if ((!editing || 'title' in clean) && !clean.title) throw new ApiError(400, '请填写工作项标题。');
  if (editing && !Object.keys(clean).length) throw new ApiError(400, '请至少修改一个工作项字段。');
  return clean;
}

function requireChange(result, message) {
  if (result.meta.changes === 0) throw new ApiError(409, message);
}

const receiptSchema = `CREATE TABLE IF NOT EXISTS card_creation_receipts (
  request_key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, card_id INTEGER UNIQUE
)`;
function readReceipt(db, key, viewer) {
  const scope = cardScope(viewer,'c');
  return db.prepare(`SELECT r.card_id, r.fingerprint, c.id AS live_id
    FROM card_creation_receipts r LEFT JOIN cards c ON c.id=r.card_id WHERE r.request_key=? AND ${scope.sql}`)
    .bind(key,...scope.args);
}

function receiptId(receipt) {
  if (!receipt.live_id) throw new ApiError(410, `这份草稿创建的工作项 #${receipt.card_id} 已被删除，本次重试不会重新创建。`);
  return receipt.card_id;
}

async function addCard(db, body, viewer) {
  const { requestId, ...input } = body;
  if (requestId !== undefined && (typeof requestId !== 'string' || !receiptPattern.test(requestId))) {
    throw new ApiError(400, '新增草稿标识无效，请重新打开表单。');
  }
  const card = { ...defaults, ...await validateFields(db, input, viewer) };
  if (!viewer.manager && ((card.owner && card.owner !== viewer.name) || card.ready)) {
    throw new ApiError(403, '新工作项可由本人负责或留给团队认领。');
  }
  const timestamp = new Date().toISOString();
  card.created = card.updated = timestamp;
  const values = storedFields.filter(field => field !== 'stage' && field !== 'started');
  const stage = card.stage ?? null;
  let selectStage = 'FROM stages JOIN stage_meta ON stage_id = id WHERE (? IS NULL OR id = ?)';
  const stageArgs = [stage,stage];
  if (card.blocked) selectStage += " AND role<>'done'";
  if (!viewer.manager) selectStage += ' AND id=(SELECT id FROM stages ORDER BY position LIMIT 1)';
  const projectAccess = projectScope(viewer,'projects.id');
  const projectQuery = `SELECT 1 FROM projects WHERE id=? AND ${projectAccess.sql}`;
  if (card.projectId != null) {
    // A new card needs a live origin. A replay below may refer to an origin
    // that was deleted after its card moved; readReceipt checks the card's current access.
    selectStage += ` AND EXISTS (${projectQuery})`;
    stageArgs.push(card.projectId,...projectAccess.args);
  }
  const insert = `INSERT INTO cards (${values.join(', ')}, stage, started)
    SELECT ${values.map(() => '?').join(', ')}, id, CASE WHEN role = 'development' THEN ? END
    ${selectStage}`;
  const order = card.kind === '需求'
    ? " ORDER BY CASE id WHEN 'intake' THEN 0 WHEN 'backlog' THEN 1 ELSE 2 END, position LIMIT 1"
    : " ORDER BY CASE WHEN id = 'backlog' THEN 0 ELSE 1 END, position LIMIT 1";
  const args = [...values.map(field => fieldValue(card, field)), timestamp, ...stageArgs];
  async function unavailableTarget() {
    if (card.projectId != null && !await db.prepare(projectQuery).bind(card.projectId,...projectAccess.args).first()) {
      return new ApiError(400, '请选择已有项目，或将项目留空。');
    }
    if (card.blocked && stage && await db.prepare("SELECT 1 FROM stage_meta WHERE stage_id=? AND role='done'").bind(stage).first()) {
      return new ApiError(409, '请先解除阻塞，再交付工作项。');
    }
    return stage && !viewer.manager
      ? new ApiError(403, '团队成员只能在第一列新建工作项，请刷新后重试。')
      : new ApiError(stage ? 400 : 409, stage ? '目标流程列不存在，请刷新后重试。' : '看板还没有流程列，请先创建一列。');
  }
  if (!requestId) {
    const [result] = await actionBatch(db, viewer, '创建', [db.prepare(insert + order).bind(...args)]);
    if (!result.meta.changes) throw await unavailableTarget();
    return { id: result.meta.last_row_id, status: 201 };
  }

  const key = requestId.toLowerCase();
  const originalFields = fields.map(field => card[field] ?? null);
  // Omitted and entirely empty documents retain the original receipt format.
  if (card.requirementDoc && Object.values(card.requirementDoc).some(Boolean)) originalFields.push(card.requirementDoc);
  if (card.projectId != null) originalFields.push({ projectId: card.projectId });
  const fingerprint = await creationFingerprint(originalFields);
  // Reserve, create and acknowledge in one SQLite transaction. A full stage
  // rolls back the reservation. A completed receipt survives moves and deletions.
  const [, , created, , lookedUp] = await actionBatch(db, viewer, '创建', [
    db.prepare(receiptSchema),
    db.prepare(`INSERT OR IGNORE INTO card_creation_receipts (request_key, fingerprint)
      SELECT ?, ? WHERE EXISTS (SELECT 1 ${selectStage})`).bind(key, fingerprint, ...stageArgs),
    db.prepare(insert + ' AND EXISTS (SELECT 1 FROM card_creation_receipts WHERE request_key = ? AND card_id IS NULL)' + order)
      .bind(...args, key),
    // cards.id is AUTOINCREMENT; this transaction holds the writer lock and
    // the preceding INSERT is the only operation that creates a card.
    db.prepare(`UPDATE card_creation_receipts SET card_id = (SELECT MAX(id) FROM cards)
      WHERE request_key = ? AND card_id IS NULL`).bind(key),
    readReceipt(db,key,viewer),
  ]);
  const receipt = lookedUp.results[0];
  if (!receipt) throw await unavailableTarget();
  const id = receiptId(receipt);
  if (receipt.fingerprint !== fingerprint) throw new ApiError(409, `此草稿已创建为工作项 #${id}。当前更改仍在表单中，可载入已创建的工作项继续编辑。`);
  return { id, status: created.meta.changes ? 201 : 200 };
}

const startOnDevelopment = `CASE WHEN started IS NULL AND
  (SELECT role FROM stage_meta WHERE stage_id = ?) = 'development' THEN ? ELSE started END`;

const advanceActions = new Map([
  ['intake/backlog', '转入待开发'],
  ['backlog/dev', '开始开发'], ['dev/test', '提交客户验收'], ['test/done', '确认已交付'],
]);
const downstreamId = `SELECT downstream.id FROM stages upstream JOIN stages downstream
  ON downstream.position > upstream.position WHERE upstream.id = ? ORDER BY downstream.position LIMIT 1`;

async function moveForward(db, id, body, viewer, advancing) {
  const { fromStage, stage, version, owner } = body;
  requireVersion(version);
  const allowed = advancing ? ['fromStage', 'stage', 'version'] : ['fromStage', 'stage', 'version', 'owner'];
  if (Object.keys(body).some(key => !allowed.includes(key)) ||
      ![fromStage, stage].every(value => typeof value === 'string' && value.length > 0 && value.length <= 48)) {
    throw new ApiError(400, '请提供有效的来源列和下游列。');
  }
  if (owner !== undefined && owner !== viewer.name) throw new ApiError(403, '接手人须为当前操作人。');
  const action = advanceActions.get(fromStage + '/' + stage);
  if (advancing && !action) throw new ApiError(409, '自定义流程列请通过标记和接手交接工作项。');
  if (!advancing && action) throw new ApiError(409, '标准流程请使用工作项上的推进操作。');
  const now = new Date().toISOString();
  const starting = advancing && fromStage === 'backlog';
  const card = await currentCard(db, id, viewer, version);
  const triaging = advancing && fromStage === 'intake';
  if (advancing && !viewer.manager && card.owner !== viewer.name && !((triaging || starting) && !card.owner)) {
    throw new ApiError(403, '请由工作项负责人或项目负责人推进此项。');
  }
  const ownerRule = advancing ? "CASE WHEN owner='' THEN ? ELSE owner END" : '?';
  const eligibility = advancing ? '' : ' AND ready=1';
  const scope = cardScope(viewer,'cards');
  const statement = db.prepare(`UPDATE cards SET stage = ?, owner = ${ownerRule}, ready = 0,
    started = ${startOnDevelopment}, updated = ?, version = version + 1
    WHERE id = ? AND version = ? AND stage = ? AND blocked = '' ${eligibility} AND ? = (${downstreamId}) AND ${scope.sql}`)
    .bind(stage, triaging ? '' : viewer.name, stage, now, now, id, version, fromStage, stage, fromStage,...scope.args);
  const [result] = await actionBatch(db, viewer, action || '接手', [statement]);
  requireChange(result, '流程顺序、阻塞状态或交接条件已变更，请刷新后重试。');
}

async function currentCard(db, id, viewer, version) {
  const scope = cardScope(viewer,'cards');
  const card = await db.prepare(`SELECT stage,owner,projectId,version,ready,blocked,kind FROM cards WHERE id=? AND ${scope.sql}`)
    .bind(id,...scope.args).first();
  if (!card && !viewer.manager) throw new ApiError(404, '未找到可访问的工作项。');
  if (!card || (version !== undefined && card.version !== version)) throw new ApiError(409, '工作项已被其他人修改或删除，请刷新后重试。');
  return card;
}

function requireOwner(card, viewer) {
  if (!viewer.manager && card.owner !== viewer.name) throw new ApiError(403, '请由工作项负责人操作，无人负责的工作项可先认领。');
}

async function returnCard(db, id, body, viewer) {
  requireVersion(body.version);
  if (Object.keys(body).some(key => !['version', 'reason'].includes(key)) || typeof body.reason !== 'string' ||
      !body.reason.trim() || body.reason.trim().length > 1000) {
    throw new ApiError(400, '请填写 1 至 1000 字的客户退回原因。');
  }
  const card = await currentCard(db, id, viewer, body.version);
  requireOwner(card, viewer);
  if (card.stage !== 'test') throw new ApiError(409, '只有待客户验收的工作项可以退回开发。');
  const upstream = `SELECT s.id FROM stages s JOIN stage_meta m ON m.stage_id=s.id
    WHERE m.role='development' AND s.position < (SELECT position FROM stages WHERE id='test')
    ORDER BY s.position DESC LIMIT 1`;
  const now = new Date().toISOString();
  const [result] = await actionBatch(db, viewer, '客户退回', [
    db.prepare(`UPDATE cards SET stage=(${upstream}), ready=0, started=COALESCE(started,?),
      updated=?, version=version+1 WHERE id=? AND version=? AND stage='test' AND EXISTS (${upstream})`)
      .bind(now, now, id, body.version),
  ], body.reason.trim());
  requireChange(result, '上游开发列或工作项已变更，请刷新后重试。');
}

async function changeCard(db, id, body, deleting, viewer) {
  requireVersion(body.version);
  const card = await currentCard(db, id, viewer, body.version);
  const scope = cardScope(viewer,'cards');
  let result;
  if (deleting) {
    requireOwner(card, viewer);
    result = await db.prepare(`DELETE FROM cards WHERE id=? AND version=? AND ${scope.sql}`).bind(id,body.version,...scope.args).run();
  } else {
    const patch = await validateFields(db, body, viewer, true);
    if (!viewer.manager) {
      if ('projectId' in patch && patch.projectId !== card.projectId) throw new ApiError(403, '只有看板管理员可以更改已有卡片的所属项目。');
      const claim = Object.keys(patch).length === 1 && !card.owner && patch.owner === viewer.name;
      if (!claim) requireOwner(card, viewer);
      if ((patch.stage !== undefined && patch.stage !== card.stage) ||
          (patch.owner !== undefined && patch.owner !== viewer.name)) {
        throw new ApiError(403, '团队成员请通过流程操作推进工作项，重新指派须由项目负责人操作。');
      }
    }
    if ('kind' in patch && patch.kind !== card.kind) {
      throw new ApiError(400, '工作项创建后，类型固定。');
    }
    const timestamp = new Date().toISOString();
    // Identifiers come exclusively from validateFields' allowlist. SQLite reads
    // the original stage for each assignment, so a move always clears readiness.
    const entries = Object.entries(patch).filter(([name]) => name !== 'ready');
    const assignments = entries.map(([name]) => `${name} = ?`);
    const values = entries.map(([key]) => fieldValue(patch, key));
    assignments.push(
      'ready = CASE WHEN ? IS NOT NULL AND ? <> stage THEN 0 ELSE COALESCE(?, ready) END',
      `started = ${startOnDevelopment}`,
      'version = version + 1', 'updated = ?',
    );
    const stage = patch.stage ?? null;
    values.push(stage, stage, patch.ready ?? null, stage, timestamp, timestamp, id, body.version);
    let guard = '';
    const changesBlockOrStage=(patch.blocked!==undefined && patch.blocked!==card.blocked) ||
      (patch.stage!==undefined && patch.stage!==card.stage);
    const prohibitBlockedDelivery=changesBlockOrStage && !!(patch.blocked ?? card.blocked);
    if (prohibitBlockedDelivery) {
      const target=patch.stage ?? card.stage;
      if (await db.prepare("SELECT 1 FROM stage_meta WHERE stage_id=? AND role='done'").bind(target).first()) {
        throw new ApiError(409, '请先解除阻塞再交付。已交付事项如需标记阻塞，请先退回处理。');
      }
      guard += " AND NOT EXISTS(SELECT 1 FROM stage_meta WHERE stage_id=? AND role='done')";
      values.push(target);
    }
    if (patch.ready && !card.ready && (!patch.stage || patch.stage === card.stage)) {
      if ((patch.blocked ?? card.blocked) !== '') throw new ApiError(409, '请先解除阻塞，再标记可接手。');
      const pairs = [...advanceActions.keys()];
      guard += ` AND EXISTS (SELECT 1 FROM (${downstreamId}) next WHERE (? || '/' || next.id) NOT IN (${pairs.map(() => '?').join(',')}))`;
      values.push(card.stage, card.stage, ...pairs);
    }
    [result] = await actionBatch(db, viewer, '更新', [db.prepare(`UPDATE cards SET ${assignments.join(', ')} WHERE id = ? AND version = ?${guard} AND ${scope.sql}`).bind(...values,...scope.args)]);
    if (patch.ready && !result.meta.changes) throw new ApiError(409, '当前流程请直接推进；有自定义下游列时可标记交接。');
  }
  requireChange(result, '工作项已被其他人修改或删除，请刷新后重试。');
}

async function addStage(db, body) {
  const { name, wip = wipPolicy.default, beforeStage, role = 'active' } = body;
  if (Object.keys(body).some(key => !['name', 'wip', 'beforeStage', 'role'].includes(key))) {
    throw new ApiError(400, '提交的数据含有不支持的流程列字段。');
  }
  const label = typeof name === 'string' ? name.trim().normalize('NFC') : '';
  if (!label || label.length > 40 || /[\u0000-\u001f\u007f]/u.test(label)) {
    throw new ApiError(400, '请填写 1 至 40 字的单行流程列名称。');
  }
  requireWip(wip);
  if (!roles.has(role)) throw new ApiError(400, '请选择有效的流程列角色。');
  if (beforeStage != null && (typeof beforeStage !== 'string' || beforeStage.length > 48)) {
    throw new ApiError(400, '请选择有效的插入位置。');
  }
  const id = 'stage-' + crypto.randomUUID();
  // Locate the current anchor inside the write transaction. A second writer
  // sees the first writer's new positions and cannot insert the same name.
  let anchor = 'SELECT position FROM stages WHERE id = ?';
  if (beforeStage === null) anchor = 'SELECT COALESCE(MAX(position) + 1, 0) AS position FROM stages';
  if (beforeStage === undefined) anchor = `SELECT COALESCE((SELECT position FROM stages WHERE id = 'done'),
    MAX(position) + 1, 0) AS position FROM stages`;
  const args = beforeStage == null ? [] : [beforeStage];
  const findAnchor = db.prepare(anchor);
  const [slot, added] = await db.batch([
    args.length ? findAnchor.bind(...args) : findAnchor,
    db.prepare(`INSERT INTO stages (id, name, wip, position)
      SELECT ?, ?, ?, position FROM (${anchor})
      WHERE NOT EXISTS (SELECT 1 FROM stages WHERE name = ? COLLATE NOCASE)`).bind(id, label, wip, ...args, label),
    db.prepare(`UPDATE stages SET position = position + 1
      WHERE position >= (SELECT position FROM stages WHERE id = ?) AND id <> ?`).bind(id, id),
    db.prepare('UPDATE stage_meta SET role = ? WHERE stage_id = ?').bind(role, id),
  ]);
  if (!slot.results.length) throw new ApiError(400, '选中的插入位置不存在，请刷新后重试。');
  requireChange(added, '已存在同名流程列，请换一个名称。');
  return id;
}

async function deleteProject(db, id, body, viewer) {
  const { version, membershipVersion, targetProjectId = null, targetVersion = null } = body;
  requireVersion(version);
  requireVersion(membershipVersion);
  if (Object.keys(body).some(key => !['version', 'membershipVersion', 'targetProjectId', 'targetVersion'].includes(key)) ||
      (targetProjectId === null && targetVersion !== null) ||
      (targetProjectId !== null && (!Number.isSafeInteger(targetProjectId) || targetProjectId < 1 || targetProjectId === id))) {
    throw new ApiError(400, '请选择另一个项目接收工作项，空项目可直接删除。');
  }
  if (targetProjectId !== null) requireVersion(targetVersion);
  const source = await db.prepare(`SELECT p.version,m.revision,
    (SELECT COUNT(*) FROM cards WHERE projectId=p.id) AS cardCount,
    (SELECT version FROM projects WHERE id=?) AS targetVersion
    FROM projects p JOIN project_memberships m ON m.projectId=p.id WHERE p.id=?`).bind(targetProjectId,id).first();
  if (!source) throw new ApiError(404, '项目不存在，请刷新后重试。');
  const changed = '项目、卡片归属或接收项目已变更，请刷新后重新确认。';
  if (source.version !== version || source.revision !== membershipVersion) throw new ApiError(409, changed);
  if (source.cardCount && targetProjectId === null) throw new ApiError(400, '项目中还有工作项，请先选择接收项目。');
  if (!source.cardCount && targetProjectId !== null) throw new ApiError(400, '空项目可直接删除。');
  if (targetProjectId !== null && source.targetVersion === null) throw new ApiError(400, '接收项目不存在，请重新选择。');
  if (source.targetVersion !== targetVersion) throw new ApiError(409, changed);

  // All three writes are conditional on this transaction claiming the exact
  // project and card membership the administrator reviewed.
  const markedSource = 'EXISTS (SELECT 1 FROM project_memberships WHERE projectId=? AND deleting=1)';
  const [claimed] = await actionBatch(db, viewer, '项目迁移', [
    db.prepare(`UPDATE project_memberships SET deleting=1 WHERE projectId=? AND revision=?
      AND EXISTS (SELECT 1 FROM projects WHERE id=? AND version=?)
      AND (? IS NULL OR EXISTS (SELECT 1 FROM projects WHERE id=? AND version=?))`)
      .bind(id,membershipVersion,id,version,targetProjectId,targetProjectId,targetVersion),
    db.prepare(`UPDATE cards SET projectId=?,updated=?,version=version+1
      WHERE projectId=? AND ? IS NOT NULL AND ${markedSource}`)
      .bind(targetProjectId,new Date().toISOString(),id,targetProjectId,id),
    // Keep frozen evidence attached to surviving cards, even cards moved out
    // earlier. Old databases can also contain evidence whose card was deleted.
    db.prepare(`DELETE FROM confirmation_records WHERE projectId=? AND ${markedSource}
      AND (cardId IS NULL OR NOT EXISTS (SELECT 1 FROM cards WHERE id=confirmation_records.cardId))`).bind(id,id),
    db.prepare(`DELETE FROM projects WHERE id=? AND ${markedSource}`).bind(id,id),
  ]);
  requireChange(claimed, changed);
  return { ok: true, movedCount: source.cardCount, targetProjectId };
}

async function deleteStage(db, id, body, viewer) {
  const { expectedRevision, targetStage } = body;
  requireVersion(expectedRevision);
  if (Object.keys(body).some(key => !['expectedRevision', 'targetStage'].includes(key)) ||
      (targetStage !== null && (typeof targetStage !== 'string' || !targetStage || targetStage.length > 48))) {
    throw new ApiError(400, '请选择工作项的接收列，空列可直接删除。');
  }
  if (id === targetStage) throw new ApiError(400, '接收列必须与待删除的流程列不同。');
  const now = new Date().toISOString();
  // Mark only the revision the user confirmed. Moving the first card changes
  // that revision. The mark holds the original decision until this single
  // transaction commits or rolls back, including all per-card WIP checks.
  const [marked] = await actionBatch(db, viewer, '流程列迁移', [
    db.prepare(`UPDATE stage_meta SET deleting = 1 WHERE stage_id = ? AND revision = ? AND
      ((? IS NULL AND NOT EXISTS (SELECT 1 FROM cards WHERE stage = ?)) OR
        EXISTS (SELECT 1 FROM stages WHERE id = ?))`).bind(id, expectedRevision, targetStage, id, targetStage),
    db.prepare(`UPDATE cards SET stage = ?, ready = 0, updated = ?, version = version + 1,
      started = ${startOnDevelopment} WHERE stage = ? AND
      EXISTS (SELECT 1 FROM stage_meta WHERE stage_id = ? AND deleting = 1)`)
      .bind(targetStage, now, targetStage, now, id, id),
    db.prepare(`UPDATE stages SET position = position - 1 WHERE position > (
      SELECT position FROM stages JOIN stage_meta ON stage_id = id WHERE id = ? AND deleting = 1)`).bind(id),
    db.prepare(`DELETE FROM stages WHERE id = ? AND
      EXISTS (SELECT 1 FROM stage_meta WHERE stage_id = ? AND deleting = 1)`).bind(id, id),
  ]);
  requireChange(marked, targetStage === null
    ? '流程列已变更或还有工作项。请刷新，有工作项时请选择接收列。'
    : '流程列内容已变更，或接收列已被删除，请刷新后重新确认。');
}

async function setWip(db, stage, { wip, previousWip }) {
  requireWip(wip);
  requireWip(previousWip);
  await requireStage(db, stage, 404);
  const result = await db.prepare('UPDATE stages SET wip = ? WHERE id = ? AND wip = ?').bind(wip, stage, previousWip).run();
  requireChange(result, '该列的 WIP 上限已变更，请刷新后重试。');
}

async function writeItem(db, cardId, itemId, method, body, viewer) {
  if (itemId) requireVersion(body.version);
  const allowed = !itemId ? ['title'] : method === 'DELETE' ? ['version'] : ['title', 'done', 'version'];
  if (Object.keys(body).some(key => !allowed.includes(key))) {
    throw new ApiError(400, '提交的数据含有不支持的清单条目字段。');
  }
  let title = null;
  if (!itemId || 'title' in body) {
    if (typeof body.title !== 'string' || !body.title.trim() || body.title.trim().length > 160) {
      throw new ApiError(400, '请填写清单条目名称，最多 160 字。');
    }
    title = body.title.trim();
  }
  const parent = await currentCard(db, cardId, viewer);
  requireOwner(parent, viewer);
  const ownerGuard = ' AND (?=1 OR owner=?)';
  const args = [Number(viewer.manager), viewer.name];
  const childGuard = ` AND EXISTS (SELECT 1 FROM cards WHERE cards.id=work_items.card_id${ownerGuard})`;
  const run = async statement => (await actionBatch(db, viewer, '更新清单', [statement]))[0];
  if (!itemId) {
    const result = await run(db.prepare('INSERT INTO work_items (card_id, title) SELECT id, ? FROM cards WHERE id = ?' + ownerGuard)
      .bind(title, cardId, ...args));
    requireChange(result, '所属工作项已被删除，请刷新后重试。');
    return result.meta.last_row_id;
  }
  let result;
  if (method === 'DELETE') {
    result = await run(db.prepare('DELETE FROM work_items WHERE card_id = ? AND id = ? AND version = ?' + childGuard)
      .bind(cardId, itemId, body.version, ...args));
  } else {
    if (title === null && !('done' in body)) throw new ApiError(400, '请选择清单条目要修改的内容。');
    if ('done' in body && typeof body.done !== 'boolean') throw new ApiError(400, '清单条目完成状态须为布尔值。');
    const done = 'done' in body ? Number(body.done) : null;
    result = await run(db.prepare(`UPDATE work_items SET title = COALESCE(?, title), done = COALESCE(?, done),
      version = version + 1 WHERE card_id = ? AND id = ? AND version = ?${childGuard}`)
      .bind(title, done, cardId, itemId, body.version, ...args));
  }
  requireChange(result, '清单条目已变更、已删除或不属于这个工作项，请刷新后重试。');
}

async function readBody(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '')) {
    throw new ApiError(415, '请使用 JSON 格式提交数据。');
  }
  const text = await request.text();
  if (text.length > 32_000) throw new ApiError(413, '提交的内容过长。');
  let body;
  try { body = JSON.parse(text); } catch { throw new ApiError(400, '提交的 JSON 格式无效。'); }
  if (!body || Array.isArray(body) || typeof body !== 'object') throw new ApiError(400, '请提交 JSON 对象。');
  return body;
}

function json(data, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

export async function handleApi(request, db, { seedDemo = true, viewer: identity, getCoordinationManagers } = {}) {
  try {
    const viewer = normalizeViewer(identity);
    const path = new URL(request.url).pathname;
    const method = request.method;
    const planning = planningRoute(path,method);
    const daily = path==='/api/daily-work' || path.startsWith('/api/daily-work/');
    if (planning || daily) {
      if (!viewer.name) throw new ApiError(403,'请登录后操作项目看板。');
      await initialize(db,seedDemo,request.headers.get('X-Flow-Time-Zone'));
      await installHistory(db);
      await installConfirmations(db);
      if (daily) return await handleDailyWork(db,request,viewer,path);
      const body = method==='GET' ? {} : await readBody(request);
      const result = await handlePlanning(db,viewer,planning,new URL(request.url),body,getCoordinationManagers);
      return json(result,result.created ? 201 : 200);
    }
    const card = /^\/api\/cards\/([1-9]\d*)$/.exec(path);
    const transition = /^\/api\/cards\/([1-9]\d*)\/(pull|advance|return)$/.exec(path);
    const receipt = /^\/api\/card-creations\/([^/]+)$/.exec(path);
    const item = /^\/api\/cards\/([1-9]\d*)\/items(?:\/([1-9]\d*))?$/.exec(path);
    const stage = /^\/api\/stages\/([a-z0-9-]+)$/.exec(path);
    if (path === '/api/board' && method === 'GET') {
      await initialize(db, seedDemo, request.headers.get('X-Flow-Time-Zone'));
      await installHistory(db);
      await installConfirmations(db);
      return json(await readBoard(db, viewer));
    }
    if (receipt && receiptPattern.test(receipt[1]) && method === 'GET') {
      const hasReceipts = await db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'card_creation_receipts'").first();
      if (hasReceipts) {
        await initialize(db, seedDemo, request.headers.get('X-Flow-Time-Zone'));
        await installHistory(db);
      }
      const row = hasReceipts && await readReceipt(db,receipt[1].toLowerCase(),viewer).first();
      if (!row) throw new ApiError(404, '尚未找到该草稿的创建记录，可以继续提交当前草稿。');
      return json({ id: receiptId(row) });
    }
    const add = path === '/api/cards' && method === 'POST';
    const newProject = path === '/api/projects' && method === 'POST';
    const confirmation = matchConfirmationRoute(path, method);
    const project = /^\/api\/projects\/([1-9]\d*)$/.exec(path);
    const editProject = project && Number.isSafeInteger(Number(project[1])) && method === 'PATCH';
    const removingProject = project && Number.isSafeInteger(Number(project[1])) && method === 'DELETE';
    const createStage = path === '/api/stages' && method === 'POST';
    const edit = card && Number.isSafeInteger(Number(card[1])) && ['PATCH', 'DELETE'].includes(method);
    const moving = transition && Number.isSafeInteger(Number(transition[1])) && method === 'POST';
    const configure = stage && ['PATCH', 'DELETE'].includes(method);
    const itemRoute = item && Number.isSafeInteger(Number(item[1])) && (item[2]
      ? Number.isSafeInteger(Number(item[2])) && ['PATCH', 'DELETE'].includes(method) : method === 'POST');
    if (!add && !newProject && !editProject && !removingProject && !confirmation && !createStage && !edit && !moving && !configure && !itemRoute) throw new ApiError(404, '接口或流程列不存在。');
    if (!viewer.name) throw new ApiError(403, '当前为只读，请先使用团队成员身份登录。');
    if (removingProject && !viewer.manager) throw new ApiError(403, '只有看板管理员可以删除项目。');
    if ((createStage || configure) && !viewer.manager) throw new ApiError(403, '只有项目负责人可以管理流程列。');
    const body = await readBody(request);
    await initialize(db, seedDemo, request.headers.get('X-Flow-Time-Zone'));
    await installHistory(db);
    await installConfirmations(db);
    if (confirmation) return json({ ok: true, id: await writeConfirmation(db, viewer, confirmation, body) }, confirmation.recordId ? 200 : 201);
    if (removingProject) return json(await deleteProject(db, Number(project[1]), body, viewer));
    if (newProject) {
      const { id, status } = await createProject(db, viewer, body);
      return json({ ok: true, id }, status);
    }
    if (editProject) {
      await updateProject(db, Number(project[1]), viewer, body);
      return json({ ok: true });
    }
    if (createStage) return json({ ok: true, id: await addStage(db, body) }, 201);
    if (add) {
      const { id, status } = await addCard(db, body, viewer);
      return json({ ok: true, id }, status);
    }
    if (moving) {
      const id = Number(transition[1]);
      if (transition[2] === 'return') await returnCard(db, id, body, viewer);
      else await moveForward(db, id, body, viewer, transition[2] === 'advance');
      return json({ ok: true });
    }
    if (itemRoute) {
      const id = await writeItem(db, Number(item[1]), Number(item[2]) || null, method, body, viewer);
      if (method === 'POST') return json({ ok: true, id }, 201);
    } else if (edit) await changeCard(db, Number(card[1]), body, method === 'DELETE', viewer);
    else if (method === 'DELETE') await deleteStage(db, stage[1], body, viewer);
    else await setWip(db, stage[1], body);
    return json({ ok: true });
  } catch (error) {
    if (error instanceof ApiError || error instanceof ConfirmationError) return json({ error: error.message }, error.status);
    const detail = diagnostic(error);
    if (detail.includes('BOARD_REQUIREMENT_START')) return json({ error: '新需求请先在流程首列登记，确认范围后再推进。' }, 409);
    if (detail.includes('BOARD_INTAKE_ORDER')) return json({ error: '客户需求请先转入待开发，再开始开发。' }, 409);
    if (detail.includes('BOARD_INTAKE_BLOCKED')) return json({ error: '请先解除需求的阻塞，再转入待开发。' }, 409);
    if (detail.includes('BOARD_SCOPE_REQUIRED')) return json({ error: '请先登记当前范围的客户确认。' }, 409);
    if (detail.includes('BOARD_ACCEPTANCE_REQUIRED')) return json({ error: '请先登记当前版本的客户验收通过记录。' }, 409);
    if (detail.includes('BOARD_WIP_RANGE')) return json({ error: wipError }, 400);
    if (detail.includes('BOARD_WIP_FULL')) return json({ error: '目标流程列已达到 WIP 上限，请先移出一个工作项。' }, 409);
    if (detail.includes('BOARD_WIP_LOW')) return json({ error: '该列已有的工作项数超过新上限，请先移出工作项。' }, 409);
    if (detail.includes('FOREIGN KEY constraint failed')) return json({ error: '流程列已变更，请刷新后重试。' }, 409);
    console.error('Flowboard database operation failed', error);
    return json({ error: '暂时无法读写看板，请稍后重试。' }, 500);
  }
}
