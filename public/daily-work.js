const dayStates = {draft:'计划草稿',planned:'待日结',closed:'已交日结',none:'无安排'};
const results = {pending:'待核对',done:'已完成',partial:'部分完成',unmet:'未完成',deferred:'已改期',cancelled:'已取消'};
const actions = {add:'新增事项',edit:'编辑草稿',remove:'移除草稿事项',submit:'提交原计划',result:'登记结果',close:'提交日结',reopen:'更正日结',none:'登记无安排',carry:'接续上次工作'};
const get = value => typeof value==='function'?value():value;
function el(tag,cls,text) {
  const n=document.createElement(tag);if(cls)n.className=cls;if(text!=null)n.textContent=text;return n;
}
function localDate(d=new Date()) {
  return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
}
function followingDate(date) {
  const d=new Date(date+'T12:00:00');d.setDate(d.getDate()+1);return localDate(d);
}
function btn(label,fn,primary=false) {
  const button=el('button',primary?'dw-btn dw-solid':'dw-btn',label);button.type='button';
  button.addEventListener('click',fn);return button;
}
function field(label,control) {
  const node=el('label','dw-field');node.append(el('span','',label),control);return node;
}
function input(type,name,value='') {
  const node=el('input');node.type=type;node.name=name;node.value=value??'';return node;
}
function select(name,options,value) {
  const node=el('select');node.name=name;
  options.forEach(([v,t])=>node.add(new Option(t,String(v))));node.value=String(value);return node;
}
function area(name,value) {
  const node=el('textarea');node.name=name;node.rows=2;node.maxLength=1000;node.value=value||'';return node;
}
function timeInput(name,value) {
  const c=input('number',name,value);c.min='0';c.max='24';c.step='any';return c;
}
function num(control) { return control.value===''?null:Number(control.value); }
function when(value) {
  return new Date(value).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
}
function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b=crypto.getRandomValues(new Uint8Array(16));b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;
  const s=Array.from(b,n=>n.toString(16).padStart(2,'0')).join('');
  return [s.slice(0,8),s.slice(8,12),s.slice(12,16),s.slice(16,20),s.slice(20)].join('-');
}

