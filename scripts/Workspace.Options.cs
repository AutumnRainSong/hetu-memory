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
     semantic.IsEnabled=false;semantic.IsChecked=false;
     Say(config,"当前系统不支持 BGE，已自动使用轻量模型。项目记忆和助手接入仍可正常使用。",13,Muted);
   }
   var save=Check(config,"保存事件回复摘录并允许接手本地任务",B(state,"autoSave"));
   var vector=Check(config,"对已配置向量索引启用 Int8 预筛选",B(state,"vectorInt8"));
   foreach(var check in new[]{reuse,advice,save,semantic,vector})check.Click+=(s,e)=>dirty=true;
   var row=Row(config);
   Btn(row,"保存设置",()=>{
     int tokenCap;if(!int.TryParse(cap.Text,out tokenCap)||tokenCap<0||tokenCap>32768||(tokenCap>0&&tokenCap<128)){Notify("请填 0 或 128 至 32768 的整数。",true);return;}
     Run(async()=>{await PanelCall(new{action="preferences",level=(int)slider.Value,tokenCap,prefixReuse=reuse.IsChecked==true,advice=advice.IsChecked==true,semantic=semantic.IsEnabled?semantic.IsChecked==true:B(state,"semantic"),autoSave=save.IsChecked==true,vectorInt8=vector.IsChecked==true});dirty=false;await Load(6,false);Notify("设置已保存。已连接的客户端请重启。");});
   },true);
   Btn(row,"恢复原值",()=>{dirty=false;Go(6,false);});
   var usage=O(state,"usage");var model=O(state,"model");var perf=Card(body,"本机用量");
   Say(perf,"本地模型   "+(!B(state,"semantic")?"已关闭":!B(model,"nativeReady")?"系统不支持 BGE，使用轻量模型":B(model,"cooldown")?"暂用规则":B(model,"loaded")?"已加载":"按需加载")+"   ·   排队 "+S(model,"waiting")+" / "+S(model,"capacity")+"   ·   本机服务 "+S(model,"rss")+" MiB");
   Say(perf,"近期 "+S(usage,"samples")+" 次记忆输出，精确计量 "+S(usage,"measured")+" 次，共 "+S(usage,"tokens")+" Token。另有 "+S(usage,"bounded")+" 次短输出合计不超过 "+S(usage,"upperBound")+" Token。跳过 "+S(usage,"reused")+" 条重复内容。仅代表河图输出。");
 }
}
