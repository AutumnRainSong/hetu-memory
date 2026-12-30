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
 int memoryOffset;
 string memoryFilter="";
 void Compose(){
   var value=Prompt("写一条记忆","本项目有权限的助手可以读取。请勿记录密码和密钥。",draft,5,"保存到项目");
   if(string.IsNullOrWhiteSpace(value))return;
   if(draft!=value||saveRequest=="")saveRequest=Guid.NewGuid().ToString();
   draft=value;
   Run(async()=>{await Call("remember",new{text=value,requestId=saveRequest});saveRequest=draft=query=memoryFilter="";memoryOffset=0;await Load(1,true);Notify("已保存到项目记忆。");});
 }
 void Memory(){
   var toolbar=Card(body);Say(toolbar,"搜索项目约定、进度和已采纳的决定。",14,Ink);
   var search=Field(toolbar,query);search.MaxLength=256;
   Action find=()=>{query=search.Text.Trim();memoryOffset=0;Go(1,true);};
   search.KeyDown+=(s,e)=>{if(e.Key==Key.Enter)find();};
   var row=Row(toolbar);Btn(row,"搜索",find);Btn(row,"清空",()=>{query=memoryFilter="";memoryOffset=0;Go(1,true);});
   if(B(doc,"write"))Btn(row,"写一条记忆",Compose,true);
   if(B(doc,"manage")){
    var labels=Row(toolbar);
    var choices=new D{{"","全部"},{"pinned","已置顶"}};
    foreach(var pair in O(doc,"categories"))choices.Add(pair.Key,pair.Value);
    foreach(var pair in choices){
      var key=pair.Key;
      Btn(labels,Convert.ToString(pair.Value),()=>{memoryFilter=key;find();},memoryFilter==key);
    }
   }
   if(memoryOffset>0||B(doc,"memoryMore")){
    var pager=Row(toolbar);
    if(memoryOffset>0)Btn(pager,"上一页",()=>{memoryOffset-=50;Go(1,true);});
    Say(pager,"第 "+(memoryOffset/50+1)+" 页  ",13);
    if(B(doc,"memoryMore"))Btn(pager,"下一页",()=>{memoryOffset+=50;Go(1,true);});
   }
   var names=Rows(doc,"memories").ToDictionary(m=>S(m,"id"),m=>S(O(m,"card"),"text"));
   if(names.Count==0)Say(toolbar,query==""&&memoryFilter==""&&memoryOffset==0?"还没有记录，先记一件值得保留的事。":"没有匹配的记录，请调整关键词或清空筛选。");
   if(A(doc,"relations").Length!=0){
    var rel=More(toolbar,"查看相关记忆与任务进度");
    foreach(var link in Rows(doc,"relations"))Say(rel,names[S(link,"from")]+"  →  "+names[S(link,"to")]);
   }
   foreach(var m in Rows(doc,"memories")){
    var c=Card(body);var item=O(m,"card");var revision=S(m,"id");
    var pref=O(m,"priority");var types=O(doc,"categories");
    string category=B(m,"decision")?"已采纳的决定":S(types,S(pref,"category"));
    if(B(pref,"pinned")){
      var frame=c.Parent as Border;
      if(frame!=null){frame.BorderBrush=BrushOf(Sea);frame.BorderThickness=new Thickness(4,1,1,1);}
      category="已置顶   ·   "+category;
    }
    Say(c,(category==""?"项目记录":category)+"    ·    "+Agent(S(item,"agent"))+"    ·    "+Date(V(item,"at")),13,Sea);
    Say(c,S(item,"text"),16,Ink);
    if(pref.Count!=0){
      string last=S(pref,"lastAgent");
      Say(c,"近 7 天召回 "+S(pref,"hits")+" 次"+(last==""?"":"   ·   最近由 "+Agent(last)+" 读取"),13,Muted);
    }
    if(B(item,"damaged")||S(item,"state")!="FULL"||B(m,"decision"))continue;
    var actions=Row(c);string request=Guid.NewGuid().ToString();
    if(B(doc,"create"))Btn(actions,"以此创建任务",()=>{offset=0;Act(new{goal=revision,request},"create",5);});
    if(!B(doc,"write"))continue;
    if(pref.Count!=0&&B(doc,"manage"))Btn(actions,"分类与置顶",()=>{
      StackPanel box;var modal=Dialog("分类与置顶",out box);
      Heading(box,"分类与置顶");Say(box,"最多置顶三条。置顶会优先带入项目背景，仍受权限和记忆用量限制。");
      var type=Put(box,new ComboBox{ItemsSource=types,DisplayMemberPath="Value",SelectedValuePath="Key",SelectedValue=S(pref,"category"),MinHeight=32});
      var pin=Check(box,"置顶这条记忆",B(pref,"pinned"));
      Btn(Row(box),"保存",()=>{modal.DialogResult=true;},true);
      if(modal.ShowDialog()==true)Act(new{action="prioritize",revision,category=Convert.ToString(type.SelectedValue),pinned=pin.IsChecked==true,expected=V(pref,"expected")});
    });
    Btn(actions,"纠正",()=>{
      var text=Prompt("纠正记录","请填写完整的新内容。旧内容和相关派生记录将退出正常召回。","",5);
      if(string.IsNullOrWhiteSpace(text))return;
      bool keepLinks=Confirm("是否保留手动建立的关联？取消会解除关联，下一步仍需确认。");
      if(Confirm("确认替换为以下内容？\n"+text))Act(new{action="correctMemory",revision,text,keepLinks});
    });
    Btn(actions,"删除",()=>{if(Require("移除此记录和独占来源。外部副本与备份不受影响。","删除记忆"))Act(new{action="purgeMemory",revision,confirm="删除记忆"});});
   }
 }
}
