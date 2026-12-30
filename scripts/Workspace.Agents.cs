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
 async Task ClientSetup(string agent){
   var result=await PanelCall(new{action="clientTargets",agent});
   StackPanel box;var modal=Dialog("配置客户端与协作说明",out box);
   Heading(box,"选择要预览的文件");
   Say(box,"检测结果只代表文件是否存在。先关闭客户端，选择一个文件查看改动。已有配置可以在这里移除。");
   string client=null;
   Btn(box,"统一预览已找到的客户端与协作说明",()=>{client="detected";modal.Close();},true);
   Say(box,"仅添加缺少的配置。多个客户端将共用此助手的身份和私有笔记。需要独立记忆时，请分别添加助手。",13);
   Rule(box);
   foreach(var target in Rows(result,"targets")){
     var entry=target;
     Btn(box,S(entry,"label")+(B(entry,"exists")?"   ·   已找到":"   ·   可创建"),()=>{client=S(entry,"key");modal.Close();});
     Say(box,S(entry,"path"),12);
   }
   modal.ShowDialog();if(client==null)return;
   var plan=await PanelCall(new{action="previewClient",agent,client});
   if(client=="detected"){
     StackPanel review;var preview=Dialog("核对要写入的文件",out review);
     Heading(review,"将更新 "+N(plan,"count")+" 个文件");
     Say(review,S(plan,"preview"),14,Ink);
     var buttons=Row(review);
     Btn(buttons,"取消",()=>preview.Close());
     if(N(plan,"count")>0)Btn(buttons,"确认备份并写入",()=>{preview.DialogResult=true;},true);
     if(preview.ShowDialog()!=true)return;
   }else if(!Confirm(S(plan,"preview")+"\n\n确认应用以上更改？"))return;
   Notify("正在校验预览并写入，已有文件会先备份。");
   var done=await PanelCall(new{action="applyClient",agent,client,ticket=S(plan,"ticket")});
   Notify(S(done,"message"),B(done,"partial"));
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
   var label=Prompt("添加 Agent","允许新助手读写「"+S(current,"title")+"」的共享记忆？\n确认后可以选择自动配置或手动复制。可填备注，例如开发助手，留空会自动分配身份。");
   if(label!=null)Run(async()=>{
    var r=await PanelCall(new{action="enroll",client="mcp",label});await Load(3,true);setup=O(O(r,"config"),"mcpServers").Keys.First();Render(false);Notify("已分配身份。请选择配置客户端，或手动复制配置。");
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
     if(S(current,"folder")!=""&&B(doc,"manage")&&B(doc,"write")&&B(doc,"create"))
       Btn(actions,"配置客户端与协作说明",()=>Run(()=>ClientSetup(agent)),!online);
     if(!online||setup==agent)Say(c,"可先预览并写入配置。手动接入时，在客户端的 MCP 设置合并 mcpServers，保留已有服务。保存并重启客户端，再检查连接。配置包含授权，请勿发送给模型。");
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
}
