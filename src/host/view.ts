import { studioStyle, studioScript } from './studio.ts';
import { panelStyle, panelHtml, panelScript } from './panel-view.ts';
export const view = String.raw`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>河图 · 项目工作台</title>
<style nonce="__NONCE__">
*{box-sizing:border-box}body{margin:0;background:#f6f8f6;color:#19372f;font:15px/1.6 system-ui,"Microsoft YaHei","Noto Sans CJK SC",sans-serif}
header{background:linear-gradient(104deg,#10352e,#175646);color:#fff}
#who{font-size:13px;color:#f2fcf6;border:1px solid #ffffff40;border-radius:24px;padding:5px 13px}
#board .row {gap:6px;margin:12px 0 6px}
#board button{font-size:13px;padding:6px 9px}
#board code{font:13px/1.65 ui-monospace,monospace;display:block;margin:8px 0;padding:8px;background:#f4f7f5;border-radius:6px}
#board article>p:first-of-type{font-size:16px;font-weight:600}
#board article>details{border-top:1px solid #e2e9e6;padding-top:9px}
#board summary{font-weight:550}
#board section{background:#eaf0ec}
#board section:nth-child(3){background:#f5f0e6}
#board section:nth-child(4){background:#eaf0f4}
button.primary:hover{background:#124d3e}
input:focus-visible,select:focus-visible{outline:2px solid #30816d}
header>div,main{max-width:1320px;margin:auto;padding:0 5%}header>div,.line,nav,.row{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
header>div{min-height:76px}svg{width:38px}header b{font-size:21px;letter-spacing:2px}
header small{color:#b7d5ca;letter-spacing:2px}.push{margin-left:auto}#who{overflow-wrap:anywhere}
main{padding-top:25px;padding-bottom:80px}h1,h2,p{margin:0}h1{font-size:32px;font-weight:640;overflow-wrap:anywhere}small,.sub{color:#60756f;font-size:13px}
textarea{font:inherit;padding:12px;border:1px solid #cad6ca;border-radius:8px;flex:1;min-width:220px;resize:vertical}#write{align-items:end;margin-bottom:22px}button,input{font:inherit;border-radius:8px;padding:9px 16px;border:1px solid #d1dad3;background:#fff;color:inherit}button{cursor:pointer}
button:hover{border-color:#48816a}button:disabled{opacity:.6}button:focus-visible,input:focus-visible{outline:3px solid #d99e49}
nav{border-bottom:1px solid #d7ded9;margin:16px 0 24px;gap:26px}nav button{background:none;border:0;border-bottom:3px solid transparent;border-radius:0;padding:12px 0}
nav button[aria-pressed=true]{color:#0e715a;border-bottom-color:#0e715a;font-weight:700}
#board{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:16px;margin-top:20px}
section{min-width:0;padding:14px;border-radius:12px;background:#e9ede8;border-top:3px solid #80958c}
section:nth-child(2){border-color:#298c73}section:nth-child(3){border-color:#c58f36}section:nth-child(4){border-color:#5678a4}
h2{font-size:16px;display:flex;align-items:center;gap:10px;margin-bottom:15px}h2 span{font:13px system-ui;background:#ffffffa6;border-radius:20px;padding:3px 9px}
article{border:1px solid #dde4dc;border-radius:10px;margin:10px 0;background:white;padding:17px;overflow-wrap:anywhere;box-shadow:0 2px 3px #0a392908}
article p{white-space:pre-wrap;margin:10px 0;font-weight:520}summary{cursor:pointer;font-size:13px;color:#336654}details{margin-top:12px}
.badge{background:#e0f2e9;color:#1c624f;padding:3px 8px;border-radius:6px;font-size:12px}
#notice{color:#914d16;margin:10px 0}.empty{text-align:center;color:#64776d;padding:40px 0;font-size:14px}
#cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,330px),1fr));gap:14px;margin-top:16px}
#cards article{display:flex;flex-direction:column;align-items:flex-start;gap:6px}#cards button{margin-top:auto}form{display:flex;gap:8px;flex-wrap:wrap}input{min-width:0;flex:1}
.primary{background:#15634f;border-color:#15634f;color:white} [hidden]{display:none!important}
@media(max-width:980px){#board{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:560px){#board{grid-template-columns:1fr}header>div{padding:14px 5%;gap:8px}header small{display:none}h1{font-size:24px}main{padding-top:20px}.push{margin-left:0}}
${panelStyle}
${studioStyle}
.batchPreview{white-space:pre-wrap;overflow-wrap:anywhere;max-width:min(75vw,650px);max-height:60vh;overflow:auto}.memoryPin{border-left:4px solid #13796e} #memoryFilters{margin:10px 0;flex-wrap:wrap}</style></head>
<body><nav id="rail"><div class="brand"><svg viewBox="0 0 36 36" fill="none" stroke="currentColor" stroke-width="2"><rect x="1" y="1" width="34" height="34" rx="8" fill="#aa422c" stroke="none"/><path d="M7 11q5-5 11 0t11 0M7 18q5-5 11 0t11 0M7 25q5-5 11 0t11 0"/></svg><b>河图</b><small>记忆</small></div>
<button id="manage" data-tab="overview" hidden>工作台</button>
<div id="navigation"></div>
<button id="memory" aria-pressed="false">记忆中心</button><button id="tasks" aria-pressed="false">任务看板</button>
<div class="foot"><i></i><span id="who">连接中</span><small id="version"></small></div></nav>
<main><div class="line top"><h1 id="heading">工作台</h1><button id="project" class="push" title="切换项目" aria-haspopup="dialog">正在连接</button><button id="refresh">刷新</button><button hidden id="stop">停止后台</button></div>
<dialog id="localPath"><h2 id="pathTitle"></h2><p class="sub" id="pathHelp"></p>
<label>本机完整路径<input id="pathInput" spellcheck="false" autocomplete="off"></label><p role="alert" id="pathError"></p>
<div class="line"><button id="pathCancel">取消</button><button id="pathAccept" class="primary push">继续</button></div></dialog>
<dialog id="chooser"><div class="line"><h2>切换项目</h2><button class="push plain" id="closeChooser">关闭</button></div><input type="search" id="filterProjects" placeholder="搜索名称或文件夹" aria-label="搜索项目"><div id="matches"></div><button class="primary" id="pickNew">打开其他文件夹</button></dialog>
<div id="offers" aria-live="polite"></div>
<p role="status" id="notice"></p>
<div id="work" hidden><div class="line hint"><span>看板只显示河图里的交接任务。选择一条项目记忆，就能把它交给 Agent 跟进。</span><button class="push" id="pickTask">从记忆创建任务</button></div><div class="line"><span class="sub" id="info"></span><button class="push" id="prev">上一页</button><button id="next">下一页</button></div><div id="board"></div>
<details id="cancelled"><summary>已取消任务</summary><div id="old"></div></details></div>
<div id="library" hidden><div class="line"><form id="search"><input type="search" id="query" aria-label="搜索记忆" placeholder="按关键词查找相关记忆" maxlength="256"><button>搜索</button><button class="plain" type="button" id="reset">清空</button></form><button id="compose" class="primary push">写一条记忆</button></div>
<div class="line" id="memoryFilters" aria-label="筛选项目记忆"></div><article id="composer" hidden><h2>要让大家记住什么？</h2><form id="write" hidden><textarea id="note" rows="4" required maxlength="4000" aria-label="写入项目记忆" placeholder="例如，订单导出要保留旧字段，方便老客户继续使用。"></textarea><div class="line"><small>本项目内有权限的 Agent 都可以读取。</small><button type="button" id="cancelNote" class="push">收起</button><button class="primary" id="save">保存到项目</button></div></form></article><p id="taskHelp" hidden>找到一条项目记录，点击「以此创建任务」。也可以先写下要做的事。</p>
<details id="graph"><summary>查看当前结果中的记忆关系</summary><div id="edges"></div></details><div id="cards"></div></div>${panelHtml}</main>
<script nonce="__NONCE__">
const pendingConnect=location.hash.endsWith(':connect');
const $=id=>document.getElementById(id),token=location.hash.slice(1).split(':')[0]||sessionStorage.getItem('access');
if(token)sessionStorage.setItem('access',token);
history.replaceState(null,'','/');
let data,offset=0,seq=0,lib=false,memoryFilter='',memoryOffset=0;
const modes={independent:'独立探索',collaborative:'分工协作',hybrid:'先选优再分工',single:'单独执行'};
function add(root,tag,text,cls){const el=document.createElement(tag);if(cls)el.className=cls;el.textContent=text;root.append(el);return el}
async function api(path,args){
 const res=await fetch('/'+path,{method:'POST',body:JSON.stringify(args),headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'}});
 if(!res.ok){
 const trace=res.headers.get('X-Hetu-Trace')||'';
 const detail=await res.json().catch(()=>({}));
 const e=Error(trace);
 if(res.status===422&&detail.error==='UNSAFE_CONTEXT')e.refusal='未保存。内容可能含密钥、密码或越权指令。请移除敏感内容后再保存，草稿已保留。';
 else if(res.status===403&&data?.locked)e.refusal='项目已移交，当前记忆库只读。草稿已保留。';
 throw e;
 }
 return res.json();
}
function showLibrary(on){
 clearConfig();
 selectNav(on?'memory':'tasks');closeOriginals();$('panel').hidden=true;$('manage').setAttribute('aria-pressed','false');
 page=on?'memory':'tasks';lib=on;$('library').hidden=!on;$('work').hidden=on;
 $('tasks').setAttribute('aria-pressed',String(!on));$('memory').setAttribute('aria-pressed',String(on));
}
function task(root,t){
 const el=add(root,'article','');el.dataset.task=t.id;
 add(el,'span',t.blocked?'等待依赖':modes[t.mode]||(t.assigned?'已分配':'未分配'),'badge');
 add(el,'p',t.card.text||'无摘要');
 if(t.card.truncated)add(el,'small','目标为节选，共 '+t.card.totalChars+' 字符；接手时须读取完整目标。');
 if(t.pendingReview?.length)add(el,'p','需复核决定 · '+t.pendingReview.join('、'),'badge');
 add(el,'small',(t.assigned?friendly(t.assigned):'未分配')+' · 修订 '+t.revision);
 const d=add(el,'details','');add(d,'summary','查看交接信息');
 if(t.recommendation){
  const r=t.recommendation;
  add(el,'div',(r.source==='user'?'指定方式':r.uncertain?'保守建议':'本地模型建议')+' · '+modes[r.mode],'sub');
  add(el,'div',r.reason,'sub');
 }
 if(t.progress){
  add(el,'small','最近进度 · '+friendly(t.progress.agent));
  add(el,'p',t.progress.text);
 }
 if(t.local&&!data.locked&&['READY','RUNNING','WAITING'].includes(t.state)){
  const actions=add(el,'details','');
  add(actions,'summary',t.state==='WAITING'?'验收、退回复核或取消':t.assigned?'改派、接手与提交':'分配或取消');
  const row=add(actions,'div','','row');
  function action(label,op,agent){
   const btn=add(row,'button',label);
   btn.onclick=async()=>{
    if(!confirm('确定'+label+'？'))return;
    btn.disabled=true;
    try{await api('task',{action:op,id:t.id,revision:t.revision,agent});await load();}
    catch(err){$('notice').textContent='任务可能已更新，请刷新核对。追踪号 '+err.message;btn.disabled=false;}
   };
  }
  if(!t.card.damaged&&!t.progress?.damaged&&['READY','RUNNING'].includes(t.state)){
   for(const a of data.agents)action((t.assigned===a?'由原助手继续 · ':'分配给 ')+friendly(a),'assign',a);
   if(!data.agents.length){
    add(el,'small',data.autoSave?'添加 Agent 后即可分配任务。':'自动保存已关，无法接手任务。');
    if(data.manage)add(el,'button',data.autoSave?'前往 Agent 管理':'前往记忆与性能').onclick=()=>selectPage(data.autoSave?'connections':'options');
   }
   if(t.assigned){
    if(!data.mcpAgents?.includes(t.assigned))add(actions,'small',t.state==='READY'?'在对应助手的新会话发送以下整行':'确认最近进度后，在原会话发送以下整行');
    if(data.mcpAgents?.includes(t.assigned)){
    add(actions,'code',t.state==='READY'?'调用 claim_task，taskId 为 '+t.id:'先用 save_progress 保存进度，再调用 submit_task，taskId 为 '+t.id);
    }else add(actions,'code',(t.state==='READY'?'接手任务 ':'提交任务 ')+t.id);
   }
  }
  if(!t.card.damaged&&!t.progress?.damaged&&t.state==='WAITING'){
  action('验收通过','accept');
  for(const a of data.agents)action('退回复核 · '+friendly(a),'returnForReview',a);
 }
  if(!['CANCELLED','COMPLETED'].includes(t.state))action('取消任务','cancel');
 }
 if(t.recommendation){
  const status={checked:'BGE 已复核',adjusted:'BGE 调整了建议',missing:'未安装 BGE，沿用轻量判断',skipped:'BGE 未完成，沿用轻量判断'};
  const label=status[t.recommendation.semantic];
  if(label)add(d,'div',label,'sub');
  add(d,'div',(t.recommendation.reviewed?'已用神经网络复核 · ':t.recommendation.source==='user'?'按指定方式 · ':'本地初判 · ')+t.recommendation.model,'sub');
 }
 const ids=add(d,'details','');add(ids,'summary','技术信息');
 add(ids,'div','任务 ID '+t.id,'sub');add(ids,'div','目标版本 '+t.goal,'sub');
 add(ids,'div',t.checkpoint?'检查点 '+t.checkpoint:'尚无检查点','sub');
}
function friendly(name){
 if(name==='dashboard-operator')return '我';
 const label=info?.links?.find(b=>b.agent===name)?.label;
 if(label)return info.links.some(b=>b.label===label&&b.agent!==name)?label+' · '+name:label;
 return /-link-[0-9a-f]{20}$/.test(name)?'助手 '+name.slice(-6):/-mcp-agent-[0-9a-f]{8}$/.test(name)?'助手 '+name.slice(-8):name||'本机';
}
function dateOf(m){
 const at=new Date(m.card.at);
 return Number.isFinite(at.getTime())?'　·　'+at.toLocaleString('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}):'';
}
function draw(){
 const expanded=new Set([...document.querySelectorAll('[data-task] details[open]')].map(x=>x.parentElement.dataset.task+'|'+x.firstChild.textContent));
 $('board').replaceChildren();$('cards').replaceChildren();$('old').replaceChildren();
 for(const c of document.querySelectorAll('.caption'))c.hidden=!data?.manage;
 for(const [k,b] of Object.entries(route))if(!['memory','tasks'].includes(k))b.hidden=!data?.manage;
 if(!data?.manage){lastOffers='';$('panel').hidden=true;clearConfig();$('offers').replaceChildren();$('chooser').close();$('addLink').close()}
 if(!data){$('who').textContent='未连接';$('write').hidden=true;return;}
 $('compose').hidden=$('write').hidden=!data.write;if(!data.write)$('composer').hidden=true;$('stop').hidden=!data.background;
 if(!info)$('project').textContent=data.project;$('who').textContent='河图本机服务运行中';$('project').disabled=!data.manage;
 const list=data.tasks;$('prev').disabled=!data.offset;$('next').disabled=!data.more;
 $('info').textContent=(data.locked?'已交接 · 只读　':'')+'显示 '+list.length+' 项任务 · 第 '+(data.offset/100+1)+' 页 · 本地决策建议'+(data.advice?'已开启':'已关闭');
 for(const [state,label] of [['READY','待开始'],['RUNNING','进行中'],['WAITING','待验收'],['COMPLETED','已完成']]){
 const col=add($('board'),'section',''),items=list.filter(t=>t.state===state);
 add(add(col,'h2',label),'span',items.length);
 if(!items.length)add(col,'div','暂无任务','empty');
 items.forEach(t=>task(col,t));
 }
 const old=list.filter(t=>t.state==='CANCELLED');$('cancelled').hidden=!old.length;old.forEach(t=>task($('old'),t));
 for(const detail of document.querySelectorAll('[data-task] details'))if(expanded.has(detail.parentElement.dataset.task+'|'+detail.firstChild.textContent))detail.open=true;
 $('edges').replaceChildren();$('graph').hidden=!data.manage;
 const lookup=new Map(data.memories.map(m=>[m.id,m.card.text]));
 if(!data.relations?.length)add($('edges'),'p','当前记录间没有已确认的关联。关联记录和任务进度同时出现时，会显示在这里。','sub');
 for(const link of data.relations||[]){
 const r=add($('edges'),'article','','relation');add(r,'span',lookup.get(link.from));add(r,'b',link.kind+' →');add(r,'span',lookup.get(link.to));
 }
 const filters=$('memoryFilters');filters.replaceChildren();
 if(data.manage)for(const [key,name] of Object.entries({'':'全部',pinned:'已置顶',...data.categories})){
 const pick=add(filters,'button',name,key===memoryFilter?'primary':'plain');
 pick.setAttribute('aria-pressed',String(key===memoryFilter));
 pick.onclick=()=>{memoryFilter=key;memoryOffset=0;load()};
 }
 if(memoryOffset)add(filters,'button','上一页').onclick=()=>{memoryOffset-=50;load()};
 if(memoryOffset||data.memoryMore)add(filters,'small','第 '+(1+memoryOffset/50)+' 页');
 if(data.memoryMore)add(filters,'button','下一页').onclick=()=>{memoryOffset+=50;load()};
 if(!data.memories.length)add($('cards'),'p',$('query').value||memoryFilter||memoryOffset?'没有找到这些关键词。换一个词或清空搜索。':'这里还没有记忆。可以先记下一条项目约定。','empty');
 for(const m of data.memories){
 const el=add($('cards'),'article','');el.dataset.memory=m.id;add(el,'small',friendly(m.card.agent)+' · '+(m.card.state==='FULL'?'原文节选':'摘要')+dateOf(m));add(el,'p',m.card.text);
 const meta=add(el,'details','');add(meta,'summary','管理记录');add(meta,'small',m.id);
 const pref=m.priority;
 if(pref?.pinned)el.classList.add('memoryPin');
 if(pref)add(el,'small',(pref.pinned?'已置顶 · ':'')+data.categories[pref.category]+' · 近 7 天召回 '+pref.hits+' 次'+(pref.lastAgent?' · 最近由 '+friendly(pref.lastAgent)+' 读取':''));
 if(m.decision){add(el,'small','已采纳的决定 · 请按同一主题提交替代方案');continue}
 if(data.manage&&data.write&&!m.card.damaged&&m.card.state==='FULL'){
 if(pref){
 const type=add(meta,'select','');type.setAttribute('aria-label','记忆分类');
 for(const [value,label] of Object.entries(data.categories))add(type,'option',label).value=value;
 type.value=pref.category;
 const pin=add(add(meta,'label','置顶（最多三条）'),'input','');pin.type='checkbox';pin.checked=pref.pinned;
 add(meta,'button','保存分类与置顶').onclick=async()=>{
 try{const r=await control('prioritize',{revision:m.id,expected:pref.expected,pinned:pin.checked,category:type.value});await load();$('notice').textContent=r.message}
 catch(e){$('notice').textContent=e.message}
 };
 }
 const edit=add(meta,'button','纠正');
 edit.onclick=async()=>{
 const text=prompt('输入完整的新记录。旧内容和相关派生记录会退出正常召回。任务或决定正在引用的记录需单独处理。');
 if(!text?.trim())return;
 const keepLinks=confirm('保留旧记录中手动建立和固定的关联？取消会解除旧关联。');
 if(!confirm('确认用以下内容纠正记录？\n'+text))return;
 try{const result=await control('correctMemory',{revision:m.id,text,keepLinks});await load();$('notice').textContent=result.message}catch(e){$('notice').textContent=e.message}
 };
 const erase=add(meta,'button','删除');
 erase.onclick=async()=>{
 const value=prompt('删除该项目记忆及其独占来源，相关派生记录会退出召回。外部副本及备份需单独处理。不可撤销，请输入 删除记忆');
 if(value!=='删除记忆')return;
 try{const result=await control('purgeMemory',{revision:m.id,confirm:value});await load();$('notice').textContent=result.message}catch(e){$('notice').textContent=e.message}
 };
 }
 if(data.create&&!m.card.damaged&&m.card.state==='FULL'){
 const button=add(el,'button','以此创建任务');
 const request=crypto.randomUUID();
 button.onclick=async()=>{button.disabled=true;try{await api('create',{goal:m.id,request});showLibrary(false);$('taskHelp').hidden=true;offset=0;await load();}catch(err){$('notice').textContent='未确认创建结果，请刷新核对。追踪号 '+err.message;}};
 }
 }
}
async function load(){
 const id=++seq;
 try{
 const d=await api('snapshot',{offset,query:$('query').value,memoryFilter:lib?memoryFilter:'',memoryOffset:lib?memoryOffset:0});
 if(seq!==id)return;
 data=d;$('notice').textContent='';
 }catch(err){
 if(seq!==id)return;data=null;$('project').textContent='未连接';$('who').textContent='';$('info').textContent='';$('notice').textContent='无法读取项目。请从系统托盘重新打开河图；若授权已过期，请退出并重启河图。追踪号 '+err.message;
 }
 draw();
 if(data?.manage&&page==='overview')homeNotes();
}
$('compose').onclick=()=>{$('composer').hidden=false;$('note').focus()};
$('cancelNote').onclick=()=>{$('composer').hidden=true;$('compose').textContent=$('note').value?'继续编辑':'写一条记忆'};
$('pickTask').onclick=()=>{showLibrary(true);$('taskHelp').hidden=false;$('query').focus()};
$('tasks').onclick=()=>showLibrary(false);$('memory').onclick=()=>showLibrary(true);
$('prev').onclick=()=>{offset=Math.max(0,offset-100);load()};$('next').onclick=()=>{offset+=100;load()};$('refresh').onclick=()=>{load();refreshStatus()};$('reset').onclick=()=>{memoryFilter='';memoryOffset=0;$('query').value='';load()};
let pendingSave;
$('write').onsubmit=async e=>{
 e.preventDefault();const text=$('note').value.trim();if(!text)return;
 $('save').disabled=true;$('note').disabled=true;
 if(pendingSave?.text!==text)pendingSave={text,requestId:crypto.randomUUID()};
 try{await api('remember',pendingSave);pendingSave=undefined;memoryFilter='';memoryOffset=0;$('note').value='';$('query').value='';$('cancelNote').click();await load();if(data)$('notice').textContent='已保存到当前项目的共享记忆。';}
 catch(err){$('notice').textContent=err.refusal||'保存结果未确认，请先刷新查看。追踪号 '+err.message;}
 finally{$('save').disabled=false;$('note').disabled=false;}
};
$('search').onsubmit=e=>{e.preventDefault();memoryOffset=0;load()};
document.addEventListener('visibilitychange',()=>{if(!document.hidden)load()});
$('stop').onclick=async()=>{
 if(!confirm('停止本次后台工作台？已保存的数据会保留。'))return;
 try{await api('stop',{});sessionStorage.removeItem('access');location.replace('about:blank');}
 catch(err){$('notice').textContent='停止结果未确认。追踪号 '+err.message;}
};
${panelScript}
${studioScript}
load().then(()=>{if(data?.manage)selectPage(pendingConnect?'connections':'overview');else showLibrary(true)});setInterval(()=>{if(!document.hidden)load()},30000);
</script></body></html>`;
