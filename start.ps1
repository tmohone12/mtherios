param([switch]$LocalKev,[switch]$LocalEmbeddings,[switch]$NoPrompt,[switch]$NoBrowser)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

# Use the same settings, environment and default port as server.js.
$nodePath = (Get-Command node.exe).Source
$appUrl = & $nodePath --input-type=module -e "import { resolveAppUrl } from './scripts/runtime-config.mjs'; process.stdout.write(resolveAppUrl([]))"
if ($LASTEXITCODE -ne 0 -or -not $appUrl -or $appUrl -notmatch '^https?://') { throw 'Could not resolve the MythEngine app address.' }
$health = $null
try { $health = Invoke-RestMethod "$appUrl/api/health" -TimeoutSec 3 } catch {}
if ($health -and $health.ok) {
    if (-not $NoBrowser) { Start-Process $appUrl }
    Write-Host "MythEngine is already running at $appUrl"
    exit 0
}

if (-not (Test-Path -LiteralPath 'node_modules/vite/bin/vite.js')) {
    & npm.cmd ci --prefix $PSScriptRoot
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
$nodeArgs = @('server.js')
if ($LocalKev) { $nodeArgs += '--local-kev' }
if ($LocalEmbeddings) { $nodeArgs += '--local-embeddings' }
$appProcess = Start-Process -FilePath $nodePath -ArgumentList $nodeArgs -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logRoot 'app.stdout.log') -RedirectStandardError (Join-Path $logRoot 'app.stderr.log') -PassThru
for ($attempt = 0; $attempt -lt 60; $attempt++) {
    Start-Sleep -Seconds 1
    $appProcess.Refresh()
    if ($appProcess.HasExited) { throw "Application exited. See $logRoot/app.stderr.log" }
    try { $health = Invoke-RestMethod "$appUrl/api/health" -TimeoutSec 3 } catch { continue }
    if ($health.ok) {
        # A failed second launch must not replace the live process ID.
        $appProcess.Refresh()
        if ($appProcess.HasExited) { throw 'A different process is answering on the configured port.' }
        Set-Content -LiteralPath (Join-Path $logRoot 'app.pid') -Value $appProcess.Id -Encoding ascii
        Write-Host "MythEngine is running at $appUrl"
        if (-not $NoBrowser) { Start-Process $appUrl }
        exit 0
    }
}
throw "Application did not become healthy. See $logRoot/app.stderr.log"
