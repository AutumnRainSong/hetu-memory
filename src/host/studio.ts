// Local artwork, no font, script or analytics requests.
export const scenery = `<svg class="scene" aria-hidden="true" viewBox="0 0 720 270" preserveAspectRatio="xMaxYMid slice">
<defs><linearGradient id="mist" x2="0.9" y2=".4"><stop stop-color="#0d393b"/><stop offset="1" stop-color="#77ada1"/></linearGradient>
<linearGradient id="veil"><stop stop-color="#0d393b"/><stop offset="1" stop-color="#0d393b" stop-opacity="0"/></linearGradient>
<linearGradient id="river" x2=".9" y2="1"><stop stop-color="#ffe3a1"/><stop offset="1" stop-color="#88c1ae"/></linearGradient></defs>
<path fill="url(#mist)" d="M0 0H720V270H0z"/><circle cx="513" cy="85" r="38" fill="#ffdda1"/>
<g fill="none" stroke="#fff3c6" opacity=".4"><circle cx="513" cy="85" r="49"/><circle cx="513" cy="85" r="74" stroke-dasharray="1 5"/><path d="M362 85h300m-149-75v142"/></g>
<path fill="#538e88" d="M0 188 209 74l44 28 48-20 64 24 47-9 62 25 59-9 43-34 31 11 71-45 42 18V270H0Z"/>
<path fill="#397873" d="M0 83 134 71 203 109 261 95 366 146 434 124 493 153 557 135 639 89 678 107 720 96V270H0Z"/>
<path fill="#1b5b5a" d="M0 96 164 98 264 149 324 132 394 157 465 167 514 159 546 164 650 118 720 139V270H0Z"/>
<path fill="url(#river)" d="M335 270Q307 232 491 208T497 186Q431 171 537 159Q452 174 530 180T554 206Q414 232 501 270Z"/>
<path fill="#103f44" d="M0 49Q222 108 295 161T472 192Q319 201 246 270H0ZM720 135Q684 183 613 199T514 244L565 270H720Z"/>
<g fill="none" stroke="#8ccfc2" stroke-width=".8" opacity=".48">${Array.from({ length: 17 }, (_, i) => `<path d="M720 ${145 + i * 6} Q690 ${185 + i * 4} 622 ${204 + i * 4}T${530 + i * 4} 270M40 ${70 + i * 9}Q226 ${132 + i * 8} 293 ${171 + i * 4}T${434 - i * 7} ${193 + i * 5}"/>`).join('')}</g>
<g fill="none" stroke="#142f34" stroke-width="1.6"><path d="M396 58q7 1 10 6 3-6 11-8m-35 13q5 0 8 4 2-4 7-5m29-27q4 0 7 4 2-4 8-5"/></g><path fill="url(#veil)" d="M0 0H370V270H0z"/></svg>`;
export const studioStyle = String.raw`
:root{--ink:#152e32;--teal:#11675f;--line:#dfe6e4;--muted:#627779}
body{background:#f3f6f5;color:var(--ink);font:14px/1.65 "Segoe UI","Microsoft YaHei","Noto Sans CJK SC",sans-serif}
#rail{position:fixed;inset:0 auto 0 0;display:flex;flex-direction:column;align-items:stretch;flex-wrap:nowrap;width:214px;padding:26px 17px 18px;gap:5px;margin:0;overflow:auto;background:#fcfdfc;border:0;border-right:1px solid var(--line)}
.brand{display:flex;align-items:center;gap:10px;margin:0 10px 34px}.brand svg{width:37px;background:#113f40;color:#a2efd4;border-radius:12px;padding:4px}.brand b{font-size:22px;letter-spacing:2px}.brand small{letter-spacing:2px;font-size:11px;font-weight:700}
#rail button{display:flex;align-items:center;gap:13px;padding:12px 14px;color:#4b6163;font-weight:500;border:0;border-radius:10px;text-align:left}
#rail button:hover{background:#eff4f2}#rail button[aria-pressed=true]{background:#dceee8;color:#075e54;font-weight:650}
#rail button svg{width:19px;height:19px}#rail [data-tab=options]{margin-top:23px}
#navigation{display:contents}.foot{margin-top:auto;padding:24px 13px 0;font-size:13px}.foot small{display:block;font-size:11px;margin:5px 0}
.foot i{display:inline-block;width:8px;height:8px;border-radius:50%;background:#25a07c;margin-right:9px}#who{color:var(--muted);padding:0}
main{margin-left:214px;padding:0 clamp(20px,4vw,72px) 55px;max-width:1680px}main>*{max-width:1260px;margin-inline:auto}
.top{padding:28px 0 24px;gap:9px}.top h1{font-size:24px;font-weight:660;letter-spacing:.6px}
button,#panel select,input,textarea{font-size:14px;border-color:#d6e0dc;border-radius:9px;padding:8px 14px;transition:background .15s,border-color .15s}
button{font-weight:550;box-shadow:0 1px 2px #102d2c05}button:hover{background:#f1f7f5;border-color:#80ada2}
button.primary{background:#10675f;color:white;border-color:#10675f}button.primary:hover{background:#074943}
#project{max-width:40%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#panel{display:block}#panel #pages{display:none}#panel article,article{border:1px solid var(--line);border-radius:16px;padding:23px 25px;box-shadow:0 3px 10px #142c2803;margin:0 0 17px}
#panel h2,#panel .summaryLine b,h2{font-size:17px;margin:0 0 12px;letter-spacing:.3px}#panel .summaryLine h2{margin:0}
#panel .summaryLine{min-height:36px}#panel .summaryLine .push{margin-left:auto}
.hero{background:#0d393b;color:#fcfffa;border-radius:20px;position:relative;isolation:isolate;overflow:hidden;margin-bottom:18px}
.scene{position:absolute;inset:0 0 0 auto;width:69%;height:100%;z-index:-1}
.heroBody{padding:32px 36px;max-width:64%}.heroBody small{color:#b0d8cd;letter-spacing:2px;font-size:12px}
#panel .hero h2{font-size:32px;font-weight:580;letter-spacing:1.3px;margin:4px 0 0;overflow-wrap:anywhere}
.hero p{color:#d0e5df;margin:2px 0 21px;overflow-wrap:anywhere}.hero button{background:#17494a;color:white;border-color:#a8d1c24d;padding:9px 17px}
.hero .primary,.hero .primary:hover{background:#d0f5e4;border-color:transparent;color:#103c39}.hero button:hover{background:#235857}
#metrics{grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;margin-bottom:18px}
#panel #metrics article:nth-child(n){border:1px solid var(--line);padding:18px 21px;margin:0}
#metrics small{display:flex;align-items:center;justify-content:space-between}#metrics small svg{width:21px;height:21px;color:#388b7d}
#panel #metrics .metric{font:600 26px/1.35 "Segoe UI",sans-serif;letter-spacing:-.6px;margin:6px 0 0}
.duo{display:grid;grid-template-columns:minmax(0,1.35fr) minmax(0,1fr);gap:17px}
#panel #overview .duo>article{margin-bottom:17px}
#latest>div,.record{border-top:1px solid #ecf0ef;padding:13px 0;overflow-wrap:anywhere}
#latest>div:first-child{margin-top:12px}#latest p{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;margin:0 0 4px;overflow:hidden}
#latest small,#panel .sub,small,#panel #overview #totals,#panel #locationInfo,.hint{color:var(--muted);font-size:13px}
#panel #locationInfo{white-space:pre-wrap}#panel .progress{height:6px;margin:13px 0}
.steps{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin:18px 0}.steps>div,.hint,#delivered:not(:empty),#received:not(:empty){background:#f0f6f4;padding:17px;border-radius:12px;margin-bottom:12px}
.steps b{color:#14685f}.steps p{font-size:13px;color:#546a69;margin:6px 0 0}
#panel #feedback:not(:empty){position:sticky;top:6px;z-index:3;box-shadow:0 2px 10px #18434210}
#configResult:not(:empty){padding:18px;background:#122d33;color:#c7eadf;border-radius:12px}
#logQuery{width:55%;margin:5px 10px}#events{margin-top:16px}.logrow{display:grid;grid-template-columns:155px 70px 1fr 80px;gap:8px;align-items:start;font-size:13px;font-variant-numeric:tabular-nums}
.logrow details{grid-column:1/-1;margin:0}#events .bad{color:#b45328}.record button{float:right}.record{display:flow-root}
#panel .field{display:flex;align-items:end;gap:8px}#panel .field button{flex:none;margin:0}
#panel #links article{border-radius:14px}#panel #links .access{padding-top:3px}
#panel #usage,#meter,#engine{color:#0e635d;font-weight:600}
#panel #links .access details>div{display:flex;flex-wrap:wrap;gap:8px}
#work section{padding:9px}#work article{padding:14px}#work article button{font-size:12px;padding:6px}
.relation{display:grid;grid-template-columns:1fr auto 1fr;gap:12px;align-items:center}.relation b{color:var(--teal)}#graph summary{padding:10px 0}
#cards article{gap:11px}#cards p{font-weight:400}#cards details{max-width:100%}
@media(max-width:1100px){.duo{grid-template-columns:1fr;gap:0}#metrics{grid-template-columns:repeat(2,1fr)}.heroBody{max-width:76%}.scene{opacity:.65}.steps{grid-template-columns:1fr;gap:0}}
@media(max-width:800px){#rail{position:static;width:100%;display:flex;flex-direction:row;align-items:center;gap:5px;padding:10px;overflow:auto}.brand{margin:0 8px}.brand b,.brand small,.foot{display:none}#rail button{white-space:nowrap;padding:9px;gap:6px}#rail [data-tab=options]{margin-top:0}main{margin:0;padding:0 15px 34px}.top{padding:19px 0}.top h1{font-size:20px}.scene{opacity:.32;width:100%}.heroBody{max-width:none;padding:23px}#panel .hero h2{font-size:26px}#panel article{padding:18px}.logrow{grid-template-columns:1fr 65px}.top button{font-size:12px;padding:8px}#panel #metrics article:nth-child(n){padding:12px}#panel .field{flex-wrap:wrap}#panel .field input{min-width:150px}}
`;
export const studioScript = String.raw`
const icons={
overview:'M3 4h7v7H3zM14 4h7v4h-7zM3 15h7v5H3zM14 12h7v8h-7z',
exchange:'M3 6q0-2 2-2h5l3 3h7q1 0 1 2v10H3zM3 10h18',
connections:'M12 3v4M4 9q0-2 3-2h10q3 0 3 2v9q0 2-3 2H7q-3 0-3-2zM9 12v3m6-3v3M2 12v3m20-3v3',
memory:'M12 3 2 8l10 5 10-5zM2 12l10 5 10-5M2 16l10 5 10-5',
collab:'M2 12h5l3-8 4 16 3-8h5',
tasks:'M4 3h16v18H4zM8 8h8M8 12h8M8 16h4',
options:'M3 6h5m4 0h9M3 12h10m4 0h4M3 18h5m4 0h9M8 4h4v4H8zM13 10h4v4h-4zM8 16h4v4H8z',
diagnosis:'M4 4h16v14H4zM8 21h8M7 9l3 2-3 2m6 0h4'};
function glyph(parent,key){
 const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg'),path=document.createElementNS(ns,'path');
 svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');path.setAttribute('fill','none');path.setAttribute('stroke','currentColor');path.setAttribute('stroke-width','1.65');path.setAttribute('stroke-linejoin','round');path.setAttribute('stroke-linecap','round');path.setAttribute('d',icons[key]);svg.append(path);parent.prepend(svg);
}
const route={overview:$('manage'),memory:$('memory'),tasks:$('tasks')};
for(const b of [...$('pages').children])route[b.dataset.tab]=b;
for(const key of ['overview','exchange','connections','memory','collab','tasks','options','diagnosis']){
 const b=route[key];$('navigation').append(b);glyph(b,key);if(!['memory','tasks','overview'].includes(key))b.hidden=true;
}
function selectNav(key){
 for(const [id,b] of Object.entries(route))b.setAttribute('aria-pressed',String(id===key));
 $('heading').textContent=route[key].textContent;
 window.scrollTo(0,0);
}
function clearConfig(){$('configBox').hidden=true;$('configResult').textContent=''}
$('hideConfig').onclick=clearConfig;
async function copy(text){
 try{await navigator.clipboard.writeText(text);say('已复制到剪贴板。')}
 catch{prompt('请手动复制',text)}
}
$('copyConfig').onclick=()=>copy($('configResult').textContent);
$('copyInstruction').onclick=()=>copy('请调用当前项目河图连接的 sync_context，报告实际读取结果与连接状态。如果没有工具，请明确告知。不要为验证写入虚构的进度。');
$('offerCopy').onclick=()=>copy('请在当前项目根目录的'+(info.desktop.native?' PowerShell ':'终端')+'中执行以下命令，仅向本机河图发送工作目录供我确认。完成后等我授权。\n'+info.desktop.command);
function go(r){if(r.url)location.assign(r.url)}
function openFolder(folder){run('workspace',{folder},go)}
async function pick(kind,done){
 if(working)return;
 if(!info?.desktop.native){const p=prompt('请输入本机完整路径');if(p?.trim())done(p.trim());return}
 try{const r=await control('pick',{kind});if(r.path)done(r.path)}
 catch(e){say(e.message,true)}
}
for(const [id,kind] of [['outputDir','folder'],['target','folder'],['sourceDir','folder'],['receipt','receipt'],['keyPath','key'],['destination','folder']]){
 const field=$(id),wrap=document.createElement('div');wrap.className='field';field.before(wrap);wrap.append(field);
 const btn=add(wrap,'button',id==='destination'?'选择父目录':'浏览');
 btn.type='button';btn.onclick=e=>{e.preventDefault();pick(kind,value=>{
 field.value=value+(id==='destination'?(value.includes('\\')?'\\':'/')+'HeTu-'+Date.now():'');
 field.dispatchEvent(new Event('input'));
 })};
}
$('newProject').onclick=$('choose').onclick=()=>pick('folder',openFolder);
$('bind').onclick=()=>pick('folder',folder=>{if(confirm('将当前记忆关联到此工作目录？请确认项目一致，关联后不会自动读取代码。\n'+folder))run('bind',{folder},go)});
$('openProject').onclick=()=>run('open',{destination:val('target')},go);
$('seeMemory').onclick=()=>$('memory').click();
$('project').onclick=()=>{if(data?.manage)selectPage('exchange')};
$('personalSave').onclick=()=>pick('folder',folder=>{
 if(confirm('仅为本人备份。包含所有项目成员在此库留存的原文与历史。已获授权且已暂停写入？'))run('savePersonal',{folder,confirm:'仅限本人'},r=>{
 const box=$('personalResult');box.replaceChildren();add(box,'p',r.message);add(box,'p','个人备份　'+r.file);add(box,'p','恢复密钥　'+r.keyPath);
 add(box,'button','复制备份路径').onclick=()=>copy(r.file);add(box,'button','复制密钥路径').onclick=()=>copy(r.keyPath);
 })
});
$('personalLoad').onclick=()=>{if(confirm('仅恢复本人创建且已核对的最新备份。历史备份可能包含已删除的记录。将新建独立库，不覆盖当前项目。请依次选择 .hetubak 文件和配套的 .key 密钥。'))pick('backup',file=>pick('key',keyPath=>run('restorePersonal',{file,keyPath,confirm:'仅限本人'},r=>{
 const box=$('personalResult');box.replaceChildren();add(box,'p',r.message);add(box,'button','进入恢复的项目').onclick=()=>run('open',{destination:r.target},go)
})))};
function delivery(r){
 const el=$('delivered');el.replaceChildren();add(el,'b','导出完成');
 add(el,'p',r.keyPath?'项目包 project.pm 与回执 receipt.json':'仅源码 source.zip · 无需密钥');
 add(el,'p',r.dir);add(el,'button','复制导出目录').onclick=()=>copy(r.dir);
 if(r.keyPath){add(el,'p','传输密钥已单独生成，请通过另一条可信渠道交付。');add(el,'p',r.keyPath);add(el,'button','复制密钥文件路径').onclick=()=>copy(r.keyPath)}
 el.scrollIntoView({block:'nearest'});
}
function received(r){
 const el=$('received');el.replaceChildren();add(el,'p',r.message+'\n'+r.target);
 add(el,'button','进入已导入项目').onclick=()=>run('open',{destination:r.target},go)
}
let filtered=[];
function logRows(){
 const el=$('events');el.replaceChildren();
 filtered=(info?.logs||[]).filter(r=>(!val('severity')||['error','interrupted'].includes(r.status))&&JSON.stringify(r).toLowerCase().includes(val('logQuery').toLowerCase()));
 if(!filtered.length)add(el,'p','没有匹配的事件。','empty');
 for(const r of filtered){
 const row=add(el,'div','','record logrow');
 const bad=['error','interrupted'].includes(r.status);
 add(row,'span',new Date(r.time).toLocaleString('zh-CN',{hour12:false}));
 add(row,'b',({error:'错误',ok:'成功',start:'开始',interrupted:'中断'})[r.status]||r.status,bad?'bad':'');
 add(row,'span',r.event);add(row,'small',r.ms===undefined?'':r.ms+' ms');
 const d=add(row,'details','');d.open=bad;add(d,'summary',bad?(r.code||'操作未完成'):'查看详情');
 if(bad)add(d,'p',errors[r.code]||'请核对目录权限、连接状态与磁盘空间，按追踪号查看相关记录。');
 add(d,'pre',JSON.stringify(r,null,2));
 }
}
$('logQuery').oninput=logRows;$('severity').onchange=logRows;$('copyLogs').onclick=()=>copy(JSON.stringify(filtered,null,2));
let lastRecent='';function renderStudio(d){
 const x=d.desktop,c=x.current;
 $('version').textContent='v1.1.2  ·  '+d.build;
 $('bind').textContent=c.folder?'工作目录已移动？重新关联':'为当前记忆关联工作目录';$('project').textContent=c.title+'  ▾';
 $('contextName').textContent=d.locked?'已移交 · 只读':c.folder?'当前项目':'本机记忆空间';
 $('activeTitle').textContent=c.title;
 $('activePath').textContent=c.folder||'选择一个工作目录，或连接 Agent，接续你的项目记忆。';
 $('choose').textContent=c.folder?'切换项目':'打开项目文件夹';
 $('locationInfo').textContent=(c.folder||'未关联工作文件夹')+'\n记忆库 '+(d.dbSize/1048576).toFixed(2)+' MiB  ·  '+d.budget.title+'召回';
 if(!$('sourceDir').value&&c.folder&&!$('sourceDir').dataset.edited)$('sourceDir').value=c.folder;
 const stats=$('metrics');stats.replaceChildren();
 for(const [name,n,icon] of [['在线工具通道',Number(d.mcp)+d.links.filter(b=>b.status==='MCP 通道在线').length,'connections'],['工作登记',d.collaboration.workers.length,'collab'],['待确认方案组',d.collaboration.groups.length,'tasks'],['召回强度',d.budget.level+' / 100','options']]){
 const card=add(stats,'article','');glyph(add(card,'small',name),icon);add(card,'b',String(n),'metric')
 }
 const latest=$('latest');latest.replaceChildren();
 if(!data?.memories.length)add(latest,'p','暂无可显示的记录。打开记忆中心，写下第一条项目决定。','empty');
 for(const m of (data?.memories||[]).slice(0,4)){
 const row=add(latest,'div','');add(row,'p',m.card.text);add(row,'small',(m.decision?'项目决定':'项目记录')+' · '+friendly(m.card.agent))
 }
 const stamp=JSON.stringify([c,x.projects]);if(stamp!==lastRecent){lastRecent=stamp;const recent=$('recent');recent.replaceChildren();
 for(const p of [c,...x.projects.filter(v=>v.root!==c.root)]){
 const row=add(recent,'div','','record');
 if(p.root!==c.root)add(row,'button','打开').onclick=()=>run('open',{destination:p.root},go);
 add(row,'b',p.title+(p.root===c.root?'　·　当前项目':''));add(row,'p',p.folder||'未关联工作目录','sub');
 const path=add(row,'details','');add(path,'summary','查看记忆存放位置');add(path,'p',p.root);
 }
 }
 const offers=$('offers');offers.replaceChildren();
 for(const o of x.offers){
 const box=add(offers,'article','');add(box,'b','本机工作区请求');add(box,'p',o.folder);
 add(box,'button','确认并打开项目').onclick=()=>run('workspace',{folder:o.folder,id:o.id},go);
 add(box,'button','忽略').onclick=()=>run('dismiss',{id:o.id});
 }
 $('engine').textContent=$('modelHealth').textContent;
 if(d.usage){const u=d.usage;$('meter').textContent=(u.measured?u.tokens+' Token':'暂无 Token 计量')+' · 已跳过 '+u.reused+' 条重复记忆'}
 if(page==='diagnosis')logRows();
}
$('sourceDir').addEventListener('input',()=>{$('sourceDir').dataset.edited='yes'});
`;
