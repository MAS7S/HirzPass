<#
.SYNOPSIS
  Registers the HirzPass native messaging host for Chrome and Edge (current user only).

.DESCRIPTION
  Mirrors the installer mode of crates/hirz-native-host/src/registration.rs:
  - only real extension IDs (32 letters a-p) become allowed origins;
  - origins already present in the registered, canonical and legacy manifests are kept;
  - with no valid extension ID the registration is pending: no manifest or registry
    value is written and registration-status.json explains the next step;
  - exit codes: 0 registered or pending, 1 registration failed, 2 invalid arguments.

.PARAMETER ExtensionId
  One or more extension IDs or chrome-extension:// origins (comma separated).

.PARAMETER HostExePath
  Path to hirz-native-host.exe. Defaults to the repo build output or an installed copy.

.PARAMETER RegistryRoot
  Registry root that holds the browser keys. Must stay under HKCU; tests point it at a
  disposable key.
#>
param(
  [string[]]$ExtensionId = @(),

  [string]$HostExePath = '',

  [string]$RegistryRoot = 'HKCU:\Software'
)

$ErrorActionPreference = 'Stop'

$browserSubkeys = @(
  'Google\Chrome\NativeMessagingHosts\app.hirz.vault',
  'Microsoft\Edge\NativeMessagingHosts\app.hirz.vault'
)
$pendingDetail = 'pending: no valid Chrome/Edge extension ID is known yet, so no browser was pointed at the host. ' +
  'Install the HirzPass extension, then run `hirz-native-host.exe --register --extension-id <32-letter ID>` ' +
  'or `scripts/register-native-host.ps1 -ExtensionId <ID>`.'
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$script:resolvedExe = $HostExePath
$script:manifestPath = ''
$script:statusPath = ''

function Exit-WithUsageError([string]$Message) {
  [Console]::Error.WriteLine("register-native-host: $Message")
  exit 2
}

# Returns chrome-extension://<id>/ for a real extension ID, otherwise $null.
function ConvertTo-ExtensionOrigin([string]$RawOrigin) {
  if ([string]::IsNullOrWhiteSpace($RawOrigin)) { return $null }
  $trimmed = $RawOrigin.Trim()
  if ($trimmed.StartsWith('chrome-extension://')) {
    $id = $trimmed.Substring('chrome-extension://'.Length)
    if ($id.EndsWith('/')) { $id = $id.Substring(0, $id.Length - 1) }
  } elseif ($trimmed.Contains('://')) {
    return $null
  } else {
    $id = $trimmed
  }
  if ($id -cnotmatch '^[a-p]{32}$') { return $null }
  return "chrome-extension://$id/"
}

