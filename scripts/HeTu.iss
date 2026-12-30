[Setup]
AppId=HeTu.Memory.Desktop
AppName=河图记忆
AppVersion=1.1.2
AppVerName=河图记忆 1.1.2（20261230.1）
AppPublisher=HeTu Memory
VersionInfoVersion=1.1.2.3001
VersionInfoProductTextVersion=1.1.2+20261230.1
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
SelectDirBrowseLabel=使用默认位置请点击“下一步”。也可以选择本机专用文件夹。若其他用户也能写入，下一步可尝试在该盘创建个人专用文件夹。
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
var
  PrivateTarget: String;
  CheckerReady: Boolean;

function CheckPath(Mode, Target: String): Boolean;
var
  Code: Integer;
begin
  if not CheckerReady then begin
    ExtractTemporaryFile('HeTuAcl.exe');
    CheckerReady := True;
  end;
  Result := False;
  if Exec(ExpandConstant('{tmp}\HeTuAcl.exe'), Mode + ' "' + Target + '"',
      '', SW_HIDE, ewWaitUntilTerminated, Code) then
    Result := Code = 0;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  Chosen, Suggestion: String;
begin
  Result := True;
  if (CurPageID <> wpSelectDir) or WizardSilent then Exit;
  Chosen := WizardDirValue;
  if (PrivateTarget <> '') and (Chosen = PrivateTarget) then Exit;
  PrivateTarget := '';
  if CheckPath('--install', Chosen) then Exit;
  Result := False;
  Suggestion := Copy(Chosen, 1, 2) + '\HeTu-Private\HeTu';
  if CheckPath('--can-private', Suggestion) then begin
    if MsgBox('原位置可能允许其他用户修改程序，不能直接安装。' + #13#10 +
        '改在这个盘新建专用文件夹吗？' + #13#10 + Suggestion + #13#10 +
        '只有你、系统及管理员可写入。原文件夹和磁盘权限不会改变。', mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES then begin
      PrivateTarget := Suggestion;
      WizardForm.DirEdit.Text := Suggestion;
      Result := True;
    end;
  end else begin
    if MsgBox('此位置无法确认安全，或该盘的专用文件夹已存在。不会更改现有权限。' + #13#10 +
        '要切回默认目录吗？也可选“否”后浏览其他仅本人可写的本机目录。', mbConfirmation, MB_YESNO) = IDYES then
      WizardForm.DirEdit.Text := ExpandConstant('{localappdata}\Programs\HeTu');
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Target: String;
begin
  Result := '不能安全写入此位置。请返回上一步选择默认目录或其他仅本人可写的本机文件夹。';
  Target := ExpandConstant('{app}');
  if (PrivateTarget <> '') and (PrivateTarget = Target) and (not WizardSilent) then begin
    if not CheckPath('--new-private', Target) then Exit;
    PrivateTarget := '';
  end;
  if CheckPath('--install', Target) then Result := '';
end;
