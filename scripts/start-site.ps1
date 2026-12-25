# start-site.ps1 - starter self-contained do site "Apartamento de Agentes"
# (demanda model_toggle, secao 4 do contrato congelado - ver docs/contrato-api.md).
#
# Uso (alvo do atalho de desktop, janela oculta):
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File <repo>\scripts\start-site.ps1
#
# Fluxo idempotente: shutdown (PIDs salvos + listeners da porta) -> spawn
# oculto server (+ bridge SOMENTE na porta 3000) via WMI Win32_Process.Create
# embrulhado em wscript.exe //B + WScript.Shell.Run(cmd, 0, True) (padrao
# AGENTS.md - nunca deixar Start-Process aberto entre chamadas) -> readiness
# <= 10 s (HTTP + log "mapeando") -> impressao do status final.
#
# Envs:
#   SITE_PORT        porta do site (default 3000). QA dry-testa com porta
#                    >= 3123 sem tocar a producao 3000. Nomes de PID/log
#                    incluem a porta (multi-instancia sem colisao).
#   SITE_DIR         diretorio do repo (default: pai de scripts\ = o repo).
#   AGENTS_DATA_FILE pass-through para instancias de teste isoladas (contrato secao 5).
#
# PS 5.1-compativel (arquivo ASCII de proposito: PS 5.1 le .ps1 sem BOM como
# ANSI). Logs em %TEMP%\opencode\site-*.log (mesmo
# padrao do helper de referencia deploy-site.ps1 - referencia LEGIVEL, nunca
# dependencia em runtime).
#
# Nota de seguranca: o bridge NAO e spawnado em porta != 3000, porque bridge.js
# tem a API do site hardcoded (http://localhost:3000) - spawnar o bridge em
# outra porta tocaria a producao. Ajuste em bridge.js esta FORA do escopo BE
# desta demanda (registrado no handoff ao QA).

param(
  [string]$SitePort = '',
  [string]$SiteDir = ''
)

$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

# ---------- defaults / validacao ----------
if (-not $SitePort) { $SitePort = [string]$env:SITE_PORT }
if (-not $SitePort) { $SitePort = '3000' }
if (-not $SiteDir) { $SiteDir = [string]$env:SITE_DIR }
if (-not $SiteDir) { $SiteDir = Split-Path -Parent $PSScriptRoot }

$PortNum = 0
if (-not [int]::TryParse($SitePort, [ref]$PortNum) -or $PortNum -lt 1 -or $PortNum -gt 65535) {
  Write-Output ('ERRO: SITE_PORT invalido: ' + $SitePort)
  exit 1
}
# Guard anti-respingo dev->prod (2026-12-24): em porta != 3000 o serve NUNCA
# pode cair no default 4096 (serve da producao). Exige env explicita.
if ($PortNum -ne 3000 -and -not $env:OPENCODE_SITE_PORT) {
  Write-Output ('ERRO: OPENCODE_SITE_PORT obrigatorio em SITE_PORT=' + $PortNum + ' (default 4096 seria o serve da producao)')
  exit 1
}
# Resolve a porta do serve uma unica vez (server + bridge usam o mesmo valor).
$ServePortNum = 4096
if ($PortNum -eq 3000) {
  if ($env:OPENCODE_SITE_PORT) { $ServePortNum = 0; if (-not [int]::TryParse($env:OPENCODE_SITE_PORT, [ref]$ServePortNum)) { $ServePortNum = 4096 } }
} else {
  [void][int]::TryParse($env:OPENCODE_SITE_PORT, [ref]$ServePortNum)
}
try { $SiteDir = [System.IO.Path]::GetFullPath($SiteDir) } catch {
  Write-Output ('ERRO: SITE_DIR invalido: ' + $SiteDir)
  exit 1
}
if (-not (Test-Path -LiteralPath (Join-Path $SiteDir 'server.js'))) {
  Write-Output ('ERRO: server.js nao encontrado em ' + $SiteDir)
  exit 1
}

