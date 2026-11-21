param([switch]$LocalKev,[switch]$LocalEmbeddings,[switch]$NoPrompt,[switch]$NoBrowser)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

$appUrl = 'http://127.0.0.1:5173'
$health = $null
try { $health = Invoke-RestMethod "$appUrl/api/health" -TimeoutSec 3 } catch {}
if ($health -and $health.ok) {
    if (-not $NoBrowser) { Start-Process $appUrl }
    Write-Host "Mtherios is already running at $appUrl"
    exit 0
}

if (-not (Test-Path -LiteralPath 'node_modules/vite/bin/vite.js')) {
    & npm.cmd ci
    if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed.' }
}
& npm.cmd run backend:up
if ($LASTEXITCODE -ne 0) { throw 'Backend startup failed. Start Docker Desktop and try again.' }
& npm.cmd run backend:migrate
if ($LASTEXITCODE -ne 0) { throw 'Database migration failed.' }
if (-not (Test-Path -LiteralPath 'build/mythengine-build.json')) {
    & npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw 'Application build failed.' }
}

$logRoot = Join-Path $PSScriptRoot 'data/logs'
New-Item -ItemType Directory -Path $logRoot -Force | Out-Null
$nodePath = (Get-Command node.exe).Source
$nodeArgs = @('server.js')
if ($LocalKev) { $nodeArgs += '--local-kev' }
if ($LocalEmbeddings) { $nodeArgs += '--local-embeddings' }
$appProcess = Start-Process -FilePath $nodePath -ArgumentList $nodeArgs -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logRoot 'app.stdout.log') -RedirectStandardError (Join-Path $logRoot 'app.stderr.log') -PassThru
Set-Content -LiteralPath (Join-Path $logRoot 'app.pid') -Value $appProcess.Id
for ($attempt = 0; $attempt -lt 60; $attempt++) {
    Start-Sleep -Seconds 1
    $appProcess.Refresh()
    if ($appProcess.HasExited) { throw "Application exited. See $logRoot/app.stderr.log" }
    try { $health = Invoke-RestMethod "$appUrl/api/health" -TimeoutSec 3 } catch { continue }
    if ($health.ok) {
        Write-Host "Mtherios is running at $appUrl"
        if (-not $NoBrowser) { Start-Process $appUrl }
        exit 0
    }
}
throw "Application did not become healthy. See $logRoot/app.stderr.log"
