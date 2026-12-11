import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const project = fileURLToPath(new URL('../',import.meta.url));

test('Formal logins identify the real operator throughout an order, including competing starts and rework', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(),'flow-order-'));
  const env = {...process.env, HOST:'127.0.0.1', PORT:'0', FLOW_AUTH:'1', FLOW_DEMO:'0',
    FLOW_MANAGER:'项目负责人', FLOW_DB:path.join(dir,'board.sqlite')};
  const accounts = new Map();
  for (const name of [env.FLOW_MANAGER,'第二位老板','小林','小周']) {
    const flags = name === '第二位老板' ? ['--manager'] : [];
    const output = execFileSync(process.execPath,['server/member.mjs',name,...flags],{cwd:project,env,encoding:'utf8'});
    const password = output.trim().split(/\s+/).at(-1);
    accounts.set(name,password);
  }
  const server = spawn(process.execPath,['server/local.mjs'],{cwd:project,env,stdio:['ignore','pipe','inherit']});
  try {
    const [line] = await once(server.stdout,'data');
    const origin = line.toString().match(/http:\/\/127\.0\.0\.1:\d+/)[0];
    for (const [name,password] of accounts) {
      const login = await fetch(origin+'/login',{method:'POST',redirect:'manual',headers:{Origin:origin},body:new URLSearchParams({username:name,password})});
      assert.equal(login.status,303);
      accounts.set(name,login.headers.get('set-cookie').split(';')[0]);
    }
    const api = (member, method, endpoint, body) => fetch(origin+endpoint, {method, headers:{
      Cookie:accounts.get(member),'Content-Type':'application/json','X-Flow-Actor':encodeURIComponent('本机负责人')
    }, body:body && JSON.stringify(body)});
    const board = async member => (await api(member,'GET','/api/board')).json();
    const first = await board('小林');
    assert.deepEqual(first.viewer,{name:'小林',manager:false,demoIdentity:false});
    assert.equal((await board(env.FLOW_MANAGER)).viewer.manager,true);
    assert.equal((await board('第二位老板')).viewer.manager,true);
    assert.equal((await api('小林','POST','/api/stages',{name:'extra'})).status,403);
    const created = await api('小林','POST','/api/projects',{title:'远洲仓储系统'});
    assert.equal(created.status,201);
    const {id: projectId} = await created.json();
    assert.ok((await board('第二位老板')).projects.some(p => p.id === projectId));
    assert.ok(!(await board('小周')).projects.some(p => p.id === projectId));
    assert.equal((await api(env.FLOW_MANAGER,'POST','/api/cards',{title:'另一位项目成员的工作', projectId, owner:'小周'})).status,201);
    const newOrder = await api('小林','POST','/api/cards',{title:'远洲 · 入库管理系统',stage:'intake', projectId});
    assert.equal(newOrder.status,201);
    const {id} = await newOrder.json();
    const cardPath = '/api/cards/'+id;
    const advance = (member, fromStage, stage, version) => api(member,'POST',cardPath+'/advance',{fromStage,stage,version});
    assert.equal((await advance('小林','intake','backlog',1)).status,200);
    const queued = (await board('小林')).cards.find(c=>c.id===id);
    assert.equal(queued.owner,'');
    assert.deepEqual(queued.history.map(e=>e.action),['转入待开发','创建']);
    const candidates = ['小林','小周'];
    const starts = await Promise.all(candidates.map(name=>advance(name,'backlog','dev',queued.version)));
    assert.deepEqual(starts.map(r=>r.status).sort(),[200,409]);
    const winner = candidates[starts.findIndex(r=>r.ok)];
    const other = candidates.find(name=>name!==winner);
    let card = (await board(winner)).cards.find(c=>c.id===id);
    assert.equal(card.stage,'dev');assert.equal(card.owner,winner);
    assert.equal((await advance(other,'dev','test',card.version)).status,403);
    assert.equal((await advance(winner,'dev','test',card.version)).status,200);
    card = (await board(winner)).cards.find(c=>c.id===id);
    assert.equal((await api(winner,'POST',cardPath+'/return',{version:card.version,reason:'客户要求补充盘点单'})).status,200);
    card = (await board(winner)).cards.find(c=>c.id===id);
    assert.equal(card.stage,'dev');assert.equal(card.owner,winner);
    assert.ok(card.history.some(event=>event.actor===winner && event.reason==='客户要求补充盘点单'));
    assert.equal((await advance(winner,'dev','test',card.version)).status,200);
    assert.equal((await advance(winner,'test','done',card.version+1)).status,200);
    const final = await board(winner);
    assert.equal(final.cards.find(c=>c.id===id).stage,'done');
    assert.equal(final.metrics.throughput7,1);
    const logout=await fetch(origin+'/logout',{method:'POST',redirect:'manual',headers:{Origin:origin,Cookie:accounts.get(winner)}});
    assert.equal(logout.status,303);
    assert.equal((await api(winner,'GET','/api/board')).status,401);
  } finally {
    const stopped = once(server,'exit');
    server.kill();
    await stopped;
    await rm(dir,{recursive:true,force:true});
  }
});
