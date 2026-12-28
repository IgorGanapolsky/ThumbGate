#Requires -Version 5.1
<#
.SYNOPSIS
  Native Windows installer for ThumbGate from GitHub Releases (no npmjs.org for ThumbGate).

.EXAMPLE
  irm https://thumbgate.ai/install.ps1 | iex
  & ([scriptblock]::Create((irm https://thumbgate.ai/install.ps1))) -Version 1.104.1
  & ([scriptblock]::Create((irm https://thumbgate.ai/install.ps1))) -Channel stable
#>
param(
  [string]$Version = $env:THUMBGATE_VERSION,
  [ValidateSet('latest', 'stable')]
  [string]$Channel = $(if ($env:THUMBGATE_CHANNEL) { $env:THUMBGATE_CHANNEL } else { 'latest' }),
  [string]$Prefix = $env:THUMBGATE_PREFIX
)

$PrevErrorActionPreference = $ErrorActionPreference
$ErrorActionPreference = 'Stop'
$Repo = if ($env:THUMBGATE_REPO) { $env:THUMBGATE_REPO } else { 'IgorGanapolsky/ThumbGate' }
$Base = if ($env:THUMBGATE_BASE_URL) { $env:THUMBGATE_BASE_URL } else { "https://github.com/$Repo/releases/download/channel-github" }

$Tmp = $null
try {
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    throw 'Node.js 18.18+ is required. Install from https://nodejs.org and retry.'
  }
  $NpmCmd = if (Get-Command npm.cmd -ErrorAction SilentlyContinue) {
    'npm.cmd'
  } elseif (Get-Command npm -ErrorAction SilentlyContinue) {
    'npm'
  } else {
    $null
  }
  if (-not $NpmCmd) {
    throw 'npm CLI (ships with Node.js) is required to unpack the local GitHub release tarball.'
  }

  $Tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("thumbgate-install-" + [System.Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $Tmp -Force | Out-Null

  $PointerSha = $null
  if (-not $Version) {
    if ($Channel -eq 'stable') {
      Write-Host '[thumbgate] Looking up newest release at least 24 hours old...'
      $Release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/tags/channel-github"
      $Cutoff = (Get-Date).ToUniversalTime().AddHours(-24)
      $AssetNames = @{}
      foreach ($a in $Release.assets) { $AssetNames[$a.name] = $true }
      $Candidate = $Release.assets |
        Where-Object {
          $_.name -match '^thumbgate-(\d+\.\d+\.\d+)\.tgz$' -and
          $AssetNames.ContainsKey("$($_.name).sha256") -and
          ([DateTime]$_.updated_at).ToUniversalTime() -le $Cutoff
        } |
        Sort-Object { [version]($_.name -replace '^thumbgate-|\.tgz$', '') } -Descending |
        Select-Object -First 1
      if (-not $Candidate) { throw 'No complete release (tarball + sha256) is 24 hours old yet; use -Channel latest.' }
      $Version = $Candidate.name -replace '^thumbgate-|\.tgz$', ''
    } else {
      Write-Host '[thumbgate] Looking up newest GitHub release...'
      $LatestPath = Join-Path $Tmp 'latest.txt'
      Invoke-WebRequest -Uri "$Base/latest.txt" -OutFile $LatestPath -UseBasicParsing
      $LatestText = Get-Content -Path $LatestPath -Raw -Encoding UTF8
      $LatestLine = ($LatestText -split "`r?`n")[0].Trim()
      $LatestFields = $LatestLine -split '\s+'
      $Version = $LatestFields[0]
      if ($LatestFields.Length -ge 2 -and $LatestFields[1] -match '^[0-9A-Fa-f]{64}$') {
        $PointerSha = $LatestFields[1].ToLowerInvariant()
      }
    }
  }

  if ($Version -notmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$') {
    throw "Invalid version string: $Version"
  }

  $File = "thumbgate-$Version.tgz"
  $TgzPath = Join-Path $Tmp $File
  $ShaPath = Join-Path $Tmp "$File.sha256"

  Write-Host "[thumbgate] Downloading $File from GitHub Releases..."
  Invoke-WebRequest -Uri "$Base/$File" -OutFile $TgzPath -UseBasicParsing
  if ($PointerSha) {
    $ExpectedSha = $PointerSha
  } else {
    Invoke-WebRequest -Uri "$Base/$File.sha256" -OutFile $ShaPath -UseBasicParsing
    $ExpectedSha = ((Get-Content $ShaPath -Raw).Trim() -split '\s+')[0].ToLowerInvariant()
  }
  $ActualSha = (Get-FileHash -Path $TgzPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($ActualSha -ne $ExpectedSha) {
    throw "SHA-256 mismatch for ${File}: expected $ExpectedSha, got $ActualSha"
  }
  Write-Host "[thumbgate] SHA-256 verified ($ActualSha)."

  $InstallArgs = @('install', '-g')
  if ($Prefix) { $InstallArgs += @('--prefix', $Prefix) }
  $InstallArgs += $TgzPath

  Write-Host "[thumbgate] Installing thumbgate $Version from verified local tarball..."
  & $NpmCmd @InstallArgs
  if ($LASTEXITCODE -ne 0) {
    throw "Local tarball install failed with exit code $LASTEXITCODE"
  }

  $RootArgs = @('root', '-g')
  if ($Prefix) { $RootArgs += @('--prefix', $Prefix) }
  $NpmRoot = (& $NpmCmd @RootArgs).Trim()
  $CliEntry = Join-Path $NpmRoot 'thumbgate\bin\cli.js'
  if (Test-Path $CliEntry) {
    $PrevNoDelegate = $env:THUMBGATE_NO_RUNTIME_DELEGATE
    $env:THUMBGATE_NO_RUNTIME_DELEGATE = '1'
    try {
      & node $CliEntry finish-update "--tarball=$TgzPath"
      if ($LASTEXITCODE -ne 0) {
        Write-Warning "[thumbgate] Hook runtime sync exited with code $LASTEXITCODE; run thumbgate init to finish."
      }
    } catch {
      Write-Warning '[thumbgate] Hook runtime sync skipped; run thumbgate init to finish.'
    } finally {
      $env:THUMBGATE_NO_RUNTIME_DELEGATE = $PrevNoDelegate
    }
  }

  Write-Host "[thumbgate] Installed thumbgate $Version. Run: thumbgate init --agent <claude|codex|cursor|gemini|kiro>"
} finally {
  if ($Tmp) { Remove-Item -Path $Tmp -Recurse -Force -ErrorAction SilentlyContinue }
  $ErrorActionPreference = $PrevErrorActionPreference
}
