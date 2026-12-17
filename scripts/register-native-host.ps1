param(
  [ValidatePattern('^$|^[a-p]{32}$')]
  [string]$ExtensionId = '',

  [string]$HostExePath = ''
)

$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if (-not $HostExePath) {
  $candidates = New-Object System.Collections.Generic.List[string]
  $candidates.Add((Join-Path $repoRoot 'target\release\hirz-native-host.exe'))
  $candidates.Add((Join-Path $repoRoot 'target\debug\hirz-native-host.exe'))
  if ($env:LOCALAPPDATA) {
    $candidates.Add((Join-Path $env:LOCALAPPDATA 'HirzPass\hirz-native-host.exe'))
    $candidates.Add((Join-Path $env:LOCALAPPDATA 'Programs\HirzPass\hirz-native-host.exe'))
  }
  if ($env:ProgramFiles) {
    $candidates.Add((Join-Path $env:ProgramFiles 'HirzPass\hirz-native-host.exe'))
  }

  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
      $HostExePath = $candidate
      break
    }
  }
}

if (-not $HostExePath -or -not (Test-Path -LiteralPath $HostExePath -PathType Leaf)) {
  throw "Could not find hirz-native-host.exe in repo target/ or installed HirzPass folders. Build it with 'cargo build --release -p hirz-native-host' or pass -HostExePath."
}

if (-not $env:LOCALAPPDATA) {
  throw 'LOCALAPPDATA environment variable is missing.'
}

$resolvedExe = (Resolve-Path -LiteralPath $HostExePath).Path
$hostDir = Join-Path $env:LOCALAPPDATA 'app.hirz.vault\native-host'
New-Item -ItemType Directory -Force -Path $hostDir | Out-Null

$manifestPath = Join-Path $hostDir 'hirz-native-host.json'
$manifestSources = New-Object System.Collections.Generic.List[string]
$manifestSources.Add($manifestPath)
$manifestSources.Add((Join-Path (Split-Path -Parent $resolvedExe) 'hirz-native-host.json'))
$manifestSources.Add((Join-Path $env:LOCALAPPDATA 'HirzPass\hirz-native-host.json'))
$manifestSources.Add((Join-Path $env:LOCALAPPDATA 'Programs\HirzPass\hirz-native-host.json'))

$origins = New-Object System.Collections.Generic.List[string]
$seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)

function Add-NormalizedOrigin([string]$RawOrigin) {
  if ([string]::IsNullOrWhiteSpace($RawOrigin)) { return }
  $trimmed = $RawOrigin.Trim()
  if ($trimmed.StartsWith('chrome-extension://')) {
    $host = $trimmed.Substring('chrome-extension://'.Length).TrimEnd('/')
  } elseif ($trimmed.Contains('://')) {
    return
  } else {
    $host = $trimmed.Trim('/')
  }
  if ([string]::IsNullOrWhiteSpace($host) -or $host.Contains('/') -or ($host -match '\s')) {
    return
  }
  $normalized = "chrome-extension://$host/"
  if ($seen.Add($normalized)) {
    $origins.Add($normalized)
  }
}

foreach ($srcPath in ($manifestSources | Select-Object -Unique)) {
  if (Test-Path -LiteralPath $srcPath -PathType Leaf) {
    try {
      $parsed = Get-Content -LiteralPath $srcPath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($parsed -and $parsed.allowed_origins) {
        foreach ($entry in $parsed.allowed_origins) {
          Add-NormalizedOrigin ([string]$entry)
        }
      }
    } catch {
      # Ignore malformed legacy manifest JSON and continue merging remaining sources.
    }
  }
}

if ($ExtensionId) {
  Add-NormalizedOrigin $ExtensionId
}

if ($origins.Count -eq 0) {
  Add-NormalizedOrigin 'chrome-extension://hirzpass/'
}

$manifestJson = [ordered]@{
  name = 'app.hirz.vault'
  description = 'HirzPass Native Messaging Host'
  path = $resolvedExe
  type = 'stdio'
  allowed_origins = @($origins.ToArray())
} | ConvertTo-Json -Depth 3

$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
[System.IO.File]::WriteAllText($manifestPath, ($manifestJson + "`n"), $utf8NoBom)

$regPaths = @(
  'HKCU:\Software\Google\Chrome\NativeMessagingHosts\app.hirz.vault',
  'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\app.hirz.vault'
)

foreach ($regPath in $regPaths) {
  New-Item -Path $regPath -Force | Out-Null
  Set-ItemProperty -Path $regPath -Name '(Default)' -Value $manifestPath
}

Write-Host "Registered HirzPass Native Messaging Host ($resolvedExe)"
Write-Host "Manifest: $manifestPath"
Write-Host ("Allowed origins: " + ($origins -join ', '))
