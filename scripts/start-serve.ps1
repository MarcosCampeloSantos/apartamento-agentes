# start-serve.ps1 - runtime "opencode serve" ISOLADO do site (demanda chat-agentes,
# secao 3 do contrato congelado - ver docs/contrato-api.md).
#
# Uso:
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File <repo>\scripts\start-serve.ps1 [-Action Start|Stop|Status] [-ServePort N]
#
# O que faz (Action=Start, fluxo idempotente):
#   1. shutdown escopado a instancia anterior (PID salvo + listeners da porta);
#   2. runtime VENDORIZADO (demanda portabilidade-instancia, contrato sec. 3/4):
#      o exe sai de <site>\runtime\node_modules\opencode-ai\bin\opencode.exe (pin
#      canonico: <repo>\version.lock.json). NAO ha mais fallback silencioso para o
#      global da maquina (licao R1 do spike F0). Ausente/stale => bootstrap
#      automatico via scripts\install-runtime.ps1 (idempotente). Cadeia de
#      validacao de versao: version.lock.json -> package-lock.json resolvido ->
#      package.json do vendor -> exe --version -> /global/health.version.
#      Divergencia do pin => ERRO claro e o serve NAO sobe (AC2); a arvore
#      recem-sobra e derrubada se o health reportar versao divergente.
#   3. sync repo-first da config (demanda portabilidade-instancia, contrato sec. 6):
#        <repo>\config-site\agents\*.md     -> <site>\config\opencode\agents\
#        <repo>\config-site\opencode.jsonc  -> <site>\config\opencode\
#        <repo>\config-site\package*.json   -> <site>\config\opencode\ (se existirem)
#      Fallback TRANSITORIO (G3/AC8): se config-site\ faltar, usa o perfil global
#      do usuario (~\.config\opencode) com warning alto.
#      auth.json (ordem sec. 6): (1) mantem o ja existente em <site>\data\opencode;
#      (2) migra de <repo>\.opencode-site\data\opencode\auth.json; (3) copia do
#      perfil global (transitorio, warning); (4) ausente => warning (providers
#      remotos falham; basalt local nao exige segredo - S2b). Segredos NUNCA em repo.
#   3-bis. reaplicacao dos overrides de config (demanda config-agentes-modelos,
#      contrato sec. 5): data\agent-overrides.json por CIMA do que o item 3 copiou
#      - globalModel + agent.<id>.model no jsonc da instancia e corpo do prompt
#      nos agents\<id>.md (frontmatter byte-intacto). No-op silencioso sem arquivo
#      (ou inocuso); corrompido/falha => warning alto + start SEGUE; conteudo
#      jamais impresso. NAO toca AGENTS.md/settings.json.
#   4. spawn oculto via WMI Win32_Process.Create embrulhado em wscript.exe //B +
#      WScript.Shell.Run(cmd, 0, True) (padrao AGENTS.md - nunca deixar
#      Start-Process aberto entre chamadas). A arvore e:
#      wscript -> cmd.exe (envs XDG_* + "> serve.log 2> serve.err.log") -> opencode.exe;
#   5. readiness <= 15 s em http://127.0.0.1:PORT/global/health (500 ms de polling);
#   6. PID do wrapper salvo em .instance\serve.pid (porta default) ou
#      serve-<port>.pid (QA/instancias extras - nomes por porta evitam colisao).
#
# Envs:
#   OPENCODE_SITE_PORT  porta do serve (default 4096). O server.js le a MESMA env
#                       para saber contra quem falar. QA dry-testa com porta
#                       >= 3123 sem tocar o serve default (contrato secao 5).
#   SERVE_SITE_DIR      override do dir XDG do runtime (default: <repo>\.instance -
#                       contrato sec. 5/D5; mudou de .opencode-site na F2). QA usa um
#                       dir temp separado para nao partilhar runtime/config com a
#                       instancia do site.
#   OPENCODE_EXE_OVERRIDE  (somente testes/QA - contrato sec. 3.2) usa o exe informado
#                       em vez do vendor; a cadeia de validacao continua valendo.
#   OPENCODE_NO_BOOTSTRAP=1  (diagnostico) pula o bootstrap automatico do runtime;
#                       sem exe vendorizado o Start falha com instrucao clara.
#
# PS 5.1-compativel (arquivo ASCII de proposito: PS 5.1 le .ps1 sem BOM como
# ANSI). Tudo o que e runtime fica em .instance\ (ja no .gitignore):
# logs serve.log/serve.err.log, PID, config/data/state isolados. O .cmd/.vbs
# temporarios vao para Temp\opencode\ (mesmo padrao do start-site.ps1).
#
# Nota de seguranca: NUNCA commitar .instance\ (auth.json em data\opencode\ +
# runtime vendorizado ~341 MB). O .gitignore do repo ja exclui a pasta. A
# config SEM segredo vive versionada em config-site\ (repo-first, sec. 6).
# .opencode-site\ e o layout PRE-migracao: preservado INTACTO como rollback
# (nunca apagar; limpeza e decisao do usuario - contrato sec. 7/6).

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
# Guard anti-respingo dev->prod (2026-12-24): porta 4096 e da producao.
# Instancia dev/QA aborta ANTES do Invoke-Shutdown - nunca matar listeners
# do serve da prod (start-serve mataria todos os listeners da porta).
if ($PortNum -eq 4096) {
  $repoLeaf = Split-Path -Leaf $RepoDir
  if ($repoLeaf -ne 'apartamento-agentes') {
    Write-Output ('ERRO: porta 4096 reservada para a producao (repo=apartamento-agentes); repo atual=' + $RepoDir + ' - abortando sem tocar listeners.')
    exit 1
  }
}

