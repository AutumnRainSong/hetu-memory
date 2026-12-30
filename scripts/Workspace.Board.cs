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
}
