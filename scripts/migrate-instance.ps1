# migrate-instance.ps1 - migracao ONE-SHOT do data\ da instancia LEGADA
# (.opencode-site) para a instancia autocontida (.instance) - demanda
# portabilidade-instancia, contrato sec. 7 (procedimento congelado):
#   1. para a instancia do site (serve parado, porta livre) - copia ao vivo
#      sofre share violation (achado (a) do spike F0);
#   2. copia a ARVORE COMPLETA <SourceDir>\ -> <DestDir>\: trio db+wal+shm
#      INDISPENSAVEL (db-only perde mensagens - spike S4), auth.json,
#      snapshot\ INCLUIDO (decisao TL - checkpoints de revert), repos\ e
#      log\ inofensivos;
#   3. ZERO-WRITE na origem: hash+mtime identicos antes/depois da copia;
#   4. verificacao node:sqlite - contagens session/message/part
#      origem==destino + schema integro (integrity_check no destino);
#   5. idempotente: pula se <DestDir>\opencode\opencode.db ja existe
#      (override -Force apaga APENAS o destino e refaz a migracao);
#   6. .opencode-site PERMANECE INTACTO (rollback: revert da branch e/ou
#      SERVE_SITE_DIR=.opencode-site); limpeza e decisao do usuario.
#
# Uso (fluxo default - janela de migracao da demanda):
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File <repo>\scripts\migrate-instance.ps1
# Uso QA (copias - sem tocar a producao, contrato sec. 7/5):
#   ... -SourceDir <copia>\data -DestDir <copia2>\data [-Force]
#   Com -SourceDir/-DestDir informados, a parada da instancia e PULADA
#   (dirs custom nunca sao a instancia de producao). Os DOIS params devem
#   ser informados juntos.
#
# Envs lidas:
#   OPENCODE_SITE_PORT  porta da instancia a parar no fluxo default (default 4096).
#   SERVE_SITE_DIR      ignorada aqui: a migracao parte sempre do dir legado
#                       default ou dos dirs informados via param.
#
# Requisito: node no PATH para a VERIFICACAO (node:sqlite - contrato sec. 10).
# Sem node a copia e feita mas a verificacao falha com mensagem clara.
#
# PS 5.1-compativel (arquivo ASCII de proposito: PS 5.1 le .ps1 sem BOM como
# ANSI). Seguranca: NUNCA imprime conteudo de auth.json (so presenca/tamanho/
# hash); a origem e somente lida (zero-write sec. 7/3).

param(
  [string]$SourceDir = '',
  [string]$DestDir = '',
  [switch]$Force
)

$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

# ---------- resolucao de dirs ----------
$RepoDir = Split-Path -Parent $PSScriptRoot
try { $RepoDir = [System.IO.Path]::GetFullPath($RepoDir) } catch {
  Write-Output ('ERRO: repo dir invalido: ' + $RepoDir)
  exit 1
}

$hasSrc = $PSBoundParameters.ContainsKey('SourceDir')
$hasDst = $PSBoundParameters.ContainsKey('DestDir')
if ($hasSrc -xor $hasDst) {
  Write-Output 'ERRO: -SourceDir e -DestDir devem ser informados JUNTOS (QA em copias - contrato sec. 7/5).'
  exit 1
}
$custom = ($hasSrc -and $hasDst)
if (-not $SourceDir) { $SourceDir = Join-Path $RepoDir '.opencode-site\data' }
if (-not $DestDir) { $DestDir = Join-Path $RepoDir '.instance\data' }
try {
  $SourceDir = [System.IO.Path]::GetFullPath($SourceDir)
  $DestDir = [System.IO.Path]::GetFullPath($DestDir)
} catch {
  Write-Output 'ERRO: SourceDir/DestDir invalidos.'
  exit 1
}
if ($SourceDir -eq $DestDir) {
  Write-Output 'ERRO: SourceDir e DestDir sao o mesmo dir - nada a migrar.'
  exit 1
}

$srcOpencode = Join-Path $SourceDir 'opencode'
$srcDb = Join-Path $srcOpencode 'opencode.db'
$destOpencode = Join-Path $DestDir 'opencode'
$destDb = Join-Path $destOpencode 'opencode.db'

$tag = if ($custom) { '(dirs custom - QA)' } else { '(default)' }
Write-Output ('migracao data\: origem=' + $SourceDir + '  destino=' + $DestDir + '  ' + $tag)

if (-not (Test-Path -LiteralPath $srcDb)) {
  Write-Output ('ERRO: origem sem opencode.db em ' + $srcOpencode + ' - nada a migrar.')
  Write-Output '      (maquina nova sem instancia legada: a migracao nao se aplica.)'
  exit 1
}

