# start-serve.ps1 - runtime "opencode serve" ISOLADO do site (demanda chat-agentes,
# secao 3 do contrato congelado - ver docs/contrato-api.md).
#
# Uso:
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File <repo>\scripts\start-serve.ps1 [-Action Start|Stop|Status] [-ServePort N]
#
# O que faz (Action=Start, fluxo idempotente):
#   1. sync das defs/config do usuario global para o runtime isolado:
#        %USERPROFILE%\.config\opencode\agents\*.md  -> .opencode-site\config\opencode\agents\
#        %USERPROFILE%\.config\opencode\opencode.jsonc -> .opencode-site\config\opencode\
#        %USERPROFILE%\.config\opencode\package*.json  -> .opencode-site\config\opencode\
#        %USERPROFILE%\.local\share\opencode\auth.json -> .opencode-site\data\opencode\auth.json
#      (layout EXATO validado empiricamente nos probes da demanda - impl-probe3/4/5).
#   2. shutdown escopado a instancia anterior (PID salvo + listeners da porta);
#   3. spawn oculto via WMI Win32_Process.Create embrulhado em wscript.exe //B +
#      WScript.Shell.Run(cmd, 0, True) (padrao AGENTS.md - nunca deixar
#      Start-Process aberto entre chamadas). A arvore e:
#      wscript -> cmd.exe (envs XDG_* + "> serve.log 2> serve.err.log") -> opencode.exe;
#   4. readiness <= 15 s em http://127.0.0.1:PORT/global/health (500 ms de polling);
#   5. PID do wrapper salvo em .opencode-site\serve.pid (porta default) ou
#      serve-<port>.pid (QA/instancias extras - nomes por porta evitam colisao).
#
# Envs:
#   OPENCODE_SITE_PORT  porta do serve (default 4096). O server.js le a MESMA env
#                       para saber contra quem falar. QA dry-testa com porta
#                       >= 3123 sem tocar o serve default (contrato secao 5).
#   SERVE_SITE_DIR      override do dir XDG do runtime (default: <repo>\.opencode-site).
#                       QA usa um dir temp separado para nao partilhar runtime/config
#                       com a instancia do site.
#
# PS 5.1-compativel (arquivo ASCII de proposito: PS 5.1 le .ps1 sem BOM como
# ANSI). Tudo o que e runtime fica em .opencode-site\ (ja no .gitignore):
# logs serve.log/serve.err.log, PID, config/data/state isolados. O .cmd/.vbs
# temporarios vao para Temp\opencode\ (mesmo padrao do start-site.ps1).
#
# Nota de seguranca: NUNCA commitar .opencode-site\ (auth.json + jsonc com
# apiKey inline). O .gitignore do repo ja exclui a pasta.

param(
  [ValidateSet('Start', 'Stop', 'Status')]
  [string]$Action = 'Start',
  [string]$ServePort = ''
)

$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

# ---------- defaults / validacao ----------
if (-not $ServePort) { $ServePort = [string]$env:OPENCODE_SITE_PORT }
if (-not $ServePort) { $ServePort = '4096' }
$PortNum = 0
if (-not [int]::TryParse($ServePort, [ref]$PortNum) -or $PortNum -lt 1 -or $PortNum -gt 65535) {
  Write-Output ('ERRO: OPENCODE_SITE_PORT invalido: ' + $ServePort)
  exit 1
}
$RepoDir = Split-Path -Parent $PSScriptRoot
try { $RepoDir = [System.IO.Path]::GetFullPath($RepoDir) } catch {
  Write-Output ('ERRO: repo dir invalido: ' + $RepoDir)
  exit 1
}

