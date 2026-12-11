import { ApiError, creationFingerprint, emptyRequirement, normalizeRequirement, receiptPattern, requireVersion } from './api-fields.mjs';
import { accountName } from './identity.mjs';
import { projectScope } from './visibility.mjs';

export const projectSchema = `CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, requirementDoc TEXT NOT NULL DEFAULT '{}',
  owner TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, created TEXT NOT NULL, updated TEXT NOT NULL,
  request_key TEXT UNIQUE, creation_fingerprint TEXT
)`;
export const projectSelect = `SELECT p.id,p.title,p.requirementDoc,p.owner,p.version,p.created,p.updated,
  m.revision AS membershipVersion,
  (SELECT COUNT(*) FROM plan_items pi WHERE pi.projectId=p.id) AS plannedItemCount,
  (SELECT COUNT(*) FROM daily_plans dp WHERE dp.projectId=p.id) AS dailyRecordCount
  FROM projects p JOIN project_memberships m ON m.projectId=p.id ORDER BY p.id`;

export async function installProjectMemberships(db) {
  const installed = await db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='project_membership_insert'").first();
  if (installed) return;
  await db.batch([
    `CREATE TABLE IF NOT EXISTS project_memberships (
      projectId INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL DEFAULT 1, deleting INTEGER NOT NULL DEFAULT 0)`,
    'INSERT OR IGNORE INTO project_memberships(projectId) SELECT id FROM projects',
    `CREATE TRIGGER IF NOT EXISTS project_membership_insert AFTER INSERT ON projects BEGIN
      INSERT INTO project_memberships(projectId) VALUES (NEW.id); END`,
    `CREATE TRIGGER IF NOT EXISTS card_membership_insert AFTER INSERT ON cards WHEN NEW.projectId IS NOT NULL BEGIN
      UPDATE project_memberships SET revision=revision+1 WHERE projectId=NEW.projectId; END`,
    `CREATE TRIGGER IF NOT EXISTS card_membership_delete AFTER DELETE ON cards WHEN OLD.projectId IS NOT NULL BEGIN
      UPDATE project_memberships SET revision=revision+1 WHERE projectId=OLD.projectId; END`,
    `CREATE TRIGGER IF NOT EXISTS card_membership_update AFTER UPDATE OF projectId ON cards
      WHEN OLD.projectId IS NOT NEW.projectId BEGIN
      UPDATE project_memberships SET revision=revision+1 WHERE projectId IN (OLD.projectId,NEW.projectId); END`,
    `CREATE TABLE IF NOT EXISTS deleted_project_requests (request_key TEXT PRIMARY KEY, creation_fingerprint TEXT)`,
    `CREATE TRIGGER IF NOT EXISTS remember_deleted_project AFTER DELETE ON projects WHEN OLD.request_key IS NOT NULL BEGIN
      INSERT INTO deleted_project_requests(request_key,creation_fingerprint) VALUES (OLD.request_key,OLD.creation_fingerprint); END`
  ].map(sql => db.prepare(sql)));
}

function projectFields(body, creating, viewer) {
  const allowed = ['title', 'requirementDoc', 'owner', creating ? 'requestId' : 'version'];
  if (Object.keys(body).some(key => !allowed.includes(key))) throw new ApiError(400, '含有不支持的项目字段。');
  let title = null;
  if (creating || 'title' in body) {
    if (typeof body.title !== 'string' || !body.title.trim() || body.title.length > 160) {
      throw new ApiError(400, '请填写 1 至 160 字的项目名称。');
    }
    title = body.title.trim();
  }
  const doc = 'requirementDoc' in body ? normalizeRequirement(body.requirementDoc) : null;
  let owner = null;
  if ('owner' in body) {
    if (!viewer.manager) throw new ApiError(403, '只有看板管理员可以指派项目负责人。');
    if (!accountName(body.owner)) throw new ApiError(400, '请填写有效的项目负责人账号名（1 至 80 字）。');
    owner = body.owner;
  }
  if (!creating && title === null && doc === null && owner === null) throw new ApiError(400, '请至少修改一项项目内容。');
  return { title, doc, owner };
}

export async function createProject(db, viewer, body) {
  const { title, doc, owner } = projectFields(body, true, viewer);
  const { requestId } = body;
  if (requestId !== undefined && (typeof requestId !== 'string' || !receiptPattern.test(requestId))) {
    throw new ApiError(400, '新增项目草稿标识无效。');
  }
  const now = new Date().toISOString();
  const encoded = JSON.stringify(doc || emptyRequirement);
  const key = requestId?.toLowerCase() ?? null;
  const assignee = owner ?? viewer.name;
  const fingerprintFields = [viewer.name, title, doc || emptyRequirement];
  // Self-assigned projects use the original signature so old drafts remain replayable.
  if (assignee !== viewer.name) fingerprintFields.push(assignee);
  const fingerprint = key && await creationFingerprint(fingerprintFields);
  const insert = db.prepare(`INSERT INTO projects (title,requirementDoc,owner,created,updated,request_key,creation_fingerprint)
    SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM deleted_project_requests WHERE request_key=?)
    ON CONFLICT(request_key) DO NOTHING`).bind(title, encoded, assignee, now, now, key, fingerprint, key);
  if (!key) {
    const result = await insert.run();
    return { id: result.meta.last_row_id, status: 201 };
  }
  // The receipt stays on the original project after its title or document changes.
  const scope = projectScope(viewer, 'projects.id');
  const [created, lookup] = await db.batch([
    insert, db.prepare(`SELECT id,creation_fingerprint FROM projects WHERE request_key=? AND (${scope.sql})
      UNION ALL SELECT NULL,creation_fingerprint FROM deleted_project_requests WHERE request_key=?`).bind(key,...scope.args,key),
  ]);
  const project = lookup.results[0];
  if (!project || (project.id == null && project.creation_fingerprint !== fingerprint)) throw new ApiError(409, '该草稿标识已被使用，请重新打开新建项目表单。');
  if (project.id == null) throw new ApiError(410, '这份草稿创建的项目已删除，本次重试不会重新创建。');
  if (project.creation_fingerprint !== fingerprint) throw new ApiError(409, `该草稿已创建项目 #${project.id}。请打开已有项目继续编辑。`);
  return { id: project.id, status: created.meta.changes ? 201 : 200 };
}

export async function updateProject(db, id, viewer, body) {
  const scope = projectScope(viewer, 'projects.id');
  const project = await db.prepare(`SELECT owner FROM projects WHERE id=? AND (${scope.sql})`).bind(id,...scope.args).first();
  if (!project) throw new ApiError(404, '项目不存在，请刷新后重试。');
  if (!viewer.manager && viewer.name !== project.owner) throw new ApiError(403, '只有项目负责人或看板管理员可以编辑总需求。');
  requireVersion(body.version);
  const { title, doc, owner } = projectFields(body, false, viewer);
  const result = await db.prepare(`UPDATE projects SET title=COALESCE(?,title),requirementDoc=COALESCE(?,requirementDoc),owner=COALESCE(?,owner),
    version=version+1,updated=? WHERE id=? AND version=? AND (owner=? OR ?=1)`)
    .bind(title, doc && JSON.stringify(doc), owner, new Date().toISOString(), id, body.version, viewer.name, Number(viewer.manager)).run();
  if (!result.meta.changes) throw new ApiError(409, '项目已被其他人修改，请刷新后重试。');
}
