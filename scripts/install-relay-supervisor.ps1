# Installs the Synloq relay supervisor as a Windows Scheduled Task (issue #166).
# Idempotent: an existing task with the same name is left untouched.
# The task runs `synloq relay-supervisor` every 5 minutes; the command itself
# exits instantly when the relay is healthy and starts it otherwise.
# Never touches serve.lock - lock recovery belongs to the relay (#141).
param(
  [Parameter(Mandatory = $true)][string]$ProjectRoot,
  [string]$SynloqHome = "",
  [string]$RelayUrl = "http://127.0.0.1:4100",
  [string]$TaskName = "SynloqRelaySupervisor",
  [string]$NodePath = "C:\Program Files\nodejs\node.exe",
  [string]$SynloqCli = ""
)

$ErrorActionPreference = "Stop"

if ($SynloqCli -eq "") {
  $SynloqCli = Join-Path $ProjectRoot "dist\cli\main.js"
}

# schtasks writes to stderr when the task is missing; under $ErrorActionPreference
# = "Stop" that becomes a terminating NativeCommandError before LASTEXITCODE is
# checked, so relax EAP just around the native calls.
$previousEap = $ErrorActionPreference
$ErrorActionPreference = "Continue"
& schtasks.exe /query /tn $TaskName 2>$null | Out-Null
$ErrorActionPreference = $previousEap
if ($LASTEXITCODE -eq 0) {
  Write-Output "Task '$TaskName' already exists - nothing to do."
  exit 0
}

# schtasks /tr parsing breaks on unescaped spaces; use the 8.3 short name for
# the node binary so no quoted segment contains spaces (ProjectRoot/SynloqCli
# must be spaceless - documented in the issue).
$nodeShort = (& cmd.exe /c "for %I in (`"$NodePath`") do @echo %~sI" | Select-Object -First 1).Trim()
if ($nodeShort -eq "" -or -not (Test-Path $nodeShort)) { $nodeShort = $NodePath }
if ($nodeShort.Contains(" ")) {
  Write-Warning "node path still contains spaces (8.3 short names may be disabled on this volume): $nodeShort - the scheduled task may fail to start the relay."
}
foreach ($pair in @(@("ProjectRoot", $ProjectRoot), @("SynloqCli", $SynloqCli), @("SynloqHome", $SynloqHome))) {
  if ($pair[1] -ne "" -and $pair[1].Contains(" ")) {
    Write-Warning "$($pair[0]) contains spaces: $($pair[1]) - this is not supported by schtasks /tr quoting; move the path or ask for a quoting-safe installer."
  }
}
$cmd = "`"$nodeShort`" `"$SynloqCli`" relay-supervisor --project-root `"$ProjectRoot`" --relay-url `"$RelayUrl`""
if ($SynloqHome -ne "") {
  $cmd += " --synloq-home `"$SynloqHome`""
}

$ErrorActionPreference = "Continue"
& schtasks.exe /create /tn $TaskName /tr $cmd /sc minute /mo 5 | Out-Null
$ErrorActionPreference = $previousEap
if ($LASTEXITCODE -ne 0) {
  throw "schtasks /create failed with exit code $LASTEXITCODE"
}
Write-Output "Task '$TaskName' registered: relay-supervisor every 5 minutes."
