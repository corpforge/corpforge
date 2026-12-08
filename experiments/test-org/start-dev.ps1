# Arranca la instancia local de Crewforge que usa la compania "test": API y UI en http://localhost:3100.
#
#   powershell -File experiments/test-org/start-dev.ps1
#
# Usa la base de datos embebida (sin Docker); los datos y los secretos quedan en ~/.crewforge.
# Para pararla: pnpm dev:stop

$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..\..")

if ($env:DATABASE_URL) { throw "DATABASE_URL esta definida: quitala para usar la base de datos embebida." }

# Los scripts de package.json de las dependencias esperan una shell POSIX.
$env:npm_config_script_shell = "C:\Program Files\Git\bin\bash.exe"

pnpm dev