function Get-PathKey([string]$Path) {
  $full = $Path
  try {
    if (Test-Path -LiteralPath $full) { $full = (Resolve-Path -LiteralPath $full).ProviderPath }
  } catch { }
  if ($full.StartsWith('\\?\UNC\')) { $full = '\\' + $full.Substring(8) }
  elseif ($full.StartsWith('\\?\')) { $full = $full.Substring(4) }
  return $full.Replace('/', '\').ToLowerInvariant()
}

function Add-UniquePath([System.Collections.Generic.List[string]]$List, [string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path)) { return }
  $key = Get-PathKey $Path
  foreach ($known in $List) {
    if ((Get-PathKey $known) -eq $key) { return }
  }
  $List.Add($Path)
}

function Read-ManifestDocument([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
  try {
    return ([System.IO.File]::ReadAllText($Path)).TrimStart([char]0xFEFF) | ConvertFrom-Json
  } catch {
    return $null
  }
}

function Write-FileAtomic([string]$Path, [string]$Text) {
  [System.IO.Directory]::CreateDirectory((Split-Path -Parent $Path)) | Out-Null
  $tmp = "$Path.tmp.$PID"
  [System.IO.File]::WriteAllText($tmp, $Text, $utf8NoBom)
  try {
    Move-Item -LiteralPath $tmp -Destination $Path -Force
  } catch {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    throw
  }
}

# Best-effort diagnostics, same file and fields as registration.rs.
function Write-RegistrationStatus([string]$Status, [string]$Detail) {
  if (-not $script:statusPath) { return }
  try {
    $doc = [ordered]@{
      status = $Status
      trigger = 'script'
      app_version = 'script'
      host_path = $script:resolvedExe
      manifest_path = $script:manifestPath
      detail = $Detail
      updated_at_unix = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    }
    Write-FileAtomic $script:statusPath (($doc | ConvertTo-Json -Depth 3) + "`n")
  } catch { }
}

# --- Arguments (exit code 2) -------------------------------------------------
if ($RegistryRoot -notmatch '^HKCU:\\') {
  Exit-WithUsageError "-RegistryRoot must be under HKCU:\ (got '$RegistryRoot')"
}
$extensionIds = @($ExtensionId | ForEach-Object { "$_" -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
foreach ($id in $extensionIds) {
  if (-not (ConvertTo-ExtensionOrigin $id)) {
    Exit-WithUsageError "invalid -ExtensionId '$id': expected 32 letters a-p"
  }
}
$regPaths = @($browserSubkeys | ForEach-Object { Join-Path $RegistryRoot $_ })

# --- Registration (exit code 0 or 1) -----------------------------------------
try {
  if (-not $env:LOCALAPPDATA) { throw 'LOCALAPPDATA environment variable is missing.' }
  $hostDir = Join-Path $env:LOCALAPPDATA 'app.hirz.vault\native-host'
  $script:manifestPath = Join-Path $hostDir 'hirz-native-host.json'
  $script:statusPath = Join-Path $hostDir 'registration-status.json'

  $repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
  if (-not $HostExePath) {
    $candidates = @(
      (Join-Path $repoRoot 'target\release\hirz-native-host.exe'),
      (Join-Path $repoRoot 'target\debug\hirz-native-host.exe'),
      (Join-Path $env:LOCALAPPDATA 'HirzPass\hirz-native-host.exe'),
      (Join-Path $env:LOCALAPPDATA 'Programs\HirzPass\hirz-native-host.exe')
    )
    if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'HirzPass\hirz-native-host.exe') }
    $HostExePath = $candidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
  }
  if (-not $HostExePath -or -not (Test-Path -LiteralPath $HostExePath -PathType Leaf)) {
    throw "Could not find hirz-native-host.exe in repo target/ or installed HirzPass folders. Build it with 'cargo build --release -p hirz-native-host' or pass -HostExePath."
  }
  $script:resolvedExe = (Resolve-Path -LiteralPath $HostExePath).ProviderPath
  $exeKey = Get-PathKey $script:resolvedExe

  # Manifests the browsers resolve today, then the canonical one.
  $currentManifests = [System.Collections.Generic.List[string]]::new()
  foreach ($regPath in $regPaths) {
    $key = Get-Item -LiteralPath $regPath -ErrorAction SilentlyContinue
    if ($key) { Add-UniquePath $currentManifests ([string]$key.GetValue('')) }
  }
  Add-UniquePath $currentManifests $script:manifestPath

  $previousOwner = $null
  foreach ($path in $currentManifests) {
    $doc = Read-ManifestDocument $path
    if ($doc -and $doc.path -and -not [string]::IsNullOrWhiteSpace([string]$doc.path)) {
      if ((Get-PathKey ([string]$doc.path)) -ne $exeKey) { $previousOwner = [string]$doc.path; break }
    }
  }

  $sibling = Join-Path (Split-Path -Parent $script:resolvedExe) 'hirz-native-host.json'
  $sources = [System.Collections.Generic.List[string]]::new()
  foreach ($path in $currentManifests) { Add-UniquePath $sources $path }
  Add-UniquePath $sources $sibling
  Add-UniquePath $sources (Join-Path $env:LOCALAPPDATA 'HirzPass\hirz-native-host.json')
  Add-UniquePath $sources (Join-Path $env:LOCALAPPDATA 'Programs\HirzPass\hirz-native-host.json')

  $origins = [System.Collections.Generic.List[string]]::new()
  $seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
  $candidateOrigins = [System.Collections.Generic.List[string]]::new()
  foreach ($path in $sources) {
    $doc = Read-ManifestDocument $path
    if ($doc -and $doc.allowed_origins) {
      foreach ($entry in @($doc.allowed_origins)) { $candidateOrigins.Add([string]$entry) }
    }
  }
  foreach ($id in $extensionIds) { $candidateOrigins.Add($id) }
  foreach ($raw in $candidateOrigins) {
    $normalized = ConvertTo-ExtensionOrigin $raw
    if ($normalized -and $seen.Add($normalized)) { $origins.Add($normalized) }
  }

  if ($origins.Count -eq 0) {
    Write-RegistrationStatus 'pending' $pendingDetail
    Write-Warning $pendingDetail
    exit 0
  }

  $manifestJson = [ordered]@{
    name = 'app.hirz.vault'
    description = 'HirzPass Native Messaging Host'
    path = $script:resolvedExe
    type = 'stdio'
    allowed_origins = @($origins.ToArray())
  } | ConvertTo-Json -Depth 3
  Write-FileAtomic $script:manifestPath ($manifestJson + "`n")

  foreach ($regPath in $regPaths) {
    if (-not (Test-Path -LiteralPath $regPath)) { New-Item -Path $regPath -Force | Out-Null }
    Set-ItemProperty -LiteralPath $regPath -Name '(Default)' -Value $script:manifestPath
  }

  if ((Get-PathKey $sibling) -ne (Get-PathKey $script:manifestPath)) {
    Remove-Item -LiteralPath $sibling -Force -ErrorAction SilentlyContinue
  }

  $detail = "registered app.hirz.vault for $($origins.Count) extension origin(s); manifest $($script:manifestPath)"
  if ($previousOwner) { $detail += "; replaced previous host $previousOwner" }
  Write-RegistrationStatus 'registered' $detail

  Write-Host "Registered HirzPass Native Messaging Host ($($script:resolvedExe))"
  Write-Host "Manifest: $($script:manifestPath)"
  Write-Host ("Allowed origins: " + ($origins -join ', '))
  if ($previousOwner) { Write-Host "Replaced previous host: $previousOwner" }
  exit 0
} catch {
  $message = "failed: $($_.Exception.Message)"
  Write-RegistrationStatus 'failed' $message
  [Console]::Error.WriteLine("register-native-host: $message")
  exit 1
}
