import { scenery } from './studio.ts';
import { budgetAt } from './budget.ts';
export const panelStyle = String.raw`
#panel{display:grid;grid-template-columns:164px minmax(0,1fr);gap:24px}
#panel aside{display:flex;flex-direction:column;gap:6px}
#panel aside button{text-align:left;border:0;background:transparent}
#panel aside button[aria-pressed=true]{background:#18493e;color:white}
#panel article{margin:0 0 14px;padding:20px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr));gap:12px}
#panel select{border:1px solid #cad6ca;border-radius:8px;padding:10px;color:inherit;background:white;font:inherit;max-width:100%}
#panel label{display:block;margin:12px 0;cursor:pointer}
#panel input[type=text]{display:block;width:100%;margin-top:6px}
#panel input{accent-color:#11604d}
#panel pre,#feedback,.filelist{white-space:pre-wrap;overflow-wrap:anywhere;max-height:290px;overflow:auto}
#feedback:not(:empty){padding:14px;background:#e0eee5;border-radius:8px;margin-bottom:14px}
#panel #feedback.error{background:#ffeadf;color:#823314}
#panel button{margin:3px 4px 3px 0}
#panel .metric{font-size:26px;display:block}
#panel aside{background:#e9efeb;border-radius:14px;padding:8px;height:max-content}
#panel aside button:hover{background:#d6e7df;color:#143b32}
#panel #metrics article{border-top:3px solid #5e8e81}
#panel #metrics article:nth-child(2){border-color:#24886b}
#panel #metrics article:nth-child(3){border-color:#c89341}
#panel #metrics article:nth-child(4){border-color:#6889aa}
#panel #metrics .metric{margin-top:6px;letter-spacing:-.5px}
#panel #modes{grid-template-columns:repeat(auto-fit,minmax(min(100%,138px),1fr));gap:8px}
#panel #modes p{font-size:13px;margin:0;color:#496358}
#panel #modes label{white-space:nowrap}
#panel #level{width:100%;padding:0;cursor:pointer;display:block;margin:15px 0}
#panel #budgetValue{font-size:16px;font-weight:650;margin-left:auto;color:#11604d}
#panel #preview{background:#e9f3ee;border-radius:8px;padding:12px 16px;font-size:14px}
#panel #tokenCap{width:120px;padding:5px 9px;margin:0 8px}
#panel #options small{color:#536962;display:block;line-height:1.7}
#panel #modes article{padding:13px 10px;background:#f6f8f6;cursor:pointer;margin:0}
#panel #modes article:has(input:checked){background:#e9f7ef;border-color:#147057;box-shadow:inset 0 0 0 1px #147057}
#panel #modes label{margin:0 0 12px;font-weight:650}
#panel #effect{color:#205946;font-size:14px;margin-top:16px}
#liveWork article,#pendingWork article{border-left:3px solid #458473;overflow-wrap:anywhere}
#pendingWork article.conflict{border-color:#b57418}
#pendingWork p,#liveWork p{white-space:pre-wrap;overflow-wrap:anywhere}
#panel #links article{display:flex;align-items:center;flex-wrap:wrap;gap:10px;padding:13px 18px}
#panel #links article p{font-size:13px;color:#60756f;margin:0}
#panel #links button{margin-left:auto;padding:6px 12px;font-size:13px}
#panel #connections>h2{margin-bottom:4px}
#panel .access{flex-basis:100%;line-height:1.8;overflow-wrap:anywhere}#panel .access div{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}#panel #links .access button{margin:0}#panel #turns{overflow-wrap:anywhere}#links,#modes{margin-top:16px}
#panel #locationInfo{line-height:2;color:#476258}
#panel h2{font-size:18px}
#panel .summaryLine{display:flex;flex-wrap:wrap;gap:12px 24px;align-items:center}
#panel .summaryLine b{font-size:20px}
#panel .progress{display:flex;height:10px;border-radius:8px;overflow:hidden;margin:17px 0;background:#e7ede9}
#panel #overview .summaryLine small{margin-left:auto}
#panel #overview #totals{color:#506960;font-size:14px}
#panel .progress progress{width:100%;height:100%;border:0;display:block;appearance:none}
#panel .progress progress::-webkit-progress-bar{background:#e7ede9}
#panel .progress progress::-webkit-progress-value{background:#238166}
#panel .progress progress::-moz-progress-bar{background:#238166}
@media(max-width:760px){#panel{grid-template-columns:1fr;gap:12px}#panel aside{flex-direction:row;flex-wrap:wrap}#panel aside button{padding:6px 10px}}
`;
export const panelHtml = String.raw`
<div id="panel" hidden>
<aside id="pages"><button data-tab="exchange">项目管理</button><button data-tab="connections">Agent 管理</button><button data-tab="collab">工作动态</button><button data-tab="options">记忆与性能</button><button data-tab="diagnosis">运行诊断</button></aside>
<div><div id="feedback" role="status"></div>
<div id="overview">
<div class="desk">${scenery}<div><small id="contextName"></small><h2 id="activeTitle">正在打开项目…</h2><p id="activePath"></p>
<div class="actions"><button class="primary" id="choose">打开项目文件夹</button><button id="alternate">从 Agent 获取目录</button></div></div></div>
<div id="intro" hidden><h2>在另一台电脑用过河图？</h2><p>有备份就从备份恢复。记忆还在这台电脑上，可以直接打开原来的记忆库。</p>
<button id="restoreShortcut">恢复个人备份</button><button id="olderShortcut">找回旧版项目</button></div>
<div id="everyday"><div id="metrics"></div>
<div class="duo"><div><div class="summaryLine"><h2>项目记忆</h2><button class="push plain" id="seeMemory">全部记忆 →</button></div><div id="latest"></div></div>
<div class="sideNotes"><div class="summaryLine"><h2>任务进度</h2><button id="boardShortcut" class="push plain">看板 →</button></div><small id="completion"></small><div class="progress"><progress id="completionBar" aria-label="已完成任务占比" max="100" value="0"></progress></div><div id="totals"></div>
<h2>存放位置</h2><div id="locationInfo"></div><button data-go="exchange" class="plain">项目与备份 →</button></div></div></div></div>
<div id="collab" hidden>
<article><div class="summaryLine"><h2>正在进行的工作</h2><button id="reloadWork">刷新</button></div>
<p class="sub">查看谁在修改同一文件、哪些工作受到上游变更影响。仅展示 Agent 主动登记的范围，每 3 秒刷新。提示不会锁定文件。</p>
<div id="liveWork"></div></article>
<article><h2>待确认的方案</h2><p class="sub">以下内容由项目成员提交，请核对后再采纳。采纳后仅选中方案进入项目决定，其他候选将撤下。</p>
<div id="pendingWork"></div></article>
<article><h2>项目文件变化</h2><p class="sub">授权后每 3 秒检查已登记的源码路径和 Git HEAD。只记录文件状态，不读取源码或推测修改者。停止观察会清除这些记录。</p>
<p id="watchInfo"></p><button id="watchStart">授权工作目录</button> <button id="watchStop">停止观察</button><div id="changedFiles"></div></article></div>
<div id="connections" hidden>
<div class="summaryLine"><h2 id="connectTitle">连接到当前项目</h2><button id="enroll" class="primary push">添加 Agent</button></div>
<p id="connectScope" class="sub"></p>
<dialog id="addLink"><form id="addForm"><h2>添加 Agent</h2><p id="grantScope"></p><label>助手备注（选填）<input type="text" id="label" maxlength="24" placeholder="例如，开发助手、代码复核"></label><small>只用来区分助手。身份由河图自动分配，备注不会改变权限。</small><div class="line"><button class="push" type="button" id="skipAdd">取消</button><button class="primary" id="grantLink">允许并生成配置</button></div></form></dialog>
<input type="hidden" id="protocol" value="mcp">
<article id="configBox" hidden><div class="summaryLine"><h2 id="setupTitle">添加到客户端</h2><button id="hideConfig" class="push plain">稍后继续</button></div>
<p id="setupStep" role="status"></p>
<div id="installStep"><p>在客户端打开「设置 → MCP」，添加本机服务。支持 JSON 的客户端可合并下方的 mcpServers，保留原有服务。保存后重启客户端。</p>
<button class="primary" id="copyConfig">复制配置</button><small>仅粘贴到本机设置，勿发到聊天窗口。</small>
<details id="configDetails"><summary>查看配置与分项填写方法</summary><p>逐项填写时用服务名、command（程序路径）和 args（按顺序逐条添加的参数），传输方式选 stdio。</p><pre id="configResult"></pre></details></div>
<div id="verifyStep" hidden><p>把验证指令发送到该项目的 Agent 对话。它成功读取记忆后，这里会自动更新。</p><button class="primary" id="copyInstruction">复制验证指令</button></div>
<button id="retrySetup" class="plain">重新检查</button></article>
<details id="requestHelp"><summary>从 Agent 获取项目目录</summary><p>将指令发给能在本机执行命令的 Agent。河图只接收路径，请在 10 分钟内确认。确认后还要添加连接，才能读写记忆。</p><button id="offerCopy">复制目录请求指令</button><p id="offerHint" role="status"></p></details>
<div class="summaryLine"><h2>已添加的 Agent</h2><button id="checkLinks" class="push plain">检查连接</button></div>
<div id="links"></div><article id="originals" hidden><div class="summaryLine"><h2>本机原始片段</h2><button id="closeOriginals">关闭</button></div><p class="sub">仅显示已授权采集的事件，可能不完整。原文用于追溯，可能包含已纠正的内容。</p><div id="turns"></div></article><details><summary>身份注销与数据清理</summary><p>先移交或结束任务，断开全部连接，再输入标识注销。注销永久停用身份，保留公共贡献。外部私有库和备份需由相应宿主确认清理。</p><div id="retired"></div></details></div>
<div id="exchange" hidden>
<div class="switches" role="group" aria-label="项目操作"><button data-part="localProjects">本机项目</button><button data-part="backupCard">备份与恢复</button><button data-part="exportCard">导出给他人</button><button data-part="importCard">接收项目</button></div>
<article id="localProjects"><div class="summaryLine"><h2>本机项目</h2><button id="newProject" class="primary push">打开文件夹</button></div>
<p class="sub">新项目的共享记忆保存在工作文件夹内的 .hetu，Agent 私有笔记留在本机用户目录。切换项目不会把已连接的 Agent 转到其他项目。</p>
<div id="recent"></div>
<button id="bind">为当前记忆关联工作目录</button>
<details id="legacy"><summary>找回旧版项目</summary><p>选择原来存放 memory.sqlite 和 project.json 的目录。</p><input id="target" type="text" placeholder="选择旧版记忆目录"><button id="openProject">打开旧记忆库</button></details></article>
<article id="backupCard" hidden><h2>个人记忆备份</h2><p class="sub">仅限本人换机或恢复。包含本项目数据库、附件和留存原文，最多 64 MiB。请先暂停写入，单独备份业务文件和外部私有笔记。给同事使用请到「导出给他人」选择协作副本。</p><button id="personalSave">选择位置并备份</button><button id="personalLoad">从个人备份恢复</button><div id="personalResult"></div></article>
<article id="exportCard" hidden><h2>导出项目</h2>
<label>业务代码目录<input type="text" id="sourceDir" placeholder="例如 D:\work\shop，不能包含河图数据目录"></label>
<label>保存到<input type="text" id="outputDir" placeholder="留空则保存到本机控制目录下的 exports"></label>
<select id="kind" aria-label="导出方式"><option value="clean">干净源码 · ZIP</option><option value="copy">协作副本 · 加密包</option><option value="handoff">正式移交 · 原库变只读</option></select>
<p id="scope"></p><button id="handoffBackup" hidden>先备份项目</button><p class="sub">每次导出会在所选位置新建一个独立子目录，密钥始终另存。仅收录部分 UTF-8 源码与文档。跳过隐藏文件、链接、疑似敏感内容和大文件。请人工核对，可取消勾选后重新预览。</p>
<button id="review">预览文件</button><div id="manifest"></div>
<button class="primary" id="publish" disabled>确认导出</button><p id="reviewHint" role="status" class="sub"></p><div id="delivered" role="status"></div></article>
<article id="importCard" hidden><h2>导入为独立项目</h2><p>此处不核对历史删除基线，旧包可能带回已删除的信息。请向发送方确认是最新完整包。需要比对删除记录时，请使用命令行导入。不会自动合并、覆盖或运行源码。</p>
<label>选择协作副本或正式移交的回执（与 project.pm 放在一起）。仅源码 ZIP 请直接解压并打开文件夹。<input type="text" id="receipt" placeholder="receipt.json 的完整路径"></label>
<label>单独收到的传输密钥文件<input type="text" id="keyPath" placeholder="填写 .key 文件路径，不要填写密钥内容"></label>
<details><summary>自定义保存位置（默认自动创建）</summary><label>新数据目录<input type="text" id="destination" placeholder="尚不存在的目录，父目录须已存在"></label></details>
<button id="receive">校验并导入</button><div id="received"></div></article></div>
<div id="options" hidden><div class="duo"><article><h2>本地语义模型</h2><small>在本机判断记忆的相关性。模型不可用时保留规则提醒。</small><p id="engine"></p></article><article><h2>上下文用量</h2><small>Token 是模型处理文本的单位。这里仅统计河图发出的记忆，不代表客户端账单。</small><p id="meter"></p></article></div><article>
<div class="summaryLine"><h2>每次带入多少记忆</h2><output id="budgetValue" for="level"></output></div>
<small>向左减少提示词里的历史，向右补充更多线索。任务目标和检查点始终保留。</small>
<input type="range" min="0" max="100" value="50" step="1" id="level" aria-label="召回强度">
<div id="modes" class="tiles"></div>
<p id="effect"></p><div id="preview" aria-live="polite"></div>
<label><input type="checkbox" id="prefixReuse"> 跳过对话里已有的记忆</label>
<small>自动接续按会话短期去重。主动搜索仅跳过客户端明确标记的已有记录。需要重新读取时可用 recall_full。</small>
<label>单次记忆上限<input type="number" id="tokenCap" min="0" max="32768" required> Token</label>
<small>填 0 使用默认值 4096。可填 128 至 32768，例如 1024。按 o200k_base 本地计算，首次加载较慢。展开原文也受此上限约束。</small>
</article>
<article><h2>本机最近用量</h2><p id="usage"></p><small>取当天 UTC 日志末尾最多 50 次记忆输出。只记录数量，模型缓存命中和账单请在服务商处查看。</small></article>
<article><h2>协作与记录</h2><label><input type="checkbox" id="advice"> 提供工作方式建议，仅供参考，不会派发任务</label><label><input type="checkbox" id="semantic"> 使用本地 BGE 复核部分模糊任务，首次调用会稍慢</label><label><input type="checkbox" id="autoSave"> 保存事件回复摘录并启用本地任务接手。关闭后仍会召回和允许手动写入。</label><label><input type="checkbox" id="vectorInt8"> 向量检索使用 Int8 预筛选</label>
<small>只影响已配置向量索引的项目。连续搜索时可减少向量读取，频繁写入时可能更慢。切换后重启 MCP 客户端。</small>
<button class="primary" id="saveOptions">保存设置</button></article></div>
<div id="diagnosis" hidden><article><h2>本地推理</h2><p id="modelHealth"></p></article><article><h2>数据健康</h2><button id="check">检查数据库</button><button id="diagnostic">导出脱敏诊断包</button><div id="cleanupStatus" role="status"></div></article><article><h2>最近运行日志</h2><p class="sub">最近日志文件中的最多 100 条事件，按追踪号核对。</p><select id="severity"><option value="">全部状态</option><option value="error">只看异常</option></select><input id="logQuery" placeholder="搜索事件、错误码或追踪号"><button id="copyLogs">复制筛选结果</button><div id="events"></div></article></div>
</div></div>
`;
export const panelScript = String.raw`
let page='overview',info,working=false,reviewed='',excluded=[],needsOptions=true,statusSeq=0;
const val=id=>$(id).value.trim();
const say=(message,error=false)=>{ if($('panel').hidden){$('notice').textContent=message;return} $('feedback').className=error?'error':'';$('feedback').textContent=message };
const errors={
AMBIGUOUS_CONNECTION:'旧版的多个工作目录共用了一个身份。请断开这些连接，再逐个添加并授权。',ENOENT:'找不到文件或文件夹。请检查路径、盘符以及文件是否已移动。',ENOTDIR:'这里需要文件夹，请重新选择。',EACCES:'没有访问权限，请选择当前用户可以读写的位置。',EPERM:'系统拒绝访问。请检查权限并关闭占用此文件的程序。',EINVAL:'路径或参数无效，请检查名称和特殊字符。',SQLITE_BUSY:'项目正在写入，请稍后重试。',BUSY:'另一项操作仍在进行，请稍后重试。',
INVALID_KEY:'密钥文件格式不正确。请选用生成这份备份或项目包时配套的 32 字节 .key 文件。',CLEANUP_PENDING:'附件正在写入或等待清理。请到运行诊断检查后再备份。',INVALID_BLOB:'附件校验失败，请检查原库和备份。',UNSAFE_CONTEXT:'内容可能含凭据或越权指令，未写入。请修改后重试。',INVALID_METADATA:'记忆来源或时间格式不正确，请核对原库。',INVALID_SUMMARY:'摘要无法通过原文校验，请从原项目重新导出。',INVALID_SOURCE_ZIP:'源码包格式或文件路径不安全。请使用河图重新导出。',STALE_DELETION_STATE:'项目包含已撤回的记录，或缺少完整删除基线。请核对最新完整包。',MOVE_BUSY:'请关闭已连接的 Agent，结束运行中的任务和写入后重试。',PRIVATE_REVIEW:'旧库包含归属不明的记录，迁移已暂停。',WORKSPACE_CONFLICT:'工作文件夹已有 .hetu，未覆盖。请从原项目打开。',VERIFY_FAILED:'记忆或附件校验失败，仍使用原库。',INVALID_LABEL:'请用文字、数字、空格或 . _ - 填写助手备注，最多 24 个字符。',REQUEST_EXPIRED:'目录请求已过期或已处理。请重新发送目录请求，或直接打开文件夹。',NOT_CONNECTED:'连接已断开，请重新添加。',BACKUP_SIZE:'超出个人备份范围。请关闭所有连接后另存整份项目目录。',INVALID_BACKUP:'请检查备份与密钥是否匹配、文件是否完整。',ORIGINAL_KEY_REQUIRED:'缺少原文密钥 original.key，请从同一份备份恢复。',INVALID_SOURCE:'无法验证原始内容，请核对备份与密钥。',ALREADY_BOUND:'这个项目已有工作目录。请用「打开文件夹」进入其他项目。',OPEN_FAILED:'工作台启动失败，请检查磁盘、权限或旧版连接。',INVALID_RECEIPT:'无法读取项目回执。请选择导出目录中的 receipt.json，并核对旁边的 project.pm。',PACKAGE_MISMATCH:'项目包与密钥不匹配，或文件不完整。请核对同一次导出的 project.pm、receipt.json 和 .key 文件。',LINEAGE_MISMATCH:'项目包与密钥不匹配，或文件不完整。请核对同一次导出的 project.pm、receipt.json 和 .key 文件。',LINKED_MEMORY:'该记录被任务、决定或会话摘要引用，请先核对关联。已采纳的决定请按原主题提交替代方案。',ADAPTER_REQUIRED:'请先用事件适配器完成一次恢复与写入，并确认宿主支持关闭长期记忆。',STALE_WORK:'协作记录已经更新，请刷新后重新核对。',OPEN_TASKS:'还有未结任务，请先改派或验收。',DISCONNECT_FIRST:'请先断开原连接。',OVERLAP:'请分开存放代码与项目数据。',INVALID_FOLDER:'请检查目录或名称格式。',NO_SOURCE:'没有符合条件的文件。',SOURCE_CHANGED:'源码已变化，请重新预览。',PROJECT_ISOLATION_REQUIRED:'请先处理分配中、执行中或待清理的记录。',TOO_LARGE:'超过 5000 个条目或 24 MiB，请缩小目录范围。',DESTINATION_EXISTS:'请指定尚不存在的新目录。',INVALID_ALIAS:'标识以小写字母开头，限 32 位。',HANDOFF_READ_ONLY:'原库已移交，只能读取。',INVALID_PATH:'请检查绝对路径和文件类型。',ALREADY_CONNECTED:'该标识已连接。'};
async function control(action,input={}){
 const r=await fetch('/panel',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({action,...input})});
 const result=await r.json().catch(()=>({}));
 if(!r.ok){
 const code=String(result.error||'').split(' @ ')[0];
 throw Error((errors[code]||'操作未完成，请到「运行诊断」核对详情。')+'　追踪号 '+r.headers.get('X-Hetu-Trace'));
 }
 return result;
}
async function run(action,args={},after){
 if(working)return;
 working=true;say('正在处理…');
 try{
 const switchPage=['workspace','bind','open','moveMemory','new'].includes(action);
 const r=await control(action,switchPage?{...args,closePrevious:true}:args);
 if(switchPage&&r.url){(after||go)(r);return}
 say(r.message||'',!!r.partial);if(after)after(r);
 if(action!=='review'){await refreshStatus();await load()}
 }catch(e){say(e.message,true)}finally{working=false}
}
function selectPage(key){
 closeOriginals();page=key;needsOptions=true;selectNav(key);
 $('work').hidden=$('library').hidden=true;$('panel').hidden=false;
 for(const tab of ['overview','exchange','connections','options','diagnosis','collab'])$(tab).hidden=key!==tab;
 $('feedback').textContent='';
 if(key!=='connections')clearConfig();
 if(key==='exchange')part('localProjects');
 refreshStatus();
}
for(const b of $('pages').children)b.onclick=()=>selectPage(b.dataset.tab);
for(const b of document.querySelectorAll('[data-go]'))b.onclick=()=>selectPage(b.dataset.go);
$('manage').onclick=()=>selectPage('overview');
$('reloadWork').onclick=refreshStatus;
let lastCollaboration='';
function collaborationCards(d){
 const model=d.collaboration,stamp=JSON.stringify([d.locked,model]);
 if(stamp===lastCollaboration)return;
 lastCollaboration=stamp;
 const live=$('liveWork'),pending=$('pendingWork');
 live.replaceChildren();pending.replaceChildren();
 if(!model.workers.length){
 add(live,'p','暂时没有人登记工作。想知道谁在改哪些文件？把下面的指令发给已连接的 Agent。');
 add(live,'button','复制工作登记指令').onclick=()=>copy('请通过河图 report_work 如实登记当前正在修改的文件、提供的接口和依赖。没有进行中的工作就告知我，不要虚构进度。');
 }
 for(const w of model.workers){
 const card=add(live,'article','');
 add(card,'b',friendly(w.agent)+'　');add(card,'small','有效至 '+new Date(w.expires*1000).toLocaleTimeString());
 for(const [title,names] of [['正在修改',w.workingOn],['提供',w.provides],['依赖',w.dependsOn]])
 if(names.length)add(card,'p',title+'　'+names.join('、'));
 for(const item of w.alerts)add(card,'p',({overlap:'范围重叠',dependency:'上游在改',indirect:'间接依赖',possible:'可能相关',file_changed:'文件状态变化'}[item.kind]||'提示')+' · '+item.topic+(item.agent?' · '+friendly(item.agent):''),'badge');
 }
 if(!model.groups.length)add(pending,'p','暂无待确认的方案。');
 for(const g of model.groups){
 const card=add(pending,'article','',g.conflict?'conflict':'');
 add(card,'b',g.topic+'　');add(card,'span',g.conflict?'方案有分歧':'待确认','badge');
 for(const o of g.options){
 add(card,'p',friendly(o.agent)+' · '+o.body);
 add(card,'small','有效至 '+new Date(o.expires*1000).toLocaleString()+'　');
 const button=add(card,'button','采纳此方案');
 button.disabled=d.locked;
 button.onclick=()=>{
 if(confirm('采纳 '+friendly(o.agent)+' 的方案并撤下同主题的其他候选？\n'+o.body))
 run('adoptDraft',{topic:g.topic,stamp:g.stamp,version:o.version});
 };
 }
 const clear=add(card,'button','全部撤下');clear.disabled=d.locked;
 clear.onclick=()=>{if(confirm('撤下 '+g.topic+' 的全部候选？原有决定会保留。'))run('discardDrafts',{topic:g.topic,stamp:g.stamp})};
 }
}
$('watchStart').onclick=()=>{pick('folder',folder=>{if(confirm('允许检查已登记文件的状态？\n'+folder))run('watch',{folder})})};
$('watchStop').onclick=()=>run('watch',{folder:''});
let sourceRequest=0;
function closeOriginals(){sourceRequest++;$('turns').replaceChildren();$('originals').hidden=true}
$('closeOriginals').onclick=closeOriginals;
async function showSources(agent,before){
 closeOriginals();
 const id=sourceRequest;
 try{
 const {rows}=await control('sources',{agent,before});
 if(id!==sourceRequest||page!=='connections'||$('panel').hidden)return;
 const view=$('turns');
 $('originals').hidden=false;
 add(view,'b',agent);
 if(!rows.length)add(view,'p','没有更早的已授权片段。');
 for(const r of rows){
 const item=add(view,'details','');
 add(item,'summary',(r.role==='user'?'用户':'助手')+' · '+new Date(r.at*1000).toLocaleString());
 add(item,'pre',r.body);
 add(item,'small','SHA-256 '+r.hash+' · '+(r.revisions||'未关联到共享进度'));
 add(item,'button','移除原文').onclick=()=>{
 if(confirm('只移除这条本机原文？对应的共享进度和备份仍会保留。')){
 closeOriginals();run('eraseTurn',{agent,id:r.id,hash:r.hash,confirm:'删除原文'});
 }};
 }
 if(rows.length===8)add(view,'button','更早的片段').onclick=()=>showSources(agent,rows[7].id);
 $('originals').scrollIntoView({block:'nearest'});
 }catch(e){say(e.message,true)}
}
let connectionStamp='';function statusCards(d){
 const key=JSON.stringify([d.locked,d.mcp,d.links,d.agents,d.privateHost]);if(key===connectionStamp)return;connectionStamp=key;
 $('links').replaceChildren();$('retired').replaceChildren();
 if(!d.links.length&&!d.mcp)add($('links'),'p','还没有连接。点击「添加 Agent」，按提示把配置放到客户端设置里。','empty');
 if(d.mcp)add($('links'),'article',d.base+' · 默认 MCP · '+(d.mcp?'通道在线':'未检测到活跃通道'));
 for(const b of d.links){
 const card=add($('links'),'article','');
 add(card,'b',friendly(b.agent)+'　');add(card,'span',b.status,b.status==='MCP 通道在线'?'badge online':'badge');
 if(b.client==='mcp'){
 const online=b.status==='MCP 通道在线',read=b.access.last_read;
 add(card,'p',online?(read?'已读取项目记忆':'已连通，等待第一次读取'):read?'当前离线。重新打开客户端后再检查。':'尚未连通。请检查客户端配置并重启。');
 if(!d.locked){
 const resume=add(card,'button',online?'验证读取':read?'查看连接设置':'继续连接','plain');
 resume.onclick=()=>run('resumeMcp',{agent:b.agent},presentConfig);
 if(d.desktop?.current?.folder){
 const tools=add(card,'details','');add(tools,'summary','配置客户端与协作说明');
 const area=add(tools,'div','');
 tools.ontoggle=async()=>{
 if(!tools.open||area.childElementCount)return;
 try{
 const {targets}=await control('clientTargets',{agent:b.agent});
 add(area,'p','请先关闭客户端。选择文件预览更改，已添加的片段也可在这里移除。');
 add(area,'button','统一预览已找到的客户端与协作说明','primary').onclick=async()=>{
 const input={agent:b.agent,client:'detected'};
 try{
 const plan=await control('previewClient',input);
 const dlg=add(area,'dialog','');
 add(dlg,'h2','将更新 '+plan.count+' 个文件');
 const text=add(dlg,'pre',plan.preview);text.className='batchPreview';
 add(dlg,'button','取消').onclick=()=>dlg.close();
 if(plan.count)add(dlg,'button','确认备份并写入','primary').onclick=()=>{
 dlg.close();run('applyClient',{...input,ticket:plan.ticket});
 };
 dlg.onclose=()=>dlg.remove();dlg.showModal();
 }catch(e){say(e.message,true)}
 };
 for(const t of targets){
 add(area,'button',t.label+(t.exists?' · 已找到':' · 可创建'),'plain').onclick=async()=>{
 const input={agent:b.agent,client:t.key};
 try{
 const plan=await control('previewClient',input);
 if(confirm(plan.preview+'\n\n确认应用以上更改？'))await run('applyClient',{...input,ticket:plan.ticket});
 }catch(e){say(e.message,true)}
 };
 add(area,'small',t.path);
 }
 }catch(e){say(e.message,true)}
 };
 }
 }
 }else add(card,'p',b.folder||b.client.toUpperCase());
 if(d.links.filter(x=>x.agent===b.agent).length>1)add(card,'p',errors.AMBIGUOUS_CONNECTION,'bad');
 if(b.at)add(card,'small',b.event+' · '+new Date(b.at).toLocaleString());
 const m=b.access,when=v=>v?new Date(v*1000).toLocaleString():'暂无';
 const modeNames={priority:'河图优先',compatible:'兼容',exclusive:'独占（宿主声明）'};
 const detail=add(card,'div','');detail.className='access';
 add(detail,'p',modeNames[m.mode]+'　·　'+(b.client==='mcp'?(m.last_resume?'收到恢复事件':'工具通道，自动接续未验证'):'会话事件')+'　·　原文留存'+(m.capture?'已开启':'关闭'));
 add(detail,'small','读取 '+when(m.last_read)+'　 写入 '+when(m.last_write)+'　 恢复请求 '+when(m.last_resume));
 const disclosure=add(detail,'details','');add(disclosure,'summary','接续设置、原文与断开连接');add(disclosure,'small','服务名　'+b.agent);const choices=add(disclosure,'div','');
 for(const [mode,label] of Object.entries(modeNames)){
 if(mode==='exclusive'&&b.client!=='mcp')continue;
 const opt=add(choices,'button',label);opt.disabled=d.locked||mode===m.mode;
 opt.onclick=()=>{
 if(mode==='exclusive'&&!confirm('仅适用于已关闭原生长期记忆的事件适配器。河图只能验证宿主声明，工具调用仍需客户端支持。继续？'))return;
 run('access',{agent:b.agent,mode,capture:!!m.capture});
 };
 }
 const capture=add(choices,'button',m.capture?'停止留存':'留存原文');capture.disabled=d.locked;
 capture.onclick=()=>{
 if(!m.capture&&!confirm('仅在获得参与者授权后开启。符合条件的输入和回复将加密保存在本机项目库。密钥保存在同目录，旧原文仍可能为明文，控制中心可查看。不会补录旧对话。'))return;
 run('access',{agent:b.agent,mode:m.mode,capture:!m.capture});
 };
 add(choices,'button','回查原文').onclick=()=>showSources(b.agent);
 const button=add(choices,'button','断开连接');button.disabled=d.locked;
 button.onclick=()=>{
 if(!confirm('断开 '+friendly(b.agent)+' 的此连接？历史记录会保留。'))return;
 const folder=b.client!=='mcp'&&!b.folder?prompt('旧连接需要原工作目录'):'';
 closeOriginals();run('disconnect',{agent:b.agent,name:b.name,folder},clearConfig);
 };
 }
 for(const a of d.agents){
 const card=add($('retired'),'article','');
 add(card,'p',a.agent_id+' · '+(a.disabled?'已注销，外部副本未核实':a.pending+' 项未结任务'));
 if(a.disabled){
 if(d.privateHost)add(card,'button','清除本机私有库').onclick=()=>{
 const check=prompt('请先关闭私有库。不可撤销，请输入 清除 '+a.agent_id);
 if(check==='清除 '+a.agent_id)run('purge',{agent:a.agent_id,confirm:check});
 };
 else add(card,'small','当前宿主未提供私有库位置和密钥，无法核实清除。');
 continue;
 }
 add(card,'button','先备份项目').onclick=openBackup;
 const btn=add(card,'button','注销身份');
 btn.disabled=d.locked||a.pending>0||d.links.some(b=>b.agent===a.agent_id);
 btn.onclick=()=>{const check=prompt('永久注销会删除该身份在本机留存的原文。请输入 '+a.agent_id);if(check===a.agent_id)run('retire',{agent:check,confirm:check})};
 }
}
const budgetLevels=${JSON.stringify(
  Array.from({ length: 101 }, (_, i) => {
    const p = budgetAt(i);
    return [p.count, p.chars, p.search, p.excerpt, p.seconds];
  }),
)};
function showBudget(){
 const level=Number($('level').value),[count,chars,search,excerpt,seconds]=budgetLevels[level];
 const selected=Object.entries(info.policies).find(([,p])=>p.level===level);
 for(const el of document.querySelectorAll('input[name=budget]'))el.checked=el.value===selected?.[0];
 $('budgetValue').textContent=(selected?.[1].title||'自定义')+'　'+level+' / 100';
 $('effect').textContent=selected?.[1].detail||(level<50?'少带入历史，长记录可用 recall_full 展开。':level<75?'增加主动搜索的覆盖范围，缩短重复提醒间隔。':'增加自动带入的历史，每轮都可能重复提醒。');
 $('preview').textContent=(count?'自动 '+count+' 条 × '+chars+' 字符':'不自动附加历史')+'　·　MCP '+search+' 条 × '+excerpt+' 字符'+(count?'　·　'+(seconds&&$('prefixReuse').checked?seconds+' 秒内跳过重复片段':'允许重复提醒'):'');
}
$('level').oninput=showBudget;$('prefixReuse').onchange=showBudget;
async function refreshStatus(){
 if($('panel').hidden)return;
 const seq=++statusSeq;
 try{
 const d=await control('status',{logs:page==='diagnosis',usage:page==='options'});
 if(seq!==statusSeq)return;
 info=d;
 Object.assign(errors,d.messages);
 $('diagnostic').onclick=()=>{
   if(!d.diagnostic)return;
   const link=document.createElement('a');
   link.href=URL.createObjectURL(new Blob([JSON.stringify(d.diagnostic,null,2)],{type:'application/json'}));
   link.download='HeTu-diagnostics.json';link.click();setTimeout(()=>URL.revokeObjectURL(link.href),1000);
 };
 const stages=[['READY','待开始'],['RUNNING','进行中'],['WAITING','待验收'],['COMPLETED','已完成']];
 const counts=stages.map(([state])=>Number(d.counts.find(t=>t.state===state)?.n||0));
 const total=counts.reduce((sum,n)=>sum+n,0),pct=total?Math.floor(100*counts[3]/total):0;
 $('completion').textContent=total?'完成 '+counts[3]+' / '+total+' 项 · '+pct+'%':'暂无任务';
 $('completionBar').value=pct;
 $('totals').replaceChildren();stages.forEach(([,label],i)=>{const cell=add($('totals'),'span',label);add(cell,'b',counts[i])});
 $('watchInfo').textContent=d.watch||'尚未授权';$('saveOptions').disabled=d.locked;
 $('watchStop').disabled=d.locked||!d.watch;
 $('watchStart').disabled=d.locked;
 $('changedFiles').replaceChildren();
 for(const row of d.changes)add($('changedFiles'),'p',row.topic+' · '+new Date(row.changed*1000).toLocaleString());
 $('modelHealth').textContent=(d.semantic?(!d.model.nativeReady?'系统不支持 BGE，使用轻量模型':d.model.cooldown?'暂时回退规则':d.model.loaded?'已加载':'按需加载'):'已关闭')+' · 队列 '+d.model.waiting+' / '+d.model.capacity+' · 控制中心进程内存 '+d.model.rss+' MiB';
 const maintenance=$('cleanupStatus');maintenance.replaceChildren();
 if(d.cleanup?.pending){
   add(maintenance,'p','有 '+d.cleanup.pending+' 项已登记的附件清理尚未完成。');
   if(!d.locked)add(maintenance,'button','重试待处理的清理').onclick=()=>run('retryCleanup');
   for(const job of d.cleanup.dead){
     add(maintenance,'p','清理任务 '+job.id+' 已失败 '+job.attempts+' 次。请先检查权限和磁盘。');
     if(!d.locked)add(maintenance,'button','重新排队 '+job.id).onclick=()=>run('retryCleanup',{job:job.id});
   }
 }
 renderStudio(d);
 statusCards(d);
 collaborationCards(d);
 if(d.usage){
 const u=d.usage;
 $('usage').textContent=u.samples?u.samples+' 次输出　·　'+u.chars+' 字符　·　跳过 '+u.reused+' 条重复记忆'+(u.measured?'　·　已计量 '+u.measured+' 次，共 '+u.tokens+' Token，上限裁掉 '+u.clipped+' Token':'')+(u.bounded?'　·　另有 '+u.bounded+' 次短输出合计不超过 '+u.upperBound+' Token':''):'暂无记录。接入 Agent 后，试着搜索一条记忆。';
 }
 if(page==='options'&&needsOptions){
 needsOptions=false;$('modes').replaceChildren();
 for(const [key,p] of Object.entries(d.policies)){
 const card=add($('modes'),'article',''),label=add(card,'label','');
 const radio=add(label,'input','');radio.type='radio';radio.name='budget';radio.value=key;radio.checked=d.mode===key;
 label.append(' '+p.title);
 add(card,'p',key==='balanced'?'50 · 默认':p.level+' · '+({minimal:'按需查询',compact:'局部修改',full:'排查问题',maximum:'恢复背景'})[key]);
 card.onclick=e=>{if(!e.target.closest('label'))radio.click()};radio.onchange=()=>{$('level').value=p.level;showBudget()};
 }
 for(const id of ['advice','semantic','autoSave','prefixReuse','vectorInt8'])$(id).checked=d[id];
 $('semantic').disabled=!d.model.nativeReady;
 if($('semantic').disabled)$('semantic').checked=false;
 $('level').value=d.budget.level;$('tokenCap').value=d.tokenCap;showBudget();
 }
 }catch(e){if(seq===statusSeq){lastCollaboration='';connectionStamp='';$('pendingWork').replaceChildren();$('liveWork').replaceChildren();$('links').replaceChildren();$('retired').replaceChildren();metricState='';$('metrics').replaceChildren();clearConfig();lastOffers='';$('offers').replaceChildren();say('监测不可用，状态未知。'+e.message,true)}}
}
for(const [tab,delay] of [['collab',3000],['other',10000]])setInterval(()=>{
 if(!document.hidden&&!working&&!$('panel').hidden&&(['connections','collab'].includes(page)||$('requestHelp').open)===(tab==='collab'))refreshStatus();
},delay);
$('enroll').onclick=()=>{
 if(!info||working)return;
 $('grantScope').textContent='允许这个 Agent 读写「'+info.desktop.current.title+'」的共享记忆？\n'+(info.desktop.current.folder||info.root);
 $('label').value='';$('addLink').showModal();
};
$('skipAdd').onclick=()=>$('addLink').close();
$('addForm').onsubmit=e=>{
 e.preventDefault();if(working)return;
 $('addLink').close();run('enroll',{client:'mcp',label:val('label')},presentConfig);
};
function validateCap(){
 const cap=$('tokenCap'),n=Number(cap.value);
 cap.setCustomValidity(n>0&&n<128?'请填 0 使用默认值，或输入 128 到 32768 的整数。':'');
}
$('tokenCap').oninput=validateCap;
$('saveOptions').onclick=()=>{
 validateCap();
 const cap=$('tokenCap'),n=Number(cap.value);
 if(!cap.reportValidity())return;
 return run('preferences',{level:Number(val('level')),tokenCap:n,prefixReuse:$('prefixReuse').checked,vectorInt8:$('vectorInt8').checked,advice:$('advice').checked,autoSave:$('autoSave').checked,semantic:$('semantic').disabled?info.semantic:$('semantic').checked});
};
$('check').onclick=()=>run('check');
function invalidate(){reviewed='';$('publish').disabled=true;$('reviewHint').textContent='请点击「预览文件」核对清单，再确认导出。'}
$('sourceDir').oninput=()=>{invalidate();excluded=[];$('manifest').replaceChildren()};
$('kind').onchange=()=>{invalidate();$('handoffBackup').hidden=val('kind')!=='handoff';$('scope').textContent={clean:'仅源码。无河图记忆、任务或授权。',copy:'包含共享记录与任务，原库继续可写。两份数据独立，不自动同步。',handoff:'包含共享记录与任务。成功后原库永久只读。请先备份并停止其他写入。'}[val('kind')]};
$('kind').onchange();
const selection=()=>({folder:val('sourceDir'),exclude:excluded});
$('review').onclick=()=>{
 invalidate();const folder=val('sourceDir');
 run('review',selection(),r=>{
 if(folder!==val('sourceDir'))return;
 const el=$('manifest');el.replaceChildren();
 add(el,'p',r.files.length+' 个文件 · '+r.size+' 字节 · '+r.digest);
 const box=add(el,'details','');box.open=true;add(box,'summary','查看或排除文件');const list=add(box,'div','','filelist');
 for(const name of r.files){const label=add(list,'label','');const c=add(label,'input','');c.type='checkbox';c.checked=true;label.append(' '+name);c.onchange=()=>{invalidate();$('reviewHint').textContent='文件选择已改变。请再次点击「预览文件」，核对更新后的清单。';excluded=c.checked?excluded.filter(s=>s!==name):[...excluded,name]} }
 const omitted=add(el,'details','');add(omitted,'summary','已排除 '+r.skipped.length+' 项');add(omitted,'pre',r.skipped.map((name,i)=>name+'　·　'+(r.reasons?.[i]||'不在导出范围')).join('\n'));
 reviewed=r.digest;$('publish').disabled=false;$('reviewHint').textContent='已核对 '+r.files.length+' 个文件。';
 });
};
$('publish').onclick=()=>{
 const kind=val('kind');if(!reviewed||!confirm($('scope').textContent+' 确认已检查文件清单和敏感内容？'))return;
 const check=kind==='handoff'?prompt('不可逆。请输入 移交 '+info.project):'';
 if(kind==='handoff'&&check!=='移交 '+info.project)return;
 run(kind,{...selection(),output:val('outputDir'),digest:reviewed,confirm:check},delivery);invalidate();
};
$('receive').onclick=()=>{if(confirm('确认已从可信渠道核对回执，且不是过时的副本？'))run('import',{receipt:val('receipt'),keyPath:val('keyPath'),destination:val('destination')},received)};
`;