$tmp = Join-Path $env:TEMP 'opencode'
if (-not (Test-Path -LiteralPath $tmp)) { New-Item -ItemType Directory -Path $tmp -Force | Out-Null }

# Nomes de arquivo INCLUEM A PORTA (multi-instancia QA sem colisao de PID/log).
$pidFile = Join-Path $tmp ('site-' + $PortNum + '.pids.txt')

# Desacoplamento do opencode global (2026-12-23 - mesma decisao do helper de
# referencia deploy-site.ps1): models pelo exe vendorizado da instancia +
# XDG_* da instancia; OPENCODE_MAIN_DB caminho INEXISTENTE de proposito
# (degradacao secao 5: server/bridge leem so o DB do site; o DB global fica
# intacto para a TUI). Valores SEM aspas duplas (gravados em set "K=V").
$inst = Join-Path $SiteDir '.instance'
$mainDbDisabled = Join-Path $inst 'data\opencode\db-global-desativado.db'
$modelsCmd = (Join-Path $inst 'runtime\node_modules\opencode-ai\bin\opencode.exe') + ' models'

# node.exe: PATH primeiro; fallback no caminho fixo da maquina (nvm4w).
$nodeExe = $null
$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if ($nodeCmd) { $nodeExe = $nodeCmd.Source }
if (-not $nodeExe -and (Test-Path -LiteralPath 'c:\nvm4w\nodejs\node.exe')) { $nodeExe = 'c:\nvm4w\nodejs\node.exe' }
if (-not $nodeExe) {
  Write-Output 'ERRO: node.exe nao encontrado (nem no PATH nem em c:\nvm4w\nodejs)'
  exit 1
}

function Get-SavedPids {
  $m = @{}
  if (Test-Path -LiteralPath $pidFile) {
    Get-Content -LiteralPath $pidFile -Encoding ASCII | ForEach-Object {
      if ($_ -match '^(\w+)\s+(\d+)\s*$') { $m[$Matches[1]] = [int]$Matches[2] }
    }
  }
  return $m
}

function Kill-Tree([int]$Id) {
  if (-not (Get-Process -Id $Id -ErrorAction SilentlyContinue)) { return }
  & taskkill.exe /PID $Id /T /F 2>&1 | Out-Null
}

# Shutdown ESCOPOADO a esta porta/instancia (licao do incidente drawer-chat:
# nunca matar o que nao e nosso - producao 3000 e o qwen4 8080 intocados):
#   1. PIDs wrapper salvos de execucao anterior (arquivo de PIDs com a porta);
#   2. listeners da porta $PortNum (taskkill /T pega node + worker metric filho).
# Varredura global de workers PowerShell (ramTotalKB) NAO e feita: o worker
#.orao morre sozinho quando o pipe do node quebra (server.js) e a varredura
# global atingiria workers de outras instancias (producao).
function Invoke-Shutdown {
  Write-Output ('--- shutdown (porta ' + $PortNum + ') ---')
  (Get-SavedPids).GetEnumerator() | ForEach-Object { Kill-Tree $_.Value }
  Get-NetTCPConnection -LocalPort $PortNum -State Listen -ErrorAction SilentlyContinue |
    Select-Object -ExpandProperty OwningProcess -Unique | ForEach-Object { Kill-Tree $_ }
  Start-Sleep -Milliseconds 300
  if (Test-Path -LiteralPath $pidFile) { Remove-Item -LiteralPath $pidFile -Force }
  if (Get-NetTCPConnection -LocalPort $PortNum -State Listen -ErrorAction SilentlyContinue) {
    Write-Output ('porta ' + $PortNum + ': AINDA OCUPADA')
  } else {
    Write-Output ('porta ' + $PortNum + ': livre')
  }
}

