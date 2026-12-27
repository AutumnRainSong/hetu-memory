[Setup]
AppId=HeTu.Memory.Desktop
AppName=河图记忆
AppVersion=1.1.2
AppVerName=河图记忆 1.1.2
AppPublisher=HeTu Memory
VersionInfoVersion=1.1.2.2
DefaultDirName={localappdata}\Programs\HeTu
DisableProgramGroupPage=yes
DisableDirPage=no
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
UsePreviousAppDir=yes
MinVersion=10.0.17763
SetupIconFile=hetu.ico
UninstallDisplayIcon={app}\HeTu.exe
OutputDir=..
OutputBaseFilename=HeTu-Setup-x64
Compression=lzma2/fast
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no

[Languages]
Name: "zh"; MessagesFile: "compiler:Default.isl"
[Messages]
SetupWindowTitle=安装 %1
SetupAppTitle=安装程序
UninstallAppTitle=卸载程序
ButtonBack=上一步(&B)
ButtonNext=下一步(&N)
ButtonCancel=取消
ButtonBrowse=浏览(&B)...
WizardSelectDir=选择安装位置
SelectDirDesc=将河图记忆安装到哪里？
SelectDirLabel3=程序将安装在以下文件夹。项目记忆和个人笔记仍会保留在各自的存储位置。
SelectDirBrowseLabel=使用默认位置请点击“下一步”。也可以选择本机专用文件夹。其他普通用户可写入的位置不能安装。
ClickFinish=点击“完成”退出安装向导。
ButtonInstall=安装(&I)
ButtonFinish=完成(&F)
ButtonYes=是(&Y)
ButtonNo=否(&N)
SelectTasksLabel2=选择安装时要执行的附加操作，然后点击“下一步”。
WizardSelectTasks=附加选项
SelectTasksDesc=需要哪些快捷方式？
WizardReady=准备安装
ReadyLabel1=即将为当前用户安装 [name]。请先从系统托盘退出旧版河图。
ReadyLabel2a=点击“安装”开始，或返回修改选项。
ReadyMemoDir=安装位置
ReadyMemoTasks=附加选项
WizardInstalling=正在安装
InstallingLabel=正在安装 [name]，请稍候。
FinishedHeadingLabel=安装完成
FinishedLabelNoIcons=[name] 已安装完成。点击“完成”退出安装程序。
FinishedLabel=[name] 已安装完成。可以通过开始菜单打开。
ConfirmUninstall=是否卸载 %1？保存在用户目录中的项目记忆不会被移除。
UninstalledAll=%1 已卸载。项目记忆仍保留在原位置。

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"
[Files]
Source: "..\HeTu\runtime\HeTuAcl.exe"; Flags: dontcopy
Source: "..\HeTu\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
[Icons]
Name: "{userprograms}\河图记忆"; Filename: "{app}\HeTu.exe"; WorkingDir: "{app}"
Name: "{userdesktop}\河图记忆"; Filename: "{app}\HeTu.exe"; WorkingDir: "{app}"; Tasks: desktopicon
[Run]
Filename: "{app}\HeTu.exe"; Description: "打开河图记忆"; Flags: nowait postinstall skipifsilent

[Code]
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ExitCode: Integer;
begin
  Result := '该安装位置无法确认安全。请选择默认目录，或仅本人可写入的本机文件夹。';
  ExtractTemporaryFile('HeTuAcl.exe');
  if Exec(ExpandConstant('{tmp}\HeTuAcl.exe'), '--install "' + ExpandConstant('{app}') + '"',
      '', SW_HIDE, ewWaitUntilTerminated, ExitCode) then
    if ExitCode = 0 then Result := '';
end;
