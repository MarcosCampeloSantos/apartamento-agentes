# install-runtime.ps1 - runtime "opencode" VENDORIZADO da instancia do site
# (demanda portabilidade-instancia, contrato sec. 3/4 - ver docs/contrato-api.md).
#
# Uso:
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File <repo>\scripts\install-runtime.ps1 [-SiteDir <dir>]
#
# O que faz (idempotente):
#   1. le o pin CANONICO de <repo>\version.lock.json ("opencode-ai": "X.Y.Z");
#   2. se <site>\runtime ja contem node_modules\opencode-ai na versao do pin e
#      o package-lock.json resolvido nao diverge => no-op rapido (~ms);
#   3. senao: npm install opencode-ai@<pin> --prefix <site>\runtime
#      (com cache local ~5-7 s; sem cache exige rede UMA unica vez - contrato sec. 10);
#   4. pos-install: valida exe presente + package.json/lockfile == pin +
#      exe --version == pin (falha com mensagem clara em qualquer divergencia).
#
# Envs:
#   SERVE_SITE_DIR  mesmo override do start-serve.ps1 (default: <repo>\.instance -
#                   contrato sec. 5/D5; mudou de .opencode-site na F2). -SiteDir tem preferencia.
#
# Requisito (contrato sec. 10): node/npx NO PATH para instalar (npm). O serve em si e
# self-contained (binario Bun do pacote npm) - node NAO e necessario para rodar.
#
# XDG contido: as envs XDG_* sao apontadas para <site>\config|data|state ANTES do
# npm/exe, para que side-effects de mkdir do pos-install/--version (spike F0,
# achado (j)) nao vazem para o perfil global do usuario.
#
# PS 5.1-compativel (arquivo ASCII de proposito: PS 5.1 le .ps1 sem BOM como ANSI).
# Seguranca: nunca escreve fora de <site>\runtime; NUNCA imprime/cria auth.json.
# O package.json gerado pelo npm dentro de runtime\ carrega spec com CARET
# (achado (i) do spike) - esperado; o que vale e o pin do version.lock.json.

param(
  [string]$SiteDir = ''
)

$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$RepoDir = Split-Path -Parent $PSScriptRoot
try { $RepoDir = [System.IO.Path]::GetFullPath($RepoDir) } catch {
  Write-Output ('ERRO: repo dir invalido: ' + $RepoDir)
  exit 1
}

# dir da instancia (mesma logica de resolucao do start-serve.ps1 - default .instance,
# contrato sec. 5/D5; mudou de .opencode-site na F2).
if (-not $SiteDir) { $SiteDir = $env:SERVE_SITE_DIR }
if (-not $SiteDir) { $SiteDir = Join-Path $RepoDir '.instance' }
try { $SiteDir = [System.IO.Path]::GetFullPath($SiteDir) } catch {
  Write-Output ('ERRO: SiteDir invalido: ' + $SiteDir)
  exit 1
}

$runtimeDir = Join-Path $SiteDir 'runtime'
$repoLockFile = Join-Path $RepoDir 'version.lock.json'
$vendorPkg = Join-Path $runtimeDir 'node_modules\opencode-ai\package.json'
$vendorLock = Join-Path $runtimeDir 'package-lock.json'
$vendorExe = Join-Path $runtimeDir 'node_modules\opencode-ai\bin\opencode.exe'

# ---------- helpers (regex de versao; sem ConvertFrom-Json - spike achado (j)) ----------
$VersionRx = '"version"\s*:\s*"([0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.\-+]*)"'

function Read-Text([string]$File) {
  if (-not (Test-Path -LiteralPath $File)) { return '' }
  try { return (Get-Content -LiteralPath $File -Raw -Encoding UTF8) } catch { return '' }
}