# SERVE_SITE_DIR: override do dir XDG (QA usa temp isolado). Default: .instance
# (instancia autocontida - contrato sec. 5/D5; mudou de .opencode-site na F2).
$site = if ($env:SERVE_SITE_DIR) { $env:SERVE_SITE_DIR } else { Join-Path $RepoDir '.instance' }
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

$tmp = Join-Path $env:TEMP 'opencode'
if (-not (Test-Path -LiteralPath $tmp)) { New-Item -ItemType Directory -Path $tmp -Force | Out-Null }
$cmdFile = Join-Path $tmp ('run-serve-' + $PortNum + '.cmd')
$vbsFile = Join-Path $tmp ('run-serve-' + $PortNum + '.vbs')

# ---------- runtime vendorizado (contrato sec. 3/4 - portabilidade-instancia) ----------
# O exe NAO vem mais do global da maquina (sem fallback silencioso - licao R1 do
# spike F0): resolucao 100% em <site>\runtime, pin canonico <repo>\version.lock.json.
# $exe e preenchido por Ensure-Runtime (chamado no Invoke-Start, apos o shutdown).
$script:exe = ''
$script:pin = ''
$script:RuntimeOk = $false
$script:HealthMismatch = $false
$script:SyncOk = $false
$repoLockFile = Join-Path $RepoDir 'version.lock.json'
$runtimeDir = Join-Path $site 'runtime'
$vendorPkg = Join-Path $runtimeDir 'node_modules\opencode-ai\package.json'
$vendorLock = Join-Path $runtimeDir 'package-lock.json'
$vendorExe = Join-Path $runtimeDir 'node_modules\opencode-ai\bin\opencode.exe'
$installScript = Join-Path $PSScriptRoot 'install-runtime.ps1'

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

# ---------- pin/versao do runtime (cadeia de validacao do contrato sec. 4) ----------
# Ordem (mais barata primeiro): version.lock.json (pin) -> package-lock.json
# resolvido (REGEX; PS 5.1 ConvertFrom-Json quebra, spike achado (j)) ->
# node_modules\opencode-ai\package.json -> exe --version (~0.5 s; mkdir XDG de
# side-effect inocuo, ja contido em <site>\ pelo Invoke-Start) -> /global/health
# .version (na readiness). QUALQUER fonte disponivel divergente do pin => erro
# claro e o serve nao sobe (AC2).
function Get-PinFromRepoLock([string]$File) {
  if (-not (Test-Path -LiteralPath $File)) { return '' }
  try {
    $txt = Get-Content -LiteralPath $File -Raw -Encoding UTF8
    if ($txt -match '"opencode-ai"\s*:\s*"([0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.\-+]*)"') { return $Matches[1].Trim() }
  } catch { }
  return ''
}

function Read-FileVersion([string]$File) {
  if (-not (Test-Path -LiteralPath $File)) { return '' }
  try {
    $txt = Get-Content -LiteralPath $File -Raw -Encoding UTF8
    if ($txt -match '"version"\s*:\s*"([0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.\-+]*)"') { return $Matches[1].Trim() }
  } catch { }
  return ''
}

function Get-LockfileVersion([string]$File) {
  if (-not (Test-Path -LiteralPath $File)) { return '' }
  try {
    $txt = Get-Content -LiteralPath $File -Raw -Encoding UTF8
    if ($txt -match '"node_modules/opencode-ai"\s*:\s*\{[^{}]*?"version"\s*:\s*"([0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.\-+]*)"') { return $Matches[1].Trim() }
  } catch { }
  return ''
}

