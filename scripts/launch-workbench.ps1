[CmdletBinding()]
param(
    [switch]$Rebuild,
    [switch]$NoOpen
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$uiUrl = 'http://127.0.0.1:3789/ui'
$healthUrl = 'http://127.0.0.1:3789/api/health'

function Invoke-Npm {
    param([string[]]$Arguments)
    & npm.cmd @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "npm $Arguments failed with exit code $LASTEXITCODE."
    }
}

function Test-HubHealth {
    try {
        $health = Invoke-RestMethod -Uri $healthUrl -Headers $healthHeaders -MaximumRedirection 0 -TimeoutSec 1
        return ($health.ok -eq $true)
    } catch {
        if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 401) {
            throw 'The Hub is running but rejected its health-check token. Check HUB_LOCAL_TOKEN and the Hub configuration.'
        }
        return $false
    }
}

Push-Location -LiteralPath $repoRoot
try {
    if (-not (Test-Path -LiteralPath 'node_modules' -PathType Container)) {
        Invoke-Npm -Arguments @('install')
    }
    if ($Rebuild -or -not (Test-Path -LiteralPath 'dist\src\index.js' -PathType Leaf)) {
        Invoke-Npm -Arguments @('run', 'build')
    }
    if (-not (Test-Path -LiteralPath 'config\hub.json' -PathType Leaf)) {
        Invoke-Npm -Arguments @('run', 'setup:local')
    }

    $healthHeaders = @{}
    if ($env:HUB_UI_REQUIRE_TOKEN -eq 'true') {
        $token = $env:HUB_LOCAL_TOKEN
        if (-not $token) {
            $configFile = if ($env:HUB_CONFIG_PATH) { $env:HUB_CONFIG_PATH } else { 'config\hub.json' }
            $token = (Get-Content -LiteralPath $configFile -Raw -Encoding utf8 | ConvertFrom-Json).localToken
        }
        if ($token) { $healthHeaders['X-Hub-Token'] = $token }
    }

    if (-not (Test-HubHealth)) {
        $logDir = New-Item -ItemType Directory -Path 'logs' -Force
        $outLog = Join-Path $logDir.FullName 'hub.out.log'
        $errLog = Join-Path $logDir.FullName 'hub.err.log'
        $hubProcess = Start-Process -FilePath (Get-Command node.exe).Source -ArgumentList 'dist\src\index.js' -WorkingDirectory $repoRoot -WindowStyle Hidden -RedirectStandardOutput $outLog -RedirectStandardError $errLog -PassThru
        $timer = [Diagnostics.Stopwatch]::StartNew()
        while (-not (Test-HubHealth)) {
            if ($hubProcess.HasExited) {
                throw "Hub exited with code $($hubProcess.ExitCode). See $errLog"
            }
            if ($timer.Elapsed.TotalSeconds -ge 15) {
                throw "Hub did not become healthy within 15 seconds. See $errLog"
            }
            Start-Sleep -Milliseconds 250
        }
    }

    Write-Output "Workbench ready at $uiUrl"
    if (-not $NoOpen) { Start-Process $uiUrl }
} finally {
    Pop-Location
}