export function mountDailyWork(container,ctx) {
  const fixed=get(ctx.projectId);
  const projectMode=fixed!==null&&fixed!==undefined&&fixed!=='';
  const viewer=()=>get(ctx.viewer)||{};
  const projectLead=(get(ctx.projects)||[]).find(p=>Number(p.id)===Number(fixed))?.owner;
  const teamView=projectMode&&(viewer().manager||projectLead===viewer().name);
  let date=get(ctx.date)||localDate(), filter=projectMode?String(fixed):'all', owner=teamView?'':viewer().name||'';
  let data=null, signature='', editing=null, busy=false, stopped=false, sequence=0, ticket=null;
  const root=el('section','daily-work');root.setAttribute('aria-label',projectMode?'项目每日工作':'我的工作');
  const controls=el('div','dw-filter'),notice=el('div','dw-notice'),body=el('div','dw-plans');
  notice.setAttribute('role','status');notice.setAttribute('aria-live','polite');root.append(controls,notice,body);
  container.replaceChildren(root);
  function say(message,error=false) {
    notice.textContent=message;notice.classList.toggle('dw-error',error);notice.hidden=!message;
  }
  function lock(on) { controls.querySelectorAll('input,select').forEach(c=>c.disabled=on); }
  function closeEditor() { if(editing){editing.remove();editing=null;lock(false);} }
  function openEditor(anchor,title) {
    if(busy)return null;
    if(editing){editing.querySelector('input,textarea,select,button')?.focus();return null;}
    const form=el('form','dw-editor');form.setAttribute('aria-label',title);form.append(el('h4','',title));
    anchor.after(form);editing=form;lock(true);return form;
  }
  function bindForm(form,caption,save) {
    const foot=el('div','dw-actions'),submit=btn(caption,()=>{},true);submit.type='submit';
    foot.append(btn('取消',()=>{if(!busy){closeEditor();refresh();}}),submit);form.append(foot);
    form.addEventListener('submit',ev=>{ev.preventDefault();if(form.reportValidity())save();});
    form.querySelector('input,textarea,select')?.focus();
  }
  function miss(error) {
    say(error?.message||'暂时无法读取每日工作，请重试。',true);
  }
  function planFor(id,name) {
    return data.plans.find(p=>p.projectId===id&&p.owner===name)||{projectId:id,owner:name,version:0,state:'draft',items:[]};
  }
  function renderSummary() {
    if(!ctx.summaryHost||!data)return;
    const reported=data.plans.filter(p=>p.state==='closed');
    const noWork=data.plans.filter(p=>p.state==='none').length;
    const unfinished=reported.flatMap(p=>p.items).filter(i=>['partial','unmet','deferred'].includes(i.result)).length;
    const pending=data.plans.filter(p=>p.state==='planned').flatMap(p=>p.items).filter(i=>i.result==='pending').length;
    const parts=[date,'已交日结 '+reported.length+' 人'];
    if(noWork)parts.push('无安排 '+noWork+' 人');
    parts.push('已报告未完成 '+unfinished+' 项','待核对 '+pending+' 项','当前待我协调 '+ctx.coordinationCount()+' 件');
    if(ctx.summaryHost.textContent!==parts.join(''))ctx.summaryHost.replaceChildren(...parts.map(s=>el('span','',s)));
  }
  async function refresh(force=false) {
    if(stopped||(!force&&(editing||busy)))return;
    const seq=++sequence, q=new URLSearchParams({date});
    if(projectMode)q.set('projectId',String(fixed));
    if(!projectMode||(owner&&!ctx.summaryHost))q.set('owner',owner||viewer().name||'');
    try {
      const next=await ctx.api('/api/daily-work?'+q,'GET');
      if(stopped||seq!==sequence||(!force&&(editing||busy)))return;
      if(!next||!Array.isArray(next.plans))throw Error('暂时无法读取每日工作。');
      const newer=JSON.stringify(next);
      if(newer!==signature||force){data=next;signature=newer;render();}
      renderSummary();
      if(notice.classList.contains('dw-error'))say('');
    } catch(error){
      if(!stopped&&seq===sequence){
        if(error.status===403||error.status===404){data=null;signature='';closeEditor();body.replaceChildren();controls.replaceChildren();}
        ctx.summaryHost?.replaceChildren();
        miss(error);
      }
    }
  }
  async function save(plan,action,fields={}) {
    if(busy||stopped)return;
    const payload={projectId:plan.projectId,owner:plan.owner,date,version:plan.version,action,...fields};
    const key=JSON.stringify(payload);
    if(!ticket||ticket.key!==key)ticket={key,id:uuid()};
    busy=true;lock(true);body.inert=true;root.setAttribute('aria-busy','true');say('正在保存…');
    try{
      await ctx.api('/api/daily-work','POST',{...payload,requestId:ticket.id});
      if(stopped)return;
      closeEditor();ticket=null;say(action==='carry'?'已带到 '+fields.targetDate:'已保存');await refresh(true);
      if(!stopped)ctx.onChange?.({projectId:plan.projectId,date});
    }catch(error){
      if(stopped)return;
      miss(error);
      const recheck=btn('重新核对',()=>{closeEditor();signature='';refresh(true);});
      notice.append(' ',recheck);
    }finally{
      busy=false;
      if(!stopped){body.inert=false;root.removeAttribute('aria-busy');lock(!!editing);}
    }
  }
  function changeFilter(values) {
    if(busy||editing)return;
    date=values.date??date;filter=values.filter??filter;owner=values.owner??owner;
    ticket=null;signature='';controls.replaceChildren();body.replaceChildren();
    ctx.summaryHost?.replaceChildren();
    say('正在读取…');refresh(true);
  }
  function renderControls() {
    controls.replaceChildren();
    const calendar=input('date','workDate',date);calendar.required=true;
    calendar.addEventListener('change',()=>{if(calendar.value)changeFilter({date:calendar.value});});
    controls.append(field('工作日期',calendar));
    if(!projectMode){
      const entries=[['all','全部项目'],...data.projects.map(p=>[p.id,p.title+(p.closedAt?'（已交付）':'')]),[0,'内部工作']];
      if(!entries.some(([id])=>String(id)===filter))filter='all';
      const picker=select('dailyProject',entries,filter);
      picker.addEventListener('change',()=>{filter=picker.value;say('');render();});controls.append(field('项目',picker));
    }else{
      const project=data.projects[0];
      const names=new Set([viewer().manager?'':viewer().name,project?.owner,...(project?.members||[]),...data.plans.map(p=>p.owner),owner].filter(Boolean));
      const picker=select('dailyOwner',[['','项目成员'],...[...names].map(n=>[n,!viewer().manager&&n===viewer().name?'我的工作':n])],owner);
      picker.addEventListener('change',()=>changeFilter({owner:picker.value}));controls.append(field('查看成员',picker));
    }
  }
  function projectCards(projectId,name) {
    return (ctx.getData?.()?.cards||get(ctx.cards)||[]).filter(c=>projectId?Number(c.projectId)===projectId:!c.projectId&&(!c.owner||c.owner===name));
  }
  function refLabel(item,plan) {
    if(item.cardId) return '工作卡 #'+item.cardId;
    if(item.deliveryItemId){
      const linked=data.references?.find(x=>x.id===item.deliveryItemId&&x.projectId===plan.projectId);
      return linked?'交付事项：'+linked.title:'交付事项 #'+item.deliveryItemId;
    }
    return '';
  }
  function itemEditor(anchor,plan,item) {
    const caption=item?'编辑原计划':plan.state==='draft'?'添加原定事项':'添加计划外事项';
    const form=openEditor(anchor,caption);if(!form)return;
    const title=input('text','dailyTitle',item?.title);title.required=true;title.maxLength=240;
    title.placeholder='例如：用学校模板试导一个班，核对成绩条数';
    const refValue=item?.deliveryItemId?'d'+item.deliveryItemId:item?.cardId?'c'+item.cardId:'';
    const relevant=(data.references||get(ctx.items)||[]).filter(i=>Number(i.projectId??plan.projectId)===plan.projectId&&(!i.kind||i.kind==='delivery')&&(i.state==='open'||i.id===item?.deliveryItemId));
    const linkedCards=new Set(relevant.map(i=>i.cardId).filter(Boolean));
    const cards=projectCards(plan.projectId,plan.owner).filter(c=>c.id===item?.cardId||!linkedCards.has(c.id));
    const opts=[['','独立填写'],...relevant.map(i=>['d'+i.id,'交付事项 · '+i.title]),...cards.map(c=>['c'+c.id,'工作卡 · '+c.title])];
    const referenceTitles=new Map([...relevant.map(i=>['d'+i.id,i.title]),...cards.map(c=>['c'+c.id,c.title])]);
    const link=select('dailyLink',opts,refValue);
    const estimated=timeInput('estimatedHours',item?.estimatedHours);
    let suggested='';
    link.addEventListener('change',()=>{
      const next=referenceTitles.get(link.value)||'';
      if(!title.value.trim()||title.value===suggested)title.value=next;
      suggested=next;
    });
    form.append(field('关联事项（可选）',link),field('今天要完成什么',title),field('预计工时（小时，可选）',estimated));
    bindForm(form,'保存事项',()=>save(plan,item?'edit':'add',{...(item?{itemId:item.id}:{}),title:title.value,
      deliveryItemId:link.value.startsWith('d')?Number(link.value.slice(1)):null,
      cardId:link.value.startsWith('c')?Number(link.value.slice(1)):null,estimatedHours:num(estimated)}));
  }
  function resultFields(form,i,initial) {
    const status=select('dailyResult',Object.entries(results).filter(([key])=>key!=='pending'),initial);
    const reason=area('dailyReason',i.reason),next=area('dailyNext',i.next),actual=timeInput('actualHours',i.actualHours);
    const reasonField=field('当天产出（可选）',reason),nextField=field('下一步（可选）',next);
    const adjust=()=>{
      const missing=status.value!=='done';
      reason.required=missing;next.required=missing&&status.value!=='cancelled';
      reasonField.firstChild.textContent=missing?'做到哪一步，原因是什么':'当天产出（可选）';
      nextField.firstChild.textContent=next.required?'下一步和预计补完时间':'下一步（可选）';
    };
    adjust();status.addEventListener('change',adjust);
    form.append(field('事项结果',status),reasonField,nextField,field('实际工时（小时，可选）',actual));
    return ()=>({itemId:i.id,result:status.value,reason:reason.value,next:next.value,actualHours:num(actual)});
  }
  function resultEditor(anchor,plan,i) {
    const form=openEditor(anchor,'登记结果');if(!form)return;
    const read=resultFields(form,i,i.result==='pending'?'done':i.result);
    bindForm(form,'保存结果',()=>save(plan,'result',read()));
  }
  function closeDay(anchor,plan) {
    if(editing||busy)return;
    const pending=plan.items.filter(i=>i.result==='pending');
    if(!pending.length){save(plan,'close');return;}
    const form=openEditor(anchor,'补充日结（'+pending.length+' 项待核对）');
    const read=pending.map(item=>{
      const group=el('fieldset','dw-outcome');
      group.append(el('legend','',(item.kind==='extra'?'计划外 · ':'原定 · ')+item.title));
      form.append(group);
      return resultFields(group,item,'unmet');
    });
    bindForm(form,'确认提交日结',()=>save(plan,'close',{outcomes:read.map(value=>value())}));
  }
  function carryEditor(anchor,plan,i) {
    const form=openEditor(anchor,'带到其他日期');if(!form)return;
    const target=input('date','targetDate',followingDate(date));target.min=followingDate(date);target.required=true;
    form.append(field('续办日期',target));bindForm(form,'确认续办',()=>save(plan,'carry',{itemId:i.id,targetDate:target.value}));
  }
  function reopenEditor(anchor,plan) {
    const form=openEditor(anchor,'更正日结');if(!form)return;
    const reason=area('reopenReason','');reason.required=true;reason.maxLength=500;
    form.append(field('更正原因',reason));bindForm(form,'重新打开',()=>save(plan,'reopen',{reason:reason.value}));
  }
  async function showHistory(details,plan) {
    if(!details.open||details.dataset.loaded)return;
    const q=new URLSearchParams({date,projectId:plan.projectId,owner:plan.owner,history:'1'});
    try {
      const r=await ctx.api('/api/daily-work?'+q,'GET');if(stopped||!details.isConnected||details.dataset.loaded)return;
      const list=el('ol','dw-history-list');
      for(const change of r.history||[]){
        const row=el('li'),i=change.detail.item;
        row.textContent=[when(change.at),change.actor,actions[change.action],i?.title,
          change.action==='result'?results[i?.result]:null,change.detail.reason||null].filter(Boolean).join(' · ');
        list.append(row);
      }
      details.append(list);details.dataset.loaded='1';
    }catch(error){if(!stopped)miss(error);}
  }
  function renderItem(plan,i,canResult,canAssign){
    const row=el('li','dw-item'),top=el('div','dw-item-top'),text=el('div','dw-item-text');
    const checked=input('checkbox','dailyChecked');checked.checked=i.result==='done';
    checked.disabled=!canResult||plan.state!=='planned';
    checked.setAttribute('aria-label',(checked.checked?'撤销完成：':'勾选完成：')+i.title);
    checked.addEventListener('change',()=>{
      const complete=checked.checked;checked.checked=!complete;
      if(editing)return;
      save(plan,'result',{itemId:i.id,result:complete?'done':'pending',reason:i.reason,next:i.next,actualHours:i.actualHours});
    });
    text.append(el('strong','',i.title));const info=[results[i.result],refLabel(i,plan),i.fromDate?'续自 '+i.fromDate:null];
    if(i.estimatedHours!=null)info.push('预计 '+i.estimatedHours+' 小时');
    if(i.actualHours!=null)info.push('实际 '+i.actualHours+' 小时');
    if(i.actualHours!=null&&i.estimatedHours!=null&&i.actualHours>i.estimatedHours)info.push('超出 '+Number((i.actualHours-i.estimatedHours).toFixed(2))+' 小时');
    text.append(el('span','dw-detail',info.filter(Boolean).join(' ｜ ')));
    if(!viewer().manager)top.append(checked);
    top.append(text);row.append(top);
    if(i.reason)row.append(el('p','dw-note','说明：'+i.reason));
    if(i.next)row.append(el('p','dw-note','下一步：'+i.next));
    const ops=el('div','dw-row-actions');row.append(ops);
    if(plan.state==='draft'&&canAssign){
      ops.append(btn('编辑',()=>itemEditor(ops,plan,i)),btn('移除草稿项',()=>{if(!editing)save(plan,'remove',{itemId:i.id});}));
    }
    if(plan.state==='planned'&&canResult)ops.append(btn('登记结果',()=>resultEditor(ops,plan,i)));
    if(['partial','unmet','deferred'].includes(i.result)){
      const carried=data.carries.find(c=>c.projectId===plan.projectId&&c.owner===plan.owner&&c.fromItem===i.id);
      if(carried)ops.append(el('span','dw-detail','已续至 '+carried.targetDate));
      else if(canResult)ops.append(btn('带到其他日期',()=>carryEditor(ops,plan,i)));
    }
    if(canResult&&plan.projectId&&ctx.onCoordinate&&i.result!=='done'&&plan.state!=='draft'){
      ops.append(btn('请协调',()=>{if(!editing)ctx.onCoordinate({projectId:plan.projectId,title:i.title,reason:i.reason,
        next:i.next,itemId:i.id,deliveryItemId:i.deliveryItemId,cardId:i.cardId,date,owner:plan.owner});}));
    }
    return row;
  }
  function renderPlan(project,plan) {
    const collapsible=!!ctx.summaryHost;
    const section=el(collapsible?'details':'section','dw-plan');section.dataset.project=String(plan.projectId);section.dataset.owner=plan.owner;
    const head=el(collapsible?'summary':'div','dw-plan-head'),who=el('h3','',projectMode?plan.owner:project?.title||'内部工作');
    const canResult=!viewer().manager&&plan.owner===viewer().name;
    const canAssign=!viewer().manager&&(canResult||project?.owner===viewer().name);
    head.append(who,el('span','dw-tag',plan.version?dayStates[plan.state]:canAssign?'待填计划':'暂无已提交记录'));section.append(head);
    if (plan.items.length && ['planned','closed'].includes(plan.state)) {
      const original=plan.items.filter(i=>i.kind==='original'),extra=plan.items.filter(i=>i.kind==='extra');
      const counts=Object.keys(results).map(key=>[key,original.filter(i=>i.result===key).length]);
      const summary=counts.filter(([,count])=>count).map(([key,count])=>'原定'+results[key]+' '+count+' 项');
      if(extra.length)summary.push('计划外 '+extra.length+' 项，完成 '+extra.filter(i=>i.result==='done').length+' 项');
      section.append(el('p','dw-detail dw-summary',summary.join(' ｜ ')));
    }
    for(const [kind,label] of [['original','原定事项'],['extra','计划外事项']]){
      const subset=plan.items.filter(i=>i.kind===kind);
      if(!subset.length)continue;
      section.append(el('h4','dw-list-title',label+'（'+subset.length+'）'));
      const list=el('ul','dw-items');subset.forEach(i=>list.append(renderItem(plan,i,canResult,canAssign)));section.append(list);
    }
    if(!plan.items.length)section.append(el('p','dw-detail',plan.state==='none'?'已确认当天无安排。':plan.state==='planned'?'原定清单为空，可登记临时工作。':'尚未登记当天事项。'));
    const ops=el('div','dw-actions');section.append(ops);
    if(canAssign&&['draft','planned'].includes(plan.state))ops.append(btn(plan.state==='draft'?'添加原定事项':'添加计划外事项',()=>itemEditor(ops,plan,null)));
    if(canResult&&plan.state==='draft')ops.append(btn('提交原计划',()=>{if(!editing)save(plan,'submit');},plan.items.length>0));
    if(canResult&&['planned','draft'].includes(plan.state)&&!plan.items.length)ops.append(btn('登记无安排',()=>{if(!editing)save(plan,'none');}));
    if(canResult&&plan.state==='planned'&&plan.items.length){
      ops.append(btn('提交日结',()=>closeDay(ops,plan),true));
    }
    if(canResult&&['closed','none'].includes(plan.state))ops.append(btn('更正日结',()=>reopenEditor(ops,plan)));
    if(plan.version){
      const history=el('details','dw-history');history.append(el('summary','','操作记录'));section.append(history);
      history.addEventListener('toggle',()=>showHistory(history,plan));
    }
    return section;
  }
  function render() {
    if(stopped||!data)return;
    const expanded=new Set([...body.querySelectorAll('details.dw-plan[open]')].map(node=>node.dataset.owner));
    renderControls();body.replaceChildren();if(notice.textContent==='正在读取…')say('');
    const visible=projectMode?data.projects:[...data.projects,{id:0,title:'内部工作',owner:null}];
    let dayAfterClose=false;
    for(const p of visible){
      if(filter!=='all'&&String(p.id)!==filter)continue;
      const closedDay=p.closedAt && localDate(new Date(p.closedAt));
      dayAfterClose=!!closedDay&&date>closedDay;
      const names=owner?[owner]:[...new Set([p.owner,...(p.members||[]),...data.plans.filter(d=>d.projectId===p.id).map(d=>d.owner)].filter(Boolean))];
      for(const name of names){
        const plan=planFor(p.id,name);
        if(!plan.version&&closedDay&&(dayAfterClose||(!projectMode&&filter==='all'&&date===closedDay)))continue;
        const section=renderPlan(p,plan);
        if(ctx.summaryHost&&expanded.has(name))section.open=true;
        body.append(section);
      }
    }
    if(!body.childElementCount)body.append(el('p','dw-detail',dayAfterClose?'项目已交付，当天没有工作记录。':'当前没有可查看的每日工作。'));
  }
  say('正在读取…');refresh(true);
  return {refresh:()=>refresh(),destroy:()=>{stopped=true;++sequence;root.remove();}};
}
