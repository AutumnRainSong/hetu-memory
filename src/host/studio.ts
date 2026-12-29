// Local artwork, no font, script or analytics requests.
export const scenery = `<svg class="books" viewBox="0 0 330 186" fill="none" aria-hidden="true">
<defs>
<pattern id="cloth" width="4" height="4" patternUnits="userSpaceOnUse"><path stroke="#faf6dd" stroke-opacity=".2" stroke-width=".6" d="M0 0H4M0 2H4M1 0V4"/></pattern>
<pattern id="shade" width="4" height="4" patternUnits="userSpaceOnUse"><path stroke="#665936" stroke-opacity=".28" stroke-width=".6" d="M0 4L4 0"/></pattern>
</defs>
<path d="M9 127L185 81l131 48-166 51z" fill="url(#shade)"/>
<g stroke="#433e32" stroke-width="1.5" stroke-linejoin="round">
<path fill="#b86749" d="m29 109 151-40 108 43v17l-151 44-108-45q-9-5 0-19Z"/>
<path fill="#fffaec" d="m137 155 151-43-3 7 2 7-150 44q-6-5 0-15Z"/>
<path d="m142 159 136-39m-114 38 120-35" stroke-width=".7" stroke="#b9a782"/>
<path fill="#bb5c40" d="m29 109 151-40 108 43-152 44z"/>
<path fill="#264f49" d="M59 77 228 49l62 41v15l-168 37-63-49q-8-6 0-16Z"/>
<path fill="#fffaec" d="M121 123 290 90l-4 6 2 6-166 36q-5-9-1-15Z"/>
<path d="M124 128 282 96m-138 32 142-29" stroke-width=".7" stroke="#b9a782"/>
<path fill="#345853" d="M59 77 228 45l62 45-169 34Z"/>
<path fill="url(#cloth)" d="M59 77 228 45l62 45-169 34-2 13-60-44q-8-6 0-16Z"/>
<path d="m71 75 60 47M66 85l44 34" stroke="#d6bf87" stroke-width=".9"/>
<path fill="#cb5837" d="m241 106 12-2 21 19-10-2-3 6z"/>
<path fill="#fffaf0" d="m89 57 106-34 70 37-2 15-108 36-65-38q-5-9-1-16Z"/>
<path d="M156 97 264 60m-112 43 109-36m-103 38 69-24M92 64l47 26m-47-21 54 31" stroke="#bfaa82" stroke-width=".9"/>
<path fill="#e5d1a8" d="m89 57 104-35 72 38-110 37z"/>
<path fill="#fffbec" d="m89 57 q52-26 103-40l70 36q-54 9-107 43Z"/>
<path d="m107 56 46 26" stroke-dasharray="3 4"/>
<path d="m139 44 50-16m-42 21 50-16m-41 22 25-9" stroke-width=".85" stroke="#8f8065"/>
<path fill="#af4934" d="m205 60 10-3 7 4-10 3z" stroke="none"/>
<path fill="#36403e" d="m185 80 105-53 9 6-108 54-17 2z"/>
<path fill="#d5ab69" d="m185 80 6 7-17 2zm77-39 4-2 8 6-5 2z"/>
<path d="m276 37 14-7" stroke="#ffeecd"/>
</g></svg>`;
export const studioStyle = String.raw`
body{color:var(--ink);font-family:"Segoe UI","Microsoft YaHei","Noto Sans CJK SC",sans-serif}
#rail{position:fixed;inset:0 auto 0 0;display:flex;flex-direction:column;align-items:stretch;flex-wrap:nowrap;margin:0;border:0}
.brand{display:flex;align-items:center}
#rail button{display:flex;align-items:center;font-weight:500;border:0;text-align:left}
#rail button[aria-pressed=true]{font-weight:650}
#navigation{display:contents}.foot{margin-top:auto}.foot small{display:block;font-size:11px;margin:5px 0}
.foot i{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:9px}#who{color:var(--muted);padding:0}
main{max-width:1680px}main>*{margin-inline:auto}
.top{gap:9px}.top h1{font-weight:660}
button{transition:background .15s,border-color .15s}button.primary{color:white}button.primary:hover{background:#173b35}
#project{max-width:40%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#panel{display:block}#panel #pages{display:none}h2{margin:0 0 12px}#panel .summaryLine h2{margin:0}
#panel .summaryLine{min-height:36px}#panel .summaryLine .push{margin-left:auto}
.record{border-top:1px solid var(--line);overflow-wrap:anywhere}
#latest small,#panel .sub,small,#panel #overview #totals,#panel #locationInfo,.hint{color:var(--muted);font-size:13px}
#panel #locationInfo{white-space:pre-wrap}#panel .progress{height:6px;margin:13px 0}
#panel #feedback:not(:empty){position:sticky;top:6px;z-index:3;box-shadow:0 2px 10px #18434210}
#configResult:not(:empty){padding:18px;background:#122d33;color:#c7eadf;border-radius:12px}
#logQuery{width:55%;margin:5px 10px}#events{margin-top:16px}.logrow{display:grid;grid-template-columns:minmax(154px,auto) 60px minmax(0,1fr) 70px;gap:8px;align-items:start;font-size:13px;font-variant-numeric:tabular-nums}
.logrow details{grid-column:1/-1;margin:0}#events .bad{color:#b45328}.record button{float:right}.record:not(.logrow){display:flow-root}#recent .record .moveProject{float:none;display:block;margin:14px 0 0}#pathInput{width:100%;margin:8px 0}#pathError{color:#914d16}#intro p{text-wrap:pretty}.place span{word-break:normal;overflow-wrap:anywhere}
#panel .field{display:flex;align-items:end;gap:8px}#panel .field button{flex:none;margin:0}
#panel #links .access{padding-top:3px}
#panel #usage,#meter,#engine{color:#0e635d;font-weight:600}
#panel #links .access details>div{display:flex;flex-wrap:wrap;gap:8px}
#work section{padding:9px}#work article{padding:14px}#work article button{font-size:12px;padding:6px}
.relation{display:grid;grid-template-columns:1fr auto 1fr;gap:12px;align-items:center}.relation b{color:var(--teal)}#graph summary{padding:10px 0}
#cards article{gap:11px}#cards p{font-weight:400}#cards details{max-width:100%}
/* Paper, ink and seal. */
:root{--ink:#282a27;--muted:#696b65;--line:#e4e2da;--teal:#244f48;--red:#a7452f;--paper:#fffefb}
body{background:var(--paper);font-size:15px;line-height:1.7}
#rail{background:#f5f4ef;width:207px;overflow:auto;padding:29px 16px 18px;border-right:1px solid var(--line);gap:2px}
.brand{margin:0 10px 12px;gap:9px}.brand svg{width:32px;height:32px;background:none;color:#fff8e9;padding:0;border-radius:0}
.brand b,.brand small{font:600 21px/1.4 "Songti SC","STSong","SimSun","Noto Serif CJK SC",serif;letter-spacing:1px;color:var(--ink)}
.brand small{margin-left:-8px;color:#625f55;font-weight:400}
#rail button{color:#484b46;padding:9px 13px;gap:11px;border-radius:6px;box-shadow:none;font-size:14px}
#rail button svg{width:18px;height:18px}
#rail button:hover,#rail button[aria-pressed=true]{background:#e9e7de;color:#25261f}
#rail button[aria-pressed=true] svg{color:var(--red)}
#rail [data-tab=options]{margin:0}
.caption{margin:21px 13px 5px;font-size:12px;color:#78766e}
#who{font-size:12px}.foot{padding:18px 9px 0}.foot i{background:#497969}
main{margin-left:207px;padding:0 clamp(22px,4.5vw,78px) 56px}main>*{max-width:1100px;min-width:0}
.top{border-bottom:1px solid var(--line);padding:21px 0 18px;margin-bottom:26px}.top h1{font-size:19px;letter-spacing:0}
#panel h2,h2,#panel .summaryLine b{font-size:17px;letter-spacing:0;font-weight:600}
h1,h2,.line>*,.summaryLine>*,#connections>*,.duo>*{overflow-wrap:anywhere;min-width:0}
button,#panel select,input,textarea{font:inherit;font-size:14px;color:var(--ink);border:1px solid #d9d8cf;background:white;border-radius:6px;padding:7px 14px;max-width:100%}
button{font-weight:500;box-shadow:0 1px 2px #24241b08}button:hover{background:#f7f6f0;border-color:#bbb9ae}
button.primary{background:var(--teal);border-color:var(--teal)}
#panel button.plain,button.plain{padding-inline:4px;border-color:transparent;background:transparent;color:var(--teal);box-shadow:none}
button.plain:hover,summary:hover{text-decoration:underline;text-underline-offset:4px}
:focus-visible,button:focus-visible,input:focus-visible,select:focus-visible,#cards article:focus{outline:2px solid #bd7255;outline-offset:3px}
#panel article,article,#panel #links article{background:transparent;padding:18px 0 23px;margin:0 0 16px;border:none;border-radius:0;border-bottom:1px solid var(--line);box-shadow:none}
#panel article article,#panel #configBox,#panel #offers article,#offers article,#composer{border:1px solid var(--line);background:#faf9f4;border-radius:9px;padding:18px 22px}
#panel .conflict{border-color:#c58560}
#panel .desk{display:flex;align-items:center;justify-content:space-between;gap:24px;min-height:192px;padding:4px 0 27px}
.desk #activePath.welcomePath{text-wrap:balance;overflow-wrap:normal}
.desk>div{order:-1;min-width:0;max-width:640px}.desk p{overflow-wrap:anywhere;margin:4px 0 17px;color:var(--muted)}
#contextName{color:var(--red);font-size:13px;letter-spacing:.1em}
#panel #activeTitle{font:600 clamp(28px,3vw,40px)/1.24 Georgia,"Songti SC","SimSun","Noto Serif CJK SC",serif;letter-spacing:-.02em;margin:7px 0}
.books{width:28%;min-width:175px;max-width:282px;margin-right:2%;height:auto}
.actions{display:flex;flex-wrap:wrap;gap:6px}
#intro{border-top:1px solid var(--line);padding:30px 0}#intro p,#requestHelp p,#configBox p{margin:7px 0 14px}
#metrics{display:flex;margin:0 0 34px;padding:9px 0;gap:10px;border-block:1px solid var(--line);flex-wrap:wrap}
#panel #metrics button{display:flex;gap:7px;align-items:center;border:0;background:none;box-shadow:none;padding:5px 7px;margin:0 16px 0 0}
#panel #metrics button:hover{background:#f0efe8}
#metrics button svg{height:17px;width:17px;color:var(--teal)}
#panel #metrics .metric{font:600 16px/1.4 Georgia,serif;margin:0}#metrics .metric:empty{display:none}
.duo{display:grid;grid-template-columns:minmax(0,1.72fr) minmax(0,1fr);gap:5%}
.sideNotes{border-left:1px solid var(--line);padding-left:12%}
#panel .sideNotes>h2{margin:28px 0 8px;padding-top:19px;border-top:1px solid var(--line)}
#totals{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px 17px}
#totals span{display:flex;align-items:center;justify-content:space-between;gap:4px}
#totals b{font-size:15px;color:var(--ink)}
#addForm{display:block}#grantScope{white-space:pre-wrap;overflow-wrap:anywhere}
#addForm .line{margin-top:18px;gap:7px}
#panel #recent .record .plain{float:none;padding:0}
#panel #connections #links article{padding-inline:0}
#panel .place{gap:0 6px}
#panel #links .access details{min-width:0}
#panel #links .access details button{margin-left:0}
#panel #links article button.plain{margin-left:auto}
#panel #links article small{overflow-wrap:anywhere}
#panel #modes article:has(input:checked){box-shadow:none}
#links details>summary{color:#47645d}

#panel .entry{display:flex;align-items:center;gap:15px;width:100%;border:0;border-bottom:1px solid var(--line);padding:17px 4px;border-radius:0;background:transparent;text-align:left;box-shadow:none;margin:0}
#panel .entry:hover{background:#f8f7f2}.entry>svg{width:18px;color:#817668;flex:none}
.entry>span:nth-child(2){flex:1;min-width:0}.entry>span:first-of-type>span{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:15px;overflow-wrap:anywhere}.entry small{display:block;margin-top:5px}
.entry>span:last-child{color:#89887e;font-size:21px}
.place{margin:9px 0 12px;display:grid;grid-template-columns:117px 1fr;align-items:baseline;overflow-wrap:anywhere;font-size:14px}
#locationInfo .place{display:block;line-height:1.6}#locationInfo span{display:block;color:var(--ink)}
#recent{margin-top:14px}.record{border-color:var(--line);padding-block:19px}
.switches{display:flex;gap:6px;flex-wrap:wrap;border-bottom:1px solid var(--line);margin:0 0 10px}
#panel .switches button{background:none;border:0;padding:7px 6px 12px;border-radius:0;box-shadow:none;color:var(--muted);margin:0 18px 0 0}
#panel .switches button[aria-pressed=true]{border-bottom:2px solid var(--red);color:var(--red);font-weight:600}
#configBox:not([hidden])~*{display:none}
#installStep small{display:block;margin-top:5px}
#panel #installStep,#panel #verifyStep{border-top:1px solid var(--line);margin-top:16px;padding-top:7px}
#panel #retrySetup{margin-top:12px}
#panel #connections #configBox{margin-top:22px}
#requestHelp{margin:16px 0 24px;padding:13px 0;border-block:1px solid var(--line)}
summary{font-size:14px}#panel #links article{padding-top:0}#links .access p{font-size:14px;color:var(--muted)}
#links .access details{margin-top:6px}#panel #links .access details>div{padding:8px 0}
#links .badge{background:#efede4;color:#5c584b}#links .badge.online{background:#e6efe8;color:var(--teal)}
#panel .sub,small,.hint,#panel #overview #totals,#panel #options small{color:var(--muted)}
.hint,#delivered:not(:empty),#received:not(:empty),#personalResult:not(:empty){background:#f6f4ed;border-radius:8px;padding:15px}
#panel .field{align-items:center}#panel .field input{flex:1;min-width:100px;margin-top:0}#panel .field{margin-top:6px}
#panel #modes article{border-radius:6px;background:#f8f7f2}
#panel #modes article:has(input:checked){background:#ebf2ec;border:1px solid var(--teal)}
#search{flex:1}#search input{min-width:100px;flex:1}#write{display:grid;gap:14px;margin:0}#note{width:100%;min-width:0}
#cards{display:block}#cards article{display:grid;grid-template-columns:1fr auto;gap:7px 17px;align-items:center;padding:17px 0;margin:0}
#cards article>p{grid-row:2;grid-column:1/-1;margin:0;font-size:16px}
#cards article>details{grid-row:3;margin:0}#cards article>button{grid-column:2;grid-row:1;font-size:13px;padding:4px 10px}
#cards details button{display:block;margin-top:7px}
#board{gap:12px}#work section{border-radius:8px;border:0;background:#f4f3ee}
#work section h2{font-size:15px;padding:4px 5px}
#work article{background:white;border:1px solid var(--line);border-radius:7px;margin:0 0 10px;padding:12px}
#work article>p:first-of-type{font-size:15px}#work article>details{border-color:#eceae2}
#work section h2:before{content:"";border:1px solid #817c72;width:8px;height:8px;border-radius:50%}
#work section:nth-child(2) h2:before{background:#c99646;border-color:#c99646}#work section:nth-child(3) h2:before{background:#6582a0;border-color:#6582a0}#work section:nth-child(4) h2:before{background:#477a68;border-color:#477a68}
dialog{color:var(--ink);width:min(480px,94vw);padding:24px;border:1px solid var(--line);border-radius:14px;box-shadow:0 25px 85px #24271c26}
dialog::backdrop{background:#20211950}
#filterProjects{width:100%;margin:12px 0}#matches{max-height:45vh;overflow:auto;margin-bottom:16px}
#matches button{text-align:left;display:block;width:100%;border:0;border-bottom:1px solid var(--line);padding:11px;overflow-wrap:anywhere}
#matches small{display:block}
@media(max-width:1080px){.duo{grid-template-columns:minmax(0,1fr);gap:26px}.sideNotes{border:0;padding:0}.books{width:25%}#work #board{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:800px){
 #rail{position:static;width:100%;display:block;padding:9px;overflow:visible}
 #rail #navigation{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:3px}#rail .brand{display:none}.brand b,.brand small,.foot,.caption{display:none}
 #rail button{white-space:nowrap;padding:8px 4px;gap:5px;justify-content:center}
 main{margin:0;padding:0 17px 34px}.top{padding:17px 0;margin-bottom:16px}.top h1{font-size:18px}
 .logrow{grid-template-columns:1fr 65px}.top button{font-size:13px;padding:7px}.place{display:block}.place span{display:block}
 #panel #metrics{gap:0;margin-bottom:18px}#panel #metrics button{margin:0;font-size:13px}#panel .switches button{margin-right:5px}
}
@media(max-width:580px){#rail button{font-size:12px}#rail button svg{display:none}#rail #navigation{gap:2px}.books{display:none}#panel #activeTitle{font-size:28px}#work #board{grid-template-columns:minmax(0,1fr)}#search{flex-basis:100%}#panel #configBox,#composer{padding:14px}#logQuery{display:block;margin:10px 0;width:100%}}
`;
export const studioScript = String.raw`
const icons={
overview:'M3 4h7v7H3zM14 4h7v4h-7zM3 15h7v5H3zM14 12h7v8h-7z',
exchange:'M3 6q0-2 2-2h5l3 3h7q1 0 1 2v10H3zM3 10h18',
connections:'M10 13a5 5 0 0 0 7 .5l3-3a5 5 0 0 0-7-7L11 5M14 11a5 5 0 0 0-7-.5l-3 3a5 5 0 0 0 7 7l2-2',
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
for(const key of ['overview','memory','exchange','collab','tasks','connections','options','diagnosis']){
 const b=route[key];
 if(key==='overview'||key==='collab'||key==='options')add($('navigation'),'small',({overview:'项目',collab:'协作',options:'偏好与帮助'})[key],'caption');
 $('navigation').append(b);glyph(b,key);if(!['memory','tasks','overview'].includes(key))b.hidden=true;
}
function selectNav(key){
 if(key==='overview'&&$('query').value){$('query').value='';load()}
 for(const [id,b] of Object.entries(route))b.setAttribute('aria-pressed',String(id===key));
 $('heading').textContent=route[key].textContent;
 window.scrollTo(0,0);
}
let connecting='',readBefore=0,checking=false;
function clearConfig(){connecting='';checking=false;$('configDetails').open=false;$('enroll').disabled=!!info?.locked;$('configBox').hidden=true;$('configResult').textContent=''}
function presentConfig(r){
 if(page!=='connections')return;
 clearConfig();
 connecting=Object.keys(r.config.mcpServers)[0];
 $('requestHelp').open=false;$('feedback').textContent='';
 $('configResult').textContent=JSON.stringify(r.config,null,2);
 $('configBox').hidden=false;$('enroll').disabled=true;
 $('setupTitle').textContent=friendly(connecting);
 $('setupStep').textContent='正在检查连接…';
 $('configBox').scrollIntoView({block:'nearest'});
}
function updateSetup(d){
 $('enroll').disabled=d.locked||!!connecting;
 $('connectTitle').textContent='连接到「'+d.desktop.current.title+'」';
 $('connectScope').textContent=(d.desktop.current.folder||'当前还没有关联工作文件夹')+'　·　每个 Agent 单独添加。已经有配置可在下方继续。';
 if(!connecting)return;
 const b=d.links.find(l=>l.agent===connecting);
 if(!b||d.locked){clearConfig();return}
 $('setupTitle').textContent=friendly(connecting);
 const live=b.status==='MCP 通道在线';
 $('installStep').hidden=live;
 $('verifyStep').hidden=!live;
 const read=b.access.last_read;
 if(live&&checking&&read>readBefore){
 clearConfig();say(friendly(b.agent)+' 已成功读取项目记忆。');return;
 }
 $('setupStep').textContent=live&&checking?'请把验证指令发给这个 Agent。若刚读取过，请等待几秒再试。':!live?'配置已生成，等待客户端连接。':read?'通道在线。上次读取于 '+new Date(read*1000).toLocaleString()+'，可以再次验证。':'已经连通，还没有读取记忆。';
}
$('retrySetup').onclick=$('checkLinks').onclick=refreshStatus;
$('hideConfig').onclick=clearConfig;
function part(id){
 for(const b of document.querySelectorAll('[data-part]')){
 const active=b.dataset.part===id;
 $(b.dataset.part).hidden=!active;b.setAttribute('aria-pressed',String(active));
 }
}
for(const b of document.querySelectorAll('[data-part]'))b.onclick=()=>part(b.dataset.part);
$('olderShortcut').onclick=()=>{selectPage('exchange');$('legacy').open=true;$('target').focus()};
function openBackup(){selectPage('exchange');part('backupCard')}
 $('restoreShortcut').onclick=openBackup;
 $('handoffBackup').onclick=openBackup;
$('boardShortcut').onclick=()=>$('tasks').click();

async function copy(text){
 try{await navigator.clipboard.writeText(text);say('已复制到剪贴板。')}
 catch{prompt('请手动复制',text)}
}
$('copyConfig').onclick=()=>copy($('configResult').textContent);
$('copyInstruction').onclick=()=>{
 readBefore=info?.links.find(b=>b.agent===connecting)?.access.last_read||0;
 checking=true;
 copy('请调用本项目的河图服务 '+connecting+' 的 sync_context，报告是否成功读取及所属项目。若找不到工具请直接说明，不要伪造结果或为验证写入内容。');
};
$('offerCopy').onclick=()=>{
 copy('请在当前项目根目录的'+(info.desktop.native?' PowerShell ':'终端')+'中执行以下命令，只发送当前目录，不会建立记忆连接。执行后请提醒我回到河图确认路径并完成客户端配置。\n'+info.desktop.command);
 $('offerHint').textContent='等待目录。请把指令发给本机 Agent，执行后在此页上方确认。超过 10 分钟请重新执行。';
};
function acceptFolder(r){
 if(r.url){const target=new URL(r.url);target.hash+=':connect';location.replace(target.href)}
 else{selectPage('connections');say('已确认项目目录。请检查现有连接，或点击「添加 Agent」。')}
}
function go(r){if(r.url)location.replace(r.url)}
function openFolder(folder){run('workspace',{folder},go)}
const lastPaths=new Map();
function manualPath(kind,done){
 const dialog=$('localPath'),field=$('pathInput');
 const [title,example]={folder:['选择本机文件夹','D:\\work\\shop'],receipt:['选择项目回执','D:\\transfer\\receipt.json'],backup:['选择个人备份','D:\\backup\\HeTu.hetubak'],key:['选择配套的密钥文件','D:\\keys\\backup.key']}[kind];
 $('pathTitle').textContent=title;
 $('pathHelp').textContent='当前在浏览器中。请从文件管理器复制完整路径，例如 '+example+' 或 /home/me/'+example.split('\\').pop()+'。';
 $('pathError').textContent='';field.placeholder=example;field.value=lastPaths.get(kind)||'';
 $('pathCancel').onclick=()=>dialog.close();
 $('pathAccept').onclick=()=>{
 const value=field.value.trim().replace(/^"(.+)"$/,'$1');
 if(!/^(?:[A-Za-z]:[\\/]|\/(?!\/))/.test(value)){ $('pathError').textContent='请输入完整的本机路径，包含盘符或以 / 开头。';field.focus();return }
 lastPaths.set(kind,value);dialog.close();done(value);
 };
 field.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();$('pathAccept').click()}};
 dialog.showModal();field.focus();field.select()
}
async function pick(kind,done){
 if(working)return;
 if(!info?.desktop.native){manualPath(kind,done);return}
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
$('newProject').onclick=()=>pick('folder',openFolder);
$('choose').onclick=()=>{
 if($('intro').hidden){showLibrary(true);if(data.write)$('compose').click()}
 else $('newProject').click();
};
$('alternate').onclick=()=>{selectPage('connections');$('requestHelp').open=!info?.desktop.current.folder;if($('requestHelp').open)$('offerCopy').focus()};

$('bind').onclick=()=>pick('folder',folder=>{if(confirm('将当前记忆关联到此工作目录？请确认项目一致，关联后不会自动读取代码。\n'+folder))run('bind',{folder},go)});
$('openProject').onclick=()=>run('open',{destination:val('target')},go);
$('seeMemory').onclick=()=>$('memory').click();
function listProjects(){
 const x=info.desktop,c=x.current,el=$('matches'),q=$('filterProjects').value.toLowerCase().trim();el.replaceChildren();
 const choices=[c,...x.projects.filter(a=>a.root!==c.root)];
 const rank=p=>[p.title,p.folder,p.root].some(v=>v&&v.toLowerCase()===q)?0:p.title.toLowerCase().startsWith(q)?1:2;
 if(q)choices.sort((a,b)=>rank(a)-rank(b)||Number(a.root===c.root)-Number(b.root===c.root));
 for(const p of choices){
 if(!(p.title+' '+p.folder+' '+p.root).toLowerCase().includes(q))continue;
 const b=add(el,'button','');add(b,'b',p.title+(c.root===p.root?'　· 当前':''));add(b,'small',p.folder||p.root);
 if(c.root===p.root){b.setAttribute('aria-current','true');b.title='返回当前项目'}
 b.onclick=()=>{$('chooser').close();if(c.root!==p.root)run('open',{destination:p.root},go)};
 }
 if(!el.childElementCount)add(el,'p','没有匹配的项目。可以打开其他文件夹。','empty');
}
$('filterProjects').oninput=listProjects;
$('project').onclick=()=>{if(data?.manage&&info){$('filterProjects').value='';listProjects();$('chooser').showModal();$('filterProjects').focus()}};
$('closeChooser').onclick=()=>$('chooser').close();
$('pickNew').onclick=()=>{$('chooser').close();$('newProject').click()};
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
 if(bad)add(d,'p',errors[String(r.code).split(' @ ')[0]]||'请核对目录权限、连接状态与磁盘空间，按追踪号查看相关记录。');
 add(d,'pre',JSON.stringify({...r,trace:r.trace||undefined},null,2));
 }
}
$('logQuery').oninput=logRows;$('severity').onchange=logRows;$('copyLogs').onclick=()=>copy(JSON.stringify(filtered,null,2));
let lastRecent='',lastOffers='',lastHome='';
function renderOffers(x){
 const stamp=JSON.stringify(x.offers);
 if(stamp===lastOffers)return;lastOffers=stamp;
 const offers=$('offers');offers.replaceChildren();
 for(const o of x.offers){
 $('offerHint').textContent='';
 const box=add(offers,'article','');add(box,'b','已收到项目目录，Agent 还未通过此请求连接');add(box,'p',o.folder);
 add(box,'button','确认目录，继续连接','primary').onclick=()=>run('workspace',{folder:o.folder,id:o.id},acceptFolder);
 add(box,'button','忽略').onclick=()=>run('dismiss',{id:o.id});
 }
}
function homeNotes(){
 const el=$('latest'),notes=(data?.memories||[]).slice(0,5),stamp=JSON.stringify([notes,info?.links?.map(b=>b.label)]);
 if(lastHome===stamp)return;lastHome=stamp;el.replaceChildren();
 if(!notes.length)add(el,'p','还没有项目记忆。可以先写一条重要约定，下一位接手的人也能查到。','empty');
 for(const m of notes){
 const row=add(el,'button','','entry');
 glyph(row,'memory');const body=add(row,'span','');add(body,'span',m.card.text);
 add(body,'small',(m.decision?'已采纳的决定':'项目记录')+'　·　'+friendly(m.card.agent)+dateOf(m));add(row,'span','›');
 row.onclick=()=>{showLibrary(true);const target=[...$('cards').children].find(a=>a.dataset.memory===m.id);if(target){target.tabIndex=-1;target.focus();target.scrollIntoView({block:'center'})}};
 }
}
function locationPair(el,title,description){
 const line=add(el,'div','','place');add(line,'small',title);add(line,'span',description);
}
let metricState='';
function renderStudio(d){
 const x=d.desktop,c=x.current,first=!c.folder&&!d.links.length&&!d.mcp&&!data?.memories.length&&!d.counts.length&&!d.locked;
 $('version').textContent='v1.1.2  ·  '+d.build;
 $('bind').textContent=c.folder?'工作目录已移动？重新关联':'将这份记忆关联到工作文件夹';
 $('project').textContent=c.title+'  ▾';
 $('contextName').textContent=d.locked?'已移交 · 只读':first?'开始使用':'当前项目';
 $('activeTitle').textContent=first?'从一个文件夹开始':c.title;
 $('activePath').classList.toggle('welcomePath',first);
 $('activePath').textContent=first?'共享记忆和附件会保存在工作文件夹的 .hetu 目录。请核对云盘同步范围。':c.folder||'还没有关联工作文件夹。可以在「项目管理」中关联。';
 $('choose').textContent=first?'打开项目文件夹':data?.write?'写一条记忆':'查看记忆';
 $('alternate').textContent=first?'从 Agent 获取目录':'连接 Agent';
 $('intro').hidden=!first;$('everyday').hidden=first;
 const loc=$('locationInfo');loc.replaceChildren();locationPair(loc,'项目记忆库',c.memory);
 locationPair(loc,'Agent 私有笔记',d.privateLocation||'此工作台未配置私有库');
 if(!$('sourceDir').value&&c.folder&&!$('sourceDir').dataset.edited)$('sourceDir').value=c.folder;
 const stats=$('metrics'),online=Number(d.mcp)+d.links.filter(b=>b.status==='MCP 通道在线').length;
 const signals=[online,d.links.length,d.collaboration.workers.length,d.collaboration.groups.length];
 if(metricState!==String(signals)){
 metricState=String(signals);stats.replaceChildren();
 for(const [name,n,icon] of [[online?'个 Agent 通道在线':d.links.length?'检查 Agent 连接':'添加第一个 Agent',online||'','connections'],['项工作进行中',signals[2],'collab'],['个方案待确认',signals[3],'collab']]){
 const row=add(stats,'button','');glyph(row,icon);add(row,'b',String(n),'metric');add(row,'span',name);
 row.onclick=()=>{selectPage(icon);if(name.includes('方案'))$('pendingWork').scrollIntoView({block:'center'})};
 }
 }
 homeNotes();
 const stamp=JSON.stringify([c,x.projects,d.privateLocation]);if(stamp!==lastRecent){lastRecent=stamp;const recent=$('recent');recent.replaceChildren();
 for(const p of [c,...x.projects.filter(v=>v.root!==c.root)]){
 const row=add(recent,'div','','record');
 const active=p.root===c.root;
 if(!active)add(row,'button','打开').onclick=()=>run('open',{destination:p.root},go);
 add(row,'b',p.title+(active?'　·　当前项目':''));
 locationPair(row,'工作文件夹',p.folder||'未关联');
 locationPair(row,'项目记忆库',p.memory);
 if(active&&p.embedded){
 add(row,'p','git clean -fdx 会删除项目记忆。请排除 .hetu/ 并单独备份工作文件和私有笔记。');
 add(row,'button','先备份项目').onclick=openBackup;
 }
 if(active&&d.isolatedCount)add(row,'p','另有 '+d.isolatedCount+' 条记录留在原库，不可共享。');
 if(active&&d.legacyCount&&!d.locked){
 add(row,'p','归属待确认的旧记录 '+d.legacyCount+' 条，暂不共享。');
 add(row,'button','核对旧记录').onclick=async()=>{
 if(working)return;
 working=true;
 try{
 let after='';
 for(;;){
 const r=await control('reviewLegacy',{after});
 if(r.done){say('当前可处理记录已核对。其余内容继续隔离。');break}
 after=r.revision;
 if(r.blocked){if(!confirm('记录过长或含敏感信息。保留隔离并继续？'))break;continue}
 if(prompt('记录仅供核对。确认所有项目成员可读时输入「共享此条」\n'+r.text)==='共享此条')
 await control('shareLegacy',{revision:r.revision,nonce:r.nonce,confirm:'共享此条'});
 else if(!confirm('保留隔离并继续？'))break
 }
 await refreshStatus();await load()
 }catch(e){say(e.message,true)}finally{working=false}
 };
 }
 const mixed=d.legacyCount||d.isolatedCount;
 if(active&&!p.embedded&&p.folder&&!d.locked)add(row,'button',mixed?'仅迁移共享记忆':'迁移到工作区','moveProject').onclick=()=>{
 if(mixed){
 if(confirm('请结束任务、关闭 Agent。仅迁移当前有效的直接项目共享记忆，任务历史、派生摘要、定向及隔离记录保留在原库只读备份中。确认切换至 '+p.folder+'/.hetu？'))run('moveMemory',{confirm:'仅迁移共享记忆'},go);
 return;
 }
 if(confirm('请关闭 Agent，迁移共享记忆和附件至 '+p.folder+'/.hetu？原库将保留为只读备份。请确认目录不会同步给无关人员。'))run('moveMemory',{confirm:'迁移到工作区'},go)};
 if(active){locationPair(row,'Agent 私有笔记',d.privateLocation||'此工作台未配置私有库');
 add(row,'button','复制记忆库路径','plain').onclick=()=>copy(p.memory)}
 }
 }
 renderOffers(x);updateSetup(d);
 $('engine').textContent=$('modelHealth').textContent;
 if(d.usage){const u=d.usage;$('meter').textContent=(u.measured?u.tokens+' Token':'暂无 Token 计量')+' · 已跳过 '+u.reused+' 条重复记忆'}
 if(page==='diagnosis')logRows();
}
$('sourceDir').addEventListener('input',()=>{$('sourceDir').dataset.edited='yes'});
`;
