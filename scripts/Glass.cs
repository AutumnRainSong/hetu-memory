using System;
using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Markup;
using System.Windows.Media.Effects;
using System.Windows.Input;
using System.Windows.Threading;
using System.Collections.Generic;

partial class Workspace : Window {
 public bool Hinted,Started;
 const string Ink="#102F3F", Muted="#476172",Sea="#006863",Rust="#9F3F30";
 readonly StackPanel body=new StackPanel(),nav=new StackPanel();
 readonly ScrollViewer scroll=new ScrollViewer{VerticalScrollBarVisibility=ScrollBarVisibility.Auto,HorizontalScrollBarVisibility=ScrollBarVisibility.Disabled};
 readonly TextBlock title=Text("",21,Ink,true), footer=Text("",12),toast=Text("",14,Sea,true);
 readonly Border banner=new Border{CornerRadius=new CornerRadius(13),Padding=new Thickness(16,11,16,11),Visibility=Visibility.Collapsed,Margin=new Thickness(0,0,0,12)};
 readonly string[] pages={"工作台","记忆中心","项目管理","Agent 管理","工作动态","任务看板","记忆与性能","运行诊断"};
 readonly string[] icons={"\uE80F","\uE8F1","\uE8B7","\uE716","\uE9D9","\uE8FD","\uE713","\uE9D5"};
 readonly List<Button> menu=new List<Button>();
 readonly DispatcherTimer hideToast=new DispatcherTimer{Interval=TimeSpan.FromSeconds(7)};
 Button project,refresh;
 static Color Col(string s){return (Color)ColorConverter.ConvertFromString(s);}
 static Brush BrushOf(string s){var b=new SolidColorBrush(Col(s));b.Freeze();return b;}
 static LinearGradientBrush Blend(string a,string b,double angle=55){return new LinearGradientBrush(Col(a),Col(b),angle);}
 static TextBlock Text(string text,double size=14,string color=Muted,bool strong=false){
   return new TextBlock{Text=text,FontSize=size,Foreground=BrushOf(color),FontWeight=strong?FontWeights.SemiBold:FontWeights.Normal,
     TextWrapping=TextWrapping.Wrap,VerticalAlignment=VerticalAlignment.Center,Margin=new Thickness(0,3,0,4),LineHeight=Math.Ceiling(size*1.48)};
 }
 static T Put<T>(Panel parent,T element) where T:UIElement {parent.Children.Add(element);return element;}
 static TextBlock Say(Panel parent,string s,double size=14,string color=Muted,bool bold=false){return Put(parent,Text(s,size,color,bold));}
 static void Heading(Panel p,string s){var h=Say(p,s,17,Ink,true);h.Margin=new Thickness(0,8,0,7);}
 static WrapPanel Row(Panel p){return Put(p,new WrapPanel{Margin=new Thickness(0,7,0,0)});}
 static void Rule(Panel p){Put(p,new Border{Height=1,Background=BrushOf("#2281A1AC"),Margin=new Thickness(0,11,0,11)});}
 static Grid Split(Panel p,UIElement a,UIElement b,double proportion=.55){
  var g=Put(p,new Grid());
  g.ColumnDefinitions.Add(new ColumnDefinition{Width=new GridLength(proportion,GridUnitType.Star)});
  g.ColumnDefinitions.Add(new ColumnDefinition{Width=new GridLength(16)});
  g.ColumnDefinitions.Add(new ColumnDefinition{Width=new GridLength(1-proportion,GridUnitType.Star)});
  Put(g,a);Put(g,b);Grid.SetColumn(b,2);return g;
 }
 static Border Sheet(UIElement child,int pad=20){
   var panel=new Border{Child=child,CornerRadius=new CornerRadius(21),Background=Blend("#E6FFFFFF","#9AF5FEFF",75),BorderThickness=new Thickness(1.3),
    BorderBrush=Blend("#FFFFFFFF","#92FFFFFF"),Padding=new Thickness(pad,pad-5,pad,pad),Margin=new Thickness(1,1,1,16)};
   return panel;
 }
 static StackPanel Card(Panel p,string label=""){
  var inner=new StackPanel();Put(p,Sheet(inner));if(label!="")Heading(inner,label);return inner;
 }
 static StackPanel More(Panel p,string label,bool initial=false){
   var box=new StackPanel{Margin=new Thickness(3,6,3,4)};
   Put(p,new Expander{Header=label,Content=box,IsExpanded=initial,Foreground=BrushOf(Sea),Margin=new Thickness(0,9,0,4),HorizontalContentAlignment=HorizontalAlignment.Stretch});
   return box;
 }
 static TextBox Field(Panel p,string value="",int lines=1){
  return Put(p,new TextBox{Text=value,Padding=new Thickness(9,7,9,7),BorderBrush=BrushOf("#556B949E"),Background=BrushOf("#DFFFFFFF"),Foreground=BrushOf(Ink),
    AcceptsReturn=lines>1,TextWrapping=lines>1?TextWrapping.Wrap:TextWrapping.NoWrap,MinLines=lines,MaxLines=lines+4,MaxLength=4000,VerticalScrollBarVisibility=ScrollBarVisibility.Auto,Margin=new Thickness(0,6,0,5)});
 }
 static CheckBox Check(Panel p,string caption,bool on){return Put(p,new CheckBox{Content=Text(caption,14,Ink),IsChecked=on,VerticalContentAlignment=VerticalAlignment.Center,Margin=new Thickness(0,5,0,5)});}
 static bool Motion {get{return SystemParameters.ClientAreaAnimation&&!SystemParameters.HighContrast&&RenderCapability.Tier>0;}}
 static DoubleAnimation Ease(double to,int ms){return new DoubleAnimation(to,TimeSpan.FromMilliseconds(ms)){EasingFunction=new CubicEase{EasingMode=EasingMode.EaseOut}};}
 static readonly ControlTemplate ButtonSkin=(ControlTemplate)XamlReader.Parse(@"
 <ControlTemplate xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation' TargetType='Button'>
  <Border Name='shell' Background='{TemplateBinding Background}' CornerRadius='12' BorderThickness='1' BorderBrush='{TemplateBinding BorderBrush}'>
   <Grid><Border Background='White' Opacity='0' CornerRadius='11' Name='shine'/>
    <ContentPresenter Margin='{TemplateBinding Padding}' HorizontalAlignment='{TemplateBinding HorizontalContentAlignment}' VerticalAlignment='Center' RecognizesAccessKey='False'/>
   </Grid>
  </Border>
  <ControlTemplate.Triggers>
   <Trigger Property='IsMouseOver' Value='True'><Setter TargetName='shine' Property='Opacity' Value='.16'/><Setter TargetName='shell' Property='BorderBrush' Value='#8096BEBE'/></Trigger>
   <Trigger Property='IsPressed' Value='True'><Setter TargetName='shell' Property='Opacity' Value='.78'/></Trigger>
   <Trigger Property='IsEnabled' Value='False'><Setter TargetName='shell' Property='Opacity' Value='.5'/></Trigger>
  </ControlTemplate.Triggers>
 </ControlTemplate>");
 Button Btn(Panel parent,string name,Action action,bool primary=false){
  var shift=new TranslateTransform();
  var b=Put(parent,new Button{Content=name,Padding=new Thickness(15,8,15,9),Margin=new Thickness(0,3,8,4),MinHeight=36,FontSize=14,FontWeight=FontWeights.Medium,
    Background=primary?Blend("#107D7B","#075558"):Blend("#EFFFFFFF","#AAFFFFFF"),BorderBrush=BrushOf(primary?"#60065155":"#3081A8AC"),
    Foreground=BrushOf(primary?"#FFFFFF":Ink),Cursor=Cursors.Hand,Template=ButtonSkin,RenderTransform=shift,HorizontalAlignment=HorizontalAlignment.Left});
  b.MouseEnter+=(s,e)=>{if(Motion)shift.BeginAnimation(TranslateTransform.YProperty,Ease(-1.6,145));};
  b.MouseLeave+=(s,e)=>shift.BeginAnimation(TranslateTransform.YProperty,Ease(0,160));
  b.Click+=(s,e)=>{if(!busy||Window.GetWindow(b)!=this)try{action();}catch(Exception ex){Error(ex);}};
  return b;
 }
 void Notify(string message,bool error=false){
  hideToast.Stop();banner.Visibility=String.IsNullOrEmpty(message)?Visibility.Collapsed:Visibility.Visible;
  toast.Text=message;toast.Foreground=BrushOf(error?Rust:Sea);
  banner.Background=BrushOf(error?"#FFFFF1E9":"#EFEDFFFA");if(!error)hideToast.Start();
 }
 // Glass is drawn entirely inside the window. No desktop capture or external textures.
 static FrameworkElement Art(bool cover){
  var c=new Canvas{Width=1000,Height=cover?255:810,ClipToBounds=true};
  c.Background=cover?Blend("#12394F","#0B797E",10):Blend("#D8EDF3","#E7E8F7");
  Action<double,double,double,string> glow=(x,y,r,color)=>{
   var b=new RadialGradientBrush(Col(color),Col("#00FFFFFF"));
   var o=Put(c,new System.Windows.Shapes.Ellipse{Width=r*2,Height=r*2,Fill=b});
   Canvas.SetLeft(o,x-r);Canvas.SetTop(o,y-r);
  };
  if(!cover){
   glow(125,640,520,"#AF78CBCD");glow(840,260,525,"#B5AFB1F3");glow(430,70,440,"#C9FFFFFF");
   glow(740,810,490,"#A8B2F5DA");
  }else{
   glow(823,66,240,"#AFE7CFB0");glow(580,253,180,"#957751BC");
   var pearl=Put(c,new System.Windows.Shapes.Ellipse{Width=105,Height=105,Fill=Blend("#FFFFF1","#C1F9D9C2"),Stroke=BrushOf("#FEFFFF"),StrokeThickness=1.4});
   Canvas.SetLeft(pearl,756);Canvas.SetTop(pearl,40);
  }
  var waves=cover?new[]{
    "M320,268 C530,238 640,2 830,111 S1000,161 1070,10 L1080,270Z",
    "M390,293 C632,-57 730,332 1030,20 L1040,280Z",
    "M400,300 C620,45 753,270 1010,99 L1040,290Z",
    "M495,300 C720,135 800,300 1100,62 L1070,290Z"
  }:new[]{"M-30,210 C340,850 532,-50 1135,330 L1135,990 L-30,990Z","M-50,750 C500,480 685,875 1140,30 L1140,960 L-50,960Z"};
  for(int i=0;i<waves.Length;i++){
   var b=new LinearGradientBrush{StartPoint=new Point(0,0),EndPoint=new Point(.18,1)};
   b.GradientStops.Add(new GradientStop(Col(cover?"#F7E1FFF6":"#66FFFFFF"),0));
   b.GradientStops.Add(new GradientStop(Col(cover?"#9075C9CD":"#2689BADA"),.23));
   b.GradientStops.Add(new GradientStop(Col(cover?"#85215977":"#1AFFFFFF"),.74));
   b.GradientStops.Add(new GradientStop(Col("#80BDEBEF"),1));
   Put(c,new System.Windows.Shapes.Path{Data=Geometry.Parse(waves[i]),Fill=b,Stroke=Blend("#07FFFFFF","#D1FFFFFF",15),StrokeThickness=cover?1.55:1});
  }
  if(cover)Put(c,new Border{Width=690,Height=255,Background=Blend("#ED14394E","#0014394E",0)});
  return new Viewbox{Child=c,Stretch=Stretch.Fill,IsHitTestVisible=false};
 }
 public Workspace(){
  Title="河图记忆";Width=Math.Min(1240,SystemParameters.WorkArea.Width);Height=Math.Min(838,SystemParameters.WorkArea.Height);
  MinWidth=860;MinHeight=565;WindowStartupLocation=WindowStartupLocation.CenterScreen;
  FontFamily=new FontFamily("Microsoft YaHei UI, Microsoft YaHei, Segoe UI");FontSize=14;Foreground=BrushOf(Ink);
  UseLayoutRounding=true;TextOptions.SetTextFormattingMode(this,TextFormattingMode.Display);
  var root=new Grid();Content=root;Put(root,Art(false));
  var shell=Put(root,new Grid{Margin=new Thickness(16)});
  shell.ColumnDefinitions.Add(new ColumnDefinition{Width=new GridLength(197)});
  shell.ColumnDefinitions.Add(new ColumnDefinition());
  var left=new DockPanel();
  var rail=Sheet(left,14);rail.Margin=new Thickness(0);rail.Background=Blend("#BCFFFFFF","#68F7FFFF",65);
  Put(shell,rail);
  var baseLine=Put(left,new StackPanel{Margin=new Thickness(8,5,0,8)});DockPanel.SetDock(baseLine,Dock.Bottom);
  Put(baseLine,serviceStatus);Put(baseLine,footer);
  var stack=Put(left,new StackPanel());
  var brand=Put(stack,new StackPanel{Orientation=Orientation.Horizontal,Margin=new Thickness(8,16,0,22)});
  var sign=Put(brand,new Border{Background=Blend("#1D878B","#10344B"),CornerRadius=new CornerRadius(12),Width=38,Height=38});
  sign.Child=new System.Windows.Shapes.Path{Data=Geometry.Parse("M0 3 Q5 -1 10 3 T20 3 M0 9 Q5 5 10 9 T20 9 M0 15 Q5 11 10 15 T20 15"),Stroke=Brushes.White,StrokeThickness=1.7,HorizontalAlignment=HorizontalAlignment.Center,VerticalAlignment=VerticalAlignment.Center};
  var name=Say(brand,"河图记忆",20,Ink,true);name.Margin=new Thickness(10,0,0,0);
  var sc=Put(stack,new ScrollViewer{Content=nav,VerticalScrollBarVisibility=ScrollBarVisibility.Auto,HorizontalScrollBarVisibility=ScrollBarVisibility.Disabled});
  SizeChanged+=(s,e)=>sc.MaxHeight=Math.Max(260,ActualHeight-235);
  for(int i=0;i<pages.Length;i++){
   if(i==0||i==3||i==6){
    var caption=Say(nav,i==0?"项  目":i==3?"协  作":"设  置",12);caption.Margin=new Thickness(13,11,0,5);
   }
   int index=i;
   var btn=Btn(nav,pages[i],()=>Go(index));
   System.Windows.Automation.AutomationProperties.SetName(btn,pages[i]);
   var label=new StackPanel{Orientation=Orientation.Horizontal};
   var icon=Say(label,icons[i],16,Ink);icon.FontFamily=new FontFamily("Segoe MDL2 Assets");icon.Margin=new Thickness(0,0,13,0);
   Say(label,pages[i],15,Ink,true);
   btn.Content=label;btn.HorizontalAlignment=HorizontalAlignment.Stretch;btn.HorizontalContentAlignment=HorizontalAlignment.Left;
   btn.Padding=new Thickness(13,6,6,6);btn.Margin=new Thickness(0,1,0,1);menu.Add(btn);
  }
  var content=Put(shell,new DockPanel{Margin=new Thickness(24,0,8,0)});Grid.SetColumn(content,1);
  var header=Put(content,new DockPanel{Margin=new Thickness(2,6,0,19)});DockPanel.SetDock(header,Dock.Top);
  var right=Put(header,new StackPanel{Orientation=Orientation.Horizontal});DockPanel.SetDock(right,Dock.Right);
  project=Btn(right,"切换项目",()=>Go(2));project.MaxWidth=285;
  Btn(right,"说明书",Manual);refresh=Btn(right,"刷新",()=>Go(page,false));nav.IsEnabled=project.IsEnabled=refresh.IsEnabled=false;Put(header,title);
  Put(content,banner);DockPanel.SetDock(banner,Dock.Top);banner.Child=toast;
  hideToast.Tick+=(s,e)=>{banner.Visibility=Visibility.Collapsed;hideToast.Stop();};
  scroll.Content=body;scroll.Padding=new Thickness(0,0,7,0);Put(content,scroll);
  Say(body,"正在打开本机记忆库…",17);
 }
 void Animate(){
  if(!Motion)return;
  var move=new TranslateTransform{Y=11};body.RenderTransform=move;
  move.BeginAnimation(TranslateTransform.YProperty,Ease(0,235));
  body.BeginAnimation(OpacityProperty,new DoubleAnimation(.45,1,TimeSpan.FromMilliseconds(185)));
 }
}
