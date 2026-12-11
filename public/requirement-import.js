const headings = new Map();
for (const [key, names] of Object.entries({
  customer: ["客户名称", "客户", "客户单位", "甲方", "委托单位"],
  goal: ["目标与使用场景", "使用场景", "业务目标", "项目目标", "项目背景", "项目概述", "需求背景", "建设目标"],
  scope: ["本期功能范围", "功能范围", "本期范围", "需求范围", "功能需求", "功能清单", "功能列表", "主要功能", "需求内容", "功能要求"],
  exclusions: ["不含或后续", "不含或后续范围", "不在本期范围", "不包含的内容", "排除项", "范围外", "后续规划"],
  deliverables: ["交付物", "交付清单", "交付内容", "交付成果"],
  acceptance: ["可验证验收标准", "验收标准", "验收条件", "验收要求", "验收指标", "验收方式"],
  metadata: ["所属项目", "项目名称", "标题", "备注", "负责人", "项目负责人", "截止日期", "优先级", "类型"]
})) {
  for (const name of names) headings.set(name, key);
}

// Keep the unmodified source for review. Only explicit section headings suggest field values.
export function suggestRequirementFields(text) {
  const sections = {};
  let active = null;
  let depth = 0;
  for (const line of text.split(/\r\n?|\n/)) {
    const trimmed = line.trim();
    const markdown = /^(#{1,6})\s+/.exec(trimmed);
    const heading = trimmed.slice(markdown?.[0].length || 0)
      .replace(/^(?:第[\d一二三四五六七八九十]+[章节部分]+\s*|[（(]?[\d一二三四五六七八九十]+(?:\.\d+)*[）)、.．]\s*)/, "")
      .replace(/^\|\s*/, "");
    const parts = /^(.{1,28}?)(?:\s*[:：]\s*|\t+|\s*\|\s*)(.*)$/.exec(heading);
    const label = (parts ? parts[1] : heading).replace(/[\s*【】]/g,"");
    const key = headings.get(label);
    // An unmarked first value can itself look like the preceding field name (e.g. 甲方).
    const firstValue = key && key === active && trimmed === label && !sections[key].some(value => value.trim());
    if (key && !firstValue) {
      active = key === "metadata" ? null : key;
      depth = markdown ? markdown[1].length : 0;
      if (active) {
        sections[active] ||= [];
        const inline = parts?.[2].replace(/^\*\*\s*|\s*\|$/g,"").trim();
        if (inline) sections[active].push(inline);
      }
      continue;
    }
    if (markdown && depth && markdown[1].length <= depth) active = null;
    if (active) sections[active].push(line);
  }
  return Object.fromEntries(Object.entries(sections)
    .map(([key, lines]) => [key, lines.join("\n").trim()])
    .filter(([, value]) => value && value !== "待补充"));
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function action(label, className, onClick) {
  const button = element("button", className, label);
  button.type = "button";
  button.addEventListener("click", onClick);
  return button;
}

export function mountRequirementImport({section, documentFields, docControls, updateDocVisibility}) {
  const heading = section.querySelector(".requirement-heading");
  const actions = element("div", "requirement-actions");
  const picker = element("input", "import-picker");
  picker.type = "file"; picker.accept = ".docx,.pdf,.md"; picker.hidden = true;
  const choose = action("导入需求文档", "requirement-export", () => picker.click());
  choose.title = "选择 Word（.docx）、PDF 或 Markdown 文件";
  actions.append(choose, heading.querySelector(".requirement-export"));
  heading.append(actions, picker);

  let panel = null;
  let pendingForm = null;
  let feedback = null;
  function cancel() {
    pendingForm?.removeEventListener("submit", guardSave, true);
    pendingForm?.removeEventListener("change", guardContext);
    pendingForm = null;
    panel?.remove(); panel = null;
  }
  function guardSave(event) {
    event.preventDefault(); event.stopImmediatePropagation();
    feedback.textContent = "请先应用到草稿，或取消本次导入，再保存。";
    feedback.focus();
  }
  function guardContext(event) {
    if (["projectId","kind"].includes(event.target.name)) cancel();
  }
  function available(key) {
    const target = docControls[key];
    return target && !target.closest("[hidden]") && !target.matches(":disabled") && !target.readOnly;
  }
  picker.addEventListener("change", async () => {
    const file = picker.files[0]; picker.value = "";
    if (!file) return;
    cancel();
    const preview = element("section", "requirement-import");
    preview.setAttribute("aria-label","需求文档导入预览");
    panel = preview;
    const title = element("h4","import-heading","导入预览");
    const filename = element("p","import-file",file.name);
    const note = element("p","import-note","正在读取文档…"); note.setAttribute("role","status");
    feedback = element("p","import-feedback"); feedback.setAttribute("role","alert"); feedback.tabIndex = -1;
    const footer = element("div","import-actions");
    const dismiss = action("取消导入","secondary-btn",() => {cancel();choose.focus();});
    footer.append(dismiss); preview.append(title,filename,note,feedback,footer);
    heading.after(preview);
    pendingForm = section.closest("form");
    pendingForm?.addEventListener("submit",guardSave,true);
    pendingForm?.addEventListener("change",guardContext);
    try {
      const {readRequirementFile} = await import("./document-reader.js");
      const warnings = [];
      const source = await readRequirementFile(file, message => warnings.push(message));
      if (panel !== preview || !preview.isConnected) return;
      const fields = documentFields.filter(({key}) => available(key));
      if (!fields.length) throw new Error("当前没有可导入的需求字段。");
      const suggestions = suggestRequirementFields(source);
      const rows = new Map();
      const list = element("div","import-fields");
      const apply = action("应用到草稿","primary-btn",applySelection);
      footer.prepend(apply);
      function fieldValue(row) {
        const value = row.draft.value.trim();
        return row.target.tagName === "INPUT" ? value.replace(/\s*[\r\n]+\s*/g," ") : value;
      }
      function validate() {
        const selected = [...rows.values()].filter(row => row.check.checked);
        apply.disabled = !selected.length || selected.some(row => !fieldValue(row) || fieldValue(row).length > row.field.limit);
      }
      function addRow(field, value) {
        let row = rows.get(field.key);
        if (!row) {
          const target = docControls[field.key];
          const wrapper = element("div","import-field"); wrapper.dataset.key = field.key;
          const label = element("label","import-field-label");
          const check = element("input"); check.type = "checkbox";
          check.setAttribute("aria-label","采用" + field.label);
          const caption = element("span");
          const draft = element("textarea","input"); draft.rows = field.key === "customer" ? 2 : 3;
          draft.setAttribute("aria-label",field.label + "导入内容");
          const limit = element("small","import-limit");
          const comparison = element("details","import-existing");
          const prior = element("p");
          comparison.append(element("summary","","查看已有内容"),prior);
          label.append(check,caption); wrapper.append(label,comparison,draft,limit);
          list.append(wrapper);
          row = {field,target,check,draft,caption,limit,comparison,prior,original:target.value};
          rows.set(field.key,row);
          check.checked = !target.value.trim();
          check.addEventListener("change",validate);
          draft.addEventListener("input",() => {updateRow(row);validate();});
        }
        row.draft.value = value;
        if (row.target.tagName === "INPUT") row.draft.value = fieldValue(row);
        updateRow(row); validate();
        return row;
      }
      function updateRow(row) {
        const length = fieldValue(row).length;
        row.caption.textContent = row.field.label + (row.original.trim() ? "（替换已有内容）" : "");
        row.comparison.hidden = !row.original.trim();
        row.prior.textContent = row.original;
        row.limit.textContent = length > row.field.limit ? "共 " + length + " 字，请精简至 " + row.field.limit + " 字以内。" : "";
        row.limit.hidden = !row.limit.textContent;
      }
      function applySelection() {
        const selected = [...rows.values()].filter(row => row.check.checked);
        if (!selected.length || selected.some(row => !available(row.field.key))) return;
        for (const row of selected) {
          if (row.target.value !== row.original) {
            row.original = row.target.value; row.check.checked = false;
            updateRow(row);validate();
            feedback.textContent = "「" + row.field.label + "」刚刚有修改，请核对后重新勾选。";
            row.check.focus();return;
          }
          if (!fieldValue(row) || fieldValue(row).length > row.field.limit) return;
        }
        for (const row of selected) row.target.value = fieldValue(row);
        cancel(); updateDocVisibility?.(); selected[0].target.focus();
      }
      for (const field of fields) if (suggestions[field.key]) addRow(field,suggestions[field.key]);
      const raw = element("details","import-source"); raw.open = !rows.size;
      const summary = element("summary","","查看原文并分配字段");
      const original = element("textarea","input"); original.readOnly = true; original.rows = 5;
      original.setAttribute("aria-label","文档原文"); original.value = source;
      const mapping = element("div","import-mapping");
      const destination = element("select","input");
      destination.setAttribute("aria-label","原文填入字段");
      for (const field of fields) destination.add(new Option(field.label,field.key));
      destination.value = fields.find(field => field.key === "scope")?.key || fields[0].key;
      const assign = action("填入预览","secondary-btn",() => {
        const fragment = original.value.slice(original.selectionStart,original.selectionEnd).trim() || original.value.trim();
        const field = fields.find(item => item.key === destination.value);
        const row = addRow(field,fragment);
        row.draft.focus();
      });
      mapping.append(destination,assign);
      raw.append(summary,element("p","import-note","可选中一段原文，或将全文填入选定字段。"),original,mapping);
      feedback.before(list,raw);
      note.textContent = rows.size ? "勾选要采用的字段。已有内容默认保留，可先修改预览文字。"
        : "未识别出可用的字段标题，请从原文中选取内容。";
      if (rows.size && Object.keys(suggestions).some(key => !rows.has(key))) {
        note.textContent += "原文还含未显示的字段，可展开核对。";
      }
      for (const message of warnings) {
        const warning = element("p","import-note import-warning",message);
        warning.setAttribute("role","status"); note.before(warning);
      }
      validate();
      (list.querySelector("input") || original).focus();
    } catch (error) {
      if (panel !== preview || !preview.isConnected) return;
      note.textContent = "";
      feedback.textContent = error.message || "无法读取文档，请重新选择文件。";
      feedback.focus();
    }
  });
}
