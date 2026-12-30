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

}
