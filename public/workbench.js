import { createProjectHub } from "./project-hub.js";
import { mountDailyWork } from "./daily-work.js";

function currentRoute() {
  const params = new URLSearchParams(location.search);
  const rawId = params.get("project");
  const id = /^[1-9]\d*$/.test(rawId || "") && Number.isSafeInteger(Number(rawId)) ? Number(rawId) : null;
  switch (params.get("view")) {
    case "mine": return {view:"mine"};
    case "columns": return {view:"columns",projectId:id || (rawId === "independent" ? rawId : null)};
    case "project": if (id) return {view:"project",projectId:id,tab:params.get("tab") === "plan" ? "plan" : "today"}; break;
  }
  return {view:"projects"};
}

function routeUrl(route) {
  const url = new URL(location.href);
  url.searchParams.delete("view"); url.searchParams.delete("project"); url.searchParams.delete("tab");
  url.searchParams.set("view",route.view);
  if (route.projectId) url.searchParams.set("project",String(route.projectId));
  if (route.tab === "plan") url.searchParams.set("tab","plan");
  url.hash = "";
  return url;
}

export function createWorkbench({getData,api,refresh,showToast,openProjectDocument,openCard,createProject,renderWorkflow}) {
  const byId = id => document.getElementById(id);
  const hubRoot = byId("project-hub");
  const mineRoot = byId("personal-daily");
  const nav = document.querySelector(".workspace-nav");
  let route = visibleRoute(), mounted = "", currentIdentity = "", mine = null, visibleScope = "";
  const mountDaily = (host, options) => mountDailyWork(host, {
    api, getData, viewer:() => getData().viewer, projects:() => getData().projects, cards:() => getData().cards,
    ...options
  });
  const hub = createProjectHub({root:hubRoot,getData,api,refresh,showToast,openProjectDocument,
    openCard,createProject,navigate,mountDaily});

  function visibleRoute() {
    const viewer = getData()?.viewer;
    if (!new URLSearchParams(location.search).has("view") && viewer?.name && !viewer.manager) return {view:"mine"};
    const requested = currentRoute();
    if (requested.view !== "mine") return requested;
    if (viewer && !viewer.manager) return requested;
    const overview = {view:"projects"};
    if (viewer?.manager) history.replaceState(null,"",routeUrl(overview));
    return overview;
  }
  function chrome() {
    const top = route.view === "project" ? "projects" : route.view;
    for (const link of nav.querySelectorAll("a[data-page]")) {
      if (link.dataset.page === "mine") link.hidden = getData()?.viewer.manager !== false;
      if (link.dataset.page === "columns") link.href = routeUrl(columnsRoute()).href;
      if (link.dataset.page === top) link.setAttribute("aria-current","page");
      else link.removeAttribute("aria-current");
    }
    hubRoot.hidden = top !== "projects";
    byId("personal-work").hidden = top !== "mine";
    byId("workflow-view").hidden = top !== "columns";
    const selected = getData()?.projects.find(p => p.id === route.projectId);
    const title = route.view === "project" ? selected?.title || "项目详情" :
      {columns:"流程看板",mine:"我的工作",projects:"项目总览"}[route.view];
    document.title = title + " · 流序研发看板";
  }
  function unmount() {
    if (mounted.startsWith("project")) hub.hide();
    mine?.destroy(); mine = null;
    mineRoot.replaceChildren();
    mounted = "";
  }
  function sync({poll=false} = {}) {
    const data = getData();
    route = visibleRoute();
    if (!data) {chrome();return;}
    const identity = JSON.stringify([data.viewer.name,data.viewer.manager,data.viewer.demoIdentity]);
    const scope = JSON.stringify(data.projects.map(p => p.id));
    if (identity !== currentIdentity || (route.view === "mine" && visibleScope !== scope)) unmount();
    currentIdentity = identity; visibleScope = scope;
    if (typeof route.projectId === "number" && !data.projects.some(p => p.id === route.projectId)) {
      route = {view:route.view === "columns" ? "columns" : "projects"};
      history.replaceState(null,"",routeUrl(route));
    }
    const key = [route.view,route.projectId || "",route.tab || ""].join("/");
    chrome();
    if (key !== mounted) {
      unmount(); mounted = key;
      if (route.view === "projects" || route.view === "project") {
        hub.show({projectId:route.projectId || null,tab:route.tab || "today"});
      } else if (route.view === "mine") {
        if (data.viewer.name) mine = mountDaily(mineRoot,{onCoordinate:payload => hub.coordinate(payload),
          onChange:() => refresh()});
        else mineRoot.textContent = "请使用团队成员账号登录后查看工作。";
      } else {
        renderWorkflow();
      }
    } else if (poll) {
      if (route.view === "mine") mine?.refresh?.();
      else if (route.view !== "columns") hub.refresh();
    }
  }
  function navigate(next) {
    const url = routeUrl(next);
    if (location.href !== url.href) history.pushState(null,"",url);
    sync();
  }
  function columnsRoute() {
    return {view:"columns",projectId:route.view==="project"||route.view==="columns" ? route.projectId : null};
  }
  nav.addEventListener("click",event => {
    const link = event.target.closest("a[data-page]");
    if (!link || event.defaultPrevented || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault(); navigate(link.dataset.page==="columns" ? columnsRoute() : {view:link.dataset.page});
  });
  window.addEventListener("popstate",() => {
    const dialog = byId("dialog"); if (dialog.open) dialog.close();
    sync();
  });
  chrome();
  return {sync,navigate,coordinate:payload => hub.coordinate(payload),route:() => route,openedProject(id) {
    if (route.view === "columns") navigate({view:"columns",projectId:id || null});
    else navigate(id ? {view:"project",projectId:id,tab:"today"} : {view:"projects"});
  }};
}
