#Requires -Version 5.1
<#
.SYNOPSIS
    Install Vokali from its latest GitHub release (Windows).

.DESCRIPTION
    Reads the latest GitHub release, picks the installer built for this
    machine, downloads it, runs it, then checks the result. The app lands in
    %LOCALAPPDATA%\Vokali with its Start-menu entry, its icon and an entry in
    "Apps & features" — the same place the installer would put it, without a
    click-through.

    Downloaded from the web instead of a checkout:

        irm https://raw.githubusercontent.com/judemont/Vokali/main/scripts/install.ps1 | iex

.PARAMETER Version
    Install that release (for example -Version 3.1.0) instead of the latest.

.PARAMETER Yes
    Take every default without asking anything.

.PARAMETER Uninstall
    Remove an installed Vokali.

.PARAMETER Interactive
    Show the installer's own window instead of installing silently.

.EXAMPLE
    .\install.ps1

.EXAMPLE
    .\install.ps1 -Yes -Version 3.1.0
#>
[CmdletBinding()]
param(
    [string] $Version,
    [switch] $Yes,
    [switch] $Uninstall,
    [switch] $Interactive,
    [string] $Repo = $(if ($env:VOKALI_REPO) { $env:VOKALI_REPO } else { 'judemont/Vokali' }),
    [string] $ApiBase = $(if ($env:VOKALI_API_URL) { $env:VOKALI_API_URL } else { 'https://api.github.com' })
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# ── output ───────────────────────────────────────────────────────────────────

function Write-Step { param([string] $Text) Write-Host "> $Text" -ForegroundColor DarkGray }
function Write-Ok { param([string] $Text) Write-Host "+ $Text" -ForegroundColor Green }
function Write-Warn2 { param([string] $Text) Write-Host "! $Text" -ForegroundColor Yellow }
function Write-Detail { param([string] $Label, [string] $Value) Write-Host ("  {0,-9} {1}" -f $Label, $Value) -ForegroundColor DarkGray }

function Write-Fail {
    param([string] $Text)
    Write-Host "x $Text" -ForegroundColor Red
    exit 1
}

function Show-Banner {
    param([string] $Payload)
    Write-Host ""
    Write-Host "  vokali $Payload" -ForegroundColor Cyan
    Write-Host "  bring your music to life" -ForegroundColor DarkGray
    Write-Host ""
}

function Read-Answer {
    param([string] $Question, [string] $Default)
    if ($Yes) { return $Default }
    $answer = Read-Host $Question
    if ([string]::IsNullOrWhiteSpace($answer)) { return $Default }
    return $answer.Trim()
}

function Confirm-Action {
    param([string] $Question)
    $answer = Read-Answer "$Question [Y/n]" 'y'
    return $answer -notmatch '^(n|no)$'
}

# ── installed location ───────────────────────────────────────────────────────

$InstallDir = Join-Path $env:LOCALAPPDATA 'Vokali'
$ExePath = Join-Path $InstallDir 'Vokali.exe'
$UninstallerPath = Join-Path $InstallDir 'uninstall.exe'

# ── uninstall ────────────────────────────────────────────────────────────────

if ($Uninstall) {
    Show-Banner 'uninstall'
    if (-not (Test-Path $UninstallerPath)) {
        Write-Host "Nothing to remove: no Vokali in $InstallDir."
        exit 0
    }
    if (-not (Confirm-Action "Remove $InstallDir ?")) {
        Write-Host 'Nothing done.'
        exit 0
    }
    Write-Step 'running the uninstaller'
    Start-Process -FilePath $UninstallerPath -ArgumentList '/S' -Wait
    if (Test-Path $InstallDir) {
        Write-Warn2 "$InstallDir still exists — finish removing it with 'Apps & features'."
    }
    else {
        Write-Ok 'Vokali removed'
    }
    exit 0
}

# ── release ──────────────────────────────────────────────────────────────────

function Get-Release {
    if ($Version) {
        $tag = if ($Version.StartsWith('v')) { $Version } else { "v$Version" }
        $uri = "$ApiBase/repos/$Repo/releases/tags/$tag"
    }
    else {
        $uri = "$ApiBase/repos/$Repo/releases/latest"
    }

    $headers = @{ Accept = 'application/vnd.github+json'; 'User-Agent' = 'vokali-installer' }
    if ($env:GITHUB_TOKEN) { $headers['Authorization'] = "Bearer $($env:GITHUB_TOKEN)" }

    try {
        return Invoke-RestMethod -Uri $uri -Headers $headers -UseBasicParsing
    }
    catch {
        $status = $null
        if ($_.Exception.Response) { $status = [int] $_.Exception.Response.StatusCode }
        if ($status -eq 404) {
            if ($Version) { Write-Fail "release $Version not found in $Repo" }
            Write-Fail "no release found in $Repo — has one been published yet?"
        }
        if ($status -eq 401 -or $status -eq 403) {
            Write-Fail "GitHub refused the request ($status). While $Repo is private, set `$env:GITHUB_TOKEN first."
        }
        Write-Fail "could not reach $ApiBase : $($_.Exception.Message)"
    }
}

function Get-Asset {
    param($Release, [string[]] $Patterns)
    foreach ($pattern in $Patterns) {
        $asset = $Release.assets | Where-Object { $_.name -like $pattern } | Select-Object -First 1
        if ($asset) { return $asset }
    }
    return $null
}

function Save-Asset {
    param($Asset, [string] $Target)
    Write-Step "downloading $($Asset.name)"
    $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
    if ($curl) {
        # curl.exe ships with Windows 10+: a real progress bar for 100 MB.
        & $curl.Source -fL --progress-bar -o $Target $Asset.browser_download_url
        if ($LASTEXITCODE -ne 0) { Write-Fail 'download failed' }
    }
    else {
        $progress = $ProgressPreference
        $ProgressPreference = 'Continue'
        try {
            Invoke-WebRequest -Uri $Asset.browser_download_url -OutFile $Target -UseBasicParsing
        }
        finally { $ProgressPreference = $progress }
    }
    if (-not (Test-Path $Target) -or (Get-Item $Target).Length -eq 0) {
        Write-Fail 'the downloaded file is empty'
    }
}

# ── run ──────────────────────────────────────────────────────────────────────

Show-Banner 'installer'
Write-Detail 'system' "$([Environment]::OSVersion.VersionString)"
Write-Detail 'source' $Repo

Write-Step 'looking up the latest release'
$release = Get-Release
$tag = $release.tag_name
Write-Detail 'release' $tag

$asset = Get-Asset $release @('*_x64-setup.exe', '*_x86_64-setup.exe', '*setup.exe', '*.msi')
if (-not $asset) { Write-Fail "this release has no Windows installer (it has: $(($release.assets.name) -join ', '))" }

Write-Host ""
Write-Host "  Vokali $tag will be installed in $InstallDir," -ForegroundColor White
Write-Host "  with its Start-menu entry and its icon."
if (-not (Confirm-Action 'Continue?')) {
    Write-Host 'Nothing done.'
    exit 0
}

$temp = Join-Path ([IO.Path]::GetTempPath()) ("vokali-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temp -Force | Out-Null
try {
    $file = Join-Path $temp $asset.name
    Save-Asset $asset $file

    Write-Host ""
    if ($asset.name -like '*.msi') {
        Write-Step 'installing the package (msiexec)'
        $arguments = @('/i', "`"$file`"", '/qn', '/norestart')
        $process = Start-Process msiexec.exe -ArgumentList $arguments -Wait -PassThru
    }
    elseif ($Interactive) {
        Write-Step 'starting the installer window'
        $process = Start-Process -FilePath $file -Wait -PassThru
    }
    else {
        # NSIS: /S is the silent switch; the app is per-user, so no elevation.
        Write-Step 'installing silently (NSIS)'
        $process = Start-Process -FilePath $file -ArgumentList '/S' -Wait -PassThru
    }
    if ($process.ExitCode -ne 0) { Write-Fail "the installer failed (exit code $($process.ExitCode))" }

    if (-not (Test-Path $ExePath)) {
        Write-Fail "the installer finished but $ExePath is missing — run it again with -Interactive to see why"
    }
    Write-Ok "application $ExePath"
}
finally {
    Remove-Item -Recurse -Force $temp -ErrorAction SilentlyContinue
}

# Start-menu shortcut, icon and the "Apps & features" entry come from the
# installer itself: nothing to fake here, only to confirm.
$shortcut = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Vokali.lnk'
if (Test-Path $shortcut) { Write-Ok 'Start-menu entry' }
else { Write-Warn2 'no Start-menu shortcut found — open "Apps & features" to repair it' }

Write-Host ""
Write-Ok "Vokali $tag installed."
Write-Host ""
Write-Host "  launch it   from the Start menu" -ForegroundColor DarkGray
Write-Host "  uninstall   'Apps & features', or install.ps1 -Uninstall from a checkout" -ForegroundColor DarkGray
Write-Host ""