# Spawn oculto via WMI (padrao AGENTS.md): .cmd temporario (cd no repo + envs +
# node com stdout/stderr redirecionados para log) embrulhado em VBS
# (WScript.Shell.Run cmd, 0, True) chamado por wscript.exe //B via
# Win32_Process.Create - desacoplado do job do shell (sem janela visivel,
# arvore wscript->cmd->node viva e matavel por taskkill /T no wrapper PID).
function Start-SiteService([string]$Name, [string]$Script) {
  $outLog = Join-Path $tmp ('site-' + $Name + '-' + $PortNum + '.log')
  $errLog = Join-Path $tmp ('site-' + $Name + '-' + $PortNum + '.err.log')
  $cmdFile = Join-Path $tmp ('run-' + $Name + '-' + $PortNum + '.cmd')
  $vbsFile = Join-Path $tmp ('run-' + $Name + '-' + $PortNum + '.vbs')
  $lines = @('@echo off', ('cd /d "' + $SiteDir + '"'))
  if ($Name -eq 'server') {
    $lines += ('set "PORT=' + $PortNum + '"')
    $lines += ('set "OPENCODE_SITE_PORT=' + $ServePortNum + '"')
    $lines += ('set "XDG_CONFIG_HOME=' + (Join-Path $inst 'config') + '"')
    $lines += ('set "XDG_DATA_HOME=' + (Join-Path $inst 'data') + '"')
    $lines += ('set "XDG_STATE_HOME=' + (Join-Path $inst 'state') + '"')
    $lines += ('set "OPENCODE_MODELS_CMD=' + $modelsCmd + '"')
    $lines += ('set "OPENCODE_MAIN_DB=' + $mainDbDisabled + '"')
  } else {
    $lines += ('set "OPENCODE_SITE_PORT=' + $ServePortNum + '"')
    $lines += ('set "BRIDGE_SITE_API=http://localhost:' + $PortNum + '"')
    $lines += ('set "OPENCODE_MAIN_DB=' + $mainDbDisabled + '"')
  }
  # Pass-through AGENTS_DATA_FILE: instancia de teste isolada (contrato secao 5 QA).
  if ($env:AGENTS_DATA_FILE) { $lines += ('set "AGENTS_DATA_FILE=' + $env:AGENTS_DATA_FILE + '"') }
  # Pass-through das envs de PROVEDORES (demanda config-provedores, contrato
  # sec. 7/9): o server.js le PROVIDERS_OVERRIDES_FILE/PROVIDER_SECRETS_FILE
  # direto do environment do processo node - o harness QA isolado depende deste
  # pass-through (precedente AGENTS_DATA_FILE acima).
  if ($env:PROVIDERS_OVERRIDES_FILE) { $lines += ('set "PROVIDERS_OVERRIDES_FILE=' + $env:PROVIDERS_OVERRIDES_FILE + '"') }
  if ($env:PROVIDER_SECRETS_FILE) { $lines += ('set "PROVIDER_SECRETS_FILE=' + $env:PROVIDER_SECRETS_FILE + '"') }
  $lines += ('"' + $nodeExe + '" ' + $Script + ' > "' + $outLog + '" 2> "' + $errLog + '"')
  Set-Content -LiteralPath $cmdFile -Value $lines -Encoding ASCII
  $vbs = @(
    'Option Explicit',
    'Dim sh',
    'Set sh = CreateObject("WScript.Shell")',
    ('sh.CurrentDirectory = "' + $SiteDir + '"'),
    ('sh.Run "cmd.exe /c ' + $cmdFile + '", 0, True')
  )
  Set-Content -LiteralPath $vbsFile -Value $vbs -Encoding ASCII
  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ('wscript.exe //B "' + $vbsFile + '"'); CurrentDirectory = $SiteDir }
  if ($r.ReturnValue -ne 0) {
    Write-Host ($Name + ': FALHA Win32_Process.Create ReturnValue=' + $r.ReturnValue)
    return 0
  }
  Write-Host ($Name + ': criado via WMI (wscript oculto), wrapper PID=' + $r.ProcessId)
  return [int]$r.ProcessId
}

