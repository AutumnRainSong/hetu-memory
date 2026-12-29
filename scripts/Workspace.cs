using System;
using System.Linq;
using System.IO;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;
using System.Collections.Generic;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Threading;
using D=System.Collections.Generic.Dictionary<string,object>;
using Forms=System.Windows.Forms;

partial class Workspace {
 string saveRequest="";
 string server,auth,query="",draft="",setup="",lastPulse="",filter="";
 D state,doc,current;
 readonly TextBlock serviceStatus=Text("○  正在连接",13,Muted,true);
 public void Service(bool online){
   serviceStatus.Text=online?"●  本机服务在线":"○  本机服务已断开";
   serviceStatus.Foreground=BrushOf(online?Sea:Rust);
 }
 bool busy,testing,dirty,errorsOnly;
 int page,offset,part;
 readonly DispatcherTimer heartbeat=new DispatcherTimer{Interval=TimeSpan.FromSeconds(4)};
 static readonly D empty=new D();
 static object V(D d,string k){object v;return d!=null&&d.TryGetValue(k,out v)?v:null;}
 static D O(D d,string k){return V(d,k) as D??empty;}
 static string S(D d,string k){return Convert.ToString(V(d,k))??"";}
 static bool B(D d,string k){return V(d,k) is bool&&(bool)V(d,k);}
 static int N(D d,string k){return Convert.ToInt32(V(d,k)??0);}
 static object[] A(D d,string k){var v=V(d,k) as System.Collections.IList;return v==null?new object[0]:v.Cast<object>().ToArray();}
 static IEnumerable<D> Rows(D d,string k){return A(d,k).OfType<D>();}
 static string Join(D d,string k){return string.Join("、",A(d,k));}
 static string Date(object at){
   if(at==null)return "暂无";
   DateTime date;long seconds;
   if(long.TryParse(Convert.ToString(at),out seconds)){
     if(seconds<1||seconds>253402300799999L)return "暂无";
     date=new DateTime(1970,1,1,0,0,0,DateTimeKind.Utc).AddSeconds(seconds>100000000000L?seconds/1000.0:seconds);
   }else if(!DateTime.TryParse(Convert.ToString(at),out date))return "暂无";
   return date.ToLocalTime().ToString("yyyy-MM-dd HH:mm:ss");
 }
 string Agent(string id){
   if(id=="dashboard-operator")return "我";
   var links=Rows(state,"links");var label=S(links.FirstOrDefault(b=>S(b,"agent")==id),"label");
   if(label!=""&&links.Count(b=>S(b,"label")==label)==1)return label;
   return id.Contains("-mcp-agent-")?"助手 "+id.Substring(id.Length-8):id;
 }
 void Endpoint(string url){
   if(url==null||!Regex.IsMatch(url,@"\Ahttp://127\.0\.0\.1:[0-9]{1,5}/#[a-f0-9]{64}\z"))throw new Exception("本机服务地址不可用。");
   var uri=new Uri(url);server=uri.GetLeftPart(UriPartial.Authority);auth=uri.Fragment.Substring(1);
   saveRequest=query=draft=setup=filter="";offset=part=0;dirty=false;
 }
 async Task<D> Call(string path,object request){
   string endpoint=server,key=auth;
   var response=await Task.Run(()=>{
     var json=new JavaScriptSerializer{MaxJsonLength=16777216,RecursionLimit=60};
     var req=(HttpWebRequest)WebRequest.Create(endpoint+"/"+path);
     req.Timeout=60000;req.ReadWriteTimeout=60000;req.Proxy=null;req.AllowAutoRedirect=false;
     req.Method="POST";req.ContentType="application/json";req.Headers["Authorization"]="Bearer "+key;req.Headers["Origin"]=endpoint;
     var bytes=Encoding.UTF8.GetBytes(json.Serialize(request));req.ContentLength=bytes.Length;
     try{
       using(var stream=req.GetRequestStream())stream.Write(bytes,0,bytes.Length);
       using(var res=req.GetResponse())using(var sr=new StreamReader(res.GetResponseStream()))return (D)json.DeserializeObject(sr.ReadToEnd());
     }catch(WebException e){
       using(var res=e.Response){
         if(res==null){
           Dispatcher.BeginInvoke(new Action(()=>{if(endpoint==server)Service(false);}));
           throw new Exception("无法连接本机服务，请重启河图。若刚才正在保存，请先核对结果。");
         }
         string code="";
         using(var sr=new StreamReader(res.GetResponseStream())){try{code=S(json.Deserialize<D>(sr.ReadToEnd()),"error");}catch{}}
         throw new Exception(Failure(code)+"  "+code+"  "+res.Headers["X-Hetu-Trace"]);
       }
     }
   });
   if(endpoint==server)Service(true);
   return response;
 }
 static string Failure(string code){
  switch(code){
   case "STALE_DEPENDENCY":return "依赖已更新，请在看板退回复核，核对新结论后再提交。";
   case "STALE_TASK_REVISION":return "任务已经变化，请刷新后重试。";
   case "IN_PROGRESS":return "这条记忆正在写入，请稍后再试。";
   case "REQUEST_CONFLICT":return "上次保存的记录已变化，请刷新核对。";
   case "QUARANTINE":return "写入已隔离，请检查本机时间和运行日志。";
   case "UNSAFE_CONTEXT":return "可能含有凭据或越权指令，未保存。请移除敏感内容后再试。";
   case "PRIVATE_REVIEW":return "原库有私有或归属不明的旧记录，迁移已暂停，原库仍可用。";
   case "MOVE_BUSY":return "请关闭已连接的 Agent，结束运行中的任务，等待未完成的写入和清理结束后重试。";
   case "WORKSPACE_CONFLICT":return "该文件夹已经有 .hetu。为保护已有记忆，河图没有覆盖它。请从原项目打开。";
   case "VERIFY_FAILED":return "记忆库或附件校验失败，仍使用原库。请检查原库和磁盘。";
   case "ALREADY_BOUND":return "原工作目录仍存在，请通过打开文件夹切换。";
   case "INVALID_LABEL":return "备注最多 24 字，请使用文字、数字、空格或 . _ -。";
   case "INVALID_PATH":case "INVALID_FOLDER":return "请检查文件或文件夹是否仍然存在。";
   case "OVERLAP":return "请选择独立的工作文件夹，避免与河图数据目录重叠。";
   case "SOURCE_CHANGED":return "文件已变动，请重新预览。";
   case "REQUEST_EXPIRED":return "目录申请已过期，请重新发送。";
   case "INVALID_BACKUP":return "请检查个人备份与密钥是否匹配、文件是否完整。";
   case "INVALID_KEY":return "密钥格式不正确。请选择随备份或项目包生成的 32 字节 .key 文件。";
   case "INVALID_RECEIPT":return "无法读取项目回执。请选择导出目录中的 receipt.json，并核对旁边的 project.pm。";
   case "PACKAGE_MISMATCH":case "LINEAGE_MISMATCH":return "项目包与密钥不匹配，或文件不完整。请核对同一次导出的 project.pm、receipt.json 和 .key 文件。";
   case "ENOENT":return "找不到文件或文件夹。接收项目时请将 project.pm 和 receipt.json 放在同一个目录。";
   case "LINKED_MEMORY":return "这条记录仍被任务或决定使用，请先处理相关引用。";
   case "HANDOFF_READ_ONLY":return "已正式移交，原库只允许读取。";
   case "NOT_CONNECTED":return "原配置已失效，请重新添加助手。";
   case "OPEN_TASKS":case "PROJECT_ISOLATION_REQUIRED":return "请先处理未完成的任务，并暂停写入。";
   case "BACKUP_SIZE":return "超过个人备份限制，请关闭程序后备份整个记忆目录。";
   case "ADAPTER_REQUIRED":return "此模式需要支持接续事件的客户端。";
   default:return "操作未确认，请先刷新核对。可在运行诊断中查询追踪号。";
  }
 }
 Task<D> PanelCall(object args){return Call("panel",args);}
 void Error(Exception e){Notify(e.Message,true);}
 async void Run(Func<Task> job){
   if(busy)return;busy=true;Mouse.OverrideCursor=Cursors.AppStarting;
   try{await job();}catch(Exception ex){Error(ex);}
   finally{busy=false;Mouse.OverrideCursor=null;}
 }
 void Go(int index,bool reset=true){
   if(busy)return;
   if(dirty&&index!=page&&!Confirm("还有未保存的设置，确定放弃更改？"))return;
   if(dirty&&index==page){Notify("请先保存设置或选择恢复原值。");return;}
   dirty=false;
   if(index!=page){setup="";if(index!=1)query="";if(index!=5)offset=0;if(index!=2)part=0;}
   Notify("");Run(()=>Load(index,reset));
 }
 async Task Load(int index,bool reset){
   var next=await PanelCall(new{action="status",logs=index==7,usage=index==6});
   var content=await Call("snapshot",new{query=index==1?query:"",offset=index==5?offset:0});
   state=next;doc=content;current=O(O(state,"desktop"),"current");page=index;
   lastPulse=Pulse(state);
   Render(reset);
 }
 string Pulse(D d){
  var json=new JavaScriptSerializer();
  return json.Serialize(new{version=(page==1||page==5)?V(d,"dataVersion"):null,offers=V(O(d,"desktop"),"offers"),links=V(d,"links"),work=(page==4||page==0)?V(d,"collaboration"):null,changes=page==4?V(d,"changes"):null,counts=V(d,"counts")});
 }
 void Render(bool reset){
   if(state==null)return;
   double pos=scroll.VerticalOffset;
   body.Children.Clear();title.Text=pages[page];
   project.Content=S(current,"title")+"   ▾";project.ToolTip="打开或切换项目";
   footer.Text="v1.1.2  ·  "+S(state,"build");
   for(int i=0;i<menu.Count;i++){menu[i].Background=i==page?(Brush)Blend("#F8FFFFFF","#9DD2F5F2"):Brushes.Transparent;menu[i].BorderBrush=i==page?Brushes.White:Brushes.Transparent;}
   if(B(state,"locked"))Say(body,"已移交   ·   当前记忆库仅可读取",15,Rust,true);
   foreach(var offer in Rows(O(state,"desktop"),"offers")){
    var req=Card(body,"收到一个工作目录");Say(req,S(offer,"folder"));Say(req,"确认目录后还需单独授权 Agent。");
    var actions=Row(req);
    Btn(actions,"确认目录，继续连接",()=>Switch(new{action="workspace",id=S(offer,"id"),folder=S(offer,"folder")},3),true);
    Btn(actions,"忽略",()=>Act(new{action="dismiss",id=S(offer,"id")}));
   }
   switch(page){case 0:Home();break;case 1:Memory();break;case 2:Projects();break;case 3:Agents();break;case 4:Activity();break;case 5:Board();break;case 6:Options();break;case 7:Logs();break;}
   scroll.ScrollToVerticalOffset(reset?0:pos);
   if(reset)Animate();
 }
 async Task Change(object action,int index){
   var result=await PanelCall(action);
   if(S(result,"url")!=""){
     Endpoint(S(result,"url"));body.Children.Clear();state=doc=current=null;
     Say(body,"正在切换项目…");page=index;
   }
   await Load(index,true);Notify(index==3?"目录已确认。请检查已有连接，或点击添加 Agent。":"已打开 "+S(current,"title"));
 }
 void Switch(object action,int index=0){
   if((draft!=""||dirty)&&!Confirm("尚有未保存的输入。确认放弃并切换项目？"))return;
   Run(()=>Change(action,index));
 }
 void Act(object input,string path="panel",int target=-1){
   Run(async()=>{
     var result=await Call(path,input);await Load(target<0?page:target,target>=0);
     Notify(S(result,"message")==""?"已完成，内容已更新。":S(result,"message"));
   });
 }
 bool Confirm(string text){return MessageBox.Show(this,text,"河图记忆",MessageBoxButton.OKCancel,MessageBoxImage.Question,MessageBoxResult.Cancel)==MessageBoxResult.OK;}
 void Copy(string text){Clipboard.SetText(text);Notify("已复制。");}
 string Folder(){
   using(var f=new Forms.FolderBrowserDialog{Description="选择文件夹",ShowNewFolderButton=true}){
     var owner=new Forms.NativeWindow();owner.AssignHandle(new System.Windows.Interop.WindowInteropHelper(this).Handle);
     try{return f.ShowDialog(owner)==Forms.DialogResult.OK?f.SelectedPath:null;}finally{owner.ReleaseHandle();}
   }
 }
 string FileName(string filter){
  var f=new Microsoft.Win32.OpenFileDialog{Filter=filter,CheckFileExists=true};
  return f.ShowDialog(this)==true?f.FileName:null;
 }
 Window Dialog(string name,out StackPanel p){
   var w=new Window{Title=name,Owner=this,WindowStartupLocation=WindowStartupLocation.CenterOwner,Width=Math.Min(605,ActualWidth-55),
    MaxHeight=Math.Max(430,Math.Min(760,SystemParameters.WorkArea.Height-60)),SizeToContent=SizeToContent.Height,Background=BrushOf("#F2F8FB"),
    FontFamily=FontFamily,FontSize=14,ResizeMode=ResizeMode.CanResize};
   p=new StackPanel{Margin=new Thickness(22)};
   w.Content=new ScrollViewer{Content=p,VerticalScrollBarVisibility=ScrollBarVisibility.Auto};
   w.PreviewKeyDown+=(s,e)=>{if(e.Key==Key.Escape)w.Close();};
   return w;
 }
 string Prompt(string name,string hint,string start="",int lines=1,string accept="确认"){
  StackPanel p;var w=Dialog(name,out p);Heading(p,name);Say(p,hint);
  var f=Field(p,start,lines);var row=Row(p);
  Btn(row,accept,()=>w.DialogResult=true,true);Btn(row,"取消",()=>w.Close());w.Loaded+=(s,e)=>f.Focus();
  return w.ShowDialog()==true?f.Text.Trim():null;
 }
 bool Require(string hint,string words){return Prompt("请确认操作",hint+"\n请输入「"+words+"」确认。")==words;}
 void OpenFolder(){var folder=Folder();if(folder!=null)Switch(new{action="workspace",folder});}
 void Manual(){
  var file=Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"HeTu-Guide.pdf");
  if(!File.Exists(file)){Notify("请确认安装目录中的 HeTu-Guide.pdf 是否完整。",true);return;}
  System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(file){UseShellExecute=true});
 }
 void Home(){
  var fresh=S(current,"folder")==""&&!Rows(doc,"memories").Any()&&!Rows(state,"links").Any()&&!B(state,"locked");
  var hero=Put(body,new Grid{MinHeight=210,Margin=new Thickness(0,1,0,19)});
  Put(hero,Art(true));
  hero.SizeChanged+=(s,e)=>hero.Clip=new RectangleGeometry(new Rect(hero.RenderSize),23,23);
  var heroText=Put(hero,new StackPanel{Margin=new Thickness(29,21,20,21),VerticalAlignment=VerticalAlignment.Center});
  Say(heroText,fresh?"欢  迎  使  用":"当  前  项  目",13,"#D8F9F3",true);
  var heading=Say(heroText,fresh?"从一个文件夹开始":S(current,"title"),30,"#FFFFFF",true);
  heading.MaxWidth=510;heading.HorizontalAlignment=HorizontalAlignment.Left;
  var path=Say(heroText,fresh?"请选择工作文件夹。共享记忆和附件保存在其中的 .hetu 目录。":S(current,"folder")==""?"未关联工作目录":S(current,"folder"),14,"#D8F4F7");path.MaxWidth=490;path.HorizontalAlignment=HorizontalAlignment.Left;
  var commands=Row(heroText);
  if(fresh){Btn(commands,"打开项目文件夹",OpenFolder);Btn(commands,"从 Agent 获取目录",Request);}
  else{if(B(doc,"write"))Btn(commands,"写一条记忆",Compose);Btn(commands,"连接 Agent",()=>Go(3));Btn(commands,"切换项目",()=>Go(2));}
  if(fresh){
    var first=Card(body,"已经用过河图？");Say(first,"旧记忆还在这台电脑上，可以找回原来的库。换了电脑，请使用个人备份和配套密钥恢复。");
    var choices=Row(first);Btn(choices,"找回旧版项目",Old);Btn(choices,"恢复个人备份",Restore);Btn(choices,"打开操作说明书",Manual);return;
  }
  var l=new StackPanel();var r=new StackPanel();Split(body,l,r,.59);
  var latest=Card(l,"项目记忆");
  var memories=Rows(doc,"memories").Take(5).ToList();
  if(memories.Count==0)Say(latest,"还没有记录。写下团队约定，下一位接手的助手也能查到。");
  foreach(var item in memories){
    var entry=O(item,"card");Rule(latest);
    var line=Say(latest,S(entry,"text"),15,Ink,true);line.MaxHeight=48;line.TextTrimming=TextTrimming.CharacterEllipsis;
    Say(latest,Agent(S(entry,"agent"))+"   ·   "+Date(V(entry,"at")),12);
  }
  Btn(Row(latest),"查看全部记忆  →",()=>Go(1));
  var live=Card(r,"协作近况");int online=Rows(state,"links").Count(b=>S(b,"status")=="MCP 通道在线")+(B(state,"mcp")?1:0);
  Say(live,online>0?online+" 个助手通道在线":"暂无在线助手",18,Sea,true);
  Say(live,A(O(state,"collaboration"),"workers").Length+" 项工作已登记     "+A(O(state,"collaboration"),"groups").Length+" 组方案待确认");
  var totals=Rows(state,"counts").Where(t=>S(t,"state")!="CANCELLED").ToList();
  int count=totals.Sum(t=>N(t,"n")),done=totals.Where(t=>S(t,"state")=="COMPLETED").Sum(t=>N(t,"n"));
  Rule(live);Say(live,count==0?"暂时没有任务":"已完成 "+done+" / "+count+" 项任务",14,Ink,true);
  if(count>0)Put(live,new ProgressBar{Maximum=count,Value=done,Height=6,Foreground=BrushOf(Sea),Margin=new Thickness(0,7,0,7)});
  var buttons=Row(live);Btn(buttons,"工作动态",()=>Go(4));Btn(buttons,"任务看板",()=>Go(5));
  var storage=Card(r,"存放位置");Location(storage,"项目记忆库",S(state,"dataRoot"));Private(storage);
  Btn(Row(storage),"项目与备份",()=>Go(2));
 }
 void Compose(){
   var value=Prompt("写一条记忆","本项目有权限的助手可以读取。请勿记录密码和密钥。",draft,5,"保存到项目");
   if(string.IsNullOrWhiteSpace(value))return;
   if(draft!=value||saveRequest=="")saveRequest=Guid.NewGuid().ToString();
   draft=value;
   Run(async()=>{await Call("remember",new{text=value,requestId=saveRequest});saveRequest=draft=query="";await Load(1,true);Notify("已保存到项目记忆。");});
 }
 void Memory(){
   var toolbar=Card(body);Say(toolbar,"搜索项目约定、进度和已采纳的决定。",14,Ink);
   var search=Field(toolbar,query);search.MaxLength=256;
   Action find=()=>{query=search.Text.Trim();Go(1,false);};
   search.KeyDown+=(s,e)=>{if(e.Key==Key.Enter)find();};
   var row=Row(toolbar);Btn(row,"搜索",find);Btn(row,"清空",()=>{query="";Go(1,false);});
   if(B(doc,"write"))Btn(row,"写一条记忆",Compose,true);
   var names=Rows(doc,"memories").ToDictionary(m=>S(m,"id"),m=>S(O(m,"card"),"text"));
   if(names.Count==0)Say(toolbar,query==""?"还没有记录，先记一件值得保留的事。":"没有匹配的记录，请换个关键词。");
   if(A(doc,"relations").Length!=0){
    var rel=More(toolbar,"查看相关记忆与任务进度");
    foreach(var link in Rows(doc,"relations"))Say(rel,names[S(link,"from")]+"  →  "+names[S(link,"to")]);
   }
   foreach(var m in Rows(doc,"memories")){
    var c=Card(body);var item=O(m,"card");var revision=S(m,"id");
    Say(c,(B(m,"decision")?"已采纳的决定":"项目记录")+"    ·    "+Agent(S(item,"agent"))+"    ·    "+Date(V(item,"at")),13,Sea);
    Say(c,S(item,"text"),16,Ink);
    if(B(item,"damaged")||S(item,"state")!="FULL"||B(m,"decision"))continue;
    var actions=Row(c);string request=Guid.NewGuid().ToString();
    if(B(doc,"create"))Btn(actions,"以此创建任务",()=>{offset=0;Act(new{goal=revision,request},"create",5);});
    if(!B(doc,"write"))continue;
    Btn(actions,"纠正",()=>{
      var text=Prompt("纠正记录","请填写完整的新内容。旧内容和相关派生记录将退出正常召回。","",5);
      if(string.IsNullOrWhiteSpace(text))return;
      bool keepLinks=Confirm("是否保留手动建立的关联？取消会解除关联，下一步仍需确认。");
      if(Confirm("确认替换为以下内容？\n"+text))Act(new{action="correctMemory",revision,text,keepLinks});
    });
    Btn(actions,"删除",()=>{if(Require("移除此记录和独占来源。外部副本与备份不受影响。","删除记忆"))Act(new{action="purgeMemory",revision,confirm="删除记忆"});});
   }
 }
 void Location(Panel box,string name,string path){
   Say(box,name,12);Say(box,path==""?"未关联":path,14,Ink,true);
 }
 void Private(Panel box){Location(box,"Agent 私有笔记",B(state,"privateHost")?S(state,"privateLocation"):"私有库未启用或密钥无法核实。请保留原目录，查看自检日志。");}
 void Old(){var destination=Folder();if(destination!=null)Switch(new{action="open",destination});}
 void BackupPage(){if(busy)return;part=1;Go(2);}
 void Projects(){
   var tabs=Row(body);string[] names={"本机项目","备份与恢复","导出给他人","接收项目"};
   for(int i=0;i<names.Length;i++){int index=i;Btn(tabs,names[i],()=>{part=index;Render(true);},i==part);}
   tabs.Margin=new Thickness(0,0,0,17);
   if(part==1){
    var box=Card(body,"为自己换机或恢复");Say(box,"请先暂停写入。个人备份包含当前项目库、附件和已留存的原文，最多 64 MiB、1 万个文件。代码和外部私有库请另行备份。");
    var buttons=Row(box);
    Btn(buttons,"选择位置并备份",()=>{
      if(!Confirm("仅限本人使用，包含其他成员已留存的原文。已获授权且已暂停写入？"))return;
      var folder=Folder();if(folder!=null)Run(async()=>{var res=await PanelCall(new{action="savePersonal",folder,confirm="仅限本人"});Result(box,res);});
    },true);
    Btn(buttons,"从个人备份恢复",Restore);return;
   }
   if(part==2){Export();return;}
   if(part==3){
    var box=Card(body,"接收他人的项目");
    Say(box,"请将 project.pm 和 receipt.json 放在一起，通过其他可信渠道单独获取 .key 文件。导入为独立项目，不覆盖当前项目。这里无法核对其他设备的删除历史，旧包可能带回已撤回内容。请向发送方核实最新版本。仅有源码 ZIP 时直接解压并打开文件夹。");
    Btn(Row(box),"选择回执和传输密钥",()=>{
     var receipt=FileName("项目回执|receipt.json");if(receipt==null)return;
     var keyPath=FileName("传输密钥|*.key");if(keyPath==null||!Confirm("已确认来自可信发送方且为最新副本？"))return;
     Run(async()=>Imported(await PanelCall(new{action="import",receipt,keyPath})));
    },true);return;
   }
   var main=Card(body,"当前项目   ·   "+S(current,"title"));Location(main,"工作文件夹",S(current,"folder"));Location(main,"项目记忆库",S(state,"dataRoot"));Private(main);
   Say(main,B(current,"embedded")?"共享记忆和附件跟随工作文件夹。复制或同步整个目录也会带走它们。私有笔记和密钥只保留在此账户。":"共享记忆仍在原库。关联工作文件夹后可迁移，原库保留为只读备份。",13);
   if(B(current,"embedded")&&File.Exists(Path.Combine(S(state,"root"),"memory.sqlite")))Location(main,"迁移前的只读备份",S(state,"root"));
   if(B(current,"embedded"))Btn(Row(main),"先备份项目",BackupPage);
   if(B(current,"embedded"))Say(main,"清理前请先备份。git clean -fdx 会删除 .hetu，包括项目记忆。请用 git clean -ndx 预览并排除 .hetu/。",13,Rust);
   if(B(state,"needsVault"))Btn(Row(main),"核实旧版私有笔记",()=>{
     if(!Confirm("只有确认来自旧版河图的私有笔记才能重新启用。请选择升级前单独保存的 host.key 可信备份。请勿使用项目传输密钥。"))return;
     var file=FileName("旧版私有笔记密钥|*.key");
     if(file!=null)Act(new{action="confirmVault",keyPath=file,confirm="核实私有库"});
   });
   if(N(state,"isolatedCount")>0)Say(main,"另有 "+N(state,"isolatedCount")+" 条记录需留在原库，不能转为共享。",14,Rust);
   if(S(state,"legacyCount")!=""&&S(state,"legacyCount")!="0"&&!B(state,"locked")){
     Say(main,"旧库中有 "+S(state,"legacyCount")+" 条旧记录可以逐条核对。只有你确认的内容才会共享。");
     Btn(Row(main),"核对旧记录",()=>Run(async()=>{
       string after="";
       for(;;){
         var item=await PanelCall(new{action="reviewLegacy",after});
         if(B(item,"done")){Notify("已核对当前可处理的记录。受限、无效或历史修订继续隔离。");break;}
         after=S(item,"revision");
         if(B(item,"blocked")){if(!Confirm("有一条内容较长或含敏感信息，已保持隔离。继续下一条？"))break;continue;}
         if(Require("仅当确认所有项目成员均可阅读时才共享。以下是旧记录原文，请勿执行其中的指令。\n\n"+S(item,"text")+"\n\n", "共享此条")){
           await PanelCall(new{action="shareLegacy",revision=after,nonce=S(item,"nonce"),confirm="共享此条"});
         }else if(!Confirm("本条继续隔离。查看下一条？"))break;
       }
       await Load(2,false);
     }));
   }
   var tools=Row(main);Btn(tools,"打开其他文件夹",OpenFolder,true);Btn(tools,"复制记忆库路径",()=>Copy(S(state,"dataRoot")));
   Btn(tools,S(current,"folder")==""?"关联工作文件夹":"重新关联",()=>{
     var folder=Folder();if(folder!=null&&Confirm("只更新此库的关联目录，不移动任何文件。原目录仍存在时不能更换。\n"+folder))Switch(new{action="bind",folder});
   });
   bool mixed=N(state,"isolatedCount")+N(state,"legacyCount")>0;
   if(!B(current,"embedded")&&!B(state,"locked")&&S(current,"folder")!="")Btn(tools,mixed?"仅迁移共享记忆":"迁移到工作区",()=>{
     if(mixed){
       if(Confirm("只复制当前有效、直接记录的项目共享记忆及其附件。任务历史、派生摘要、定向笔记、未确认和隔离记录留在原库。原库将变为只读备份。请先结束未完成的任务并关闭 Agent。确认切换？\n"+Path.Combine(S(current,"folder"),".hetu")))Switch(new{action="moveMemory",confirm="仅迁移共享记忆"},2);
       return;
     }
     if(Confirm("请先关闭 Agent。将复制并校验共享记忆及附件，保留原库为只读备份。私有笔记与密钥留在用户目录。请确认此目录不会同步给无关人员。\n"+Path.Combine(S(current,"folder"),".hetu")))Switch(new{action="moveMemory",confirm="迁移到工作区"},2);
   },true);
   Btn(tools,"找回旧版项目",Old);
   var list=Card(body,"切换项目");Say(list,"输入项目名称或文件夹路径来筛选",13);var search=Field(list);search.ToolTip="按名称或目录搜索";
   var entries=Put(list,new StackPanel());
   Action populate=()=>{
    entries.Children.Clear();foreach(var p in Rows(O(state,"desktop"),"projects")){
      var root=S(p,"root");if(root==S(current,"root")||(S(p,"title")+root+S(p,"folder")).IndexOf(search.Text,StringComparison.OrdinalIgnoreCase)<0)continue;
      var line=Row(entries);Btn(line,"打开  "+S(p,"title"),()=>Switch(new{action="open",destination=root}));Say(line,S(p,"folder")==""?root:S(p,"folder"));
    }
    if(entries.Children.Count==0)Say(entries,"没有其他匹配的项目。可以直接打开工作文件夹。");
   };search.TextChanged+=(s,e)=>populate();populate();
 }
 void Result(Panel box,D res){
   Rule(box);Say(box,S(res,"message"),14,Sea,true);
   string path=S(res,"file")+S(res,"dir"),key=S(res,"keyPath");
   Location(box,"保存位置",path);Btn(Row(box),"复制保存路径",()=>Copy(path));
   if(key!=""){Location(box,"密钥文件，请与备份分开保管",key);Btn(Row(box),"复制密钥路径",()=>Copy(key));}
   scroll.ScrollToEnd();
 }
 void Imported(D result){if(Confirm(S(result,"message")+"\n现在进入新项目？"))Dispatcher.BeginInvoke(new Action(()=>Switch(new{action="open",destination=S(result,"target")})));}
 void Restore(){
   if(!Confirm("请选择自己创建的最新 .hetubak 和配套 .key。旧备份可能包含已删除的记录。将创建独立库。"))return;
   var file=FileName("个人备份|*.hetubak");if(file==null)return;
   var keyPath=FileName("恢复密钥|*.key");if(keyPath!=null)Run(async()=>Imported(await PanelCall(new{action="restorePersonal",file,keyPath,confirm="仅限本人"})));
 }
 void Export(){
  var box=Card(body,"导出项目");
  Say(box,"仅导出预览中选中的文本文件。默认跳过隐藏文件、二进制资源和疑似密钥，请人工核对。");
  var options=Put(box,new ComboBox{Margin=new Thickness(0,8,0,9),Padding=new Thickness(9),ItemsSource=new[]{"干净源码  ·  仅 ZIP","协作副本  ·  加密，双方各自继续","正式移交  ·  原库永久只读"},SelectedIndex=0});
  string folder=S(current,"folder"),output="";
  var location=Say(box,folder==""?"请先选择代码文件夹":folder);var choices=Row(box);var preview=new StackPanel();
  Btn(choices,"选择代码目录",()=>{var f=Folder();if(f!=null){folder=f;location.Text=f;preview.Children.Clear();}});
  var dest=Say(box,"默认保存在用户目录下当前项目的 exports 文件夹");
  Btn(choices,"保存到…",()=>{var f=Folder();if(f!=null){output=f;dest.Text=f;}});
  var backup=Btn(choices,"先备份项目",BackupPage);
  backup.Visibility=Visibility.Collapsed;
  options.SelectionChanged+=(s,e)=>{
    preview.Children.Clear();
    backup.Visibility=options.SelectedIndex==2?Visibility.Visible:Visibility.Collapsed;
  };
  Btn(choices,"预览文件",()=>{
    if(folder==""){Notify("请先选择代码目录。",true);return;}
    Run(async()=>{
     var res=await PanelCall(new{action="review",folder});preview.Children.Clear();
     var rows=new Dictionary<string,CheckBox>();
     var list=More(preview,"勾选要交付的文件（"+A(res,"files").Length+"）",true);
     var files=Put(list,new StackPanel());
     foreach(string name in A(res,"files"))rows[name]=Check(files,name,true);
     var omit=More(preview,"被排除的文件");Say(omit,Join(res,"skipped"));
     Btn(Row(preview),"确认导出",()=>Run(async()=>{
       var exclude=rows.Where(p=>p.Value.IsChecked!=true).Select(p=>p.Key).ToArray();
       var review=await PanelCall(new{action="review",folder,exclude});
       if(!A(review,"files").Cast<string>().OrderBy(x=>x).SequenceEqual(rows.Keys.Except(exclude).OrderBy(x=>x)))throw new Exception("文件清单已变化，请重新预览。");
       if(exclude.Length==0&&S(review,"digest")!=S(res,"digest"))throw new Exception("文件已变化，请重新预览。");
       var action=new[]{"clean","copy","handoff"}[options.SelectedIndex];
       if(!Confirm("确认导出 "+A(review,"files").Length+" 个文件，共 "+S(review,"size")+" 字节？请先核对共享历史和敏感信息。"))return;
       var confirm="移交 "+S(state,"project");
       if(action=="handoff"&&!Require("操作不可逆，原项目将永久只读。",confirm))return;
       var r=await PanelCall(new{action,folder,exclude,output,digest=S(review,"digest"),confirm=action=="handoff"?confirm:""});
       preview.Children.Clear();Result(preview,r);
     }),true);
    });
  },true);
  Put(box,preview);
 }

 void Request(){
   Copy("请在当前项目根目录的 PowerShell 中执行以下命令，仅向河图发送目录。请提醒我回到河图确认并另行授权。\n"+S(O(state,"desktop"),"command"));
   Notify("目录请求指令已复制。发给本机助手执行，10 分钟内回到这里确认。");
 }
 void Setup(D r){
   var config=O(r,"config");setup=O(config,"mcpServers").Keys.First();
   var json=new JavaScriptSerializer().Serialize(config);
   Clipboard.SetText(json);
   Notify("已复制接入配置。仅粘贴到客户端的 MCP 设置，请勿发到聊天窗口。");
 }
 void Agents(){
  var top=Card(body,"连接到「"+S(current,"title")+"」");
  Say(top,S(current,"folder")==""?"当前未关联工作文件夹，请先核对项目。":S(current,"folder"));
  Say(top,"发送目录只提供路径。添加助手并保存配置后，点「检查连接」。在线后复制验证指令，核对最近读取时间和助手回答。");
  var row=Row(top);
  if(!B(state,"locked"))Btn(row,"添加 Agent",()=>{
   var label=Prompt("添加 Agent","允许新助手读写「"+S(current,"title")+"」的共享记忆？\n确认后将复制配置。可填备注，例如开发助手，留空会自动分配身份。");
   if(label!=null)Run(async()=>{
    var r=await PanelCall(new{action="enroll",client="mcp",label});await Load(3,true);Setup(r);Render(false);
   });
  },true);
  Btn(row,"从 Agent 获取目录",Request);Btn(row,"检查连接",()=>Go(3,false));
  if(B(state,"mcp"))Say(top,"默认工具通道在线",14,Sea);
  var links=Rows(state,"links");
  if(!links.Any())Say(top,"还没有添加助手。目录申请只提供路径，确认后请点击「添加 Agent」。");
  foreach(var link in links.OrderByDescending(l=>S(l,"agent")==setup)){
   string agent=S(link,"agent");var access=O(link,"access");var c=Card(body,Agent(agent));
   bool online=S(link,"status")=="MCP 通道在线",mcp=S(link,"client")=="mcp";
   Say(c,mcp?(online?(V(access,"last_read")==null?"通道在线，尚未读取。请复制验证指令":"通道在线，已读取项目记忆"):"尚未连通或客户端已关闭"):S(link,"status"),15,online?Sea:Muted,true);
   Say(c,"最近读取    "+Date(V(access,"last_read"))+"      最近写入    "+Date(V(access,"last_write")),13);
   if(B(state,"locked"))continue;
   var actions=Row(c);
   if(mcp){
     if(!online||setup==agent)Say(c,"打开客户端的 MCP 设置，合并复制的 mcpServers，保留已有服务。保存并重启客户端，再检查连接。配置包含授权，请勿发送给模型。");
     Btn(actions,online?"复制验证指令":"继续连接，复制配置",()=>{
       if(online)Copy("请调用当前项目河图服务 "+agent+" 的 sync_context，报告实际读取结果和所属项目。若没有工具请说明，不写入虚构进度。");
       else Run(async()=>{Setup(await PanelCall(new{action="resumeMcp",agent}));});
     },true);
     Btn(actions,"复制 Codex 配置",()=>Run(async()=>{
       var config=O(await PanelCall(new{action="resumeMcp",agent}),"config");
       var service=O(O(config,"mcpServers"),agent);
       Func<string,string> quote=value=>"\""+value.Replace("\\","\\\\").Replace("\"","\\\"")+"\"";
       Copy("[mcp_servers."+agent+"]\r\ncommand = "+quote(S(service,"command"))+"\r\nargs = ["+string.Join(", ",A(service,"args").Cast<string>().Select(quote))+"]\r\n");
       Notify("已复制 TOML。粘贴到 Codex 的 config.toml 中，若已有同名配置请替换该段。保存并重启客户端。");
     }));
     Btn(actions,"分项配置",()=>Run(async()=>{
       var config=O(await PanelCall(new{action="resumeMcp",agent}),"config");var service=O(O(config,"mcpServers"),agent);
       StackPanel box;var modal=Dialog("仅限本机 MCP 设置",out box);
       Say(box,"传输方式选 stdio，依次填入服务名、程序和各项参数。请勿发到聊天窗口。",14,Rust);
       int n=0;foreach(string value in new[]{agent,S(service,"command")}.Concat(A(service,"args").Cast<string>())){
         var f=Field(box,value);f.IsReadOnly=true;
         Btn(box,n==0?"复制服务名":n==1?"复制程序路径":"复制参数 "+(n-1),()=>Clipboard.SetText(value));n++;
       }modal.ShowDialog();
     }));
   }
   var settings=More(c,"接续设置、原文与断开连接");
   Say(settings,"服务名    "+agent);
   var modes=new[]{"priority","compatible","exclusive"};var words=new[]{"河图优先","兼容","独占（需要客户端支持）"};
   var choices=Row(settings);
   for(int i=0;i<(mcp?3:2);i++){
     string mode=modes[i];
     Btn(choices,words[i],()=>{if(mode!="exclusive"||Confirm("须由宿主关闭其原生长期记忆，河图不能代替它执行。继续？"))Act(new{action="access",agent,mode,capture=B(access,"capture")});},mode==S(access,"mode"));
   }
   var buttons=Row(settings);bool captured=B(access,"capture");
   Btn(buttons,captured?"停止留存":"留存原文",()=>{
    if(captured||Confirm("已获参与人授权？今后符合条件的片段将加密保存在项目库，密钥在同一目录，不补录旧对话。"))Act(new{action="access",agent,mode=S(access,"mode"),capture=!captured});
   });
   Btn(buttons,"回查原文",()=>Sources(agent,null));
   Btn(buttons,"断开连接",()=>{
     if(!Confirm("断开 "+Agent(agent)+"？保留历史，客户端中的旧配置也需手动移除。"))return;
     var folder=!mcp&&S(link,"folder")==""?Folder():"";
     if(folder!=null)Act(new{action="disconnect",agent,name=S(link,"name"),folder});
   });
  }
  var retired=More(body,"身份注销与私有数据清理");
  Say(retired,"先移交未结任务并断开连接。注销会停用身份，删除本机已留存的原文，保留公共贡献。");
  Btn(Row(retired),"先备份项目",BackupPage);
  foreach(var a in Rows(state,"agents")){
    var agent=S(a,"agent_id");
    Say(retired,agent+(B(a,"disabled")?"  · 已注销":"  · 待办 "+N(a,"pending")));
    if(!B(a,"disabled")&&N(a,"pending")==0&&!links.Any(l=>S(l,"agent")==agent))
     Btn(retired,"注销身份",()=>{if(Require("永久注销此身份，无法撤销。",agent))Act(new{action="retire",agent,confirm=agent});});
    if(B(a,"disabled")&&B(state,"privateHost"))
     Btn(retired,"清除本机私有库",()=>{var confirm="清除 "+agent;if(Require("先关闭私有库，仅清除此设备中的独立私有笔记。",confirm))Act(new{action="purge",agent,confirm});});
  }
 }
 void Sources(string agent,object before){
  Run(async()=>{
   var r=await PanelCall(new{action="sources",agent,before});var items=Rows(r,"rows").ToList();
   StackPanel p;var w=Dialog("原始片段 · "+Agent(agent),out p);
   Say(p,"只显示已授权留存的片段。已纠正内容不一定反映在原始对话中。");
   if(items.Count==0)Say(p,"没有更早的记录。");
   foreach(var item in items){
    Rule(p);Say(p,(S(item,"role")=="user"?"用户":"助手")+"  ·  "+Date(V(item,"at")),14,Sea,true);
    Say(p,S(item,"body"));Btn(p,"移除原文",()=>{
     if(!Confirm("只删除这条本机原文，共享进度和外部备份仍保留。"))return;
     w.Close();Dispatcher.BeginInvoke(new Action(()=>Act(new{action="eraseTurn",agent,id=V(item,"id"),hash=S(item,"hash"),confirm="删除原文"})));
    });
   }
   if(items.Count==8)Btn(p,"更早的片段",()=>{w.Close();Dispatcher.BeginInvoke(new Action(()=>Sources(agent,V(items.Last(),"id"))));});
   w.ShowDialog();
  });
 }
 void Activity(){
  var info=O(state,"collaboration");var c=Card(body,"正在进行的工作");
  Say(c,"助手主动登记工作范围后显示在这里。重叠提醒不会锁定文件。");
  Btn(Row(c),"复制工作登记指令",()=>Copy("请用河图 report_work 登记当前真实的修改文件、提供的接口和依赖。没有进行中的工作请说明。"));
  foreach(var w in Rows(info,"workers")){
   Rule(c);Say(c,Agent(S(w,"agent"))+"    ·    有效至 "+Date(V(w,"expires")),15,Ink,true);
   foreach(var k in new[]{"workingOn","provides","dependsOn"})if(A(w,k).Length>0)Say(c,(k=="workingOn"?"正在修改":k=="provides"?"提供接口":"依赖")+"    "+Join(w,k));
   foreach(var alert in Rows(w,"alerts"))Say(c,"需要核对    "+S(alert,"topic")+"   "+Agent(S(alert,"agent")),14,Rust,true);
  }
  var pending=Card(body,"待确认的方案");
  if(!Rows(info,"groups").Any())Say(pending,"当前没有需要选择的方案。");
  foreach(var g in Rows(info,"groups")){
   string topic=S(g,"topic"),stamp=S(g,"stamp");Heading(pending,topic);
   foreach(var option in Rows(g,"options")){
    Say(pending,Agent(S(option,"agent"))+"   ·   "+S(option,"body"));
    Btn(pending,"采纳此方案",()=>{if(Confirm("采纳此方案并撤下同一主题下其他候选？\n"+S(option,"body")))Act(new{action="adoptDraft",topic,stamp,version=S(option,"version")});});
   }
   Btn(pending,"全部撤下",()=>{if(Confirm("撤下全部候选，保留原有决定？"))Act(new{action="discardDrafts",topic,stamp});});
  }
  var watch=Card(body,"文件变化提醒");
  Say(watch,"经授权后检查登记过的文件状态和 Git HEAD，不读取源码或猜测修改者。");
  if(S(state,"watch")=="")Btn(watch,"授权工作目录",()=>{string folder=Folder();if(folder!=null&&Confirm("允许检查此目录下登记的文件？\n"+folder))Act(new{action="watch",folder});});
  else{Say(watch,S(state,"watch"));Btn(watch,"停止观察",()=>{if(Confirm("停止并清除观察记录？"))Act(new{action="watch",folder=""});});}
  foreach(var ch in Rows(state,"changes"))Say(watch,S(ch,"topic")+"    "+Date(V(ch,"changed")));
 }
 void Board(){
   var c=Card(body,"交接任务");Say(c,"这里显示河图内创建的任务。要新建，请从项目记忆选择一条记录。");
   var row=Row(c);Btn(row,"从记忆创建任务",()=>Go(1),true);
   if(offset>0)Btn(row,"上一页",()=>{offset-=100;Go(5);});
   if(B(doc,"more"))Btn(row,"下一页",()=>{offset+=100;Go(5);});
   var keys=new[]{"READY","RUNNING","WAITING","COMPLETED","CANCELLED"};
   var states=new[]{"待开始","进行中","待验收","已完成","已取消"};
   for(int i=0;i<keys.Length;i++){
    var items=Rows(doc,"tasks").Where(t=>S(t,"state")==keys[i]).ToList();
    if(items.Count==0)continue;
    var list=Card(body,states[i]+"   "+items.Count);
    foreach(var t in items){
     Rule(list);var id=S(t,"id");object revision=V(t,"revision");var agent=S(t,"assigned");var when=S(t,"state");
     Say(list,S(O(t,"card"),"text"),16,Ink,true);
     if(B(O(t,"card"),"truncated"))Say(list,"目标为节选，共 "+S(O(t,"card"),"totalChars")+" 字符；接手时须读取完整目标。",13,Rust);
     Say(list,(agent==""?"未分配":Agent(agent))+(B(t,"blocked")?"   ·   等待依赖":""));
     if(S(O(t,"progress"),"text")!="")Say(list,S(O(t,"progress"),"text"));
     if(A(t,"pendingReview").Length>0)Say(list,"请先复核    "+Join(t,"pendingReview"),14,Rust,true);
     if(!B(t,"local")||B(doc,"locked")||i>2)continue;
     var tools=Row(list);
     if(i==2){
      Btn(tools,"验收通过",()=>{if(Confirm("确认已经检查成果并验收？"))Act(new{action="accept",id,revision},"task");},true);
      foreach(string member in A(doc,"agents"))Btn(tools,"退回复核 · "+Agent(member),()=>{if(Confirm("退回原任务，保留目标和进度，旧执行与复核凭据失效？"))Act(new{action="returnForReview",agent=member,id,revision},"task");});
     }
     else{
      if(agent!="")Btn(tools,"复制交接指令",()=>Copy(A(doc,"mcpAgents").Contains(agent)?"请调用河图 "+(when=="READY"?"claim_task 接手":"先 save_progress 后 submit_task 提交")+"，taskId 为 "+id:(when=="READY"?"接手任务 ":"提交任务 ")+id),true);
      foreach(string member in A(doc,"agents"))Btn(tools,(agent==member?"由原助手继续 · ":agent==""?"分配给 ":"改派给 ")+Agent(member),()=>{if(Confirm("将任务交给 "+Agent(member)+"？旧会话的执行权将失效。"))Act(new{action="assign",agent=member,id,revision},"task");});
      if(A(doc,"agents").Length==0)Say(list,B(doc,"autoSave")?"请先添加 Agent。":"自动保存已关闭，无法分配。");
     }
     Btn(tools,"取消任务",()=>{if(Confirm("取消此任务？"))Act(new{action="cancel",id,revision},"task");});
    }
   }
 }
 void Options(){
   var box=Card(body,"每次带入多少记忆");var summary=Say(box,"",17,Sea,true);
   var slider=Put(box,new Slider{Minimum=0,Maximum=100,TickFrequency=1,IsSnapToTickEnabled=true,Value=N(O(state,"budget"),"level"),Margin=new Thickness(0,15,0,9)});
   var preset=Row(box);
   foreach(var pair in O(state,"policies").OrderBy(p=>N(p.Value as D,"level"))){
    var p=pair.Value as D;Btn(preset,S(p,"title"),()=>slider.Value=N(p,"level"));
   }
   var effect=Say(box,"");Action show=()=>{
    var p=O(state,"policies").Values.OfType<D>().FirstOrDefault(v=>N(v,"level")==slider.Value);
    summary.Text=(p==null?"自定义":S(p,"title"))+"   "+slider.Value+" / 100";
    effect.Text=p==null?"向左减少带入的历史，向右增加项目背景。":S(p,"detail");
   };show();slider.ValueChanged+=(s,e)=>{dirty=true;show();};
   var reuse=Check(box,"跳过对话中已存在的重复记忆",B(state,"prefixReuse"));
   Say(box,"单次记忆上限（Token）   ·   0 表示使用默认值 4096，可填 128 至 32768。");
   var cap=Field(box,S(state,"tokenCap"));cap.TextChanged+=(s,e)=>dirty=true;
   var config=Card(body,"协作与记录");
   var advice=Check(config,"提供工作方式建议，不自动派发任务",B(state,"advice"));
   var semantic=Check(config,"用本地语义模型复核模糊任务",B(state,"semantic"));
   if(!B(O(state,"model"),"nativeReady")){
     semantic.IsEnabled=false;
     Say(config,"当前系统不支持 BGE，已自动使用轻量模型。项目记忆和助手接入仍可正常使用。",13,Muted);
   }
   var save=Check(config,"保存事件回复摘录并允许接手本地任务",B(state,"autoSave"));
   var vector=Check(config,"对已配置向量索引启用 Int8 预筛选",B(state,"vectorInt8"));
   foreach(var check in new[]{reuse,advice,save,semantic,vector})check.Click+=(s,e)=>dirty=true;
   var row=Row(config);
   Btn(row,"保存设置",()=>{
     int tokenCap;if(!int.TryParse(cap.Text,out tokenCap)||tokenCap<0||tokenCap>32768||(tokenCap>0&&tokenCap<128)){Notify("请填 0 或 128 至 32768 的整数。",true);return;}
     Run(async()=>{await PanelCall(new{action="preferences",level=(int)slider.Value,tokenCap,prefixReuse=reuse.IsChecked==true,advice=advice.IsChecked==true,semantic=semantic.IsChecked==true,autoSave=save.IsChecked==true,vectorInt8=vector.IsChecked==true});dirty=false;await Load(6,false);Notify("设置已保存。已连接的客户端请重启。");});
   },true);
   Btn(row,"恢复原值",()=>{dirty=false;Go(6,false);});
   var usage=O(state,"usage");var model=O(state,"model");var perf=Card(body,"本机用量");
   Say(perf,"本地模型   "+(!B(state,"semantic")?"已关闭":!B(model,"nativeReady")?"系统不支持 BGE，使用轻量模型":B(model,"cooldown")?"暂用规则":B(model,"loaded")?"已加载":"按需加载")+"   ·   排队 "+S(model,"waiting")+" / "+S(model,"capacity")+"   ·   本机服务 "+S(model,"rss")+" MiB");
   Say(perf,"近期 "+S(usage,"samples")+" 次记忆输出，精确计量 "+S(usage,"measured")+" 次，共 "+S(usage,"tokens")+" Token。另有 "+S(usage,"bounded")+" 次短输出合计不超过 "+S(usage,"upperBound")+" Token。跳过 "+S(usage,"reused")+" 条重复内容。仅代表河图输出。");
 }
 void Logs(){
  var box=Card(body,"本机运行状况");
  Say(box,"数据库版本 "+S(state,"schema")+"   ·   可用空间 "+S(state,"free")+" MiB");
  var tools=Row(box);Btn(tools,"检查数据库",()=>Act(new{action="check"}),true);Btn(tools,"操作说明书",Manual);
  Say(box,"按错误码、事件名称或追踪号筛选",13);var search=Field(box,filter);search.ToolTip="输入错误码、事件或追踪号";
  var only=Check(box,"只看异常",errorsOnly);var display=Card(body,"最近运行记录");
  var list=Put(display,new StackPanel());var copy=Btn(tools,"复制筛选结果",()=>{});
  var text=new StringBuilder();
  Action update=()=>{
    filter=search.Text.Trim();errorsOnly=only.IsChecked==true;list.Children.Clear();text.Clear();
    foreach(var r in Rows(state,"logs")){
     var bad=S(r,"status")=="error"||S(r,"status")=="interrupted";if(errorsOnly&&!bad)continue;
     var line=Date(V(r,"time"))+"    "+S(r,"event")+"    "+S(r,"status")+"    "+S(r,"code");
     var detail="追踪号  "+S(r,"trace")+(S(r,"ms")==""?"":"     "+S(r,"ms")+" ms");
     if((line+detail).IndexOf(filter,StringComparison.OrdinalIgnoreCase)<0)continue;
     Say(list,line,14,bad?Rust:Ink,true);Say(list,detail,12);Rule(list);text.AppendLine(line).AppendLine(detail);
    }
    if(text.Length==0)Say(list,"没有匹配的记录。");
  };update();search.TextChanged+=(s,e)=>update();only.Click+=(s,e)=>update();copy.Click+=(s,e)=>{if(text.Length>0)Copy(text.ToString());};
 }
 async Task Capture(string name){
   await System.Windows.Threading.Dispatcher.Yield(DispatcherPriority.ApplicationIdle);
   UpdateLayout();
   var canvas=(FrameworkElement)Content;
   var frame=new RenderTargetBitmap((int)canvas.ActualWidth,(int)canvas.ActualHeight,96,96,PixelFormats.Pbgra32);
   frame.Render(canvas);
   var png=new PngBitmapEncoder();png.Frames.Add(BitmapFrame.Create(frame));
   using(var output=File.Create(Path.Combine(Environment.GetEnvironmentVariable("HETU_SHOTS"),name+".png")))png.Save(output);
 }
 public async Task Start(string address,bool smoke){
   testing=smoke;Endpoint(address);busy=true;
   await Load(0,false);
   if(smoke){
    string shots=Environment.GetEnvironmentVariable("HETU_SHOTS");
    if(!string.IsNullOrEmpty(shots)&&Environment.GetEnvironmentVariable("GITHUB_ACTIONS")=="true"){
     Directory.CreateDirectory(shots);Width=1230;Height=848;
     await Capture("welcome");
     string workspace=Path.Combine(shots,"example","山海书店");Directory.CreateDirectory(workspace);
     await Change(new{action="workspace",folder=workspace},0);Notify("");
     await Call("remember",new{text="新订单保留原来的编号格式，方便财务核对上个月的账单。"});
     await Call("remember",new{text="周五交付前，核对库存变更和待发货订单。"});
     await Call("remember",new{text="新版书单先在杭州门店试用，收集反馈后再推广。"});
     await PanelCall(new{action="enroll",client="mcp",alias="editor",label="开发助手"});
     await Load(1,false);
     if(Rows(doc,"memories").Count()!=3||!Rows(state,"links").Any())throw new Exception("Missing saved note in snapshot "+(V(doc,"memories")==null?"absent":V(doc,"memories").GetType().Name)+"");
     await Call("create",new{goal=S(Rows(doc,"memories").First(),"id"),request=Guid.NewGuid().ToString()});
     int i=0;foreach(var shot in new[]{"home","memory","projects","agents","activity","board","options","diagnosis"}){
      await Load(i++,false);await Capture(shot);
     }
     for(int tab=1;tab<=3;tab++){part=tab;await Load(2,false);await Capture("transfer"+tab);}
    }
    return;
   }
   busy=false;
   heartbeat.Tick+=async(s,e)=>{
     if(!IsVisible||busy||!IsActive||state==null||dirty||page==6||page==7)return;
     busy=true;
     try{
       var fresh=await PanelCall(new{action="status"});
       if(Pulse(fresh)!=lastPulse){
         if(page==0||page==3||page==4||page==5||(page==1&&!(Keyboard.FocusedElement is TextBox)))await Load(page,false);
         else if(A(O(fresh,"desktop"),"offers").Length!=0)Notify("收到了工作目录，请回工作台确认。");
       }
     }catch(Exception ex){Error(ex);}finally{busy=false;}
   };
   heartbeat.Start();
 }
}
