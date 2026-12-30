<#
.SYNOPSIS
  Installs, upgrades and uninstalls the real HirzPass installer and checks what Windows sees.
.DESCRIPTION
  Changes the current user's real registry, shortcuts and app folder, so it only runs on a
  disposable GitHub Actions runner.
#>
param(
  [Parameter(Mandatory)][string]$Setup,
  [Parameter(Mandatory)][string]$Version,
  # Installer of an already published release to upgrade from.
  [string]$PreviousSetup
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'This script only runs on a disposable CI runner.' }

$uninstall = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
$key = "$uninstall\HirzPass"
$dir = Join-Path $env:LOCALAPPDATA 'HirzPass'
$exe = Join-Path $dir 'hirz-windows.exe'
$programs = [Environment]::GetFolderPath('Programs')
$shortcuts = @((Join-Path $programs 'HirzPass.lnk'), (Join-Path ([Environment]::GetFolderPath('Desktop')) 'HirzPass.lnk'))
$legacyDir = Join-Path $env:LOCALAPPDATA 'Programs\Hirz'
$legacyMenu = Join-Path $programs 'Hirz'
$legacyData = Join-Path $env:LOCALAPPDATA 'Hirz\vault.json'

function Assert([bool]$Condition, [string]$Message) { if (-not $Condition) { throw $Message } }

function Install([string]$Path) {
  $process = Start-Process -FilePath $Path -ArgumentList '/S' -PassThru -Wait
  Assert ($process.ExitCode -eq 0) "$Path exited with code $($process.ExitCode)"
}

function Get-HirzEntries {
  @('HKCU:\Software', 'HKLM:\Software', 'HKLM:\Software\WOW6432Node') | ForEach-Object {
    Get-ChildItem "$_\Microsoft\Windows\CurrentVersion\Uninstall" -ErrorAction SilentlyContinue
  } | Where-Object { $_.PSChildName -like 'Hirz*' -or $_.GetValue('DisplayName') -like 'Hirz*' }
}

function Assert-Installed([string]$ExpectedVersion) {
  Assert (@(Get-HirzEntries).Count -eq 1) 'Expected exactly one HirzPass entry in Installed Apps'
  $entry = Get-ItemProperty $key
  Assert ($entry.DisplayName -eq 'HirzPass') "Unexpected DisplayName $($entry.DisplayName)"
  Assert ($entry.DisplayVersion -eq $ExpectedVersion) "Unexpected DisplayVersion $($entry.DisplayVersion)"
  Assert ($entry.UninstallString -eq "`"$dir\uninstall.exe`"") "Unexpected UninstallString $($entry.UninstallString)"
  Assert ($entry.DisplayIcon -eq "`"$exe`"") "Unexpected DisplayIcon $($entry.DisplayIcon)"
  # Windows hides entries that carry either of these.
  Assert (-not $entry.PSObject.Properties['SystemComponent']) 'SystemComponent hides the entry'
  Assert (-not $entry.PSObject.Properties['ParentKeyName']) 'ParentKeyName hides the entry'
  Assert (Test-Path "$dir\uninstall.exe") 'The uninstaller is missing'
  $shell = New-Object -ComObject WScript.Shell
  foreach ($link in $shortcuts) {
    Assert (Test-Path $link) "$link is missing"
    Assert ($shell.CreateShortcut($link).TargetPath -eq $exe) "$link does not start $exe"
  }
}

function Assert-LogoIcon([string]$Path) {
  Add-Type -AssemblyName System.Drawing
  $bitmap = [System.Drawing.Icon]::ExtractAssociatedIcon($Path).ToBitmap()
  $last = $bitmap.Width - 1
  foreach ($point in @(@(0, 0), @($last, 0), @(0, $last), @($last, $last))) {
    $c = $bitmap.GetPixel($point[0], $point[1])
    Assert ($c.A -lt 128) "$Path icon has a filled corner at $point ($c)"
  }
  $c = $bitmap.GetPixel([int]($last * 0.2), [int]($last * 0.2))
  Assert ($c.A -eq 255 -and $c.B -gt $c.R + 80) "$Path icon background is not blue ($c)"
  $c = $bitmap.GetPixel([int]($last * 0.72), [int]($last * 0.6))
  Assert ($c.A -eq 255 -and [Math]::Min($c.R, [Math]::Min($c.G, $c.B)) -gt 200) "$Path icon has no white lock ($c)"
}

# Leftovers of the pre-release Hirz.exe app, as found on a real computer.
New-Item -ItemType Directory -Force $legacyDir, $legacyMenu, (Split-Path $legacyData) | Out-Null
Set-Content "$legacyDir\Hirz.exe", "$legacyDir\Uninstall.exe", "$legacyMenu\Hirz.lnk", $legacyData 'test'

if ($PreviousSetup) {
  Install $PreviousSetup
  Assert (Test-Path $key) 'The published release did not register itself'
  Write-Host "Published release registered as version $((Get-ItemProperty $key).DisplayVersion)."
}
Install $Setup
Assert-Installed $Version
Assert-LogoIcon $Setup
Assert-LogoIcon $exe
Assert-LogoIcon "$dir\uninstall.exe"
Assert (-not (Test-Path $legacyDir)) 'The old Hirz app was left behind'
Assert (-not (Test-Path $legacyMenu)) 'The old Hirz shortcut was left behind'
Assert (Test-Path $legacyData) 'Old vault data must be kept'

$app = Start-Process -FilePath $exe -PassThru
Start-Sleep -Seconds 8
Assert (-not $app.HasExited) "HirzPass exited with code $($app.ExitCode)"
Stop-Process -Id $app.Id
$app.WaitForExit()

Install $Setup
Assert-Installed $Version

# With -Busy another program holds the shortcuts open, as Explorer, search or a virus scanner can do at any time.
function Uninstall([switch]$Busy) {
  $held = @(if ($Busy) { $shortcuts | ForEach-Object { [IO.File]::Open($_, 'Open', 'Read', 'Read') } })
  try {
    # The uninstaller copies itself to a temporary folder and returns at once, so wait for everything that it removes.
    Start-Process -FilePath "$dir\uninstall.exe" -ArgumentList '/S'
    $deadline = (Get-Date).AddSeconds(30)
    while ((Test-Path $dir) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 200 }
    if ($Busy) { Start-Sleep -Seconds 2 }
  } finally {
    $held | ForEach-Object { $_.Dispose() }
  }
  $removed = { @(@($dir) + $shortcuts | Where-Object { Test-Path $_ }).Count -eq 0 -and @(Get-HirzEntries).Count -eq 0 }
  while (-not (& $removed) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
  Assert (@(Get-HirzEntries).Count -eq 0) 'Uninstalling left an Installed Apps entry'
  Assert (-not (Test-Path $dir)) "Uninstalling left $dir"
  foreach ($link in $shortcuts | Where-Object { Test-Path $_ }) {
    $target = (New-Object -ComObject WScript.Shell).CreateShortcut($link).TargetPath
    throw "Uninstalling left $link, which starts '$target' (busy: $Busy)"
  }
}

Uninstall -Busy
Write-Host 'Uninstalling removes shortcuts that were in use.'
Install $Setup
Assert-Installed $Version
Uninstall
Assert (Test-Path $legacyData) 'Uninstalling must keep vault data'
Write-Host "HirzPass $Version installs, upgrades, registers and uninstalls cleanly."