function Get-ExeVersion([string]$Exe) {
  if (-not (Test-Path -LiteralPath $Exe)) { return '' }
  try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $Exe
    $psi.Arguments = '--version'
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $p = [System.Diagnostics.Process]::Start($psi)
    if (-not $p.WaitForExit(10000)) { try { $p.Kill() } catch { }; return '' }
    $o = ''
    try { $o = $p.StandardOutput.ReadToEnd() } catch { }
    $o = ($o | Out-String).Trim()
    if ($o -match '([0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.\-+]*)') { return $Matches[1] }
    return $o
  } catch { return '' }
}

# Resolve o runtime vendorizado (ou override), valida contra o pin e preenche
# $script:exe; o veredito vai em $script:RuntimeOk - NAO no valor de retorno:
# a chamada e como instrucao isolada ('Ensure-Runtime') para o output visivel
# nao ser capturado como valor de condicao (armadana documentada no
# Invoke-Shutdown: array nao-vazio => sempre truthy). ERRO claro em falha.
# Bootstrap automatico: install-runtime.ps1 e idempotente - no-op em ~ms.
function Ensure-Runtime {
  $script:exe = ''
  $script:RuntimeOk = $false
  # (1) pin canonico do repo - vale para vendor E override (cadeia sec. 4).
  $script:pin = Get-PinFromRepoLock $repoLockFile
  if (-not $script:pin) {
    Write-Output ('ERRO: pin "opencode-ai" nao legivel em ' + $repoLockFile + ' (fonte canonica - contrato sec. 4)')
    return
  }
  # (2) OPENCODE_EXE_OVERRIDE: SOMENTE testes/QA (contrato sec. 3.2) - usa o exe
  #     informado em vez do vendor, mas a validacao contra o pin continua valendo.
  if ($env:OPENCODE_EXE_OVERRIDE) {
    if (-not (Test-Path -LiteralPath $env:OPENCODE_EXE_OVERRIDE)) {
      Write-Output ('ERRO: OPENCODE_EXE_OVERRIDE aponta para arquivo inexistente: ' + $env:OPENCODE_EXE_OVERRIDE)
      return
    }
    $script:exe = $env:OPENCODE_EXE_OVERRIDE
    $ov = Get-ExeVersion $script:exe
    if (-not $ov) {
      Write-Output ('ERRO: exe do OVERRIDE nao reportou versao legivel via --version: ' + $script:exe)
      return
    }
    if ($ov -ne $script:pin) {
      Write-Output ('ERRO: OPENCODE_EXE_OVERRIDE versiona ' + $ov + ' - diverge do pin opencode-ai@' + $script:pin + ' (AC2)')
      return
    }
    Write-Output ('exe: OVERRIDE (OPENCODE_EXE_OVERRIDE) = ' + $script:exe + ' (pin opencode-ai@' + $script:pin + ' validado)')
    $script:RuntimeOk = $true
    return
  }
  # (3) ausente/stale => bootstrap automatico. OPENCODE_NO_BOOTSTRAP=1 pula
  #     (diagnostico): a checagem de existencia adiante falha com instrucao clara.
  $vendVer = Read-FileVersion $vendorPkg
  $stale = (-not (Test-Path -LiteralPath $vendorExe)) -or ($vendVer -ne $script:pin)
  if ($stale) {
    if ($env:OPENCODE_NO_BOOTSTRAP -eq '1') {
      Write-Output 'runtime vendorizado ausente/stale e OPENCODE_NO_BOOTSTRAP=1 - pulando bootstrap (modo diagnostico)'
    } elseif (-not (Test-Path -LiteralPath $installScript)) {
      Write-Output ('ERRO: install-runtime.ps1 ausente em ' + $installScript)
      return
    } else {
      Write-Output 'runtime vendorizado ausente/stale - bootstrap automatico (install-runtime.ps1)...'
      # Subprocesso dedicado (-File): exit code NATIVO do SO cai diretamente em
      # $LASTEXITCODE. Chamar o .ps1 com '&' foi instavel no dry-run desta
      # demanda (probe F1: filho saiu com 1 e o pai leu o sentinela -1).
      & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installScript -SiteDir "$site"
      if ($LASTEXITCODE -ne 0) {
        Write-Output ('ERRO: bootstrap do runtime falhou (install-runtime.ps1 exit ' + $LASTEXITCODE + ')')
        return
      }
    }
  }
  if (-not (Test-Path -LiteralPath $vendorExe)) {
    Write-Output ('ERRO: opencode.exe vendorizado nao encontrado em ' + $vendorExe)
    Write-Output '      rode scripts\install-runtime.ps1 (bootstrap manual) e tente novamente.'
    return
  }
  $script:exe = $vendorExe
  # (4) cadeia de validacao contra o pin (re-le os arquivos APOS eventual bootstrap):
  #     qualquer fonte disponivel divergente => AC2 (nao sobe) + instrucao de correcao.
  $lockVer = Get-LockfileVersion $vendorLock
  $vendVer2 = Read-FileVersion $vendorPkg
  $mismatch = ''
  if ($lockVer -and ($lockVer -ne $script:pin)) { $mismatch = 'package-lock.json resolvido = ' + $lockVer }
  elseif ($vendVer2 -and ($vendVer2 -ne $script:pin)) { $mismatch = 'node_modules\opencode-ai\package.json = ' + $vendVer2 }
  if (-not $mismatch) {
    $exeVer = Get-ExeVersion $vendorExe
    if (-not $exeVer) { $mismatch = 'exe --version nao legivel (exe corrompido?)' }
    elseif ($exeVer -ne $script:pin) { $mismatch = 'exe --version = ' + $exeVer }
  }
  if ($mismatch) {
    Write-Output ('ERRO: runtime DIVERGE do pin opencode-ai@' + $script:pin + ' (' + $mismatch + ') - serve NAO sobe (AC2)')
    Write-Output '      rode scripts\install-runtime.ps1 para realinhar o vendor ao pin.'
    return
  }
  Write-Output ('exe: vendorizado = ' + $vendorExe + ' (pin opencode-ai@' + $script:pin + ' validado)')
  $script:RuntimeOk = $true
}

