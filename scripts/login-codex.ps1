$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path $PSScriptRoot -Parent
Set-Location $projectRoot
$privateHome = & ./.venv/Scripts/python.exe -X utf8 -m server.cli_home
if ($LASTEXITCODE -ne 0) { throw '無法建立此 Windows 帳號的訂閱目錄' }
$codexCmdJson = & ./.venv/Scripts/python.exe -X utf8 -m server.providers
if ($LASTEXITCODE -ne 0) { throw '找不到全域安裝的 Codex CLI，請先執行 npm install -g @openai/codex' }
$codexCmd = @($codexCmdJson | ConvertFrom-Json)
if ($codexCmd.Count -lt 1) { throw '無法解析 Codex CLI 路徑' }
# Change only this helper process; never mutate the user's global environment.
$env:CODEX_HOME = (($privateHome | Select-Object -Last 1) -as [string]).Trim()
$codexArgs = @()
if ($codexCmd.Count -gt 1) { $codexArgs += $codexCmd[1..($codexCmd.Count - 1)] }
$codexArgs += 'login'
& $codexCmd[0] @codexArgs
if ($LASTEXITCODE -ne 0) { throw 'Codex 登入未完成' }
