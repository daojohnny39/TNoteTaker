<# : batch portion
@echo off
rem Double-click this file. These lines start the PowerShell script below them.
setlocal
set "TNT_SETUP_SCRIPT=%~f0"
rem After the line above, so a ! in the file's path stays.
setlocal EnableDelayedExpansion
rem The exit is on the same line because cmd reads the next line from the file only after
rem PowerShell returns, and by then an update may have rewritten this file. !ERRORLEVEL! is
rem PowerShell's exit code, which TNoteTaker-Setup.exe checks.
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "& ([ScriptBlock]::Create([IO.File]::ReadAllText($env:TNT_SETUP_SCRIPT)))" & exit /b !ERRORLEVEL!
#>

# TNoteTaker setup for Windows. One script, two files:
#   Install-TNoteTaker.cmd  installs the latest version (GitHub's main branch) for someone
#                           who uses the app. The app then follows main.
#   Setup-TNoteTaker.cmd    sets up a contributor: the same, plus their own branch to work on.
# Edit Setup-TNoteTaker.cmd, then run `node scripts/make-installers.mjs`, which writes
# Install-TNoteTaker.cmd from it with $Role set to 'user'. `npm test` checks they match.
#
# Double-click the file. It:
#   1. asks where to put the code, or offers a copy an earlier run set up
#   2. finds or installs the Microsoft Visual C++ runtime, Git and Node.js
#   3. signs in to GitHub and accepts the invite to the repo
#   4. clones the repo. Install: puts the copy on main and brings it up to date, then
#      carries on with that version's own Install-TNoteTaker.cmd if it differs from
#      this file, so an old copy of the installer still installs what main needs.
#      Setup: creates and pushes your own branch (<github-name>-changes)
#   5. installs the app: npm packages, Electron, whisper.cpp and the speech model
#   6. adds TNoteTaker to the Start menu and the desktop, and opens it
#
# It uses what's already on the PC before downloading anything: Git and Node.js found
# on PATH, in the registry or through a version manager (nvm-windows, Volta, Scoop),
# the Visual C++ runtime, an earlier copy of the code and its downloads, and installers
# kept from a run that stopped part-way. A too-old Node.js is upgraded with whatever
# installed it rather than installed a second time.
#
# Run it again any time; it picks up where it stopped. New installs of Git and Node.js
# are for your account only, so no admin rights are needed. Windows asks for permission
# only to install the Visual C++ runtime, or to upgrade an old all-users Node.js.
#
# For a test or a scripted install, set TNT_SETUP_FOLDER to the folder for the code and
# TNT_SETUP_UNATTENDED=1. It then shows no dialogs, never waits for a key or a GitHub
# sign-in, stops where it would have asked a question, doesn't remember the folder for
# next time, and doesn't open the app. TNT_SETUP_SHORTCUT_DIR puts the shortcut in that
# folder instead of the Start menu and desktop. TNT_SETUP_NO_HANDOFF=1 runs this file to
# the end instead of main's installer (for testing changes to it).
#
# TNoteTaker-Setup.exe (installer/windows) runs Install-TNoteTaker.cmd with TNT_SETUP_GUI=1
# and TNT_SETUP_FOLDER set to the folder picked in its wizard. Then nothing waits for a key
# and the app isn't opened (the wizard's last page does that), and lines that start with
# "::tnt " tell the wizard what's happening (Send-Event). An old TNoteTaker-Setup.exe hands
# over to main's copy of this file, so keep those lines working the same way.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# 'contributor' in Setup-TNoteTaker.cmd, 'user' in Install-TNoteTaker.cmd (see the top).
$Role = 'contributor'
$Contributor = $Role -eq 'contributor'
$Unattended = $env:TNT_SETUP_UNATTENDED -eq '1'
$Gui = $env:TNT_SETUP_GUI -eq '1'
# The wizard reads this script's output as UTF-8. Windows PowerShell would write the OEM
# code page, which mangles folder names with accented letters.
if ($Gui) { try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch { } }
# This file as it was when it started. Updating the clone it sits in can replace it on
# disk, so the check for a newer installer compares with this copy.
$OwnText = $null
if ($env:TNT_SETUP_SCRIPT -and [IO.File]::Exists($env:TNT_SETUP_SCRIPT)) { $OwnText = [IO.File]::ReadAllText($env:TNT_SETUP_SCRIPT) -replace "`r`n", "`n" }

$Repo = 'daojohnny39/TNoteTaker'
$Owner = 'Johnny'
$AppName = 'TNoteTaker'
# Electron 45 needs Node.js 22.12 or later.
$MinNode = [version]'22.12.0'
# The whisper.cpp build that scripts/setup.mjs downloads was made with MSVC 14.51.
$MinVcRuntime = [version]'14.51'
# Windows 10 1803, the first with curl.exe and tar.exe, which setup and scripts/setup.mjs use.
$MinWindowsBuild = 17134

$StepCount = if ($Contributor) { 9 } else { 8 }
$script:StepNumber = 0
$script:Warnings = @()
$script:OtherClones = @()
$script:BranchOnGitHub = $true
$script:NodeRelease = $null
$script:NodeSums = $null
# Kept between runs: the folder the last run used, and downloads from a run that stopped.
$StateDir = Join-Path $env:LOCALAPPDATA 'TNoteTaker-setup'
$Cache = Join-Path $StateDir 'downloads'
$LastCloneFile = Join-Path $StateDir 'last-clone.txt'
# Names the folder a clone is going into until it's finished, so a clone that was stopped
# part-way can be told from someone's own copy that broke.
$CloningFile = Join-Path $StateDir 'cloning.txt'
# Scratch space for this run only.
$Temp = Join-Path $env:TEMP ('TNoteTaker-setup-' + [guid]::NewGuid().ToString('N').Substring(0, 8))

[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
Add-Type -AssemblyName System.Windows.Forms
Add-Type -Namespace TNoteTakerSetup -Name Native -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern IntPtr GetStdHandle(int nStdHandle);
[DllImport("kernel32.dll")] public static extern bool GetConsoleMode(IntPtr hConsoleHandle, out uint lpMode);
[DllImport("kernel32.dll")] public static extern bool SetConsoleMode(IntPtr hConsoleHandle, uint dwMode);
[DllImport("user32.dll", CharSet = CharSet.Unicode)]
public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);
'@

# ---------------------------------------------------------------- output and dialogs

# A line for TNoteTaker-Setup.exe's wizard, which reads this script's output: "::tnt ",
# a word for what happened, then its details, each after a tab. The wizard handles:
#   pid <id>          this script's process, so the wizard's Stop can end it and what it started
#   step <n> <count> <title>
#   warn <text>       for the list on the last page
#   fail <text>       why setup stopped
#   path <PATH>       PATH with Git and Node.js on it, for the app the last page opens
#   running           TNoteTaker is already open from this folder
#   done              setup finished (the wizard counts nothing else as finished)
function Send-Event([string]$kind, [string[]]$fields) {
  if (-not $Gui) { return }
  $clean = @($fields | ForEach-Object { "$_" -replace '[\t\r\n]+', ' ' })
  # On a line of its own, even after a program's progress line that didn't end.
  Write-Host ("`n" + ((@("::tnt $kind") + $clean) -join "`t"))
}

function Step([string]$title) {
  $script:StepNumber++
  Write-Host ''
  Write-Host "[$($script:StepNumber)/$StepCount] $title" -ForegroundColor Cyan
  Send-Event 'step' @($script:StepNumber, $StepCount, $title)
}

function Info([string]$text) { Write-Host "  $text" }

# For steps that need someone to click Yes on a Windows (UAC) prompt.
function Assert-CanAsk([string]$what) {
  if ($Unattended) { throw "$what needs someone to click Yes on a Windows prompt, so it can't run unattended." }
}

function Warn([string]$text) {
  Write-Host "  $text" -ForegroundColor Yellow
  $script:Warnings += $text
  Send-Event 'warn' @($text)
}

# A message box that opens on top of the console instead of behind it. Unattended, it
# answers $unattendedAnswer instead, or stops setup if there's no safe answer.
function Show-Message([string]$text, [string]$buttons = 'OK', [string]$icon = 'Information', [string]$unattendedAnswer) {
  if ($Unattended) {
    if ($unattendedAnswer) { return $unattendedAnswer }
    throw "Setup needs an answer, but it's running unattended: $($text -replace '\s*\n+\s*', ' ')"
  }
  $owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }
  try { return [System.Windows.Forms.MessageBox]::Show($owner, $text, "$AppName setup", $buttons, $icon) }
  finally { $owner.Dispose() }
}

function Select-Folder([string]$start) {
  $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
  $dialog.Description = "Pick where to put $AppName. Setup creates a $AppName folder inside the folder you pick."
  $dialog.SelectedPath = $start
  $dialog.ShowNewFolderButton = $true
  $owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }
  try {
    if ($dialog.ShowDialog($owner) -eq 'OK') { return $dialog.SelectedPath }
    return $null
  } finally {
    $owner.Dispose()
    $dialog.Dispose()
  }
}