# Pin canonico: version.lock.json e um objeto plano {"opencode-ai":"X.Y.Z"}.
function Get-PinFromRepoLock([string]$File) {
  $txt = Read-Text $File
  if ($txt -match '"opencode-ai"\s*:\s*"([0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.\-+]*)"') { return $Matches[1].Trim() }
  return ''
}

# "version" do proprio pacote (node_modules\opencode-ai\package.json - 1o match e o do pacote).
function Read-FileVersion([string]$File) {
  $txt = Read-Text $File
  if ($txt -match $script:VersionRx) { return $Matches[1].Trim() }
  return ''
}

# Versao RESOLVIDA no package-lock.json do runtime (entrada node_modules/opencode-ai).
function Get-LockfileVersion([string]$File) {
  $txt = Read-Text $File
  if ($txt -match '"node_modules/opencode-ai"\s*:\s*\{[^{}]*?"version"\s*:\s*"([0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.\-+]*)"') { return $Matches[1].Trim() }
  return ''
}

# exe --version (~0.5 s; teto 10 s; '' se nao rodou/nao le). mkdir XDG de side-effect
# fica contido em <site>\ pelas envs ja setadas abaixo (spike achado (j)).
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
    if (-not $p.WaitForExit(10000)) {
      try { $p.Kill() } catch { }
      return ''
    }
    $o = ''
    try { $o = $p.StandardOutput.ReadToEnd() } catch { }
    $o = ($o | Out-String).Trim()
    if ($o -match '([0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.\-+]*)') { return $Matches[1] }
    return $o
  } catch { return '' }
}

# ---------- 1. pin canonico ----------
$pin = Get-PinFromRepoLock $repoLockFile
if (-not $pin) {
  Write-Output ('ERRO: pin "opencode-ai" nao legivel em ' + $repoLockFile)
  Write-Output '      o version.lock.json do repo e a fonte canonica do pin (contrato sec. 4).'
  exit 1
}
Write-Output ('pin canonico (version.lock.json): opencode-ai@' + $pin)

# ---------- 2. node/npm no PATH (instalar requer npm; sec. 10) ----------
$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Output 'ERRO: node.exe nao encontrado no PATH - instalar o runtime requer node/npx (contrato sec. 10).'
  Write-Output '      OBS: o "opencode serve" em si e self-contained (binario Bun) - node so e'
  Write-Output '      necessario para INSTALL do runtime e para os MCPs (npx).'
  exit 1
}
$npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
if (-not $npmCmd) { $npmCmd = Get-Command npm -ErrorAction SilentlyContinue }
if (-not $npmCmd) {
  Write-Output 'ERRO: npm nao encontrado no PATH - instalar o runtime requer npm (contrato sec. 10).'
  exit 1
}

# ---------- 3. XDG contido para <site>\ ----------
foreach ($d in @((Join-Path $SiteDir 'config'), (Join-Path $SiteDir 'data'), (Join-Path $SiteDir 'state'))) {
  if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
}
$env:XDG_CONFIG_HOME = Join-Path $SiteDir 'config'
$env:XDG_DATA_HOME = Join-Path $SiteDir 'data'
$env:XDG_STATE_HOME = Join-Path $SiteDir 'state'

# ---------- 4. idempotencia: vendor ja no pin? ----------
$vendVer = Read-FileVersion $vendorPkg
$lockVer = Get-LockfileVersion $vendorLock
$exeOk = Test-Path -LiteralPath $vendorExe
if ($exeOk -and ($vendVer -eq $pin) -and (($lockVer -eq '') -or ($lockVer -eq $pin))) {
  Write-Output ('runtime vendorizado ja no pin opencode-ai@' + $pin + ' - nada a fazer (idempotente)')
  exit 0
}
$motivo = @()
if (-not $exeOk) { $motivo += 'exe ausente' }
if ($vendVer -ne $pin) { $motivo += ('package.json vend=' + $(if ($vendVer) { $vendVer } else { '?' }) + ' pin=' + $pin) }
if ($lockVer -and ($lockVer -ne $pin)) { $motivo += ('lockfile resolvido=' + $lockVer) }
Write-Output ('bootstrap necessario (' + ($motivo -join '; ') + ') -> npm install em ' + $runtimeDir)