# SERVE_SITE_DIR: override do dir XDG (QA usa temp isolado). Default: <repo>\.opencode-site.
$site = if ($env:SERVE_SITE_DIR) { $env:SERVE_SITE_DIR } else { Join-Path $RepoDir '.opencode-site' }
try { $site = [System.IO.Path]::GetFullPath($site) } catch {
  Write-Output ('ERRO: SERVE_SITE_DIR invalido: ' + $site)
  exit 1
}
$cfgDir = Join-Path $site 'config\opencode'
$dataDir = Join-Path $site 'data\opencode'
$stateDir = Join-Path $site 'state'
$outLog = Join-Path $site 'serve.log'
$errLog = Join-Path $site 'serve.err.log'
# PID salvo: nome por porta (default = serve.pid, como diz o contrato).
if ($PortNum -eq 4096) { $pidFile = Join-Path $site 'serve.pid' } else { $pidFile = Join-Path $site ('serve-' + $PortNum + '.pid') }

$tmp = 'C:\Users\marco\AppData\Local\Temp\opencode'
if (-not (Test-Path -LiteralPath $tmp)) { New-Item -ItemType Directory -Path $tmp -Force | Out-Null }
$cmdFile = Join-Path $tmp ('run-serve-' + $PortNum + '.cmd')
$vbsFile = Join-Path $tmp ('run-serve-' + $PortNum + '.vbs')

# opencode.exe: caminho fixo da maquina (nvm4w global = pin do contrato); fallback no PATH.
$exe = 'C:\nvm4w\nodejs\node_modules\opencode-ai\bin\opencode.exe'
if (-not (Test-Path -LiteralPath $exe)) {
  $oc = Get-Command opencode.exe -ErrorAction SilentlyContinue
  if ($oc) { $exe = $oc.Source } else {
    Write-Output 'ERRO: opencode.exe nao encontrado (nem no caminho fixo nem no PATH)'
    exit 1
  }
}

# ---------- helpers ----------
function Get-SavedPid {
  if (Test-Path -LiteralPath $pidFile) {
    $txt = (Get-Content -LiteralPath $pidFile -Encoding ASCII -Raw)
    if ($txt -match '(\d+)') { return [int]$Matches[1] }
  }
  return 0
}

function Kill-Tree([int]$Id) {
  if (-not (Get-Process -Id $Id -ErrorAction SilentlyContinue)) { return }
  & taskkill.exe /PID $Id /T /F 2>&1 | Out-Null
}

function Get-PortListeners {
  Get-NetTCPConnection -LocalPort $PortNum -State Listen -ErrorAction SilentlyContinue |
    Select-Object -ExpandProperty OwningProcess -Unique
}

# Shutdown ESCOPOADO a esta porta/instancia (licao do incidente drawer-chat e dos
# probes: nunca matar o que nao e nosso - producao 3000, qwen4 8080 e o serve
# default intocados quando a porta e outra):
#   1. PID wrapper salvo (arquivo serve*.pid);
#   2. listeners vivos da porta (taskkill /T pega opocode + filhos MCP/herdados).
# Entradas de porta com PID MORTO (socket zumbi herdado - visto nos probes) nao
# sao eliminaveis de fora: reportamos e quem chama decide (trocar de porta).
# DIAGNOSTICOS usam Write-Warning: dentro de 'if (-not (Invoke-Shutdown))' o
# stream de output seria capturado pela condicao (array nao-vazio => sempre
# "truthy") e o guard de falha nunca dispararia. So o booleano volta por aqui.
function Invoke-Shutdown {
  Write-Warning ('shutdown serve (porta ' + $PortNum + ')')
  $saved = Get-SavedPid
  if ($saved) { Kill-Tree $saved }
  Get-PortListeners | ForEach-Object { Kill-Tree ([int]$_) }
  Start-Sleep -Milliseconds 400
  if (Test-Path -LiteralPath $pidFile) { Remove-Item -LiteralPath $pidFile -Force }
  $still = @(Get-PortListeners)
  if ($still.Count) {
    Write-Warning ('porta ' + $PortNum + ': AINDA OCUPADA (PID ' + ($still -join ', ') + ' - dono morto/zumbi?)')
    return $false
  }
  Write-Warning ('porta ' + $PortNum + ': livre')
  return $true
}

