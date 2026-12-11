import { mountRequirementImport } from "./requirement-import.js";

export function createProjectViews(ui) {
  const {getData,node,button,field,input,area,select,saveButton,setError,write,openDialog,rememberDialog,refresh,
    projectById,mayEdit,newDraftId,documentFields,docValue,records,requirementSection,cardCode,editCard,
    selectProject,setDialogSync} = ui;
  const byId = id => document.getElementById(id);

  function projectLabels(projects) {
    const seen = new Set(), duplicates = new Set();
    for (const project of projects) {
      if (seen.has(project.title)) duplicates.add(project.title);
      seen.add(project.title);
    }
    return project => duplicates.has(project.title) ? project.title + "（#" + project.id + "）" : project.title;
  }
  function renderBar(projectId) {
    const data = getData(), picker = byId("project-filter");
    const selected = projectId === undefined ? picker.value : String(projectId ?? "");
    const allLabel = data.viewer.manager ? "全部项目" : data.viewer.name ? "我的项目" : "可见项目";
    const projects = data.projects || [], label = projectLabels(projects);
    const options = [["",allLabel],["independent","独立工作项"],...projects.map(project => [String(project.id),label(project)])];
    if (options.length !== picker.options.length || options.some(([id,title],i) => picker.options[i]?.value !== id || picker.options[i]?.text !== title)) {
      picker.replaceChildren(...options.map(([id,title]) => new Option(title,id)));
    }
    picker.value = options.some(([id]) => id === selected) ? selected : "";
    const project = projectById(picker.value);
    byId("btn-project-open").hidden = !project;
  }
  function open(id) {
    const project = projectById(id);
    if (!project) return;
    const {body,foot} = openDialog("项目总需求",null,{projectId:id});
    const name = node("h3","project-title");const info = node("p","project-meta");
    const doc = requirementSection(() => projectById(id),false);
    const fields = node("dl","document-facts");doc.append(fields);
    const customer = records.panel(project,true);
    const features = node("section","project-features");features.id = "project-features";
    const head = node("div","requirement-heading");const count = node("h3","","功能卡");
    head.append(count);
    const list = node("ul","project-feature-list");features.append(head,list);
    body.append(name,info,doc,customer.element,features);
    const editButton = button("编辑总需求","primary-btn",() => edit(projectById(id)));
    if (getData().viewer.manager) foot.append(button("删除项目","danger-btn",() => confirmRemoval(id)));
    foot.append(button("关闭","secondary-btn",() => byId("dialog").close()),editButton);
    function update() {
      const current = projectById(id);if (!current) return;
      const data = getData();
      name.textContent = current.title;info.textContent = "项目负责人 · " + current.owner;
      fields.replaceChildren();
      for (const {key,label} of documentFields) {
        const value = docValue(current.requirementDoc,key);
        fields.append(node("dt","",label),node("dd",value ? "" : "document-missing",value || "待补充"));
      }
      customer.update(current);
      const cards = data.cards.filter(card => card.projectId === id);
      count.textContent = "功能卡（" + cards.length + "）";
      list.replaceChildren();
      for (const stage of data.stages) {
        const children = cards.filter(card => card.stage === stage.id);
        if (!children.length) continue;
        const row = node("li","project-stage");
        row.append(node("h4","",stage.name + " · " + children.length));
        for (const card of children) row.append(button(cardCode(card) + "　" + card.title,"project-card-link",() => editCard(card)));
        list.append(row);
      }
      if (!cards.length) list.append(node("li","project-meta","暂无功能卡。"));
      editButton.hidden = !mayEdit(current);
    }
    setDialogSync(update);update();
  }
  function confirmRemoval(id,back = rememberDialog()) {
    const data = getData(), source = projectById(id);
    if (!source || !data.viewer.manager) return;
    const count = data.cards.filter(card => card.projectId === id).length;
    let projectLabel = projectLabels(data.projects);
    const {body,form,foot,error} = openDialog("删除项目",back,{projectId:id});
    body.append(node("p","project-delete-summary",count
      ? "「" + projectLabel(source) + "」有 " + count + " 张卡片。删除前请选择接收项目。"
      : "「" + projectLabel(source) + "」没有卡片。确认删除这个项目？"));
    const summary = node("p","project-meta",count
      ? "卡片保留原流程和负责人。迁移后使用接收项目的范围确认和查看权限，原有卡片验收需重新确认。"
      : "项目总需求和范围确认将从看板移除。");
    body.append(summary);
    if (source.plannedItemCount || source.dailyRecordCount) {
      body.append(node("p","project-meta","本项目还有 " + (source.plannedItemCount || 0) + " 项计划事项、" +
        (source.dailyRecordCount || 0) + " 份每日记录。删除后作为原项目历史留档，管理员可在项目总览查询。"));
    }
    let receiver = null, target = null, choices = "", stale = false, reviewing = false;
    const hint = node("p","project-meta project-delete-destination");
    if (count) {
      const grid = node("div","form-grid");body.append(grid,hint);
      receiver = field(grid,"接收项目",select("targetProjectId",[],""),true);
      receiver.required = true;
    }
    const cancel = button("取消","secondary-btn",back);
    const confirm = saveButton(count ? "迁移并删除" : "确认删除");
    confirm.className = "danger-btn";foot.append(cancel,confirm);
    async function review() {
      if (reviewing) return;
      reviewing = true;
      const synced = await refresh();
      if (!form.isConnected || !byId("dialog").open) return;
      reviewing = false;
      if (synced) confirmRemoval(id,back);
      else requireReview("暂时无法读取项目，请稍后重新核对。");
    }
    function requireReview(message) {
      stale = true;confirm.disabled = true;
      if (receiver) receiver.disabled = true;
      setError(error,message,review,"重新核对");
    }
    function update() {
      if (stale) return;
      const latest = projectById(id);
      if (!getData().viewer.manager || latest?.version !== source.version ||
          latest?.membershipVersion !== source.membershipVersion || (target && projectById(target.id)?.version !== target.version)) {
        requireReview("项目或待迁移的卡片已变化，请重新核对后再确认。");
        return;
      }
      if (!receiver) return;
      projectLabel = projectLabels(getData().projects);
      const others = getData().projects.filter(p => p.id !== id);
      const options = others.map(p => [p.id,projectLabel(p)]);
      const signature = JSON.stringify(options);
      if (choices !== signature) {
        receiver.replaceChildren(new Option("请选择接收项目",""),...options.map(([value,title]) => new Option(title,value)));
        receiver.value = target ? String(target.id) : "";
        choices = signature;
      }
      receiver.disabled = !others.length;
      confirm.disabled = !target;
      hint.textContent = !others.length ? "当前没有其他项目。请先取消，创建接收项目后再删除。"
        : target ? "全部 " + count + " 张卡片将迁入「" + projectLabel(target) + "」。原项目的总需求和范围确认将从看板移除。" : "";
      hint.hidden = !hint.textContent;
    }
    receiver?.addEventListener("change",() => {target = projectById(receiver.value) || null;update();});
    setDialogSync(update);update();
    form.addEventListener("submit",async event => {
      event.preventDefault();update();
      if (stale || confirm.disabled || !getData().viewer.manager) return;
      const payload = {version:source.version,membershipVersion:source.membershipVersion};
      if (target) {payload.targetProjectId = target.id;payload.targetVersion = target.version;}
      const result = await write("/api/projects/" + id,"DELETE",payload,{error,reload:review,success:target
        ? "项目已删除，" + count + " 张卡片已迁入「" + projectLabel(target) + "」" : "已删除项目「" + projectLabel(source) + "」"});
      if (result) {
        selectProject(result.targetProjectId ?? "");
        byId("project-filter").focus();
      } else if (form.isConnected && error.querySelector("button")) {
        requireReview("项目或待迁移的卡片已变化，请重新核对后再确认。");
      }
    });
    (receiver || cancel).focus();
  }
  function edit(project) {
    if (!getData().viewer.name || (project && !mayEdit(project))) return;
    const back = rememberDialog();
    const {body,form,foot,error} = openDialog(project ? "编辑项目总需求" : "新建项目",back,project ? {projectId:project.id} : null);
    const grid = node("div","form-grid");body.append(grid);
    const title = field(grid,"项目名称",input("title",project?.title || ""),true);
    title.required = true;title.maxLength = 160;title.placeholder = "例如：青竹 · 库存管理系统";
    const viewer = getData().viewer;
    const owner = field(grid,"项目负责人",input("owner",project?.owner ?? viewer.name),true);
    owner.readOnly = !viewer.manager;owner.required = true;owner.maxLength = 80;
    if (viewer.manager) {
      owner.placeholder = "选择或输入成员的登录账号名";
      const names = new Set([viewer.name,...getData().projects.map(p => p.owner),...getData().cards.map(c => c.owner)]);
      const choices = node("datalist","");choices.id = "project-owner-names";
      for (const name of names) if (name) choices.append(new Option(name,name));
      owner.setAttribute("list",choices.id);grid.append(choices);
    }
    const controls = {title,owner};
    const draft = () => Object.fromEntries(documentFields.map(({key}) => [key,controls[key].value.trim()]));
    const doc = requirementSection(() => ({title:title.value,requirementDoc:draft()}),true);
    doc.append(node("p","document-guidance","此处记录整个项目的约定。每张功能卡只需补充自己的范围与验收条件。"));
    const docGrid = node("div","document-grid");doc.append(docGrid);body.append(doc);
    for (const {key,label,hint,limit} of documentFields) {
      const value = docValue(project?.requirementDoc,key);
      const control = key === "customer" ? input(key,value) : area(key,value,2);
      control.maxLength = limit;control.placeholder = hint;controls[key] = field(docGrid,label,control);
    }
    mountRequirementImport({section:doc, documentFields, docControls:controls});
    let base = project;
    const conflicts = node("section","document-draft");conflicts.hidden = true;body.append(conflicts);
    const save = saveButton(project ? "保存项目" : "创建项目");
    if (project) {
      let lostEdit = false;
      setDialogSync(() => {
        const current = projectById(project.id);
        if (!current) return;
        if (!mayEdit(current)) {
          save.disabled = true;lostEdit = true;
          setError(error,"项目负责人已变更，当前仅可查看。");
        } else if (lostEdit) {
          save.disabled = !conflicts.hidden;lostEdit = false;error.hidden = true;
        }
      });
    }
    const requestId = project ? null : newDraftId();
    async function compareLatest() {
      if (!await refresh() || !form.isConnected) return;
      const latest = projectById(project.id);if (!latest) return;
      conflicts.replaceChildren(node("h3","","请核对双方修改的内容"));
      const values = obj => ({title:obj.title,owner:obj.owner,...obj.requirementDoc});
      const before = values(base), after = values(latest);
      for (const [key,control] of Object.entries(controls)) {
        const oldValue = before[key] || "", newValue = after[key] || "", local = control.value.trim();
        if (oldValue === newValue || local === newValue) continue;
        if (local === oldValue) {control.value = newValue;continue;}
        const row = node("div","draft-field");
        row.append(node("strong","",control.labels[0].firstElementChild.textContent),
          node("p","","最新保存：" + (newValue || "（空）")));
        function choose(useLatest) {
          if (useLatest) control.value = newValue;
          row.remove();conflicts.hidden = !conflicts.querySelector(".draft-field");save.disabled = !conflicts.hidden;
        }
        row.append(button("采用最新内容","requirement-export",() => choose(true)),button("保留我的修改","requirement-export",() => choose(false)));
        conflicts.append(row);
      }
      conflicts.hidden = !conflicts.querySelector(".draft-field");save.disabled = !conflicts.hidden;
      base = latest;error.hidden = true;
    }
    foot.append(button("取消","secondary-btn",back),save);
    form.addEventListener("submit",async event => {
      event.preventDefault();if (!title.value.trim() || !conflicts.hidden) return;
      const values = {title:title.value.trim(),requirementDoc:draft()};
      if (viewer.manager && owner.value.trim() !== base?.owner) values.owner = owner.value.trim();
      const result = await write(project ? "/api/projects/" + project.id : "/api/projects",project ? "PATCH" : "POST",
        project ? {...values,version:base.version} : {...values,requestId},
        {error,success:project ? "项目总需求已保存" : "项目已创建",reload:project ? compareLatest : undefined});
      if (result) {
        const id = project?.id || result.id;
        if (projectById(id)) {selectProject(id);open(id);}
      }
    });
    title.focus();
  }
  return {open,edit,renderBar};
}
