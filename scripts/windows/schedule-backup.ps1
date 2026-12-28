# Creates a Windows scheduled task that backs up once a day. Run in PowerShell from any folder:
#   powershell -ExecutionPolicy Bypass -File scripts\windows\schedule-backup.ps1 -EnvFile C:\gst\backup.env -Out D:\GSTBackups
# To remove it again:  Unregister-ScheduledTask -TaskName "GST Invoicing backup"
param(
  [Parameter(Mandatory = $true)][string]$EnvFile,
  [Parameter(Mandatory = $true)][string]$Out,
  [string]$Time = "20:00",
  # Show what would be scheduled, and register nothing.
  [switch]$DryRun
)
$ErrorActionPreference = "Stop"
$project = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
$envPath = (Resolve-Path $EnvFile).Path
# A full path, because the task starts in the project folder and not where you are now.
$outPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Out).TrimEnd('\')
if ($outPath -match '^[A-Za-z]:$') { throw "Give a folder, not a whole drive." }
$arguments = "--env-file=`"$envPath`" scripts\recovery.js backup --out `"$outPath`""

$action = New-ScheduledTaskAction -Execute $node -Argument $arguments -WorkingDirectory $project
$trigger = New-ScheduledTaskTrigger -Daily -At $Time
# If the computer was off at that time, the backup runs when it is next on.
# Without the two battery switches Windows would not start it on a laptop that is unplugged.
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 1) `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
if ($DryRun) {
  return [pscustomobject]@{ Execute = $node; Arguments = $arguments; WorkingDirectory = $project }
}
Register-ScheduledTask -TaskName "GST Invoicing backup" -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Write-Host "Scheduled every day at $Time. It runs while you are signed in to Windows."
Write-Host "Test it now:  Start-ScheduledTask -TaskName 'GST Invoicing backup'"
Write-Host "Then look at:  $outPath\backup.log"