# ---------- sync config/defs (repo-first - contrato sec. 6, demanda portabilidade) ----------
# Fonte primaria: <repo>\config-site (versionada, SEM segredos - AC5). O perfil
# global do usuario (~\.config\opencode) e fallback TRANSITORIO apenas se
# config-site\ faltar, com warning alto (G3/AC8). auth.json segue a ordem da
# sec. 6 (nunca sobrescreve credencial ja existente em <site>\data\opencode\).
# O veredito vai em $script:SyncOk - NAO no valor de retorno: a chamada e como
# instrucao isolada no Invoke-Start (mesma armadana documentada no Invoke-
# Shutdown - output capturado em condicao tornaria a verificacao sempre truthy).
# Diagnosticos amigaveis vao por Write-Warning; ERRO por Write-Output.
function Sync-Config {
  $script:SyncOk = $false
  $siteCfg = Join-Path $RepoDir 'config-site'
  $legacyAuth = Join-Path $RepoDir '.opencode-site\data\opencode\auth.json'
  $srcAgents = Join-Path $env:USERPROFILE '.config\opencode\agents'
  $srcJsonc = Join-Path $env:USERPROFILE '.config\opencode\opencode.jsonc'
  $srcPkg = Join-Path $env:USERPROFILE '.config\opencode\package.json'
  $srcPkgLock = Join-Path $env:USERPROFILE '.config\opencode\package-lock.json'
  $srcAuth = Join-Path $env:USERPROFILE '.local\share\opencode\auth.json'

  foreach ($d in @($cfgDir, (Join-Path $cfgDir 'agents'), $dataDir, $stateDir)) {
    if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
  }

  if (Test-Path -LiteralPath $siteCfg) {
    # Repo-first (sec. 6/D4): config-site e a fonte; arquivo obrigatorio faltando
    # => ERRO claro (defeito do repo - sem fallback silencioso quando existe
    # config no repo). ATENCAO: Test-Path SEM -LiteralPath (curinga expande).
    $cfgAgents = Join-Path $siteCfg 'agents'
    if (-not (Test-Path (Join-Path $cfgAgents '*.md'))) {
      Write-Output ('ERRO: agents *.md ausentes em ' + $cfgAgents + ' - config-site e a fonte repo-first (contrato sec. 6).')
      return
    }
    $cfgJsonc = Join-Path $siteCfg 'opencode.jsonc'
    if (-not (Test-Path -LiteralPath $cfgJsonc)) {
      Write-Output ('ERRO: opencode.jsonc ausente em ' + $siteCfg + ' - config-site e a fonte repo-first (contrato sec. 6).')
      return
    }
    Copy-Item (Join-Path $cfgAgents '*.md') (Join-Path $cfgDir 'agents') -Force
    $nDefs = @(Get-ChildItem (Join-Path $cfgDir 'agents') -Filter *.md).Count
    Copy-Item $cfgJsonc (Join-Path $cfgDir 'opencode.jsonc') -Force
    # package*.json opcionais no config-site (plugin @opencode-ai/plugin; o serve
    # instala sozinho - comportamento anterior mantido, agora a partir do repo).
    foreach ($f in @((Join-Path $siteCfg 'package.json'), (Join-Path $siteCfg 'package-lock.json'))) {
      if (Test-Path -LiteralPath $f) { Copy-Item $f $cfgDir -Force }
    }
    Write-Warning ('sync repo-first: config-site -> ' + $cfgDir + ' (' + $nDefs + ' defs + opencode.jsonc)')
  } else {
    # Fallback transitorio (G3/AC8): perfil global quando config-site\ falta.
    Write-Warning 'WARNING (G3): config-site\ ausente do repo - fallback TRANSITORIO ao perfil global (contrato sec. 6). Commit o config-site para eliminar este fallback.'
    if (-not (Test-Path (Join-Path $srcAgents '*.md'))) {
      Write-Output ('ERRO: config-site\ ausente E defs nao encontradas em ' + $srcAgents + ' - sem fonte de config (contrato sec. 6).')
      return
    }
    Copy-Item (Join-Path $srcAgents '*.md') (Join-Path $cfgDir 'agents') -Force
    $nDefs = @(Get-ChildItem (Join-Path $cfgDir 'agents') -Filter *.md).Count
    Write-Warning ('sync agents (perfil global - transitorio): ' + $nDefs + ' defs -> ' + $cfgDir)
    if (-not (Test-Path -LiteralPath $srcJsonc)) {
      Write-Output ('ERRO: config-site\ ausente e opencode.jsonc nao encontrado em ' + $srcJsonc + '.')
      return
    }
    Copy-Item $srcJsonc (Join-Path $cfgDir 'opencode.jsonc') -Force
    foreach ($f in @($srcPkg, $srcPkgLock)) {
      if (Test-Path -LiteralPath $f) { Copy-Item $f $cfgDir -Force }
      else { Write-Warning ((Split-Path -Leaf $f) + ' ausente na origem (seguindo sem ele)') }
    }
  }

  # auth.json - ordem do contrato sec. 6. O conteudo NUNCA e impresso (apenas
  # presenca/tamanho) - segredos ficam 100% em <site>\data\opencode\ (D4/AC5).
  $dstAuth = Join-Path $dataDir 'auth.json'
  if (Test-Path -LiteralPath $dstAuth) {
    Write-Warning ('auth.json: mantendo o ja existente na instancia (' + (Get-Item -LiteralPath $dstAuth).Length + ' bytes) - ordem sec. 6/1')
  } elseif (Test-Path -LiteralPath $legacyAuth) {
    Copy-Item $legacyAuth $dstAuth -Force
    Write-Warning ('auth.json: migrado de .opencode-site (' + (Get-Item -LiteralPath $dstAuth).Length + ' bytes) - ordem sec. 6/2')
  } elseif (Test-Path -LiteralPath $srcAuth) {
    Copy-Item $srcAuth $dstAuth -Force
    Write-Warning ('auth.json: copiado do perfil global (' + (Get-Item -LiteralPath $dstAuth).Length + ' bytes) - TRANSITORIO (ordem sec. 6/3)')
  } else {
    Write-Warning 'auth.json ausente (ordem sec. 6/4): chamadas de providers remotos falharao; basalt local nao exige segredo (S2b).'
  }
  $script:SyncOk = $true
}

