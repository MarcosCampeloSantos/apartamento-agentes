# deploy-site.ps1 - helper PORTATIL de deploy do site "Apartamento de Agentes"
# (server.js :3000 + bridge.js). Versao canonica dentro do repo: espelha o
# comportamento do helper de referencia testado
# (C:\Users\marco\AppData\Local\Temp\opencode\deploy-site.ps1 - referencia
# LEGIVEL, nunca dependencia em runtime) com resolucao de caminhos 100%
# portavel - o repo pode ser movido para qualquer pasta sem edicao de script.
# Para MOVER o repo: (1) pare a stack aqui mesmo (-Action Stop) ou via
# start-site.ps1; (2) mova a pasta; (3) recrie atalhos para o novo lugar.
# run-*.cmd/PIDs/logs em %TEMP% sao regenerados no proximo Start.
#
# Uso:
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File <repo>\scripts\deploy-site.ps1 [-Action Start|Stop|Status] [-Port N] [-RootDir <dir>]
#
# Resolucao do repo ($RootDir): param -RootDir > env SITE_DIR > pai de
#   scripts\ (default; mesma env SITE_DIR do start-site.ps1). Valida que
#   server.js existe no dir resolvido.
# node.exe: PATH primeiro; fallback no caminho fixo da maquina (nvm4w).
# tmp: %TEMP%\opencode (cria se nao existir).
# Logs/PIDs/run-*.cmd: MESMOS nomes do helper de referencia
#   (site-services.pids.txt, run-server.cmd, site-server.log, ...) - as duas
#   entradas interoperam: Stop de uma derruba a stack iniciada pela outra
#   (PID salvo + listeners da porta + filtro de node.exe server/bridge).
#
# Semantica do shutdown IDENTICA ao helper de referencia (restart completo):
#   varredura global de workers PowerShell (ramTotalKB) + PIDs salvos +
#   node.exe (server.js/bridge.js) + listeners da porta. Para shutdown
#   ESCOPOADO por porta (QA paralela sem tocar a producao), use
#   start-site.ps1 (nomes de PID/log com a porta).
#
# Desacoplamento do opencode global (mesma decisao dos helpers, 2026-12-23):
# - OPENCODE_MODELS_CMD: exe vendorizado da instancia (o default mirava o
#   shim global). XDG_* da instancia no env do server => o spawn do CLI herda
#   e le so config da instancia (pin em version.lock.json).
# - OPENCODE_MAIN_DB: caminho INEXISTENTE de proposito => server/bridge caem
#   na degradacao secao 5 (DB do site apenas; card global do TL degrada para
#   byAgent). O DB global (~/.local/share/opencode/opencode.db) fica INTACTO
#   para a TUI do usuario. Valores SEM aspas duplas (gravados em set "K=V").
#
# PS 5.1-compativel (arquivo ASCII de proposito: PS 5.1 le .ps1 sem BOM como
# ANSI). Spawn oculto via WMI Win32_Process.Create embrulhado em
# wscript.exe //B (padrao AGENTS.md - nunca deixar Start-Process aberto
# entre chamadas; arvore wscript->cmd->node vive e aceita taskkill /T).

param(
  [ValidateSet('Start', 'Stop', 'Status')]
  [string]$Action = 'Start',
  [int]$Port = 3000,
  [string]$RootDir = ''
)

$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

# ---------- resolucao portavel do repo / node / tmp ----------
if (-not $RootDir) { $RootDir = [string]$env:SITE_DIR }
if (-not $RootDir) { $RootDir = Split-Path -Parent $PSScriptRoot }
try { $RootDir = [System.IO.Path]::GetFullPath($RootDir) } catch {
  Write-Output ('ERRO: RootDir invalido: ' + $RootDir)
  exit 1
}
if (-not (Test-Path -LiteralPath (Join-Path $RootDir 'server.js'))) {
  Write-Output ('ERRO: server.js nao encontrado em ' + $RootDir + ' - passe -RootDir <repo> ou ajuste SITE_DIR.')
  exit 1
}
$proj = $RootDir

