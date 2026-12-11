// Only trusted table aliases/columns are supplied by the callers. Values
// identifying the viewer are always passed as bound parameters.
export function projectScope(viewer, column) {
  if (viewer.manager) return { sql: '1', args: [] };
  if (!viewer.name) return { sql: '0', args: [] };
  return {
    sql: `${column} IN (SELECT id FROM projects WHERE owner=?
      UNION SELECT projectId FROM cards WHERE owner=? AND projectId IS NOT NULL
      UNION SELECT projectId FROM project_participants WHERE name=?
      UNION SELECT pi.projectId FROM plan_items pi JOIN projects live ON live.id=pi.projectId
        WHERE pi.kind='delivery' AND pi.owner=? AND pi.state<>'cancelled')`,
    args: [viewer.name,viewer.name,viewer.name,viewer.name],
  };
}

export function cardScope(viewer, alias) {
  const project = projectScope(viewer, alias + '.projectId');
  if (viewer.manager || !viewer.name) return project;
  return {
    sql: `(${project.sql} OR (${alias}.projectId IS NULL AND
      (${alias}.owner=? OR (${alias}.owner='' AND EXISTS (SELECT 1 FROM workflow_events creation
        WHERE creation.card_id=${alias}.id AND creation.action='创建' AND creation.actor=?)))))`,
    args: [...project.args, viewer.name, viewer.name],
  };
}

export function cardReferenceScope(viewer, column) {
  const scope = cardScope(viewer, 'visible_card');
  if (viewer.manager || !viewer.name) return scope;
  return { sql: `${column} IN (SELECT visible_card.id FROM cards visible_card WHERE ${scope.sql})`, args: scope.args };
}