# ---------- reaplicacao de overrides (demanda config-agentes-modelos, contrato sec. 5) ----------
# Passo IRMAO do Sync-Config: reapplica data\agent-overrides.json POR CIMA do que
# o Sync acabou de copiar de config-site\ (runtime so le config no spawn do .cmd,
# por isso a chamada em Invoke-Start e ANTES da montagem/spawn). Resolve o arquivo
# pela MESMA env/default do BE: AGENTS_OVERRIDES_FILE (trim) ou
# <repo>\data\agent-overrides.json.
#   (a) globalModel + agents.<id>.model (somente STRINGS nao-vazias) no jsonc da
#       instancia - logica cirurgica: chave ausente NO ARQUIVO = SEM override => o
#       valor versionado (recem-copiado pelo Sync) PERMANECE. globalModel:null no
#       data e ambiguo por shape ("nunca definido" vs "limpo no PUT") e o BE
#       (loadAgentOverrides) trata nao-string como ausencia (EB14) - por isso null
#       NAO apaga o model versionado no start.
#   (b) agents.<id>.prompt (string; "" vale = corpo vazio) no corpo de
#       agents\<id>.md - frontmatter VERBATIM (espelho do frontmatterRaw de
#       agent-defs.js: 1a linha '---', 2o '---' fecha; fmRaw vai ate o FIM DA
#       LINHA do fechador, inclui \r de CRLF; corpo resultante = fmRaw + '\n' +
#       prompt verbatim - o BE ja grava o prompt normalizado em data\). Cadeia de
#       fonte do frontmatter: [alvo da instancia, config-site\agents\<id>.md] -
#       apos o Sync o alvo e a copia limpa do versionado.
# No-op limpo: arquivo AUSENTE => silencio total; presente mas inocuso (nenhuma
# entrada efetiva) => zero escrita, zero ruido. Corrompido/falha parcial =>
# WARNING alto e o start SEGUE (SyncOk inalterado - nunca bloqueia o spawn; vale o
# estado versionado recem-sincronizado). Conteudo (prompt/modelo) JAMAIS impresso
# - apenas ids/caminhos/motivos. Escreve via .tmp + Move (mesmo padrao do BE) em
# UTF8 SEM BOM.
function Get-AgentFmRaw([string]$Txt) {
  # Espelho PS 5.1 do frontmatterRaw (agent-defs.js): fmRaw = substring do inicio
  # ate o FIM DA LINHA do '---' fechador (SEM o EOL; inclui \r de CRLF). Malformado
  # (1a linha != '---' ou sem par) => $null. O Trim() do .NET remove tambem o BOM
  # (\uFEFF) da 1a linha - mesmo efeito do trim() do JS (probe empirico PS 5.1).
  $lines = [regex]::Split($Txt, "\r?\n")
  if ($lines.Count -lt 1 -or $lines[0].Trim() -ne '---') { return $null }
  $end = -1
  for ($i = 1; $i -lt $lines.Count; $i++) {
    if ($lines[$i].Trim() -eq '---') { $end = $i; break }
  }
  if ($end -lt 0) { return $null }
  $off = 0
  for ($i = 0; $i -lt $end; $i++) {
    $off += $lines[$i].Length
    $nl = $Txt.IndexOf("`n", $off)
    if ($nl -lt 0) { $off = $Txt.Length } else { $off = $nl + 1 }
  }
  $lineEnd = $Txt.IndexOf("`n", $off)
  if ($lineEnd -lt 0) { $lineEnd = $Txt.Length }
  return $Txt.Substring(0, $lineEnd)
}