$nodeExe = $null
$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if ($nodeCmd) { $nodeExe = $nodeCmd.Source }
if (-not $nodeExe -and (Test-Path -LiteralPath 'c:\nvm4w\nodejs\node.exe')) { $nodeExe = 'c:\nvm4w\nodejs\node.exe' }
if (-not $nodeExe) {
  Write-Output 'ERRO: node.exe nao encontrado (nem no PATH nem em c:\nvm4w\nodejs)'
  exit 1
}
# Candidatos do filtro de node.exe no shutdown (PATH atual + fallback): cobre
# stacks iniciadas com outra resolucao de node na maquina.
$nodeCandidates = @($nodeExe, 'c:\nvm4w\nodejs\node.exe') | Select-Object -Unique

$tmp = Join-Path $env:TEMP 'opencode'
if (-not (Test-Path -LiteralPath $tmp)) { New-Item -ItemType Directory -Path $tmp -Force | Out-Null }
$pidFile = Join-Path $tmp 'site-services.pids.txt'
$apiUrl = "http://localhost:$Port/api/agents"

$inst = Join-Path $proj '.instance'
$mainDbDisabled = Join-Path $inst 'data\opencode\db-global-desativado.db'
$envServer = @{
  XDG_CONFIG_HOME     = Join-Path $inst 'config'
  XDG_DATA_HOME       = Join-Path $inst 'data'
  XDG_STATE_HOME      = Join-Path $inst 'state'
  OPENCODE_MODELS_CMD = (Join-Path $inst 'runtime\node_modules\opencode-ai\bin\opencode.exe') + ' models'
  OPENCODE_MAIN_DB    = $mainDbDisabled
}
$envBridge = @{
  OPENCODE_MAIN_DB = $mainDbDisabled
}

function Get-Pids {
  $m = @{}
  if (Test-Path -LiteralPath $pidFile) {
    Get-Content -LiteralPath $pidFile -Encoding ASCII | ForEach-Object {
      if ($_ -match '^(\w+)\s+(\d+)\s*$') { $m[$Matches[1]] = [int]$Matches[2] }
    }
  }
  return $m
}

function Kill-Tree {
  param([int]$Id)
  if (-not (Get-Process -Id $Id -ErrorAction SilentlyContinue)) { return }
  Write-Output ('taskkill /PID ' + $Id + ' /T /F')
  & taskkill.exe /PID $Id /T /F 2>&1 | Out-Null
}

function Invoke-Shutdown {
  Write-Output ('--- shutdown (porta ' + $Port + ') ---')
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*ramTotalKB*' } | ForEach-Object { Kill-Tree $_.ProcessId }
  (Get-Pids).GetEnumerator() | ForEach-Object { Kill-Tree $_.Value }
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { ($_.CommandLine -like '*server.js*' -or $_.CommandLine -like '*bridge.js*') -and $nodeCandidates -contains $_.ExecutablePath } | ForEach-Object { Kill-Tree $_.ProcessId }
  Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique | ForEach-Object { Kill-Tree $_ }
  Start-Sleep -Milliseconds 300
  if (Test-Path -LiteralPath $pidFile) { Remove-Item -LiteralPath $pidFile -Force }
  if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) { Write-Output ('porta ' + $Port + ': AINDA OCUPADA') } else { Write-Output ('porta ' + $Port + ': livre') }
}

function Start-Service {
  param([string]$Name, [hashtable]$EnvMap, [string]$Script)
  $outLog = Join-Path $tmp ('site-' + $Name + '.log')
  $errLog = Join-Path $tmp ('site-' + $Name + '.err.log')
  $cmdFile = Join-Path $tmp ('run-' + $Name + '.cmd')
  $lines = @('@echo off', ('cd /d "' + $proj + '"'))
  foreach ($k in @($EnvMap.Keys | Sort-Object)) { $lines += ('set "' + $k + '=' + $EnvMap[$k] + '"') }
  $lines += ('"' + $nodeExe + '" ' + $Script + ' > "' + $outLog + '" 2> "' + $errLog + '"')
  Set-Content -LiteralPath $cmdFile -Value $lines -Encoding ASCII
  $vbsFile = Join-Path $tmp ('run-' + $Name + '.vbs')
  $vbs = @(
    'Option Explicit',
    'Dim sh',
    'Set sh = CreateObject("WScript.Shell")',
    ('sh.CurrentDirectory = "' + $proj + '"'),
    ('sh.Run "cmd.exe /c ' + $cmdFile + '", 0, True')
  )
  Set-Content -LiteralPath $vbsFile -Value $vbs -Encoding ASCII
  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ('wscript.exe //B "' + $vbsFile + '"'); CurrentDirectory = $proj }
  if ($r.ReturnValue -ne 0) { Write-Host ($Name + ': FALHA Win32_Process.Create ReturnValue=' + $r.ReturnValue); return 0 }
  Write-Host ($Name + ': criado via WMI (wscript oculto), wrapper PID=' + $r.ProcessId)
  return [int]$r.ProcessId
}