# ---------- 5. npm install (pin exato; --prefix isola o runtime) ----------
$pkgDir = Join-Path $runtimeDir 'node_modules\opencode-ai'

function Invoke-NpmInstall {
  $o = & $npmCmd.Source install ('opencode-ai@' + $pin) --prefix $runtimeDir --no-audit --no-fund 2>&1
  return @{ Code = $LASTEXITCODE; Out = $o }
}

# Validacao pos-install (cadeia do contrato sec. 4): '' = OK, senao o motivo.
# O VEREDITO e esta validacao, nao o exit code do npm: o npm pode retornar
# exit != 0 em quirk de postinstall mesmo com a arvore correta (visto no
# dry-run da demanda) - e tambem pode dizer "up to date" mantendo arvore
# divergente de package.json (tamper) sem restaurar nada.
function Test-VendorValid {
  if (-not (Test-Path -LiteralPath $vendorExe)) { return 'exe ausente pos-install (postinstall/plataforma win-x64? - spike achado (a)/(c))' }
  $v = Read-FileVersion $vendorPkg
  if (-not $v) { return 'package.json do vendor ilegivel' }
  if ($v -ne $pin) { return 'package.json vend=' + $v + ' pin=' + $pin }
  $lv = Get-LockfileVersion $vendorLock
  if ($lv -and ($lv -ne $pin)) { return 'package-lock.json resolvido=' + $lv + ' pin=' + $pin }
  $ev = Get-ExeVersion $vendorExe
  if (-not $ev) { return 'exe --version ilegivel (corrompido?)' }
  if ($ev -ne $pin) { return 'exe --version=' + $ev + ' pin=' + $pin }
  return ''
}

$sw = [System.Diagnostics.Stopwatch]::StartNew()
$r1 = Invoke-NpmInstall
$mm = Test-VendorValid
if ($mm) {
  # Divergencia sobreviveu ao npm install (ex.: "up to date" sobre arvore
  # tamped) => repair cirurgico deterministico: remove o dir do pacote e
  # re-instala (a partir do cache local, sem rede).
  Write-Output ('vendor divergente apos 1o npm install (' + $mm + ') - repair cirurgico: removendo ' + $pkgDir + ' e reinstallando')
  Remove-Item -LiteralPath $pkgDir -Recurse -Force -ErrorAction SilentlyContinue
  $r2 = Invoke-NpmInstall
  $mm = Test-VendorValid
  if ($mm) {
    Write-Output ('ERRO: vendor continua divergente apos repair (' + $mm + ')')
    Write-Output ('      npm exit codes: install1=' + $r1.Code + ' install2=' + $r2.Code)
    Write-Output '      tail do ultimo npm:'
    $r2.Out | Select-Object -Last 12 | ForEach-Object { Write-Output ('  ' + $_) }
    Write-Output '      sem cache local o npm exige rede (download unico ~340 MB - contrato sec. 10).'
    exit 1
  }
  $r1 = $r2
}
$sw.Stop()
if ($r1.Code -ne 0) {
  Write-Output ('AVISO: npm install retornou exit ' + $r1.Code + ' mas a validacao do vendor PASSOU (quirk de postinstall?) - seguindo')
  Write-Output '      tail da saida:'
  $r1.Out | Select-Object -Last 8 | ForEach-Object { Write-Output ('  ' + $_) }
}
Write-Output ('npm install concluido em ' + [math]::Round($sw.Elapsed.TotalSeconds, 1) + ' s')

# ---------- 6. veredito final ----------
$exeVer = Get-ExeVersion $vendorExe
Write-Output ('runtime OK: opencode-ai@' + $pin + ' vendorizado em ' + $runtimeDir + ' (exe --version=' + $exeVer + ')')
exit 0