function Invoke-Start {
  Invoke-Shutdown
  $t0 = Get-Date
  $saved = @{}
  $p = Start-SiteService -Name 'server' -Script 'server.js'
  if ($p) { $saved['server'] = $p }
  $bridgeSkipped = ($PortNum -ne 3000)
  if (-not $bridgeSkipped) {
    Start-Sleep -Seconds 2
    $p = Start-SiteService -Name 'bridge' -Script 'bridge.js'
    if ($p) { $saved['bridge'] = $p }
  } else {
    Write-Output ('bridge: NAO spawnado (porta ' + $PortNum + ' != 3000) - bridge.js tem API hardcoded http://localhost:3000; spawnar aqui tocaria a producao.')
  }
  if ($saved.Count) {
    Set-Content -LiteralPath $pidFile -Value ($saved.GetEnumerator() | ForEach-Object { $_.Key + ' ' + $_.Value }) -Encoding ASCII
  }

  # readiness server: HTTP <= 10 s (mesmo padrao do helper de referencia).
  $apiUrl = 'http://localhost:' + $PortNum + '/api/agents'
  $ok = $false
  $deadline = (Get-Date).AddSeconds(10)
  while ((Get-Date) -lt $deadline) {
    try { $null = Invoke-RestMethod -Uri $apiUrl -TimeoutSec 3; $ok = $true; break } catch { Start-Sleep -Milliseconds 500 }
  }
  if ($ok) { Write-Output 'readiness server (HTTP): OK' } else { Write-Output 'readiness server (HTTP): FALHOU apos 10s' }

  # readiness bridge: log "mapeando" (so quando o bridge foi spawnado).
  if (-not $bridgeSkipped) {
    $okB = $false
    $bLog = Join-Path $tmp ('site-bridge-' + $PortNum + '.log')
    $deadline = (Get-Date).AddSeconds(8)
    while ((Get-Date) -lt $deadline) {
      if ((Test-Path -LiteralPath $bLog) -and ((Get-Item -LiteralPath $bLog).LastWriteTime -ge $t0) -and (Select-String -LiteralPath $bLog -Pattern 'mapeando' -SimpleMatch -Quiet -ErrorAction SilentlyContinue)) { $okB = $true; break }
      Start-Sleep -Milliseconds 500
    }
    if ($okB) { Write-Output 'readiness bridge (log "mapeando"): OK' } else { Write-Output 'readiness bridge (log): FALHOU apos 8s' }
  }

  # status final: listener da porta + wrappers salvos + contagem de agentes + tail dos logs.
  $l = Get-NetTCPConnection -LocalPort $PortNum -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($l) { Write-Output ('listener ' + $PortNum + ' PID=' + $l.OwningProcess) } else { Write-Output ('porta ' + $PortNum + ': SEM listener') }
  foreach ($k in @('server', 'bridge')) {
    if ($saved.ContainsKey($k)) {
      $st = 'MORTO'
      if (Get-Process -Id $saved[$k] -ErrorAction SilentlyContinue) { $st = 'VIVO' }
      Write-Output ($k + ': wrapper PID salvo ' + $saved[$k] + ' - ' + $st)
    }
  }
  try {
    $agents = Invoke-RestMethod -Uri $apiUrl -TimeoutSec 3
    Write-Output ('agentes: ' + @($agents).Count)
  } catch { Write-Output ('api: fora do ar (' + $_.Exception.Message + ')') }
  foreach ($f in @(('site-server-' + $PortNum + '.log'), ('site-server-' + $PortNum + '.err.log'), ('site-bridge-' + $PortNum + '.log'), ('site-bridge-' + $PortNum + '.err.log'))) {
    $fp = Join-Path $tmp $f
    if (Test-Path -LiteralPath $fp) {
      Write-Output ('--- ' + $f + ' (tail 10) ---')
      Get-Content -LiteralPath $fp -Tail 10 -Encoding UTF8
    }
  }
}

Invoke-Start