function Invoke-Start {
  Invoke-Shutdown
  $t0 = Get-Date
  $saved = @{}
  $p = Start-Service -Name 'server' -EnvMap $envServer -Script 'server.js'
  if ($p) { $saved['server'] = $p }
  Start-Sleep -Seconds 2
  $p = Start-Service -Name 'bridge' -EnvMap $envBridge -Script 'bridge.js'
  if ($p) { $saved['bridge'] = $p }
  if ($saved.Count) {
    Set-Content -LiteralPath $pidFile -Value ($saved.GetEnumerator() | ForEach-Object { $_.Key + ' ' + $_.Value }) -Encoding ASCII
  }
  $ok = $false
  $deadline = (Get-Date).AddSeconds(10)
  while ((Get-Date) -lt $deadline) {
    try { $null = Invoke-RestMethod -Uri $apiUrl -TimeoutSec 3; $ok = $true; break } catch { Start-Sleep -Milliseconds 500 }
  }
  if ($ok) { Write-Output 'readiness server (HTTP): OK' } else { Write-Output 'readiness server (HTTP): FALHOU apos 10s' }
  $okB = $false
  $deadline = (Get-Date).AddSeconds(8)
  $bLog = Join-Path $tmp 'site-bridge.log'
  while ((Get-Date) -lt $deadline) {
    if ((Test-Path -LiteralPath $bLog) -and ((Get-Item -LiteralPath $bLog).LastWriteTime -ge $t0) -and (Select-String -LiteralPath $bLog -Pattern 'mapeando' -SimpleMatch -Quiet -ErrorAction SilentlyContinue)) { $okB = $true; break }
    Start-Sleep -Milliseconds 500
  }
  if ($okB) { Write-Output 'readiness bridge (log "mapeando"): OK' } else { Write-Output 'readiness bridge (log): FALHOU apos 8s' }
  try {
    $agents = Invoke-RestMethod -Uri $apiUrl -TimeoutSec 3
    Write-Output ('agentes: ' + @($agents).Count)
    foreach ($a in $agents) { Write-Output ($a.name + ' | ' + $a.status + ' | defId=' + $a.defId + ' auto=' + $a.auto) }
  } catch { Write-Output ('api FAILED: ' + $_.Exception.Message) }
  foreach ($f in @('site-server.log', 'site-server.err.log', 'site-bridge.log', 'site-bridge.err.log')) {
    $fp = Join-Path $tmp $f
    if (Test-Path -LiteralPath $fp) {
      Write-Output ('--- ' + $f + ' (tail 20) ---')
      Get-Content -LiteralPath $fp -Tail 20 -Encoding UTF8
    }
  }
}

function Invoke-Status {
  Write-Output ('--- status (porta ' + $Port + ') ---')
  $saved = Get-Pids
  foreach ($k in @('server', 'bridge')) {
    if ($saved.ContainsKey($k)) {
      $st = 'MORTO'
      if (Get-Process -Id $saved[$k] -ErrorAction SilentlyContinue) { $st = 'VIVO' }
      Write-Output ($k + ': PID salvo ' + $saved[$k] + ' - ' + $st)
    } else { Write-Output ($k + ': sem PID salvo') }
  }
  $l = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($l) { Write-Output ('listener ' + $Port + ' PID=' + $l.OwningProcess) } else { Write-Output ('porta ' + $Port + ': SEM listener') }
  try {
    $agents = Invoke-RestMethod -Uri $apiUrl -TimeoutSec 3
    Write-Output ('agentes (API): ' + @($agents).Count)
  } catch { Write-Output 'API fora do ar' }
}

switch ($Action) {
  'Start' { Invoke-Start }
  'Stop' { Invoke-Shutdown }
  'Status' { Invoke-Status }
}