function el(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined && text !== null) element.textContent = text;
  return element;
}

function action(text, className, callback) {
  const element = el("button", className, text);
  element.type = "button";
  element.addEventListener("click", callback);
  return element;
}

function today() {
  const now = new Date();
  return [now.getFullYear(), String(now.getMonth()+1).padStart(2,"0"), String(now.getDate()).padStart(2,"0")].join("-");
}

function dateLabel(value) {
  if (!value) return "未约定";
  const [year,month,day] = value.slice(0,10).split("-");
  return (year === today().slice(0,4) ? "" : year + "年") + Number(month) + "月" + Number(day) + "日";
}

function dateTime(value) {
  if (!value) return "";
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? String(value) : time.toLocaleString("zh-CN",{month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"});
}

function requestId() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2,"0")).join("");
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-");
}

const labels = {owner:"负责人",next:"下一项交付",due:"约定交期",attention:"项目情况"};

function badge(text, tone="plain") { return el("span","hub-badge hub-badge-" + tone,text); }

function head(text, actions=[]) {
  const heading = el("div","hub-section-head");
  heading.append(el("h2","",text),...actions);
  return heading;
}

function rowHeading(text,info) {
  const wrap = el("div","hub-title-group");
  wrap.append(el("h1","",text));
  if (info) wrap.append(el("span","hub-subtitle",info));
  return wrap;
}

function empty(text) { return el("p","hub-empty",text); }

function scheduleFlags(s,day) {
  if (s.closedAt) return [];
  const flags=[];
  if (s.agreedDue && s.agreedDue < day) flags.push(["交期逾期","red"]);
  else if (s.overdueCount) flags.push(["事项逾期","red"]);
  if (!s.agreedDue) return flags;
  const deliveryDue=s.latestOpenDue || s.nextItem?.due || "";
  const cardLater=(s.latestOpenCardDue || "")>deliveryDue;
  const plannedDue=cardLater?s.latestOpenCardDue:deliveryDue;
  const forecast=s.forecastDue || "";
  const projected=forecast>=plannedDue;
  const latest=projected?forecast:plannedDue;
  if (latest>s.agreedDue) {
    const days=(Date.parse(latest)-Date.parse(s.agreedDue))/86_400_000;
    const source=projected?"预计交付":cardLater?"未交付工作卡截止日":plannedDue===s.nextItem?.due?"下一项交付":"最晚待交事项";
    flags.push([projected?"预计晚交":"计划超出交期","amber",
      source+" "+dateLabel(latest)+"，比约定 "+dateLabel(s.agreedDue)+" 晚 "+days+" 天"]);
  }
  return flags;
}

function projectFlags(s,day) {
  const flags=scheduleFlags(s,day);
  if (s.coordinationCount) flags.unshift(["需协调","amber"]);
  if (!flags.length) {
    if (s.closedAt) flags.push(["已交付","green"]);
    else if (!s.openCount && s.unfinishedCardCount) flags.push(["工作卡待交付","plain"]);
    else if (!(s.openCount || s.doneCount || s.deliveredCardCount)) flags.push(["待建清单","plain"]);
    else if (!s.openCount) flags.push(["待确认交付","green"]);
    else flags.push(["跟进中","plain"]);
  }
  return flags;
}

