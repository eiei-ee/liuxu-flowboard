const scopeLabels = {missing:"范围待确认",confirmed:"范围已确认",stale:"范围已改，待重新确认"};
const acceptanceLabels = {missing:"待登记验收",passed:"客户验收通过",returned:"客户要求修改",stale:"待重新验收"};
const resultLabels = {confirmed:"范围已确认",passed:"验收通过",returned:"验收退回"};

export function createCustomerRecords(ui) {
  const {getData,node,button,field,input,area,select,saveButton,setError,write,openDialog,rememberDialog,
    projectById,docValue,refresh,openDocument,setDialogSync} = ui;
  const mayRecord = target => Boolean(getData().viewer.name && (!target.owner || target.owner === getData().viewer.name || getData().viewer.manager));
  const find = (target,isProject) => isProject ? projectById(target.id) : getData().cards.find(card => card.id === target.id);
  function statusText(card) {
    const status = card.confirmationStatus || {};
    if (getData().stages.some(stage => stage.id === card.stage && stage.role === "done")) {
      if (status.acceptance === "stale" && card.confirmations?.some(row => row.type === "acceptance" && row.result === "passed")) {
        return "已有历史验收通过 · 当前文档已改版";
      }
      if (!status.acceptance || status.acceptance === "missing") return "无客户验收记录";
    }
    if (!status.required && !card.confirmations?.length && status.scope !== "confirmed") return "暂无客户确认记录";
    const scope = scopeLabels[status.scope] || scopeLabels.missing;
    return ["test","done"].includes(card.stage) ? scope + " · " + (acceptanceLabels[status.acceptance] || acceptanceLabels.missing) : scope;
  }
  function appendFacts(parent,rows) {
    const facts = node("dl","record-facts");
    for (const [label,value] of rows) if (value != null && value !== "") facts.append(node("dt","",label),node("dd","",String(value)));
    parent.append(facts);
  }
  function activeRecord(target,type) {
    const status = target.confirmationStatus?.[type];
    if (!["confirmed","passed","returned"].includes(status)) return null;
    const id = target.confirmationRecordIds?.[type];
    return target.confirmations?.find(row => row.type === type && row.id === id) || null;
  }
  function actionLabel(type,record,status) {
    if (type === "scope") return record ? "修改范围确认" : status === "stale" ? "重新确认范围" : "登记范围确认";
    return record ? "修改客户验收" : status === "stale" ? "重新登记验收" : "登记客户验收";
  }
  function recordFacts(parent,record) {
    appendFacts(parent,[["客户确认人",record.customerContact],["确认日期",record.confirmedOn],
      ["验收交付版本",record.releaseVersion],["确认依据",record.evidence],["客户反馈",record.feedback]]);
    const time = record.updatedAt || record.recordedAt;
    const actor = record.updatedBy || record.recordedBy;
    if (actor && time) parent.append(node("p","registration-meta",actor + (record.updatedAt ? " 修改于 " : " 登记于 ") +
      new Date(time).toLocaleString("zh-CN",{hour12:false})));
  }
  function panel(target,isProject) {
    const element = node("section","confirmation-panel");
    const head = node("div","requirement-heading");
    head.append(node("h3","","客户确认记录"));
    const switches = node("div","registration-switch");
    switches.setAttribute("role","group");switches.setAttribute("aria-label","选择登记内容");
    const row = node("div","registration-row");
    element.append(head,switches,row);
    let selected = null, previousSignature = "";
    function update(current) {
      if (!current) return;
      const parent = !isProject && projectById(current.projectId);
      const hasAcceptance = !isProject && ["test","done"].includes(current.stage);
      if (!hasAcceptance) selected = null;
      const type = hasAcceptance ? selected || "acceptance" : "scope";
      const isScope = type === "scope";
      const scopeTitle = isProject || parent ? "项目范围" : "本卡范围";
      const subject = isScope && parent ? parent : current;
      const state = subject.confirmationStatus?.[type] || "missing";
      const record = activeRecord(subject,type);
      const signature = JSON.stringify([current.id,current.version,current.kind,current.stage,current.owner,subject.id,
        subject.version,subject.title,subject.owner,type,state,record?.id,record?.updatedAt,getData().viewer]);
      if (signature === previousSignature) return;
      previousSignature = signature;
      element.hidden = !isProject && current.kind !== "需求" && !current.confirmations?.length;
      switches.replaceChildren();switches.hidden = !hasAcceptance;
      if (hasAcceptance) for (const [key,label] of [["scope",scopeTitle],["acceptance","本卡验收"]]) {
        const tab = button(label,"registration-tab",() => {
          selected = key;update(find(current,isProject));
          switches.querySelector('[aria-pressed="true"]')?.focus();
        });
        tab.setAttribute("aria-pressed",String(key === type));switches.append(tab);
      }
      row.replaceChildren();row.dataset.type = type;
      const line = node("div","registration-line");
      const label = (isScope ? scopeLabels : acceptanceLabels)[state];
      line.append(node("p","record-status",hasAcceptance ? label : scopeTitle + " · " + label));
      if (mayRecord(subject)) {
        line.append(button(actionLabel(type,record,state),"secondary-btn record-" + type,() => {
          prompt(subject,isScope && Boolean(parent || isProject),type);
        }));
      }
      row.append(line);
      if (parent && isScope) row.append(node("p","registration-meta","范围确认由「" + parent.title + "」的所有需求卡共用。"));
      if (record) recordFacts(row,record);
    }
    update(target);return {element,update};
  }
  function prompt(original,isProject,type) {
    const fromEditor = Boolean(document.querySelector("#dialog[open] [name=title]"));
    const back = rememberDialog();
    const isScope = type === "scope";
    let target = original, parent = !isProject && projectById(target.projectId);
    let record = activeRecord(target,type);
    const scope = isProject ? {projectId:target.id} : {cardId:target.id,projectId:target.projectId};
    const {body,form,foot,error,heading} = openDialog(actionLabel(type,record,target.confirmationStatus?.[type]),back,scope);
    if (!mayRecord(target)) {
      body.append(node("p","","请联系" + (target.owner || "项目负责人") + "登记客户确认。"));
      foot.append(button("返回","secondary-btn",back));return;
    }
    if (isScope && !docValue(target.requirementDoc,"scope")) {
      body.append(node("p","","请先在" + (isProject ? "项目总需求" : "需求卡") + "填写并保存本期功能范围，再登记客户对该范围的确认。"));
      foot.append(button("返回","secondary-btn",back));
      const label = isProject ? "打开项目总需求" : !target.owner && !getData().viewer.manager ? "认领并补充需求" : "打开需求卡";
      if (!fromEditor) foot.append(button(label,"primary-btn",() => openDocument(target,isProject)));
      return;
    }
    const identity = node("p","record-context");
    const preview = node("div","record-preview");
    function previewDocument() {
      identity.textContent = isProject ? "项目 · " + target.title + "（项目内需求卡共用此范围确认）" : "需求卡 · " + target.title;
      preview.replaceChildren();
      appendFacts(preview,[[isScope ? "已保存的功能范围" : "已保存的验收标准",
        docValue(target.requirementDoc,isScope ? "scope" : "acceptance") || "待补充"]]);
    }
    previewDocument();
    const comparison = node("section","registration-comparison");comparison.hidden = true;
    body.append(identity,preview,comparison);
    const grid = node("div","form-grid");body.append(grid);
    const contact = field(grid,"客户确认人",input("customerContact",record?.customerContact));
    contact.required = true;contact.maxLength = 120;contact.placeholder = "实际确认的客户姓名";
    const now = new Date();
    const date = [now.getFullYear(),String(now.getMonth()+1).padStart(2,"0"),String(now.getDate()).padStart(2,"0")].join("-");
    const confirmedOn = field(grid,"客户确认日期",input("confirmedOn",record?.confirmedOn || date,"date"));confirmedOn.required = true;
    let result,release;
    if (!isScope) {
      result = field(grid,"结果",select("result",[["passed","验收通过"],["returned","退回修改"]],record?.result || "passed"));
      result.options[1].disabled = target.stage === "done" && record?.result !== "returned";
      release = field(grid,"验收交付版本",input("releaseVersion",record?.releaseVersion));release.required = true;
      release.placeholder = "版本号或交付批次";release.maxLength = 160;
    }
    const evidence = field(grid,"确认依据",area("evidence",record?.evidence || "",2),true);evidence.required = true;
    evidence.maxLength = 4000;evidence.placeholder = "邮件主题与日期、会议纪要或客户回复链接";
    const feedback = field(grid,"客户反馈",area("feedback",record?.feedback || "",2),true);feedback.maxLength = 2000;
    function updateResult() {
      feedback.required = result?.value === "returned";
      feedback.placeholder = feedback.required ? "填写未通过的条件和需要的修改" : "可选";
    }
    result?.addEventListener("change",updateResult);updateResult();
    const save = saveButton("保存确认记录");foot.append(button("取消","secondary-btn",back),save);
    function canContinue(latest) {
      return latest && mayRecord(latest) && (isProject || latest.projectId === target.projectId) &&
        (isScope || ["test","done"].includes(latest.stage));
    }
    function contextChanged(latest,latestParent) {
      return latest.confirmationContext?.documentVersion !== target.confirmationContext?.documentVersion ||
        (!isScope && (latest.confirmationContext?.acceptanceRound !== target.confirmationContext?.acceptanceRound ||
          latestParent?.confirmationContext?.documentVersion !== parent?.confirmationContext?.documentVersion));
    }
    setDialogSync(() => {
      if (!canContinue(find(target,isProject))) {
        save.disabled = true;setError(error,"卡片归属、阶段或登记权限已变化。请返回查看当前记录。");
      }
    });
    async function reviewLatest() {
      if (!await refresh() || !form.isConnected) return;
      const latest = find(target,isProject);
      if (!canContinue(latest)) {
        save.disabled = true;setError(error,"卡片归属、阶段或登记权限已变化。请返回查看当前记录。");return;
      }
      const latestParent = !isProject && projectById(latest.projectId);
      const latestRecord = activeRecord(latest,type);
      comparison.replaceChildren(node("strong","","当前已保存的登记"));
      if (latestRecord) {
        comparison.append(node("p","record-status",resultLabels[latestRecord.result]));
        recordFacts(comparison,latestRecord);
      } else comparison.append(node("p","","当前文档或验收轮次尚无有效登记。"));
      comparison.hidden = false;
      if (contextChanged(latest,latestParent)) {
        save.disabled = true;
        setError(error,"需求文档或验收轮次已变化。草稿仍可复制，请返回后重新核对本次登记。");
      } else {
        target = latest;parent = latestParent;record = latestRecord;
        if (result) result.options[1].disabled = target.stage === "done" && record?.result !== "returned";
        heading.textContent = actionLabel(type,record,target.confirmationStatus?.[type]);
        previewDocument();setError(error,"下方保留了你的草稿。请对照最新登记，核对后再保存。");
      }
      comparison.scrollIntoView({block:"nearest"});
    }
    form.addEventListener("submit",async event => {
      event.preventDefault();
      if (save.disabled || !canContinue(find(target,isProject))) return;
      const payload = {version:target.version,type,result:result?.value || "confirmed",customerContact:contact.value.trim(),confirmedOn:confirmedOn.value,
        evidence:evidence.value.trim(),releaseVersion:release?.value.trim() || "",feedback:feedback.value.trim()};
      if (parent && !isScope) payload.projectVersion = parent.version;
      if (!payload.customerContact || !payload.evidence || (!isScope && !payload.releaseVersion) || (payload.result === "returned" && !payload.feedback)) {
        setError(error,"请填写客户确认人、依据及本次结果所需的内容。");return;
      }
      if (payload.result === "passed" && target.confirmationStatus?.required && !docValue(target.requirementDoc,"acceptance")) {
        setError(error,"请先在功能卡填写并保存可验证验收标准，再登记通过。");return;
      }
      if (target.stage === "done" && record?.result !== "returned" && payload.result === "returned") {
        setError(error,"已交付的需求不能登记为退回修改。");return;
      }
      if (record && ["result","customerContact","confirmedOn","releaseVersion","evidence","feedback"].every(key => payload[key] === record[key])) {
        back();return;
      }
      const path = "/api/" + (isProject ? "projects/" : "cards/") + target.id + "/confirmations";
      const response = await write(record ? path + "/" + record.id : path,record ? "PATCH" : "POST",payload,
        {error,success:"客户确认记录已保存",reload:reviewLatest,close:false});
      if (response) back();
    });
    contact.focus();
  }
  return {panel,prompt,statusText};
}
