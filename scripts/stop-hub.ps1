$ErrorActionPreference = 'Continue'
$TaskName = 'AICollabHub'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$PidFile = Join-Path $ProjectRoot 'logs\hub.pid'
$Ports = @(3788, 3789, 3790)
$stoppedPids = New-Object 'System.Collections.Generic.HashSet[int]'

function Stop-NodePid {
  param([int]$ProcessId)
  if ($ProcessId -le 0 -or $stoppedPids.Contains($ProcessId)) { return }
  $proc = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
  if ($proc -and $proc.ProcessName -eq 'node') {
    Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue
    [void]$stoppedPids.Add($ProcessId)
    Write-Output "[stop-hub] Stopped node PID $ProcessId"
  }
}

# 1. Stop Scheduled Task if installed (ignore if not registered)
$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($task -and $task.State -ne 'Disabled') {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Write-Output "[stop-hub] Requested stop for ScheduledTask '$TaskName'"
}

# 2. Stop PID recorded in logs\hub.pid
if (Test-Path -LiteralPath $PidFile) {
  $rawPid = Get-Content -LiteralPath $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1
  $parsedPid = 0
  if ([int]::TryParse($rawPid, [ref]$parsedPid)) {
    Stop-NodePid -ProcessId $parsedPid
  }
  Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
}

# 3. Stop any node.exe processes launched from this ai-collab-hub repo
$repoPattern = "*$ProjectRoot*"
$nodeProcs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
  Where-Object {
    $_.CommandLine -like $repoPattern -or
    $_.CommandLine -like '*ai-collab-hub*' -or
    $_.CommandLine -like '*dist\src\index.js*' -or
    $_.CommandLine -like '*workbench-server.mjs*'
  }
foreach ($p in $nodeProcs) {
  Stop-NodePid -ProcessId ([int]$p.ProcessId)
}

# 4. Fallback: stop any node.exe still listening on ports 3788 / 3789 / 3790
$listeners = Get-NetTCPConnection -LocalPort $Ports -State Listen -ErrorAction SilentlyContinue
foreach ($conn in $listeners) {
  Stop-NodePid -ProcessId ([int]$conn.OwningProcess)
}

# 5. Wait up to 5 seconds for ports to clear
$deadline = (Get-Date).AddSeconds(5)
while ((Get-Date) -lt $deadline) {
  $remaining = Get-NetTCPConnection -LocalPort $Ports -State Listen -ErrorAction SilentlyContinue
  if (-not $remaining) { break }
  Start-Sleep -Milliseconds 200
}

$stillListening = Get-NetTCPConnection -LocalPort $Ports -State Listen -ErrorAction SilentlyContinue
if ($stillListening) {
  Write-Warning "[stop-hub] Some ports are still listening: $(($stillListening.LocalPort | Sort-Object -Unique) -join ', ')"
  exit 1
}

if ($stoppedPids.Count -eq 0) {
  Write-Output '[stop-hub] ai-collab-hub was not running (ports 3788/3789/3790 are free).'
} else {
  Write-Output "[stop-hub] Done. Stopped $($stoppedPids.Count) process(es); ports 3788/3789/3790 are free."
}
