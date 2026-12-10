# CLI performance harness - measures the published artifact, not the dev tree.
# Usage:
#   pwsh -File bench/cli-bench.ps1 -CliPath <path-to-dirgha.mjs> [-Runs 5] [-Out results.json]

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$CliPath,
    [int]$Runs = 5,
    [string]$Out = "",
    [string]$Label = ""
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $CliPath)) { throw "CliPath not found: $CliPath" }
$resolved = (Resolve-Path -LiteralPath $CliPath).Path

# Resolve how to invoke it: .mjs/.js through node, otherwise run directly.
$useNode = $resolved -match '\.(mjs|js)$'
$nodeExe = (Get-Command node).Source

function Invoke-Measured {
    param([string[]]$CliArgs)

    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    if ($useNode) {
        $psi.FileName = $nodeExe
        $argList = @($resolved) + $CliArgs
    }
    else {
        $psi.FileName = $resolved
        $argList = $CliArgs
    }
    foreach ($a in $argList) { $psi.ArgumentList.Add($a) }
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true

    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $p = [System.Diagnostics.Process]::Start($psi)
    $peak = 0L
    while (-not $p.HasExited) {
        try { if ($p.WorkingSet64 -gt $peak) { $peak = $p.WorkingSet64 } } catch { }
        Start-Sleep -Milliseconds 25
    }
    $sw.Stop()
    $stdout = $p.StandardOutput.ReadToEnd()
    $stderr = $p.StandardError.ReadToEnd()
    $first = ($stdout -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -First 1)

    [pscustomobject]@{
        wallMs         = [int]$sw.Elapsed.TotalMilliseconds
        peakRssMb      = [int][math]::Round($peak / 1MB)
        exitCode       = $p.ExitCode
        stdoutFirstLine = if ($first) { $first.Trim() } else { "" }
        stderrFirstLine = (($stderr -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -First 1))
    }
}

$workloads = [ordered]@{
    version  = @('--version')
    help     = @('doctor', '--help')
    demoHelp = @('demo', '--help')
}

$os = Get-CimInstance Win32_OperatingSystem
$cpu = (Get-CimInstance Win32_Processor | Select-Object -First 1).Name
$hostInfo = [pscustomobject]@{
    machine     = $env:COMPUTERNAME
    os          = $os.Caption
    cpu         = $cpu
    ramTotalGb  = [math]::Round($os.TotalVisibleMemorySize / 1MB, 2)
    ramFreeGb   = [math]::Round($os.FreePhysicalMemory / 1MB, 2)
    node        = (& node --version)
    cliPath     = $resolved
    invokedWith = if ($useNode) { "node $resolved" } else { $resolved }
    label       = $Label
    capturedAt  = (Get-Date).ToString("o")
}

Write-Host "Measuring: $($hostInfo.invokedWith)" -ForegroundColor Cyan
Write-Host "Runs per workload: $Runs" -ForegroundColor Cyan

$results = [ordered]@{}
foreach ($name in $workloads.Keys) {
    $samples = @()
    for ($i = 0; $i -lt $Runs; $i++) {
        $samples += Invoke-Measured -CliArgs $workloads[$name]
    }
    $sorted = $samples | Sort-Object wallMs
    $median = $sorted[[int][math]::Floor($sorted.Count / 2)].wallMs
    $p95idx = [int][math]::Min($sorted.Count - 1, [math]::Ceiling($sorted.Count * 0.95) - 1)
    $results[$name] = [pscustomobject]@{
        command      = ($workloads[$name] -join ' ')
        samples      = $samples
        medianWallMs = $median
        minWallMs    = ($sorted | Select-Object -First 1).wallMs
        maxWallMs    = ($sorted | Select-Object -Last 1).wallMs
        p95WallMs    = $sorted[$p95idx].wallMs
        peakRssMb    = ($samples | Measure-Object peakRssMb -Maximum).Maximum
        exitCodes    = ($samples | ForEach-Object exitCode | Sort-Object -Unique)
        firstLine    = ($samples[0].stdoutFirstLine)
    }
    Write-Host ("  {0,-9} median {1,6} ms  p95 {2,6} ms  peak {3,5} MB  exit {4}" -f `
            $name, $median, $results[$name].p95WallMs, $results[$name].peakRssMb, ($results[$name].exitCodes -join ','))
}

$payload = [pscustomobject]@{
    host        = $hostInfo
    runsPerLoad = $Runs
    workloads   = $results
}

if ($Out) {
    $dir = Split-Path -Parent $Out
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    $payload | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $Out -Encoding utf8
    Write-Host "Wrote $Out" -ForegroundColor Green
}

# Markdown table for pasting into evidence files.
"" 
"| Workload | median ms | p95 ms | min | max | peak RSS MB | exit |"
"|---|---|---|---|---|---|---|"
foreach ($name in $results.Keys) {
    $r = $results[$name]
    "| {0} | {1} | {2} | {3} | {4} | {5} | {6} |" -f $name, $r.medianWallMs, $r.p95WallMs, $r.minWallMs, $r.maxWallMs, $r.peakRssMb, ($r.exitCodes -join ',')
}
