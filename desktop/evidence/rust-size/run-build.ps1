# Build the Tauri backend in release mode and record wall-clock duration.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File evidence\rust-size\run-build.ps1
$ErrorActionPreference = 'Continue'
$desktop = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$log = Join-Path $PSScriptRoot 'build-release.log'
$summary = Join-Path $PSScriptRoot 'build-release-summary.json'

$env:Path = "D:\Programs\mingw64\mingw64\bin;$env:Path"
# Limit parallel rustc jobs: this host has 4 logical CPUs and ~7.9 GB RAM.
$env:CARGO_BUILD_JOBS = "2"
# Keep Cargo/rustc scratch inside the workspace cache, not %TEMP% on C:.
$env:TEMP = "D:\Programs\Cache\temp\opencode"
$env:TMP = "D:\Programs\Cache\temp\opencode"

$startedAt = (Get-Date).ToUniversalTime()
$sw = [System.Diagnostics.Stopwatch]::StartNew()
& cargo build --release --manifest-path src-tauri/Cargo.toml 2>&1 | Tee-Object -FilePath $log
$exitCode = $LASTEXITCODE
$sw.Stop()
$endedAt = (Get-Date).ToUniversalTime()

$hours = [math]::Floor($sw.Elapsed.TotalHours)
$mins = $sw.Elapsed.Minutes
$secs = [math]::Round($sw.Elapsed.TotalSeconds - ($hours * 3600) - ($mins * 60), 1)
$result = [ordered]@{
    command       = 'cargo build --release --manifest-path src-tauri/Cargo.toml'
    workingDir    = $desktop
    cargoJobs     = $env:CARGO_BUILD_JOBS
    startedAtUtc  = $startedAt.ToString('o')
    endedAtUtc    = $endedAt.ToString('o')
    durationSec   = [math]::Round($sw.Elapsed.TotalSeconds, 1)
    durationHuman = ('{0}h {1:00}m {2:00.0}s' -f $hours, $mins, $secs)
    exitCode      = $exitCode
}
$result | ConvertTo-Json | Set-Content -Path $summary -Encoding UTF8
$result | Format-List
exit $exitCode