export function createProjectHub(ui) {
  const {root,getData,mountDaily,showToast} = ui;
  const api = ui.api || ui.request;
  const openDocument = ui.openProjectDocument || ui.openProject;
  const newProject = ui.createProject || ui.newProject;
  const go = (id,tab="today") => ui.api
    ? ui.navigate(id ? {view:"project",projectId:id,tab} : {view:"projects"})
    : ui.navigate(id,tab);
  let active=false, projectId=null, tab="today", generation=0, readNumber=0;
  let snapshot=null, signature="", identity="", filter="all", search="";
  let daily=null, dailySlot=null, content=null, toolbar=null, list=null, projectTitle=null;
  let detailSlot=null, coordinationSlot=null, activeDialog=null, afterOpen=null;
  let archiveKey=null, archived=[];
  let refreshing=false, pending=false;
  const project = id => getData()?.projects?.find(p => p.id === Number(id));
  const viewer = () => getData()?.viewer || {};
  const mayManage = () => !!(projectId && (viewer().manager || project(projectId)?.owner === viewer().name));
  const planPath = () => "/api/projects/" + projectId;
  const itemPath = item => planPath() + "/deliverables" + (item ? "/"+item.id : "");

  function clearDialog() {
    if (!activeDialog) return;
    const dialog=activeDialog;
    activeDialog=null;
    if (dialog.open) dialog.close();
    dialog.remove();
  }

  function destroyDaily() {
    daily?.destroy?.();daily=null;dailySlot=null;
  }

  function hide() {
    ++generation;++readNumber;active=false;snapshot=null;signature="";
    refreshing=false;pending=false;archiveKey=null;archived=[];destroyDaily();clearDialog();root.replaceChildren();
  }

  function show(route={}) {
    const id = route.projectId ? Number(route.projectId) : null;
    const nextTab = route.tab === "plan" ? "plan" : "today";
    if (active && id === projectId && nextTab === tab) return refresh();
    hide();active=true;projectId=id;tab=nextTab;identity="";
    if (!id) afterOpen=null;
    root.classList.add("project-hub");
    scaffold();
    return refresh();
  }

  function scaffold() {
    destroyDaily();root.replaceChildren();toolbar=null;list=null;detailSlot=null;coordinationSlot=null;projectTitle=null;
    const top=el("header","hub-page-head");
    if (projectId) {
      const breadcrumb=action("‹　项目总览","hub-link hub-back",()=>go(null));
      root.append(breadcrumb);
      projectTitle=rowHeading(project(projectId)?.title || "项目详情");
      top.append(projectTitle);
      if (project(projectId)) top.append(action("项目总需求","secondary-btn",()=>openDocument(projectId)));
    } else {
      const day=new Date().toLocaleDateString("zh-CN",{month:"long",day:"numeric",weekday:"long"});
      top.append(rowHeading("项目总览",day));
      if (viewer().name && newProject) top.append(action("＋ 新建项目","primary-btn",newProject));
    }
    root.append(top);
    if (projectId) {
      const tabs=el("nav","hub-tabs");
      tabs.setAttribute("aria-label","项目视图");
      for (const [value,text] of [["today","今天"],["plan","总计划"]]) {
        const b=action(text,"hub-tab",()=>go(projectId,value));
        if (tab===value) b.setAttribute("aria-current","page");
        tabs.append(b);
      }
      root.append(tabs);
    }
    content=el("div","hub-content");content.append(empty("正在读取项目…"));root.append(content);
  }

  async function refresh() {
    if (!active) return;
    const data=getData();
    if (!data?.viewer) return;
    const key=JSON.stringify([data.viewer.name,data.viewer.manager]);
    if (key!==identity) {
      if (identity) afterOpen=null;
      ++generation;++readNumber;identity=key;refreshing=false;pending=false;snapshot=null;signature="";
      archiveKey=null;archived=[];
      clearDialog();scaffold();
    }
    if (projectId && !project(projectId)) {
      clearDialog();destroyDaily();root.replaceChildren(empty("项目不可见或已移除。"),action("返回项目总览","secondary-btn",()=>go(null)));
      ++readNumber;return;
    }
    if (refreshing) { pending=true;return; }
    const read=++readNumber, session=generation, id=projectId;
    refreshing=true;
    try {
      const projectsKey=(data.projects||[]).map(p=>p.id).join(",");
      const loadArchives=!id && viewer().manager && archiveKey!==projectsKey;
      const [next,archives]=await Promise.all([api(id ? planPath()+"/plan" : "/api/planning?date="+today()),
        loadArchives ? api("/api/planning/archives") : null]);
      if (!active || session!==generation || read!==readNumber) return;
      if (loadArchives) {archiveKey=projectsKey;archived=archives.projects;}
      const dataKey=id ? [project(id)?.title,project(id)?.owner,getData().cards.filter(c=>c.projectId===id).map(c=>[c.id,c.title,c.owner,c.stage,c.due]),
        getData().stages.map(s=>[s.id,s.name,s.role])]
        : (getData().projects || []).map(p=>[p.id,p.title,p.owner]);
      const nextSignature=JSON.stringify([today(),dataKey,next,archived]);
      snapshot=next;
      if (nextSignature!==signature) {
        signature=nextSignature;
        if (id) renderDetail();else renderOverview();
      } else if (id && tab==="today") daily?.refresh?.();
      if (afterOpen && id===afterOpen.projectId) {
        const intent=afterOpen;afterOpen=null;
        if (intent.daily) onDailyCoordinate(intent.daily);
        else if (intent.showCoordination) {
          const section=content.querySelector(".hub-coordination");
          const others=section?.querySelector(".hub-other-coordination");
          if (others) others.open=true;
          if (section) {section.tabIndex=-1;section.focus();section.scrollIntoView({block:"start"});}
        } else {
          const item=snapshot.items.find(i=>i.id===intent.itemId);
          if (item) handleCoordination(item);
        }
      }
    } catch(error) {
      if (!active || session!==generation || read!==readNumber) return;
      if (!snapshot || [401,403,404].includes(error.status)) {
        clearDialog();destroyDaily();snapshot=null;signature="";detailSlot=null;coordinationSlot=null;toolbar=null;list=null;
        const notice=empty(error.message);
        content.replaceChildren(notice,action("重新读取","secondary-btn",refresh));
      }
    } finally {
      if (session===generation) {
        refreshing=false;
        if (pending) { pending=false;void refresh(); }
      }
    }
  }

  function renderOverview() {
    if (!toolbar) {
      content.replaceChildren();
      const section=el("section","hub-index");
      toolbar=el("div","hub-index-toolbar");
      list=el("div","hub-projects");
      const controls=el("div","hub-index-search");
      const heading=el("h2","","项目列表");
      const input=el("input","hub-search");input.type="search";input.placeholder="搜索项目或负责人";input.value=search;input.setAttribute("aria-label","搜索项目或负责人");
      input.addEventListener("input",()=>{search=input.value;drawOverviewList();});
      controls.append(heading,input);section.append(controls,toolbar,list);
      content.append(section);
    }
    if (viewer().manager) {
      const inbox=coordinationSection(snapshot.myCoordination || [],true);
      const previous=content.querySelector(".hub-overview-inbox");
      inbox.classList.add("hub-overview-inbox");
      if (previous) previous.replaceWith(inbox); else content.prepend(inbox);
    }
    drawOverviewList();
    content.querySelector(".hub-archives")?.remove();
    if (viewer().manager && archived.length) {
      const box=el("details","hub-history hub-archives");
      box.append(el("summary","","历史项目（"+archived.length+"）"));
      const entries=el("div","hub-archive-links");
      for (const p of archived) entries.append(action(p.title+"　"+dateTime(p.archivedAt),"hub-link",()=>showArchive(p)));
      box.append(entries);content.append(box);
    }
  }

  function drawOverviewList() {
    const day=today(), summaries=new Map((snapshot?.projects||[]).map(s=>[s.projectId,s]));
    const all=(getData().projects || []).map(p=>({p,s:summaries.get(p.id)||{}}));
    const risk=s=>scheduleFlags(s,day).length>0;
    const needs=all.filter(({s})=>s.coordinationCount>0).length, risks=all.filter(({s})=>risk(s)).length;
    toolbar.replaceChildren();
    for (const [key,title,total] of [["all","全部",all.length],["help","需协调",needs],["risk","交期风险",risks]]) {
      const b=action("","hub-summary",()=>{
        filter=key;drawOverviewList();toolbar.querySelector('[data-filter="'+key+'"]')?.focus();
      });
      b.dataset.filter=key;b.setAttribute("aria-pressed",String(filter===key));
      b.setAttribute("aria-label",title+"，"+total+" 个项目");
      b.append(el("span","",title),el("strong","",String(total)));
      toolbar.append(b);
    }
    const query=search.trim().toLocaleLowerCase();
    const rows=all.filter(({p,s})=>(filter==="all" || (filter==="help" ? s.coordinationCount>0 : risk(s))) &&
      (!query || [p.title,p.owner].some(v=>String(v||"").toLocaleLowerCase().includes(query))));
    const rank=s=>s.coordinationCount ? 0 : risk(s) ? 1 : s.closedAt ? 3 : 2;
    rows.sort((a,b)=>rank(a.s)-rank(b.s) ||
      (a.s.nextItem?.due||a.s.agreedDue||"9999").localeCompare(b.s.nextItem?.due||b.s.agreedDue||"9999") || a.p.id-b.p.id);
    list.replaceChildren();
    if (!rows.length) {
      list.append(empty(!all.length ? "暂无可见项目。" : "没有符合条件的项目。"));
      if (all.length) list.append(action("查看全部项目","hub-link",()=>{search="";filter="all";content.querySelector(".hub-search").value="";drawOverviewList();}));
      return;
    }
    const table=el("table","hub-overview-table"), caption=el("caption","visually-hidden","项目与交付情况");
    const thead=el("thead"), header=el("tr");
    for (const text of ["项目名称",labels.owner,labels.next,labels.due,labels.attention]) {
      const th=el("th","",text);th.scope="col";header.append(th);
    }
    thead.append(header);const body=el("tbody");
    for (const {p,s} of rows) {
      const tr=el("tr");tr.dataset.project=String(p.id);
      const title=el("td","hub-project-name");
      title.append(action(p.title,"hub-project-link",()=>go(p.id)));
      const notes=[];
      if (s.doneCount || s.openCount) notes.push("待办 "+s.openCount+" 件，已完成 "+s.doneCount+" 件");
      if (notes.length) title.append(el("small","hub-overview-note",notes.join("　")));
      const owner=el("td","hub-cell-owner",p.owner||"未分配");
      owner.dataset.label=labels.owner;
      const next=el("td","hub-cell-next");next.dataset.label=labels.next;
      const fallbackCard=!s.closedAt && !s.nextItem && s.nextCard;
      if (fallbackCard) next.append(action(fallbackCard.title,"hub-link",()=>ui.openCard(fallbackCard.id)));
      else next.append(el("span","",s.nextItem?.title || (s.closedAt || s.doneCount || s.deliveredCardCount ? "—" : "待安排")));
      const nextDue=(s.nextItem || fallbackCard)?.due;
      const nextNote=[fallbackCard ? "工作卡" : "", nextDue ? dateLabel(nextDue) : ""].filter(Boolean);
      if (nextNote.length) next.append(el("small","hub-date",nextNote.join(" · ")));
      const due=el("td","hub-cell-due",dateLabel(s.agreedDue));due.dataset.label=labels.due;
      const status=el("td","hub-cell-attention");status.dataset.label=labels.attention;
      const flags=projectFlags(s,day);
      const badges=el("div","hub-badges");
      for (const [label,tone] of flags) {
        if (label==="需协调" && s.coordination) {
          const link=action(label+" "+s.coordinationCount+" 件","hub-badge hub-badge-"+tone,()=>{
            afterOpen={projectId:p.id,showCoordination:true};go(p.id,"plan");
          });
          link.setAttribute("aria-label","查看"+p.title+"的 "+s.coordinationCount+" 件待协调事项");
          badges.append(link);
        } else badges.append(badge(label,tone));
      }
      status.append(badges);
      for (const [,,reason] of flags) if (reason) status.append(el("small","hub-overview-note",reason));
      if (s.unfinishedCardCount && (s.closedAt || !s.openCount))
        status.append(el("small","hub-overview-note","未交付工作卡 "+s.unfinishedCardCount+" 张"));
      const daily=[];
      if (s.dailyReported) daily.push("今日已交日结 "+s.dailyReported+" 人");
      if (s.dailyNoWork) daily.push("无安排 "+s.dailyNoWork+" 人");
      if (!s.closedAt && s.dailyPending) daily.push("待提交 "+s.dailyPending+" 人");
      if (daily.length || !s.closedAt) status.append(el("small","hub-overview-note",daily.join("，") || "今日暂无日结"));
      tr.append(title,owner,next,due,status);body.append(tr);
    }
    table.append(caption,thead,body);list.append(table);
  }

  function renderDetail() {
    const p=project(projectId);
    const {plan,items}=snapshot;
    const canManage=mayManage();
    projectTitle.replaceChildren(el("h1","",p.title),el("span","hub-subtitle","负责人　"+(p.owner||"待分配")));
    if (!detailSlot) {
      content.replaceChildren();
      if (tab==="today") {
        coordinationSlot=el("div","hub-today-attention");dailySlot=el("section","hub-daily");
        detailSlot=el("div","hub-detail-overview");
        if (viewer().manager) content.append(coordinationSlot,detailSlot,dailySlot);
        else content.append(detailSlot,coordinationSlot,dailySlot);
      } else {
        detailSlot=el("div","hub-plan");content.append(detailSlot);
      }
    }
    if (tab==="today") {
      detailSlot.replaceChildren();
      const upcoming=sortedDeliverables(items).find(i=>i.state==="open");
      const card=!plan.closedAt && !upcoming && projectCards().unfinished[0];
      const summary=el("div","hub-next-strip");
      summary.append(el("span","hub-label",card?"下一张待交付工作卡":"下一项交付"),
        card ? action(card.title,"hub-link",()=>ui.openCard(card.id)) : el("strong","",upcoming?.title||(plan.closedAt?"项目已交付":"暂无待交付事项")));
      const due=(upcoming || card)?.due;
      if (due) summary.append(el("span","hub-date",dateLabel(due)));
      summary.append(action("查看总计划","hub-link",()=>go(projectId,"plan")));detailSlot.append(summary);
      const showCoordination=viewer().manager || openCoordination(items).length;
      coordinationSlot.replaceChildren(...(showCoordination ? [coordinationSection(items,viewer().manager)] : []));
      if (!daily && mountDaily) {
        const summaryHost=viewer().manager ? el("div","dw-project-summary") : null;
        if (summaryHost) content.prepend(summaryHost);
        daily=mountDaily(dailySlot,{
          summaryHost, coordinationCount:()=>snapshot?.plan.closedAt ? 0 : openCoordination(snapshot?.items||[])
            .filter(i=>(i.coordinationOwner || i.owner)===viewer().name).length,
          projectId,items:()=>snapshot?.items?.filter(i=>i.kind!=="coordination") || [],
          members:()=>memberNames(),onCoordinate:onDailyCoordinate,
          onChange:()=>{void refresh();}
        }) || {};
      } else if (daily) daily.refresh?.();
      return;
    }
    const expandedHistory=detailSlot.querySelector(".hub-history")?.open;
    const summary=el("section","hub-panel");
    const dateActions=el("div","hub-actions");
    if (canManage && !plan.closedAt) dateActions.append(action("编辑工期","secondary-btn",()=>editSchedule(plan)));
    if (plan.closedAt) dateActions.append(badge("已交付","green"));
    summary.append(head("项目工期",[dateActions]));
    const dates=el("dl","hub-facts");
    for (const [label,value] of [["开工日期",plan.startDate],["首次约定交付",plan.originalDue],["当前约定交付",plan.agreedDue],["最新预计交付",plan.forecastDue]]) {
      const entry=el("div");entry.append(el("dt","",label),el("dd","",dateLabel(value)));dates.append(entry);
    }
    summary.append(dates);
    const baseline=el("div","hub-plan-foot");
    if (plan.startDate && plan.agreedDue) {
      const days=(Date.parse(plan.agreedDue)-Date.parse(plan.startDate))/86400000+1;
      if (Number.isFinite(days) && days>=1) baseline.append(el("span","","工期 "+days+" 个自然日"));
    }
    if (plan.contractDays) baseline.append(el("span","","约定 "+plan.contractDays+" 个工作日"+(plan.calendar?"（"+plan.calendar+"）":"")));
    if (plan.closedAt) baseline.append(el("span","","确认交付于 "+dateTime(plan.closedAt)));
    if (baseline.childNodes.length) summary.append(baseline);

    const checklist=el("section","hub-panel hub-checklist");
    const entries=sortedDeliverables(items);
    const add=[];
    if (canManage && !plan.closedAt) add.push(action("＋ 新增交付事项","primary-btn",()=>editItem()));
    checklist.append(head("交付事项",add));
    const current=entries.filter(i=>i.state!=="cancelled"), done=current.filter(i=>i.state==="done").length;
    if (!entries.length) checklist.append(empty("还没有交付事项。"));
    else {
      const count=el("p","hub-item-count","待办 "+(current.length-done)+" 件　已完成 "+done+" 件");checklist.append(count);
      const group=el("ul","hub-item-list");
      const phases=new Map();
      for (const item of current) {
        const key=item.phase||"";
        if (!phases.has(key)) phases.set(key,[]);
        phases.get(key).push(item);
      }
      for (const [phase,phaseItems] of phases) {
        if (phase || phases.size>1) group.append(el("li","hub-phase",phase||"未分阶段"));
        for (const item of phaseItems) group.append(itemRow(item));
      }
      checklist.append(group);
      const cancelled=entries.filter(i=>i.state==="cancelled");
      if (cancelled.length) {
        const section=el("details","hub-cancelled");section.append(el("summary","","已取消（"+cancelled.length+"）"));
        const ul=el("ul","hub-item-list");for (const item of cancelled) ul.append(itemRow(item));section.append(ul);checklist.append(section);
      }
    }
    const memberSec=el("section","hub-panel");
    memberSec.append(head("项目成员",canManage && !plan.closedAt ? [action("管理成员","secondary-btn",()=>editMembers(plan))] : []));
    const names=memberNames();
    const members=el("div","hub-members");
    for (const name of names) {
      const tag=el("span","hub-member");
      tag.append(el("span","hub-avatar",Array.from(name)[0]),el("span","",name));
      if (p.owner===name) tag.append(el("small","","负责人"));
      members.append(tag);
    }
    memberSec.append(members);
    const history=el("details","hub-history");history.open=!!expandedHistory;
    const logs=snapshot.history||[];
    history.append(el("summary","","计划与事项记录（"+logs.length+"）"));
    if (!logs.length) history.append(empty("暂无变更记录。"));
    const timeline=el("ul","hub-history-list");
    for (const rec of logs) {
      const li=el("li");
      li.append(el("span","hub-date",dateTime(rec.at)),el("strong","",rec.actor || "系统"),
        el("span","",rec.action+(rec.snapshot?.title?"　"+rec.snapshot.title:"")));
      if (rec.reason) li.append(el("p","",rec.reason));
      if (rec.snapshot) li.append(historySnapshot(rec));
      timeline.append(li);
    }
    history.append(timeline);
    const coordination=coordinationSection(items,true);
    if (viewer().manager) detailSlot.replaceChildren(coordination,summary,checklist,memberSec,history);
    else detailSlot.replaceChildren(summary,checklist,coordination,memberSec,history);
    if (canManage) detailSlot.append(projectCloseControls(plan,items,current));
  }

  function projectCards() {
    const doneStages=new Set(getData().stages.filter(stage=>stage.role==="done").map(stage=>stage.id));
    const cards=getData().cards.filter(card=>card.projectId===projectId);
    const unfinished=cards.filter(card=>!doneStages.has(card.stage)).sort((a,b)=>
      (a.due||"9999").localeCompare(b.due||"9999") || a.id-b.id);
    return {unfinished,delivered:cards.length-unfinished.length};
  }

  function projectCloseControls(plan,items,current) {
    const footer=el("div","hub-close-project");
    const complete=action(plan.closedAt?"重新打开项目":"确认项目已交付","secondary-btn",()=>confirmProject(plan));
    const stages=new Map(getData().stages.map(stage=>[stage.id,stage]));
    const {unfinished,delivered}=projectCards();
    const outstanding=openCoordination(items).length;
    const status=[];
    if (!plan.closedAt) {
      if (!current.length && !delivered && !unfinished.length) status.push("至少交付一张工作卡或完成一项交付事项");
      else if (current.some(item=>item.state!=="done")) status.push("完成剩余交付事项");
      if (outstanding) status.push("办结待协调事项");
    }
    complete.disabled=!plan.closedAt && (status.length>0 || unfinished.length>0);
    if (status.length) footer.append(el("p","hub-form-note","请先"+status.join("、")+"。"));
    if (unfinished.length) {
      const details=el("details","hub-close-blockers");
      details.append(el("summary","","未交付工作卡（"+unfinished.length+"）"));
      const list=el("ul");
      for (const card of unfinished) {
        const entry=el("li");
        entry.append(action("#"+card.id+" "+card.title,"hub-link",()=>ui.openCard(card.id)),
          el("span","hub-form-note",stages.get(card.stage)?.name || ""));
        list.append(entry);
      }
      details.append(list);footer.append(details);
    }
    footer.append(complete);
    return footer;
  }

  function memberNames() {
    const p=project(projectId);
    const explicit=snapshot?.plan?.members || [];
    const cardOwners=(getData()?.cards || []).filter(c=>c.projectId===projectId).map(c=>c.owner);
    const itemOwners=snapshot?.items.filter(i=>i.kind==="delivery" && i.state!=="cancelled").map(i=>i.owner)||[];
    return [...new Set([p?.owner,...explicit,...cardOwners,...itemOwners].filter(Boolean))];
  }

  function sortedDeliverables(items) {
    const order={open:0,done:1,cancelled:2};
    return items.filter(i=>i.kind!=="coordination").sort((a,b)=>
      order[a.state]-order[b.state] || (a.due||"9999").localeCompare(b.due||"9999") || a.id-b.id);
  }

  function openCoordination(items) {
    return items.filter(i=>i.help && i.state!=="cancelled").sort((a,b)=>
      (a.followUpBy||a.due||"9999").localeCompare(b.followUpBy||b.due||"9999") || a.id-b.id);
  }

  function historySnapshot(rec) {
    const s=rec.snapshot;
    const view=el("details","hub-event-snapshot");view.append(el("summary","","查看当时的记录"));
    const fields=rec.itemId
      ? [["事项名称",s.title],["阶段",s.phase],["负责人",s.owner],["约定日期",s.due],["完成条件",s.criteria],
         ["当时状态",{done:"已完成",open:"待办",cancelled:"已取消"}[s.state]],["跟进说明",s.note],["协调内容",s.help],["协调跟进人",s.help && (s.coordinationOwner || s.owner)],["最晚答复",s.followUpBy]]
      : [["开工日期",s.startDate],["首次约定",s.originalDue],["当时约定",s.agreedDue],["当时预计",s.forecastDue],
        ["额外成员",s.members?.join("、")],["约定工作日",s.contractDays],["适用日历",s.calendar],["确认交付",dateTime(s.closedAt)]];
    const data=el("dl");
    for (const [label,value] of fields) if (value) {
      const line=el("div");line.append(el("dt","",label),el("dd","",value));data.append(line);
    }
    view.append(data);return view;
  }

  function itemRow(item) {
    const li=el("li","hub-item hub-item-"+item.state);
    li.dataset.itemId=String(item.id);
    const mutable=!snapshot.plan.closedAt && (mayManage() || viewer().name===item.owner);
    const check=el("input","hub-check");check.type="checkbox";check.checked=item.state==="done";
    check.setAttribute("aria-label",item.title+"，"+(check.checked?"已完成":"未完成"));
    check.disabled=!mutable || !!item.cardId || item.state==="cancelled";
    check.title=item.cardId?"完成状态随工作卡的交付记录同步":item.state==="done"?"重新打开事项":"标记完成";
    check.addEventListener("change",async ()=>{
      check.checked=item.state==="done";
      if (item.state==="done") { stateReason(item,"open","重新打开事项");return; }
      const session=generation;
      check.disabled=true;
      try {
        await api(itemPath(item),"PATCH",{version:item.version,state:"done"});
        if (session!==generation) return;
        showToast?.("已勾选完成");await refresh();
      } catch(error) {
        if (session===generation) {showToast?.(error.message,true);await refresh();}
      } finally { if (check.isConnected) check.disabled=false; }
    });
    const text=el("div","hub-item-copy"), title=el("div","hub-item-title");
    title.append(el("strong","",item.title));
    if (item.state==="done") title.append(badge("已完成","green"));
    else if (item.state==="open" && item.due && item.due<today()) title.append(badge("已逾期","red"));
    else if (item.state==="open" && item.due===today()) title.append(badge("今日到期","amber"));
    if (item.help && item.state!=="cancelled") title.append(badge("需协调","amber"));
    text.append(title);
    if (item.criteria) text.append(el("p","hub-criteria","完成条件　"+item.criteria));
    if (item.note) text.append(el("p","hub-criteria","跟进　"+item.note));
    const meta=el("div","hub-item-meta");meta.append(el("span","",item.owner || "未分配"),el("span","",dateLabel(item.due)+"到期"));
    if (item.cardId) {
      const card=getData().cards.find(c=>c.id===item.cardId);
      if (card) {
        const label="工作卡 #"+item.cardId+(card.title===item.title ? "" : "　"+card.title);
        meta.append(action(label,"hub-link",()=>ui.openCard(item.cardId)));
      }
      else meta.append(el("span","","关联工作卡 #"+item.cardId));
    }
    text.append(meta);
    const actions=el("div","hub-item-actions");
    if (!snapshot.plan.closedAt && item.state==="open" && !item.help && viewer().name) {
      actions.append(action(viewer().manager?"登记跟进事项":"请协调","hub-link",()=>onDailyCoordinate({deliveryItemId:item.id,cardId:item.cardId})));
    }
    if (mayManage() && !snapshot.plan.closedAt) {
      if (item.state==="open") actions.append(action("编辑","hub-link",()=>editItem(item)));
      if (item.state==="cancelled") actions.append(action("恢复","hub-link",()=>stateReason(item,"open","恢复事项")));
    } else if (mutable && item.state==="open") {
      actions.append(action("记跟进","hub-link",()=>editNote(item)));
    }
    const target=el("label","hub-check-target");
    target.append(check);li.append(target,text,actions);return li;
  }

  function coordinationSection(items,allowCreate) {
    const sec=el("section","hub-panel hub-coordination");
    const manager=viewer().manager, overview=!projectId;
    const open=overview ? items : snapshot.plan.closedAt ? [] : openCoordination(items);
    const heading=manager ? "待我协调" : "待协调事项";
    sec.setAttribute("aria-label",heading);
    const actions=[];
    if (overview) {
      const projects=(snapshot.projects || []).filter(s=>!s.closedAt && project(s.projectId));
      if (projects.length) actions.push(action("登记跟进事项","secondary-btn",()=>chooseFollowUpProject(projects)));
    } else if (allowCreate && viewer().name && !snapshot.plan.closedAt) {
      actions.push(action(manager?"登记跟进事项":"请协调","secondary-btn",()=>askHelp()));
    }
    sec.append(head(heading,actions));
    const mine=manager && !overview ? open.filter(i=>(i.coordinationOwner || i.owner)===viewer().name) : open;
    const visible=overview ? mine.slice(0,2) : mine;
    for (const item of visible) sec.append(coordinationRow(item,overview));
    if (mine.length>visible.length) {
      const more=el("details","hub-more-coordination");
      more.open=!!root.querySelector(".hub-more-coordination[open]");
      more.append(el("summary","","更多待我协调（"+(mine.length-visible.length)+"）"));
      for (const item of mine.slice(visible.length)) more.append(coordinationRow(item,true));
      sec.append(more);
    }
    if (!mine.length) sec.append(empty(manager?"暂无需要你跟进的事项。":"暂无待协调事项。"));
    if (open.length>mine.length) {
      const group=el("details","hub-cancelled hub-other-coordination");
      group.open=!!root.querySelector(".hub-other-coordination[open]");
      group.append(el("summary","","其他人跟进（"+(open.length-mine.length)+"）"));
      for (const item of open) if ((item.coordinationOwner || item.owner)!==viewer().name) group.append(coordinationRow(item,false));
      sec.append(group);
    }
    return sec;
  }

  function coordinationRow(item,overview) {
    const row=el("div","hub-coordination-row");row.dataset.coordinationId=String(item.id);
    const copy=el("div","hub-coordination-copy");
    const meta=overview ? [project(item.projectId)?.title] : ["跟进人 "+(item.coordinationOwner || item.owner || "待指派")];
    const due=item.followUpBy || item.due;
    if (due) meta.push("最晚答复 "+dateLabel(due));
    copy.append(el("strong","",item.title),el("p","",item.help),el("small","hub-date",meta.filter(Boolean).join("　")));
    row.append(copy,action("查看协调","hub-link",()=>{
      if (overview) {afterOpen={projectId:item.projectId,itemId:item.id};go(item.projectId,"plan");}
      else handleCoordination(item);
    }));
    return row;
  }

  function chooseFollowUpProject(projects) {
    if (projects.length===1) {coordinate({projectId:projects[0].projectId});return;}
    const f=modal("选择跟进项目");
    const choices=projects.map(s=>[String(s.projectId),project(s.projectId).title]);
    const select=f.field("所属项目","projectId",{required:true,options:[["","请选择项目"],...choices]});
    const next=el("button","primary-btn","下一步");next.type="submit";
    f.foot.append(action("取消","secondary-btn",clearDialog),next);
    f.form.addEventListener("submit",event=>{
      event.preventDefault();if (!f.form.reportValidity()) return;
      clearDialog();coordinate({projectId:Number(select.value)});
    });
    select.focus();
  }

  function modal(title) {
    clearDialog();
    const dialog=el("dialog","work-dialog hub-dialog");
    dialog.setAttribute("aria-label",title);
    const form=el("form","hub-form"), header=el("div","hub-dialog-head");
    header.append(el("h2","",title),action("关闭","hub-link",clearDialog));
    const body=el("div","hub-dialog-body"), error=el("p","hub-error");error.hidden=true;
    error.setAttribute("role","alert");
    const foot=el("div","hub-dialog-foot");
    form.append(header,body,error,foot);dialog.append(form);document.body.append(dialog);
    activeDialog=dialog;
    dialog.addEventListener("close",()=>{if (activeDialog===dialog) activeDialog=null;dialog.remove();});
    dialog.showModal();
    function field(label,name,options={}) {
      const wrap=el("label","hub-field"), txt=el("span","",label);
      let input;
      if (options.options) {
        input=el("select");
        for (const [value,title] of options.options) input.append(new Option(title,value));
      } else if (options.type==="textarea") { input=el("textarea");input.rows=options.rows||3; }
      else { input=el("input");input.type=options.type||"text"; }
      input.name=name;input.value=options.value??"";input.required=!!options.required;
      if (options.readOnly) input.readOnly=true;
      if (options.maxLength) input.maxLength=options.maxLength;
      if (options.placeholder) input.placeholder=options.placeholder;
      if (options.min!==undefined) input.min=options.min;
      if (options.max!==undefined) input.max=options.max;
      wrap.append(txt,input);body.append(wrap);
      if (options.names) {
        const choices=el("datalist");choices.id="hub-member-options-"+name;
        for (const n of options.names) choices.append(new Option(n,n));
        input.setAttribute("list",choices.id);body.append(choices);
      }
      return input;
    }
    function onSave(label,run,success) {
      const cancel=action("取消","secondary-btn",clearDialog);
      const save=el("button","primary-btn",label);save.type="submit";
      foot.append(cancel,save);
      let busy=false;
      form.addEventListener("submit",async event=>{
        event.preventDefault();if (busy || !form.reportValidity()) return;
        busy=true;save.disabled=true;error.hidden=true;error.replaceChildren();
        const currentSession=generation;
        try {
          await run();
          if (currentSession!==generation || activeDialog!==dialog) return;
          clearDialog();showToast?.(success);await refresh();
          const refreshBoard=ui.refreshBoard||ui.refresh;
          if (refreshBoard) void refreshBoard();
        } catch(err) {
          if (currentSession!==generation || activeDialog!==dialog) return;
          error.hidden=false;error.textContent=err.message;
          if ([403,404,409].includes(err.status)) {
            error.append(document.createTextNode("　"),action("查看最新记录","hub-link",()=>{clearDialog();void refresh();}));
          }
        } finally {busy=false;save.disabled=false;}
      });
    }
    return {body,foot,form,field,onSave,dialog};
  }

  function editSchedule(plan) {
    const f=modal("编辑项目工期");
    const start=f.field("开工日期","startDate",{type:"date",value:plan.startDate});
    const agreed=f.field("当前约定交付日","agreedDue",{type:"date",value:plan.agreedDue,readOnly:!!plan.agreedDue&&!viewer().manager});
    const forecast=f.field("最新预计交付日","forecastDue",{type:"date",value:plan.forecastDue});
    const days=f.field("约定工作日数（选填）","contractDays",{type:"number",min:1,max:36500,value:plan.contractDays});
    const calendar=f.field("适用工作日历（选填）","calendar",{value:plan.calendar,maxLength:150,placeholder:"例如：学校校历"});
    const reason=f.field("改期依据或说明","reason",{type:"textarea",maxLength:1000});
    agreed.addEventListener("change",()=>{reason.required=!!plan.agreedDue && agreed.value!==plan.agreedDue;});
    f.onSave("保存工期",()=>api(planPath()+"/plan","PATCH",{version:plan.version,startDate:start.value,agreedDue:agreed.value,
      forecastDue:forecast.value,contractDays:days.value?Number(days.value):null,calendar:calendar.value.trim(),reason:reason.value.trim()}),"工期已保存");
    start.focus();
  }

  function editMembers(plan) {
    const f=modal("管理项目成员");
    const input=f.field("额外参加项目的成员账号","members",{type:"textarea",rows:4,value:(plan.members||[]).join("\n"),placeholder:"每行一个登录账号"});
    f.body.append(el("p","hub-form-note","项目负责人、工作卡或交付事项的负责人可以查看本项目。这里维护其他参加项目的人员。"));
    f.onSave("保存成员",()=>api(planPath()+"/plan","PATCH",{version:plan.version,members:[...new Set(input.value.split(/[,，、\n]/).map(x=>x.trim()).filter(Boolean))]}),"项目成员已更新");
    input.focus();
  }

  function editItem(item=null) {
    const f=modal(item?"编辑交付事项":"新增交付事项"), id=requestId();
    const claimed=new Set(snapshot.items.filter(i=>i.id!==item?.id && i.state!=="cancelled" && i.cardId).map(i=>i.cardId));
    const cards=getData().cards.filter(c=>c.projectId===projectId && !claimed.has(c.id));
    const card=f.field("选择已有工作卡","cardId",{value:item?.cardId||"",options:[["","手工事项（培训、部署、交接等）"],...cards.map(c=>[c.id,"#"+c.id+"　"+c.title])]});
    if (cards.length) {
      f.body.append(el("p","hub-form-note","从工作卡带入名称、负责人和验收标准，交付状态随卡片同步。"));
    } else if (!item?.cardId) {
      card.parentElement.hidden=true;
    }
    const title=f.field("事项名称","title",{required:true,maxLength:200,value:item?.title,placeholder:"例如：完成一个班的成绩试导入"});
    const phase=f.field("所属阶段（选填）","phase",{maxLength:80,value:item?.phase,placeholder:"例如：成绩导入联调"});
    const criteria=f.field("完成条件","criteria",{type:"textarea",required:true,maxLength:1500,value:item?.criteria,placeholder:"达到什么结果才可以勾选？"});
    const owner=f.field("事项负责人","owner",{required:true,maxLength:80,value:item?.owner||project(projectId).owner,names:memberNames()});
    owner.parentElement.append(el("small","hub-form-note","此账号将获得本项目的查看权限。"));
    const due=f.field("约定日期","due",{type:"date",required:true,value:item?.due});
    const defaultOwner=project(projectId).owner||"";
    let suggestedOwner=defaultOwner, suggestedTitle="", suggestedCriteria="";
    card.addEventListener("change",()=>{
      const selected=cards.find(c=>String(c.id)===card.value);
      const acceptance=selected?.requirementDoc?.acceptance?.trim()||"";
      const nextCriteria=acceptance.length<=criteria.maxLength ? acceptance : "按关联工作卡中的验收标准核对。";
      if (!title.value.trim() || title.value===suggestedTitle) title.value=selected?.title||"";
      if (!criteria.value.trim() || criteria.value===suggestedCriteria) criteria.value=nextCriteria;
      if (!owner.value.trim() || (!item && owner.value===suggestedOwner)) owner.value=selected?.owner||defaultOwner;
      suggestedTitle=selected?.title||"";
      suggestedCriteria=nextCriteria;
      suggestedOwner=selected?.owner||defaultOwner;
    });
    const note=f.field("跟进说明（选填）","note",{type:"textarea",maxLength:1600,value:item?.note});
    const reason=item ? f.field("变更说明","reason",{type:"textarea",maxLength:1000}) : null;
    if (reason) {
      const requireReason=()=>{reason.required=due.value!==item.due || (!!item.cardId && Number(card.value)!==item.cardId);};
      due.addEventListener("change",requireReason);card.addEventListener("change",requireReason);
    }
    if (item) f.foot.append(action("取消此事项","danger-btn",()=>stateReason(item,"cancelled","取消交付事项")));
    f.onSave(item?"保存事项":"新增事项",()=> {
      const fields={title:title.value.trim(),phase:phase.value.trim(),criteria:criteria.value.trim(),owner:owner.value.trim(),due:due.value,
        cardId:card.value?Number(card.value):null,note:note.value.trim()};
      return api(itemPath(item),item?"PATCH":"POST",item?{...fields,version:item.version,reason:reason.value.trim()}:{...fields,requestId:id});
    },item?"交付事项已更新":"已新增交付事项");
    (!item && cards.length ? card : title).focus();
  }

  function editNote(item) {
    const f=modal("更新事项跟进");
    f.body.append(el("strong","",item.title));
    const note=f.field("已完成部分或下一步","note",{type:"textarea",maxLength:1600,value:item.note});
    f.onSave("保存跟进",()=>api(itemPath(item),"PATCH",{version:item.version,note:note.value.trim()}),"已更新跟进说明");
    note.focus();
  }

  function stateReason(item,state,title) {
    const f=modal(title);f.body.append(el("strong","",item.title));
    const reason=f.field("原因","reason",{type:"textarea",required:true,maxLength:1000});
    f.onSave("确认",()=>api(itemPath(item),"PATCH",{version:item.version,state,reason:reason.value.trim()}),"事项状态已更新");
    reason.focus();
  }

  function confirmProject(plan) {
    const closed=!plan.closedAt,f=modal(closed?"确认项目已交付":"重新打开项目");
    f.body.append(el("p","hub-form-note",closed?"请核对本期事项的验收与交接记录，确认项目交付。":"重新打开后可继续修改交付事项。"));
    const reason=f.field(closed?"验收及交接依据":"重开原因","reason",{type:"textarea",required:true,maxLength:1000});
    f.onSave("确认",()=>api(planPath()+"/plan","PATCH",{version:plan.version,closed,reason:reason.value.trim()}),closed?"项目已交付":"项目已重新打开");
    reason.focus();
  }

  function coordinate(payload) {
    if (!payload?.projectId) return;
    if (active && projectId===Number(payload.projectId) && snapshot) onDailyCoordinate(payload);
    else {afterOpen={projectId:Number(payload.projectId),daily:payload};go(Number(payload.projectId),"today");}
  }

  function onDailyCoordinate(payload) {
    const items=snapshot.items;
    const card=getData().cards.find(c=>c.projectId===projectId && c.id===Number(payload.cardId));
    const delivery=items.find(i=>i.kind==="delivery" && i.state!=="cancelled" && (
      i.id===Number(payload.deliveryItemId) || card && i.cardId===card.id));
    const cardId=card?.id || delivery?.cardId;
    const dailySource=!cardId && !delivery && !payload.cardId && !payload.deliveryItemId && payload.itemId && payload.owner && payload.date
      ? {itemId:payload.itemId,owner:payload.owner,date:payload.date} : null;
    const sameDayItem=i=>dailySource && i.dailySource?.itemId===dailySource.itemId &&
      i.dailySource.owner===dailySource.owner && i.dailySource.date===dailySource.date;
    const current=openCoordination(items).find(i=>i.id===delivery?.id ||
      cardId && (i.cardId===cardId || i.coordinationCardId===cardId) || sameDayItem(i));
    if (current) {handleCoordination(current);return;}
    const preset={...payload,cardId,dailySource};
    const previousIds=new Set(dailySource ? items.filter(sameDayItem).map(i=>i.id) : []);
    const history=(payload.showHistory || dailySource) && snapshot.history.find(change=>(change.action==="办结协调" ||
      (change.action==="完成事项" && change.snapshot?.kind==="coordination")) &&
      (change.itemId===delivery?.id || previousIds.has(change.itemId) ||
        cardId && (change.snapshot?.cardId===cardId || change.snapshot?.coordinationCardId===cardId)));
    if (history) {
      const f=modal("协调记录");
      f.body.append(el("h3","",card?.title || history.snapshot.title),
        el("p","hub-form-note","已办结 · "+history.actor+" · "+dateTime(history.at)),
        el("p","hub-coordination-detail",history.reason));
      if (!snapshot.plan.closedAt && !payload.readOnly) f.foot.append(action("再次发起协调","primary-btn",()=>askHelp(delivery?.state==="open"?delivery:null,preset)));
      f.foot.append(action("关闭","secondary-btn",clearDialog));
      return;
    }
    if (payload.readOnly) {showToast?.("这张工作卡暂无协调记录。");return;}
    if (snapshot.plan.closedAt) {showToast?.("项目已交付，请先重新打开项目。",true);return;}
    askHelp(delivery?.state==="open"?delivery:null,preset);
  }

  function askHelp(item=null,preset={}) {
    const account=viewer();
    const f=modal(account.manager?"登记跟进事项":"请协调"), id=requestId();
    if (item) f.body.append(el("p","hub-form-note","关联交付　"+item.title));
    const title=item?null:f.field(account.manager?"跟进事项名称":"协调事项名称","title",{
      required:true,maxLength:200,value:preset.title||"",placeholder:"例如：向学校索取成绩模板"
    });
    const help=f.field(account.manager?"跟进内容":"需要协调什么，影响哪项交付？","help",{
      type:"textarea",required:true,maxLength:1000,value:[...new Set([preset.reason,preset.next].filter(Boolean))].join("\n"),
      placeholder:account.manager?"例如：周五联系学校教务处确认正式模板，再交给开发联调。":"例如：成绩导入缺少正式模板，需要联系学校教务处。"
    });
    const managers=snapshot.coordinationManagers||[];
    const selected=account.manager&&managers.includes(account.name)?account.name:managers.length===1?managers[0]:"";
    const owner=f.field(account.manager?"跟进人":"请谁协调","coordinationOwner",{
      required:true,value:selected,options:[["","请选择跟进人"],...managers.map(name=>[name,name])]
    });
    const due=f.field("最晚答复日","followUpBy",{type:"date",required:true,value:item?.due||today()});
    f.onSave(account.manager?"登记跟进":"提交协调",()=>{
      const fields={help:help.value.trim(),followUpBy:due.value,coordinationOwner:owner.value};
      if (item) return api(itemPath(item),"PATCH",{version:item.version,...fields});
      return api(itemPath(null),"POST",{...fields,requestId:id,kind:"coordination",
        ...(preset.cardId?{coordinationCardId:preset.cardId}:{}),...(preset.dailySource?{dailySource:preset.dailySource}:{}),
        title:title.value.trim(),owner:owner.value,due:due.value});
    },account.manager?"已登记跟进事项":"已提交协调请求");
    if (!managers.length) {
      owner.disabled=true;
      owner.parentElement.append(el("small","hub-form-note","尚未配置老板账号，暂时无法指定跟进人。"));
      f.foot.querySelector('button[type="submit"]').disabled=true;
    }
    (title||help).focus();
  }

  function handleCoordination(item) {
    const f=modal("协调事项");
    const owner=item.coordinationOwner||item.owner;
    f.body.append(el("h3","",item.title),el("p","hub-coordination-detail",item.help),
      el("p","hub-form-note","跟进人 "+owner+"　最晚答复 "+dateLabel(item.followUpBy||item.due)));
    if (item.state==="cancelled" || !item.help || snapshot.plan.closedAt || (!mayManage() && owner!==viewer().name)) {
      f.foot.append(action("关闭","secondary-btn",clearDialog));return;
    }
    const reason=f.field("沟通结论","reason",{type:"textarea",required:true,maxLength:1000,placeholder:"收到什么答复，后续怎么处理？"});
    f.onSave("办结协调",()=>api(itemPath(item),"PATCH",item.kind==="coordination"
      ? {version:item.version,state:"done",reason:reason.value.trim()}
      : {version:item.version,help:"",reason:reason.value.trim()}),"协调已办结");
  }

  async function showArchive(project) {
    if (!viewer().manager) return;
    const f=modal("历史项目");
    f.body.append(el("h3","",project.title),empty("正在读取留档…"));
    f.foot.append(action("关闭","secondary-btn",clearDialog));
    try {
      const stored=await api("/api/planning/archives/"+project.projectId);
      if (activeDialog!==f.dialog || !viewer().manager) return;
      f.body.replaceChildren(el("h3","",project.title),el("p","hub-form-note","留档于 "+dateTime(project.archivedAt)));
      const {plan}=stored;
      const schedule=el("dl","hub-facts");
      for (const [name,value] of [["开工日期",plan.startDate],["原约定交付",plan.originalDue],["当前约定交付",plan.agreedDue],["最后预计交付",plan.forecastDue]]) {
        const entry=el("div");entry.append(el("dt","",name),el("dd","",dateLabel(value)));schedule.append(entry);
      }
      f.body.append(schedule,el("h3","","交付与协调事项"));
      if (!stored.items.length) f.body.append(empty("没有留档事项。"));
      for (const i of stored.items) {
        const part=el("article","hub-archive-entry");
        const state={done:"已完成",cancelled:"已取消",open:"待办"}[i.state]||i.state;
        part.append(el("strong","",i.title+"　"+state),el("p","hub-form-note",i.owner+"　"+dateLabel(i.due)));
        for (const value of [i.criteria,i.note,i.help]) if (value) part.append(el("p","hub-criteria",value));
        f.body.append(part);
      }
      const days=el("details","hub-history");
      const records=stored.dailyRecords||[];
      days.append(el("summary","","每日记录（"+records.length+"）"));
      const results={done:"已完成",pending:"待填",partial:"部分完成",unmet:"未完成",cancelled:"取消",deferred:"改期"};
      const states={draft:"草稿",planned:"计划已提交",closed:"已交日结",none:"无安排"};
      for (const r of records) {
        const row=el("section","hub-archive-entry");
        row.append(el("strong","",r.workDate+"　"+r.owner+"　"+(states[r.state]||r.state)));
        for (const i of r.items||[]) {
          row.append(el("p","hub-criteria",(i.kind==="extra"?"计划外　":"")+i.title+"　"+(results[i.result]||"")));
          if (i.reason || i.next) row.append(el("p","hub-form-note",[i.reason,i.next].filter(Boolean).join("　")));
        }
        days.append(row);
      }
      const history=el("details","hub-history");
      history.append(el("summary","","计划与事项记录（"+stored.history.length+"）"));
      for (const rec of stored.history) {
        history.append(el("p","hub-criteria",[dateTime(rec.at),rec.actor,rec.action,rec.reason].filter(Boolean).join("　")));
        if (rec.snapshot) history.append(historySnapshot(rec));
      }
      f.body.append(days,history);
    } catch(error) {
      if (activeDialog===f.dialog) f.body.replaceChildren(empty(error.message));
    }
  }

  return {show,refresh,hide,coordinate};
}