# Clicking in a classic console window pauses whatever runs in it until a key is
# pressed (QuickEdit). Turn that off so a stray click can't stall setup.
function Disable-QuickEdit {
  try {
    $handle = [TNoteTakerSetup.Native]::GetStdHandle(-10)
    [uint32]$mode = 0
    if ([TNoteTakerSetup.Native]::GetConsoleMode($handle, [ref]$mode)) {
      [void][TNoteTakerSetup.Native]::SetConsoleMode($handle, (($mode -band (-bnot 0x40)) -bor 0x80))
    }
  } catch { }
}

# ---------------------------------------------------------------- running programs

# Quotes one command-line argument the way Windows programs parse it.
function ConvertTo-Argument([string]$value) {
  if ($value -and $value -notmatch '[\s"]') { return $value }
  $escaped = $value -replace '(\\*)"', '$1$1\"'
  $escaped = $escaped -replace '(\\+)$', '$1$1'
  return '"' + $escaped + '"'
}

# Runs a program in this window, so its progress bars show, and throws if it fails.
function Invoke-Tool([string]$exe, [string[]]$arguments, [string]$what, [string]$cwd) {
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = $exe
  $info.Arguments = @($arguments | ForEach-Object { ConvertTo-Argument $_ }) -join ' '
  $info.UseShellExecute = $false
  if ($cwd) { $info.WorkingDirectory = $cwd }
  $process = [System.Diagnostics.Process]::Start($info)
  $process.WaitForExit()
  if ($process.ExitCode -ne 0) { throw "$what failed (exit code $($process.ExitCode)). The messages above say why." }
}

# Runs a program quietly and returns what it printed, or $null if it failed.
function Get-ToolOutput([string]$exe, [string[]]$arguments) {
  $saved = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { $output = & $exe @arguments 2>$null } catch { return $null } finally { $ErrorActionPreference = $saved }
  if ($LASTEXITCODE -ne 0) { return $null }
  return $output
}

# ---------------------------------------------------------------- paths, PATH and registry

