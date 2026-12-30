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
 enum ConnectionState { Connecting,Online,Offline }
 ConnectionState connection=ConnectionState.Connecting;
 int backgroundTicks;
 public string ProjectTitle { get { return S(O(O(state,"desktop"),"current"),"title"); } }
 public int OnlineCount { get; private set; }
 void Counts(D snapshot){
   OnlineCount=Rows(snapshot,"links").Count(l=>S(l,"status")=="MCP 通道在线")+(B(snapshot,"mcp")?1:0);
 }
 string saveRequest="";
 string server,auth,query="",draft="",setup="",lastPulse="",filter="";
 D state,doc,current;
 readonly TextBlock serviceStatus=Text("○  正在连接",13,Muted,true);
 public void Service(bool online){
   connection=online?ConnectionState.Online:ConnectionState.Offline;
   if(!online)OnlineCount=0;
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
   if(string.IsNullOrEmpty(server)||string.IsNullOrEmpty(auth))throw new Exception("正在连接本机服务，请稍候。");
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
 string Failure(string code){
   var tip=S(O(state,"messages"),code);
   if(tip!="")return tip;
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
   if(busy||connection==ConnectionState.Connecting)return;
   if(dirty&&index!=page&&!Confirm("还有未保存的设置，确定放弃更改？"))return;
   if(dirty&&index==page){Notify("请先保存设置或选择恢复原值。");return;}
   dirty=false;
   if(index!=page){setup="";if(index!=1){query=memoryFilter="";memoryOffset=0;}if(index!=5)offset=0;if(index!=2)part=0;}
   Notify("");Run(()=>Load(index,reset));
 }
 async Task Load(int index,bool reset){
   var next=await PanelCall(new{action="status",logs=index==7,usage=index==6});
   var content=await Call("snapshot",new{query=index==1?query:"",offset=index==5?offset:0,memoryFilter=index==1?memoryFilter:"",memoryOffset=index==1?memoryOffset:0});
   state=next;Counts(next);doc=content;current=O(O(state,"desktop"),"current");page=index;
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
     query=memoryFilter="";memoryOffset=0;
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
 void Request(){
   Copy("请在当前项目根目录的 PowerShell 中执行以下命令，仅向河图发送目录。请提醒我回到河图确认并另行授权。\n"+S(O(state,"desktop"),"command"));
   Notify("目录请求指令已复制。发给本机助手执行，10 分钟内回到这里确认。");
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
   nav.IsEnabled=project.IsEnabled=refresh.IsEnabled=true;
   if(smoke){
    VerifyDiagnostic();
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
     if(busy||state==null)return;
     bool passive=!IsVisible||!IsActive||dirty||page==6||page==7;
     if(passive&&++backgroundTicks%5!=0)return;
     busy=true;
     try{
       var fresh=await PanelCall(new{action="status"});
       Counts(fresh);if(passive)return;
       if(Pulse(fresh)!=lastPulse){
         if(page==0||page==3||page==4||page==5||(page==1&&!(Keyboard.FocusedElement is TextBox)))await Load(page,false);
         else if(A(O(fresh,"desktop"),"offers").Length!=0)Notify("收到了工作目录，请回工作台确认。");
       }
     }catch(Exception ex){Error(ex);}finally{busy=false;}
   };
   heartbeat.Start();
 }
}
