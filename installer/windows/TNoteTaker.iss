; TNoteTaker-Setup.exe, the setup wizard for Windows. Build it with `npm run installer`
; (scripts/build-installer.mjs), which needs Inno Setup 7.
;
; It's an online installer around scripts/Install-TNoteTaker.cmd. The wizard picks the
; folder, then runs that script with TNT_SETUP_GUI=1. The script gets the latest version
; (main) from GitHub, installs Git, Node.js and the rest if they're missing, and adds the
; Start menu and desktop shortcuts. It tells the wizard what's happening in lines that
; start with "::tnt " (Send-Event in Setup-TNoteTaker.cmd); everything else it prints goes
; in the wizard's details box and the log. The last page opens TNoteTaker. Settings > Apps
; lists TNoteTaker afterwards, with an uninstaller.

#ifndef AppVersion
  #define AppVersion "0.1.0"
#endif
#define AppName "TNoteTaker"
#define Repo "daojohnny39/TNoteTaker"
#define Owner "Johnny"
; Where the script keeps things between runs; the wizard adds its log and uninstaller.
#define StateDir "{localappdata}\TNoteTaker-setup"

[Setup]
AppId={{01FCB0BF-1A06-4C02-A90A-7D7927ADEA94}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName}
AppPublisherURL=https://github.com/{#Repo}
; For this Windows account only, so it needs no admin rights. The script installs Git and
; Node.js the same way, and asks Windows (a Yes prompt) only for the few things that need more.
PrivilegesRequired=lowest
; 64-bit, so the script runs in 64-bit PowerShell and sees the same registry and Program
; Files folders as the programs it looks for.
SetupArchitecture=x64
ArchitecturesAllowed=x64compatible
DefaultDirName={%USERPROFILE}\{#AppName}
UsePreviousAppDir=yes
; Shown on a reinstall too (with the earlier folder filled in), so a folder that's no use
; any more can be changed.
DisableDirPage=no
DirExistsWarning=no
DisableWelcomePage=no
DisableProgramGroupPage=yes
; The speech model, packages and Electron the script downloads.
ExtraDiskSpaceRequired=3221225472
; Not in the app's folder: git clones only into an empty one.
UninstallFilesDir={#StateDir}\uninstaller
UninstallDisplayName={#AppName}
UninstallDisplayIcon={app}\node_modules\electron\dist\electron.exe
CloseApplications=no
SetupMutex=TNoteTakerSetupWizard
WizardStyle=modern dynamic
OutputBaseFilename={#AppName}-Setup
OutputDir=..\..\dist
Compression=lzma2
SolidCompression=yes
VersionInfoDescription={#AppName} Setup
ShowLanguageDialog=no

[Messages]
WelcomeLabel2=This installs the latest version of [name]. It gets the code from GitHub, installs what [name] needs, and adds it to the Start menu and the desktop. It downloads up to 1-2 GB, which can take 10-30 minutes.%n%nYou'll need a GitHub account that {#Owner} has added to [name] (its code is private). Windows may ask you to click Yes once or twice.
SelectDirDesc=Where should [name] go?
SelectDirLabel3=[name] goes in this folder and runs from there, so leave the folder where it is. Pick an empty folder, or the [name] folder from before.
SelectDirBrowseLabel=To continue, click Next. To pick a different folder, click Browse.
ReadyLabel1=Setup is ready to install the latest version of [name].
WizardPreparing=Installing [name]
PreparingDesc=Setup is installing the latest version of [name].
CannotContinue=Click Cancel to close Setup. Open it again to carry on: it picks up where it left off.
FinishedHeadingLabel=[name] is installed
ClickFinish=Click Finish to close Setup.
ConfirmUninstall=Remove %1 from this PC? Your sign-in and settings are kept. Next you can choose whether to delete its folder too.
UninstalledAll=%1 was removed from this PC.

[Files]
; The script that does the installing. The wizard runs it from its temporary folder.
Source: "..\..\scripts\Install-TNoteTaker.cmd"; Flags: dontcopy

[Run]
Filename: "{app}\node_modules\electron\dist\electron.exe"; Parameters: """{app}"""; WorkingDir: "{app}"; Description: "Open {#AppName}"; Flags: postinstall nowait skipifsilent; Check: CanOpenApp

[Code]
const
  EngineFile = 'Install-TNoteTaker.cmd';
  MaxDetailLines = 500;
  EM_SCROLLCARET = $00B7;

var
  ProgressPage: TOutputProgressWizardPage;
  Details: TNewMemo;
  StopButton: TNewButton;
  Warnings: TStringList;
  EngineRunning, StopRequested, AppAlreadyOpen, Finished: Boolean;
  EnginePid, FailMessage, AppPath, LogPath: String;

function SetEnvironmentVariable(lpName, lpValue: String): BOOL;
  external 'SetEnvironmentVariableW@kernel32.dll stdcall';
// With 0 for the value, removes the variable.
function RemoveEnvironmentVariable(lpName: String; lpValue: Cardinal): BOOL;
  external 'SetEnvironmentVariableW@kernel32.dll stdcall';
function EnableWindow(hWnd: HWND; bEnable: BOOL): BOOL;
  external 'EnableWindow@user32.dll stdcall';
function IsWindowEnabled(hWnd: HWND): BOOL;
  external 'IsWindowEnabled@user32.dll stdcall';

// ---------------------------------------------------------------- folders

// True if Dir is a git clone of the repo (read from .git\config: git may not be installed).
function IsOurClone(const Dir: String): Boolean;
var
  Config: AnsiString;
  Text, Name: String;
begin
  Result := False;
  if not LoadStringFromFile(AddBackslash(Dir) + '.git\config', Config) then Exit;
  Text := LowerCase(String(Config));
  Name := LowerCase('{#Repo}');
  Result := (Pos('github.com/' + Name, Text) > 0) or (Pos('github.com:' + Name, Text) > 0);
end;

function IsEmptyFolder(const Dir: String): Boolean;
var
  Rec: TFindRec;
begin
  Result := True;
  if FindFirst(AddBackslash(Dir) + '*', Rec) then
  try
    repeat
      if (Rec.Name <> '.') and (Rec.Name <> '..') then begin
        Result := False;
        Break;
      end;
    until not FindNext(Rec);
  finally
    FindClose(Rec);
  end;
end;

function IsUnder(const Dir, Root: String): Boolean;
begin
  Result := (Root <> '') and (Pos(LowerCase(AddBackslash(Root)), LowerCase(AddBackslash(Dir))) = 1);
end;

function InOneDrive(const Dir: String): Boolean;
begin
  Result := IsUnder(Dir, GetEnv('OneDrive')) or IsUnder(Dir, GetEnv('OneDriveConsumer')) or IsUnder(Dir, GetEnv('OneDriveCommercial'));
end;

// The folder an earlier run of the script (or of this wizard) used. The script writes it as
// UTF-8 with a BOM, which this reads as UTF-8.
function LastClone: String;
var
  Lines: TArrayOfString;
begin
  Result := '';
  if LoadStringsFromFile(ExpandConstant('{#StateDir}\last-clone.txt'), Lines) and (GetArrayLength(Lines) > 0) then
    Result := Trim(Lines[0]);
end;

// ---------------------------------------------------------------- the wizard

procedure StopClicked(Sender: TObject); forward;

procedure InitializeWizard;
begin
  Warnings := TStringList.Create;
  ProgressPage := CreateOutputProgressPage('Installing {#AppName}', 'Setup is getting the latest version of {#AppName} and everything it needs.');
  Details := TNewMemo.Create(ProgressPage);
  Details.Parent := ProgressPage.Surface;
  Details.ReadOnly := True;
  Details.WordWrap := False;
  Details.ScrollBars := ssBoth;
  Details.Font.Name := 'Consolas';
  Details.Font.Size := 8;
  Details.Left := 0;
  Details.Top := ProgressPage.ProgressBar.Top + ProgressPage.ProgressBar.Height + ScaleY(14);
  Details.Width := ProgressPage.SurfaceWidth;
  Details.Height := ProgressPage.SurfaceHeight - Details.Top;
  Details.Anchors := [akLeft, akTop, akRight, akBottom];

  // The wizard hides Cancel while the script runs, so Stop takes its place.
  StopButton := TNewButton.Create(WizardForm);
  StopButton.Parent := WizardForm;
  StopButton.Left := WizardForm.CancelButton.Left;
  StopButton.Top := WizardForm.CancelButton.Top;
  StopButton.Width := WizardForm.CancelButton.Width;
  StopButton.Height := WizardForm.CancelButton.Height;
  StopButton.Anchors := WizardForm.CancelButton.Anchors;
  StopButton.Caption := 'Stop';
  StopButton.Visible := False;
  StopButton.OnClick := @StopClicked;

  // Offer the copy from before when this wizard hasn't installed one yet.
  if (WizardForm.PrevAppDir = '') and (LastClone <> '') and IsOurClone(LastClone) then
    WizardForm.DirEdit.Text := LastClone;
end;

procedure DeinitializeSetup;
begin
  Warnings.Free;
end;

// Missing, empty, or already a copy of TNoteTaker.
function IsUsableFolder(const Dir: String): Boolean;
begin
  Result := not FileExists(Dir) and (not DirExists(Dir) or IsOurClone(Dir) or IsEmptyFolder(Dir));
end;

function UnusableFolderMessage(const Dir: String): String;
begin
  Result := Dir + ' already has other files in it, so {#AppName} can''t go there.' + #13#10#13#10 +
    'Pick an empty folder, or the {#AppName} folder from before.';
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  Dir: String;
begin
  Result := True;
  if CurPageID <> wpSelectDir then Exit;
  Dir := WizardDirValue;
  if not IsUsableFolder(Dir) then begin
    SuppressibleMsgBox(UnusableFolderMessage(Dir), mbError, MB_OK, IDOK);
    Result := False;
  end else if InOneDrive(Dir) then
    Result := SuppressibleMsgBox(Dir + ' is in OneDrive.' + #13#10#13#10 +
      'Setup puts about 1-2 GB there (the speech model and packages), which OneDrive would upload, and OneDrive syncing can break git.' + #13#10#13#10 +
      'Use this folder anyway?', mbConfirmation, MB_YESNO or MB_DEFBUTTON2, IDYES) = IDYES;
end;

// ---------------------------------------------------------------- running the script

procedure AddDetail(const Line: String);
begin
  Details.Lines.Add(Line);
  if Details.Lines.Count > MaxDetailLines then Details.Lines.Delete(0);
  Details.SelStart := Length(Details.Text);
  SendMessage(Details.Handle, EM_SCROLLCARET, 0, 0);
end;

procedure WriteLog(const Line: String);
var
  Lines: TArrayOfString;
begin
  SetArrayLength(Lines, 1);
  Lines[0] := Line;
  SaveStringsToUTF8File(LogPath, Lines, True);
end;

// Stops the script and everything it started (git, npm, downloads).
procedure StopEngine;
var
  Code: Integer;
begin
  // Before the script has said its process ID, it's stopped as soon as it does.
  if EnginePid = '' then Exit;
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /T /PID ' + EnginePid, '', SW_HIDE, ewWaitUntilTerminated, Code);
end;

// Splits a "::tnt " line (without that) at its tabs: the kind of event, then its details.
procedure SplitFields(const S: String; Fields: TStringList);
var
  Rest: String;
  I: Integer;
begin
  Fields.Clear;
  Rest := S;
  I := Pos(#9, Rest);
  while I > 0 do begin
    Fields.Add(Copy(Rest, 1, I - 1));
    Rest := Copy(Rest, I + 1, Length(Rest));
    I := Pos(#9, Rest);
  end;
  Fields.Add(Rest);
end;

procedure HandleEvent(const Fields: TStringList);
var
  Kind: String;
  Count: Integer;
begin
  Kind := Fields[0];
  if Kind = 'pid' then begin
    if (Fields.Count > 1) and (EnginePid = '') and (StrToIntDef(Fields[1], 0) > 0) then begin
      EnginePid := Fields[1];
      if StopRequested then StopEngine;
    end;
  end else if Kind = 'step' then begin
    if Fields.Count > 3 then begin
      Count := StrToIntDef(Fields[2], 0);
      ProgressPage.SetText(Format('Step %s of %s: %s', [Fields[1], Fields[2], Fields[3]]), '');
      if Count > 0 then ProgressPage.SetProgress(StrToIntDef(Fields[1], 1) - 1, Count);
    end;
  end else if Kind = 'warn' then begin
    if Fields.Count > 1 then Warnings.Add(Fields[1]);
  end else if Kind = 'fail' then begin
    if Fields.Count > 1 then FailMessage := Fields[1];
  end else if Kind = 'path' then begin
    if Fields.Count > 1 then AppPath := Fields[1];
  end else if Kind = 'running' then
    AppAlreadyOpen := True
  else if Kind = 'done' then
    Finished := True;
  // Anything else comes from a newer script than this wizard: nothing to show.
end;

procedure OnEngineLine(const S: String; const Error, FirstLine: Boolean);
var
  Fields: TStringList;
  Line: String;
begin
  // While a program it started runs, Setup turns its whole window off, which would leave
  // Stop (and scrolling the details) dead. Turn it back on: Back, Next and Cancel are
  // hidden meanwhile, so Stop and the details are all there is to click.
  if not IsWindowEnabled(WizardForm.Handle) then EnableWindow(WizardForm.Handle, True);
  if Error then begin
    AddDetail('(Setup stopped reading the installer''s messages: ' + S + ')');
    Exit;
  end;
  WriteLog(S);
  if Copy(S, 1, 6) = '::tnt ' then begin
    Fields := TStringList.Create;
    try
      SplitFields(Copy(S, 7, Length(S)), Fields);
      HandleEvent(Fields);
    finally
      Fields.Free;
    end;
  end else begin
    Line := Trim(S);
    if Line <> '' then begin
      ProgressPage.Msg2Label.Caption := Line;
      AddDetail(S);
    end;
  end;
end;

// Runs the script on the folder picked. Returns why setup stopped, or '' if it finished.
function RunEngine: String;
var
  Engine: String;
  Code: Integer;
begin
  // The folder page checks this too, but silent installs (/SILENT, /VERYSILENT) skip it.
  if not IsUsableFolder(ExpandConstant('{app}')) then begin
    Result := UnusableFolderMessage(ExpandConstant('{app}'));
    Exit;
  end;
  Result := '';
  ExtractTemporaryFile(EngineFile);
  Engine := ExpandConstant('{tmp}\' + EngineFile);
  ForceDirectories(ExpandConstant('{#StateDir}'));
  LogPath := ExpandConstant('{#StateDir}\setup-log.txt');
  DeleteFile(LogPath);
  Warnings.Clear;
  Details.Lines.Clear;
  FailMessage := '';
  AppPath := '';
  EnginePid := '';
  StopRequested := False;
  AppAlreadyOpen := False;
  Finished := False;

  SetEnvironmentVariable('TNT_SETUP_GUI', '1');
  SetEnvironmentVariable('TNT_SETUP_FOLDER', ExpandConstant('{app}'));
  ProgressPage.SetText('Getting ready...', '');
  ProgressPage.SetProgress(0, 1);
  ProgressPage.Show;
  StopButton.Enabled := True;
  StopButton.Visible := True;
  EngineRunning := True;
  try
    if not ExecAndLogOutput(ExpandConstant('{cmd}'), '/d /c ""' + Engine + '""', ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, Code, @OnEngineLine) then
      Result := 'Setup couldn''t start the installer: ' + SysErrorMessage(Code)
    // Stop clicked just as the script finished: it's installed anyway.
    else if (Code = 0) and Finished then
      Result := ''
    else if StopRequested then
      Result := 'You stopped setup.'
    // Only the script's "done" counts as finished: an exit code alone can be 0 by mistake.
    else if (Code <> 0) or not Finished then begin
      if FailMessage = '' then begin
        if Code <> 0 then FailMessage := Format('The installer stopped (exit code %d).', [Code])
        else FailMessage := 'The installer stopped before it finished.';
      end;
      Result := 'Setup stopped: ' + FailMessage;
    end;
  finally
    EngineRunning := False;
    StopButton.Visible := False;
    ProgressPage.Hide;
    RemoveEnvironmentVariable('TNT_SETUP_GUI', 0);
    RemoveEnvironmentVariable('TNT_SETUP_FOLDER', 0);
  end;
  if Result <> '' then
    Result := Result + #13#10#13#10 + 'The details are in ' + LogPath
  // The app the last page opens gets this PATH, which has the Git and Node.js its updates
  // use (this wizard started before they were installed).
  else if AppPath <> '' then
    SetEnvironmentVariable('PATH', AppPath);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := RunEngine;
end;

// Setup carries on to its "You stopped setup" message once the script has stopped.
procedure StopClicked(Sender: TObject);
begin
  if not EngineRunning or StopRequested then Exit;
  if MsgBox('Stop installing {#AppName}?' + #13#10#13#10 + 'Open Setup again later to carry on. It picks up where it stopped.',
    mbConfirmation, MB_YESNO or MB_DEFBUTTON2) <> IDYES then Exit;
  StopRequested := True;
  StopButton.Enabled := False;
  WriteLog('(Stop clicked: stopping the installer.)');
  ProgressPage.SetText('Stopping...', '');
  StopEngine;
end;

function CanOpenApp: Boolean;
begin
  Result := not AppAlreadyOpen and FileExists(ExpandConstant('{app}\node_modules\electron\dist\electron.exe'));
end;

procedure CurPageChanged(CurPageID: Integer);
var
  Text: String;
  I: Integer;
begin
  if CurPageID <> wpFinished then Exit;
  Text := '{#AppName} runs from ' + ExpandConstant('{app}') + '. Don''t move or delete that folder. Open it from the Start menu or the desktop.' + #13#10#13#10 +
    'It keeps itself up to date: when "Update available" shows in the top-right corner, click it, then confirm.' + #13#10#13#10 +
    'If the microphone does nothing, turn on Settings > Privacy & security > Microphone > "Let desktop apps access your microphone".';
  if AppAlreadyOpen then
    Text := Text + #13#10#13#10 + '{#AppName} is already open. Close it and open it again to use this version.';
  if Warnings.Count > 0 then begin
    Text := Text + #13#10#13#10 + 'Check these:';
    for I := 0 to Warnings.Count - 1 do Text := Text + #13#10 + '- ' + Warnings[I];
  end;
  WizardForm.FinishedLabel.Caption := Text;
  WizardForm.FinishedLabel.AdjustHeight;
  WizardForm.RunList.Top := WizardForm.FinishedLabel.Top + WizardForm.FinishedLabel.Height + ScaleY(12);
end;

// ---------------------------------------------------------------- uninstalling

// True if the shortcut at Link opens the app in Dir (the script sets that as its folder).
function ShortcutOpens(const Link, Dir: String): Boolean;
var
  Shell, Shortcut: Variant;
begin
  Result := False;
  if not FileExists(Link) then Exit;
  try
    Shell := CreateOleObject('WScript.Shell');
    Shortcut := Shell.CreateShortcut(Link);
    Result := CompareText(RemoveBackslashUnlessRoot(Shortcut.WorkingDirectory), RemoveBackslashUnlessRoot(Dir)) = 0;
  except
    Result := False;
  end;
end;

procedure RemoveShortcuts(const Dir: String);
var
  Links: array of String;
  I: Integer;
begin
  SetArrayLength(Links, 2);
  Links[0] := ExpandConstant('{userprograms}\{#AppName}.lnk');
  Links[1] := ExpandConstant('{userdesktop}\{#AppName}.lnk');
  for I := 0 to GetArrayLength(Links) - 1 do
    if ShortcutOpens(Links[I], Dir) then DeleteFile(Links[I]);
end;

// Runs git in Dir. False if git couldn't run or failed.
function Git(const Dir, Args: String; var Output: TExecOutput): Boolean;
var
  Code: Integer;
begin
  Result := ExecAndCaptureOutput(ExpandConstant('{cmd}'), '/d /c git -C "' + Dir + '" ' + Args, Dir, SW_HIDE, ewWaitUntilTerminated, Code, Output) and (Code = 0);
end;

// Describes work in Dir that only exists on this PC, or returns ''. A check that can't run
// counts as work, since nothing proves there's none.
function LocalWork(const Dir: String): String;
var
  Output: TExecOutput;
begin
  Result := '';
  if not Git(Dir, 'status --porcelain', Output) then begin
    Result := 'changes Setup couldn''t check for (Git didn''t run)';
    Exit;
  end;
  if GetArrayLength(Output.StdOut) > 0 then Result := 'changes that aren''t committed';
  // Commits on any branch, or on a commit checked out without one, that GitHub doesn't have.
  if not Git(Dir, 'log --branches HEAD --not --remotes --oneline', Output) then begin
    if Result <> '' then Result := Result + ' and ';
    Result := Result + 'commits Setup couldn''t check for';
  end else if GetArrayLength(Output.StdOut) > 0 then begin
    if Result <> '' then Result := Result + ' and ';
    Result := Result + 'commits that aren''t on GitHub';
  end;
end;

// A name next to Dir that nothing uses yet.
function UnusedName(const Dir: String): String;
var
  I: Integer;
begin
  Result := Dir + '.removing';
  I := 1;
  while DirExists(Result) or FileExists(Result) do begin
    I := I + 1;
    Result := Dir + '.removing-' + IntToStr(I);
  end;
end;

// Asks, then deletes Dir. True if it's gone.
function RemoveFolder(const Dir: String): Boolean;
var
  Work, Question, Moved: String;
  Flags: Integer;
begin
  Result := False;
  if not DirExists(Dir) or not IsOurClone(Dir) then Exit;
  Work := LocalWork(Dir);
  if Work <> '' then begin
    Question := Dir + ' has ' + Work + '.' + #13#10#13#10 + 'Delete the folder anyway? Everything in it goes, that too.';
    Flags := MB_YESNO or MB_DEFBUTTON2;
  end else begin
    Question := 'Also delete the {#AppName} folder?' + #13#10#13#10 + Dir + #13#10#13#10 +
      'It holds the app and its speech model (about 2 GB). Your sign-in and settings are kept either way.';
    Flags := MB_YESNO;
  end;
  // A silent uninstall keeps the folder.
  if SuppressibleMsgBox(Question, mbConfirmation, Flags, IDNO) <> IDYES then Exit;

  // Moved out of the way first: that fails at once, with nothing deleted, if a file in it is open.
  Moved := UnusedName(Dir);
  while not RenameFile(Dir, Moved) do
    if SuppressibleMsgBox('{#AppName} (or a file in its folder) is open, so its folder can''t be deleted yet.' + #13#10#13#10 +
      'Close {#AppName}, then try again.', mbError, MB_RETRYCANCEL, IDCANCEL) <> IDRETRY then Exit;
  Result := True;
  if not DelTree(Moved, True, True, True) then
    SuppressibleMsgBox('Some files in ' + Moved + ' couldn''t be deleted. Delete that folder yourself.', mbError, MB_OK, IDOK);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Dir: String;
begin
  if CurUninstallStep <> usUninstall then Exit;
  Dir := ExpandConstant('{app}');
  RemoveShortcuts(Dir);
  // A folder that's kept is still offered the next time.
  if RemoveFolder(Dir) and (CompareText(LastClone, Dir) = 0) then DeleteFile(ExpandConstant('{#StateDir}\last-clone.txt'));
  DeleteFile(ExpandConstant('{#StateDir}\setup-log.txt'));
end;