# ---------- sync config/defs (fonte: perfil global do usuario) ----------
function Sync-Config {
  $srcAgents = Join-Path $env:USERPROFILE '.config\opencode\agents'
  $srcJsonc = Join-Path $env:USERPROFILE '.config\opencode\opencode.jsonc'
  $srcPkg = Join-Path $env:USERPROFILE '.config\opencode\package.json'
  $srcPkgLock = Join-Path $env:USERPROFILE '.config\opencode\package-lock.json'
  $srcAuth = Join-Path $env:USERPROFILE '.local\share\opencode\auth.json'

  foreach ($d in @($cfgDir, (Join-Path $cfgDir 'agents'), $dataDir, $stateDir)) {
    if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
  }

  # defs dos agentes do site (obrigatorias: sem elas o /agent so lista os
  # built-ins e o POST de mensagem cai em 500 UnknownError - medido no teste).
  # ATENCAO: Test-Path SEM -LiteralPath (curinga precisa expandir) e os
  # diagnosticos vao por Write-Warning (output capturado pelo 'if' na chamada
  # tornaria a condicao sempre truthy - ver nota do Invoke-Shutdown).
  if (-not (Test-Path (Join-Path $srcAgents '*.md'))) {
    Write-Warning ('defs nao encontradas em ' + $srcAgents)
    return $false
  }
  Copy-Item (Join-Path $srcAgents '*.md') (Join-Path $cfgDir 'agents') -Force
  $nDefs = @(Get-ChildItem (Join-Path $cfgDir 'agents') -Filter *.md).Count
  Write-Warning ('sync agents: ' + $nDefs + ' defs -> ' + $cfgDir)

  # opencode.jsonc (obrigatoria: providers/modelo/agents config).
  if (-not (Test-Path -LiteralPath $srcJsonc)) {
    Write-Warning ('opencode.jsonc nao encontrado em ' + $srcJsonc)
    return $false
  }
  Copy-Item $srcJsonc (Join-Path $cfgDir 'opencode.jsonc') -Force

  # package*.json (opcionais: plugin @opencode-ai/plugin; serve instala sozinho).
  foreach ($f in @($srcPkg, $srcPkgLock)) {
    if (Test-Path -LiteralPath $f) {
      Copy-Item $f $cfgDir -Force
    } else {
      Write-Warning ((Split-Path -Leaf $f) + ' ausente na origem (seguindo sem ele)')
    }
  }

  # auth.json (credenciais; SEM ele o serve sobe mas chamadas de modelo falham).
  if (Test-Path -LiteralPath $srcAuth) {
    Copy-Item $srcAuth $dataDir -Force
    Write-Warning 'sync auth.json: ok (credenciais presente)'
  } else {
    Write-Warning 'auth.json ausente - chamadas de modelo podem falhar'
  }
  return $true
}

# ---------- readiness ----------
function Wait-ServeReady([int]$TimeoutSec = 15) {
  $url = 'http://127.0.0.1:' + $PortNum + '/global/health'
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    try {
      $r = Invoke-RestMethod -Uri $url -TimeoutSec 2
      if ($r.ok -eq $true -or $null -ne $r) { return $true }
    } catch { }
    Start-Sleep -Milliseconds 500
  }
  return $false
}

function Show-ErrTail {
  if (Test-Path -LiteralPath $errLog) {
    Write-Output '--- serve.err.log (tail 15) ---'
    Get-Content -LiteralPath $errLog -Tail 15 -Encoding UTF8
  }
}