function Apply-Agent-Overrides {
  $ovFile = ([string]$env:AGENTS_OVERRIDES_FILE).Trim()
  if (-not $ovFile) { $ovFile = Join-Path $RepoDir 'data\agent-overrides.json' }
  if (-not (Test-Path -LiteralPath $ovFile)) { return } # ausente == zero overrides (silencio)

  # Leitura + parse. Corrompido => WARNING alto e retorno (start SEGUE - contrato
  # sec. 5). O conteudo do arquivo NUNCA e impresso (apenas o caminho + motivo).
  $ov = $null
  try {
    $raw = [System.Text.Encoding]::UTF8.GetString([System.IO.File]::ReadAllBytes($ovFile))
    $ov = $raw | ConvertFrom-Json
  } catch {
    Write-Warning ('WARNING: agent-overrides.json CORROMPIDO (' + $ovFile + ') - overrides IGNORADOS; start segue com o estado versionado de config-site\. Motivo: ' + $_.Exception.Message)
    return
  }
  if (-not $ov -or $ov -isnot [System.Management.Automation.PSCustomObject]) {
    Write-Warning ('WARNING: agent-overrides.json com shape inesperado (' + $ovFile + ') - overrides IGNORADOS; start segue.')
    return
  }

  # Estado efetivo (mesma tolerancia do loadAgentOverrides do BE: espelha valores
  # do disco, nao rejeita; globalModel nao-string = SEM override - EB14).
  $gm = $null
  if ($ov.PSObject.Properties['globalModel'] -and $ov.globalModel -is [string] -and $ov.globalModel.Length -gt 0) { $gm = $ov.globalModel }
  $agents = @{}
  if ($ov.PSObject.Properties['agents'] -and $ov.agents -is [System.Management.Automation.PSCustomObject]) {
    foreach ($p in @($ov.agents.PSObject.Properties)) {
      $entry = $p.Value
      if (-not $entry -or $entry -isnot [System.Management.Automation.PSCustomObject]) { continue }
      $model = $null; $prompt = $null
      if ($entry.PSObject.Properties['model'] -and $entry.model -is [string] -and $entry.model.Length -gt 0) { $model = $entry.model }
      if ($entry.PSObject.Properties['prompt'] -and $entry.prompt -is [string]) { $prompt = $entry.prompt } # "" vale (corpo vazio)
      if ($null -ne $model -or $null -ne $prompt) { $agents[[string]$p.Name] = @{ Model = $model; Prompt = $prompt } }
    }
  }
  if (-not $gm -and $agents.Count -eq 0) { return } # inocuso: zero escrita, zero ruido

  # Guarda anti-travessia de ids (o arquivo e escrito pelo BE sob a whitelist do
  # scanDefs, mas o start nao depende disso para path-safety).
  $idOk = '^[a-z0-9-]+$'

  # (a) jsonc da instancia: globalModel (top-level model) + agent.<id>.model.
  $needJsonc = [bool]$gm
  foreach ($k in $agents.Keys) { if ($agents[$k].Model) { $needJsonc = $true; break } }
  if ($needJsonc) {
    $jsonFile = Join-Path $cfgDir 'opencode.jsonc'
    $json = $null
    if (-not (Test-Path -LiteralPath $jsonFile)) {
      Write-Warning ('WARNING: opencode.jsonc da instancia ausente (' + $jsonFile + ') - modelos NAO reaplicados; start segue.')
    } else {
      try {
        $jtxt = [System.Text.Encoding]::UTF8.GetString([System.IO.File]::ReadAllBytes($jsonFile))
        if ($jtxt.Length -gt 0 -and $jtxt[0] -eq [char]0xFEFF) { $jtxt = $jtxt.Substring(1) }
        $json = $jtxt | ConvertFrom-Json
        if (-not $json -or $json -isnot [System.Management.Automation.PSCustomObject]) {
          $json = $null
          throw 'shape inesperado (nao-objeto)'
        }
      } catch {
        $json = $null
        Write-Warning ('WARNING: opencode.jsonc da instancia ILEGIVEL (' + $jsonFile + ') - modelos NAO reaplicados; start segue com o estado versionado. Motivo: ' + $_.Exception.Message)
      }
    }
    if ($json) {
      # Snapshot das chaves top-level FORA do escopo (assercao de integridade -
      # mirror BE: chaves intocadas permanecem identicas apos a gravacao).
      $outScope = @($json.PSObject.Properties.Name | Where-Object { $_ -ne 'model' -and $_ -ne 'agent' })
      $tmp = $null
      try {
        if ($gm) { $json | Add-Member -NotePropertyName 'model' -NotePropertyValue $gm -Force }
        foreach ($id in (@($agents.Keys) | Sort-Object)) {
          $m = $agents[$id].Model
          if (-not $m) { continue }
          if ($id -notmatch $idOk) {
            Write-Warning ('WARNING: id de override fora do padrao [a-z0-9-] - modelo de "' + $id + '" NAO reaplicado no jsonc; start segue.')
            continue
          }
          if (-not $json.PSObject.Properties['agent']) {
            $json | Add-Member -NotePropertyName 'agent' -NotePropertyValue ([pscustomobject]@{}) -Force
          }
          if (-not $json.agent.PSObject.Properties[$id]) {
            $json.agent | Add-Member -NotePropertyName $id -NotePropertyValue ([pscustomobject]@{}) -Force
          }
          $agentObj = $json.agent.PSObject.Properties[$id].Value
          if (-not $agentObj -or $agentObj -isnot [System.Management.Automation.PSCustomObject]) {
            $agentObj = [pscustomobject]@{}
            $json.agent | Add-Member -NotePropertyName $id -NotePropertyValue $agentObj -Force
          }
          $agentObj | Add-Member -NotePropertyName 'model' -NotePropertyValue $m -Force
        }
        $ser = $json | ConvertTo-Json -Depth 32
        # Assercoes ANTES de gravar (mirror BE): re-parse + fora do escopo intacto.
        $chk = $ser | ConvertFrom-Json
        $lost = @($outScope | Where-Object { -not $chk.PSObject.Properties[$_] })
        if ($lost.Count -gt 0) { throw ('chaves fora do escopo sumiram no re-parse: ' + ($lost -join ', ')) }
        if ($gm -and -not ($chk.PSObject.Properties['model'] -and $chk.model -ceq $gm)) { throw 'globalModel nao refletido no re-parse' }
        $tmp = $jsonFile + '.tmp'
        [System.IO.File]::WriteAllText($tmp, ($ser + "`n"), (New-Object System.Text.UTF8Encoding($false)))
        Move-Item -LiteralPath $tmp -Destination $jsonFile -Force
        $tmp = $null
        Write-Warning ('reaplicado(s) override(s) de MODELO no jsonc da instancia (' + $cfgDir + ')')
      } catch {
        Write-Warning ('WARNING: jsonc da instancia NAO regravado com os overrides de modelo (' + $_.Exception.Message + ') - start segue com o estado versionado.')
        if ($tmp -and (Test-Path -LiteralPath $tmp)) { try { Remove-Item -LiteralPath $tmp -Force } catch { } }
      }
    }
  }

  # (b) md dos agentes: corpo do prompt substituido, frontmatter VERBATIM (D4).
  foreach ($id in (@($agents.Keys) | Sort-Object)) {
    $prompt = $agents[$id].Prompt
    if ($null -eq $prompt) { continue } # sem prompt de override => md intocado
    if ($id -notmatch $idOk) {
      Write-Warning ('WARNING: id de override fora do padrao [a-z0-9-] - prompt de "' + $id + '" NAO reaplicado; start segue.')
      continue
    }
    $agentsDir = Join-Path $cfgDir 'agents'
    $target = Join-Path $agentsDir ($id + '.md')
    $csFile = Join-Path (Join-Path $RepoDir 'config-site\agents') ($id + '.md')
    $fm = $null
    foreach ($cand in @($target, $csFile)) {
      if (-not (Test-Path -LiteralPath $cand)) { continue }
      try {
        $txt = [System.Text.Encoding]::UTF8.GetString([System.IO.File]::ReadAllBytes($cand))
        $fm = Get-AgentFmRaw $txt
        if ($fm) { break }
      } catch { $fm = $null }
    }
    if (-not $fm) {
      Write-Warning ('WARNING: frontmatter de ' + $id + '.md indisponivel (alvo/config-site) - prompt NAO reaplicado; start segue.')
      continue
    }
    # Espelho do normalizePromptBody do BE: CRLF->LF; UM UNICO \n no final (corpo
    # vazio => SEM \n). O data\ escrito pelo BE ja vem normalizado - repetir e
    # idempotente (paridade estrita tambem p/ dados gravados a mao).
    $p = $prompt.Replace("`r`n", "`n")
    while ($p.EndsWith("`n")) { $p = $p.Substring(0, $p.Length - 1) }
    if ($p.Length -gt 0) { $p = $p + "`n" }
    $tmp = $target + '.tmp'
    try {
      if (-not (Test-Path -LiteralPath $agentsDir)) { New-Item -ItemType Directory -Path $agentsDir -Force | Out-Null }
      [System.IO.File]::WriteAllText($tmp, ($fm + "`n" + $p), (New-Object System.Text.UTF8Encoding($false)))
      Move-Item -LiteralPath $tmp -Destination $target -Force
    } catch {
      Write-Warning ('WARNING: prompt de ' + $id + ' NAO reaplicado no md (' + $_.Exception.Message + ') - original preservado; start segue.')
      try { if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force } } catch { }
    }
  }
}

