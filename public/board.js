import { createProjectViews } from "./projects.js";
import { createCustomerRecords } from "./customer-records.js";
import { mountRequirementImport } from "./requirement-import.js";
import { createWorkbench } from "./workbench.js";

(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const browserTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const kinds = ["需求", "故事", "Bug", "任务"];
  const priorities = ["P0", "P1", "P2", "P3"];
  const roles = {queued:"待开始",active:"进行中",development:"开发起点",done:"已交付"};
  const serviceSteps = {
    intake:{to:"backlog",label:"转入待开发",hint:"确认需求范围后，将这张卡转入待开发"},
    backlog:{to:"dev",label:"开始开发",hint:"领取此工作项，开始开发"},
    dev:{to:"test",label:"提交客户验收",hint:"开发和自测已完成，提交给客户验收"},
    test:{to:"done",label:"确认已交付",hint:"客户已确认，且约定的交付物已交接"}
  };
  const cardFields = ["title", "description", "kind", "owner", "priority", "due", "blocked", "ready", "stage", "projectId"];
  const documentFields = [
    {key:"customer", label:"客户名称", hint:"客户简称或公司全称", limit:120},
    {key:"goal", label:"目标与使用场景", hint:"谁在什么场景使用，希望解决什么问题？", limit:2000},
    {key:"scope", label:"本期功能范围", hint:"列出本次约定实现的功能，可逐行填写", limit:4000},
    {key:"exclusions", label:"不含或后续", hint:"哪些功能留到后续？如无，可填“无”", limit:2000},
    {key:"deliverables", label:"交付物", hint:"例如可部署的系统、操作手册、培训或账号", limit:3000},
    {key:"acceptance", label:"可验证验收标准", hint:"列出客户可以操作并判断是否通过的条件", limit:4000}
  ];
  const icons = {
    plus: "M12 5v14M5 12h14", arrow: "M5 12h14m-5-5 5 5-5 5",
    close: "m6 6 12 12M18 6 6 18", trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 10v7m4-7v7",
    flag: "M5 20V4m0 1c6-4 8 4 14 0v9c-6 4-8-4-14 0",
    calendar: "M8 3v4m8-4v4M4 10h16M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z"
  };
  const dialog = $("dialog");
  const content = $("dialog-content");
  let data = null;
  let signature = "";
  let requestNumber = 0;
  let activeRead = 0;
  let renderedDay = "";
  let dialogOpener = null;
  let onlyBlocked = false;
  let writing = false;
  let toastTimer;
  let syncOpenDialog = null;
  let dialogBack = null;
  let dialogScope = null;
  let newlyCreatedStage = null;
  const common = {getData:() => data, node,button,field,input,area,select,saveButton,setError,write,openDialog,
    rememberDialog,refresh,projectById,mayEdit,newDraftId,documentFields,docValue,setDialogSync:fn => {syncOpenDialog = fn;}};
  const records = createCustomerRecords({...common,openDocument:async (target,isProject) => {
    if (isProject) {projects.open(target.id);return;}
    if (!mayEdit(target) && !target.owner && data.viewer.name) {
      await claimForEditing(target);
    } else editCard(target);
  }});
  const projects = createProjectViews({...common,records,requirementSection,cardCode,editCard,
    selectProject:id => workbench.openedProject(id)});
  const workbench = createWorkbench({getData:() => data, api, refresh, showToast, openProjectDocument:id => projects.open(id),
    openCard:id => {const card = item(id); if (card) editCard(card);},createProject:() => projects.edit(null),renderWorkflow:render});

  function node(tag, cls, value) {
    const element = document.createElement(tag);
    if (cls) element.className = cls;
    if (value !== undefined) element.textContent = value;
    return element;
  }
  function icon(name) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const path = document.createElementNS(svg.namespaceURI, "path");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "14"); svg.setAttribute("height", "14");
    svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.7"); svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round"); svg.setAttribute("aria-hidden", "true");
    path.setAttribute("d", icons[name]); svg.append(path);
    return svg;
  }
  function button(label, cls, onClick) {
    const el = node("button", cls, label);
    el.type = "button";
    el.addEventListener("click", onClick);
    return el;
  }
  function setText(id, text) { if ($(id)) $(id).textContent = text; }
  function showToast(text, isError = false) {
    const toast = $("toast");
    clearTimeout(toastTimer); toast.hidden = false;
    toast.dataset.type = isError ? "error" : "success";
    toast.classList.toggle("is-error", isError);
    toast.classList.add("is-visible");
    toast.textContent = text;
    toastTimer = setTimeout(() => {toast.hidden = true; toast.classList.remove("is-visible");}, isError ? 6500 : 3300);
  }
  function syncStatus(ok) {
    const label = $("sync-status");
    label.dataset.status = ok ? "online" : "offline";
    label.classList.toggle("is-offline", !ok);
    label.textContent = ok ? "已同步" : "连接中断";
    label.title = ok ? "上次同步 " + new Date().toLocaleTimeString("zh-CN", {hour12:false}) : "连接中断，每 5 秒自动重试";
  }
  const pageKey=document.querySelector('meta[name="flow-page"]')?.content;
  if (pageKey) {
    window.addEventListener("pagehide",()=>{document.documentElement.style.visibility="hidden";});
    window.addEventListener("pageshow",event=>{if(event.persisted) location.reload();});
  }
  function trialName(name) {
    try {
      if (name === undefined) return sessionStorage.getItem("flowboard.actor");
      if (name) sessionStorage.setItem("flowboard.actor",name);
      else sessionStorage.removeItem("flowboard.actor");
    } catch { /* The current tab still works when browser storage is unavailable. */ }
  }
  async function api(path, method = "GET", payload, actor = data?.viewer?.demoIdentity ? data.viewer.name : "") {
    let response;
    try {
      const headers = {"X-Flow-Time-Zone":browserTimeZone};
      if (payload) headers["Content-Type"] = "application/json";
      if (pageKey) headers["X-Flow-Page"]=pageKey;
      if (actor) headers["X-Flow-Actor"] = encodeURIComponent(actor);
      response = await fetch(path, {method, cache:"no-store",
        headers,
        body: payload ? JSON.stringify(payload) : undefined});
    } catch {
      throw new Error("无法连接看板服务，请检查连接后重试。");
    }
    if (pageKey && response.headers.has("X-Flow-Login")) {
      document.documentElement.style.visibility="hidden";
      location.replace(response.status===401 ? "/login" : "/");
      throw new Error("登录身份已变化");
    }
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(result.error || "服务暂时无法处理这个请求。");
      error.status = response.status; throw error;
    }
    return result;
  }
  async function refresh({manual = false, background = false, actor} = {}) {
    // Due-date badges depend on the local date even when every stored value is unchanged.
    if (data && renderedDay !== new Date().toDateString()) {
      render();
    }
    // A timer must not supersede a read that is still valid and in flight.
    if (background && activeRead && activeRead === requestNumber) return false;
    const number = ++requestNumber;
    activeRead = number;
    try {
      const remembered = !data && actor === undefined ? trialName() : null;
      const next = await api("/api/board","GET",undefined,remembered || actor);
      if (number !== requestNumber) return false;
      if (!Array.isArray(next.stages) || !Array.isArray(next.cards) || !next.viewer) throw new Error("服务返回的看板数据不完整。");
      syncStatus(true);
      const currentSignature = JSON.stringify(next);
      const identityChanged = data && (data.viewer.name !== next.viewer.name || data.viewer.manager !== next.viewer.manager);
      data = next;
      trialName(next.viewer.demoIdentity ? next.viewer.name : "");
      if (currentSignature !== signature) {
        signature = currentSignature;
        if (identityChanged) {
          $("project-filter").value = "";
          $("filter-search").value = "";
          $("filter-type").value = "";
          onlyBlocked = false;
          $("filter-blocked").setAttribute("aria-pressed","false");
          $("filter-blocked").classList.remove("is-active");
        }
        const selectedProject = content.querySelector('[name="projectId"]')?.value;
        if (dialog.open && (identityChanged || !scopeVisible(dialogScope) || (selectedProject && !projectById(selectedProject)))) {
          dialog.close();content.replaceChildren();dialogBack = null;syncOpenDialog = null;
          if (!identityChanged) showToast("这项内容已删除或访问权限已变化。");
        }
        render();
        if (dialog.open) syncOpenDialog?.();
      }
      workbench.sync({poll:true});
      if (manual) showToast("看板已同步");
      return true;
    } catch (error) {
      if (number !== requestNumber) return false;
      syncStatus(false);
      if (!data) {
        const box = node("div", "empty-column", error.message + " ");
        box.append(button("重新连接", "secondary-btn", () => refresh({manual:true})));
        const view = workbench.route().view;
        $(view === "columns" ? "board" : view === "mine" ? "personal-daily" : "project-hub").replaceChildren(box);
      }
      if (manual) showToast(error.message, true);
      return false;
    } finally {if (activeRead === number) activeRead = 0;}
  }
  function countAt(stage) { return data.cards.filter(card => card.stage === stage).length; }
  function stageById(id) { return data.stages.find(stage => stage.id === id); }
  function item(id) { return data.cards.find(card => card.id === Number(id)); }
  function projectById(id) { return (data?.projects || []).find(project => project.id === Number(id)); }
  function scopeVisible(scope) {
    return !scope || ((!scope.projectId || projectById(scope.projectId)) &&
      (data.viewer.manager || !scope.cardId || item(scope.cardId)));
  }
  function projectFields(card) {
    return card.projectId ? documentFields.filter(({key}) => ["scope","acceptance"].includes(key) || docValue(card.requirementDoc,key)) : documentFields;
  }
  function cardCode(card) { return "#" + String(card.id).padStart(3,"0"); }
  function docValue(doc,key) { return doc?.[key] || ""; }
  function sameDocument(left,right) {
    return documentFields.every(({key}) => docValue(left,key) === docValue(right,key));
  }
  function hasDocument(card) { return card.kind === "需求" || !sameDocument(card.requirementDoc,null); }
  function mayEdit(card) { return Boolean(data.viewer.name && (data.viewer.manager || card.owner === data.viewer.name)); }
  function mayAdd(stage) { return Boolean(data.viewer.name && (data.viewer.manager || stage === data.stages[0]?.id)); }
  function targetFull(stage, oldStage) {
    const target = stageById(stage);
    if (!target) return "所选流程列已删除，请重新选择。";
    return oldStage !== stage && (target.atCapacity ?? (countAt(stage) >= target.wip))
      ? "“" + target.name + "”已达到工作项上限（" + target.wip + "），请先移出工作项。" : "";
  }
  function matchesProject(card) {
    const project = $("project-filter").value;
    return !project || (project === "independent" ? card.projectId == null : card.projectId === Number(project));
  }
  function matching(card) {
    if (!matchesProject(card)) return false;
    if (onlyBlocked && !card.blocked) return false;
    if ($("filter-type").value && $("filter-type").value !== card.kind) return false;
    const query = $("filter-search").value.toLocaleLowerCase().trim();
    if (!query) return true;
    const searchable = [cardCode(card),card.title,card.description,card.owner,card.kind,card.priority,card.blocked,card.due,
      projectById(card.projectId)?.title,projectById(card.projectId)?.requirementDoc.customer,
      ...documentFields.map(({key}) => docValue(card.requirementDoc,key))]
      .join(" ").toLocaleLowerCase();
    return query.split(/\s+/).every(word => searchable.includes(word));
  }
  function shortDate(date) {
    const parts = date.split("-");
    return Number(parts[1]) + "月" + Number(parts[2]) + "日";
  }
  function appendBlockerAction(container,card) {
    if (!card.blocked && stageById(card.stage)?.role === "done") {
      if (mayEdit(card) && card.projectId && !container.classList.contains("card-actions")) {
        container.append(button("协调记录","card-action",() => openCardCoordination(card.id)));
      }
      return;
    }
    const action = button(card.blocked ? "处理阻塞" : "标记阻塞","card-action blocker-btn",
      () => editBlocker(card));
    action.dataset.focus = "blocker-btn-" + card.id;
    action.disabled = !mayEdit(card);
    container.append(action);
    if (!action.disabled) {
      action.title = "填写、修改或清除阻塞原因";
      if (card.projectId && (card.blocked || !container.classList.contains("card-actions"))) {
        const link = button(card.blocked && stageById(card.stage)?.role !== "done" ? "请协调" : "协调记录",
          "card-action",() => openCardCoordination(card.id));
        container.append(link);
      }
      return;
    }
    const access = card.owner ? "仅负责人" + card.owner + "或看板管理员可修改" :
      data.viewer.name ? "认领此卡后可修改" : "当前为只读访客";
    const note = node("span","blocker-access",access);
    note.id = container.classList.contains("card-actions") ? "blocker-access-" + card.id : "dialog-blocker-access";
    action.setAttribute("aria-describedby",note.id);
    container.append(note);
  }
  function openCardCoordination(id) {
    const latest = item(id);
    if (!latest?.projectId || !mayEdit(latest)) return;
    if (dialog.open) dialog.close();
    workbench.coordinate({projectId:latest.projectId,cardId:latest.id,title:latest.title,reason:latest.blocked,
      showHistory:true,readOnly:stageById(latest.stage)?.role==="done"});
  }
  function returnNotice(card) {
    if (stageById(card?.stage)?.role !== "development") return null;
    // History is newest first. Edits in the same column do not start a new visit.
    const move = card.history.find(event => event.fromStage !== event.toStage);
    if (move?.action !== "客户退回" || !move.reason) return null;
    const notice = node("div","return-notice");
    notice.append(node("strong","","退回原因"),node("p","",move.reason));
    return notice;
  }
  function renderCard(card, nextStage) {
    const step = serviceSteps[card.stage];
    const standard = step && nextStage?.id === step.to;
    const article = node("article", "task-card");
    article.dataset.id = card.id;
    article.setAttribute("aria-label",card.title);
    article.classList.toggle("is-blocked", Boolean(card.blocked));
    article.classList.toggle("is-ready", Boolean(card.ready && !standard));
    const top = node("div", "card-top");
    const kind = node("span", "type-tag", card.kind); kind.dataset.type = card.kind;
    const idLabel = node("span", "card-id", cardCode(card));
    top.append(kind, idLabel);
    const title = button(card.title, "card-title card-open", () => editCard(card));
    title.dataset.focus = "card-" + card.id;
    title.title = "打开工作项 " + cardCode(card);
    article.addEventListener("click", e => {
      if (!e.target.closest("button") && !window.getSelection().toString()) editCard(card);
    });
    article.append(top, title);
    const notice = returnNotice(card);
    if (notice) article.append(notice);
    const parent = projectById(card.projectId);
    if (parent && !$("project-filter").value) {
      const badge = button(parent.title,"card-project",() => projects.open(parent.id));
      badge.title = "查看项目总需求：" + parent.title;article.append(badge);
    }
    if (hasDocument(card)) {
      const doc = card.requirementDoc || {};
      const relevant = projectFields(card);
      const missing = relevant.filter(({key}) => !doc[key]);
      const summary = node("div","requirement-summary");
      if (doc.customer) summary.append(node("span","requirement-customer",doc.customer));
      const detail = documentFields.slice(1).find(({key}) => doc[key]);
      if (detail) summary.append(node("p","requirement-excerpt",detail.label + " · " + doc[detail.key]));
      const status = node("span","requirement-status",missing.length
        ? "需求文档待补充 · " + (relevant.length - missing.length) + "/" + relevant.length : "需求文档已填写");
      status.title = missing.length ? "待补充：" + missing.map(field => field.label).join("、") : "文档内容均已填写";
      summary.append(status);article.append(summary);
    }
    if (card.blocked) {
      const blocked = node("div", "card-blocked blocked-tag");
      blocked.append(icon("flag"), node("span", "", "已阻塞 · " + card.blocked));
      article.append(blocked);
    }
    const meta = node("div", "card-meta");
    const priority = node("span", "priority-tag", card.priority);
    priority.dataset.priority = card.priority;
    priority.title = "优先级 " + card.priority;
    const owner = node("span", "card-owner");
    const avatar = node("span", "avatar", card.owner ? Array.from(card.owner)[0] : "·");
    avatar.setAttribute("aria-hidden","true");
    avatar.dataset.tone = card.owner ? String(Array.from(card.owner).reduce((n,ch) => n + ch.codePointAt(0), 0) % 5) : "none";
    owner.append(avatar, node("span", "", card.owner || "待认领"));
    owner.title = "负责人：" + (card.owner || "未指定");
    meta.append(owner,priority);
    if (card.due) {
      const due = node("span", "card-date");
      due.title = "截止 " + card.due; due.append(icon("calendar"), document.createTextNode(shortDate(card.due)));
      const today = new Date(); today.setHours(0,0,0,0);
      if (stageById(card.stage)?.role !== "done" && new Date(card.due + "T00:00:00") < today) {
        due.classList.add("due-soon"); due.title += "（已逾期）";
        due.append(document.createTextNode(" 逾期"));
      }
      meta.append(due);
    }
    article.append(meta);
    if (card.ready && nextStage && !standard) {
      article.append(node("span","ready-tag handoff-status","待接手 · " + nextStage.name));
    }
    if (card.kind === "需求" || card.confirmations?.length) {
      article.append(node("p","card-record-status",records.statusText(card)));
    }
    const actions = node("div","card-actions");
    function addAction(text,cls,run,hint) {
      const action = button(text,"card-action " + cls,run);
      action.dataset.focus = cls + "-" + card.id;
      action.title = hint;
      actions.append(action);
    }
    const advanceUnassigned = standard && !card.owner && ["intake","backlog"].includes(card.stage);
    if (data.viewer.name && !card.owner && stageById(card.stage)?.role !== "done") addAction("认领","claim-btn",
      () => updateOnCard(card,{owner:data.viewer.name},"已认领工作项"),"由我负责此工作项");
    if (standard && data.viewer.name && !card.blocked && (mayEdit(card) || advanceUnassigned)) {
      const hint = card.stage === "backlog" && card.owner ? "开始开发，由" + card.owner + "继续负责" : step.hint;
      addAction(step.label,"advance-btn",() => advanceCard(card,nextStage,step.label),hint);
    } else if (!standard && data.viewer.name && card.ready && nextStage && !card.blocked) {
      addAction("接手","pull-btn",() => pullCard(card,nextStage),"由我接手并移入“" + nextStage.name + "”");
    }
    if (!standard && mayEdit(card) && (card.ready || (nextStage && !card.blocked))) {
      addAction(card.ready ? "撤回交接" : "标记可交接","handoff-btn",
        () => updateOnCard(card,{ready:!card.ready},card.ready ? "已撤回交接" : "已标记可交接"),
        card.ready ? "继续在本列处理" : "完成本阶段，等待下游接手");
    }
    if (mayEdit(card) && card.stage === "test" && developmentBeforeTest()) {
      addAction("退回修改","return-btn",() => returnCard(card),"记录客户验收反馈并退回开发");
    }
    appendBlockerAction(actions,card);
    article.append(actions);
    return article;
  }
  function render() {
    if (!data) return;
    renderedDay = new Date().toDateString();
    const board = $("board");
    const currentView = workbench.route();
    projects.renderBar(currentView.view === "columns" ? currentView.projectId : undefined);
    if (currentView.view === "columns") {
      $("btn-back-project").hidden = !projectById(currentView.projectId);
    }
    const emptyProjects = $("project-empty");
    emptyProjects.hidden = Boolean(data.viewer.manager || data.projects?.length);
    if (!emptyProjects.hidden) emptyProjects.textContent = data.viewer.name
      ? "你目前没有关联项目。可在项目总览新建项目，或请看板管理员分配项目或卡片。"
      : "请使用团队成员账号查看分配给你的项目。";
    $("btn-new").hidden = !data.viewer.manager;
    $("btn-limits").hidden = !data.viewer.manager;
    $("btn-identity").hidden = !data.viewer.demoIdentity;
    $("viewer-name").hidden = data.viewer.demoIdentity;
    $("btn-identity").textContent = "试用身份 · " + data.viewer.name;
    $("viewer-name").textContent = data.viewer.name || "只读访客";
    if (currentView.view !== "columns") return;
    const focusKey = board.contains(document.activeElement) && document.activeElement.dataset.focus;
    const focusCard = document.activeElement.closest(".task-card")?.dataset.id;
    const columns = document.createDocumentFragment();
    const hasFilter = Boolean(onlyBlocked || $("filter-type").value || $("filter-search").value.trim());
    if (!data.stages.length) {
      const empty = node("div","board-empty");
      empty.append(node("h3","","暂无流程列"));
      if (data.viewer.manager) empty.append(node("p","","点击“新增流程列”开始搭建看板。"));
      columns.append(empty);
    }
    data.stages.forEach((stage, index) => {
      const all = data.cards.filter(card => card.stage === stage.id);
      const visible = all.filter(matching);
      const col = node("section","board-column"); col.dataset.stage = stage.id;
      col.tabIndex = -1; col.dataset.focus = "stage-" + stage.id; col.setAttribute("aria-label","流程列：" + stage.name);
      col.dataset.role = stage.role;
      const full = stage.atCapacity ?? (all.length >= stage.wip);
      col.classList.toggle("is-full", full);
      col.classList.toggle("stage-over", all.length > stage.wip);
      const head = node("div","column-head");
      const title = node("h2","column-title",stage.name);
      const projectCount = all.filter(matchesProject).length;
      const count = node("span","column-count",(hasFilter ? "匹配 " : "") + visible.length);
      count.title = "当前显示 " + visible.length + " 项，共 " + projectCount + " 项";
      head.append(node("span","column-dot"), title, count);
      const limit = node("span","column-limit",(full ? "全板已满 · " : "") + "上限 " + stage.wip);
      limit.title = data.viewer.manager ? "当前 " + all.length + " 个工作项，上限 " + stage.wip + " 个"
        : "全板共用上限 " + stage.wip + " 个" + (full ? "，已满" : "");
      head.append(limit);
      const remove = button("","column-delete",() => deleteStage(stage));
      remove.title = "删除流程列：" + stage.name; remove.setAttribute("aria-label",remove.title);
      remove.dataset.focus = "delete-" + stage.id; remove.append(icon("trash"));
      if (data.viewer.manager) head.append(remove);
      const body = node("div","column-body");
      visible.forEach(card => body.append(renderCard(card, data.stages[index + 1])));
      if (!visible.length) {
        body.append(node("div","empty-column", hasFilter && projectCount ? "没有匹配的工作项" : stage.id === "intake" ? "暂无客户需求" : "暂无工作项"));
      }
      const creationProject = projectById($("project-filter").value);
      const defaultRequirement = stage.id === "intake" || (index === 0 && !!creationProject);
      const addLabel = defaultRequirement ? "添加需求" : "添加工作项";
      const add = button(addLabel,"column-add",() => editCard(null,stage.id,creationProject?.id,defaultRequirement));
      add.prepend(icon("plus")); add.dataset.focus = "add-" + stage.id;
      add.setAttribute("aria-label","在“" + stage.name + "”" + addLabel);
      add.disabled = full;
      if (add.disabled) add.title = targetFull(stage.id);
      col.append(head);
      if (stage.id === "test" && data.stages[index+1]?.id === "done") {
        col.append(node("p","column-policy","客户已确认且约定交付物已交接，才能确认交付。"));
      }
      col.append(body);
      if (mayAdd(stage.id)) {
        if (stage.id === "intake") body.before(add);
        else col.append(add);
      }
      columns.append(col);
    });
    board.replaceChildren(columns);
    if (focusKey) {
      const original = board.querySelector('[data-focus="' + CSS.escape(focusKey) + '"]');
      const replacement = focusCard && board.querySelector('[data-focus="card-' + CSS.escape(focusCard) + '"]');
      (original || replacement)?.focus({preventScroll:true});
    }
    if (newlyCreatedStage) focusStage(newlyCreatedStage);
    const projectCards = data.cards.filter(matchesProject);
    setText("stat-total",projectCards.length);
    setText("stat-active",projectCards.filter(c => ["development","active"].includes(stageById(c.stage)?.role)).length);
    setText("stat-blocked",projectCards.filter(c => c.blocked).length);
    setText("stat-done",projectCards.filter(c => stageById(c.stage)?.role === "done").length);
    setText("metrics-scope",data.viewer.manager ? "全板" : "可见范围内");
    setText("stat-throughput",data.metrics?.throughput7 ?? 0);
    setText("stat-cycle",data.metrics?.cycleDays == null ? "—" : Number(data.metrics.cycleDays).toLocaleString("zh-CN",{maximumFractionDigits:1}));
    if ($("demo-badge")) $("demo-badge").hidden = !data.demo;
  }
  function rememberDialog() {
    if (!dialog.open) return () => dialog.close();
    const elements = [...content.childNodes], sync = syncOpenDialog, back = dialogBack, origin = document.activeElement;
    const scope = dialogScope;
    return () => {
      if (!dialog.open || !scopeVisible(scope)) {dialog.close();return;}
      content.replaceChildren(...elements);syncOpenDialog = sync;dialogBack = back;dialogScope = scope;
      sync?.();if (origin?.isConnected) origin.focus();
    };
  }
  function openDialog(title,back = null,scope = null) {
    if (writing) return null;
    if (!dialog.open) {
      const origin = document.activeElement;
      dialogOpener = {element:origin, key:origin.dataset.focus,
        card:origin.closest(".task-card")?.dataset.id, stage:origin.closest(".board-column")?.dataset.stage};
    }
    syncOpenDialog = null;
    dialogBack = back;
    dialogScope = scope;
    content.replaceChildren();
    const head = node("div","modal-head");
    const titleNode = node("h2","modal-title",title); titleNode.id = "dialog-title";
    const close = button("", "modal-close", back || (() => dialog.close()));
    close.setAttribute("aria-label","关闭"); close.append(icon("close"));
    head.append(titleNode,close);
    const form = node("form","");
    const controls = node("fieldset","dialog-controls");
    const body = node("div","modal-body");
    const error = node("div","dialog-error");
    error.setAttribute("role","alert"); error.hidden = true;
    const foot = node("div","modal-footer");
    controls.append(body,error,foot);form.append(controls);content.append(head,form);
    dialog.setAttribute("aria-labelledby", "dialog-title");
    if (!dialog.open) dialog.showModal();
    return {form,body,foot,error,heading:titleNode};
  }
  function setError(error, message, reload, actionLabel = "载入最新版本") {
    error.hidden = false; error.textContent = message;
    if (reload) error.append(document.createTextNode(" "),button(actionLabel,"secondary-btn",reload));
  }
  function field(grid, label, control, wide = false) {
    const wrapper = node("label","form-field" + (wide ? " form-wide" : ""));
    wrapper.append(node("span","",label),control); grid.append(wrapper);
    return control;
  }
  function input(name,value = "",type = "text") {
    const el = node("input","input"); el.name = name; el.type = type; el.value = value; return el;
  }
  function wipField(grid,label,name,value) {
    const {min,max} = data.wipPolicy;
    const control = field(grid,label,input(name,value,"number"));
    control.min = min; control.max = max; control.step = 1; control.required = true;
    control.inputMode = "numeric";
    const hint = node("small","wip-hint");
    const error = node("small","wip-error");
    const caption = control.parentElement.firstElementChild;
    caption.id = name + "-label";control.setAttribute("aria-labelledby",caption.id);
    hint.id = name + "-hint";error.id = name + "-error";
    error.setAttribute("aria-live","polite");error.hidden = true;
    control.setAttribute("aria-describedby",hint.id + " " + error.id);
    control.parentElement.append(hint,error);
    control.addEventListener("paste",event => {
      const pasted = event.clipboardData?.getData("text");
      if (typeof pasted === "string" && !pasted.trim()) {
        event.preventDefault(); control.value = "";
        control.dispatchEvent(new Event("input",{bubbles:true}));
      }
    });
    function validate(extraError = "") {
      const text = control.value;
      const numeric = Number(text);
      const validNumber = !control.validity.badInput && /^\d+$/.test(text) &&
        Number.isSafeInteger(numeric) && numeric >= min && numeric <= max;
      const message = validNumber ? extraError : "请输入 " + min + "–" + max + " 之间的整数。";
      control.setCustomValidity(message);
      control.setAttribute("aria-invalid",String(Boolean(message)));
      error.textContent = message;error.hidden = !message;
      return !message;
    }
    return {control,hint,validate};
  }
  function area(name,value,rows = 3) {
    const el = node("textarea","input"); el.name = name; el.rows = rows; el.value = value; return el;
  }
  function select(name, choices, value) {
    const el = node("select","input"); el.name = name;
    for (const [val,label] of choices) el.add(new Option(label,val));
    el.value = value; return el;
  }
  function updateStageOptions(control, choices) {
    const selected = control.value;
    const previous = control.selectedOptions[0]?.textContent || selected;
    const missing = !choices.some(([id]) => id === selected);
    const options = choices.map(([id,label]) => new Option(label,id));
    if (missing && selected) {
      const removed = new Option(previous.includes("已删除") ? previous : previous + "（已删除）",selected);
      removed.disabled = true; options.push(removed);
    }
    control.replaceChildren(...options); control.value = selected;
    return !missing;
  }
  function cancelButton() { return button("取消","secondary-btn",() => dialog.close()); }
  function editBlocker(card) {
    const current = item(card.id);
    if (writing || !current || !mayEdit(current)) return;
    const {form,body,foot,error} = openDialog((current.blocked ? "处理阻塞 " : "标记阻塞 ") + cardCode(current),
      null,{cardId:current.id,projectId:current.projectId});
    const title = node("h3","project-title",current.title);
    const project = node("p","project-meta");
    const grid = node("div","form-grid");
    body.append(title,project,grid);
    const reason = field(grid,"阻塞原因",area("blocked",current.blocked),true);
    reason.maxLength = 500;
    let originalReason = current.blocked;
    const hint = node("p","blocker-hint");
    hint.id = "blocker-hint";reason.setAttribute("aria-describedby",hint.id);
    function updateHint() {
      reason.required = !originalReason;
      hint.textContent = originalReason ? "问题已解决时，清空原因并保存即可解除阻塞。" : "写明卡在哪里，以及需要谁协助。";
    }
    body.append(hint);
    const save = saveButton("保存阻塞原因");
    foot.append(cancelButton(),save);
    function syncContext() {
      const latest = item(current.id);
      if (!latest || !mayEdit(latest) || latest.projectId !== current.projectId) {
        dialog.close();
        showToast("卡片归属或权限已变化，请从看板重新打开。",true);
        return;
      }
      title.textContent = latest.title;
      project.textContent = projectById(latest.projectId)?.title || "独立工作项";
    }
    syncOpenDialog = syncContext;syncContext();updateHint();
    function version() {
      const latest = item(current.id);
      return latest && mayEdit(latest) && latest.projectId === current.projectId && latest.blocked === originalReason ? latest.version : null;
    }
    function compareReason() {
      const latest = item(current.id);
      if (!latest || !mayEdit(latest) || latest.projectId !== current.projectId) {syncContext();return;}
      originalReason = latest.blocked;updateHint();
      setError(error,(originalReason ? "当前已保存的原因是「" + originalReason + "」。" : "当前卡片已解除阻塞。") + "你的草稿已保留，请核对后保存。");
      reason.focus();
    }
    form.addEventListener("submit",async event => {
      event.preventDefault();
      const blocked = reason.value.trim();
      if (blocked && stageById(item(current.id)?.stage)?.role === "done") {
        setError(error,"已交付的工作项可清除原阻塞。如需新增或修改阻塞，请先退回处理。");return;
      }
      if (!blocked && !originalReason) {setError(error,"请填写阻塞原因。");reason.focus();return;}
      const revision = version();
      if (revision == null) {compareReason();return;}
      if (blocked === originalReason) {dialog.close();return;}
      const saved = await write("/api/cards/" + current.id,"PATCH",{blocked,version:revision},{
        error,success:blocked ? "阻塞原因已保存" : "已解除阻塞",rebase:version,reload:compareReason
      });
      if (!saved && dialog.open && form.isConnected && version() == null) compareReason();
    });
    reason.focus();
  }
  function saveButton(text) {
    const save = node("button","primary-btn",text); save.type = "submit"; return save;
  }
  function setBusy(isBusy) {
    writing = isBusy;
    dialog.setAttribute("aria-busy",String(isBusy));
    const controls = content.querySelector(".dialog-controls");
    const close = content.querySelector(".modal-close");
    if (controls) controls.disabled = isBusy;
    if (close) close.disabled = isBusy;
  }
  async function write(path, method, payload, {error,success,reload,rebase,close = true} = {}) {
    if (writing) return false;
    setBusy(true); ++requestNumber;
    if (error) error.hidden = true;
    try {
      let result;
      try {
        result = await api(path,method,payload);
      } catch (e) {
        if (e.status !== 409 || !rebase || !await refresh()) throw e;
        const version = rebase();
        if (version == null || version === payload.version) throw e;
        result = await api(path,method,{...payload,version});
      }
      const synced = await refresh();
      if (close && dialog.open) dialog.close();
      showToast(synced ? success : success + "。同步暂不可用，稍后自动重试。",!synced);
      return result;
    } catch (e) {
      await refresh();
      if (error && dialog.open) setError(error,e.message,[404,409].includes(e.status) ? reload : null);
      else showToast(e.message,true);
      return false;
    } finally {setBusy(false);}
  }
  async function reloadCard(id, readDraft) {
    if (writing || !dialog.open) return;
    const draft = readDraft?.() || [];
    setBusy(true);
    let loaded;
    try {loaded = await refresh();} finally {setBusy(false);}
    if (!dialog.open) return;
    if (!loaded) {
      const error = content.querySelector(".dialog-controls > .dialog-error");
      setError(error,"暂时无法载入最新版本，草稿已保留。",() => reloadCard(id,readDraft));
      return;
    }
    const latest = item(id);
    if (latest) {
      editCard(latest);
      if (draft.length) showDocumentDraft(draft,latest);
    } else if (draft.length) {
      const error = content.querySelector(".dialog-controls > .dialog-error");
      setError(error,"此工作项已删除。需求草稿仍在表单内，可先导出需求文档。");
    }
    else {dialog.close();showToast("此工作项已被删除。",true);}
  }
  function effectiveVersion(original) {
    const latest = item(original.id);
    // A checklist-only update may advance the card revision without changing its editable fields.
    if (!latest || !cardFields.every(name => latest[name] === original[name]) ||
      !sameDocument(latest.requirementDoc,original.requirementDoc)) return null;
    return latest.version;
  }
  function switchIdentity() {
    if (!data?.viewer?.demoIdentity || writing) return;
    const {form,body,foot,error} = openDialog("切换本机试用身份");
    const grid = node("div","form-grid");body.append(grid);
    const actor = field(grid,"选择或输入姓名",input("actor",data.viewer.name),true);
    actor.maxLength = 80;actor.required = true;
    const choices = node("datalist","");choices.id = "actor-names";
    const names = new Set(["本机负责人",data.viewer.name,...data.cards.map(card => card.owner).filter(Boolean)]);
    for (const name of names) choices.append(new Option(name,name));
    actor.setAttribute("list",choices.id);body.append(choices);
    foot.append(cancelButton(),saveButton("切换身份"));
    form.addEventListener("submit",async event => {
      event.preventDefault();
      const name = actor.value.trim();
      if (!name) {setError(error,"请输入姓名。");actor.focus();return;}
      if (name.includes(":") || /[\u0000-\u001f\u007f]/u.test(name)) {
        setError(error,"姓名不能包含冒号或控制字符。");actor.focus();return;
      }
      if (writing) return;
      setBusy(true);
      try {
        if (!await refresh({actor:name})) {setError(error,"身份切换失败，请检查连接后重试。");return;}
        dialog.close();showToast("当前身份：" + data.viewer.name);
      } finally {setBusy(false);}
    });
    actor.focus();actor.select();
  }
  function showCardActivity(card,body) {
    const log = node("details","card-history");
    const summary = node("summary","history-title");
    const list = node("ol","history-list");
    let notice = null;
    function update(latest) {
      notice?.remove();
      notice = returnNotice(latest);
      if (notice) body.prepend(notice);
      const events = latest?.history || [];
      summary.textContent = "操作记录（" + events.length + "）";
      list.replaceChildren();
      if (!events.length) list.append(node("li","history-empty","暂无操作记录"));
      for (const event of events) {
        const row = node("li","history-event");
        const heading = node("div","history-heading");
        heading.append(node("strong","",event.actor || "系统"),node("span","",event.action));
        const time = node("time","history-time",new Date(event.at).toLocaleString("zh-CN",{hour12:false}));
        time.dateTime = event.at;heading.append(time);row.append(heading);
        if (event.fromStage !== event.toStage && (event.fromStage || event.toStage)) {
          row.append(node("div","history-route",[event.fromStage,event.toStage].filter(Boolean).join(" → ")));
        }
        if (event.reason) row.append(node("div","history-reason",event.reason));
        list.append(row);
      }
    }
    log.append(summary,list);body.append(log);update(card);
    return update;
  }
  function exportRequirement(card) {
    const title = card.title.trim() || "未命名需求";
    const sections = projectFields(card).map(({key,label}) => [label,docValue(card.requirementDoc,key) || "待补充"]);
    const project = projectById(card.projectId);
    if (project) sections.unshift(["所属项目",project.title]);
    if (card.description?.trim()) sections.push(["备注",card.description.trim()]);
    const markdown = ["# " + title,"",...sections.flatMap(([label,value]) => ["## " + label,"",value,""])].join("\n");
    const url = URL.createObjectURL(new Blob([markdown],{type:"text/markdown;charset=utf-8"}));
    const link = document.createElement("a");
    const filename = title.replace(/[<>:"/\\|?*\u0000-\u001f]/g,"_").slice(0,72).trim();
    link.href = url;link.download = "需求文档-" + filename + ".md";
    document.body.append(link);link.click();link.remove();
    setTimeout(() => URL.revokeObjectURL(url),10000);
  }
  function requirementSection(exportCard, editable) {
    const section = node("section","requirement-document");
    const head = node("div","requirement-heading");
    const heading = node("h3","","需求文档");
    const download = button("导出需求文档","requirement-export",() => exportRequirement(exportCard()));
    download.title = editable ? "将当前表单中的需求文档下载为 Markdown 文件" : "将需求文档下载为 Markdown 文件";
    head.append(heading,download);section.append(head);
    return section;
  }
  function showDocumentDraft(draft,latest) {
    const form = content.querySelector("form");
    const panel = node("section","document-draft");
    panel.append(node("h3","","上个版本的文档草稿"),
      node("p","","下方需求文档显示最新保存的内容。请核对后选用草稿。"));
    for (const {key,label,value} of draft) {
      if (value === docValue(latest.requirementDoc,key)) continue;
      const row = node("div","draft-field");
      row.append(node("strong","",label),node("p","",value || "（清空此项）"));
      if (mayEdit(latest)) row.append(button("使用此项草稿","requirement-export",() => {
        form.elements.namedItem(key).value = value;
        form.elements.namedItem("kind").dispatchEvent(new Event("change"));
        row.remove();
        if (!panel.querySelector(".draft-field")) panel.remove();
      }));
      panel.append(row);
    }
    if (panel.querySelector(".draft-field")) form.querySelector(".requirement-document").before(panel);
  }
  function readCard(card) {
    const {body,foot} = openDialog("工作项 " + cardCode(card),null,{cardId:card.id,projectId:card.projectId});
    const info = node("dl","card-info");
    const doc = requirementSection(() => item(card.id) || card,false);
    const fields = node("dl","document-facts");doc.append(fields);
    const children = node("div","read-checklist");body.append(info,doc,children);
    const review = records.panel(card,false);body.append(review.element);
    const updateActivity = showCardActivity(card,body);
    const claim = button("认领并编辑","primary-btn",async () => {
      const latest = item(card.id);
      if (latest && !latest.owner && data.viewer.name) await claimForEditing(latest);
    });
    function update() {
      const latest = item(card.id);
      info.replaceChildren();children.replaceChildren();fields.replaceChildren();
      doc.hidden = !latest || !hasDocument(latest);
      claim.hidden = !latest || Boolean(latest.owner) || !data.viewer.name;
      if (!latest) {info.append(node("p","","此工作项已删除。"));return;}
      const rows = [["标题",latest.title],["所属项目",projectById(latest.projectId)?.title],["当前流程",stageById(latest.stage)?.name],["负责人",latest.owner || "待认领"],
        ["阻塞原因",latest.blocked || "未阻塞"],["类型",latest.kind],["优先级",latest.priority],["截止日期",latest.due],[hasDocument(latest) ? "备注" : "描述",latest.description]];
      for (const [label,value] of rows) {
        if (!value) continue;
        const detail = node("dd","",value);
        if (label === "阻塞原因") {
          const actions = node("div","blocker-detail-actions");
          appendBlockerAction(actions,latest);
          detail.append(actions);
        }
        info.append(node("dt","",label),detail);
      }
      if (!doc.hidden) for (const {key,label} of projectFields(latest)) {
        const value = docValue(latest.requirementDoc,key);
        fields.append(node("dt","",label),node("dd",value ? "" : "document-missing",value || "待补充"));
      }
      for (const child of latest.items || []) children.append(node("div","",(child.done ? "☑ " : "☐ ") + child.title));
      updateActivity(latest);review.update(latest);
    }
    syncOpenDialog = update;update();foot.append(button("关闭","secondary-btn",() => dialog.close()),claim);
  }
  function mountChildren(card, body) {
    const section = node("details","child-items child-checklist");
    const head = node("summary","child-heading child-checklist-summary");
    const heading = node("span","","检查清单"); heading.id = "child-heading";
    const summary = node("span","child-summary");
    section.setAttribute("aria-labelledby",heading.id);
    head.append(heading,summary);
    const list = node("ul","child-list");
    const empty = node("p","child-empty","清单暂无条目");
    const composer = node("div","child-editor");
    const newTitle = input("newItemTitle");
    newTitle.classList.add("child-input","child-add-input");
    newTitle.setAttribute("aria-label","新清单条目名称"); newTitle.maxLength = 160;
    newTitle.placeholder = "输入清单条目";
    const add = button("添加条目","child-add",addChild);
    composer.append(newTitle,add);
    const error = node("div","child-error dialog-error");
    error.setAttribute("role","alert");error.hidden = true;
    section.append(head,list,empty,composer,error);body.append(section);
    const path = "/api/cards/" + card.id + "/items";
    let editor = null;
    const rows = new Map();

    function onEnter(el, action) {
      el.addEventListener("keydown",event => {
        if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        action();
      });
    }
    function finishEditing(id, focusClass) {
      editor = null;
      const row = rows.get(id);
      if (row) delete row.dataset.version;
      update();
      const target = rows.get(id)?.querySelector(focusClass);
      (target || (section.hidden ? content.querySelector('[name="title"]') : newTitle))?.focus({preventScroll:true});
    }
    function clearConflict(id) {
      error.hidden = true;finishEditing(id,".child-rename");
    }
    function childWrite(child,method,values,message) {
      return write(path + "/" + child.id,method,{version:child.version,...values},
        {success:message,error,close:false,reload:() => clearConflict(child.id)});
    }
    async function addChild() {
      if (writing) return;
      const title = newTitle.value.trim();
      if (!title) {setError(error,"请输入清单条目。");newTitle.focus();return;}
      const result = await write(path,"POST",{title},{success:"清单条目已添加",error,close:false});
      if (result && newTitle.value.trim() === title) newTitle.value = "";
      newTitle.focus({preventScroll:true});
    }
    function beginEdit(child,mode) {
      if (writing) return;
      error.hidden = true;
      if (editor) {
        const old = rows.get(editor.child.id);
        if (old) delete old.dataset.version;
      }
      editor = {child,mode};
      const row = rows.get(child.id);
      delete row.dataset.version; update();
      const target = rows.get(child.id).querySelector(mode === "rename" ? ".child-rename-input" : ".child-cancel");
      target.focus({preventScroll:true});
      if (mode === "rename") target.select();
    }
    function rowFor(child,editing) {
      const row = node("li","child-row");
      row.dataset.itemId = child.id;
      row.dataset.version = child.version;
      row.dataset.mode = editing ? editor.mode : "";
      row.classList.toggle("is-complete",child.done);
      if (editing) {
        if (editor.mode === "delete") {
          row.append(node("span","child-title","删除「" + child.title + "」？"));
          const actions = node("div","child-actions");
          actions.append(button("确认删除","child-action child-confirm-delete",async () => {
            if (await childWrite(child,"DELETE",{},"清单条目已删除")) finishEditing(child.id,".child-rename");
          }),button("取消","child-action child-cancel",() => finishEditing(child.id,".child-remove")));
          row.append(actions);return row;
        }
        const rename = input("itemTitle",child.title);
        rename.classList.add("child-input","child-rename-input");
        rename.setAttribute("aria-label","清单条目新名称");rename.maxLength = 160;
        const actions = node("div","child-actions");
        async function saveRename() {
          if (writing) return;
          const title = rename.value.trim();
          if (!title) {setError(error,"请输入清单条目。");rename.focus();return;}
          if (title === child.title || await childWrite(child,"PATCH",{title},"清单条目已改名")) {
            error.hidden = true;finishEditing(child.id,".child-rename");
          }
        }
        actions.append(button("保存","child-action child-save",saveRename),
          button("取消","child-action child-cancel",() => finishEditing(child.id,".child-rename")));
        onEnter(rename,saveRename);row.append(rename,actions);return row;
      }
      const checkbox = input("itemDone","","checkbox");
      checkbox.className = "child-complete"; checkbox.checked = child.done;
      checkbox.setAttribute("aria-label", (child.done ? "撤销完成：" : "标记完成：") + child.title);
      onEnter(checkbox,() => checkbox.click());
      checkbox.addEventListener("change",async () => {
        const done = checkbox.checked;
        checkbox.checked = child.done;
        if (writing) return;
        if (await childWrite(child,"PATCH",{done},done ? "清单条目已完成" : "已撤销清单条目完成状态")) {
          rows.get(child.id)?.querySelector(".child-complete")?.focus({preventScroll:true});
        }
      });
      const actions = node("div","child-actions");
      actions.append(button("改名","child-action child-rename",() => beginEdit(child,"rename")),
        button("删除","child-action child-remove",() => beginEdit(child,"delete")));
      row.append(checkbox,node("span","child-title",child.title),actions);
      return row;
    }
    function update() {
      if (!section.isConnected) return;
      const latest = item(card.id);
      if (!latest) {
        setError(error,"此工作项已被其他人删除，仍可复制尚未提交的内容。");
        section.dataset.removed = "true";
        for (const control of section.querySelectorAll("button,input[type=checkbox]")) control.disabled = true;
        for (const control of section.querySelectorAll("input[type=text]")) control.readOnly = true;
        return;
      }
      const children = latest.items || [];
      section.hidden = !children.length && !editor;
      const completed = children.filter(child => child.done).length;
      summary.textContent = "已完成 " + completed + " / " + children.length;
      empty.hidden = !!children.length || !!editor;
      const currentIds = new Set(children.map(child => child.id));
      for (const [id,row] of rows) {
        if (!currentIds.has(id) && editor?.child.id !== id) {row.remove();rows.delete(id);}
      }
      for (const child of children) {
        const editing = editor?.child.id === child.id;
        const previous = rows.get(child.id);
        if (previous && (editing
          ? previous.dataset.mode === editor.mode
          : !previous.dataset.mode && Number(previous.dataset.version) === child.version)) continue;
        // Keep the edited revision until the user saves or cancels, even if a peer renames it.
        const row = rowFor(editing ? editor.child : child,editing);
        if (previous) previous.replaceWith(row);
        else list.append(row);
        rows.set(child.id,row);
      }
    }
    section.addEventListener("keydown",event => {
      if (event.key === "Escape" && editor && !writing && !event.isComposing) {
        event.preventDefault();event.stopPropagation();finishEditing(editor.child.id,".child-rename");
      }
    });
    onEnter(newTitle,addChild);syncOpenDialog = update;update();
    return newTitle;
  }
  function newDraftId() {
      if (crypto.randomUUID) return crypto.randomUUID();
      // getRandomValues is also available on a team's plain HTTP LAN address.
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      bytes[6] = (bytes[6] & 15) | 64;
      bytes[8] = (bytes[8] & 63) | 128;
      const hex = Array.from(bytes, value => value.toString(16).padStart(2,"0")).join("");
      return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-");
  }
  function editCard(existing, initialStage, initialProject = null, defaultRequirement = initialStage === "intake") {
    if (!data || writing) return;
    if (existing && !mayEdit(existing)) {readCard(existing);return;}
    if (!existing && !mayAdd(initialStage)) return;
    let draftRequestId;
    const card = existing || {title:"",description:"",kind:defaultRequirement ? "需求" : "任务",owner:"",priority:"P2",due:"",ready:false,stage:initialStage,projectId:initialProject};
    const {form,body,foot,error,heading} = openDialog(existing ? (card.kind === "需求" ? "需求卡 " : "工作项 ") + cardCode(card) : "添加工作项",null,{cardId:existing?.id,projectId:card.projectId});
    const save = saveButton("保存更改");
    const titleGrid = node("div","form-grid"); body.append(titleGrid);
    const title = field(titleGrid,"标题",input("title",card.title),true);
    title.required = true; title.maxLength = 160;
    const type = field(titleGrid,"类型",select("kind",kinds.map(k => [k,k]),card.kind));
    type.disabled = Boolean(existing);
    function updateCreationOptions() {
      if (existing) return;
      const order = data.stages.map(column => column.id).join("|");
      const standard = order === "intake|backlog|dev|test|done" || order === "backlog|dev|test|done";
      const entry = data.stages[0];
      const mustStartAtEntry = !data.viewer.manager || (standard && type.value === "需求");
      if (entry && mustStartAtEntry) status.value = entry.id;
      status.disabled = mustStartAtEntry || Boolean(stageById(initialStage));
      const option = [...type.options].find(option => option.value === "需求");
      option.disabled = standard && status.value !== entry.id;
      option.title = option.disabled ? "新需求从“" + entry.name + "”开始" : "";
    }
    const priority = field(titleGrid,"优先级",select("priority",priorities.map(p => [p,p]),card.priority));
    const creationProject = existing ? null : projectById(initialProject);
    function projectChoices() {
      return [["","独立工作项"],...(data.projects || []).map(p => [String(p.id),p.title])];
    }
    const lockProject = Boolean(existing || creationProject);
    const choices = lockProject ? [[card.projectId ?? "",projectById(card.projectId)?.title || "独立工作项"]] : projectChoices();
    const assignment = node("div","form-wide project-assignment");titleGrid.append(assignment);
    const project = field(assignment,"所属项目",select("projectId",choices,card.projectId ?? ""));
    project.disabled = lockProject;
    function enableProjectChange() {
      project.replaceChildren(...projectChoices().map(([id,name]) => new Option(name,id)));
      project.value = String(card.projectId ?? "");
      project.disabled = false;
      assignment.querySelector("button").hidden = true;
      assignment.append(node("p","blocker-hint","保存后，卡片将按新的归属决定谁可以查看。"));
    }
    if (existing && data.viewer.manager) assignment.append(button("更改所属项目","requirement-export",() => {
      enableProjectChange();project.focus();
    }));
    function selectedProjectId() {
      return project.disabled ? card.projectId ?? null : (project.value ? Number(project.value) : null);
    }
    const docControls = {};
    function currentDocument() {
      return Object.fromEntries(documentFields.map(({key}) => [key,docControls[key].value.trim()]));
    }
    function documentDraft() {
      const values = currentDocument();
      return documentFields.filter(({key}) => values[key] !== docValue(card.requirementDoc,key))
        .map(({key,label}) => ({key,label,value:values[key]}));
    }
    const doc = requirementSection(() => ({title:title.value,description:description.value,requirementDoc:currentDocument(),projectId:selectedProjectId()}),true);
    const guidance = node("p","document-guidance");doc.append(guidance);
    const docGrid = node("div","document-grid");doc.append(docGrid);body.append(doc);
    for (const {key,label,hint,limit} of documentFields) {
      const value = docValue(card.requirementDoc,key);
      const control = key === "customer" ? input(key,value) : area(key,value,2);
      control.placeholder = hint;control.maxLength = limit;
      docControls[key] = field(docGrid,label,control);
    }
    if (existing?.items?.length) mountChildren(card, body);
    const grid = node("div","form-grid"); body.append(grid);
    const status = field(grid,"所属流程列",select("stage",data.stages.map(s => [s.id,s.name]),card.stage));
    status.disabled = !existing || !data.viewer.manager;
    updateCreationOptions();
    const owner = field(grid,"负责人",!existing && !data.viewer.manager
      ? select("owner",[["","待认领"],[data.viewer.name,"我 · " + data.viewer.name]],"")
      : input("owner",card.owner));
    owner.placeholder = "待认领";
    if (existing && !data.viewer.manager) owner.readOnly = true;
    const due = field(grid,"截止日期",input("due",card.due,"date"));
    let migrationAcknowledged = false;
    function migratedVersion() {
      if (!existing || stageById(card.stage)) return null;
      const latest = item(card.id);
      if (!latest || latest.stage === card.stage) return null;
      const clean = cardFields.every(name => ["stage","ready"].includes(name) || latest[name] === card[name])
        && sameDocument(latest.requirementDoc,card.requirementDoc);
      return clean ? latest.version : null;
    }
    function saveVersion() {
      return effectiveVersion(card) || (migrationAcknowledged && stageById(status.value) ? migratedVersion() : null);
    }
    function describeMigration() {
      const chosen = stageById(status.value);
      if (!chosen) {
        setError(error,"原所属列已删除，工作项已迁移。草稿已保留，请选择新的所属列。");
        return;
      }
      setError(error,"原所属列已删除，草稿已保留。请确认这些修改应保存到“" + chosen.name + "”。",() => {
        migrationAcknowledged = true;error.hidden = true;
      },"确认目标列");
    }
    status.addEventListener("change",() => {
      updateCreationOptions();
      if (stageById(status.value) && (!existing || migratedVersion())) {
        migrationAcknowledged = true;error.hidden = true;
      }
    });
    let stageOrder = data.stages.map(s => s.id).join("|");
    const syncChecklist = syncOpenDialog;
    syncOpenDialog = () => {
      syncChecklist?.();
      if (!project.disabled) {
        const choices = projectChoices();
        if (choices.length !== project.length || choices.some(([id,name],i) => project.options[i]?.value !== id || project.options[i]?.text !== name)) {
          const current = project.value;
          project.replaceChildren(...choices.map(([id,name]) => new Option(name,id)));
          project.value = current;
        }
      }
      if (existing) updateActivity?.(item(existing.id));
      if (existing && item(existing.id)) review.update(item(existing.id));
      if (!status.isConnected) return;
      const order = data.stages.map(s => s.id).join("|");
      if (order === stageOrder) return;
      stageOrder = order;
      const previousStage = status.value;
      const valid = updateStageOptions(status,data.stages.map(s => [s.id,s.name]));
      updateCreationOptions();
      if (!existing && previousStage !== status.value && stageById(status.value)) {
        error.hidden = true;
        showToast("流程列已调整，草稿保留，将登记到“" + stageById(status.value).name + "”。");
      } else if (!valid) {
        if (existing) status.disabled = !data.viewer.manager;
        migrationAcknowledged = false;
        setError(error,data.stages.length ? "原先选择的列已删除，草稿已保留。请选择新的所属流程列。" : "看板上已没有流程列。草稿已保留，可在另一窗口新增列后继续。");
      }
      if (migratedVersion() && !migrationAcknowledged) describeMigration();
    };
    const description = field(grid,"描述",area("description",card.description),true);
    function updateDocVisibility() {
      if (!existing) {
        heading.textContent = type.value === "需求" ? "登记客户需求" : "添加工作项";
        save.textContent = type.value === "需求" ? "创建需求卡" : "创建工作项";
      }
      doc.hidden = type.value !== "需求" && sameDocument(currentDocument(),null) && sameDocument(card.requirementDoc,null);
      description.parentElement.firstElementChild.textContent = doc.hidden ? "描述" : "备注";
      description.placeholder = doc.hidden ? "工作内容或处理说明" : "其他约定或历史说明";
      const parent = projectById(selectedProjectId());
      guidance.textContent = parent ? "共用「" + parent.title + "」的总需求与范围确认。本卡填写可单独交付的功能和验收条件。" : "可先保存标题，再补全下列内容。";
      for (const {key} of documentFields) {
        docControls[key].parentElement.hidden = Boolean(parent && !["scope","acceptance"].includes(key) && !docControls[key].value.trim());
      }
      title.placeholder = parent ? "例如：库管员可以撤销未发货的出库单" : type.value === "需求" ? "客户简称 · 系统或交付项" : "简述需要完成的工作";
    }
    type.addEventListener("change",() => {updateCreationOptions();updateDocVisibility();});
    project.addEventListener("change",updateDocVisibility);updateDocVisibility();
    mountRequirementImport({section:doc,documentFields,docControls,updateDocVisibility});
    const review = existing && records.panel(existing,false);
    if (review) body.append(review.element);
    const updateActivity = existing ? showCardActivity(card,body) : null;
    async function recoverCreatedDraft() {
      const controls = {title,description,kind:type,owner,priority,due,stage:status,projectId:project,...docControls};
      try {
        const receipt = await api("/api/card-creations/" + draftRequestId);
        if (!await refresh()) throw new Error("暂时无法获取已创建的工作项，当前草稿仍保留。");
        if (!dialog.open || !form.isConnected || writing) return;
        const saved = item(receipt.id);
        if (!saved) throw new Error("已创建的工作项已被删除，当前草稿仍保留。");
        if (saved.version !== 1 || !mayEdit(saved)) {
          setError(error,cardCode(saved) + " 已创建，当前草稿仍保留。可打开最新工作项核对需求文档。",
            () => reloadCard(saved.id,documentDraft),"打开最新工作项");
          return;
        }
        const values = Object.fromEntries(Object.entries(controls).map(([name,control]) => [name,control.value]));
        editCard(saved);
        if (!mayEdit(saved)) return;
        const restored = content.querySelector("form").elements;
        if (stageById(values.stage)) {
          restored.namedItem("stage").value = values.stage;
          restored.namedItem("stage").dispatchEvent(new Event("change"));
        }
        for (const name of Object.keys(values)) {
          const control = restored.namedItem(name);
          if (name === "projectId" && control.value !== values[name] && data.viewer.manager) {
            content.querySelector(".project-assignment button")?.click();
          }
          if (name !== "stage" && !control.disabled && !control.readOnly) control.value = values[name];
        }
        restored.namedItem("kind").dispatchEvent(new Event("change"));
        showToast("草稿更改已带入 " + cardCode(saved) + "，核对后可保存。");
      } catch (e) {
        if (dialog.open && form.isConnected) setError(error,e.message);
      }
    }
    if (existing && mayEdit(existing)) foot.append(button("删除工作项","danger-btn",() => {
      const version = effectiveVersion(card);
      if (!version) {setError(error,"工作项已被其他窗口修改或删除。",() => reloadCard(card.id,documentDraft));return;}
      confirmDelete(item(card.id));
    }));
    foot.append(cancelButton(),save);
    form.addEventListener("submit",async e => {
      e.preventDefault();
      const values = {title:title.value.trim(),description:description.value.trim(),kind:type.value,owner:owner.value.trim(),
        priority:priority.value,due:due.value,stage:status.value,projectId:selectedProjectId()};
      if (!values.title) {setError(error,"请输入工作项标题。");title.focus(); return;}
      // A lost success reply may have filled the last slot. Let the server
      // resolve a previously submitted draft even if the board now looks full.
      const full = draftRequestId ? "" : targetFull(values.stage,existing?.stage);
      if (full) {setError(error,full);return;}
      const changes = existing ? Object.fromEntries(Object.entries(values).filter(([key,value]) => value !== card[key])) : values;
      const requirementDoc = currentDocument();
      if ((!existing && type.value === "需求") || !sameDocument(requirementDoc,card.requirementDoc)) changes.requirementDoc = requirementDoc;
      if (existing && !Object.keys(changes).length) {dialog.close();return;}
      if (existing) {
        changes.version = saveVersion();
        if (!changes.version) {
          if (migratedVersion()) {describeMigration();return;}
          setError(error,"工作项已被其他窗口修改或删除。草稿已保留，请载入最新版本核对。",() => reloadCard(card.id,documentDraft));return;
        }
        await write("/api/cards/" + card.id,"PATCH",changes,
          {error,success:"工作项已保存",reload:() => migratedVersion() ? describeMigration() : reloadCard(card.id,documentDraft),rebase:saveVersion});
      } else {
        draftRequestId ||= newDraftId();
        const result = await write("/api/cards","POST",{...changes,requestId:draftRequestId},{error,success:values.kind === "需求" ? "需求卡已创建" : "工作项已创建"});
        if (result && workbench.route().view === "columns" && !matchesProject(values)) {
          workbench.navigate({view:"columns",projectId:values.projectId ?? "independent"});
        }
        if (!result && dialog.open && form.isConnected && !error.hidden) {
          const previous = error.textContent;
          try {
            const receipt = await api("/api/card-creations/" + draftRequestId);
            if (dialog.open && form.isConnected && !writing && !error.hidden && error.textContent === previous) {
              setError(error,"已确认此草稿创建了工作项 #" + receipt.id + "。当前草稿内容仍保留。",
                recoverCreatedDraft,"继续编辑已创建的工作项");
            }
          } catch { /* No confirmed creation. Keep the original validation or network error. */ }
        }
      }
    });
    title.focus();
    return form;
  }
  function confirmDelete(card) {
    const editor = Array.from(content.childNodes);
    const syncItems = syncOpenDialog;
    const deleteButton = document.activeElement;
    const {form,body,foot,error} = openDialog("删除工作项",null,{cardId:card.id,projectId:card.projectId});
    const count = card.items?.length || 0;
    const includesChildren = count ? "该工作项及其 " + count + " 个清单条目将一起删除，无法恢复。" : "删除后无法恢复。";
    body.append(node("p","","确定删除 " + cardCode(card) + "「" + card.title + "」？" + includesChildren));
    const back = button("返回","secondary-btn",() => {
      content.replaceChildren(...editor); syncOpenDialog = syncItems;syncItems?.();deleteButton?.focus();
    });
    foot.append(back); back.focus();
    const remove = saveButton("确认删除"); remove.className = "danger-btn";foot.append(remove);
    form.addEventListener("submit",e => {e.preventDefault();
      write("/api/cards/" + card.id,"DELETE",{version:card.version},{error,success:"工作项已删除",reload:() => reloadCard(card.id)});
    });
  }
  function updateOnCard(card,fields,success,error) {
    return write("/api/cards/" + card.id,"PATCH",{...fields,version:card.version},
      {success,error,close:false,rebase:() => effectiveVersion(card)});
  }
  async function claimForEditing(card) {
    const claimed = await updateOnCard(card,{owner:data.viewer.name},"已认领工作项",content.querySelector(".dialog-controls > .dialog-error"));
    const latest = item(card.id);
    if (claimed && latest && dialog.open && mayEdit(latest)) editCard(latest);
  }
  function stepCard(card,stage,endpoint,success) {
    if (writing) return;
    if (card.blocked) {showToast("请先解除阻塞：" + card.blocked,true);return;}
    const full = targetFull(stage.id,card.stage);if (full) {showToast(full,true);return;}
    write("/api/cards/" + card.id + "/" + endpoint,"POST",{fromStage:card.stage,stage:stage.id,version:card.version},
      {success,close:false,rebase:() => effectiveVersion(card)});
  }
  function advanceCard(card,stage,label) {
    if (card.confirmationStatus?.required) {
      const {scope,acceptance} = card.confirmationStatus;
      if ((["intake","backlog"].includes(card.stage) || stage.id === "done") && scope !== "confirmed") {
        const parent = projectById(card.projectId);
        records.prompt(parent || card,Boolean(parent),"scope");return;
      }
      if (stage.id === "done" && acceptance !== "passed") {records.prompt(card,false,"acceptance");return;}
    }
    stepCard(card,stage,"advance",label + " · " + cardCode(card));
  }
  function pullCard(card,stage) {
    stepCard(card,stage,"pull","已接手，移至“" + stage.name + "”");
  }
  function developmentBeforeTest() {
    const index = data.stages.findIndex(s => s.id === "test");
    return index > 0 && data.stages.slice(0,index).findLast(s => s.role === "development");
  }
  function returnCard(card) {
    const target = developmentBeforeTest();
    if (!target || writing) return;
    const {form,body,foot,error} = openDialog("退回修改",null,{cardId:card.id,projectId:card.projectId});
    body.append(node("p","",cardCode(card) + "　" + card.title + " → " + target.name));
    const grid = node("div","form-grid");body.append(grid);
    const reason = field(grid,"修改原因",area("reason","",3),true);
    reason.required = true;reason.maxLength = 1000;reason.placeholder = "客户反馈了什么？需要调整哪些内容？";
    foot.append(cancelButton(),saveButton("退回修改"));
    form.addEventListener("submit",event => {
      event.preventDefault();
      const text = reason.value.trim();
      if (!text) {setError(error,"请填写修改原因。");reason.focus();return;}
      write("/api/cards/" + card.id + "/return","POST",{version:card.version,reason:text},
        {error,success:"已退回修改",reload:() => reloadCard(card.id)});
    });
    reason.focus();
  }
  function focusStage(id) {
    const column = $("board").querySelector('[data-stage="' + CSS.escape(id) + '"]');
    if (!column) return;
    newlyCreatedStage = null;
    column.focus({preventScroll:true});
    column.scrollIntoView({block:"nearest",inline:"center"});
  }
  function deleteStage(stage,preferredTarget = "") {
    if (writing) return;
    const {form,body,foot,error} = openDialog("删除流程列");
    const count = countAt(stage.id);
    const revision = stage.revision;
    const summary = node("p","stage-delete-summary","“" + stage.name + "”当前有 " + count + " 个工作项。");
    const note = node("p","stage-delete-note",count ? "删除此列前，需将全部工作项迁移到一个接收列。" : "删除后，此空列将从看板移除。");
    body.append(summary,note);
    let target = null;
    if (count) {
      const grid = node("div","form-grid");body.append(grid);
      target = field(grid,"接收列",select("targetStage",[],""),true);
      target.required = true;
    }
    const remaining = node("p","stage-delete-receivers");
    remaining.setAttribute("aria-live","polite");body.append(remaining);
    const confirm = saveButton("确认删除");confirm.className = "danger-btn confirm-stage-delete";
    foot.append(cancelButton(),confirm);
    let selected = preferredTarget;
    let selectedName = stageById(selected)?.name || "原接收列";
    let reviewRequired = false;
    let removing = false;
    let reading = false;
    function capacity(stage) {
      return Math.max(0,stage.wip-countAt(stage.id));
    }
    function capacityLabel(space) { return "剩余 " + space + " 个名额"; }
    async function review() {
      if (writing || reading) return;
      reading = true;
      const ok = await refresh();
      reading = false;
      if (!dialog.open || !form.isConnected) return;
      if (!ok) {warn("暂时无法取得最新列信息，请稍后重新查看。");return;}
      const source = stageById(stage.id);
      if (source) deleteStage(source, selected);
      else update();
    }
    function warn(message) {
      reviewRequired = true;
      setError(error,message);
      error.append(document.createTextNode(" "),button("重新查看","secondary-btn review-stage",review));
      confirm.disabled = true;
    }
    function update() {
      if (removing || !form.isConnected) return;
      const source = stageById(stage.id);
      if (!source) {
        reviewRequired = true; confirm.disabled = true;
        if (target) target.disabled = true;
        setError(error,"该列已在其他窗口删除，请关闭此窗口。");
        return;
      }
      if (!reviewRequired && (source.revision !== revision || countAt(stage.id) !== count)) {
        warn("此列内容已变更。请重新查看工作项数量及接收列，再次确认。");
      }
      let acceptable = !count;
      if (target) {
        const others = data.stages.filter(s => s.id !== stage.id);
        const options = [new Option("请选择接收列","")];
        for (const other of others) {
          const space = capacity(other);
          const opt = new Option(other.name + " · " + capacityLabel(space) + (space < count ? "（不足）" : ""),other.id);
          opt.disabled = space < count;
          options.push(opt);
        }
        const chosen = others.find(s => s.id === selected);
        if (selected && !chosen) {
          const gone = new Option(selectedName + "（已删除）",selected);gone.disabled = true;options.push(gone);
        }
        target.replaceChildren(...options);target.value = selected;
        if (chosen) selectedName = chosen.name;
        acceptable = Boolean(chosen && capacity(chosen) >= count);
        if (!others.some(s => capacity(s) >= count)) {
          remaining.textContent = count > data.wipPolicy.max
            ? "本列有 " + count + " 个工作项，单列最多容纳 " + data.wipPolicy.max + " 个。请先分批移出部分工作项，再删除此列。"
            : "没有可接收全部工作项的列。可以先新增流程列，或提高其他列的工作项上限。";
        } else if (selected && !chosen) {
          remaining.textContent = "先前选中的接收列已删除，请另选接收列。";
        } else if (chosen) {
          remaining.textContent = "“" + chosen.name + "”" + capacityLabel(capacity(chosen)) +
            (acceptable ? "，将接收 " + count + " 个工作项。" : "，不足以接收全部工作项。");
        } else remaining.textContent = "请选择能接收全部 " + count + " 个工作项的列。";
      } else remaining.hidden = true;
      confirm.disabled = writing || reviewRequired || !acceptable;
    }
    target?.addEventListener("change",() => {selected = target.value;update();});
    syncOpenDialog = update;update();
    form.addEventListener("submit",async event => {
      event.preventDefault();update();
      if (writing || confirm.disabled) return;
      removing = true;setBusy(true);++requestNumber;
      try {
        await api("/api/stages/" + stage.id,"DELETE",{targetStage:count ? selected : null,expectedRevision:revision});
        const synced = await refresh();
        dialog.close();
        const focusId = selected || data.stages.find(s => s.id !== stage.id)?.id;
        if (focusId) focusStage(focusId);
        else $("btn-new").focus({preventScroll:true});
        const message = count ? "“" + stage.name + "”已删除，" + count + " 个工作项已迁移到“" + selectedName + "”。" : "“" + stage.name + "”已删除。";
        showToast(synced ? message : message + "等待重新同步。",!synced);
      } catch (err) {
        await refresh();
        if (err.status === 409) warn(err.message + " 请重新查看后再次确认。");
        else setError(error,err.message);
      } finally {
        removing = false;setBusy(false);
        if (dialog.open && form.isConnected) update();
      }
    });
    (target || foot.querySelector("button")).focus();
  }
  function createStage() {
    if (!data || writing) return;
    const {form,body,foot,error} = openDialog("新增流程列");
    const grid = node("div","form-grid"); body.append(grid);
    const name = field(grid,"流程列名称",input("name"),true);
    name.required = true; name.maxLength = 40; name.placeholder = "例如：代码评审";
    const positions = data.stages.map(stage => [stage.id,"在“" + stage.name + "”之前"]);
    positions.push(["","看板末尾"]);
    const role = field(grid,"列类型",select("role",Object.entries(roles),"active"));
    const before = field(grid,"插入位置",select("beforeStage",positions,data.stages.find(s => s.role === "done")?.id || ""));
    let stageOrder = data.stages.map(stage => stage.id).join("|");
    syncOpenDialog = () => {
      const order = data.stages.map(stage => stage.id).join("|");
      if (stageOrder === order) return;
      stageOrder = order;
      const choices = data.stages.map(stage => [stage.id,"在“" + stage.name + "”之前"]);
      choices.push(["","看板末尾"]);
      if (!updateStageOptions(before,choices)) setError(error,"选定的参照列已删除。请重新选择插入位置，其他填写内容已保留。");
    };
    const policy = data.wipPolicy;
    const limit = wipField(grid,"工作项上限","wip",policy.default);
    limit.hint.textContent = "可设 " + policy.min + "–" + policy.max + " 项";
    const submit = saveButton("创建流程列");
    function validateLimit() {
      const valid = limit.validate();submit.disabled = writing || !valid;return valid;
    }
    limit.control.addEventListener("input",validateLimit);
    foot.append(cancelButton(),submit);validateLimit();
    form.addEventListener("submit",async event => {
      event.preventDefault();
      const title = name.value.trim();
      if (!validateLimit()) {limit.control.focus();return;}
      const wip = Number(limit.control.value);
      if (!title) {setError(error,"请输入流程列名称。");name.focus();return;}
      if (before.selectedIndex < 0 || (before.value && !stageById(before.value))) {
        setError(error,"请重新选择插入位置。");before.focus();return;
      }
      const result = await write("/api/stages","POST",{name:title,wip,role:role.value,beforeStage:before.value || null},
        {error,success:"流程列已创建"});
      if (!result) {validateLimit();return;}
      newlyCreatedStage = result.id;
      focusStage(result.id);
    });
    name.focus();
  }
  function editLimits() {
    if (!data || writing) return;
    const {form,body,foot,error} = openDialog("在制品上限");
    const policy = data.wipPolicy;
    body.append(node("p","", "每列可设置 " + policy.min + "–" + policy.max + " 个工作项。达到上限后，需先移出工作项才能继续添加。"));
    const grid = node("div","form-grid"); body.append(grid);
    const rows = data.stages.map(stage => {
      const limit = wipField(grid,stage.name,"wip-" + stage.id,stage.wip);
      return {id:stage.id,limit,previous:stage.wip};
    });
    const submit = saveButton("保存上限");
    foot.append(cancelButton(),submit);
    function validateRows() {
      let firstInvalid = null;
      for (const row of rows) {
        const {limit,id} = row;
        const current = stageById(id);
        const count = countAt(id);
        const desired = Number(limit.control.value);
        const changed = desired !== row.previous;
        let issue = "";
        if (current) {
          limit.hint.textContent = "当前 " + count + " 个工作项" + (count > policy.max ? "，已超上限，可继续编辑或移出" : "");
          if (changed && current.wip !== row.previous) issue = "此列已修改为 " + current.wip + "，请重新打开设置后再更改。";
          else if (changed && desired < count) issue = "当前有 " + count + " 个工作项，请先移出工作项或提高上限。";
        } else {
          limit.hint.textContent = "此列已删除";
          if (changed) issue = "此列已删除，请关闭并重新打开设置。";
        }
        if (!limit.validate(issue) && !firstInvalid) firstInvalid = limit.control;
      }
      submit.disabled = writing || Boolean(firstInvalid);
      return firstInvalid;
    }
    syncOpenDialog = () => {
      for (const row of rows) {
        const current = stageById(row.id);
        if (current && current.wip !== row.previous && row.limit.control.value === String(row.previous)) {
          row.previous = current.wip;
          row.limit.control.value = current.wip;
        }
      }
      validateRows();
    };
    for (const row of rows) row.limit.control.addEventListener("input",validateRows);
    validateRows();
    form.addEventListener("submit",async e => {
      e.preventDefault(); if (writing) return;
      const invalid = validateRows();
      if (invalid) {invalid.focus();return;}
      if (rows.every(row => Number(row.limit.control.value) === row.previous)) {dialog.close();return;}
      setBusy(true);++requestNumber;error.hidden = true;
      for (const row of rows) row.limit.control.readOnly = true;
      let updated = 0;
      try {
        if (!await refresh()) throw new Error("暂时无法确认最新上限，设置尚未保存。");
        const conflict = validateRows();
        if (conflict) {conflict.focus();return;}
        const changes = rows.filter(row => Number(row.limit.control.value) !== row.previous);
        for (const row of changes) {
          const desired = Number(row.limit.control.value);
          await api("/api/stages/" + row.id,"PATCH",{wip:desired,previousWip:row.previous});
          row.previous = desired; updated++;
        }
        const synced = await refresh();dialog.close();
        showToast(synced ? "各列上限已保存" : "上限已保存，稍后自动重新同步。",!synced);
      } catch (err) {
        await refresh();
        setError(error,(updated ? "已保存 " + updated + " 列。" : "") + err.message,
          err.status === 409 ? editLimits : null);
      } finally {
        for (const row of rows) row.limit.control.readOnly = false;
        setBusy(false);
        if (dialog.open && form.isConnected) validateRows();
      }
    });
  }
  const board = $("board");
  $("btn-identity").addEventListener("click",switchIdentity);
  dialog.addEventListener("cancel",e => {
    if (writing || dialogBack) {e.preventDefault();if (!writing) dialogBack();}
  });
  dialog.addEventListener("close",() => {
    if (dialog.open || !dialogOpener) return;
    const origin = dialogOpener;
    dialogOpener = null;
    content.replaceChildren();dialogBack = null;dialogScope = null;syncOpenDialog = null;
    // Native dialog restores a connected opener. A board render replaces those elements.
    if (document.activeElement !== document.body && !dialog.contains(document.activeElement)) return;
    const byKey = key => key && board.querySelector('[data-focus="' + CSS.escape(key) + '"]');
    const target = (origin.element.isConnected && origin.element !== document.body && origin.element)
      || byKey(origin.key) || (origin.card && byKey("card-" + origin.card))
      || (origin.stage && (byKey("add-" + origin.stage) || byKey("stage-" + origin.stage)))
      || ($("btn-new").hidden ? $("filter-search") : $("btn-new"));
    target.focus();
  });
  $("filter-search").addEventListener("input",render);
  $("project-filter").addEventListener("change",() => {
    const value = $("project-filter").value;
    workbench.navigate({view:"columns",projectId:value === "independent" ? value : Number(value) || null});
  });
  $("btn-back-project").addEventListener("click",() => {
    const project = projectById($("project-filter").value);
    if (project) workbench.navigate({view:"project",projectId:project.id,tab:"plan"});
  });
  $("btn-project-open").addEventListener("click",() => projects.open(Number($("project-filter").value)));
  kinds.forEach(kind => {if (![...$("filter-type").options].some(o => o.value === kind)) $("filter-type").add(new Option(kind,kind));});
  $("filter-type").addEventListener("change",render);
  $("filter-blocked").addEventListener("click",() => {
    onlyBlocked = !onlyBlocked; $("filter-blocked").setAttribute("aria-pressed",String(onlyBlocked));
    $("filter-blocked").classList.toggle("is-active",onlyBlocked); render();
  });
  $("btn-new").addEventListener("click",createStage);
  $("btn-limits").addEventListener("click",editLimits);
  $("btn-refresh")?.addEventListener("click",() => {if (!writing) refresh({manual:true});});
  const refreshVisible = () => {if (!writing && !document.hidden) refresh({background:true});};
  setInterval(refreshVisible,5000);
  document.addEventListener("visibilitychange",refreshVisible);
  refresh();
})();