# ---------- acoes ----------
function Invoke-Start {
  # porta ja atendida por NOS (pidfile vivo) => idempotente: nada a fazer.
  $saved = Get-SavedPid
  if ($saved -and (Get-Process -Id $saved -ErrorAction SilentlyContinue)) {
    Write-Output ('serve ja em execucao (wrapper PID=' + $saved + ', porta ' + $PortNum + ')')
    return
  }
  if (-not (Invoke-Shutdown)) {
    Show-ErrTail
    exit 1
  }
  if (-not (Sync-Config)) { exit 1 }

  # .cmd: cd no repo + envs XDG isoladas + serve com logs ao lado do runtime.
  $lines = @(
    '@echo off',
    ('cd /d "' + $RepoDir + '"'),
    ('set "XDG_CONFIG_HOME=' + $site + '\config"'),
    ('set "XDG_DATA_HOME=' + $site + '\data"'),
    ('set "XDG_STATE_HOME=' + $site + '\state"'),
    ('"' + $exe + '" serve --port ' + $PortNum + ' --hostname 127.0.0.1 > "' + $outLog + '" 2> "' + $errLog + '"')
  )
  Set-Content -LiteralPath $cmdFile -Value $lines -Encoding ASCII
  $vbs = @(
    'Option Explicit',
    'Dim sh',
    'Set sh = CreateObject("WScript.Shell")',
    ('sh.CurrentDirectory = "' + $RepoDir + '"'),
    ('sh.Run "cmd.exe /c ' + $cmdFile + '", 0, True')
  )
  Set-Content -LiteralPath $vbsFile -Value $vbs -Encoding ASCII

  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = ('wscript.exe //B "' + $vbsFile + '"')
    CurrentDirectory = $RepoDir
  }
  if ($r.ReturnValue -ne 0) {
    Write-Output ('ERRO: Win32_Process.Create ReturnValue=' + $r.ReturnValue)
    exit 1
  }
  $wrapperPid = [int]$r.ProcessId
  Set-Content -LiteralPath $pidFile -Value ([string]$wrapperPid) -Encoding ASCII
  Write-Output ('serve: spawnado via WMI (wscript oculto), wrapper PID=' + $wrapperPid)

  if (Wait-ServeReady 15) {
    Write-Output ('readiness serve (HTTP /global/health): OK - porta ' + $PortNum)
  } else {
    Write-Output ('readiness serve: FALHOU apos 15s - porta ' + $PortNum)
    Show-ErrTail
    exit 1
  }

  # status final.
  $l = Get-NetTCPConnection -LocalPort $PortNum -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($l) { Write-Output ('listener ' + $PortNum + ' PID=' + $l.OwningProcess) } else { Write-Output ('porta ' + $PortNum + ': SEM listener (verificar)') }
  try {
    $ag = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $PortNum + '/agent') -TimeoutSec 3
    Write-Output ('agentes via /agent: ' + @($ag).Count)
  } catch { Write-Output ('agentes: falha ao consultar /agent (' + $_.Exception.Message + ')') }
}

function Invoke-Stop {
  $saved = Get-SavedPid
  if (-not $saved -and -not @(Get-PortListeners)) {
    Write-Output ('serve: nada em execucao (porta ' + $PortNum + ')')
    return
  }
  Invoke-Shutdown | Out-Null
  if (Test-Path -LiteralPath $pidFile) { Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue }
}

function Invoke-Status {
  $saved = Get-SavedPid
  if ($saved) {
    if (Get-Process -Id $saved -ErrorAction SilentlyContinue) {
      Write-Output ('wrapper PID ' + $saved + ': VIVO')
    } else {
      Write-Output ('wrapper PID ' + $saved + ': MORTO (pidfile obsoleto)')
    }
  } else {
    Write-Output 'wrapper PID: sem pidfile'
  }
  $l = @(Get-PortListeners)
  if ($l.Count) { Write-Output ('listener porta ' + $PortNum + ': PID ' + ($l -join ', ')) }
  else { Write-Output ('listener porta ' + $PortNum + ': sem listener') }
  try {
    $h = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $PortNum + '/global/health') -TimeoutSec 3
    Write-Output ('health: OK')
  } catch { Write-Output 'health: FALHOU' }
  try {
    $ag = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $PortNum + '/agent') -TimeoutSec 3
    Write-Output ('agentes via /agent: ' + @($ag).Count)
  } catch { }
}

switch ($Action) {
  'Start' { Invoke-Start }
  'Stop' { Invoke-Stop }
  'Status' { Invoke-Status }
}