# ---------- porta da instancia (mesma resolucao do start-serve.ps1) ----------
$portStr = [string]$env:OPENCODE_SITE_PORT
$PortNum = 0
if (-not [int]::TryParse($portStr, [ref]$PortNum) -or $PortNum -lt 1 -or $PortNum -gt 65535) { $PortNum = 4096 }

# ---------- 1. parar a instancia (somente no fluxo default) ----------
if (-not $custom) {
  $stopScript = Join-Path $PSScriptRoot 'start-serve.ps1'
  if (-not (Test-Path -LiteralPath $stopScript)) {
    Write-Output ('ERRO: start-serve.ps1 ausente em ' + $stopScript + ' - impossivel parar a instancia com seguranca.')
    exit 1
  }
  $legacySite = Split-Path -Parent $SourceDir
  Write-Output ('parando a instancia do site (sec. 7/1): SERVE_SITE_DIR=' + $legacySite + ' porta ' + $PortNum)
  $env:SERVE_SITE_DIR = $legacySite
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $stopScript -Action Stop
  $deadline = (Get-Date).AddSeconds(6)
  $busy = $true
  while ((Get-Date) -lt $deadline) {
    $l = @(Get-NetTCPConnection -LocalPort $PortNum -State Listen -ErrorAction SilentlyContinue)
    if ($l.Count -eq 0) { $busy = $false; break }
    Start-Sleep -Milliseconds 500
  }
  if ($busy) {
    Write-Output ('ERRO: porta ' + $PortNum + ' AINDA OCUPADA apos o stop - copia ao vivo sofre share violation (achado (a)); NADA foi copiado.')
    exit 1
  }
  Write-Output ('porta ' + $PortNum + ': livre - seguro copiar')
} else {
  Write-Output 'dirs custom informados: parada da instancia PULADA (sec. 7/5 - QA testa em copias)'
}

# ---------- 5. idempotencia ----------
if ((Test-Path -LiteralPath $destDb) -and (-not $Force)) {
  Write-Output ('migracao ja aplicada em ' + $DestDir + ' (opencode.db existe) - PULANDO (idempotente, sec. 7/5).')
  Write-Output '      (-Force refaz a migracao: apaga APENAS o destino e re-copia.)'
  exit 0
}
if ((Test-Path -LiteralPath $destDb) -and $Force) {
  Write-Output ('-Force: removendo APENAS o destino ' + $destOpencode + ' (a origem NUNCA e tocada) e refazendo.')
  Remove-Item -LiteralPath $destOpencode -Recurse -Force
}

# ---------- 3. fingerprints da origem (zero-write) ----------
function Get-Fingerprint([string]$File) {
  if (-not (Test-Path -LiteralPath $File)) { return $null }
  $item = Get-Item -LiteralPath $File
  return @{
    Hash = (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash
    Time = $item.LastWriteTimeUtc.ToString('o')
    Size = $item.Length
  }
}
$fpFiles = @('opencode.db', 'opencode.db-wal', 'opencode.db-shm', 'auth.json')
$fpBefore = @{}
foreach ($f in $fpFiles) { $fpBefore[$f] = Get-Fingerprint (Join-Path $srcOpencode $f) }

# ---------- 2. copia da arvore completa ----------
if (-not (Test-Path -LiteralPath $DestDir)) { New-Item -ItemType Directory -Path $DestDir -Force | Out-Null }
Copy-Item -Path (Join-Path $SourceDir '*') -Destination $DestDir -Recurse -Force
$nFiles = @(Get-ChildItem -LiteralPath $DestDir -Recurse -File -ErrorAction SilentlyContinue).Count
Write-Output ('copia concluida: ' + $nFiles + ' arquivos em ' + $DestDir)

# ---------- 3. zero-write: re-fingerprint e comparacao ----------
$zwOk = $true
foreach ($f in $fpFiles) {
  $after = Get-Fingerprint (Join-Path $srcOpencode $f)
  $before = $fpBefore[$f]
  if ($null -eq $before -and $null -eq $after) { continue }
  $same = ($null -ne $before) -and ($null -ne $after) -and ($before.Hash -eq $after.Hash) -and ($before.Time -eq $after.Time) -and ($before.Size -eq $after.Size)
  if (-not $same) { $zwOk = $false }
  $sz = if ($before) { $before.Size } else { 0 }
  Write-Output ('  origem ' + $f + ': ' + $sz + ' bytes | hash ' + $(if ($before) { $before.Hash.Substring(0, 16) } else { '?' }) + ' | intacto: ' + $(if ($same) { 'SIM' } else { 'NAO' }))
}
if (-not $zwOk) {
  Write-Output 'ERRO: zero-write VIOLADO na origem (hash/mtime divergiram) - abortando antes da verificacao.'
  exit 1
}
Write-Output 'ZERO-WRITE na origem: confirmado (hash+mtime identicos antes/depois)'

# ---------- 4. verificacao node:sqlite (contagens origem==destino + schema) ----------
$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Output 'ERRO: node.exe nao encontrado no PATH - verificacao node:sqlite impossivel (contrato sec. 10).'
  Write-Output '      A copia foi feita mas NAO verificada; instale o node e rode novamente com -Force.'
  exit 1
}

