param(
  [Parameter(Mandatory = $true)]
  [ValidatePattern('^[a-p]{32}$')]
  [string]$ExtensionId,

  [string]$HostExePath = ''
)

$ErrorActionPreference = 'Stop'

$repoRoot = Resolve-Path (Join-Path $PSScriptRoot '..')
if (-not $HostExePath) {
  $candidates = @(
    (Join-Path $repoRoot 'target\release\hirz-native-host.exe'),
    (Join-Path $repoRoot 'target\debug\hirz-native-host.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\HirzPass\hirz-native-host.exe')
  )
  foreach ($candidate in $candidates) {
    if (Test-Path $candidate) {
      $HostExePath = $candidate
      break
    }
  }
}

if (-not $HostExePath -or -not (Test-Path $HostExePath)) {
  throw "Could not find hirz-native-host.exe. Build it with 'cargo build --release --bin hirz-native-host' or pass -HostExePath."
}

$resolvedExe = (Resolve-Path $HostExePath).Path
$hostDir = Join-Path $env:LOCALAPPDATA 'app.hirz.vault\native-host'
New-Item -ItemType Directory -Force -Path $hostDir | Out-Null

$manifestPath = Join-Path $hostDir 'hirz-native-host.json'
$manifest = @{
  name = 'app.hirz.vault'
  description = 'HirzPass Native Messaging Host for Windows Hello & DPAPI'
  path = $resolvedExe
  type = 'stdio'
  allowed_origins = @("chrome-extension://$ExtensionId/")
} | ConvertTo-Json -Depth 3

Set-Content -Path $manifestPath -Value $manifest -Encoding UTF8

$regPaths = @(
  'HKCU:\Software\Google\Chrome\NativeMessagingHosts\app.hirz.vault',
  'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\app.hirz.vault'
)

foreach ($regPath in $regPaths) {
  New-Item -Path $regPath -Force | Out-Null
  Set-ItemProperty -Path $regPath -Name '(Default)' -Value $manifestPath
}

Write-Host "Registered HirzPass Native Messaging Host ($resolvedExe) for extension $ExtensionId"
Write-Host "Manifest: $manifestPath"