# ---------- readiness ----------
function Wait-ServeReady([int]$TimeoutSec = 15) {
  $url = 'http://127.0.0.1:' + $PortNum + '/global/health'
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    try {
      $r = Invoke-RestMethod -Uri $url -TimeoutSec 2
      if ($null -ne $r) {
        # cadeia sec. 4 (ultimo passo): o health reporta a versao do server - se
        # divergir do pin, o serve NAO deve subir (AC2). O Invoke-Start derruba
        # a arvore recem-sobra quando esta flag fica armada.
        if ($script:pin -and $r.PSObject.Properties['version'] -and $r.version) {
          $hv = [string]$r.version
          if ($hv -ne [string]$script:pin) {
            # Write-Warning (nao Output): a funcao e chamada em condicao - output
            # capturado tornaria a condicao truthy e mascararia a falha (AC2).
            Write-Warning ('ERRO: /global/health reporta version=' + $hv + ' - diverge do pin opencode-ai@' + $script:pin)
            $script:HealthMismatch = $true
            return $false
          }
        }
        return $true
      }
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

  # XDG contido ANTES do bootstrap/validacao: side-effects de mkdir do exe
  # --version (spike achado (j)) ficam em <site>\, nao no perfil global do usuario.
  foreach ($d in @((Join-Path $site 'config'), (Join-Path $site 'data'), (Join-Path $site 'state'))) {
    if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
  }
  $env:XDG_CONFIG_HOME = Join-Path $site 'config'
  $env:XDG_DATA_HOME = Join-Path $site 'data'
  $env:XDG_STATE_HOME = Join-Path $site 'state'

  # runtime vendorizado + validacao de versao (contrato sec. 3/4; AC2 na cadeia).
  # CHAMADA COMO INSTRUCAO ISOLADA: dentro de 'if (-not (Ensure-Runtime))' o
  # output seria capturado como valor da condicao (armadana do Invoke-Shutdown).
  Ensure-Runtime
  if (-not $script:RuntimeOk) { exit 1 }

  # CHAMADA COMO INSTRUCAO ISOLADA (mesma armadana do Ensure-Runtime): dentro
  # de 'if (-not (Sync-Config))' o output seria capturado como valor da condicao.
  Sync-Config
  if (-not $script:SyncOk) { exit 1 }

  # CHAMADA COMO INSTRUCAO ISOLADA (convencao das tres funcoes acima): reapplica
  # data\agent-overrides.json POR CIMA do que o Sync copiou (contrato sec. 5 -
  # demanda config-agentes-modelos). NUNCA bloqueia o start: corrompido/falha =>
  # warning alto e SEGUE (SyncOk ja checado; o estado versionado vale).
  Apply-Agent-Overrides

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
    if ($script:HealthMismatch) {
      # AC2: versao divergente => derruba a arvore recem-sobra (porta escopada) e sai.
      Write-Output 'versao divergente do pin - derrubando a instancia recem-sobra (AC2)'
      Invoke-Shutdown | Out-Null
    } else {
      Write-Output ('readiness serve: FALHOU apos 15s - porta ' + $PortNum)
    }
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