$verifyJs = @'
'use strict';
// Gerado por scripts\migrate-instance.ps1 (contrato sec. 7/4): compara schema e
// contagens dos DBs de origem e destino. A ORIGEM nunca e aberta read-write
// (zero-write sec. 7/3): primeiro readOnly; se falhar (WAL exigindo recovery
// apos hard-kill), copia o trio para um dir temp e abre a COPIA read-write.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { DatabaseSync } = require('node:sqlite');
const srcDb = process.argv[2];
const dstDb = process.argv[3];
function counts(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(function (r) { return r.name; });
  return {
    tables: tables.length,
    tableNames: tables.join(','),
    session: db.prepare('SELECT COUNT(*) n FROM session').get().n,
    message: db.prepare('SELECT COUNT(*) n FROM message').get().n,
    part: db.prepare('SELECT COUNT(*) n FROM part').get().n
  };
}
function srcStats(p) {
  const dir = path.dirname(p);
  try {
    const db = new DatabaseSync(p, { readOnly: true });
    const c = counts(db); db.close(); c.mode = 'readOnly'; return c;
  } catch (e) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-verify-'));
    try {
      ['opencode.db', 'opencode.db-wal', 'opencode.db-shm'].forEach(function (f) {
        const s = path.join(dir, f);
        if (fs.existsSync(s)) fs.copyFileSync(s, path.join(tmp, f));
      });
      const db = new DatabaseSync(path.join(tmp, 'opencode.db'));
      const c = counts(db); db.close();
      c.mode = 'rw-em-copia-temp (readOnly falhou: ' + e.message + ')';
      return c;
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
}
function dstStats(p) {
  let db, mode;
  try { db = new DatabaseSync(p, { readOnly: true }); mode = 'readOnly'; }
  catch (e) { db = new DatabaseSync(p); mode = 'rw-no-destino (readOnly falhou: ' + e.message + ')'; }
  const c = counts(db);
  let integrity = 'nao-verificado';
  try { integrity = db.prepare('PRAGMA integrity_check').get().integrity_check; } catch (e2) { integrity = 'erro: ' + e2.message; }
  db.close();
  c.mode = mode; c.integrity = integrity;
  return c;
}
const src = srcStats(srcDb);
const dst = dstStats(dstDb);
console.log('origem : tables=' + src.tables + ' session=' + src.session + ' message=' + src.message + ' part=' + src.part + ' (' + src.mode + ')');
console.log('destino: tables=' + dst.tables + ' session=' + dst.session + ' message=' + dst.message + ' part=' + dst.part + ' (' + dst.mode + ') integrity=' + dst.integrity);
const ok = src.tableNames === dst.tableNames && src.session === dst.session && src.message === dst.message && src.part === dst.part && dst.integrity === 'ok';
console.log(ok ? 'VEREDITO: IGUAL (schema+contagens origem==destino, integridade ok)' : 'VEREDITO: DIVERGE');
process.exit(ok ? 0 : 1);
'@

$tmp = 'C:\Users\marco\AppData\Local\Temp\opencode'
if (-not (Test-Path -LiteralPath $tmp)) { New-Item -ItemType Directory -Path $tmp -Force | Out-Null }
$verifyFile = Join-Path $tmp ('migrate-verify-' + $PID + '.js')
Set-Content -LiteralPath $verifyFile -Value $verifyJs -Encoding ASCII
try {
  Write-Output 'verificacao node:sqlite (contagens origem==destino + schema):'
  $vOut = & $nodeCmd.Source --no-warnings $verifyFile $srcDb $destDb 2>&1 | ForEach-Object { [string]$_ }
  $vCode = $LASTEXITCODE
  $vOut | ForEach-Object { Write-Output ('  ' + $_) }
  if ($vCode -ne 0) {
    Write-Output ('ERRO: verificacao falhou (exit ' + $vCode + ') - a migracao NAO foi comprovada. Destino em ' + $DestDir + '.')
    exit 1
  }
} finally {
  Remove-Item -LiteralPath $verifyFile -Force -ErrorAction SilentlyContinue
}

# ---------- resumo ----------
Write-Output 'MIGRACAO CONCLUIDA:'
Write-Output ('  origem  : ' + $SourceDir + ' (INTACTA - zero-write comprovado por hash/mtime)')
Write-Output ('  destino : ' + $DestDir)
Write-Output '  contagens origem==destino + schema integro: OK'
Write-Output '  .opencode-site permanece intacto (rollback sec. 7/6); limpeza e decisao do usuario.'
Write-Output '  proximo : scripts\start-serve.ps1 -Action Start (default agora .instance - contrato sec. 5).'
exit 0