# Joins without validating, so odd PATH entries can't throw.
function Join-Dir([string]$dir, [string]$child) {
  if (-not $dir) { return $null }
  return $dir.Trim().Trim('"').TrimEnd('\') + '\' + $child
}

function Test-SamePath([string]$a, [string]$b) {
  return [bool]($a -and $b -and ($a.Trim().TrimEnd('\') -eq $b.Trim().TrimEnd('\')))
}

# The paths that exist, without duplicates, in order.
function Select-ExistingFiles($paths) {
  $result = @()
  foreach ($path in $paths) {
    if ($path -and [IO.File]::Exists($path) -and -not ($result | Where-Object { $_ -eq $path })) { $result += $path }
  }
  return $result
}

# An environment variable as this window has it, or as saved for your account or the PC
# (this window may have been opened before it was set).
function Get-SavedEnv([string]$name) {
  foreach ($scope in 'Process', 'User', 'Machine') {
    $value = [Environment]::GetEnvironmentVariable($name, $scope)
    if ($value) { return $value }
  }
  return $null
}

# A value from both the 64-bit and 32-bit registry, for all users and for you.
function Get-RegistryValues([string]$subkey, [string]$name) {
  $values = @()
  foreach ($hive in 'LocalMachine', 'CurrentUser') {
    foreach ($view in 'Registry64', 'Registry32') {
      try {
        $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
        $key = $base.OpenSubKey($subkey)
        if ($key) {
          $value = [string]$key.GetValue($name)
          if ($value) { $values += $value }
          $key.Close()
        }
        $base.Close()
      } catch { }
    }
  }
  return $values
}

# A window opened from Explorer can carry a PATH from before something was installed.
# Rebuild it from the saved PATH, keeping anything only this window has at the end.
function Update-SessionPath {
  $entries = @()
  $seen = @{}
  foreach ($part in @([Environment]::GetEnvironmentVariable('Path', 'Machine'), [Environment]::GetEnvironmentVariable('Path', 'User'), $env:Path)) {
    foreach ($entry in "$part" -split ';') {
      $key = $entry.Trim().TrimEnd('\').ToLowerInvariant()
      if ($key -and -not $seen.ContainsKey($key)) {
        $seen[$key] = $true
        $entries += $entry.Trim()
      }
    }
  }
  $env:Path = $entries -join ';'
}

# The first $exe that programs started later (like the app from the Start menu) find:
# the PC's PATH comes first, then your account's.
function Find-OnSavedPath([string]$exe) {
  foreach ($scope in 'Machine', 'User') {
    foreach ($dir in ([string][Environment]::GetEnvironmentVariable('Path', $scope)) -split ';') {
      $path = Join-Dir $dir $exe
      if ($path -and [IO.File]::Exists($path)) { return $path }
    }
  }
  return $null
}

# Puts $dir first in your account's PATH. Edits the registry value directly so
# entries like %USERPROFILE%\... stay as they are.
function Add-UserPath([string]$dir) {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
  try {
    $current = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $rest = @($current -split ';' | Where-Object { $_ -and -not (Test-SamePath $_ $dir) })
    $key.SetValue('Path', ((@($dir) + $rest) -join ';'), [Microsoft.Win32.RegistryValueKind]::ExpandString)
  } finally {
    $key.Close()
  }
  Send-EnvironmentChange
}

# Makes sure programs started later find $exe in $dir, so the app can run git and npm
# for updates. Puts $dir on your account's PATH unless the saved PATH already leads there.
function Add-ToolPath([string]$dir, [string]$exe) {
  $first = Find-OnSavedPath $exe
  if ($first -and (Test-SamePath (Split-Path -Parent $first) $dir)) { return }
  Add-UserPath $dir
  Info "Added $dir to your PATH."
}

# Tells Explorer that PATH changed, so the app started from the Start menu finds
# git and npm without signing out first.
function Send-EnvironmentChange {
  try {
    $result = [UIntPtr]::Zero
    [void][TNoteTakerSetup.Native]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result)
  } catch { }
}

# ---------------------------------------------------------------- downloads

function Save-Download([string]$url, [string]$dest, [string]$label) {
  Info "Downloading $label..."
  $curl = Join-Path $env:SystemRoot 'System32\curl.exe'
  Invoke-Tool $curl @('--fail', '--location', '--retry', '3', '--progress-bar', '--output', $dest, $url) "Downloading $label"
}

function Test-Download([string]$file, [string]$sha256, [string]$signer) {
  if ($sha256 -and (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $sha256) { return $false }
  if ($signer) {
    $signature = Get-AuthenticodeSignature -LiteralPath $file
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch ('O=' + [regex]::Escape($signer))) { return $false }
  }
  return $true
}

# Returns the path of a checked download. Reuses the copy a stopped run kept, if it
# still checks out. Downloads go to this run's scratch folder and move into the
# cache only once they pass the check.
function Get-Download([string]$url, [string]$name, [string]$label, [string]$sha256, [string]$signer) {
  $cached = Join-Path $Cache $name
  if ([IO.File]::Exists($cached)) {
    if (Test-Download $cached $sha256 $signer) {
      Info "Using the $label downloaded by an earlier run."
      return $cached
    }
    Remove-Item -LiteralPath $cached -Force
  }
  $fresh = Join-Path $Temp $name
  Save-Download $url $fresh $label
  if (-not (Test-Download $fresh $sha256 $signer)) {
    Remove-Item -LiteralPath $fresh -Force
    throw "The $label download was damaged or wasn't signed as expected. Run setup again."
  }
  New-Item -ItemType Directory -Force -Path $Cache | Out-Null
  Move-Item -LiteralPath $fresh -Destination $cached -Force
  return $cached
}

# ---------------------------------------------------------------- 1. folder

# The URL of the origin remote in $dir's .git\config, or $null. Reads the file
# directly because Git may not be installed yet.
function Get-OriginUrl([string]$dir) {
  $config = Join-Dir $dir '.git\config'
  if (-not $config -or -not [IO.File]::Exists($config)) { return $null }
  $inOrigin = $false
  foreach ($line in [IO.File]::ReadAllLines($config)) {
    if ($line -match '^\s*\[(.+)\]\s*$') {
      $inOrigin = $Matches[1] -match '^remote\s+"origin"$'
    } elseif ($inOrigin -and $line -match '^\s*url\s*=\s*(.+?)\s*$') {
      return $Matches[1]
    }
  }
  return $null
}

function Test-RepoUrl([string]$url) {
  return [bool]($url -match ('^(https://github\.com/|git@github\.com:|ssh://git@github\.com/)' + [regex]::Escape($Repo) + '(\.git)?/?$'))
}

# True if $dir is a git clone whose origin is the TNoteTaker repo.
function Test-OurClone([string]$dir) {
  return Test-RepoUrl (Get-OriginUrl $dir)
}

# Copies of the code set up before: the clone this file sits in, the folder the last
# run used, and the folders the Start menu and desktop shortcuts open.
function Find-ExistingClones {
  $dirs = @()
  $scriptDir = if ($env:TNT_SETUP_SCRIPT) { [IO.Path]::GetDirectoryName($env:TNT_SETUP_SCRIPT) } else { $null }
  if ($scriptDir) { $dirs += [IO.Path]::GetDirectoryName($scriptDir) }
  if ([IO.File]::Exists($LastCloneFile)) { $dirs += ([IO.File]::ReadAllText($LastCloneFile)).Trim() }
  try {
    $shell = New-Object -ComObject WScript.Shell
    foreach ($folder in @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop'))) {
      $link = Join-Path $folder "$AppName.lnk"
      if ([IO.File]::Exists($link)) { $dirs += $shell.CreateShortcut($link).WorkingDirectory }
    }
  } catch { }
  $found = @()
  foreach ($dir in $dirs) {
    if ($dir -and (Test-OurClone $dir) -and -not ($found | Where-Object { Test-SamePath $_ $dir })) { $found += $dir }
  }
  return $found
}

function Test-OneDrive([string]$path) {
  foreach ($root in @($env:OneDrive, $env:OneDriveConsumer, $env:OneDriveCommercial)) {
    if ($root -and ($path + '\').StartsWith($root.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { return $true }
  }
  return $false
}

function Get-FreeGB([string]$path) {
  try { return [math]::Floor((New-Object IO.DriveInfo ([IO.Path]::GetPathRoot($path))).AvailableFreeSpace / 1GB) }
  catch { return $null }
}

function Test-UsableFolder([string]$clone) {
  return -not ((Test-Path -LiteralPath $clone) -and -not (Test-OurClone $clone) -and (Get-ChildItem -LiteralPath $clone -Force | Select-Object -First 1))
}

function Select-CloneFolder {
  $existing = @(Find-ExistingClones)
  # The folder for the code itself (not the one to put it in), for scripted installs.
  if ($env:TNT_SETUP_FOLDER) {
    $clone = [IO.Path]::GetFullPath($env:TNT_SETUP_FOLDER)
    if (-not (Test-UsableFolder $clone)) { throw "$clone (TNT_SETUP_FOLDER) already exists and isn't a copy of $AppName." }
    if (Test-OneDrive $clone) { Warn "$clone is in OneDrive, which would upload about 1-2 GB and can break git." }
    $free = Get-FreeGB $clone
    if ($null -ne $free -and $free -lt 3) { Warn "Only $free GB is free on that drive. Setup needs about 3 GB." }
    $script:OtherClones = @($existing | Where-Object { -not (Test-SamePath $_ $clone) })
    return $clone
  }
  if ($Unattended) { throw 'Set TNT_SETUP_FOLDER to the folder for the code when TNT_SETUP_UNATTENDED is on.' }

  $start = $env:USERPROFILE
  if ($existing.Count) {
    $answer = Show-Message ("Found a copy of $AppName from before:`n$($existing[0])`n`n" +
      "Use it? Setup brings it up to date and reuses everything it already downloaded.`n`n" +
      'No: pick a different folder.') 'YesNo' 'Question'
    if ($answer -eq 'Yes') {
      $script:OtherClones = @($existing | Select-Object -Skip 1)
      return $existing[0]
    }
    $start = Split-Path -Parent $existing[0]
  }

  while ($true) {
    $picked = Select-Folder $start
    if (-not $picked) { throw 'No folder was picked, so nothing was changed.' }
    $start = $picked
    # Picking the TNoteTaker folder itself works too.
    $clone = if (Test-OurClone $picked) { $picked } else { Join-Path $picked $AppName }

    if (-not (Test-UsableFolder $clone)) {
      Show-Message "$clone already exists and isn't a copy of $AppName. Pick a different folder." 'OK' 'Warning' | Out-Null
      continue
    }
    if (Test-OneDrive $clone) {
      $answer = Show-Message ("$clone is in OneDrive.`n`nSetup puts about 1-2 GB there (the speech model and packages), which OneDrive " +
        "would upload, and OneDrive syncing can break git.`n`nUse this folder anyway?") 'YesNo' 'Warning'
      if ($answer -ne 'Yes') { continue }
    }
    $free = Get-FreeGB $clone
    if ($null -ne $free -and $free -lt 3) {
      $answer = Show-Message "Only $free GB is free on that drive. Setup needs about 3 GB.`n`nUse this folder anyway?" 'YesNo' 'Warning'
      if ($answer -ne 'Yes') { continue }
    }
    $script:OtherClones = @($existing | Where-Object { -not (Test-SamePath $_ $clone) })
    return $clone
  }
}

function Save-LastClone([string]$clone) {
  New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
  # With a BOM, so TNoteTaker-Setup.exe reads folder names with accented letters right.
  [IO.File]::WriteAllText($LastCloneFile, $clone, (New-Object Text.UTF8Encoding $true))
}

# ---------------------------------------------------------------- 2. Visual C++ runtime

# whisper-server.exe needs these Visual C++ runtime DLLs, which aren't on every PC.
# Returns the oldest of their versions, or $null if one is missing.
function Get-VcRuntimeVersion {
  $system = if ([Environment]::Is64BitProcess) { 'System32' } else { 'Sysnative' }
  $dir = Join-Path $env:SystemRoot $system
  $oldest = $null
  foreach ($dll in 'msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'vcomp140.dll') {
    $path = Join-Path $dir $dll
    if (-not [IO.File]::Exists($path)) { return $null }
    $info = (Get-Item -LiteralPath $path).VersionInfo
    $version = New-Object Version $info.FileMajorPart, $info.FileMinorPart, $info.FileBuildPart
    if (-not $oldest -or $version -lt $oldest) { $oldest = $version }
  }
  return $oldest
}

function Install-VcRuntimeIfNeeded {
  $have = Get-VcRuntimeVersion
  if ($have -and $have -ge $MinVcRuntime) {
    Info "Already installed ($have)."
    return
  }
  if ($have) { Info "Version $have is installed, but whisper.cpp needs $MinVcRuntime or later." }
  Assert-CanAsk 'Installing the Visual C++ runtime'
  $exe = Get-Download 'https://aka.ms/vc14/vc_redist.x64.exe' 'vc_redist.x64.exe' 'Visual C++ runtime' '' 'Microsoft Corporation'
  Info 'Windows will ask whether to allow the Visual C++ installer. Click Yes.'
  try {
    $process = Start-Process -FilePath $exe -ArgumentList '/install /quiet /norestart' -Verb RunAs -Wait -PassThru
  } catch {
    throw 'The Visual C++ runtime needs that permission to install. Run setup again and click Yes when Windows asks.'
  }
  # 1638: a newer version is already installed. 3010: installed, restart needed.
  if (@(0, 1638, 3010) -notcontains $process.ExitCode) {
    throw "The Visual C++ runtime installer failed (exit code $($process.ExitCode))."
  }
  $have = Get-VcRuntimeVersion
  if (-not $have -or $have -lt $MinVcRuntime) {
    Remove-Item -LiteralPath $exe -Force -ErrorAction SilentlyContinue
    throw 'The Visual C++ runtime installed, but Windows will only switch to it after a restart. Restart, then run setup again.'
  }
  Info "Installed ($have)."
}

# ---------------------------------------------------------------- 3. Git

function Get-ScoopRoot {
  $root = Get-SavedEnv 'SCOOP'
  if ($root) { return $root }
  return Join-Path $env:USERPROFILE 'scoop'
}

# Every git.exe on this PC that setup knows how to find, PATH first.
function Get-GitCandidates {
  $paths = @()
  foreach ($command in @(Get-Command git.exe -All -ErrorAction SilentlyContinue)) { $paths += $command.Source }
  $roots = @(Get-RegistryValues 'SOFTWARE\GitForWindows' 'InstallPath')
  $roots += Join-Dir $env:ProgramFiles 'Git'
  $roots += Join-Dir ${env:ProgramFiles(x86)} 'Git'
  $roots += Join-Dir $env:LOCALAPPDATA 'Programs\Git'
  $roots += Join-Dir (Get-ScoopRoot) 'apps\git\current'
  foreach ($root in $roots) { $paths += Join-Dir $root 'cmd\git.exe' }
  return Select-ExistingFiles $paths
}

function Install-Git {
  $release = Invoke-RestMethod -UseBasicParsing -UserAgent 'TNoteTaker-setup' -Uri 'https://api.github.com/repos/git-for-windows/git/releases/latest'
  $asset = $null
  foreach ($candidate in $release.assets) {
    if ($candidate.name -match '^Git-[\d.]+-64-bit\.exe$') { $asset = $candidate; break }
  }
  if (-not $asset) { throw "Couldn't find the Git for Windows installer on GitHub." }
  $sha256 = if ($asset.digest -match '^sha256:([0-9a-f]{64})$') { $Matches[1] } else { '' }
  $signer = if ($sha256) { '' } else { 'Johannes Schindelin' }
  $exe = Get-Download $asset.browser_download_url $asset.name $asset.name $sha256 $signer

  Info 'Installing Git for your account...'
  $dir = Join-Path $env:LOCALAPPDATA 'Programs\Git'
  # Notepad as the editor, so a commit without -m doesn't drop into Vim.
  $process = Start-Process -FilePath $exe -Wait -PassThru -ArgumentList @(
    '/VERYSILENT', '/NORESTART', '/NOCANCEL', '/SP-', '/SUPPRESSMSGBOXES', "/DIR=`"$dir`"",
    '/o:PathOption=Cmd', '/o:EditorOption=Notepad')
  if ($process.ExitCode -ne 0) { throw "The Git installer failed (exit code $($process.ExitCode))." }
  Update-SessionPath
  $script:Git = Join-Path $dir 'cmd\git.exe'
  if (-not [IO.File]::Exists($script:Git)) { throw "Git installed, but $($script:Git) is missing." }
  Info "Installed ($(Get-ToolOutput $script:Git @('--version')))."
}

function Install-GitIfNeeded {
  $candidates = @(Get-GitCandidates)
  $script:Git = $null
  foreach ($candidate in $candidates) {
    # Setup signs in to GitHub through Git Credential Manager, part of Git for Windows.
    if (Get-ToolOutput $candidate @('credential-manager', '--version')) { $script:Git = $candidate; break }
  }
  if ($script:Git) {
    Info "Found $(Get-ToolOutput $script:Git @('--version')) at $($script:Git)."
  } else {
    if ($candidates.Count) {
      Info "Found Git at $($candidates[0]), but without Git Credential Manager, which setup needs to sign in to GitHub. Installing Git for Windows, which has it."
    }
    Install-Git
  }

  $dir = Split-Path -Parent $script:Git
  $env:Path = "$dir;$env:Path"
  Add-ToolPath $dir 'git.exe'
  $first = Find-OnSavedPath 'git.exe'
  if ($first -and -not (Test-SamePath (Split-Path -Parent $first) $dir) -and -not (Get-ToolOutput $first @('credential-manager', '--version'))) {
    Warn "The Git at $first comes first on the PC's PATH but can't sign in to GitHub, so the app's updates may fail. Uninstall that Git (Settings > Apps > Installed apps)."
  }
  if (-not (Get-ToolOutput $script:Git @('config', '--get-all', 'credential.helper'))) {
    Invoke-Tool $script:Git @('config', '--global', 'credential.helper', 'manager') 'git config'
  }
}

# ---------------------------------------------------------------- 4. Node.js

function Get-NodeVersion([string]$node) {
  $output = Get-ToolOutput $node @('--version')
  if ("$output" -match '^v(\d+\.\d+\.\d+)') { return [version]$Matches[1] }
  return $null
}

function Find-Npm([string]$node) {
  foreach ($name in 'npm.cmd', 'npm.exe') {
    $path = Join-Dir (Split-Path -Parent $node) $name
    if ([IO.File]::Exists($path)) { return $path }
  }
  return $null
}

# True if $node is new enough and has npm next to it.
function Test-NodeOk([string]$node) {
  $version = Get-NodeVersion $node
  return [bool]($version -and $version -ge $MinNode -and (Find-Npm $node))
}

# Every node.exe on this PC that setup knows how to find, PATH first.
function Get-NodeCandidates {
  $paths = @()
  foreach ($command in @(Get-Command node.exe -All -ErrorAction SilentlyContinue)) { $paths += $command.Source }
  foreach ($root in @(Get-RegistryValues 'SOFTWARE\Node.js' 'InstallPath')) { $paths += Join-Dir $root 'node.exe' }
  $paths += Join-Dir (Get-SavedEnv 'NVM_SYMLINK') 'node.exe'
  $paths += Join-Dir $env:LOCALAPPDATA 'Volta\bin\node.exe'
  $paths += Join-Dir (Get-ScoopRoot) 'apps\nodejs-lts\current\node.exe'
  $paths += Join-Dir (Get-ScoopRoot) 'apps\nodejs\current\node.exe'
  $paths += Join-Dir $env:ProgramFiles 'nodejs\node.exe'
  $paths += Join-Dir $env:LOCALAPPDATA 'Programs\nodejs\node.exe'
  return Select-ExistingFiles $paths
}

# The newest Node.js LTS release, from nodejs.org.
function Get-NodeRelease {
  if (-not $script:NodeRelease) {
    $index = Invoke-RestMethod -UseBasicParsing -Uri 'https://nodejs.org/dist/index.json'
    foreach ($candidate in $index) {
      if ($candidate.lts -and $candidate.files -contains 'win-x64-zip' -and $candidate.files -contains 'win-x64-msi') {
        $script:NodeRelease = $candidate
        break
      }
    }
    if (-not $script:NodeRelease) { throw "Couldn't find a Node.js LTS release on nodejs.org." }
  }
  return $script:NodeRelease
}

# Downloads one file of that release, checked against the release's SHASUMS256.txt.
function Get-NodeFile([string]$fileName) {
  $base = "https://nodejs.org/dist/$((Get-NodeRelease).version)"
  if (-not $script:NodeSums) { $script:NodeSums = [string](Invoke-WebRequest -UseBasicParsing -Uri "$base/SHASUMS256.txt").Content }
  $expected = $null
  foreach ($line in $script:NodeSums -split "`n") {
    if ($line -match ('^([0-9a-f]{64})\s+' + [regex]::Escape($fileName) + '\s*$')) { $expected = $Matches[1] }
  }
  if (-not $expected) { throw "Couldn't find the checksum for $fileName." }
  return Get-Download "$base/$fileName" $fileName $fileName $expected ''
}

function Find-Volta {
  $found = Get-Command volta.exe -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($found) { return $found.Source }
  $path = Join-Dir $env:ProgramFiles 'Volta\volta.exe'
  if ([IO.File]::Exists($path)) { return $path }
  return $null
}

# The Scoop app (nodejs-lts or nodejs) that a Scoop node.exe or its shim belongs to.
function Get-ScoopApp([string]$node) {
  $target = $node
  $shim = [IO.Path]::ChangeExtension($node, '.shim')
  if ([IO.File]::Exists($shim)) {
    foreach ($line in [IO.File]::ReadAllLines($shim)) {
      if ($line -match '^\s*path\s*=\s*"?([^"]+?)"?\s*$') { $target = $Matches[1] }
    }
  }
  if ($target -match '\\apps\\([^\\]+)\\') { return $Matches[1] }
  throw "couldn't tell which Scoop app $node belongs to"
}

# What installed $node, if it's something setup can upgrade it with.
function Get-NodeManager([string]$node) {
  $dir = Split-Path -Parent $node
  if ($node -match '\\Volta\\' -and (Find-Volta)) { return 'Volta' }
  $nvmHome = Get-SavedEnv 'NVM_HOME'
  if ($nvmHome -and (Test-SamePath $dir (Get-SavedEnv 'NVM_SYMLINK')) -and [IO.File]::Exists((Join-Dir $nvmHome 'nvm.exe'))) { return 'nvm-windows' }
  if ($node -match '\\scoop\\' -and [IO.File]::Exists((Join-Dir (Get-ScoopRoot) 'shims\scoop.cmd'))) { return 'Scoop' }
  foreach ($root in @(Get-RegistryValues 'SOFTWARE\Node.js' 'InstallPath')) {
    if (Test-SamePath $dir $root) { return 'the Node.js installer' }
  }
  return $null
}

function Update-Node([string]$manager, [string]$node) {
  $version = (Get-NodeRelease).version.TrimStart('v')
  switch ($manager) {
    'Volta' {
      Invoke-Tool (Find-Volta) @('install', "node@$version") 'volta install'
    }
    'nvm-windows' {
      Assert-CanAsk 'Switching Node.js versions with nvm-windows'
      $nvm = Join-Dir (Get-SavedEnv 'NVM_HOME') 'nvm.exe'
      Invoke-Tool $nvm @('install', $version) 'nvm install'
      # nvm-windows may ask Windows for permission to switch versions.
      Invoke-Tool $nvm @('use', $version) 'nvm use'
    }
    'Scoop' {
      Invoke-Tool (Join-Dir (Get-ScoopRoot) 'shims\scoop.cmd') @('update', (Get-ScoopApp $node)) 'scoop update'
    }
    default {
      # Installing a newer Node.js MSI upgrades the old one in place.
      Assert-CanAsk 'Upgrading the Node.js installed for all users'
      $msi = Get-NodeFile "node-$((Get-NodeRelease).version)-x64.msi"
      Info 'Windows will ask whether to allow the Node.js installer. Click Yes.'
      try {
        $process = Start-Process -FilePath 'msiexec.exe' -ArgumentList "/i `"$msi`" /qn /norestart" -Verb RunAs -Wait -PassThru
      } catch {
        throw 'Windows did not get permission to run the Node.js installer'
      }
      if (@(0, 3010) -notcontains $process.ExitCode) { throw "the Node.js installer failed (exit code $($process.ExitCode))" }
    }
  }
}

# Upgrades a too-old Node.js with whatever installed it. Returns its path if that
# worked, or $null.
function Update-ExistingNode([string]$node) {
  $version = Get-NodeVersion $node
  $manager = Get-NodeManager $node
  if (-not $manager) {
    Info "Node.js $version at $node is older than $MinNode, and setup can't tell what installed it."
    return $null
  }
  Info "Node.js $version at $node is older than $MinNode. Upgrading it with $manager..."
  try {
    Update-Node $manager $node
    Update-SessionPath
  } catch {
    Warn "Upgrading Node.js with $manager didn't work ($($_.Exception.Message)). Setup uses a separate copy instead."
    return $null
  }
  if (Test-NodeOk $node) {
    Info "Upgraded to Node.js $(Get-NodeVersion $node)."
    return $node
  }
  Warn "Node.js at $node was still older than $MinNode after upgrading it with $manager. Setup uses a separate copy instead."
  return $null
}

function Install-NodePortable {
  $release = Get-NodeRelease
  $name = "node-$($release.version)-win-x64"
  $zip = Get-NodeFile "$name.zip"
  Info 'Installing Node.js for your account...'
  # Windows' own tar reads zip files and is much faster than Expand-Archive.
  Invoke-Tool (Join-Path $env:SystemRoot 'System32\tar.exe') @('-xf', $zip, '-C', $Temp) 'Unpacking Node.js'
  $dir = Join-Path $env:LOCALAPPDATA 'Programs\nodejs'
  if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force }
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dir) | Out-Null
  Move-Item -LiteralPath (Join-Path $Temp $name) -Destination $dir
  Info "Installed Node.js $($release.version)."
  return (Join-Path $dir 'node.exe')
}

function Install-NodeIfNeeded {
  # Prefer the Node.js that programs started later (like the app) find first.
  $node = Find-OnSavedPath 'node.exe'
  $tried = $null
  if ($node -and -not (Test-NodeOk $node)) {
    $tried = $node
    $node = Update-ExistingNode $node
  }
  if (-not $node) {
    # Installed but not on the saved PATH: only on this window's PATH, or in a known folder.
    $candidates = @(Get-NodeCandidates)
    foreach ($candidate in $candidates) {
      if (Test-NodeOk $candidate) { $node = $candidate; break }
    }
    if (-not $node) {
      foreach ($candidate in $candidates) {
        if (-not (Test-SamePath $candidate $tried)) { $node = Update-ExistingNode $candidate; break }
      }
    }
  }
  if ($node) {
    Info "Using Node.js $(Get-NodeVersion $node) at $node."
  } else {
    $node = Install-NodePortable
  }

  $script:Node = $node
  $script:Npm = Find-Npm $node
  $dir = Split-Path -Parent $node
  # npm scripts run whichever node comes first on PATH, so make it this one.
  $env:Path = "$dir;$env:Path"
  Add-ToolPath $dir 'node.exe'
  $first = Find-OnSavedPath 'node.exe'
  if ($first -and -not (Test-NodeOk $first)) {
    Warn "The older Node.js at $first comes first on the PC's PATH, so the app would use it when an update changes its packages. Uninstall it (Settings > Apps > Installed apps)."
  }
}

# ---------------------------------------------------------------- 5. GitHub

# Talks to Git Credential Manager through `git credential`. "fill" returns the saved
# GitHub sign-in, or opens a sign-in window if there isn't one.
function Invoke-GitCredential([string]$action, $fields) {
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = $script:Git
  $info.Arguments = "credential $action"
  $info.UseShellExecute = $false
  $info.RedirectStandardInput = $true
  $info.RedirectStandardOutput = $true
  $process = [System.Diagnostics.Process]::Start($info)
  $text = ''
  foreach ($key in $fields.Keys) { $text += "$key=$($fields[$key])`n" }
  $process.StandardInput.Write("$text`n")
  $process.StandardInput.Close()
  $output = $process.StandardOutput.ReadToEnd()
  $process.WaitForExit()
  if ($process.ExitCode -ne 0) { return $null }
  $result = [ordered]@{}
  foreach ($line in $output -split "`n") {
    $line = $line.TrimEnd("`r")
    $equals = $line.IndexOf('=')
    if ($equals -gt 0) { $result[$line.Substring(0, $equals)] = $line.Substring($equals + 1) }
  }
  return $result
}

function Invoke-GitHub([string]$method, [string]$path, [string]$token) {
  $response = Invoke-RestMethod -UseBasicParsing -Method $method -Uri "https://api.github.com$path" `
    -UserAgent 'TNoteTaker-setup' -Headers @{ Authorization = "Bearer $token" }
  return $response
}

function Get-HttpStatus($errorRecord) {
  $response = $errorRecord.Exception.Response
  if ($response) { return [int]$response.StatusCode }
  return 0
}

# Signs in to GitHub and makes sure that account can read the repo (and push to it,
# for a contributor). Returns the GitHub user.
function Connect-GitHub {
  Info 'Sign in to GitHub in the window or browser tab that opens. Create a free account there if you need one.'
  Info 'If nothing appears, look for a GitHub window on the taskbar. If you already signed in on this PC, nothing appears.'
  $attempts = 0
  while ($true) {
    $attempts++
    if ($attempts -gt 5) { throw "Couldn't sign in to GitHub." }
    $credential = Invoke-GitCredential 'fill' ([ordered]@{ protocol = 'https'; host = 'github.com' })
    if (-not $credential -or -not $credential['password']) { throw "GitHub sign-in didn't finish. Run setup again to retry." }
    $token = $credential['password']

    $user = $null
    try { $user = Invoke-GitHub 'GET' '/user' $token }
    catch { if ((Get-HttpStatus $_) -ne 401) { throw } }
    if (-not $user) {
      # The saved sign-in stopped working (revoked or expired). Forget it and sign in again.
      Invoke-GitCredential 'reject' $credential | Out-Null
      continue
    }
    Invoke-GitCredential 'approve' $credential | Out-Null
    Info "Signed in to GitHub as $($user.login)."

    if (Wait-RepoAccess $token $user.login) { return $user }
    # They asked to use a different account: forget this one and sign in again.
    Invoke-GitCredential 'reject' $credential | Out-Null
  }
}

# Waits until $login can push to the repo (or read it, for the installer), accepting the
# invite to it on the way. Returns $false if they'd rather sign in with a different account.
function Wait-RepoAccess([string]$token, [string]$login) {
  while ($true) {
    $repoInfo = $null
    try { $repoInfo = Invoke-GitHub 'GET' "/repos/$Repo" $token }
    catch { if ((Get-HttpStatus $_) -ne 404) { throw } }
    if ($repoInfo -and ($repoInfo.permissions.push -or -not $Contributor)) {
      Info "$login has access to $Repo."
      return $true
    }

    if (-not $repoInfo) {
      $invite = $null
      foreach ($candidate in (Invoke-GitHub 'GET' '/user/repository_invitations' $token)) {
        if ($candidate.repository.full_name -eq $Repo) { $invite = $candidate }
      }
      if ($invite) {
        Info "Accepting the invite to $Repo..."
        try {
          Invoke-GitHub 'PATCH' "/user/repository_invitations/$($invite.id)" $token | Out-Null
          continue
        } catch {
          Warn "Couldn't accept the invite automatically. Accept it in the browser page that just opened."
          Start-Process "https://github.com/$Repo/invitations"
        }
      }
    }

    $problem = if ($repoInfo) { "can see $Repo but can't push to it" } else { "doesn't have access to $Repo yet" }
    Write-Host ''
    Write-Host "  The GitHub account $login $problem." -ForegroundColor Yellow
    Write-Host "  ${Owner}: add $login as a collaborator at https://github.com/$Repo/settings/access" -ForegroundColor Yellow
    $answer = Show-Message ("The GitHub account `"$login`" $problem.`n`n" +
      "${Owner}: add $login as a collaborator (with write access) at`nhttps://github.com/$Repo/settings/access`n`n" +
      "Then click Yes. Setup accepts the invite for you.`n`n" +
      "Yes: check again`n" +
      "No: use a different GitHub account (sign out of github.com in your browser first)`n" +
      'Cancel: stop setup') 'YesNoCancel' 'Warning'
    if ($answer -eq 'No') { return $false }
    if ($answer -ne 'Yes') { throw 'Setup stopped before getting the code. Run it again once you have access.' }
  }
}

# Commits need a name and an email. Uses GitHub's private no-reply address so the
# real email stays out of the history.
function Set-GitIdentity($user) {
  if (-not (Get-ToolOutput $script:Git @('config', '--global', 'user.name'))) {
    $name = if ($user.name) { $user.name } else { $user.login }
    Invoke-Tool $script:Git @('config', '--global', 'user.name', $name) 'git config'
    Info "Your commits will show the name $name."
  }
  if (-not (Get-ToolOutput $script:Git @('config', '--global', 'user.email'))) {
    $email = "$($user.id)+$($user.login)@users.noreply.github.com"
    Invoke-Tool $script:Git @('config', '--global', 'user.email', $email) 'git config'
    Info "Your commits will use GitHub's private email for you, $email."
  }
}

# ---------------------------------------------------------------- 6-7. code and branch

# An existing clone must push to the repo too, and fetch without a prompt, since the
# app checks for updates in the background.
# True if $clone is a copy that fetches over SSH, and that works without a prompt.
function Test-SshOrigin([string]$clone) {
  if (-not (Test-OurClone $clone) -or (Get-OriginUrl $clone) -match '^https://') { return $false }
  $saved = $env:GIT_SSH_COMMAND
  # The ssh git would use (an ssh with your agent, say), told never to ask anything.
  $ssh = if ($saved) { $saved } else { Get-ToolOutput $script:Git @('-C', $clone, 'config', 'core.sshCommand') }
  if (-not $ssh) { $ssh = 'ssh' }
  $env:GIT_SSH_COMMAND = "$ssh -o BatchMode=yes -o ConnectTimeout=10"
  try { return [bool](Get-ToolOutput $script:Git @('-C', $clone, 'ls-remote', '--heads', 'origin')) }
  finally { $env:GIT_SSH_COMMAND = $saved }
}

function Confirm-Origin([string]$clone) {
  $push = Get-ToolOutput $script:Git @('-C', $clone, 'remote', 'get-url', '--push', 'origin')
  if (-not (Test-RepoUrl "$push")) {
    throw "The copy at $clone pushes to $push instead of $Repo. Pick a different folder, or fix it with: git remote set-url --push origin https://github.com/$Repo.git"
  }
  if ((Get-OriginUrl $clone) -notmatch '^https://' -and -not (Test-SshOrigin $clone)) {
    Invoke-Tool $script:Git @('remote', 'set-url', 'origin', "https://github.com/$Repo.git") 'git remote set-url' $clone
    Info 'Switched this copy from SSH to HTTPS, so it uses your GitHub sign-in.'
  }
}

function Get-Code([string]$clone) {
  if (Test-OurClone $clone) {
    Confirm-Origin $clone
    Info 'Already cloned. Getting the latest from GitHub...'
    Invoke-Tool $script:Git @('fetch', '--prune', 'origin') 'git fetch' $clone
    # A clone made with --single-branch of another branch doesn't fetch main by itself.
    Invoke-Tool $script:Git @('fetch', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main') 'git fetch' $clone
    # A clone that was stopped part-way (Stop in the wizard, or a closed window) has no
    # commit checked out yet, or only some of its files and no index. Finish it from main,
    # but only one this setup was cloning: anyone else's copy may hold their own work.
    $gitDir = Join-Path $clone '.git'
    if (-not (Test-GitRef $clone 'HEAD') -or -not (Test-Path -LiteralPath (Join-Path $gitDir 'index'))) {
      $cloning = if ([IO.File]::Exists($CloningFile)) { ([IO.File]::ReadAllText($CloningFile)).Trim() } else { '' }
      if (-not $cloning -or -not (Test-SamePath $cloning $clone)) {
        throw "git can't tell which files the copy at $clone has (no commit is checked out, or its index is missing). Setup didn't leave it like that, so it won't touch it: it may hold work of your own. If nothing in that folder is yours, delete the folder and run setup again. Otherwise fix it with git, or move it somewhere else."
      }
      Info 'This copy was stopped part-way through its download. Finishing it...'
      # Left by the git that was stopped. Nothing else works in a copy without an index.
      Remove-Item -LiteralPath (Join-Path $gitDir 'index.lock') -Force -ErrorAction SilentlyContinue
      Invoke-Tool $script:Git @('checkout', '--force', '-B', 'main', 'origin/main') 'git checkout' $clone
    }
  } else {
    New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
    [IO.File]::WriteAllText($CloningFile, $clone, (New-Object Text.UTF8Encoding $true))
    Invoke-Tool $script:Git @('clone', '--branch', 'main', "https://github.com/$Repo.git", $clone) 'git clone'
  }
  Remove-Item -LiteralPath $CloningFile -Force -ErrorAction SilentlyContinue
}

function Test-GitRef([string]$clone, [string]$ref) {
  return [bool](Get-ToolOutput $script:Git @('-C', $clone, 'rev-parse', '--verify', '--quiet', $ref))
}

function Test-Uncommitted([string]$clone) {
  return [bool](Get-ToolOutput $script:Git @('-C', $clone, 'status', '--porcelain', '--untracked-files=no'))
}

# How many commits the checked-out branch is behind and ahead of GitHub's $branch.
function Get-BehindAhead([string]$clone, [string]$branch) {
  $counts = "$(Get-ToolOutput $script:Git @('-C', $clone, 'rev-list', '--left-right', '--count', "origin/$branch...HEAD"))" -split '\s+'
  if ($counts.Count -lt 2) { throw "Couldn't compare $branch with GitHub's copy." }
  return [int]$counts[0], [int]$counts[1]
}

# The installer's copy follows main, the latest version: the app updates from whichever
# branch its clone has checked out. Puts the copy on main (asking first if it follows
# another branch) and brings it up to date. Returns the branch it ends up on.
function Set-LatestVersion([string]$clone) {
  $git = $script:Git
  $current = Get-ToolOutput $git @('-C', $clone, 'branch', '--show-current')
  if ($current -ne 'main') {
    $where = if ($current) { "the $current branch" } else { 'a detached commit' }
    if (Test-Uncommitted $clone) {
      Warn "The copy at $clone is on $where and has uncommitted changes, so it stays there. Commit or stash them, then run this again to switch it to main."
      return $current
    }
    Info "The copy at $clone follows $where, not main (the latest version)."
    $answer = Show-Message ("The copy at $clone follows $where, not main (the latest version).`n`n" +
      "Switch it to main? Commits on $where stay in the copy.`n`nNo: keep it on $where.") 'YesNo' 'Question' 'No'
    if ($answer -ne 'Yes') {
      Info "Kept it on $where."
      return $current
    }
    # Never overwrite the model or whisper builds (ignored files only on this PC).
    if (Test-GitRef $clone 'refs/heads/main') {
      Invoke-Tool $git @('checkout', '--no-overwrite-ignore', 'main') 'git checkout' $clone
    } else {
      Invoke-Tool $git @('checkout', '--no-overwrite-ignore', '--no-track', '-b', 'main', 'origin/main') 'git checkout' $clone
    }
    if ((Get-ToolOutput $git @('-C', $clone, 'branch', '--show-current')) -ne 'main') { throw "Couldn't check out main." }
    Info 'Switched it to main.'
  }

  # Track main explicitly, like the app's updater: git refuses to for a clone that only
  # fetches another branch (git clone --single-branch).
  Invoke-Tool $git @('config', 'branch.main.remote', 'origin') 'git config' $clone
  Invoke-Tool $git @('config', 'branch.main.merge', 'refs/heads/main') 'git config' $clone
  $behind, $ahead = Get-BehindAhead $clone 'main'
  if ($ahead) {
    Warn "This copy's main has $ahead commit(s) that aren't on GitHub, so the app can't update it. Ask $Owner what to do with them."
  } elseif ($behind -and (Test-Uncommitted $clone)) {
    Warn "GitHub has $behind newer commit(s), but this copy has uncommitted changes, so it stays on the version it has. Undo the changes (git checkout -- .), then run this again."
  } elseif ($behind) {
    Invoke-Tool $git @('merge', '--ff-only', '--no-overwrite-ignore', '--quiet', 'origin/main') 'git merge' $clone
    Info "Updated it to the latest version ($behind new commit(s))."
  } else {
    Info 'It has the latest version.'
  }
  return 'main'
}

# The code just fetched has its own copy of this installer, which knows what that code
# needs (a newer Node.js, say). Returns its path if it differs from the running file, so
# setup can carry on with it instead. TNT_SETUP_NO_HANDOFF=1 keeps the running file.
function Find-NewerInstaller([string]$clone, [string]$branch) {
  if ($Contributor -or $branch -ne 'main' -or $env:TNT_SETUP_NO_HANDOFF -eq '1' -or -not $OwnText) { return $null }
  $installer = Join-Path $clone 'scripts\Install-TNoteTaker.cmd'
  if (-not [IO.File]::Exists($installer)) { return $null }
  # Only a copy that really is at GitHub's main: one that couldn't be updated may have an
  # older installer than this file.
  if ((Get-ToolOutput $script:Git @('-C', $clone, 'rev-parse', 'HEAD')) -ne (Get-ToolOutput $script:Git @('-C', $clone, 'rev-parse', 'origin/main'))) { return $null }
  if (([IO.File]::ReadAllText($installer) -replace "`r`n", "`n") -eq $OwnText) { return $null }
  return $installer
}

# Runs that installer in this window on the same folder, the way the .cmd starts this
# one, and returns its exit code. It shows its own result and "Press Enter".
function Invoke-NewerInstaller([string]$installer, [string]$clone) {
  $env:TNT_SETUP_SCRIPT = $installer
  $env:TNT_SETUP_FOLDER = $clone
  $env:TNT_SETUP_NO_HANDOFF = '1'
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $info.Arguments = '-NoProfile -ExecutionPolicy Bypass -Command "& ([ScriptBlock]::Create([IO.File]::ReadAllText($env:TNT_SETUP_SCRIPT)))"'
  $info.UseShellExecute = $false
  $process = [System.Diagnostics.Process]::Start($info)
  $process.WaitForExit()
  return $process.ExitCode
}

# Checks out <login>-changes (new ones start from main) and puts it on GitHub.
# The app follows whichever branch the clone has checked out.
function Set-Branch([string]$clone, [string]$login) {
  $git = $script:Git
  $branch = "$($login.ToLowerInvariant())-changes"
  $current = Get-ToolOutput $git @('-C', $clone, 'branch', '--show-current')
  if ($current -ne $branch) {
    if (Test-Uncommitted $clone) {
      $where = if ($current) { "the $current branch" } else { 'a detached commit' }
      throw "The code at $clone has uncommitted changes on $where, so setup can't switch it to $branch. Commit or stash them (or check out $branch yourself), then run setup again."
    }
    # Never overwrite the model or whisper builds (ignored files only on this PC).
    if (Test-GitRef $clone "refs/heads/$branch") {
      Invoke-Tool $git @('checkout', '--no-overwrite-ignore', $branch) 'git checkout' $clone
    } elseif (Test-GitRef $clone "refs/remotes/origin/$branch") {
      Invoke-Tool $git @('checkout', '--no-overwrite-ignore', '-b', $branch, '--track', "origin/$branch") 'git checkout' $clone
    } else {
      Invoke-Tool $git @('checkout', '--no-overwrite-ignore', '--no-track', '-b', $branch, 'origin/main') 'git checkout' $clone
    }
    if ((Get-ToolOutput $git @('-C', $clone, 'branch', '--show-current')) -ne $branch) { throw "Couldn't check out $branch." }
  }

  if (-not (Test-GitRef $clone "refs/remotes/origin/$branch")) {
    # Push it only while it holds nothing but main (new, or a run stopped before the
    # push). Commits of their own stay on this PC until they push them.
    $own = Get-ToolOutput $git @('-C', $clone, 'rev-list', '--count', 'origin/main..HEAD')
    if ("$own" -ne '0') {
      $script:BranchOnGitHub = $false
      Warn "$branch isn't on GitHub, and it has commits that aren't on main. Run git push --set-upstream origin $branch when you're ready to share them. Until then the app can't update."
      return $branch
    }
    Invoke-Tool $git @('push', '--set-upstream', 'origin', $branch) 'git push' $clone
    Info "Pushed $branch to GitHub."
    return $branch
  }

  Invoke-Tool $git @('branch', "--set-upstream-to=origin/$branch") 'git branch' $clone
  $behind, $ahead = Get-BehindAhead $clone $branch
  if ($behind -and $ahead) {
    Warn "Your $branch and the one on GitHub have both changed. Run git pull, then git push, to bring them together. Until then the app can't update."
  } elseif ($ahead) {
    Warn "$ahead commit(s) on $branch aren't on GitHub yet. Run git push when you're ready to share them."
  } elseif ($behind -and -not (Test-Uncommitted $clone)) {
    Invoke-Tool $git @('merge', '--ff-only', '--no-overwrite-ignore', '--quiet', "origin/$branch") 'git merge' $clone
    Info "Brought $branch up to date with GitHub."
  } elseif ($behind) {
    Info "GitHub has $behind newer commit(s) on $branch. The app's Update button installs them once your changes are committed."
  } else {
    Info "$branch is on GitHub and up to date."
  }
  return $branch
}

# ---------------------------------------------------------------- 8-9. app

# If another copy of the code on this PC already downloaded the speech model or a
# whisper.cpp build, copy it instead of downloading it again. npm run setup skips
# whatever is already there.
function Copy-EarlierDownloads([string]$clone) {
  # Copies and downloads cut short by an earlier run; nothing picks them up again.
  # Not the Antigravity CLI's: the app may be downloading it right now, and
  # src/agy.js clears its own once the process that started one has ended.
  foreach ($folder in 'models', 'bin') {
    $dir = Join-Path $clone $folder
    if (Test-Path -LiteralPath $dir) {
      Get-ChildItem -LiteralPath $dir -Filter '*.part' -Force | Where-Object { $_.Name -notlike 'antigravity-*' } |
        Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
  foreach ($other in $script:OtherClones) {
    foreach ($folder in 'models', 'bin') {
      $from = Join-Path $other $folder
      if (-not (Test-Path -LiteralPath $from)) { continue }
      foreach ($item in @(Get-ChildItem -LiteralPath $from -Force)) {
        # whisper.json is rewritten by npm run setup; .part and .zip are unfinished downloads.
        if ($item.Name -eq 'whisper.json' -or $item.Name -like '*.part' -or $item.Name -like '*.zip') { continue }
        $to = Join-Path (Join-Path $clone $folder) $item.Name
        if (Test-Path -LiteralPath $to) { continue }
        Info "Copying $folder\$($item.Name) from $other instead of downloading it again..."
        New-Item -ItemType Directory -Force -Path (Join-Path $clone $folder) | Out-Null
        # Copy under another name first: npm run setup skips files that exist, so a copy
        # cut short must not end up with the real name.
        $part = "$to.part"
        try {
          if (Test-Path -LiteralPath $part) { Remove-Item -LiteralPath $part -Recurse -Force }
          Copy-Item -LiteralPath $item.FullName -Destination $part -Recurse
          Move-Item -LiteralPath $part -Destination $to
        } catch {
          Remove-Item -LiteralPath $part -Recurse -Force -ErrorAction SilentlyContinue
          Warn "Couldn't copy $folder\$($item.Name) from $other ($($_.Exception.Message)), so npm run setup downloads it instead."
        }
      }
    }
  }
}

function Install-App([string]$clone) {
  Info 'Installing packages (npm install)...'
  # --no-save, like the app's updater, so npm never rewrites package-lock.json.
  Invoke-Tool $script:Npm @('install', '--no-save', '--no-audit', '--no-fund') 'npm install' $clone
  # Electron downloads its program on first use, not during npm install. Get it now so
  # the shortcut has something to open. It reuses an installed or cached copy.
  Info 'Getting Electron...'
  Invoke-Tool $script:Node @('node_modules\electron\install.js') 'Downloading Electron' $clone
  Copy-EarlierDownloads $clone
  Info 'Getting whisper.cpp and the speech model (npm run setup). It skips what is already there.'
  Invoke-Tool $script:Npm @('run', 'setup') 'npm run setup' $clone
}

# The shortcuts run Electron on the clone, the same as `npm start`, so pulled
# updates show up the next time the app opens.
function Add-Shortcuts([string]$clone) {
  $electron = Join-Path $clone 'node_modules\electron\dist\electron.exe'
  if (-not (Test-Path -LiteralPath $electron)) { throw "Electron is missing at $electron." }
  $shell = New-Object -ComObject WScript.Shell
  # TNT_SETUP_SHORTCUT_DIR puts the one shortcut there instead, so a test run leaves the
  # real ones alone.
  $folders = @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop'))
  if ($env:TNT_SETUP_SHORTCUT_DIR) {
    $folders = @($env:TNT_SETUP_SHORTCUT_DIR)
    New-Item -ItemType Directory -Force -Path $env:TNT_SETUP_SHORTCUT_DIR | Out-Null
  }
  foreach ($folder in $folders) {
    $link = $shell.CreateShortcut((Join-Path $folder "$AppName.lnk"))
    $link.TargetPath = $electron
    $link.Arguments = "`"$clone`""
    $link.WorkingDirectory = $clone
    $link.Description = 'Live lecture notes'
    $link.Save()
  }
  if ($env:TNT_SETUP_SHORTCUT_DIR) { Info "Added a $AppName shortcut to $($env:TNT_SETUP_SHORTCUT_DIR)." }
  else { Info 'Added TNoteTaker to the Start menu and the desktop.' }
  return $electron
}

function Test-AppRunning([string]$electron) {
  return [bool](Get-Process -Name electron -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $electron })
}

function Start-App([string]$electron, [string]$clone) {
  if (Test-AppRunning $electron) {
    Info 'TNoteTaker is already open.'
    return
  }
  Start-Process -FilePath $electron -ArgumentList "`"$clone`"" -WorkingDirectory $clone
  Info 'Opened TNoteTaker.'
}

# ---------------------------------------------------------------- main

function Assert-SupportedWindows {
  if (-not [Environment]::Is64BitOperatingSystem) { throw "$AppName needs 64-bit Windows." }
  $build = [int](Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').CurrentBuildNumber
  if ($build -lt $MinWindowsBuild) {
    throw "This version of Windows is too old (build $build). Update to Windows 10 version 1803 or later, or Windows 11, then run setup again."
  }
}

function Assert-NotElevated {
  $principal = New-Object Security.Principal.WindowsPrincipal ([Security.Principal.WindowsIdentity]::GetCurrent())
  $elevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  $uac = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' -ErrorAction SilentlyContinue).EnableLUA
  # Files made by an elevated run belong to Administrators, and git then refuses to
  # work in the folder from the normal (non-admin) app.
  if ($elevated -and $uac -ne 0) {
    if ($Gui) { throw "Setup is running as administrator. Close it and open it again without `"Run as administrator`"." }
    throw 'Setup is running as administrator. Close this window and double-click the file instead.'
  }
}

function Write-Banner {
  Write-Host ''
  if ($Contributor) {
    Write-Host "  $AppName setup" -ForegroundColor Green
    Write-Host ''
    Write-Host '  This gets your PC ready to run and work on TNoteTaker. It uses what is already'
  } else {
    Write-Host "  $AppName installer" -ForegroundColor Green
    Write-Host ''
    Write-Host '  This installs the latest version of TNoteTaker. It uses what is already'
  }
  Write-Host '  installed and downloads the rest (up to 1-2 GB), which can take 10-30 minutes.'
  Write-Host '  You will be asked to:'
  Write-Host "    - pick a folder for $AppName"
  Write-Host "    - sign in to GitHub ($AppName's code is private: $Owner adds you first)"
  Write-Host '    - maybe click Yes on a Windows prompt'
  Write-Host '  Everything else runs on its own.'
}

function Write-Warnings {
  if ($script:Warnings.Count) {
    Write-Host ''
    Write-Host '  Check these:' -ForegroundColor Yellow
    foreach ($warning in $script:Warnings) { Write-Host "    - $warning" -ForegroundColor Yellow }
  }
}

function Write-InstallSummary([string]$clone, [string]$branch) {
  Write-Host ''
  Write-Host 'All set.' -ForegroundColor Green
  Write-Host ''
  Write-Host "  $AppName runs from $clone. Don't move or delete that folder."
  if ($branch -eq 'main') {
    Write-Host '  It follows main, the latest version.'
  } elseif ($branch) {
    Write-Host "  It follows the $branch branch, not main."
  }
  Write-Host "  Open $AppName from the Start menu or the desktop."
  Write-Host ''
  Write-Host '  It keeps itself up to date: when "Update available" shows in the top-right corner,'
  Write-Host '  click it, then confirm.'
  Write-Host ''
  Write-Host '  If the microphone does nothing, turn on Settings > Privacy & security > Microphone >'
  Write-Host '  "Let desktop apps access your microphone".'
  Write-Warnings
}

function Write-Summary([string]$clone, [string]$branch) {
  Write-Host ''
  Write-Host 'All set.' -ForegroundColor Green
  Write-Host ''
  Write-Host "  Code:    $clone"
  if ($script:BranchOnGitHub) {
    Write-Host "  Branch:  $branch (on GitHub, and the app follows it)"
  } else {
    Write-Host "  Branch:  $branch (not on GitHub yet; see below)"
  }
  Write-Host '  Open TNoteTaker from the Start menu or the desktop.'
  Write-Host ''
  Write-Host '  To share a change:'
  Write-Host '    1. Edit the code in that folder. Close and reopen the app to see your change.'
  Write-Host '    2. In a terminal in that folder:  git add -A  then  git commit -m "What changed"  then  git push'
  Write-Host "    3. $Owner can try it by switching a copy of the app to $branch in Settings (gear icon)."
  Write-Host ''
  Write-Host '  If the microphone does nothing, turn on Settings > Privacy & security > Microphone >'
  Write-Host '  "Let desktop apps access your microphone".'
  Write-Warnings
}

function Main {
  Assert-SupportedWindows
  Assert-NotElevated
  if ($Unattended) {
    # Fail instead of waiting for a GitHub sign-in window nobody will see.
    $env:GCM_INTERACTIVE = 'never'
    $env:GIT_TERMINAL_PROMPT = '0'
  } elseif ($Gui) {
    # The wizard has no window for git to ask anything in. Git Credential Manager's sign-in
    # window still shows.
    $env:GIT_TERMINAL_PROMPT = '0'
  } else {
    Disable-QuickEdit
    $Host.UI.RawUI.WindowTitle = "$AppName setup"
  }
  Update-SessionPath
  Write-Banner

  Step "Pick a folder for $AppName"
  $clone = Select-CloneFolder
  # A scripted or test run isn't the copy to offer next time.
  if (-not $Unattended) { Save-LastClone $clone }
  Info "$AppName goes in $clone"

  Step 'Microsoft Visual C++ runtime (whisper.cpp needs it)'
  Install-VcRuntimeIfNeeded

  Step 'Git'
  Install-GitIfNeeded

  Step 'Node.js'
  Install-NodeIfNeeded

  Step 'GitHub'
  if (-not $Contributor -and (Test-SshOrigin $clone)) {
    Info "The copy at $clone already gets $AppName from GitHub over SSH."
  } else {
    $user = Connect-GitHub
    if ($Contributor) { Set-GitIdentity $user }
  }

  if ($Contributor) {
    Step 'Get the code'
    Get-Code $clone
    Step 'Your branch'
    $branch = Set-Branch $clone $user.login
  } else {
    Step 'Get the latest version'
    Get-Code $clone
    $branch = Set-LatestVersion $clone
    $newer = Find-NewerInstaller $clone $branch
    if ($newer) {
      Info 'The latest version comes with a different version of this installer. Carrying on with that one...'
      $script:Handoff = @{ Installer = $newer; Clone = $clone }
      return
    }
  }

  Step 'Install the app (packages, Electron, whisper.cpp, speech model)'
  Install-App $clone

  Step 'Start menu, desktop and first launch'
  $electron = Add-Shortcuts $clone
  if ($Gui) {
    # The wizard's last page opens it, from a PATH that has the Git and Node.js the app's
    # updates need (the wizard started before they were installed).
    Send-Event 'path' @($env:Path)
    if (Test-AppRunning $electron) { Send-Event 'running' @() }
  } elseif ($Unattended) { Info "Unattended, so it doesn't open $AppName." }
  else { Start-App $electron $clone }

  if ($Contributor) { Write-Summary $clone $branch }
  else { Write-InstallSummary $clone $branch }
  Send-Event 'done' @()
}

# ---------------------------------------------------------------- run

$exitCode = 0
$succeeded = $false
$script:Handoff = $null
$handedOff = $false
$mutex = New-Object System.Threading.Mutex -ArgumentList $false, 'Local\TNoteTakerSetup'
$ownsMutex = $false
try {
  # A second double-click would share the downloads and scratch files with this run.
  try { $ownsMutex = $mutex.WaitOne(0) } catch { $ownsMutex = $true } # left behind by a run that crashed
  if (-not $ownsMutex) { throw 'Setup is already running in another window. Let that one finish first.' }
  Send-Event 'pid' @($PID)
  New-Item -ItemType Directory -Force -Path $Temp | Out-Null
  Main
  if ($script:Handoff) {
    # The other installer takes the lock and finishes setup in this window.
    $mutex.ReleaseMutex()
    $ownsMutex = $false
    $exitCode = Invoke-NewerInstaller $script:Handoff.Installer $script:Handoff.Clone
    $handedOff = $true
  }
  $succeeded = $exitCode -eq 0
} catch {
  $exitCode = 1
  Send-Event 'fail' @($_.Exception.Message)
  Write-Host ''
  Write-Host "Setup stopped: $($_.Exception.Message)" -ForegroundColor Red
  Write-Host 'Fix that and run this file again. It picks up where it left off.'
  Write-Host ''
  Write-Host "(For $Owner) $($_.InvocationInfo.PositionMessage)" -ForegroundColor DarkGray
} finally {
  Remove-Item -LiteralPath $Temp -Recurse -Force -ErrorAction SilentlyContinue
  # Installers are only worth keeping for a run that has to start again.
  if ($succeeded) { Remove-Item -LiteralPath $Cache -Recurse -Force -ErrorAction SilentlyContinue }
  if ($ownsMutex) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
if (-not $Unattended -and -not $Gui -and -not $handedOff) {
  Write-Host ''
  Read-Host 'Press Enter to close this window' | Out-Null
}
exit $exitCode
