'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const readline = require('readline');
const { spawn } = require('child_process');
const { scanDefs, withCanonical, nameFor, emojiFor, readAgentFile, readAgentRaw, frontmatterRaw } = require('./agent-defs');
// SQLite nativo do node (precedente bridge.js:3) — projeto zero-dep; o
// ExperimentalWarning do node:sqlite é aceito (mesmo precedente do bridge).
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
// AGENTS_DATA_FILE permite instância secundária (QA) sem tocar o registro real.
const DATA_FILE = process.env.AGENTS_DATA_FILE || path.join(ROOT, 'data', 'agents.json');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// Whitelist fechada de status. 'esperando' entra na demanda status_esperando
// (2026-12-21): agente delegou via Task e aguarda resposta do subagente.
const VALID_STATUS = new Set(['working', 'thinking', 'idle', 'error', 'done', 'truncated', 'esperando']);

// ---------- state ----------
let agents = new Map();
let sseClients = new Set();

// ---------- persistence ----------
function loadAgents() {
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const list = JSON.parse(raw);
    if (Array.isArray(list)) {
      for (const a of list) {
        if (a && a.id) agents.set(a.id, normalizeAgent(a));
      }
    }
  } catch {
    // no data file yet — start empty
  }
}

let saveTimer = null;
function saveAgents() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
      fs.writeFileSync(DATA_FILE, JSON.stringify([...agents.values()], null, 2));
    } catch (err) {
      console.error('save failed:', err.message);
    }
  }, 250);
}

// ---------- helpers ----------
// Sanitização do campo opcional `insights` (contrato BE/FE acordado na tarefa).
// Valida shape, trunca steps > INSIGHTS_MAX_STEPS e thinking > 600 chars,
// descarta se inválido ou se exceder ~64 KB. Retorna undefined quando o campo
// deve ser omitido. Demanda drawer_chat: passos da janela unificada (14 —
// contrato D2) + campos novos opcionais `steps[].text` (≤800) e `events[]`
// (task ≤1200 / user ≤800) com whitelist/clamps; evento malformado ⇒ descarta
// o evento; array malformado ⇒ omite `events` (feed segue com steps).
const INSIGHTS_MAX_BYTES = 64 * 1024;
// Janela unificada de 14 entradas (contrato drawer_chat D2): steps podem
// chegar a 14 quando não há eventos na janela; slices defensivos mantêm o
// teto. Payload antigo (12 steps) atravessa inalterado (retrocompat).
const INSIGHTS_MAX_STEPS = 14;
const INSIGHTS_MAX_THINKING = 600;
const INSIGHTS_TOOL_STATUS = new Set(['ok', 'error', 'running']);
// Clamp/whitelist dos campos novos do feed de conversa (demanda drawer_chat).
const INSIGHTS_MAX_TEXT = 800; // steps[].text e events[kind='user'].text
const INSIGHTS_MAX_TASK_TEXT = 1200; // events[kind='task'].text
const INSIGHTS_MAX_FROM = 120; // events[kind='task'].from (nunca vazio — bridge)
const INSIGHTS_EVENT_KINDS = new Set(['task', 'user']);
const INSIGHTS_TASK_ORIGINS = new Set(['delegacao', 'inicio']);

function intField(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

function sanitizeInsights(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;

  // Limite defensivo de tamanho (~64 KB) sobre a entrada recebida.
  let json;
  try {
    json = JSON.stringify(raw);
  } catch {
    return undefined;
  }
  if (Buffer.byteLength(json, 'utf8') > INSIGHTS_MAX_BYTES) return undefined;

  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : '';
  if (!sessionId) return undefined;

  const t = raw.tokens && typeof raw.tokens === 'object' && !Array.isArray(raw.tokens) ? raw.tokens : {};
  const input = intField(t.input);
  const output = intField(t.output);
  const reasoning = intField(t.reasoning);
  const providedTotal = intField(t.total);
  const tokens = {
    input,
    output,
    reasoning,
    cacheRead: intField(t.cacheRead),
    cacheWrite: intField(t.cacheWrite),
    total: providedTotal > 0 ? providedTotal : input + output + reasoning,
    cost: Number.isFinite(Number(t.cost)) ? Number(t.cost) : 0,
  };

  const stepsIn = Array.isArray(raw.steps) ? raw.steps : [];
  const steps = [];
  for (const s of stepsIn.slice(-INSIGHTS_MAX_STEPS)) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) continue;
    let thinking = typeof s.thinking === 'string' ? s.thinking : '';
    if (thinking.length > INSIGHTS_MAX_THINKING) thinking = thinking.slice(0, INSIGHTS_MAX_THINKING);
    const tools = [];
    if (Array.isArray(s.tools)) {
      for (const tool of s.tools) {
        if (!tool || typeof tool !== 'object' || Array.isArray(tool)) continue;
        tools.push({
          name: typeof tool.name === 'string' && tool.name ? tool.name : 'tool',
          status: INSIGHTS_TOOL_STATUS.has(tool.status) ? tool.status : 'running',
        });
      }
    }
    const st = s.tokens && typeof s.tokens === 'object' && !Array.isArray(s.tokens) ? s.tokens : {};
    const step = {
      id: typeof s.id === 'string' ? s.id : '',
      ts: typeof s.ts === 'string' ? s.ts : '',
      thinking,
      tools,
      tokens: { input: intField(st.input), output: intField(st.output), reasoning: intField(st.reasoning) },
    };
    // steps[].text (drawer_chat): string ≤800 — clamp; ausente/malformado/vazio
    // ⇒ campo omitido (retrocompat: payload antigo não ganha o campo).
    if (typeof s.text === 'string') {
      const text = s.text.slice(0, INSIGHTS_MAX_TEXT);
      if (text.trim()) step.text = text;
    }
    steps.push(step);
  }

  // events[] (drawer_chat): array opcional ASC por ts. All-or-nothing POR
  // EVENTO: entrada malformada ⇒ descarta só ela; array ausente/malformado
  // (não-array) ou vazio após filtragem ⇒ campo omitido — o feed segue com
  // steps e a resposta permanece 2xx (nunca 500 por events malformado).
  let events;
  if (Array.isArray(raw.events)) {
    events = [];
    for (const e of raw.events) {
      if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
      if (!INSIGHTS_EVENT_KINDS.has(e.kind)) continue;
      const id = typeof e.id === 'string' ? e.id.trim() : '';
      if (!id) continue;
      if (typeof e.ts !== 'string') continue;
      if (e.kind === 'task') {
        // from: string (bridge nunca emite vazio — fallback "origem
        // desconhecida"); clamp ≤120. text: string ≤1200 ('' permitido —
        // entrada só com rótulo). origin: opcional, whitelist se presente.
        if (typeof e.from !== 'string') continue;
        const from = e.from.slice(0, INSIGHTS_MAX_FROM);
        if (e.origin !== undefined && !INSIGHTS_TASK_ORIGINS.has(e.origin)) continue;
        if (typeof e.text !== 'string') continue;
        const text = e.text.slice(0, INSIGHTS_MAX_TASK_TEXT);
        const ev = { kind: 'task', id, ts: e.ts, from };
        if (e.origin !== undefined) ev.origin = e.origin;
        ev.text = text;
        events.push(ev);
      } else {
        // user: SOMENTE fonte global (decisão do bridge — aqui só shape);
        // text string ≤800 (bridge omite msg user sem parts text).
        if (typeof e.text !== 'string') continue;
        const text = e.text.slice(0, INSIGHTS_MAX_TEXT);
        if (!text.trim()) continue;
        events.push({ kind: 'user', id, ts: e.ts, text });
      }
    }
    if (!events.length) events = undefined;
  }

  const out = {
    sessionId,
    title: typeof raw.title === 'string' ? raw.title : '',
    // Nome de exibição do agente de origem dos steps (contrato §2 da demanda
    // ux-status-agentes). Campo opcional: ausente/vazio degrada no FE sem erro
    // (prefixo cai para "#N · hh:mm:ss") — preservar shape estável.
    originAgent: typeof raw.originAgent === 'string' ? raw.originAgent.trim() : '',
    tokens,
    steps,
  };
  // events: presente somente quando há ao menos uma entrada válida (ASC por
  // ts — ordem de chegada preservada; FE/bridge já entregam ordenado).
  if (events) out.events = events;
  return out;
}

// Sanitização do campo opcional `stats` (contrato §3 da demanda
// ux-status-agentes): { sessionCount, peakTokens, outputCap }.
// Validação leve e all-or-nothing: qualquer campo inválido (não inteiro >= 0;
// peakTokens também aceita null; outputCap é sempre inteiro >= 0) descarta o
// campo inteiro (undefined) — servidor nunca responde 500 por stats malformado.
function sanitizeStats(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const { sessionCount, peakTokens, outputCap } = raw;
  if (!Number.isInteger(sessionCount) || sessionCount < 0) return undefined;
  if (peakTokens !== null && (!Number.isInteger(peakTokens) || peakTokens < 0)) return undefined;
  if (!Number.isInteger(outputCap) || outputCap < 0) return undefined;
  return { sessionCount, peakTokens, outputCap };
}

function normalizeAgent(a) {
  const normalized = {
    id: String(a.id || crypto.randomUUID()),
    name: String(a.name || 'Agente'),
    role: String(a.role || ''),
    emoji: String(a.emoji || '🤖'),
    status: VALID_STATUS.has(a.status) ? a.status : 'idle',
    task: String(a.task || ''),
    progress: clampProgress(a.progress),
    createdAt: a.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  // Campos opcionais de auto-registro: preservar para que o PATCH do bridge
  // (status/task) não os descarte (normalizeAgent recebe {...agent, ...body}).
  if (typeof a.defId === 'string' && a.defId) normalized.defId = a.defId;
  if (a.auto === true) normalized.auto = true;
  const insights = sanitizeInsights(a.insights);
  if (insights) normalized.insights = insights;
  // Stats por card (contrato §3): opcional — ausente em cards manuais/simulador
  // e PATCHs sem o campo (preserva o último valor válido do agente). Malformado
  // -> sanitizeStats devolve undefined -> campo descartado, sem erro 500.
  const stats = sanitizeStats(a.stats);
  if (stats) normalized.stats = stats;
  // waitingFor (demanda status_esperando): string opcional na raiz do agente —
  // nome de exibição do filho aguardado; presente somente quando
  // status === 'esperando' (quem calcula é o bridge). Preservada quando
  // string não-vazia após trim; malformado (número/objeto/null/vazio) -> campo
  // descartado, resposta 2xx, sem 500 (mesmo padrão all-or-nothing de
  // sanitizeStats). PATCH sem o campo: o merge {...agent, ...body} preserva o
  // valor anterior (o FE usa a guarda status==='esperando' contra "nome zumbi").
  if (typeof a.waitingFor === 'string') {
    const waitingFor = a.waitingFor.trim();
    if (waitingFor) normalized.waitingFor = waitingFor;
  }
  return normalized;
}

function clampProgress(p) {
  const n = Number(p);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function sendJson(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 1e6) {
        reject(new Error('payload muito grande'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('JSON inválido'));
      }
    });
    req.on('error', reject);
  });
}

// ---------- métricas do sistema (HUD de consumo) ----------
// Evento SSE `system` no /stream: snapshot a cada 2 s + seed de history (60
// pontos a cada >=5 s, janela 5 min) só no primeiro evento após cada conexão.
// Contrato congelado pelo TL em 2026-12-20 — não alterar formato.
const SYS_POLL_MS = 2000;
const SYS_HISTORY_INTERVAL_MS = 5000;
const SYS_HISTORY_MAX = 60;
const SYS_SPAWN_TIMEOUT_MS = 5000;
const SYS_WORKER_RESPAWN_MS = 5000;      // backoff base p/ respawn do worker
const SYS_WORKER_RESPAWN_MAX_MS = 20000; // teto do backoff em quedas rápidas seguidas
const SYS_WORKER_STALE_MS = 30000;       // worker sem emitir linha por 30 s => restart

// Worker PowerShell longevo: UM powershell.exe para o server inteiro; seu
// loop emite RAM + CPU + GPU em JSON (1 linha comprimida) a cada 2 s.
// Compatível com PowerShell 5.1 (sem ??/ternário; sintaxe simples).
// GPU: caminho do nvidia-smi detectado uma vez no boot e embutido no script.
function buildWorkerScript(nvidiaSmi) {
  const smiRef = nvidiaSmi
    ? `& "${String(nvidiaSmi).replace(/"/g, '')}" --query-gpu=name,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits 2>$null`
    : '$null';
  const body = [
    `$o=Get-CimInstance Win32_OperatingSystem`,
    `$cpu=(Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average`,
    `$gpu=$null;$l=$(${smiRef}) | Select-Object -First 1`,
    `if($l){$p=$l -split ',';if($p.Count -ge 4){$gpu=@{name=$p[0].Trim();pct=$p[1];usedMB=$p[2];totalMB=$p[3]}}}`,
    `$json=@{ramTotalKB=[long]$o.TotalVisibleMemorySize;ramFreeKB=[long]$o.FreePhysicalMemory;cpuPct=$cpu;gpu=$gpu} | ConvertTo-Json -Compress`,
    // Console.Out (AutoFlush) com try/catch: se o pipe quebrar (Node morto),
    // o método lança e o worker sai — não vira loop quente em pipe fechado.
    `try{[Console]::Out.WriteLine($json)}catch{exit}`,
    `Start-Sleep -Seconds 2`,
  ].join(';');
  return [
    `$ErrorActionPreference='SilentlyContinue'`,
    // UTF-8 sem BOM na saída (evita \uFEFF na 1ª linha lida pelo Node).
    `[Console]::OutputEncoding=(New-Object System.Text.UTF8Encoding($false))`,
    `while($true){${body}}`,
  ].join(';');
}

// Estado da métrica do sistema:
// snapshot = último payload (sem history); history = ring buffer de pontos;
// firstSample = promessa resolvida no primeiro snapshot real (ou no fallback).
const sysState = {
  snapshot: null,
  history: [],
  lastHistoryTs: 0,
  firstSample: null,
  resolveFirstSample: null,
  errorsLoggedAt: new Map(), // métrica -> ts do último log (limite 1/min)
};

function logSysError(metric, err) {
  const now = Date.now();
  const last = sysState.errorsLoggedAt.get(metric) || 0;
  if (now - last < 60000) return;
  sysState.errorsLoggedAt.set(metric, now);
  console.error(`[system] coleta de ${metric} falhou (log 1x/min): ${err && err.message ? err.message : err}`);
}

// numérico seguro: finito => clamp 0–100 com 1 decimal; senão null (nunca NaN/undefined)
function pct1(v) {
  if (!Number.isFinite(v)) return null;
  const c = Math.max(0, Math.min(100, v));
  return Math.round(c * 10) / 10;
}

function intMB(v) {
  return Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
}

// Converte a saída bruta do coletor no shape do contrato (campos null-áveis).
function buildSnapshot(raw) {
  const snap = { ts: Date.now(), cpu: { pct: null }, gpu: { available: false, name: null, pct: null, vramUsedMB: null, vramTotalMB: null }, ram: { usedMB: null, totalMB: null, pct: null } };
  if (!raw || typeof raw !== 'object') return snap;
  // RAM: KB -> MB inteiros; pct derivado (1 decimal)
  const totalKB = Number(raw.ramTotalKB);
  const freeKB = Number(raw.ramFreeKB);
  if (Number.isFinite(totalKB) && totalKB > 0 && Number.isFinite(freeKB) && freeKB >= 0) {
    const totalMB = Math.round(totalKB / 1024);
    const usedMB = intMB(Math.max(0, (totalKB - freeKB) / 1024));
    snap.ram = { usedMB, totalMB, pct: pct1((usedMB / totalMB) * 100) };
  }
  // CPU
  snap.cpu.pct = pct1(Number(raw.cpuPct));
  // GPU
  if (raw.gpu && typeof raw.gpu === 'object' && raw.gpu.name) {
    const pct = pct1(Number(raw.gpu.pct));
    snap.gpu = {
      available: true,
      name: String(raw.gpu.name),
      pct,
      vramUsedMB: intMB(Number(raw.gpu.usedMB)),
      vramTotalMB: intMB(Number(raw.gpu.totalMB)),
    };
  }
  return snap;
}

let nvidiaSmiPath = null; // cache do boot: caminho do nvidia-smi (ou null)

function resolveNvidiaSmi() {
  return new Promise((resolve) => {
    const probe = spawn('where.exe', ['nvidia-smi'], { windowsHide: true });
    let done = false;
    const finish = (p) => { if (!done) { done = true; resolve(p); } };
    probe.stdout.on('data', (d) => finish(String(d).split(/\r?\n/)[0].trim() || null));
    probe.on('error', () => finish(null));
    probe.on('close', () => finish(null));
    setTimeout(() => finish(nvidiaSmiPath), SYS_SPAWN_TIMEOUT_MS);
  });
}

function powershellExe() {
  return process.env.SystemRoot
    ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';
}

// ---------- ciclo de vida do worker ----------
// Um único powershell.exe por processo Node: nada de spawn por ciclo de 2 s.
// Se o worker morrer, respawn com backoff (5 s; até 20 s em quedas rápidas
// seguidas) e watchdog para worker travado. Nunca dobra worker.
let sysWorker = null;            // child atual (null = parado)
let sysWorkerStopping = false;   // parada limpa pedida: não respawnar
let sysWorkerRespawnTimer = null;
let sysWorkerLastLineAt = 0;     // watchdog anti-travamento
let sysWorkerFastFails = 0;      // quedas <10 s após spawn seguidas => backoff

// Mesma alimentação do coletor antigo: snapshot + 1º sample + history.
function handleSystemLine(line) {
  const clean = String(line).replace(/^\uFEFF/, '').trim();
  if (!clean) return;
  let raw;
  try {
    raw = JSON.parse(clean);
  } catch (err) {
    onSystemCollectError(err); // saída não-JSON (banner/erro): loga 1x/min, segue vivo
    return;
  }
  const snap = buildSnapshot(raw);
  sysState.snapshot = snap;
  if (sysState.resolveFirstSample) {
    sysState.resolveFirstSample(snap);
    sysState.resolveFirstSample = null;
  }
  // history: ponto a cada >=5 s, máx. 60 (janela ~5 min)
  const now = Date.now();
  if (now - sysState.lastHistoryTs >= SYS_HISTORY_INTERVAL_MS) {
    sysState.lastHistoryTs = now;
    sysState.history.push({ ts: snap.ts, cpu: { pct: snap.cpu.pct }, gpu: { ...snap.gpu }, ram: { ...snap.ram } });
    if (sysState.history.length > SYS_HISTORY_MAX) sysState.history.splice(0, sysState.history.length - SYS_HISTORY_MAX);
  }
}

function scheduleSysWorkerRespawn() {
  if (sysWorkerStopping || sysWorkerRespawnTimer) return;
  // Queda rápida seguida aumenta o backoff (5 s, 10 s, 15 s, 20 s = teto).
  const delay = sysWorkerFastFails > 0
    ? Math.min(SYS_WORKER_RESPAWN_MS * sysWorkerFastFails, SYS_WORKER_RESPAWN_MAX_MS)
    : SYS_WORKER_RESPAWN_MS;
  console.error(`[system] worker PowerShell saiu — respawn em ${delay / 1000} s`);
  sysWorkerRespawnTimer = setTimeout(() => {
    sysWorkerRespawnTimer = null;
    startSysWorker();
  }, delay);
}

function startSysWorker() {
  if (sysWorker || sysWorkerStopping || sysWorkerRespawnTimer) return; // nunca duplica
  let child;
  try {
    child = spawn(powershellExe(),
      ['-NoProfile', '-NonInteractive', '-Command', buildWorkerScript(nvidiaSmiPath)],
      { windowsHide: true });
  } catch (err) {
    onSystemCollectError(new Error(`spawn: ${err.message}`));
    scheduleSysWorkerRespawn();
    return;
  }
  sysWorker = child;
  sysWorkerLastLineAt = Date.now();
  const spawnedAt = Date.now();
  // crlfDelay:Infinity trata \r\n como 1 terminador mesmo se o chunk do pipe
  // dividir \r e \n (stdout do worker é CRLF) — nunca gera linha fantasma.
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (l) => {
    sysWorkerLastLineAt = Date.now();
    handleSystemLine(l);
  });
  child.stdout.on('error', (err) => onSystemCollectError(err));
  child.on('error', (err) => onSystemCollectError(err));
  child.on('close', () => {
    try { rl.close(); } catch { /* já fechado */ }
    if (sysWorker !== child) return; // substituído/parado — ignora close órfão
    sysWorker = null;
    if (sysWorkerStopping) return;
    sysWorkerFastFails = Date.now() - spawnedAt < 10000 ? sysWorkerFastFails + 1 : 0;
    scheduleSysWorkerRespawn();
  });
}

function stopSysWorker() {
  sysWorkerStopping = true;
  if (sysWorkerRespawnTimer) {
    clearTimeout(sysWorkerRespawnTimer);
    sysWorkerRespawnTimer = null;
  }
  const w = sysWorker;
  sysWorker = null;
  if (w) {
    try { w.kill(); } catch { /* já morto */ }
  }
}

// Garante que o worker morra junto em parada normal (Ctrl+C / kill).
process.on('exit', stopSysWorker);
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    stopSysWorker();
    process.exit(0);
  });
}

function onSystemCollectError(err) {
  // Falha total de ciclo: mantém snapshot anterior e loga no máx. 1x/min.
  // Campos ausentes viram null no próximo snapshot válido.
  logSysError('ciclo', err);
  if (!sysState.snapshot && sysState.resolveFirstSample) {
    // primeiro ciclo falhou: resolve a promessa com snapshot de nulls e
    // segue vivo — servidor nunca quebra por falha de coleta.
    sysState.resolveFirstSample(null);
    sysState.resolveFirstSample = null;
  }
}

function startSystemMetrics() {
  sysState.firstSample = new Promise((resolve) => { sysState.resolveFirstSample = resolve; });
  resolveNvidiaSmi().then((p) => {
    nvidiaSmiPath = p;
    if (!p) logSysError('gpu', new Error('nvidia-smi não encontrado no boot — gpu.available=false'));
    startSysWorker(); // worker único; 1ª linha sai em ~1-2 s do boot do PS
    // watchdog: linha parada > 30 s => worker travado, kill (close faz respawn)
    const watchdog = setInterval(() => {
      if (sysWorker && Date.now() - sysWorkerLastLineAt > SYS_WORKER_STALE_MS) {
        onSystemCollectError(new Error(`worker mudo > ${SYS_WORKER_STALE_MS / 1000} s — reiniciando`));
        try { sysWorker.kill(); } catch { /* já morto */ }
      }
    }, 10000);
    watchdog.unref();
    // push a cada 2 s para clientes SSE conectados (sem history)
    setInterval(() => {
      // snapshot nunca carrega history — push periódico vai sem history
      if (sysState.snapshot && sseClients.size) broadcast('system', sysState.snapshot);
    }, SYS_POLL_MS);
  });
}

// Snapshot + seed de history para um cliente recém-conectado (só aqui).
// Se ainda não houve amostra, aguarda a primeira (promessa resolvida no
// 1º sucesso ou no fallback de erro — nunca fica pendurada).
function sendSystemSeed(res) {
  const send = (snap) => {
    if (res.writableEnded) return;
    const payload = { ...(snap || buildSnapshot(null)), history: sysState.history.slice() };
    try {
      res.write(`event: system\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch { /* cliente saiu entre writeHead e aqui */ }
  };
  if (sysState.snapshot) return send(sysState.snapshot);
  if (sysState.firstSample) sysState.firstSample.then(send, () => send(null));
  else send(null);
}

// ---------- SSE ----------
function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(msg);
    } catch {
      sseClients.delete(res);
    }
  }
}

function handleStream(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  });
  res.write(`event: init\ndata: ${JSON.stringify([...agents.values()])}\n\n`);
  sendSystemSeed(res); // 1º evento `system` após conexão: snapshot + seed de history
  sseClients.add(res);
  const ping = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(ping);
    }
  }, 25000);
  req.on('close', () => {
    clearInterval(ping);
    sseClients.delete(res);
  });
}

// ---------- controle do modelo Qwen4 (demanda model_toggle) ----------
// Liga/desliga o motor de IA local + indicador online/offline. Contrato
// congelado: docs/contrato-api.md — seção "Demanda model_toggle".
// Envs de override (§3 do contrato): MODEL_API_BASE, MODEL_DIR, MODEL_PYTHON,
// MODEL_START_CMD. QA usa stub em porta >= 3123 (contrato §5).
const MODEL_API_BASE = process.env.MODEL_API_BASE || 'http://127.0.0.1:8080';
const MODEL_DIR = process.env.MODEL_DIR || 'C:\\IAs\\basalt';
const MODEL_PYTHON = process.env.MODEL_PYTHON || path.join(MODEL_DIR, '.venv', 'Scripts', 'python.exe');
// Override completo da linha de comando do start (QA aponta p/ stub).
// Ausente => comando default do contrato §2 (módulo python em MODEL_DIR).
const MODEL_START_CMD = process.env.MODEL_START_CMD || '';
const MODEL_PROBE_TIMEOUT_MS = 1500;   // timeout do probe (AbortController)
const MODEL_HEALTH_TIMEOUT_MS = 500;   // GET /health (progresso) — contrato agent_model_config §1 (≤ 500 ms, best-effort)
const MODEL_STATE_BUDGET_MS = 1950;    // orçamento total do GET /api/model (contrato agent_model_config §1: ≤ 2 s)
const MODEL_SPAWN_WAIT_MS = 500;       // janela p/ capturar falha de spawn (ENOENT etc. ou morte imediata)
const MODEL_NETSTAT_TIMEOUT_MS = 1200; // teto da enumeração netstat (resposta <= 3 s)
const MODEL_KILL_TIMEOUT_MS = 1200;    // teto da espera do taskkill (resposta <= 3 s)
const MODEL_RELEASE_POLL_MS = 250;     // polling da liberação da porta no stop
const MODEL_RELEASE_MAX_MS = 5000;     // teto da espera de liberação (contrato §2)
const MODEL_IDLE_POLL_MS = 20000;      // revalidação lazy da fase idle com child morto

// Porta do alvo do probe derivada de MODEL_API_BASE (alvo do stop/kill).
// BASE sem porta explícita => porta default do protocolo; BASE malformada =>
// 0 (sem tracking de porta — o probe falha e degrada p/ offline).
const MODEL_PORT = (function () {
  try {
    const u = new URL(MODEL_API_BASE);
    if (u.port) return Number(u.port);
    return u.protocol === 'https:' ? 443 : 80;
  } catch {
    return 0;
  }
})();

// Máquina de estados em memória: um lock por vez (idle | starting | stopping)
// + lastOp { ok:false, message, ts } — apenas falhas REAIS de start/stop (probe
// falho nunca vira lastOp/erro). Limpeza do lastOp: nova operação aceita OU
// probe voltar a online (contrato §2/§3).
const modelState = {
  phase: 'idle', // idle | starting | stopping
  phaseSince: Date.now(), // ts da última troca de fase (revalidação lazy)
  child: null,   // ChildProcess trackeado do start próprio (null = nenhum)
  lastOp: null,  // { ok:false, message, ts } | null
};

function modelSetPhase(phase) {
  modelState.phase = phase;
  modelState.phaseSince = Date.now();
}

const MODEL_LOCK_MSG = 'Operação em andamento no Qwen4 — aguarde.';
const MODEL_START_FAIL = 'não foi possível iniciar o Qwen4';
const MODEL_STOP_FAIL = 'não foi possível encerrar o Qwen4';

function modelSetLastOp(message) {
  modelState.lastOp = { ok: false, message, ts: Date.now() };
}

// Child trackeado vivo? exitCode/signalCode null = ainda não saiu.
function modelChildAlive() {
  const c = modelState.child;
  return !!(c && c.pid && c.exitCode === null && c.signalCode === null);
}

// Trackeado: zera a ref quando o child sai (morreu antes de online => o estado
// cai p/ offline no próximo GET, contrato §2) e loga saída/erro 1x.
function modelTrackChild(child) {
  modelState.child = child;
  const isCurrent = () => modelState.child === child;
  child.on('exit', (code, signal) => {
    if (!isCurrent()) return;
    modelState.child = null;
    console.error(`[model] processo do Qwen4 (pid ${child.pid}) saiu — code=${code} signal=${signal}`);
  });
  child.on('error', (err) => {
    if (!isCurrent()) return;
    modelState.child = null;
    console.error(`[model] erro no processo do Qwen4: ${err && err.message ? err.message : err}`);
  });
}

// Motivo curto PT-BR p/ mensagens de erro do contrato (clamp 120 chars).
function modelShortReason(err) {
  const code = err && err.code ? String(err.code) : '';
  if (code === 'ENOENT') return 'executável não encontrado';
  if (code === 'EACCES' || code === 'EPERM') return 'permissão negada';
  const msg = String((err && err.message) || err || 'motivo desconhecido').trim().slice(0, 120);
  return msg || 'motivo desconhecido';
}

// Spawn do processo do modelo. Default (contrato §2): workdir MODEL_DIR, exec
// MODEL_PYTHON, args "-m serve.server --engine-bin <MODEL_DIR>\bin\basalt.exe
// --config <MODEL_DIR>\basalt_config.json" (com MODEL_DIR default, os caminhos
// são exatamente os do contrato). Override MODEL_START_CMD: linha de comando
// completa via cmd.exe /d /s /c — env de config/deploy-teste, NÃO input de
// request (segurança do contrato: sem shell com input externo). Ambos:
// detached/windowsHide/stdio ignore + unref + track de PID. Resolve
// { ok:false, message } se o spawn falhar na janela de espera (ENOENT etc. ou
// o processo morrer na hora — ex.: MODEL_START_CMD inexistente: o cmd.exe sai
// com code!=0 em ~100 ms; isso é falha de start — 500 + lastOp, §2/§3 — e NÃO
// o "morreu durante o load" que cai p/ offline, §2) ou { ok:true } após
// MODEL_SPAWN_WAIT_MS sem erro — start responde <= 3 s. O modelo real demora
// >25 s p/ subir e o stub de QA usa delay >= 1 s: a janela de 500 ms não colide.
function modelSpawn() {
  return new Promise((resolve) => {
    let exec, args;
    const opts = { cwd: MODEL_DIR, detached: true, windowsHide: true, stdio: 'ignore' };
    if (MODEL_START_CMD) {
      // Override = linha de comando completa. windowsVerbatimArguments passa a
      // linha CRAVA pro cmd.exe (o escaping do Node transformaria aspas
      // internas em \" que o cmd não entende — caminhos entre aspas com
      // espaços quebrariam). Envolvemos em um par de aspas externas: o /s do
      // cmd remove exatamente esse par e o resto é interpretado pelo cmd
      // (pipes/rediretores/bat funcionam). Env de config/deploy — NÃO input
      // de request (segurança do contrato: sem shell com input externo).
      exec = process.env.ComSpec || 'cmd.exe';
      args = ['/d', '/s', '/c', '"' + MODEL_START_CMD + '"'];
      opts.windowsVerbatimArguments = true;
    } else {
      exec = MODEL_PYTHON;
      args = [
        '-m', 'serve.server',
        '--engine-bin', path.join(MODEL_DIR, 'bin', 'basalt.exe'),
        '--config', path.join(MODEL_DIR, 'basalt_config.json'),
      ];
    }
    let child;
    try {
      child = spawn(exec, args, opts);
    } catch (err) {
      return resolve({ ok: false, message: modelShortReason(err) });
    }
    let settled = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => done({ ok: true }), MODEL_SPAWN_WAIT_MS);
    timer.unref();
    child.once('error', (err) => {
      if (!settled) return done({ ok: false, message: modelShortReason(err) });
      console.error(`[model] falha de spawn fora da janela: ${err && err.message ? err.message : err}`);
    });
    // Morte DENTRO da janela de spawn => comando falhou na hora (ex.:
    // MODEL_START_CMD inexistente => cmd.exe sai code!=0). Falha de start
    // (500 + lastOp), não o "morreu durante o load" (§2 => offline).
    child.once('exit', (code, signal) => {
      if (settled) return;
      let reason;
      if (typeof code === 'number' && code !== 0) reason = `processo falhou ao iniciar (code ${code})`;
      else if (signal) reason = `processo foi encerrado (sinal ${signal})`;
      else reason = 'processo encerrou imediatamente';
      done({ ok: false, message: reason });
    });
    child.unref();
    modelTrackChild(child);
  });
}

// Probe do modelo (demanda agent_model_config §1 — D2a RIGOROSO): GET
// {MODEL_API_BASE}/v1/models com timeout 1500 ms via AbortController. Entrada
// do modelo (id contendo "qwen4", case-insensitive):
//   status.value === 'loaded'              => 'online'
//   status.value === 'loading'             => 'loading' (carga em curso — inclusive
//                                            start externo, fase idle)
//   'unloaded'|'failed'|entrada ausente    => 'offline'
//   status ausente/desconhecido            => fallback /health (loaded===true &&
//                                            loading===false => online; loading =>
//                                            loading; resto/inacessível => offline —
//                                            nunca afirma online sem prova)
// Qualquer falha (recusa/conexão, timeout, não-200, JSON malformado) => 'offline'.
// Probe NÃO é "erro" (contrato model_toggle §1 — inalterado).
function probeModel() {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ result });
    };
    const ac = new AbortController();
    const timer = setTimeout(() => {
      try { ac.abort(); } catch { /* já finalizado */ }
      done('offline');
    }, MODEL_PROBE_TIMEOUT_MS);
    timer.unref();
    const url = MODEL_API_BASE.replace(/\/+$/, '') + '/v1/models';
    try {
      fetch(url, { signal: ac.signal, headers: { accept: 'application/json' } })
        .then(async (r) => {
          if (!r.ok) return done('offline');
          let body;
          try { body = await r.json(); } catch { return done('offline'); }
          const list = body && Array.isArray(body.data) ? body.data : [];
          const entry = list.find((m) => m && typeof m.id === 'string' && m.id.toLowerCase().includes('qwen4'));
          if (!entry) return done('offline');
          const value = entry.status && typeof entry.status === 'object' ? entry.status.value : undefined;
          if (value === 'loaded') return done('online');
          if (value === 'loading') return done('loading');
          if (value === 'unloaded' || value === 'failed') return done('offline');
          // status ausente/desconhecido — não afirma online sem prova: fallback
          // /health com o tempo restante do orçamento total (best-effort).
          const left = MODEL_STATE_BUDGET_MS - (Date.now() - startedAt);
          if (left <= 50) return done('offline');
          fetchModelHealth(left).then((h) => {
            if (!h.ok || !h.body || typeof h.body !== 'object') return done('offline');
            if (h.body.loading === true) return done('loading');
            if (h.body.loaded === true) return done('online');
            done('offline');
          });
        })
        .catch(() => done('offline'));
    } catch {
      done('offline'); // URL malformada etc. — probe falho é offline, nunca exceção
    }
  });
}

// GET {MODEL_API_BASE}/health — timeout ≤ 500 ms (ou budget restante, o que for
// menor). LÊ O CORPO MESMO EM 503: com a flag --health-loading 503 o basalt
// responde 503 durante o load trazendo os MESMES campos no corpo (investigação,
// handler.py:508-516). Nunca rejeita: inacessível/malformado => { ok:false }.
function fetchModelHealth(budgetMs) {
  const budget = Math.max(1, Math.min(MODEL_HEALTH_TIMEOUT_MS, Number(budgetMs) || MODEL_HEALTH_TIMEOUT_MS));
  return new Promise((resolve) => {
    let settled = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const ac = new AbortController();
    const timer = setTimeout(() => {
      try { ac.abort(); } catch { /* já finalizado */ }
      done({ ok: false });
    }, budget);
    timer.unref();
    const url = MODEL_API_BASE.replace(/\/+$/, '') + '/health';
    try {
      fetch(url, { signal: ac.signal, headers: { accept: 'application/json' } })
        .then(async (r) => {
          let body = null;
          try { body = await r.json(); } catch { /* corpo não-JSON — segue com body:null */ }
          // 503-com-corpo conta como resposta útil (mesmos campos no corpo).
          done({ ok: !!body && typeof body === 'object', status: r.status, body });
        })
        .catch(() => done({ ok: false }));
    } catch {
      done({ ok: false }); // URL malformada etc.
    }
  });
}

// Campo `progress` do 'iniciando' (contrato agent_model_config §1): best-effort
// a partir do /health. percent inteiro 0-100; malformado/ausente/null => null;
// gib numérico opcional. /health inacessível/malformado => null (progresso
// OMITIDO na resposta) — NUNCA conta como falha de consulta.
function healthProgress(h) {
  if (!h || !h.ok || !h.body || typeof h.body !== 'object') return null;
  const p = h.body.percent;
  const percent = typeof p === 'number' && Number.isInteger(p) && p >= 0 && p <= 100 ? p : null;
  const progress = { percent };
  const g = h.body.gib;
  if (typeof g === 'number' && Number.isFinite(g)) progress.gib = g;
  return progress;
}

// PIDs LISTENING na porta via `netstat -ano -p TCP` (contrato §2:
// Get-NetTCPConnection-equivalente). Sem shell; porta numérica validada.
// Falha/timeout => [] (degrada p/ "sem listener" — só afeta o stop).
function modelPortListeners(port) {
  return new Promise((resolve) => {
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return resolve([]);
    let child;
    try {
      child = spawn('netstat.exe', ['-ano', '-p', 'TCP'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return resolve([]);
    }
    let out = '';
    let settled = false;
    const done = (pids) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(pids);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* já morto */ }
      done([]);
    }, MODEL_NETSTAT_TIMEOUT_MS);
    timer.unref();
    child.stdout.on('data', (d) => { out += d; });
    child.stdout.on('error', () => done([]));
    child.on('error', () => done([]));
    child.on('close', () => {
      const pids = [];
      // Linhas tipo: "  TCP  0.0.0.0:8080  0.0.0.0:0  LISTENING  10184"
      // (IPv6 vem colchetado: [::]:8080 — \S* cobre ambos).
      const re = /^\s*TCP(?:v6)?\s+\S*:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/gim;
      let m;
      while ((m = re.exec(out))) {
        if (Number(m[1]) === port) pids.push(Number(m[2]));
      }
      done([...new Set(pids)]);
    });
  });
}

// Espera a liberação da porta do probe (contrato §2, teto 5 s) após o kill.
// Critério de sucesso: porta sem listener E child trackeado morto/ausente.
// Roda em background (a resposta do stop já foi despachada — "confirmação via
// GET"); timeout => fase idle + lastOp falho (GET vira 'erro' enquanto o probe
// indicar offline).
async function modelWaitRelease(port) {
  const deadline = Date.now() + MODEL_RELEASE_MAX_MS;
  for (;;) {
    const listeners = port > 0 ? await modelPortListeners(port) : [];
    if (!listeners.length && !modelChildAlive()) return true;
    const left = deadline - Date.now();
    if (left <= 0) return false;
    await new Promise((r) => setTimeout(r, Math.min(MODEL_RELEASE_POLL_MS, left)));
  }
}

// Kill de ÁRVORE (contrato §2): taskkill /pid <pid> /T /F via spawn — PID
// inteiro validado, sem shell. Resolve { ok:false } só quando o próprio
// taskkill falha ao ser despachado (spawn error); exit code != 0 é ambíguo
// (ex.: processo já morreu) e é resolvido pela espera de liberação.
function modelKillTree(pid) {
  return new Promise((resolve) => {
    if (!Number.isInteger(pid) || pid <= 0) return resolve({ ok: true }); // nada a matar
    let child;
    try {
      child = spawn('taskkill.exe', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } catch (err) {
      return resolve({ ok: false, message: modelShortReason(err) });
    }
    let settled = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => done({ ok: true }), MODEL_KILL_TIMEOUT_MS); // travou: seguir
    timer.unref();
    child.once('error', () => done({ ok: false, message: 'falha ao executar o encerramento (taskkill)' }));
    child.on('exit', () => done({ ok: true })); // 0 = morto; demais => espera decide
  });
}

// POST /api/model/start — resposta <= 3 s, operação assíncrona.
// Probe já online => no-op de sucesso (NÃO reinicia). Lock => 409.
// Falha de spawn => 500 + lastOp. Fase 'starting' só sai p/ online (probe),
// morte do child (cai p/ offline, sem lastOp — contrato §2) ou falha de spawn.
async function modelStartOp() {
  if (modelState.phase !== 'idle') return { status: 409, body: { error: MODEL_LOCK_MSG } };
  const probe = await probeModel(); // <= ~1,6 s — dentro do orçamento de 3 s
  if (probe.result !== 'offline') {
    // 'online' (loaded) => no-op clássico (limpa lastOp — §3). 'loading' (carga
    // em curso, ex. start externo) => também no-op: NÃO spawnar processo
    // duplicado na mesma porta; lastOp só é limpo pelo probe online (§3).
    if (probe.result === 'online') modelState.lastOp = null;
    return { status: 200, body: { ok: true } };
  }
  modelState.lastOp = null; // nova operação aceita => limpeza do lastOp (§3)
  modelSetPhase('starting');
  const spawned = await modelSpawn();
  if (!spawned.ok) {
    modelSetPhase('idle');
    modelSetLastOp(`${MODEL_START_FAIL}: ${spawned.message}.`);
    return { status: 500, body: { error: `${MODEL_START_FAIL}: ${spawned.message}.` } };
  }
  console.log('[model] start aceito — processo do Qwen4 spawnado (fase starting)');
  return { status: 200, body: { ok: true } };
}

// POST /api/model/stop — resposta <= 3 s (kill despachado; confirmação via
// GET). Alvo: PID próprio vivo (start pelo site) OU listener da porta do
// probe (netstat). Nada escutando e nenhum child vivo => no-op 200.
// Lock => 409. Falha de kill conhecida na resposta (taskkill não despacha) =>
// 500 + lastOp; falha posterior (porta não libera em 5 s) => lastOp via
// background (GET 'erro' enquanto o probe indicar offline — §2/§3).
async function modelStopOp() {
  if (modelState.phase !== 'idle') return { status: 409, body: { error: MODEL_LOCK_MSG } };
  const ownPid = modelChildAlive() ? modelState.child.pid : 0;
  const listeners = ownPid ? [] : await modelPortListeners(MODEL_PORT);
  if (!ownPid && !listeners.length) {
    modelState.lastOp = null; // no-op: limpeza de lastOp pendente
    modelState.child = null;
    return { status: 200, body: { ok: true } };
  }
  modelState.lastOp = null; // nova operação aceita => limpeza (§3)
  modelSetPhase('stopping');
  const target = ownPid || listeners[0];
  const kill = await modelKillTree(target);
  if (!kill.ok) {
    modelSetPhase('idle');
    modelSetLastOp(`${MODEL_STOP_FAIL}: ${kill.message}.`);
    return { status: 500, body: { error: `${MODEL_STOP_FAIL}: ${kill.message}.` } };
  }
  console.log(`[model] stop aceito — kill despachado (pid ${target}); aguardando liberação da porta`);
  // Background: fase 'stopping' (GET => 'parando') até liberar (idle) ou 5 s
  // (idle + lastOp). Stop falho com modelo ainda online => GET devolve
  // 'online' (probe online limpa o lastOp — §3) e o FE mantém overlay sticky.
  modelWaitRelease(MODEL_PORT).then((released) => {
    if (modelState.phase !== 'stopping') return; // estado mudou no meio (defensivo)
    modelSetPhase('idle');
    modelState.child = null;
    if (released) {
      console.log('[model] stop concluído — porta do probe liberada');
    } else {
      modelSetLastOp('o processo do Qwen4 não foi encerrado — a porta continua ocupada.');
      console.error('[model] stop falhou: porta ainda ocupada após 5 s');
    }
  });
  return { status: 200, body: { ok: true } };
}

// GET /api/model — resposta sempre <= 2 s (orçamento MODEL_STATE_BUDGET_MS:
// probe <= 1500 ms + /health best-effort <= 500 ms com deadline race). Precedência
// (contrato agent_model_config §1 + model_toggle §1): operação 'parando' > probe
// 'online' > probe 'loading' ('iniciando' + progress — D2a, mesmo fora de fase
// 'starting': start externo na fase idle) > 'erro' (lastOp) > 'offline'.
// Probe online limpa lastOp; spawn morto antes de online cai p/ offline (sem
// lastOp — contrato §2). Progresso é best-effort: deadline atingido ou /health
// inacessível/malformado => responde SEM `progress` (FE degrada).
async function modelGetState() {
  if (modelState.phase === 'stopping') {
    // Revalidação lazy: sem child vivo e fase parada há >= 20 s (rede de
    // segurança p/ wait de liberação órfão; o normal encerra em <= 5 s via
    // wait em background do stop) => confere a porta e converge p/ idle.
    if (
      !modelChildAlive() &&
      MODEL_PORT > 0 &&
      Date.now() - modelState.phaseSince >= MODEL_IDLE_POLL_MS
    ) {
      const listeners = await modelPortListeners(MODEL_PORT);
      if (!listeners.length) modelSetPhase('idle');
    }
    if (modelState.phase === 'stopping') return { state: 'parando' };
  }
  const startedAt = Date.now();
  const probe = await probeModel();
  if (probe.result === 'online') {
    modelState.lastOp = null; // limpeza: probe online (§3)
    if (modelState.phase === 'starting') modelSetPhase('idle'); // child segue trackeado
    return { state: 'online' };
  }
  if (probe.result === 'loading') {
    // D2a: engine em carga => 'iniciando' + progress, INDEPENDENTE de quem
    // spawnou (fase idle = start externo). Tem precedência sobre 'erro';
    // lastOp NÃO é limpo aqui (só probe online limpa — §3).
    if (modelState.phase === 'starting' && !modelChildAlive()) {
      modelSetPhase('idle'); // processo próprio morreu; a carga é de outra origem
    }
    const out = { state: 'iniciando' };
    const left = MODEL_STATE_BUDGET_MS - (Date.now() - startedAt);
    if (left > 50) {
      const progress = healthProgress(await fetchModelHealth(left));
      if (progress) out.progress = progress;
    }
    return out;
  }
  // probe 'offline' — precedência intacta do model_toggle (§1).
  if (modelState.phase === 'starting') {
    if (modelChildAlive()) return { state: 'iniciando' };
    modelSetPhase('idle'); // processo morreu antes de online => offline (§2)
  }
  if (modelState.lastOp) return { state: 'erro', message: modelState.lastOp.message };
  return { state: 'offline' };
}

// ---------- modo de configuração dos modelos (demanda agent-model-config) ----------
// Override do modelo por agente no config do opencode (jsonc) + listagem de
// modelos disponíveis. Contrato congelado: docs/contrato-api.md — seção
// "Demanda agent-model-config". Envs (§4): OPENCODE_CONFIG_FILE (caminho do
// jsonc — QA aponta p/ cópia temp OBRIGATÓRIA; o config real fica intocado) e
// OPENCODE_MODELS_CMD (comando de listagem — QA aponta p/ stub). PROIBIDO
// reiniciar/matar opencode ou engine nessas rotas (§3): escrita é local e a
// listagem é read-only com cache (TTL 10 min + ?refresh=1 — D7a).

// Regex do id "provider/model" — MESMA regex para o parse da listagem (§2) e a
// whitelist do PUT (§3).
const MODEL_ID_RE = /^[a-z0-9-]+\/[a-z0-9._-]+$/;
const MODELS_LIST_TIMEOUT_MS = 8000;         // teto do OPENCODE_MODELS_CMD (§2)
const MODELS_CACHE_TTL_MS = 10 * 60 * 1000;  // cache de SUCESSO — TTL 10 min (D7a)
const MODELS_LIST_MAX_OUT = 4 * 1024 * 1024; // trava defensiva de acumulo de stdout

let modelsCache = null;     // { items, cachedAt } — SOMENTE sucesso (§2)
let modelsInFlight = null;  // promise da listagem em curso (dedupe de concorrentes)

// Dir da instância do site — MESMA regra de agent-defs.js (defsDir) e bridge.js
// (SITE_DIR): SERVE_SITE_DIR resolvido ou <repo>\.instance. Fonte única de
// instanceDir para os endpoints de settings (demanda config-obsidian, contrato
// v1.0 §3.1). `.opencode-site\` (layout pré-migração) NUNCA entra.
function instanceDir() {
  return process.env.SERVE_SITE_DIR
    ? path.resolve(process.env.SERVE_SITE_DIR)
    : path.join(ROOT, '.instance');
}

// Dir de config da instância: <instanceDir>\config\opencode. Resolvedor IRMÃO
// de opencodeConfigFile() SEM fallback global — os endpoints de settings
// (demanda config-obsidian) sempre miram a instância; se o dir não existir, o
// PUT cria via mkdirSync recursive. NUNCA compõe caminho a partir de input do
// usuário (trava estrutural do contrato §"Trava de escrita").
function instanceConfigDir() {
  return path.join(instanceDir(), 'config', 'opencode');
}

// Caminho do config (jsonc) — 3 NÍVEIS (demanda config-obsidian, D1=A + D4;
// resolvido a cada chamada, o env pode variar entre requests em teste isolado):
// (1) OPENCODE_CONFIG_FILE explícito (trim) — precedência intacta (§2);
// (2) instância do site: <instanceDir>\config\opencode\ procura
//     opencode.jsonc e depois opencode.json (existence check; .jsonc vence);
// (3) FALLBACK GLOBAL DOCUMENTADO (contrato): ~/.config/opencode/opencode.jsonc
//     (fallback opencode.json) — comportamento histórico; usado apenas quando a
//     instância não tem config. Consumidores: readOpenCodeConfig() (GET/PUT
//     /api/model-config) + boot log. A normalização D1-A do
//     config-site\opencode.jsonc (JSON puro nesta branch) remove a causa da
//     regressão de parse do jsonc da instância (Sync-Config propaga no
//     próximo start do serve).
function opencodeConfigFile() {
  const explicit = String(process.env.OPENCODE_CONFIG_FILE || '').trim();
  if (explicit) return explicit;
  const instCfg = instanceConfigDir();
  const instJsonc = path.join(instCfg, 'opencode.jsonc');
  if (fs.existsSync(instJsonc)) return instJsonc;
  const instJson = path.join(instCfg, 'opencode.json');
  if (fs.existsSync(instJson)) return instJson;
  // Fallback global DOCUMENTADO (contrato config-obsidian): ausente => leitura
  // falha => 5xx.
  const dir = path.join(os.homedir(), '.config', 'opencode');
  const jsonc = path.join(dir, 'opencode.jsonc');
  if (fs.existsSync(jsonc)) return jsonc;
  return path.join(dir, 'opencode.json'); // fallback (§2) — ausente => leitura falha => 5xx
}

// Leitura FRESCA do config a cada request (§2 — sem cache). O jsonc atual é
// JSON puro (investigação) — JSON.parse sem suporte a comentários. Resolve
// { json, file } ou { error } PT-BR (ilegível/malformado/não-objeto => 5xx — §2).
function readOpenCodeConfig() {
  const file = opencodeConfigFile();
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { error: `não foi possível ler a configuração do opencode: ${modelShortReason(err)}` };
  }
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    return { error: 'não foi possível ler a configuração do opencode: JSON malformado' };
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return { error: 'não foi possível ler a configuração do opencode: formato inesperado' };
  }
  return { json, file };
}

// Execução do comando de listagem (default `cmd /c opencode models`): comando
// de ENV fixo (NUNCA input de request — segurança §2), via cmd.exe /d /s /c
// com verbatim (mesmo padrão do MODEL_START_CMD). Timeout 8 s (mata a árvore).
// Resolve { items } (linhas trimadas casando MODEL_ID_RE) ou { error } PT-BR —
// nunca lança.
function runModelsListCmd() {
  return new Promise((resolve) => {
    const cmd = String(process.env.OPENCODE_MODELS_CMD || '').trim() || 'cmd /c opencode models';
    let child;
    try {
      const exec = process.env.ComSpec || 'cmd.exe';
      child = spawn(exec, ['/d', '/s', '/c', '"' + cmd + '"'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsVerbatimArguments: true,
      });
    } catch (err) {
      return resolve({ error: `não foi possível executar a listagem de modelos (${modelShortReason(err)})` });
    }
    let out = '';
    let settled = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* já morto */ }
      modelKillTree(child.pid); // árvore cmd -> filho real (fire-and-forget)
      done({ error: 'a lista de modelos do opencode não respondeu a tempo' }); // literal fixo (§2)
    }, MODELS_LIST_TIMEOUT_MS);
    timer.unref();
    child.stdout.on('data', (d) => {
      if (out.length < MODELS_LIST_MAX_OUT) out += d;
    });
    child.stdout.on('error', () => done({ error: 'não foi possível ler a saída da listagem de modelos' }));
    child.on('error', () => done({ error: 'não foi possível executar a listagem de modelos' }));
    child.on('close', (code) => {
      if (code !== 0) return done({ error: `a lista de modelos do opencode falhou (código ${code})` });
      const items = [];
      // BOM eventual + split tolerante (\r\n | \r | \n); linhas trimadas casando a regex.
      const text = out.charCodeAt(0) === 0xfeff ? out.slice(1) : out;
      for (const line of text.split(/\r\n|\r|\n/)) {
        const t = line.trim();
        if (t && MODEL_ID_RE.test(t)) items.push(t);
      }
      if (!items.length) return done({ error: 'a lista de modelos do opencode veio vazia ou fora do formato' });
      done({ items });
    });
  });
}

// Listagem de modelos com cache de SUCESSO (TTL 10 min). force (?refresh=1)
// ignora o cache (§2). FALHA (exit≠0/timeout/vazia) NUNCA cacheia:
// items:null + error PT-BR e NÃO serve cache vencido (§2, literal).
// Chamadas concorrentes caronam a mesma listagem em curso. Mesma fonte para o
// GET (§2) e a whitelist do PUT (§3).
async function listOpenCodeModels(force) {
  if (!force && modelsCache && Date.now() - modelsCache.cachedAt < MODELS_CACHE_TTL_MS) {
    return { items: modelsCache.items, error: null, cachedAt: modelsCache.cachedAt };
  }
  if (!modelsInFlight) {
    modelsInFlight = runModelsListCmd().finally(() => { modelsInFlight = null; });
  }
  const r = await modelsInFlight;
  if (r && Array.isArray(r.items) && r.items.length) {
    modelsCache = { items: r.items, cachedAt: Date.now() };
    return { items: modelsCache.items, error: null, cachedAt: modelsCache.cachedAt };
  }
  return {
    items: null,
    error: (r && r.error) || 'não foi possível listar os modelos do opencode',
    cachedAt: modelsCache ? modelsCache.cachedAt : null,
  };
}

// GET /api/model-config(?refresh=1) — 200 §2:
// { globalModel, agents:[{id, model}|null ... ordem alfabética], models:{items, error, cachedAt} }
// agents = MESMA fonte do agent-defs (scanDefs — scan de ~/.config/opencode/
// agents/*.md, ordem alfabética; sem hardcode — §2). Config fresco do disco a
// cada request. Parcial (lista falhou) => 200 com models.items:null + error;
// total (config ilegível) => 5xx PT-BR. Orçamento: < 1 s cache quente; ~8 s
// pior caso (CLI fria) — nunca bloqueia o opencode.
async function modelConfigGet(url) {
  const refresh = url.searchParams.get('refresh') === '1';
  const cfg = readOpenCodeConfig();
  if (cfg.error) return { status: 500, body: { error: cfg.error } };
  let defs = [];
  try {
    defs = scanDefs();
  } catch {
    defs = []; // defensivo — scanDefs nunca lança (o do agent-defs.js)
  }
  const agentSection =
    cfg.json.agent && typeof cfg.json.agent === 'object' && !Array.isArray(cfg.json.agent) ? cfg.json.agent : {};
  const agents = defs.map((d) => {
    const a = agentSection[d.id];
    const model = a && typeof a === 'object' && typeof a.model === 'string' ? a.model : null;
    return { id: d.id, model };
  });
  // F6/D5+P2 (demanda config-provedores §5 — ÚNICA mudança nas rotas
  // PRESERVADAS INTACTAS): união determinística com os modelos dos providers
  // resolvidos na instância (provider-overrides.json + jsonc da instância —
  // chave completa por D5-exec). Shape/literais/cache da resposta inalterados;
  // falha da CLI (items:null) preserva o shape intacto (sem merge).
  const models = mergeInstanceModels(await listOpenCodeModels(refresh), cfg.json);
  return {
    status: 200,
    body: {
      globalModel: typeof cfg.json.model === 'string' ? cfg.json.model : null,
      agents,
      models,
    },
  };
}

// PUT /api/model-config — corpo { agents:{ <id>: "<provider/model>" | null } }
// (§3; FE envia SOMENTE os staged; BE aceita subconjunto dos ids conhecidos).
// TUDO-OU-NADA: valida ANTES de gravar — id ∉ defs conhecidos => 400
// `agente desconhecido: <id>`; valor não-null fora da whitelist/regex => 400
// `modelo indisponível: <modelo>` (C18/§5.3 — a mensagem leva o MODELO recebido,
// não o id do agente); whitelist TOTALMENTE indisponível (sem cache e
// CLI falhou) e há valor não-null => 503 `lista de modelos indisponível —
// tente novamente.`. Qualquer entrada inválida => NADA é gravado. Entradas
// checam em ordem alfabética de id (determinístico). Lock de escrita única =>
// 409 `operação de configuração em andamento — aguarde`. Sucesso 200
// { ok:true } SEM echo (§3 — FE refaz o GET). NUNCA reinicia/mata opencode
// ou engine (§3).
let configWriteLock = false;

// Merge cirúrgico sobre clone profundo do jsonc atual (§3/B3): SOMENTE
// agent.<id>.model (set/delete) + remoção de agent.<id> que ficou vazio
// (+ container agent vazio). Nunca reescreve $schema/provider/mcp/outras
// chaves/objetos de outros agentes. extras do agente-alvo permanecem
// (campo a campo — C17). EXTENSÃO (demanda config-agentes-modelos §3.5 4a):
// `globalModel` undefined (default — rota ANTIGA) = escopo global NÃO tocado;
// string = define a chave top-level `model`; null = remove a chave (apenas
// quando o patch tocou globalModel —PUT /api/settings/agents).
function surgicalModelMerge(base, entries, globalModel) {
  const next = JSON.parse(JSON.stringify(base)); // jsonc é JSON puro — clone estável
  if (globalModel !== undefined) {
    if (globalModel === null) delete next.model; // limpa o global (patch tocou)
    else next.model = globalModel; // define o global (patch tocou)
  }
  for (const e of entries) {
    if (e.value === null) {
      const cur = next.agent && typeof next.agent === 'object' && !Array.isArray(next.agent)
        ? next.agent[e.id]
        : undefined;
      if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
        delete cur.model; // só a chave model — campos extras do agente permanecem
        if (Object.keys(cur).length === 0) delete next.agent[e.id]; // objeto vazio sai (§3)
        if (Object.keys(next.agent).length === 0) delete next.agent; // container vazio sai
      }
      continue;
    }
    if (!next.agent || typeof next.agent !== 'object' || Array.isArray(next.agent)) next.agent = {};
    const cur = next.agent[e.id];
    if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
      cur.model = e.value; // merge campo a campo — resto do objeto intacto
    } else {
      next.agent[e.id] = { model: e.value }; // cria (ou substitui objeto malformado)
    }
  }
  return next;
}

// Asserções do merge (§3/B3 item 3) — roda sobre (orig, serialized, next,
// entries) ANTES de gravar: serialized re-parseia e é idêntico a next; chaves
// top-level fora de `agent` intactas; sem chaves novas inesperadas; agentes
// não-tocados intactos; cada id tocado no estado esperado (null => chave model
// ausente; objeto que só tinha model => removido; valor => aplicado). Qualquer
// divergência lança — o chamador aborta e preserva o original.
// EXTENSÃO (demanda config-agentes-modelos §3.5 4a): `globalModel`
// undefined (default — rota ANTIGA) = escopo global NÃO tocado (a chave
// top-level `model` tem de sair idêntica); string = estado esperado aplicado;
// null = chave `model` removida (criar chave nova é legítimo nesse escopo).
function assertSurgicalMerge(orig, serialized, next, entries, globalModel) {
  const reparsed = JSON.parse(serialized);
  if (JSON.stringify(reparsed) !== JSON.stringify(next)) throw new Error('re-serialize divergente');
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  for (const k of Object.keys(orig)) {
    if (k === 'agent') continue;
    if (k === 'model' && globalModel !== undefined) continue; // escopo tocado
    if (!(k in next)) throw new Error(`chave perdida: ${k}`);
    if (!same(orig[k], next[k])) throw new Error(`chave alterada: ${k}`);
  }
  for (const k of Object.keys(next)) {
    if (k === 'agent') continue;
    if (k === 'model' && globalModel !== undefined) continue; // escopo tocado (chave nova legítima)
    if (!(k in orig)) throw new Error(`chave inesperada: ${k}`);
  }
  // Escopo do model global — só quando o patch tocou (extensão §3.5 4a).
  if (globalModel !== undefined) {
    if (globalModel === null) {
      if ('model' in next) throw new Error('global model não removido');
    } else if (next.model !== globalModel) {
      throw new Error('global model não aplicado');
    }
  }
  const oAgent = orig.agent && typeof orig.agent === 'object' && !Array.isArray(orig.agent) ? orig.agent : {};
  const nAgent = next.agent && typeof next.agent === 'object' && !Array.isArray(next.agent) ? next.agent : {};
  const touched = new Set(entries.map((e) => e.id));
  for (const k of Object.keys(oAgent)) {
    if (touched.has(k)) continue;
    if (!(k in nAgent)) throw new Error(`agente perdido: ${k}`);
    if (!same(oAgent[k], nAgent[k])) throw new Error(`agente alterado: ${k}`);
  }
  for (const k of Object.keys(nAgent)) {
    if (!touched.has(k) && !(k in oAgent)) throw new Error(`agente inesperado: ${k}`);
  }
  for (const e of entries) {
    const a = nAgent[e.id];
    if (e.value === null) {
      const o = oAgent[e.id];
      const hadObj = o && typeof o === 'object' && !Array.isArray(o);
      if (hadObj && Object.keys(o).length === 1 && Object.prototype.hasOwnProperty.call(o, 'model')) {
        if (a !== undefined) throw new Error(`objeto vazio não removido: ${e.id}`);
      } else if (a !== undefined && Object.prototype.hasOwnProperty.call(a, 'model')) {
        throw new Error(`override não removido: ${e.id}`);
      }
    } else if (!a || typeof a !== 'object' || a.model !== e.value) {
      throw new Error(`override não aplicado: ${e.id}`);
    }
  }
}

// Escrita defensiva (§3/B3): (1) backup do arquivo ATUAL em <file>.bak
// (sobrescreve a cada escrita) ANTES de qualquer mudança; (2) merge cirúrgico
// + re-serialização JSON indent 2 + \n final (jsonc atual é JSON puro — não
// introduz comentários); (3) re-parse + asserções ANTES de gravar; (4) grava
// via <file>.tmp + rename (mesmo volume => troca quase atômica no Windows).
// Qualquer falha (backup/leitura/parse/validação/gravação) => 500 PT-BR com
// o ORIGINAL preservado (tmp removido). Nunca reinicia opencode/engine (§3).
// `globalModel` opcional (undefined = escopo global intocado — rota ANTIGA;
// extensão config-agentes-modelos §3.5 4a).
function writeConfigSafely(file, orig, entries, globalModel) {
  const fail = (err) => modelConfigWriteErr(err);
  let next;
  let serialized;
  try {
    next = surgicalModelMerge(orig, entries, globalModel);
    serialized = JSON.stringify(next, null, 2) + '\n';
    assertSurgicalMerge(orig, serialized, next, entries, globalModel);
  } catch (err) {
    return fail(err);
  }
  try {
    fs.copyFileSync(file, file + '.bak'); // (1) backup — sobrescreve a cada escrita
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, serialized, 'utf8');
    fs.renameSync(tmp, file); // troca sobre o alvo
  } catch (err) {
    try { fs.rmSync(file + '.tmp', { force: true }); } catch { /* nada a limpar */ }
    // Rename falhou => original intacto; falha no write tmp => original intacto;
    // falha após rename concluído é improvável (writeFileSync já terminou).
    return fail(err);
  }
  return { status: 200, body: { ok: true } };
}

function modelConfigWriteErr(err) {
  const reason = err && err.message ? String(err.message).trim().slice(0, 120) : 'motivo desconhecido';
  return { status: 500, body: { error: `não foi possível gravar a configuração: ${reason || 'motivo desconhecido'}` } };
}

async function modelConfigPut(body) {
  if (configWriteLock) {
    return { status: 409, body: { error: 'operação de configuração em andamento — aguarde' } };
  }
  configWriteLock = true; // lock da operação inteira (validação + escrita — §3)
  try {
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        !body.agents || typeof body.agents !== 'object' || Array.isArray(body.agents)) {
      return { status: 400, body: { error: 'corpo inválido — envie { "agents": { "<id>": "<modelo>" | null } }' } };
    }
    // Ordenação alfabética determinística (§3) + forma de objeto {id, value}
    // esperada por surgicalModelMerge/assertSurgicalMerge.
    const entries = Object.entries(body.agents)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([id, value]) => ({ id, value }));
    if (!entries.length) return { status: 200, body: { ok: true } }; // nada a fazer — arquivo intocado
    // Ids conhecidos = MESMA fonte dos agents do GET (scanDefs — sem hardcode).
    let defs = [];
    try {
      defs = scanDefs();
    } catch {
      defs = [];
    }
    const knownIds = new Set(defs.map((d) => d.id));
    // Validação TUDO-OU-NADA antes de qualquer escrita (§3). Whitelist: cache
    // válido senão CLI (≤ 8 s — dentro do orçamento de ~15 s do FE, §3). Lista
    // totalmente indisponível só importa quando há valor não-null (limpar
    // override não depende da lista).
    let whitelist = null;
    let whitelistLoaded = false;
    for (const { id: agentId, value } of entries) {
      if (!knownIds.has(agentId)) {
        return { status: 400, body: { error: `agente desconhecido: ${agentId}` } };
      }
      if (value === null) continue;
      if (typeof value !== 'string' || !MODEL_ID_RE.test(value)) {
        return { status: 400, body: { error: `modelo indisponível: ${value}` } }; // C18: o MODELO, não o id
      }
      if (!whitelistLoaded) {
        const list = await listOpenCodeModels(false);
        whitelist = Array.isArray(list.items) ? list.items : null;
        whitelistLoaded = true;
      }
      if (whitelist === null) {
        return { status: 503, body: { error: 'lista de modelos indisponível — tente novamente.' } };
      }
      if (!whitelist.includes(value)) {
        return { status: 400, body: { error: `modelo indisponível: ${value}` } }; // C18: o MODELO, não o id
      }
    }
    // Convergência no helper único (D2-A — demanda config-agentes-modelos
    // §3.5): o override de modelo também é persistido em data\agent-overrides.json
    // (prompt das entradas tocadas fica intocado — mergeAgentOverridesPatch).
    // data\ é gravado ANTES da instância ("persistence-first" — §3.5): falha =>
    // 500 com literal congelado, nada aplicado na instância.
    const ovPatch = { agents: {} };
    for (const e of entries) ovPatch.agents[e.id] = { model: e.value };
    const savedOv = saveAgentOverrides(mergeAgentOverridesPatch(loadAgentOverrides(), ovPatch));
    if (!savedOv.ok) return modelConfigWriteErr(savedOv.err);
    // Config fresco no momento da escrita (fonte única — sem eco do GET).
    const cfg = readOpenCodeConfig();
    if (cfg.error) return modelConfigWriteErr(new Error(cfg.error));
    return writeConfigSafely(cfg.file, cfg.json, entries); // globalModel intocado (rota ANTIGA)
  } finally {
    configWriteLock = false;
  }
}

// Roteamento interno das rotas /api/model* feito em handleApi (dispatch por
// pathname, como o resto da API). Segurança (contrato §2): rotas SEM
// parâmetros de request, sem corpo e sem shell com input externo — respostas
// são shapes estáticos do contrato.

// ---------- Configurações -> Agentes (demanda config-agentes-modelos) ----------
// Overrides de modelo/prompt por agente (tela Configurações — Entrega 2).
// Contrato congelado: docs/contrato-api.md — seção "Demanda
// config-agentes-modelos" (v2.0, 2026-12-23). Helper ÚNICO de escrita
// (trava D2-A): a rota ANTIGA (PUT /api/model-config — shape/status 100%
// congelado) e as rotas novas (GET|PUT /api/settings/agents + DELETE
// /api/settings/agents/<agent_id>) convergem na MESMA persistência:
//   (1) data\agent-overrides.json — fonte de sobrevivência entre restarts do
//       serve; o passo irmão Apply-Agent-Overrides (scripts\start-serve.ps1)
//       a reaplica por cima da cópia limpa do Sync-Config no start (no-op
//       silencioso quando ausente);
//   (2) instância (efeito imediato — D2-A): opencode.jsonc (merge cirúrgico
//       estendido — surgicalModelMerge/writeConfigSafely) +
//       agents\<agent_id>.md (SOMENTE o corpo; frontmatter byte-intacto —
//       trava D4; nunca re-serializa YAML; protege permissions multi-line).
// Alvos de escrita FECHADOS (trava estrutural — precedente config-obsidian):
// data\agent-overrides.json (+env AGENTS_OVERRIDES_FILE), o jsonc resolvido
// por opencodeConfigFile() e <instanceConfigDir()>\agents\<id-validado>.md
// (id da whitelist scanDefs — caminho NUNCA composto de input). Escrita em
// global ~\.config\opencode\**, config-site\ (FONTE DE LEITURA p/
// restauração/Sync), .opencode-site\, vault, DB global e bridge.js é
// IMPOSSÍVEL por construção. Lock ÚNICO = configWriteLock (compartilhado
// com o PUT antigo — §3.4; yield setImmediate após readBody — precedente
// settingsObsidianPut); settingsWriteLock (Obsidian) continua SEPARADO
// (outro artefato). GETs são read-only (SEM lock) e espelham o disco —
// jamais rejeitam valor "estranho" (EB7); data\ corrompido na leitura
// degrada em silêncio p/ "sem override" campo a campo (EB14 — precedente
// loadSettings). Nunca gravar segredos; jsonc (apiKey) jamais é ecoado.

// Arquivo de overrides — env AGENTS_OVERRIDES_FILE (QA ⇒ temp 100% isolado;
// trim — mesmo padrão de opencodeConfigFile/SETTINGS_DATA_FILE). Resolvido no
// boot (padrão DATA_FILE/SETTINGS_FILE/CHAT_DB_FILE). Default:
// <repo>\data\agent-overrides.json (gitignored via data/ — .gitignore).
const AGENTS_OVERRIDES_FILE =
  String(process.env.AGENTS_OVERRIDES_FILE || '').trim() ||
  path.join(ROOT, 'data', 'agent-overrides.json');

// Teto do prompt (§2.3/§3.2 — CONGELADO; o literal do 400 leva o número).
const PROMPT_MAX_CHARS = 200000;

// Literais CONGELADOS das rotas novas (contrato §3 — não parameterizar).
const AGENTS_BODY_INVALID = 'corpo inválido — envie { "globalModel": "<modelo>"|null, "agents": { "<id>": { "model": "<modelo>"|null, "prompt": "<texto>"|null } } }';
const AGENTS_PROMPT_INVALID = 'prompt inválido — envie uma string de até 200000 caracteres';
// Note de sucesso do PUT novo (paralelo ao OBS_SAVE_NOTE da Entrega 1):
const AGENTS_SAVE_NOTE = 'Configuração salva. As mudanças de modelo e de prompt valem após reiniciar o serve do site (scripts\\start-serve.ps1) — o site não reinicia o opencode automaticamente.';

// ---- data\agent-overrides.json (fonte de sobrevivência — §2.0) ----

// Leitura -> { globalModel: string|null, agents: { id: { model?, prompt? } } }.
// Ausente/corrompido/ilegível => degrada campo a campo p/ "sem override" EM
// SILÊNCIO (EB14 — precedente loadSettings); nunca lança. Tolerante: valores
// "estranhos" no disco são espelhados, nunca rejeitados (EB7 — a leitura não
// valida nem reescreve). shape: { globalModel, agents: { <id>: { model, prompt } } }
// — campos null/ausentes são a própria limpeza.
function loadAgentOverrides() {
  let json = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(AGENTS_OVERRIDES_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) json = parsed;
  } catch {
    json = null; // ausente/corrompido — zero overrides (silêncio; EB14)
  }
  const out = { globalModel: null, agents: {} };
  if (!json) return out;
  if (typeof json.globalModel === 'string') out.globalModel = json.globalModel;
  const ag = json.agents && typeof json.agents === 'object' && !Array.isArray(json.agents) ? json.agents : {};
  for (const [id, entry] of Object.entries(ag)) {
    if (!id || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const e = {};
    if (typeof entry.model === 'string') e.model = entry.model;
    if (typeof entry.prompt === 'string') e.prompt = entry.prompt; // "" é válido (corpo vazio)
    if (e.model !== undefined || e.prompt !== undefined) out.agents[id] = e;
  }
  return out;
}

// Merge do patch do PUT sobre o estado atual (§2.0): campos NÃO-tocados
// permanecem; null limpa a chave correspondente (model => herda o global;
// prompt => volta ao corpo versionado). patch = { globalModel?: string|null,
// agents?: { id: { model?: string|null, prompt?: string|null } } }. A rota
// ANTIGA monta o mesmo patch com { model: value } por id (prompt intocado —
// convergência D2-A). Auto-limpeza: entrada sem chaves efetivas é removida.
function mergeAgentOverridesPatch(state, patch) {
  const next = { globalModel: state.globalModel, agents: {} };
  for (const [id, e] of Object.entries(state.agents)) next.agents[id] = { ...e };
  if (patch.globalModel !== undefined) {
    next.globalModel = typeof patch.globalModel === 'string' && patch.globalModel ? patch.globalModel : null;
  }
  if (patch.agents) {
    for (const [id, pe] of Object.entries(patch.agents)) {
      if (!pe || typeof pe !== 'object') continue;
      const cur = next.agents[id] || {};
      if (pe.model !== undefined) {
        if (typeof pe.model === 'string' && pe.model) cur.model = pe.model;
        else delete cur.model; // null => limpa override do agente (herda o global)
      }
      if (pe.prompt !== undefined) {
        if (typeof pe.prompt === 'string') cur.prompt = pe.prompt;
        else delete cur.prompt; // null => limpa corpo (restaura de config-site\)
      }
      if (cur.model === undefined && cur.prompt === undefined) delete next.agents[id];
      else next.agents[id] = cur;
    }
  }
  return next;
}

// Escrita do data\ (§2.0): overwrite TOTAL (patch já mesclado pelo chamador),
// indent 2 + \n final (precedente settings — overwrite total SEM debounce).
// Auto-limpeza (CONGELADO §1.4/§2.0): campos null/ausentes somem; entrada sem
// chaves efetivas => removida; estado no-op (globalModel null + agents
// vazio) => ARQUIVO REMOVIDO ("ausente == zero overrides" — torna o no-op do
// start trivialmente testável). Retorna { ok:true, removed } | { ok:false, err }.
function saveAgentOverrides(state) {
  const agents = {};
  for (const [id, entry] of Object.entries(state.agents || {})) {
    if (!id) continue;
    const e = {};
    if (typeof entry.model === 'string' && entry.model) e.model = entry.model;
    if (typeof entry.prompt === 'string') e.prompt = entry.prompt;
    if (e.model !== undefined || e.prompt !== undefined) agents[id] = e;
  }
  const globalModel = typeof state.globalModel === 'string' && state.globalModel ? state.globalModel : null;
  if (globalModel === null && Object.keys(agents).length === 0) {
    try { fs.rmSync(AGENTS_OVERRIDES_FILE, { force: true }); } catch { /* já ausente */ }
    return { ok: true, removed: true };
  }
  try {
    fs.mkdirSync(path.dirname(AGENTS_OVERRIDES_FILE), { recursive: true });
    fs.writeFileSync(AGENTS_OVERRIDES_FILE, JSON.stringify({ globalModel, agents }, null, 2) + '\n', 'utf8');
  } catch (err) {
    return { ok: false, err };
  }
  return { ok: true, removed: false };
}

// ---- md do agente na instância (trava D4 — frontmatter byte-intacto) ----

// Leitura crua de um texto de md de agente; null se ausente/ilegível (sem
// validação de frontmatter — a chamada decide o que fazer com malformado).
function readAgentMdAny(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

// Normalização do corpo do prompt (§3.3/EB17 — CONGELADO): CRLF -> LF; UM
// ÚNICO \n no final (prompt sem conteúdo => corpo vazio, SEM \n). O round-
// trip de prompt legítimo (LF, \n final único) é byte-idêntico (AC-5.10).
function normalizePromptBody(p) {
  let s = String(p).replace(/\r\n/g, '\n');
  s = s.replace(/\n+$/, '');
  return s ? s + '\n' : '';
}

// Escrita do md do agente (4b — §3.3): frontmatter VERBATIM (frontmatterRaw
// de agent-defs — byte a byte, inclui \r de CRLF; NUNCA re-serializa YAML;
// protege permissions multi-line — D4) + corpo normalizado.
//  mode 'prompt'  => substitui o corpo; fonte de frontmatter: [alvo da
//                    instância — preserva edições manuais legítimas,
//                    config-site\, defsDir() resolvido]. Alvo ausente =>
//                    mkdir recursivo (precedente settings) + seeding pela
//                    mesma cadeia (§2.3 — o id já passou pela whitelist
//                    scanDefs, então a cadeia SEMPRE tem fonte legível).
//  mode 'restore' => cópia INTEGRAL (byte a byte) da 1ª fonte legível
//                    [config-site\, defsDir()] — DELETE (§2.4) e prompt:null
//                    (§2.3): devolve frontmatter+corpo ao estado
//                    versionado. O alvo sujo fica DE FORA da cadeia de
//                    restore (o estado versionado É a cópia limpa); G3
//                    transitório = defsDir() resolve o que existir.
// Falha => { ok:false, err } (tmp removido; original preservado) — o
// chamador mapeia p/ 500 com o literal cabível (PUT md => "aplicar o prompt
// do agente"; DELETE => "gravar a configuração"); data\ já gravado
// permanece (retry idempotente; sem rollback — padrão settings :1875-1883).
function applyAgentMdFile(id, mode, promptText) {
  const target = path.join(instanceConfigDir(), 'agents', id + '.md');
  const csText = readAgentMdAny(path.join(ROOT, 'config-site', 'agents', id + '.md'));
  let defsText = null;
  try { defsText = readAgentRaw(id); } catch { defsText = null; }
  const sources = mode === 'restore' ? [csText, defsText] : [readAgentMdAny(target), csText, defsText];
  let content;
  if (mode === 'restore') {
    content = sources.find((t) => t !== null && t !== undefined);
    if (content === undefined) return { ok: false, err: new Error('fonte de restauração indisponível') };
  } else {
    let fmRaw = null;
    for (const t of sources) {
      if (t === null || t === undefined) continue;
      let raw;
      try { raw = frontmatterRaw(t); } catch { raw = null; }
      if (raw) { fmRaw = raw.fmRaw; break; }
    }
    if (fmRaw === null) return { ok: false, err: new Error('frontmatter de origem indisponível') };
    content = fmRaw + '\n' + normalizePromptBody(promptText);
  }
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = target + '.tmp';
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, target); // troca sobre o alvo (precedente writeConfigSafely)
  } catch (err) {
    try { fs.rmSync(target + '.tmp', { force: true }); } catch { /* nada a limpar */ }
    return { ok: false, err };
  }
  return { ok: true };
}

// ---- rotas novas: GET|PUT /api/settings/agents + DELETE .../<agent_id> ----

// GET /api/settings/agents (§2.1) — read-only, SEM lock. 200 {agents:[...]}
// com os itens alfabéticos (fonte scanDefs() — sem hardcode; scanDefs já
// filtra .md malformado/ilegível em silêncio — agente AUSENTE é o contrato).
// model EFETIVO = agent.<agent_id>.model do config resolvido via
// opencodeConfigFile() (MESMA resolução do GET /api/model-config —
// string|null); overridden = boolean (qualquer override local em data\ —
// model e/ou prompt); permissions = linhas VERBATIM do bloco (ausente =>
// []); prompt = corpo EFETIVO verbatim (override de data\ tem precedência
// sobre o md da instância — EB6); modelInFrontmatter = D1-A (chave top-level
// model: no cabeçalho => aviso EXPLÍCITO na UI). Erros: config
// ilegível/malformado => 500 MESMO literal do GET atual (cfg.error). A
// lista de modelos e o globalModel NÃO são duplicados aqui (fonte única:
// GET /api/model-config — §2.2).
function buildAgentsList() {
  const cfg = readOpenCodeConfig();
  if (cfg.error) return { status: 500, body: { error: cfg.error } };
  let defs = [];
  try {
    defs = scanDefs();
  } catch {
    defs = []; // defensivo — scanDefs nunca lança
  }
  const agentSection =
    cfg.json.agent && typeof cfg.json.agent === 'object' && !Array.isArray(cfg.json.agent) ? cfg.json.agent : {};
  const ov = loadAgentOverrides();
  const agents = [];
  for (const d of defs) {
    let detail = null;
    try {
      detail = readAgentFile(d.id);
    } catch {
      detail = null;
    }
    if (!detail) continue; // ilegível/malformado entre scanDefs e aqui — silêncio (EB2)
    const a = agentSection[d.id];
    const ovr = ov.agents[d.id] || {};
    agents.push({
      id: d.id,
      name: nameFor(d.id),
      model: a && typeof a === 'object' && typeof a.model === 'string' ? a.model : null,
      overridden: ovr.model !== undefined || ovr.prompt !== undefined,
      description: d.description || '',
      mode: d.mode || '',
      color: d.color || '',
      permissions: Array.isArray(detail.permissions) ? detail.permissions : [],
      prompt: ovr.prompt !== undefined ? ovr.prompt : detail.prompt,
      modelInFrontmatter: !!detail.modelInFrontmatter,
    });
  }
  return { status: 200, body: { agents } };
}

// PUT /api/settings/agents (§2.3/§3.5 — ordem CONGELADA): lock (antes do
// primeiro await) -> readBody (yield setImmediate — mesmo raciocínio do
// settingsObsidianPut: alcançabilidade determinística do 409) -> FASE A
// estrutural (tipos dos campos conhecidos; chaves desconhecidas IGNORADAS —
// leniente) -> FASE B por id ALFABÉTICO (id -> model do id; model global por
// último; whitelist preguiçosa — limpar/clear não depende da lista) ->
// (3) data\ (persistence-first) -> (4a) jsonc (merge cirúrgico estendido;
// globalModel só quando o patch tocou; pulado quando nenhuma ação toca o
// jsonc) -> (4b) md (prompt por agente; frontmatter VERBATIM; prompt:null
// restaura o estado versionado; alvo ausente => nada a limpar) -> 200
// {ok:true, note}. Sem ação efetiva (nenhum campo enviado) => 200 {ok:true}
// SEM note e SEM tocar arquivo (precedente modelConfigPut). 500 mapping:
// data\/jsonc => literal "gravar a configuração"; md (e só md) => "aplicar o
// prompt do agente" (data\ já gravado PERMANECE — retry idempotente; sem
// rollback automático — padrão settings).
async function agentsSettingsPut(req) {
  if (configWriteLock) {
    return { status: 409, body: { error: 'operação de configuração em andamento — aguarde' } };
  }
  configWriteLock = true; // lock da operação inteira (validação + escrita — §3)
  try {
    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      return { status: 400, body: { error: err.message } }; // JSON inválido/payload muito grande
    }
    // Ceder o event loop UMA vez com o lock já adquirido (precedente
    // settingsObsidianPut — PUT concorrente alcanza a checagem do lock).
    await new Promise((r) => setImmediate(r));
    // ---- FASE A: estrutural (tudo-ou-nada; literais CONGELADOS) ----
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { status: 400, body: { error: AGENTS_BODY_INVALID } };
    }
    const hasGlobal = body.globalModel !== undefined;
    if (hasGlobal && body.globalModel !== null && typeof body.globalModel !== 'string') {
      return { status: 400, body: { error: AGENTS_BODY_INVALID } };
    }
    const hasAgents = body.agents !== undefined;
    if (hasAgents && (!body.agents || typeof body.agents !== 'object' || Array.isArray(body.agents))) {
      return { status: 400, body: { error: AGENTS_BODY_INVALID } };
    }
    // Entradas canônicas { id, model?, prompt? } — tipos dos campos
    // conhecidos rejeitados; chaves desconhecadas ignoradas (leniente).
    const entries = [];
    if (hasAgents) {
      for (const [id, pe] of Object.entries(body.agents)) {
        if (!pe || typeof pe !== 'object' || Array.isArray(pe)) {
          return { status: 400, body: { error: AGENTS_BODY_INVALID } };
        }
        if (pe.model !== undefined && pe.model !== null && typeof pe.model !== 'string') {
          return { status: 400, body: { error: AGENTS_BODY_INVALID } };
        }
        if (pe.prompt !== undefined) {
          if (pe.prompt !== null && typeof pe.prompt !== 'string') {
            return { status: 400, body: { error: AGENTS_BODY_INVALID } };
          }
          if (typeof pe.prompt === 'string' && pe.prompt.length > PROMPT_MAX_CHARS) {
            return { status: 400, body: { error: AGENTS_PROMPT_INVALID } };
          }
        }
        entries.push({ id, model: pe.model, prompt: pe.prompt });
      }
    }
    entries.sort((a, b) => a.id.localeCompare(b.id)); // ordem determinística (§3/EB11)
    // No-op estrutural: nenhum campo com ação => 200 SEM note e SEM tocar
    // arquivo (precedente modelConfigPut "nada a fazer"; §2.3).
    const hasAction = hasGlobal || entries.some((e) => e.model !== undefined || e.prompt !== undefined);
    if (!hasAction) return { status: 200, body: { ok: true } };
    // ---- FASE B: semântica por id ALFABÉTICO (id -> model; depois global) ----
    let defs = [];
    try {
      defs = scanDefs();
    } catch {
      defs = [];
    }
    const knownIds = new Set(defs.map((d) => d.id));
    let whitelist = null;
    let whitelistLoaded = false;
    const checkModel = async (value) => {
      if (value === null || value === undefined) return null; // limpar/intocado não depende da lista
      if (typeof value !== 'string' || !MODEL_ID_RE.test(value)) {
        return { status: 400, body: { error: `modelo indisponível: ${value}` } }; // C18: o MODELO, não o id
      }
      if (!whitelistLoaded) {
        const list = await listOpenCodeModels(false);
        whitelist = Array.isArray(list.items) ? list.items : null;
        whitelistLoaded = true;
      }
      if (whitelist === null) {
        return { status: 503, body: { error: 'lista de modelos indisponível — tente novamente.' } };
      }
      if (!whitelist.includes(value)) {
        return { status: 400, body: { error: `modelo indisponível: ${value}` } };
      }
      return null;
    };
    for (const e of entries) {
      if (!knownIds.has(e.id)) return { status: 400, body: { error: `agente desconhecido: ${e.id}` } };
      const bad = await checkModel(e.model); // prompt não toca whitelist (só teto de tamanho — fase A)
      if (bad) return bad;
    }
    if (hasGlobal) {
      const bad = await checkModel(body.globalModel);
      if (bad) return bad;
    }
    // ---- (3) data\agent-overrides.json — persistence-first (§3.5) ----
    const ovPatch = { globalModel: hasGlobal ? body.globalModel : undefined, agents: {} };
    for (const e of entries) {
      if (e.model === undefined && e.prompt === undefined) continue; // entrada sem ação — ignorada
      ovPatch.agents[e.id] = {
        model: e.model,
        // prompt NORMALIZADO na origem (§3.3/EB17 — CRLF->LF + \n único final):
        // data\ e md recebem o MESMO corpo => GET reflete o corpo efetivo e o
        // round-trip de prompt legítimo é byte-idêntico (AC-5.10). null (limpar)
        // e undefined (intocado) passam intactos.
        prompt: typeof e.prompt === 'string' ? normalizePromptBody(e.prompt) : e.prompt,
      };
    }
    const savedOv = saveAgentOverrides(mergeAgentOverridesPatch(loadAgentOverrides(), ovPatch));
    if (!savedOv.ok) return modelConfigWriteErr(savedOv.err);
    // ---- (4a) jsonc da instância — merge cirúrgico estendido ----
    const jsoncEntries = entries.filter((e) => e.model !== undefined).map((e) => ({ id: e.id, value: e.model }));
    if (jsoncEntries.length || hasGlobal) {
      const cfg = readOpenCodeConfig();
      if (cfg.error) return modelConfigWriteErr(new Error(cfg.error));
      const wr = writeConfigSafely(cfg.file, cfg.json, jsoncEntries, hasGlobal ? body.globalModel : undefined);
      if (wr.status !== 200) return wr; // 500 já mapeado dentro (literal congelado)
    }
    // ---- (4b) md do agente — SOMENTE corpo (frontmatter VERBATIM — D4) ----
    for (const e of entries) {
      if (e.prompt === undefined) continue; // prompt ausente não toca o md
      const mdRes = e.prompt === null
        ? applyAgentMdFile(e.id, 'restore') // limpar corpo => restaura o estado versionado
        : applyAgentMdFile(e.id, 'prompt', e.prompt);
      if (!mdRes.ok) {
        return { status: 500, body: { error: `não foi possível aplicar o prompt do agente: ${modelShortReason(mdRes.err)}` } };
      }
    }
    // §6 fallback-provedor-cota: troca MANUAL de modelo limpa o episódio de
    // fallback do agente afetado (inclusive `active` — a config nova é a
    // verdade; dismisses morrem com o estado). SOMENTE entradas com model
    // alterado — prompt-only/globalModel-only NÃO limpam (§6).
    for (const e of entries) {
      if (e.model !== undefined) fallbackClear(e.id);
    }
    return { status: 200, body: { ok: true, note: AGENTS_SAVE_NOTE } }; // SEM echo — FE refaz GET
  } finally {
    configWriteLock = false;
  }
}

// DELETE /api/settings/agents/<agent_id> (§2.4 — ordem CONGELADA): lock ->
// whitelist scanDefs (inválido => 400 `agente desconhecido: <id>` — o
// segmento NUNCA compõe caminho; só ids da whitelist chegam ao path.join) ->
// (1) data\ (remove as duas chaves do id + auto-limpeza; arquivo removido se
// ficar no-op) -> (2) restaura o md da instância a partir da cópia limpa
// config-site\agents\<agent_id>.md (frontmatter+corpo byte-a-byte ao estado
// versionado; G3 fallback = resolução defsDir(); alvo ausente => nada a
// restaurar — skip) -> (3) merge cirúrgico remove agent.<agent_id>.model do
// jsonc SOMENTE se existir (objeto/container vazios removidos — lógica
// writeConfigSafely; globalModel NÃO tocado) -> 200 {ok:true} SEM echo e SEM
// note. Sem override => 200 idempotente (as 3 etapas rodam sempre; cada uma
// é no-op quando não há o que fazer). Falhas de escrita => 500 literal
// "gravar a configuração" (data\ pode já ter gravado — retry idempotente;
// sem rollback automático).
async function agentsSettingsDelete(agentId) {
  if (configWriteLock) {
    return { status: 409, body: { error: 'operação de configuração em andamento — aguarde' } };
  }
  configWriteLock = true;
  try {
    let defs = [];
    try {
      defs = scanDefs();
    } catch {
      defs = [];
    }
    const knownIds = new Set(defs.map((d) => d.id));
    if (!knownIds.has(agentId)) return { status: 400, body: { error: `agente desconhecido: ${agentId}` } };
    // (1) data\ — remove model+prompt do id (auto-limpeza; arquivo removido
    // se o estado ficar no-op).
    const savedOv = saveAgentOverrides(
      mergeAgentOverridesPatch(loadAgentOverrides(), { agents: { [agentId]: { model: null, prompt: null } } })
    );
    if (!savedOv.ok) return modelConfigWriteErr(savedOv.err);
    // (2) md da instância — restaura o estado versionado (alvo ausente => skip).
    const target = path.join(instanceConfigDir(), 'agents', agentId + '.md');
    if (fs.existsSync(target)) {
      const mdRes = applyAgentMdFile(agentId, 'restore');
      if (!mdRes.ok) return modelConfigWriteErr(mdRes.err);
    }
    // (3) jsonc — remove agent.<agent_id>.model SOMENTE se existir.
    const cfg = readOpenCodeConfig();
    if (cfg.error) return modelConfigWriteErr(new Error(cfg.error));
    const a =
      cfg.json.agent && typeof cfg.json.agent === 'object' && !Array.isArray(cfg.json.agent)
        ? cfg.json.agent[agentId]
        : undefined;
    if (a && typeof a === 'object' && !Array.isArray(a) && Object.prototype.hasOwnProperty.call(a, 'model')) {
      const wr = writeConfigSafely(cfg.file, cfg.json, [{ id: agentId, value: null }]); // globalModel intocado
      if (wr.status !== 200) return wr;
    }
    // §6 fallback-provedor-cota: remoção do agente limpa o episódio de
    // fallback (idempotente — sem estado => no-op sem emit).
    fallbackClear(agentId);
    return { status: 200, body: { ok: true } }; // SEM echo — FE refaz GET
  } finally {
    configWriteLock = false;
  }
}

// ---------- Configurações -> Provedores (demanda config-provedores) ----------
// CRUD de provedores + gestão segura de chaves em 3 camadas (contrato
// congelado: docs/contrato-api.md — seção "Demanda config-provedores", §0–§7):
//   camada 1  config-site\opencode.jsonc (base versionada — NUNCA escrita pela
//             API; só fluxo git humano; o Sync-Config clona p/ a instância);
//   camada 2  data\provider-overrides.json (+ env PROVIDERS_OVERRIDES_FILE) —
//             patches de base (name/npm/baseURL/models — chaves CURTAS, D5-exec)
//             + entries completas de customs — SEM segredo;
//   camada 3  .instance\secrets\.env (+ env PROVIDER_SECRETS_FILE) — linhas
//             dotenv APART_PROV_<ID>_KEY=<valor> — ÚNICO lugar do valor real.
// Rotas: GET /api/settings/providers + PUT|DELETE .../:id + POST .../:id/test —
// DENTRO de handleSettingsApi, SEM guard 503 de serve (file-based; §0). Lock
// ÚNICO configWriteLock (compartilhado c/ settings/agents — 409 cruzado
// ESPERADO e correto; §0); GET e /test read-only SEM lock (precedente
// settingsObsidianTest). O lock do engine (modelState.phase, /api/model*) é
// INDEPENDENTE (§0). Segredo (§0/§6): o valor NUNCA aparece em resposta, log,
// erro ou Obsidian — apenas nomes de variável e booleanos (hasKey). O irmão do
// start (scripts\start-serve.ps1 Apply-Provider-Overrides + loader do .cmd +
// cross-check) reaplica a camada 2 pós-Sync e carrega a camada 3 no ambiente
// do processo filho (§7 — cadeia WMI exige o loader DENTRO do .cmd).

// Id de provedor (§0 — minúsculo; sem underscore/ponto/barra/`..`; segmento
// CRU da URL, jamais compõe caminho).
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
// Provedor casado com o engine local gerenciado pelo site (D1 — hoje basalt).
const LOCAL_MANAGED_PROVIDER_ID = 'basalt';
// Limites de campo (§2 — CONGELADOS).
const PROVIDER_NAME_MAX = 120;
const PROVIDER_NPM_MAX = 200;
const PROVIDER_BASEURL_MAX = 2048;
const PROVIDER_APIKEY_MAX = 4096;
// Charset do pacote npm (suporta @scope/name — §2).
const PROVIDER_NPM_CHARSET_RE = /^[A-Za-z0-9@._/-]+$/;
// Regex ESTRITA da chave de linha do .env (§2/§6 — o cross-check do PS1 em
// scripts\start-serve.ps1 valida forma equivalente por linha).
const PROVIDER_ENV_LINE_KEY_RE = /^APART_PROV_[A-Z0-9_]+_KEY$/;
// Probe do /test (§4 — timeout 4000 ms).
const PROVIDER_TEST_TIMEOUT_MS = 4000;
// Literais CONGELADOS (§0–§4 — não parameterizar).
const PROVIDERS_BODY_INVALID = 'corpo inválido — envie ao menos um de: name, npm, baseURL, models, apiKey, clearKey';
const PROVIDER_APIKEY_INVALID = 'apiKey inválida — informe uma string até 4096 caracteres';
const PROVIDER_BASEURL_INVALID = 'baseURL inválida — use http:// ou https:// com endereço válido';
const PROVIDER_BASEURL_CRED = 'baseURL inválida — não é permitido credencial na URL';
const PROVIDER_NPM_INVALID = 'npm inválido — informe o pacote do provedor';
const PROVIDER_CREATE_INVALID = 'criação de provedor exige baseURL e npm';
const PROVIDER_LOCAL_BASEURL_LOCKED = 'baseURL do provedor local gerenciado não pode ser alterada';
const PROVIDER_LOCAL_REMOVE_LOCKED = 'provedor local gerenciado — não pode ser removido';
const PROVIDER_KEY_CONFLICT = 'clearKey não pode ser combinado com apiKey';
const PROVIDER_INUSE_GLOBAL = 'provedor em uso pelo modelo padrão global — remova o uso antes de excluir.';
// Note de sucesso do PUT/DELETE (§2/§3 — paralelo ao AGENTS_SAVE_NOTE; o
// caminho leva backslash ÚNICO — literal congelado):
const PROVIDER_SAVE_NOTE = 'Provedores salvos. As mudanças valem após reiniciar o opencode do site — use o botão do bloco "Runtime opencode" ou reinicie o serve do site (scripts\\start-serve.ps1).';

// ---- resolutos de caminho (POR CHAMADA — env pode variar entre requests em
// teste isolado; trim; §6/§9; precedente opencodeConfigFile/SETTINGS_DATA_FILE)

// Camada 2 — overrides/metadados. Default <repo>\data\provider-overrides.json
// (gitignored via data/).
function providersOverridesFile() {
  return String(process.env.PROVIDERS_OVERRIDES_FILE || '').trim() ||
    path.join(ROOT, 'data', 'provider-overrides.json');
}

// Camada 3 — segredos. Default <repo>\.instance\secrets\.env (.instance/ já
// coberto pelo .gitignore do repo — confirmado §6). MESMO default usa o
// gerador do .cmd em scripts\start-serve.ps1 (paridade PS1/BE — §7).
function providerSecretsFile() {
  return String(process.env.PROVIDER_SECRETS_FILE || '').trim() ||
    path.join(ROOT, '.instance', 'secrets', '.env');
}

// ---- nomes de variável (D8 — mapeamento INJETIVO: ids não contêm `_`, logo
// não há colisão entre ids distintos — ex. `my-prov` vs `my-prov-x`) ----

function providerEnvVarName(id) {
  return 'APART_PROV_' + String(id).toUpperCase().replace(/-/g, '_') + '_KEY';
}

// Id a partir do nome da var (cross-check PS1/diagnóstico) — '' quando o nome
// não seguir o padrão. NUNCA devolve/usa o valor.
function providerIdFromVarName(varName) {
  const m = /^APART_PROV_([A-Z0-9_]+)_KEY$/.exec(String(varName || ''));
  if (!m) return '';
  return m[1].replace(/_/g, '-').toLowerCase();
}

// ---- camada 3: .env de segredos (§6) ----

// Leitura -> Map<chave, valor>. Linhas em branco e `#` ignoradas; linha sem
// `=` ou chave vazia é ignorada na LEITURA (o cross-check do start-serve avisa
// por NOME — §7). Ausente/ilegível => Map vazio (silencioso — §1: ausência é
// estado legítimo). O valor NUNCA é logado/ecoado.
function loadProviderSecrets() {
  const out = new Map();
  let raw;
  try {
    raw = fs.readFileSync(providerSecretsFile(), 'utf8');
  } catch {
    return out;
  }
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  for (const line of text.split(/\r\n|\r|\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq <= 0) continue;
    const k = t.slice(0, eq).trim();
    if (!k) continue;
    out.set(k, t.slice(eq + 1));
  }
  return out;
}

// hasKey (D8/§1): var PRESENTE e NÃO-VAZIA (value trim !== '').
function providerSecretNonEmpty(secrets, id) {
  const v = secrets.get(providerEnvVarName(id));
  return typeof v === 'string' && v.trim() !== '';
}

// Escrita cirúrgica do .env: value===null remove a linha da var-alvo; valor
// string substitui a linha existente ou ACRESCENTA ao final. Comentários/
// brancas/linhas de OUTRAS vars são preservados verbatim. O valor já veio
// saneado da rota (§2 — sem `"`/CR/LF/controle); formato de linha `VAR=valor`
// SEM aspas: o loader do .cmd faz `set "%%K=%%V"` (DisableDelayedExpansion
// protege `!` no valor — §7). Arquivo fica sem nenhuma linha depois de remover
// => removido (auto-limpeza). mkdirSync recursivo no primeiro write (§6).
// Retorna { ok:true, removed } | { ok:false, err }.
function updateProviderSecretFile(varName, value) {
  const file = providerSecretsFile();
  let lines = [];
  let hadFile = false;
  try {
    const raw = fs.readFileSync(file, 'utf8');
    hadFile = true;
    lines = raw.split(/\r\n|\r|\n/);
    if (lines.length && lines[lines.length - 1] === '') lines.pop(); // fim com \n
  } catch {
    lines = []; // ausente/ilegível => base vazia (a escrita cria do zero)
  }
  const line = varName + '=' + value;
  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq <= 0) continue;
    if (t.slice(0, eq).trim() === varName) { idx = i; break; }
  }
  if (value === null) {
    if (idx === -1) return { ok: true, removed: false }; // sem var — etapa no-op
    lines.splice(idx, 1);
  } else if (idx === -1) {
    lines.push(line);
  } else {
    lines[idx] = line;
  }
  const content = lines.length ? lines.join('\n') + '\n' : '';
  try {
    if (!content) {
      if (hadFile) fs.rmSync(file, { force: true }); // auto-limpeza
      return { ok: true, removed: !!hadFile };
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(file + '.tmp', { force: true }); } catch { /* nada a limpar */ }
    return { ok: false, err };
  }
  return { ok: true, removed: false };
}

// ---- camada 2: data\provider-overrides.json (§6) ----

// Leitura -> { providers: { id: { name?, npm?, baseURL?, models?: string[] } } }.
// Ausente/corrompido/ilegível => degrada p/ "sem overrides" EM SILÊNCIO (EB14 —
// precedente loadAgentOverrides; NUNCA 500). Tolerante (EB7): campo com tipo
// errado é tratado como ausente; `models` não-array é ignorado; itens não-
// string são filtrados; ids fora do padrão §0 são pulados (o PS1 irmão avisa
// por nome — §7). Chaves guardam CURTAS (D5-exec — `<id>/<curta>` na borda da
// API). Shape: { providers: { <id>: { name?, npm?, baseURL?, models? } } }.
function loadProviderOverrides() {
  const out = { providers: {} };
  let json = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(providersOverridesFile(), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) json = parsed;
  } catch {
    json = null; // ausente/corrompido — zero overrides (silêncio; EB14)
  }
  if (!json) return out;
  const pv = json.providers && typeof json.providers === 'object' && !Array.isArray(json.providers) ? json.providers : {};
  for (const [id, entry] of Object.entries(pv)) {
    if (!PROVIDER_ID_RE.test(id) || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const e = {};
    if (typeof entry.name === 'string') e.name = entry.name;
    if (typeof entry.npm === 'string') e.npm = entry.npm;
    if (typeof entry.baseURL === 'string') e.baseURL = entry.baseURL;
    if (Array.isArray(entry.models)) e.models = entry.models.filter((m) => typeof m === 'string' && m);
    if (e.name !== undefined || e.npm !== undefined || e.baseURL !== undefined || e.models !== undefined) {
      out.providers[id] = e;
    }
  }
  return out;
}

// Merge do patch do PUT/DELETE sobre o estado atual (§2 etapa 1 / §3 etapa 1):
// campos NÃO-tocados permanecem; patch.models é REPLACEMENT TOTAL do conjunto
// de chaves curtas (array vazio limpa — assignment órfão visível na UI, EB7,
// sem cascata silenciosa); remove=true (DELETE) apaga a entrada inteira.
// Auto-limpeza (CONGELADO §6): entrada sem chaves efetivas é removida.
// patch = { id, name?, npm?, baseURL?, models?, remove? } — undefined = não
// toca. Retorna novo estado (imutável sobre `state`).
function mergeProviderOverridesPatch(state, patch) {
  const next = { providers: {} };
  for (const [id, e] of Object.entries(state.providers)) next.providers[id] = { ...e };
  const { id, name, npm, baseURL, models, remove } = patch;
  if (remove) {
    delete next.providers[id];
    return next;
  }
  const cur = next.providers[id] || {};
  if (name !== undefined) cur.name = name;
  if (npm !== undefined) cur.npm = npm;
  if (baseURL !== undefined) cur.baseURL = baseURL;
  if (models !== undefined) cur.models = models.slice(); // replacement total (D5-exec)
  if (cur.name === undefined && cur.npm === undefined && cur.baseURL === undefined && cur.models === undefined) {
    delete next.providers[id];
  } else {
    next.providers[id] = cur;
  }
  return next;
}

// Escrita da camada 2: overwrite TOTAL (patch já mesclado pelo chamador),
// indent 2 + \n final, mkdirSync recursivo + .tmp + rename (§6), keys em
// ordem ALFABÉTICA (determinismo). Auto-limpeza: `providers` vazio =>
// ARQUIVO REMOVIDO ("ausente == zero overrides" — torna o Apply-Provider-
// Overrides do start trivialmente testável, precedente saveAgentOverrides).
// Retorna { ok:true, removed } | { ok:false, err }.
function saveProviderOverrides(state) {
  const providers = {};
  for (const id of Object.keys(state.providers || {}).sort((a, b) => a.localeCompare(b))) {
    const e = state.providers[id];
    const out = {};
    if (typeof e.name === 'string') out.name = e.name;
    if (typeof e.npm === 'string') out.npm = e.npm;
    if (typeof e.baseURL === 'string') out.baseURL = e.baseURL;
    if (Array.isArray(e.models)) out.models = e.models.filter((m) => typeof m === 'string' && m);
    if (out.name !== undefined || out.npm !== undefined || out.baseURL !== undefined || out.models !== undefined) {
      providers[id] = out;
    }
  }
  const file = providersOverridesFile();
  if (Object.keys(providers).length === 0) {
    try { fs.rmSync(file, { force: true }); } catch { /* já ausente */ }
    return { ok: true, removed: true };
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ providers }, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    return { ok: false, err };
  }
  return { ok: true, removed: false };
}

// ---- composição da lista (§1 GET + F6 §5 + whitelists) ----

// Curta -> completa (D5-exec): concatena `<id>/<curta>` UMA única vez; não
// casa MODEL_ID_RE (ex.: duplicação de prefixo `id/id/x`) => null — leitura é
// tolerante (EB7: item forda sai da lista; a escrita valida nos dois
// sentidos — §2).
function providerFullModel(id, shortKey) {
  const full = id + '/' + String(shortKey);
  return MODEL_ID_RE.test(full) ? full : null;
}

// Estado composto para GET/F6/whitelists: (a) providers da base na ordem do
// config resolvido + (b) customs de provider-overrides.json em ordem
// ALFABÉTICA por id (§1). Retorna:
//   rows       — view do GET (§1: id/name/npm/baseURL/models COMPLETOS/
//                hasKey/isLocalManaged/custom/overridden — NUNCA apiKey);
//   byId       — Map<id, row> (lookup p/ PUT/DELETE/test);
//   fullModels — Set<provider/model> (merge F6 + whitelist das rotas intactas).
// Degradação (§1): overrides corrompido => "sem overrides" (loadProvider
// Overrides já é silencioso); .env ausente/ilegível => hasKey:false p/ todos.
// Base legítima: config-site\opencode.jsonc é a FONTE DE LEITURA p/ valores
// base do restore (precedente applyAgentMdFile) — NUNCA escrita.
function buildProviderState(cfgJson) {
  const ov = loadProviderOverrides();
  const secrets = loadProviderSecrets();
  const provSection =
    cfgJson && cfgJson.provider && typeof cfgJson.provider === 'object' && !Array.isArray(cfgJson.provider)
      ? cfgJson.provider
      : {};
  const rows = [];
  const byId = new Map();
  const fullModels = new Set();
  const addRow = (row) => { rows.push(row); byId.set(row.id, row); };
  const pushModels = (id, shorts) => {
    const out = [];
    for (const s of shorts) {
      const full = providerFullModel(id, s);
      if (full && !out.includes(full)) out.push(full);
    }
    for (const m of out) fullModels.add(m);
    return out;
  };
  // (a) base — ordem do config (§1); patch da camada 2 tem precedência campo
  // a campo (name/npm/baseURL/models — D5-exec: patch.models substitui o
  // conjunto de chaves; base sem patch => chaves do config).
  for (const id of Object.keys(provSection)) {
    if (!PROVIDER_ID_RE.test(id)) continue; // linha malformada — fora da view
    const entry = provSection[id];
    const e = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {};
    const options = e.options && typeof e.options === 'object' && !Array.isArray(e.options) ? e.options : {};
    const patch = Object.prototype.hasOwnProperty.call(ov.providers, id) ? ov.providers[id] : null;
    const baseShorts =
      e.models && typeof e.models === 'object' && !Array.isArray(e.models) ? Object.keys(e.models) : [];
    const shorts = patch && Array.isArray(patch.models) ? patch.models : baseShorts;
    const models = pushModels(id, shorts);
    addRow({
      id,
      name: patch && typeof patch.name === 'string' && patch.name
        ? patch.name
        : (typeof e.name === 'string' && e.name ? e.name : id),
      npm: patch && typeof patch.npm === 'string' ? patch.npm : (typeof e.npm === 'string' ? e.npm : null),
      baseURL: patch && typeof patch.baseURL === 'string' ? patch.baseURL : (typeof options.baseURL === 'string' ? options.baseURL : null),
      models,
      hasKey: providerSecretNonEmpty(secrets, id),
      isLocalManaged: id === LOCAL_MANAGED_PROVIDER_ID,
      custom: false,
      overridden: !!patch,
    });
  }
  // (b) customs — ALFABÉTICA por id (§1). Id que também está na base já foi
  // listado em (a) como patcheado (overridden:true) — pular (base vence).
  for (const id of Object.keys(ov.providers).sort((a, b) => a.localeCompare(b))) {
    if (byId.has(id)) continue;
    const entry = ov.providers[id];
    const models = pushModels(id, Array.isArray(entry.models) ? entry.models : []);
    addRow({
      id,
      name: typeof entry.name === 'string' && entry.name ? entry.name : id,
      npm: typeof entry.npm === 'string' ? entry.npm : null,
      baseURL: typeof entry.baseURL === 'string' ? entry.baseURL : null,
      models,
      hasKey: providerSecretNonEmpty(secrets, id),
      isLocalManaged: false,
      custom: true,
      overridden: false,
    });
  }
  return { rows, byId, fullModels };
}

// ---- jsonc da instância: merge cirúrgico do escopo provider.<id> ----
// (§2 etapa (3) / §3 etapa (3) — escrita defensiva modelada em
// writeConfigSafely: (1) backup .bak do arquivo ATUAL antes de qualquer
// mudança; (2) merge + re-serialização JSON indent 2 + \n final (jsonc é
// JSON puro nesta branch — não introduz comentários); (3) re-parse +
// asserções ANTES de gravar (top-level além de `provider` intacto e sem
// extras; ids fora do conjunto tocado intactos e sem extras — o deny
// `**\.env`/`**\.env.*` em permission.external_directory vive fora de
// `provider` => preservado estruturalmente); (4) grava via .tmp + rename.
// Qualquer falha => { ok:false, err } (o chamador mapeia p/ o literal
// CONGELADO de §0). NUNCA toca config-site\ (base versionada) nem o global
// ~\.config\opencode\** — escrita SEMPRE no arquivo resolvido (cfg.file).)

// Igualdade profunda de valores JSON-safe (strings/números/bool/null/arrays/
// objetos planos — asserções do merge; ordem de chaves é irrelevante).
function providerJsonDeepEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => providerJsonDeepEqual(v, b[i]));
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && providerJsonDeepEqual(a[k], b[k]));
}

// Base legítima de RESTAURE (precedente restaura-de-config-site\ em
// applyAgentMdFile — FONTE DE LEITURA; a UI JAMAIS escreve na camada 1 —
// §2/§6): provider.<id>.options.apiKey do config-site\opencode.jsonc. null
// quando ausente/ilegível/malformado (o restore cai em remoção da
// propriedade — "estado sem-chave", sem segredo envolvido).
function readBaseOpencodeJson() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'config-site', 'opencode.jsonc'), 'utf8'));
  } catch {
    return null;
  }
}

// Referência {env:VAR} de um provedor com chave (§6/§7 — NUNCA plaintext;
// `{env:VAR}` é SUPORTADO no binário vendorizado 1.18.18 e alcança
// options.apiKey de @ai-sdk/openai-compatible).
function providerEnvRef(id) {
  return '{env:' + providerEnvVarName(id) + '}';
}

// Estado desejado de apiKey numa entrada do jsonc da instância. action:
// 'set' => options.apiKey = {env:VAR} (chave gravada nesta operação);
// 'restore' (clearKey) => valor base do config-site quando legível e string,
// senão REMOVE a propriedade (estado sem-chave — §2 etapa (3)). Retorna true
// quando a entrada mudou (o chamador usa p/ decidir se há escrita no jsonc).
function applyProviderApiKeyState(section, id, action) {
  const entry = section[id];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false; // entrada inexistente — nada a fazer
  const opts = entry.options && typeof entry.options === 'object' && !Array.isArray(entry.options) ? entry.options : null;
  if (!opts) return false; // entrada sem options — nada a fazer
  const cur = opts.apiKey;
  if (action === 'set') {
    const ref = providerEnvRef(id);
    if (cur === ref) return false;
    opts.apiKey = ref;
    return true;
  }
  const baseJson = readBaseOpencodeJson();
  const baseEntry =
    baseJson && baseJson.provider && typeof baseJson.provider === 'object' && !Array.isArray(baseJson.provider)
      ? baseJson.provider[id]
      : null;
  const baseOpts =
    baseEntry && baseEntry.options && typeof baseEntry.options === 'object' && !Array.isArray(baseEntry.options)
      ? baseEntry.options
      : null;
  const baseKey = baseOpts && typeof baseOpts.apiKey === 'string' ? baseOpts.apiKey : undefined;
  if (baseKey === undefined) {
    if (cur === undefined) return false;
    delete opts.apiKey;
    return true;
  }
  if (cur === baseKey) return false;
  opts.apiKey = baseKey;
  return true;
}

// Merge cirúrgico no escopo provider (escrita defensiva — comentário do
// bloco acima). `mutate(next, section)` muta o clone (section = next.provider
// já normalizado p/ objeto); `touched` = Set<id> com os provedores que o
// merge PODE tocar (asserção (3) exige o resto idêntico). Retorna
// { ok:true } | { ok:false, err } (o chamador mapeia p/ modelConfigWriteErr —
// literal CONGELADO §0; o original permanece até o rename concluir).
function writeProviderJsonc(file, orig, touched, mutate) {
  const fail = (err) => ({ ok: false, err });
  let next;
  let serialized;
  try {
    next = JSON.parse(JSON.stringify(orig)); // jsonc é JSON puro — clone estável
    if (!next.provider || typeof next.provider !== 'object' || Array.isArray(next.provider)) {
      next.provider = {}; // seção ausente/malformada — criação legítima só p/ ids tocados
    }
    mutate(next, next.provider);
    serialized = JSON.stringify(next, null, 2) + '\n';
    // (3) re-parse + asserções ANTES de gravar
    const reparsed = JSON.parse(serialized);
    if (!providerJsonDeepEqual(reparsed, next)) throw new Error('merge não aplicado');
    const oTop = orig && typeof orig === 'object' && !Array.isArray(orig) ? orig : {};
    const nTop = reparsed;
    const oProv =
      oTop.provider && typeof oTop.provider === 'object' && !Array.isArray(oTop.provider) ? oTop.provider : {};
    const nProv =
      nTop.provider && typeof nTop.provider === 'object' && !Array.isArray(nTop.provider) ? nTop.provider : {};
    for (const k of Object.keys(nTop)) {
      if (k === 'provider') continue;
      if (!providerJsonDeepEqual(oTop[k], nTop[k])) throw new Error('escopo global alterado');
    }
    for (const k of Object.keys(oTop)) {
      if (k === 'provider') continue;
      if (!Object.prototype.hasOwnProperty.call(nTop, k)) throw new Error('escopo global removido');
    }
    for (const pid of Object.keys(nProv)) {
      if (touched.has(pid)) continue;
      if (!providerJsonDeepEqual(oProv[pid], nProv[pid])) throw new Error('provedor intocado alterado');
    }
    for (const pid of Object.keys(oProv)) {
      if (touched.has(pid)) continue;
      if (!Object.prototype.hasOwnProperty.call(nProv, pid)) throw new Error('provedor intocado removido');
    }
  } catch (err) {
    return fail(err);
  }
  try {
    fs.copyFileSync(file, file + '.bak'); // (1) backup — sobrescreve a cada escrita
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, serialized, 'utf8');
    fs.renameSync(tmp, file); // troca sobre o alvo (mesmo volume => quase atômico)
  } catch (err) {
    try { fs.rmSync(file + '.tmp', { force: true }); } catch { /* nada a limpar */ }
    return fail(err);
  }
  return { ok: true };
}

// ---- em-uso p/ DELETE (§3 — literais D9 CONGELADOS) ----

// Enumeração pela MESMA cadeia de resolução do GET /api/model-config:
// agent-overrides.json > agent.<id>.model do config resolvido > padrão global
// (sem hardcode novo — roster = scanDefs). Modelo efetivo que começa com
// `<id>/` => em uso. Retorna { agents: string[] (ids ALFABÉTICOS — D9),
// global: boolean }: com ≥1 agente o literal de agentes TEM precedência
// sobre a menção ao global (§3/D9).
function providerInUseScan(cfgJson, providerId) {
  const ov = loadAgentOverrides();
  const agentSection =
    cfgJson && cfgJson.agent && typeof cfgJson.agent === 'object' && !Array.isArray(cfgJson.agent) ? cfgJson.agent : {};
  const globalModel = cfgJson && typeof cfgJson.model === 'string' ? cfgJson.model : null;
  const prefix = providerId + '/';
  let defs = [];
  try {
    defs = scanDefs();
  } catch {
    defs = []; // defensivo — scanDefs nunca lança (precedente modelConfigGet)
  }
  const agents = [];
  for (const d of defs) {
    const ovEntry = ov.agents[d.id];
    const ovModel = ovEntry && typeof ovEntry.model === 'string' ? ovEntry.model : null;
    const cfgEntry = agentSection[d.id];
    const cfgModel = cfgEntry && typeof cfgEntry === 'object' && typeof cfgEntry.model === 'string' ? cfgEntry.model : null;
    const effective = ovModel !== null ? ovModel : (cfgModel !== null ? cfgModel : globalModel);
    if (effective && String(effective).startsWith(prefix)) agents.push(d.id);
  }
  agents.sort((a, b) => a.localeCompare(b)); // D9 — ids ALFABÉTICOS
  const global = !!globalModel && globalModel.startsWith(prefix);
  return { agents, global };
}

// ---- F6/D5 + P2 (§5 — única mudança nas rotas PRESERVADAS INTACTAS) ----

// União determinística para `models.items` do GET /api/model-config (§5/F6):
// saída da CLI primeiro (ordem existente, já filtrada por MODEL_ID_RE), depois
// os modelos dos providers resolvidos na instância (provider-overrides.json +
// jsonc da instância — via buildProviderState; id COMPLETO por D5-exec) que
// NÃO estejam na CLI, dedup por string exata, lado instância em ordem
// ALFABÉTICA por provider/model. Falha da CLI (items:null + error) PRESERVA o
// shape intacto — sem merge (shape congelado, §5). O lado instância é
// validado por MODEL_ID_RE em providerFullModel (null sai da lista — leitura
// tolerante EB7). Consumidor congelado chat.js (D2-A) não sabe da mudança.
function mergeInstanceModels(models, cfgJson) {
  if (!models || !Array.isArray(models.items)) return models; // falha — shape intacto
  let instModels = [];
  try {
    instModels = [...buildProviderState(cfgJson).fullModels];
  } catch {
    instModels = []; // defensivo — GET nunca quebra por causa do merge
  }
  if (!instModels.length) return models;
  const merged = models.items.slice(); // CLI primeiro — ordem existente
  const seen = new Set(models.items);
  for (const m of instModels.sort((a, b) => a.localeCompare(b))) {
    if (m && !seen.has(m)) {
      seen.add(m);
      merged.push(m);
    }
  }
  return { ...models, items: merged };
}

// GET /api/settings/providers (§1 — read-only, SEM lock; precedentes
// settingsObsidianTest/modelConfigGet). Composição determinística: (a) base
// resolvida via opencodeConfigFile() na ordem do config + (b) customs de
// data\provider-overrides.json em ordem ALFABÉTICA por id. Degradação (§1):
// overrides ausente/corrompido/ilegível => "sem overrides" EM SILÊNCIO (EB14
// — nunca 500); .env ausente/ilegível => hasKey:false p/ todos (ausência é
// estado legítimo). Config ilegível => 500 literal do §0. O GET NUNCA expõe
// apiKey, valor de chave ou {env:...} resolvido (só o booleano hasKey).
function providersSettingsGet() {
  const cfg = readOpenCodeConfig();
  if (cfg.error) return { status: 500, body: { error: cfg.error } };
  const state = buildProviderState(cfg.json);
  return { status: 200, body: { providers: state.rows } };
}

// Validações de campo da FASE B (PUT §2) — retornam o literal CONGELADO ou
// null quando válido. baseURL: ≤ 2048, http/https, parseável, path permitido;
// credencial embutida (userinfo@) REJEITADA (D3). npm: chars
// [A-Za-z0-9@._/-] (suporta @scope/name), ≤ 200, não-vazio.
function validateProviderBaseURL(value) {
  if (typeof value !== 'string' || value.length > PROVIDER_BASEURL_MAX) return PROVIDER_BASEURL_INVALID;
  if (!/^https?:\/\//i.test(value)) return PROVIDER_BASEURL_INVALID; // http/https obrigatório
  let u;
  try {
    u = new URL(value);
  } catch {
    return PROVIDER_BASEURL_INVALID;
  }
  if (u.hostname === '') return PROVIDER_BASEURL_INVALID; // host vazio é URL inválida
  if (u.username !== '' || u.password !== '') return PROVIDER_BASEURL_CRED; // D3
  return null;
}

function validateProviderNpm(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > PROVIDER_NPM_MAX) return PROVIDER_NPM_INVALID;
  if (!PROVIDER_NPM_CHARSET_RE.test(value)) return PROVIDER_NPM_INVALID;
  return null;
}

// PUT /api/settings/providers/:id (§2 — upsert: PATCH de conhecido (base ou
// custom), CRIAÇÃO de custom). Ordem CONGELADA (precedente
// modelConfigPut/agentsSettingsPut): lock (antes do primeiro await) =>
// readBody => FASE A estrutural => FASE B semântica => (1) data\
// provider-overrides.json (persistence-first) => (2) key no .env (quando
// apiKey não-vazia fornecida) => (3) merge cirúrgico no jsonc DA INSTÂNCIA
// (referência de chave) => (4) invalidação do cache de listOpenCodeModels
// (P2) => 200 {ok:true, note}. Sem ação efetiva => 200 {ok:true} SEM note e
// SEM tocar arquivo (precedente modelConfigPut). Falha de escrita em qualquer
// etapa => 500 literal CONGELADO (etapas já gravadas PERMANECEM — retry
// idempotente, padrão da Entrega 2). NUNCA auto-restart; NUNCA toca
// config-site\ (camada 1) / ~\.config\opencode\** (global) / AGENTS.md /
// auth.json; NUNCA ecoa segredo (só nome de var + booleanos).
async function providersSettingsPut(req, id) {
  if (configWriteLock) {
    return { status: 409, body: { error: 'operação de configuração em andamento — aguarde' } };
  }
  configWriteLock = true; // lock da operação inteira (validação + escrita — §0)
  try {
    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      return { status: 400, body: { error: err.message } }; // JSON inválido/payload muito grande
    }
    // Ceder o event loop UMA vez com o lock já adquirido (precedente
    // agentsSettingsPut — PUT concorrente alcanza a checagem do lock).
    await new Promise((r) => setImmediate(r));
    // ---- FASE A: estrutural (tudo-ou-nada; literais CONGELADOS — §2) ----
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { status: 400, body: { error: PROVIDERS_BODY_INVALID } };
    }
    const hasName = body.name !== undefined;
    const hasNpm = body.npm !== undefined;
    const hasBaseURL = body.baseURL !== undefined;
    const hasModels = body.models !== undefined;
    const hasApiKey = body.apiKey !== undefined;
    const hasClearKey = body.clearKey !== undefined;
    if (hasName && typeof body.name !== 'string') return { status: 400, body: { error: PROVIDERS_BODY_INVALID } };
    if (hasName && body.name.length > PROVIDER_NAME_MAX) return { status: 400, body: { error: PROVIDERS_BODY_INVALID } };
    if (hasNpm && typeof body.npm !== 'string') return { status: 400, body: { error: PROVIDERS_BODY_INVALID } };
    if (hasBaseURL && typeof body.baseURL !== 'string') return { status: 400, body: { error: PROVIDERS_BODY_INVALID } };
    if (hasModels && (!Array.isArray(body.models) || body.models.some((m) => typeof m !== 'string'))) {
      return { status: 400, body: { error: PROVIDERS_BODY_INVALID } }; // tipo do item = estrutural; regex/segmento = FASE B (C18)
    }
    if (hasApiKey && typeof body.apiKey !== 'string') return { status: 400, body: { error: PROVIDERS_BODY_INVALID } };
    if (hasClearKey && typeof body.clearKey !== 'boolean') return { status: 400, body: { error: PROVIDERS_BODY_INVALID } };
    if (hasClearKey && body.clearKey === true && hasApiKey) {
      return { status: 400, body: { error: PROVIDER_KEY_CONFLICT } }; // D4 — NENHUM arquivo tocado
    }
    if (!hasName && !hasNpm && !hasBaseURL && !hasModels && !hasApiKey && !hasClearKey) {
      return { status: 400, body: { error: PROVIDERS_BODY_INVALID } }; // ao menos UM campo presente
    }
    // ---- FASE B: semântica (§2 — id, baseURL, npm, models, saneamento de apiKey) ----
    if (!PROVIDER_ID_RE.test(id)) return { status: 400, body: { error: `provedor desconhecido: ${id}` } }; // segmento cru — não diferencia inválido de inexistente (§0)
    const cfg = readOpenCodeConfig();
    if (cfg.error) return { status: 500, body: { error: cfg.error } }; // literal de LEITURA do §0
    const state = buildProviderState(cfg.json);
    const row = state.byId.get(id);
    // Operação de chave (§2): apiKey string vazia/de espaços => PRESERVA o
    // segredo existente (não grava, não apaga); clearKey sozinho sem var no
    // .env => etapa no-op.
    const wantSetKey = hasApiKey && body.apiKey.trim() !== '';
    const wantClearKey = hasClearKey && body.clearKey === true;
    if (!row) {
      // CRIAÇÃO (D2 — exige baseURL E npm não-vazios; models opcional). Id
      // novo cria (não há 404 nesta rota); id inválido já foi rejeitado acima.
      const needBaseURL = hasBaseURL && body.baseURL.trim() !== '';
      const needNpm = hasNpm && body.npm.trim() !== '';
      if (!needBaseURL || !needNpm) return { status: 400, body: { error: PROVIDER_CREATE_INVALID } };
      const badUrl = validateProviderBaseURL(body.baseURL);
      if (badUrl) return { status: 400, body: { error: badUrl } };
      const badNpm = validateProviderNpm(body.npm);
      if (badNpm) return { status: 400, body: { error: badNpm } };
    } else {
      // PATCH de conhecido (base ou custom) — campos ausentes NÃO tocam.
      if (hasBaseURL) {
        if (row.isLocalManaged) return { status: 400, body: { error: PROVIDER_LOCAL_BASEURL_LOCKED } }; // D1 estendido — engine é infra do site
        const badUrl = validateProviderBaseURL(body.baseURL);
        if (badUrl) return { status: 400, body: { error: badUrl } };
      }
      if (hasNpm) {
        const badNpm = validateProviderNpm(body.npm);
        if (badNpm) return { status: 400, body: { error: badNpm } };
      }
    }

    // models (ambos os caminhos — §2/D5-exec): cada item casa com
    // MODEL_ID_RE E o segmento provedor DEVE igualar `:id` (senão literal
    // CONGELADO com o MODELO — C18); prefixo `<id>/` REMOVIDO uma única vez
    // antes de gravar (chave curta); dedup preservando primeira
    // ocorrência/ordem; array vazio válido (limpa — assignment órfão visível
    // na UI, EB7, sem cascata silenciosa). Prefixo duplicado (`id/id/x`) não
    // casa MODEL_ID_RE => rejeitado (validação nos dois sentidos).
    let shortModels;
    if (hasModels) {
      const shorts = [];
      for (const raw of body.models) {
        if (!MODEL_ID_RE.test(raw) || raw.slice(0, id.length + 1) !== id + '/') {
          return { status: 400, body: { error: `modelo indisponível: ${raw}` } };
        }
        const s = raw.slice(id.length + 1);
        if (!shorts.includes(s)) shorts.push(s);
      }
      shortModels = shorts;
    }
    // Saneamento de apiKey (gate P1/ajuste obrigatório do usuário — §2): o
    // valor gravado no .env NÃO pode conter `"` (quebraria o parsing
    // `set "%%K=%%V"` do .cmd), CR, LF ou qualquer caractere de controle
    // (< 0x20 ou 0x7F); estourar 4096 cai no MESMO literal. O valor é gravado
    // RAW (trim só decide vazio — §2). A chave da linha casa com a regex
    // estrita §6 (providerEnvVarName a garante por construção — id já
    // validado: minúsculas, sem `_`/ponto/barra).
    let keyValue = null;
    if (wantSetKey) {
      if (body.apiKey.length > PROVIDER_APIKEY_MAX || /["\u0000-\u001f\u007f]/.test(body.apiKey)) {
        return { status: 400, body: { error: PROVIDER_APIKEY_INVALID } };
      }
      keyValue = body.apiKey;
    }
    // ---- detecção de ação EFETIVA (por etapa — "sem ação efetiva => 200
    // SEM note e SEM tocar arquivo", §2; precedentes modelConfigPut/"nada a
    // fazer" e modelConfigPut entries vazias) ----
    const ovPatch = {};
    if (hasName) ovPatch.name = body.name;
    if (hasNpm) ovPatch.npm = body.npm;
    if (hasBaseURL) ovPatch.baseURL = body.baseURL;
    if (hasModels) ovPatch.models = shortModels;
    const curOv = loadProviderOverrides();
    const curEntry = Object.prototype.hasOwnProperty.call(curOv.providers, id) ? curOv.providers[id] : undefined;
    const nextOv = mergeProviderOverridesPatch(curOv, { id, ...ovPatch });
    // Camada 2 mudou quando há patch de campos E o resultado difere do atual
    // (deep — `models: []` repetido = no-op; criação sempre muda).
    const ovChanged = Object.keys(ovPatch).length > 0 && !providerJsonDeepEqual(curEntry, nextOv.providers[id]);
    // Camada 3 (.env) — grava quando a var NÃO existe ou tem valor DIFERENTE
    // (re-PUT do mesmo valor = no-op); clearKey quando a var EXISTE (valor ou
    // vazia — presença manda; ausência = etapa no-op, §2).
    const secrets = loadProviderSecrets();
    const varName = providerEnvVarName(id);
    const curSecret = secrets.get(varName);
    const hasSecretVar = typeof curSecret === 'string' && curSecret.trim() !== '';
    const envWrite = wantSetKey
      ? (!hasSecretVar || curSecret !== keyValue)
      : wantClearKey
        ? curSecret !== undefined
        : false;
    // jsonc da instância (etapa (3)) — SOMENTE a referência de chave:
    // 'set' => {env:VAR}; 'restore' (clearKey) => valor base do config-site
    // ou remoção da propriedade. Campos de base (name/npm/baseURL/models)
    // vivem na camada 2 até o boot reaplicar (§7 Apply-Provider-Overrides —
    // o note já informa que a mudança vale após reinício). Entrada inexistente
    // no jsonc da instância (custom criado nesta sessão antes do 1º start) =>
    // etapa no-op (o Apply do start cria o bloco com a referência).
    const jsoncAction = wantSetKey ? 'set' : wantClearKey ? 'restore' : null;
    let jsoncChanged = false;
    if (jsoncAction) {
      const instSection =
        cfg.json.provider && typeof cfg.json.provider === 'object' && !Array.isArray(cfg.json.provider)
          ? cfg.json.provider
          : {};
      const instEntry = instSection[id];
      const instOpts =
        instEntry && instEntry.options && typeof instEntry.options === 'object' && !Array.isArray(instEntry.options)
          ? instEntry.options
          : null;
      if (instOpts) {
        // dry-run sobre clone — sem escrita quando nada muda (note SEM ação).
        const probe = JSON.parse(JSON.stringify({ provider: { [id]: instEntry } }));
        jsoncChanged = applyProviderApiKeyState(probe.provider, id, jsoncAction);
      }
    }
    if (!ovChanged && !envWrite && !jsoncChanged) {
      return { status: 200, body: { ok: true } }; // nada efetivo — arquivos intocados (§2)
    }
    // ---- (1) data\provider-overrides.json — persistence-first (§2/§6) ----
    if (ovChanged) {
      const saved = saveProviderOverrides(nextOv);
      if (!saved.ok) return modelConfigWriteErr(saved.err); // 500 literal congelado
    }
    // ---- (2) key no .env (mkdirSync recursivo dentro do writer — §6) ----
    if (envWrite) {
      const saved = updateProviderSecretFile(varName, wantSetKey ? keyValue : null);
      if (!saved.ok) return modelConfigWriteErr(saved.err);
    }
    // ---- (3) merge cirúrgico no jsonc DA INSTÂNCIA (referência de chave) ----
    if (jsoncChanged) {
      const wr = writeProviderJsonc(cfg.file, cfg.json, new Set([id]), (next, section) => {
        applyProviderApiKeyState(section, id, jsoncAction);
      });
      if (!wr.ok) return modelConfigWriteErr(wr.err);
    }
    // ---- (4) invalidação do cache de listOpenCodeModels (P2/usuário — §5) ----
    modelsCache = null; // modelo recém-cadastrado aparece IMEDIATAMENTE em Configurações → Agentes
    return { status: 200, body: { ok: true, note: PROVIDER_SAVE_NOTE } };
  } finally {
    configWriteLock = false;
  }
}

// DELETE /api/settings/providers/:id (§3 — "DELETE só remove o que a UI
// criou ou patcheou"). Ordem CONGELADA: lock (antes do primeiro await) =>
// whitelist (regex §0 + alvo em provider-overrides.json) => trava
// isLocalManaged => trava em-uso (literais D9 CONGELADOS) => (1) remove a
// entrada de data\provider-overrides.json (+ auto-limpeza) => (2) remove a
// var APART_PROV_<ID>_KEY do .env => (3) merge cirúrgico no jsonc da
// instância SOMENTE se a entrada existir => (4) invalida o cache de
// listOpenCodeModels (P2) => 200 {ok:true, note} (mesmo hint do PUT) SEM
// echo. Provider da base NÃO patcheado (não-local) => tratado como
// inexistente => 400 `provedor desconhecido: <id>` (camada 1 nunca é apagada
// por API — só git); custom já ausente do override => mesmo 400. NÃO há caso
// 200-idempotente nesta rota. Sem corpo (sem readBody). Falhas de escrita =>
// 500 literal CONGELADO (etapas anteriores podem já ter gravado — retry
// idempotente). Lock compartilhado ocupado => 409 (distinto do 409-em-uso
// pelo literal).
async function providersSettingsDelete(id) {
  if (configWriteLock) {
    return { status: 409, body: { error: 'operação de configuração em andamento — aguarde' } };
  }
  configWriteLock = true; // lock da operação inteira (§0)
  try {
    // whitelist — id na regex §0 (segmento cru; não diferencia inválido de
    // inexistente — §0). Alvo removível = entrada em provider-overrides.json
    // (custom criado OU base patcheado pela UI). Tudo fora disso => 400 (§3).
    if (!PROVIDER_ID_RE.test(id)) return { status: 400, body: { error: `provedor desconhecido: ${id}` } };
    const cfg = readOpenCodeConfig();
    if (cfg.error) return { status: 500, body: { error: cfg.error } }; // literal de LEITURA do §0
    const ov = loadProviderOverrides();
    if (!Object.prototype.hasOwnProperty.call(ov.providers, id)) {
      return { status: 400, body: { error: `provedor desconhecido: ${id}` } }; // base não patcheada/inesistente (§3 — regra dura)
    }
    const state = buildProviderState(cfg.json);
    const row = state.byId.get(id);
    // trava isLocalManaged (§3/D1 — antes do em-uso; literal distinto do
    // 409-em-uso). basalt é infra do site — não removível.
    if (row && row.isLocalManaged) return { status: 400, body: { error: PROVIDER_LOCAL_REMOVE_LOCKED } };
    // trava em-uso (§3/D9 — MESMA cadeia de resolução do GET /api/model-config;
    // agentes ≥ 1 TÊM precedência sobre a menção ao global; ids ALFABÉTICOS).
    const inUse = providerInUseScan(cfg.json, id);
    if (inUse.agents.length) {
      return { status: 409, body: { error: `provedor em uso por: ${inUse.agents.join(', ')} — remova o uso antes de excluir.` } };
    }
    if (inUse.global) return { status: 409, body: { error: PROVIDER_INUSE_GLOBAL } };
    // ---- (1) data\provider-overrides.json — remove entrada (+ auto-limpeza) ----
    const savedOv = saveProviderOverrides(mergeProviderOverridesPatch(ov, { id, remove: true }));
    if (!savedOv.ok) return modelConfigWriteErr(savedOv.err); // 500 literal congelado
    // ---- (2) remove a var APART_PROV_<ID>_KEY do .env (ausente => no-op) ----
    const secrets = loadProviderSecrets();
    const varName = providerEnvVarName(id);
    if (secrets.has(varName)) {
      const saved = updateProviderSecretFile(varName, null);
      if (!saved.ok) return modelConfigWriteErr(saved.err);
    }
    // ---- (3) jsonc da instância — SOMENTE se a entrada existir ----
    // custom: remove a entrada inteira (o bloco foi o que a UI criou — §7 é
    // quem reinjeta nos boots seguintes; o Sync clobber a cada start). Base
    // patcheada (não-local): RESTAURA o entry ao estado de base (config-site\)
    // — remove só o que a UI patchou (mirror de name/npm/baseURL/models
    // espelhado por um boot anterior + referência de chave); a base
    // versionada nunca é apagada e o runtime não pode ficar sem o provider da
    // base até o próximo Sync. config-site ilegível/entry ausente => restore
    // de apiKey (best-effort) e mantém o resto (degradação honesta — nunca
    // destrói dado sem fonte de restauração). Entrada ausente => no-op.
    const instSection =
      cfg.json.provider && typeof cfg.json.provider === 'object' && !Array.isArray(cfg.json.provider)
        ? cfg.json.provider
        : {};
    const instEntry = instSection[id];
    if (instEntry && typeof instEntry === 'object' && !Array.isArray(instEntry)) {
      const isBase = !!(row && !row.custom);
      const wr = writeProviderJsonc(cfg.file, cfg.json, new Set([id]), (next, section) => {
        if (!isBase) {
          delete section[id]; // custom — remove o que a UI criou
          return;
        }
        const baseJson = readBaseOpencodeJson();
        const baseEntry =
          baseJson && baseJson.provider && typeof baseJson.provider === 'object' && !Array.isArray(baseJson.provider)
            ? baseJson.provider[id]
            : null;
        if (baseEntry && typeof baseEntry === 'object' && !Array.isArray(baseEntry)) {
          section[id] = JSON.parse(JSON.stringify(baseEntry)); // restore integral do estado de base
        } else {
          applyProviderApiKeyState(section, id, 'restore'); // sem fonte — só a chave (best-effort)
        }
      });
      if (!wr.ok) return modelConfigWriteErr(wr.err);
    }
    // ---- (4) invalidação do cache de listOpenCodeModels (P2/usuário — §5) ----
    modelsCache = null;
    return { status: 200, body: { ok: true, note: PROVIDER_SAVE_NOTE } };
  } finally {
    configWriteLock = false;
  }
}

// ---- POST /api/settings/providers/:id/test (§4 — read-only, SEM lock) ----
// Testa o estado SALVO (corpo NÃO exigido — diferente do /obsidian/test, que
// testa valores do form; §4). Probe `GET <baseURL>/models` com normalização de
// barra final (`http://x/v1` e `http://x/v1/` => `http://x/v1/models`),
// timeout 4000 ms via AbortSignal.timeout (probe abortado — nada pendurado).
// URL com query string: validação aceita; o probe usa a URL COMO INFORMADA +
// `/models` (comportamento honesto do serviço — §4, sem regra adicional).
// **SEMPRE 200** p/ request bem-formado — falha de conexão é RESULTADO, não
// erro HTTP (precedente settingsObsidianTest). Shape congelado:
// `{ ok, status, latencyMs, message }` — a resposta NUNCA ecoa a chave (só
// status/latencyMs/message; §4/§0) e o corpo do upstream NÃO é lido/logado
// ("sem corpo de erro do upstream"; "sem qualquer traço de chave").
// Autenticação do probe: quando o provider tem chave resolvida (D8 — var
// NÃO-VAZIA no .env), o probe USA `Authorization: Bearer <valor>` para validar
// auth real; a chave nunca vai a log (§4). Autenticação inválida como header
// (valor de camada 1 com caracteres de controle — fora do saneamento §2) cai
// no cenário de conexão (degradação honesta — nunca quebra 500).
// `:id` desconhecido/fora da regex => 400 `provedor desconhecido: <id>`
// (segmento cru; não diferencia inválido de inexistente — §0). Config
// ilegível => 500 literal do §0 (transversal). Provider SEM baseURL declarada
// (não pode ser sondado) => literal de conexão recusada com status/latencyMs
// null. basalt com engine desligado => mesma literal de conexão recusada (o
// card mostra o estado do engine via GET /api/model — §4).
const PROVIDER_TEST_OK = (status, latencyMs) => `Conexão OK (${status} em ${latencyMs} ms).`;
const PROVIDER_TEST_CONN = 'Não foi possível conectar — verifique o endereço e se o serviço está no ar.';
const PROVIDER_TEST_TIMEOUT = 'Tempo esgotado (> 4 s) — o serviço não respondeu.';
const PROVIDER_TEST_RESPOND = (status) => `O serviço respondeu ${status} — verifique a URL e a chave.`;

async function providerSettingsTest(req, id) {
  // SEM lock (§4 — operação imutável; precedente settingsObsidianTest — GETs e
  // /test read-only não adquirem configWriteLock, §0).
  if (!PROVIDER_ID_RE.test(id)) return { status: 400, body: { error: `provedor desconhecido: ${id}` } };
  const cfg = readOpenCodeConfig();
  if (cfg.error) return { status: 500, body: { error: cfg.error } }; // literal de LEITURA do §0
  const row = buildProviderState(cfg.json).byId.get(id);
  if (!row) return { status: 400, body: { error: `provedor desconhecido: ${id}` } };
  const result = (ok, status, latencyMs, message) => ({ status: 200, body: { ok, status, latencyMs, message } });
  const baseURL = typeof row.baseURL === 'string' ? row.baseURL : '';
  if (!baseURL) {
    // Sem endereço para sondar — o literal honesto de conexão (§4).
    return result(false, null, null, PROVIDER_TEST_CONN);
  }
  const target = baseURL.replace(/\/+$/, '') + '/models'; // normalização de barra final (§4)
  const headers = { accept: 'application/json' };
  const secrets = loadProviderSecrets();
  if (providerSecretNonEmpty(secrets, id)) {
    // Valor RAW do .env (sem trim — §2 grava raw; D8 já garante não-vazia).
    headers.authorization = 'Bearer ' + secrets.get(providerEnvVarName(id));
  }
  const t0 = Date.now();
  try {
    const res = await fetch(target, { headers, signal: AbortSignal.timeout(PROVIDER_TEST_TIMEOUT_MS) });
    const latencyMs = Math.max(0, Date.now() - t0);
    try { if (res.body) res.body.cancel(); } catch { /* corpo não lido — descartado */ }
    if (res.status >= 200 && res.status <= 399) {
      // Sucesso 2xx/3xx: ok:true + status/latencyMs preenchidos (§4).
      return result(true, res.status, latencyMs, PROVIDER_TEST_OK(res.status, latencyMs));
    }
    // HTTP 4xx/5xx (inclui 401/403 por chave errada/ausente): ok:false + status.
    return result(false, res.status, latencyMs, PROVIDER_TEST_RESPOND(res.status));
  } catch (err) {
    // Conexão recusada/DNS/ilegível => literal de conexão; Timeout (> 4 s) =>
    // literal próprio (§4). AbortSignal.timeout cancelar garante que nada fica
    // pendurado. Nada é logado (sem traço de URL com query/segredo).
    const timedOut =
      !!err &&
      (err.name === 'TimeoutError' ||
        err.name === 'AbortError' ||
        (err.cause && err.cause && err.cause.name === 'TimeoutError') ||
        /timeout/i.test(String(err.message || '')));
    return result(false, null, null, timedOut ? PROVIDER_TEST_TIMEOUT : PROVIDER_TEST_CONN);
  }
}

// ---------- configurações do site (demanda config-obsidian) ----------
// Configuração de Obsidian/Memória durável da INSTÂNCIA do site: persistência
// local + bloco delimitado no AGENTS.md da instância + diagnóstico read-only.
// Contrato congelado: docs/contrato-api.md — seção "Demanda config-obsidian"
// (v1.0, 2026-12-23) + ajuste da demanda orquestracao-fixa (2026-12-23).
// TRAVA ESTRUTURAL de escrita (contrato §"Trava de escrita"): alvos
// permitidos e NADA MAIS —
//   (1) <repo>\data\settings.json (+ env SETTINGS_DATA_FILE override p/ QA);
//   (2) <instanceConfigDir()>\AGENTS.md — CONSTANTE; nenhum input do usuário
//       compõe caminho de escrita (campos do corpo são DADOS; travessia/
//       absoluto/`..` rejeitados na validação — defesa em profundidade);
//   (3) estrutura padrão de orquestração NO VAULT (demanda
//       orquestracao-fixa): SOMENTE criação do que está AUSENTE (dir
//       <projectDir>, indexFile, decisionsFile, orquestracao.md,
//       equipe-e-fluxo.md) — conteúdo existente NUNCA é
//       sobrescrito/modificado/apagado; GET e /test seguem read-only
//       estritos.
// Escrita em ~\.config\opencode\** (global), config-site\, .opencode-site\ e
// DB global é IMPOSSÍVEL por construção nessas rotas.
// SEM guard 503 serve_down (file-based — funciona com serve :4096 fora do ar).
// Envs novas (docs/contrato-api.md): SETTINGS_DATA_FILE, OBSIDIAN_VAULT_PATH.

// Override p/ QA 100% isolado (precedente AGENTS_DATA_FILE/CHAT_DB_FILE/
// OPENCODE_CONFIG_FILE — D5 do contrato). Default: <repo>\data\settings.json
// (gitignored via data/). Resolvido no boot (mesmo padrão de DATA_FILE/CHAT_DB_FILE).
const SETTINGS_FILE = process.env.SETTINGS_DATA_FILE || path.join(ROOT, 'data', 'settings.json');

// Marcadores EXATOS do bloco delimitado no AGENTS.md da instância (contrato
// §"Bloco delimitado" — uma linha cada; literais congelados pelo usuário).
const OBS_BLOCK_START = '<!-- apart-obsidian:start -->';
const OBS_BLOCK_END = '<!-- apart-obsidian:end -->';

// Defaults versionados (contrato D3/§3.5): NUNCA hardcode de caminho de
// usuário no código (portabilidade). vaultPath default = "" — o valor efetivo
// vem de settings.json; senão da env OBSIDIAN_VAULT_PATH (trim); senão "".
const OBS_DEFAULTS = Object.freeze({
  vaultPath: '',
  indexFile: 'indice.md',
  decisionsFile: 'decisoes.md',
  projectDir: 'projetos/apartamento-agentes',
});
const OBS_FIELDS = ['vaultPath', 'indexFile', 'decisionsFile', 'projectDir'];

// Literal do note do 200 do PUT (contrato D2 v2 — demanda orquestracao-fixa;
// texto anterior + frase da estrutura de orquestração, aprovado pelo usuário).
const OBS_SAVE_NOTE = 'Configuração salva na instância do site. Os agentes passam a usar esses caminhos a partir das próximas sessões — se não tiverem efeito, reinicie o serve do site (start-serve.ps1). A estrutura padrão de orquestração é criada no vault quando ausente — conteúdo existente nunca é sobrescrito.';

// Lock ÚNICO do PUT de settings (precedente configWriteLock do model-config;
// variável dedicada para não acoplar as rotas). Cobre validação + escrita
// inteira; concorrente => 409 (literal do contrato §2.3). GET e test são
// somente-leitura (sem lock — sempre seguros, E8 do handoff do Produto).
let settingsWriteLock = false;

// ---- validação estrutural dos campos (DADOS — nunca compõem caminho de escrita) ----

// Nome de arquivo simples (indexFile/decisionsFile — §2.2): apenas o nome, sem
// `/`, `\`, segmento `..`, absoluto/com letra, > 200 chars.
function isPlainFileName(v) {
  if (typeof v !== 'string') return false;
  const s = v.trim();
  if (!s || s.length > 200) return false;
  if (s === '.' || s === '..') return false;
  if (/[\/\\]/.test(s)) return false;
  if (/^[a-zA-Z]:/.test(s)) return false; // absoluto com letra (ex.: C:x)
  if (s.startsWith('\\') || s.startsWith('/')) return false; // UNC/absoluto
  return true;
}

// Caminho relativo dentro do vault (projectDir — §2.2): não-vazio, não-absoluto
// (letra+: ou UNC), sem segmento `..`. Separadores `/` e `\` aceitos (Windows).
function isRelativeInsideVault(v) {
  if (typeof v !== 'string') return false;
  const s = v.trim();
  if (!s) return false;
  if (/^[a-zA-Z]:/.test(s)) return false;
  if (s.startsWith('\\') || s.startsWith('/')) return false;
  return !s.split(/[\/\\]/).some((seg) => seg === '..');
}

// Caminho absoluto (gate vault §2.2 item 2): Windows exige letra+`:` seguida de
// separador, ou UNC `\\`.
function isAbsolutePath(v) {
  const s = String(v == null ? '' : v).trim();
  return /^[a-zA-Z]:[\/\\]/.test(s) || s.startsWith('\\\\');
}

// Motivo curto PT-BR p/ literais de erro do contrato (clamp — precedente
// modelShortReason, mas com ENOENT genérico p/ as rotas de settings).
function settingsShortReason(err) {
  const code = err && err.code ? String(err.code) : '';
  if (code === 'ENOENT') return 'arquivo não encontrado';
  if (code === 'EACCES' || code === 'EPERM') return 'permissão negada';
  const msg = String((err && err.message) || err || 'motivo desconhecido').trim().slice(0, 120);
  return msg || 'motivo desconhecido';
}

// Gate do vault (§2.2 — ordem FIXA, reporta a PRIMEIRA falha):
// vazio -> não absoluto -> não existe -> não é diretório -> sem leitura -> sem
// escrita. O gate em si só faz stat/access; a escrita no vault (só no PUT)
// limita-se à criação da estrutura padrão AUSENTE (demanda orquestracao-fixa
// — nunca sobrescreve/modifica/apaga existente; QA verifica hash/mtime dos
// arquivos pré-existentes). GET e /test seguem read-only estritos.
// Returns reason|null.
function checkVaultPath(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return 'caminho vazio — informe o caminho do vault';
  if (!isAbsolutePath(s)) return 'caminho inválido — informe um caminho absoluto';
  let st;
  try { st = fs.statSync(s); } catch { return 'não encontrado'; }
  if (!st.isDirectory()) return 'não é um diretório';
  try { fs.accessSync(s, fs.constants.R_OK); } catch { return 'sem permissão de leitura'; }
  try { fs.accessSync(s, fs.constants.W_OK); } catch { return 'sem permissão de escrita'; }
  return null; // ok
}

// Leitura best-effort campo a campo (precedente loadAgents — §3.2): arquivo
// ausente/corrompido/campo inválido => default daquele campo EM SILÊNCIO
// (console.warn opcional) — nunca 5xx. Merge (§3.5): valor válido do arquivo
// (string não-vazia após trim + validação estrutural) vence; vaultPath sem
// valor válido cai para a env OBSIDIAN_VAULT_PATH (trim) e depois para ""
// (D3 — sem hardcode de caminho de usuário no código).
function loadSettings() {
  let json = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) json = parsed;
  } catch {
    json = null; // ausente/ilegível/malformado — defaults (silêncio; precedentes loadAgents)
  }
  const obs = json && json.obsidian && typeof json.obsidian === 'object' && !Array.isArray(json.obsidian)
    ? json.obsidian
    : {};
  const envVault = String(process.env.OBSIDIAN_VAULT_PATH || '').trim();
  const pick = (field, ok) => {
    const v = obs[field];
    if (typeof v === 'string' && v.trim() && ok(v.trim())) return v.trim();
    return null;
  };
  return {
    obsidian: {
      vaultPath: pick('vaultPath', isAbsolutePath) || envVault || OBS_DEFAULTS.vaultPath,
      indexFile: pick('indexFile', isPlainFileName) || OBS_DEFAULTS.indexFile,
      decisionsFile: pick('decisionsFile', isPlainFileName) || OBS_DEFAULTS.decisionsFile,
      projectDir: pick('projectDir', isRelativeInsideVault) || OBS_DEFAULTS.projectDir,
    },
  };
}

// GET /api/settings — 200 §2.1 (contrato): estado efetivo da configuração.
// NUNCA lê o conteúdo do opencode.jsonc da instância (tem apiKey inline —
// segredo AC-23); apenas o caminho resolvido de opencodeConfigFile(). Leitura
// best-effort: degrada p/ defaults campo a campo; 500 só p/ falha inesperada
// de filesystem (rede de segurança — o caminho normal nunca lança).
function settingsGet() {
  try {
    const instDir = instanceDir();
    const cfgDir = instanceConfigDir();
    const agentsMd = path.join(cfgDir, 'AGENTS.md');
    let agentsMdExists = false;
    let blockPresent = false;
    try {
      if (fs.existsSync(agentsMd)) {
        agentsMdExists = true;
        const txt = fs.readFileSync(agentsMd, 'utf8');
        const sCount = txt.split(OBS_BLOCK_START).length - 1;
        const eCount = txt.split(OBS_BLOCK_END).length - 1;
        // Par exato na ordem start->end (informativo p/ FE; não dispara escrita).
        blockPresent = sCount === 1 && eCount === 1 && txt.indexOf(OBS_BLOCK_START) < txt.indexOf(OBS_BLOCK_END);
      }
    } catch {
      // AGENTS.md ilegível — fica false (informativo; nunca dispara escrita)
    }
    const { obsidian } = loadSettings();
    return {
      status: 200,
      body: {
        scope: 'site_instance',
        instanceDir: instDir,
        configDir: cfgDir,
        agentsMdFile: agentsMd,
        agentsMdExists,
        blockPresent,
        settingsFile: SETTINGS_FILE,
        opencodeConfigFile: opencodeConfigFile(), // SOMENTE o caminho — nunca conteúdo
        obsidian,
        defaults: OBS_DEFAULTS,
      },
    };
  } catch (err) {
    // Rede de segurança: falha inesperada de filesystem (raro — a regra mais
    // forte do contrato é degradar p/ defaults).
    return { status: 500, body: { error: `não foi possível ler as configurações: ${settingsShortReason(err)}` } };
  }
}

// POST /api/settings/obsidian/test — 200 §2.2: diagnóstico por item dos
// valores PROPOSTOS do formulário (não exige save). Caminho ruim é RESULTADO
// (status por item ∈ ok|aviso|erro|n/a), não erro HTTP. ok ⇔ vault ok.
// READ-ONLY estrito (só stat/access). Sem lock (operação imutável).
function settingsObsidianTest(body) {
  const badBody = { status: 400, body: { error: 'corpo inválido — envie { "vaultPath", "indexFile", "decisionsFile", "projectDir" } como strings' } };
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      !OBS_FIELDS.every((f) => typeof body[f] === 'string')) {
    return badBody;
  }
  const vault = String(body.vaultPath).trim();
  const vaultReason = checkVaultPath(vault);
  const vaultOk = vaultReason === null;
  const results = {
    vault: vaultOk ? { status: 'ok', reason: null } : { status: 'erro', reason: vaultReason },
  };
  if (!vaultOk) {
    // Itens n/a quando o vault falhou (contrato §2.2 — FE exibe discreto).
    results.indexFile = { status: 'n/a', reason: null };
    results.decisionsFile = { status: 'n/a', reason: null };
    results.projectDir = { status: 'n/a', reason: null };
    return { status: 200, body: { ok: false, results } };
  }
  // indexFile/decisionsFile — só-nome; ausente no vault = aviso (não bloqueia
  // save — arquivos podem ser criados depois pelo fluxo de memória, E15).
  for (const f of ['indexFile', 'decisionsFile']) {
    const name = String(body[f]).trim();
    if (!isPlainFileName(name)) {
      results[f] = { status: 'erro', reason: 'nome de arquivo inválido — use apenas o nome (sem pastas)' };
      continue;
    }
    try {
      const st = fs.statSync(path.join(vault, name));
      if (!st.isFile()) {
        // Extensão do padrão do gate vault (contrato não literal此 caso): existe
        // mas não é arquivo — decisão interna registrada no handoff.
        results[f] = { status: 'erro', reason: 'não é um arquivo' };
      } else {
        fs.accessSync(path.join(vault, name), fs.constants.R_OK);
        results[f] = { status: 'ok', reason: null };
      }
    } catch (err) {
      results[f] = (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR'))
        ? { status: 'aviso', reason: 'arquivo não encontrado no vault' }
        : { status: 'erro', reason: 'sem permissão de leitura' };
    }
  }
  // projectDir — relativo sem `..`; dentro do vault: dir => ok; arquivo =>
  // erro; ausente => aviso (E15).
  const rel = String(body.projectDir).trim();
  if (!isRelativeInsideVault(rel)) {
    results.projectDir = { status: 'erro', reason: 'caminho do projeto inválido — use caminho relativo dentro do vault, sem ".."' };
  } else {
    try {
      const st = fs.statSync(path.join(vault, rel));
      results.projectDir = st.isDirectory()
        ? { status: 'ok', reason: null }
        : { status: 'erro', reason: 'não é uma pasta' };
    } catch (err) {
      results.projectDir = (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR'))
        ? { status: 'aviso', reason: 'pasta não encontrada no vault' }
        : { status: 'erro', reason: 'sem permissão de leitura' };
    }
  }
  return { status: 200, body: { ok: vaultOk, results } };
}

// Plano do bloco delimitado (§3.4 + pré-validação §2.3 passo 3). Modos:
// 'criar' (arquivo ausente — realidade atual da instância) | 'anexar' (existe,
// zero marcadores) | 'substituir' (par exato start->end). Malformado (fim
// antes de start, marcador órfão ou duplicado >1x) => lança — o chamador
// responde 500 e NENHUM arquivo é tocado (correção é manual pelo usuário).
function obsBlockPlan(txt) {
  const sCount = txt.split(OBS_BLOCK_START).length - 1;
  const eCount = txt.split(OBS_BLOCK_END).length - 1;
  if (sCount === 0 && eCount === 0) return { mode: 'anexar' };
  if (sCount !== 1 || eCount !== 1) throw new Error('malformado');
  const sIdx = txt.indexOf(OBS_BLOCK_START);
  const eIdx = txt.indexOf(OBS_BLOCK_END);
  if (eIdx < sIdx) throw new Error('malformado');
  return { mode: 'substituir', sIdx, eIdx };
}

// Conteúdo do bloco (template D2 do handoff do Produto §3.4 — aprovado pelo
// usuário; valores vêm do settings). Retorna linhas SEM EOL.
function obsBlockLines(o) {
  return [
    OBS_BLOCK_START,
    '## Obsidian — memória durável do site',
    `- Vault: ${o.vaultPath}`,
    `- Arquivo de índice: ${o.vaultPath}\\${o.indexFile}`,
    `- Arquivo de decisões: ${o.vaultPath}\\${o.decisionsFile}`,
    `- pasta do projeto: ${o.vaultPath}\\${o.projectDir}`,
    `Regras: antes de assumir fatos do projeto, abrir o ${o.indexFile} e ler apenas a nota da frente atual; fatos duráveis (decisões/arquitetura) são gravados SOMENTE em ${o.decisionsFile}, estilo telegráfico, 1 linha por fato; histórico de chat NÃO vai para o Obsidian; nunca gravar segredos (senhas, tokens, API keys, .env).`,
    OBS_BLOCK_END,
  ];
}

// Montagem do conteúdo final do AGENTS.md da instância por modo (§3.4):
// EOL segue o arquivo (existente com \r\n => \r\n; novo => \n). 'criar': só o
// bloco + EOL final. 'anexar': conteúdo anterior BYTE-IDÊNTICO + linha em
// branco + bloco + EOL final. 'substituir': só o interior do par é trocado
// (marcadores preservados; resto byte-idêntico). Retorna string final.
function obsBuildAgentsMd(mode, orig, lines) {
  const eol = (mode !== 'criar' && orig.includes('\r\n')) ? '\r\n' : '\n';
  const block = lines.join(eol) + eol;
  if (mode === 'criar') return block;
  if (mode === 'anexar') {
    const base = orig.endsWith(eol) || orig === '' ? orig : orig + eol;
    const sep = base === '' || base.endsWith(eol + eol) ? '' : eol;
    return base + sep + block;
  }
  // substituir: plan já validou par exato start->end (indexOf no orig). O
  // miolo trocado cobre [START .. END inclusive da linha do END]; o sufixo
  // começa DEPOIS do eol que encerra a linha do END — caso contrário o eol
  // final do bloco seria somado ao sufixo a cada substituir (crescimento do
  // arquivo), violando a estabilidade de PUTs repetidos (AC-3.11/E17).
  const sIdx = orig.indexOf(OBS_BLOCK_START);
  const eIdx = orig.indexOf(OBS_BLOCK_END);
  const eolIdx = orig.indexOf(eol, eIdx);
  const suffixStart = eolIdx === -1 ? orig.length : eolIdx + eol.length;
  return orig.slice(0, sIdx) + lines.join(eol) + eol + orig.slice(suffixStart);
}

// ---- estrutura padrão de orquestração no vault (demanda orquestracao-fixa)
// Criada pelo PUT APÓS passar o gate: dir <projectDir>, indexFile,
// decisionsFile, orquestracao.md e equipe-e-fluxo.md — CRIAÇÃO SOMENTE do que
// está AUSENTE (arquivo existente é byte-idêntico após o PUT: nunca
// sobrescreve/modifica/apaga). Conteúdo = template canônico da orquestração
// FIXA (roster 7 + pipeline hub-and-spoke); wikilinks usam os campos do
// settings (basename sem .md; caminho do projeto normalizado com `/`).
const OBS_ORCH_BASE = 'orquestracao';
const OBS_EQUIPE_BASE = 'equipe-e-fluxo';

function obsWikiBase(file) {
  return String(file == null ? '' : file).trim().replace(/\.md$/i, '');
}

function obsProjNorm(projectDir) {
  return String(projectDir == null ? '' : projectDir).split(/[\\/]+/).filter(Boolean).join('/');
}

function obsIndexLines(o) {
  const proj = obsProjNorm(o.projectDir);
  return [
    '# Índice',
    '',
    `- [[${proj}/${OBS_ORCH_BASE}|Orquestração dos agentes]] · [[${proj}/${OBS_EQUIPE_BASE}|Equipe e fluxo]] · [[${obsWikiBase(o.decisionsFile)}|Decisões]]`,
  ];
}

function obsDecisionsLines() {
  return [
    '# Decisões',
    '',
    'Log de decisões — 1 linha por fato: `AAAA-MM-DD | tópico: decisão seca`.',
  ];
}

function obsOrchLines(o) {
  const dec = obsWikiBase(o.decisionsFile);
  const idx = obsWikiBase(o.indexFile);
  return [
    '# Apartamento de Agentes — Orquestração',
    '',
    `Equipe: [[${OBS_EQUIPE_BASE}|Equipe e fluxo]] · Índice: [[${idx}|Índice]] · Decisões: [[${dec}|Decisões]]`,
    '',
    'Orquestração hub-and-spoke FIXA: todo roteamento passa pelo Tech Lead; executivos não delegam entre si. Equipe padrão de 7 agentes — roster fixo garantido pelo site (`agent-defs.js`/`server.js`).',
    '',
    '## Equipe (7 agentes fixos)',
    '',
    '| Agente | ID | Papel |',
    '|---|---|---|',
    '| **Tech Lead** | `tech-lead` | Orquestrador: analisa a demanda, congela o contrato, roteia retrabalho/aprovação do QA, libera o merge e consolida a entrega; único gatilho da branch |',
    '| **Produto** | `produto` | Regra de negócio e critérios de aceite binários — acionado imediatamente em modo somente leitura (sem esperar branch); UI/UX não é com ele |',
    '| **Front-end** | `front-end` | UI/UX + implementação na branch (hierarquia, estados, acessibilidade, responsividade) |',
    '| **Back-end** | `back-end` | Regras de negócio/API/DB/segurança na branch; contrato alinhado via TL |',
    '| **QA** | `qa` | Valida na MESMA branch; 100% das premissas + critérios UX testáveis; reporta ao TL |',
    '| **DevOps** | `devops` | Cria a branch sob demanda do TL; commita; merge --no-ff na main + branch -d; push só com autorização |',
    '| **Analista** | `analista` | Via rápida (fora da esteira): respostas curtas, localizar arquivos/URLs/logs, inspeções somente leitura |',
    '',
    '## Pipeline padrão',
    '',
    '```',
    'Usuário ➔ Tech Lead (hub — todo roteamento passa por ele)',
    '   ├─ regra de negócio nova/ambígua? ➔ Produto IMEDIATAMENTE somente leitura (sem branch)',
    '   ├─ TL congela o contrato de API (fonte única de verdade)',
    '   ➔ DevOps cria a branch ➔ Front-end/Back-end executam APENAS na branch (alinhamento via TL)',
    '   ➔ QA valida na MESMA branch e responde ao TL',
    '   │    reprovado ➔ TL roteia o retrabalho (máx. 3 ciclos ➔ TL escala ao usuário)',
    '   ➔ aprovado: TL libera DevOps ➔ revisão de diff/configs ➔ Conventional Commit ➔ merge --no-ff na main + branch -d',
    '   ➔ TL consolida e entrega (após OK do QA + hash do merge) ➔ Usuário',
    '```',
    '',
    '- TL pula Produto em ajustes visuais e tarefas técnicas triviais (UI/UX é atribuição do Front-end).',
    '- Via rápida (Analista) fora da esteira; demanda que exija edição para no diagnóstico e encaminha ao TL.',
    '- Handoffs: FE/BE➔QA (arquivos, implementação, cenários); QA➔TL (esperado vs atual); DevOps➔TL (início/fim da branch).',
  ];
}

function obsEquipeLines(o) {
  const dec = obsWikiBase(o.decisionsFile);
  return [
    '# Apartamento de Agentes — Equipe e fluxo de delegação',
    '',
    `Visão consolidada: [[${OBS_ORCH_BASE}|Orquestração]] · Decisões: [[${dec}|Decisões]]`,
    '',
    '- Equipe real de 7 agentes FIXOS: **Tech Lead** (hub — sessão primária ao vivo do opencode), **Produto**, **Front-end**, **Back-end**, **QA**, **DevOps** e **Analista** (Assistente Rápido, fora da esteira).',
    '- Fluxo: Usuário ➔ TL ➔ [Produto somente leitura em regra de negócio nova/ambígua] ➔ TL congela o contrato ➔ DevOps cria a branch ➔ FE/BE na branch (contrato é a fonte única; alinhamento via TL) ➔ QA na MESMA branch ➔ reprovação: TL roteia (máx. 3 ciclos, depois escala ao usuário) ➔ aprovação: TL libera DevOps (merge --no-ff na main + branch -d; push só com autorização explícita) ➔ TL consolida e entrega.',
    '- Hub-and-spoke: nenhum agente executivo delega a outro — tudo roteia pelo TL.',
    '- Governança: decisão técnica é autônoma (resume no final); ambiguidade de regra de negócio escala ao TL ➔ lista única de dúvidas ao usuário (com opção recomendada).',
    '- Handoffs: FE/BE➔QA (arquivos, implementação, cenários de teste); QA➔TL (esperado vs atual — aprovação também passa pelo TL); DevOps➔TL no início (branch nova, conflitos) e no fim (commits, hash do merge, configs, status de push).',
    '- Fluxo de delegação obrigatório mesmo para trabalhos pequenos de engenharia; dúvidas puramente informativas ficam com o TL direto ou o Analista.',
  ];
}

// Cria a estrutura AUSENTE no vault. Lança em qualquer falha de fs (o PUT
// traduz em 500 sem estado persistido). Idempotente: só cria o que falta.
function ensureObsVaultStructure(o) {
  const projDir = path.join(o.vaultPath, o.projectDir);
  fs.mkdirSync(projDir, { recursive: true });
  const targets = [
    [path.join(o.vaultPath, o.indexFile), obsIndexLines(o)],
    [path.join(o.vaultPath, o.decisionsFile), obsDecisionsLines(o)],
    [path.join(projDir, OBS_ORCH_BASE + '.md'), obsOrchLines(o)],
    [path.join(projDir, OBS_EQUIPE_BASE + '.md'), obsEquipeLines(o)],
  ];
  for (const [file, lines] of targets) {
    if (fs.existsSync(file)) continue; // existente NUNCA é tocado
    fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
  }
}

// PUT /api/settings/obsidian — §2.3 (contrato): corpo flat 4 campos
// OBRIGATÓRIOS (tudo-ou-nada). Sequência sob lock único: validar corpo ->
// gate vault (400) -> validação estrutural dos campos (400) -> PRÉ-VALIDAR
// marcadores do AGENTS.md (malformado => 500, NADA gravado) -> mkdir dirs ->
// ESTRUTURA no vault (criação só do ausente — demanda orquestracao-fixa;
// falha => 500 sem estado persistido) -> gravar settings.json (overwrite
// total, indent 2) -> gravar bloco. 200 SEM
// echo (FE refaz GET — precedente model-config). Falha pós-settings no bloco
// => 500 documentado (settings permanece; retry idempotente; sem rollback).
async function settingsObsidianPut(req) {
  if (settingsWriteLock) {
    return { status: 409, body: { error: 'operação de configurações em andamento — aguarde' } };
  }
  // Lock ANTES do primeiro await (leitura do corpo): dois PUTs simultâneos =>
  // um vence, outro 409 de forma determinística (AC-3.9).
  settingsWriteLock = true;
  try {
    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      return { status: 400, body: { error: err.message } }; // JSON inválido/payload muito grande
    }
    // Ceder o event loop UMA vez (setImmediate) com o lock já adquirido: com
    // corpo em um único segmento TCP (típico de loopback), o readBody resolveria
    // em microtask e este PUT terminaria (fs síncrono + res) antes de um PUT
    // concorrente já enfileirado ser processado — o 409 do lock (AC-3.9 do
    // contrato) ficaria inalcançável. O yield garante que a requisição
    // concorrente alcance a checagem do lock. Detalhe interno: nenhuma
    // resposta/observável muda além da alcançabilidade do 409 prometido.
    await new Promise((r) => setImmediate(r));
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        !OBS_FIELDS.every((f) => typeof body[f] === 'string')) {
      return { status: 400, body: { error: 'corpo inválido — envie { "vaultPath", "indexFile", "decisionsFile", "projectDir" } como strings' } };
    }
    const o = {
      vaultPath: String(body.vaultPath).trim(),
      indexFile: String(body.indexFile).trim(),
      decisionsFile: String(body.decisionsFile).trim(),
      projectDir: String(body.projectDir).trim(),
    };
    // Validação estrutural dos campos de DADOS (§2.3 passo 1 — antes do gate
    // do vault para manter a ordem de precedência de erros do contrato).
    if (!isPlainFileName(o.indexFile)) {
      return { status: 400, body: { error: 'campo "indexFile" inválido: nome de arquivo inválido — use apenas o nome (sem pastas)' } };
    }
    if (!isPlainFileName(o.decisionsFile)) {
      return { status: 400, body: { error: 'campo "decisionsFile" inválido: nome de arquivo inválido — use apenas o nome (sem pastas)' } };
    }
    if (!isRelativeInsideVault(o.projectDir)) {
      return { status: 400, body: { error: 'campo "projectDir" inválido: caminho do projeto inválido — use caminho relativo dentro do vault, sem ".."' } };
    }
    // Gate do vault (§2.3 passo 2 — mesma ordem/literais do §2.2) — NADA é gravado se reprovar.
    const vaultReason = checkVaultPath(o.vaultPath);
    if (vaultReason) return { status: 400, body: { error: `caminho do vault inválido: ${vaultReason}` } };
    // PRÉ-VALIDAÇÃO dos marcadores ANTES de qualquer escrita (E5/AC-3.6).
    const agentsMd = path.join(instanceConfigDir(), 'AGENTS.md');
    let orig = null;
    try {
      // Realidade atual da instância: AGENTS.md ausente => modo criar.
      if (fs.existsSync(agentsMd)) orig = fs.readFileSync(agentsMd, 'utf8');
    } catch (err) {
      return { status: 500, body: { error: `não foi possível ler o AGENTS.md da instância: ${settingsShortReason(err)}` } };
    }
    let plan;
    try {
      plan = orig === null ? { mode: 'criar' } : obsBlockPlan(orig);
    } catch {
      // Malformado (fim antes de start / órfão / duplicado) — NENHUM arquivo
      // tocado (a pré-validação roda antes de qualquer escrita); correção é
      // manual pelo usuário (literal do contrato §2.3).
      return { status: 500, body: { error: `bloco delimitado do AGENTS.md da instância está malformado — corrija manualmente em ${agentsMd}` } };
    }
    // mkdir dos dirs de escrita ANTES de salvar (E12/E14 — precedentes
    // initChatDb/saveAgents): falha => 500 sem nenhum estado parcial.
    const cfgDir = path.dirname(agentsMd);
    try {
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
    } catch (err) {
      return { status: 500, body: { error: `não foi possível gravar as configurações: ${settingsShortReason(err)}` } };
    }
    // (0) Estrutura padrão de orquestração no vault (demanda orquestracao-
    // fixa — ajusta a trava do §5): criação SOMENTE do ausente; conteúdo
    // existente nunca é tocado. Falha => 500 SEM nenhum estado persistido
    // (settings/AGENTS.md intactos); repetir o PUT é idempotente.
    try {
      ensureObsVaultStructure(o);
    } catch (err) {
      return { status: 500, body: { error: `não foi possível criar a estrutura de orquestração no vault: ${settingsShortReason(err)}` } };
    }
    // (1) settings.json — overwrite total, indent 2, sem debounce (save explícito).
    try {
      fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ obsidian: o }, null, 2), 'utf8');
    } catch (err) {
      return { status: 500, body: { error: `não foi possível gravar as configurações: ${settingsShortReason(err)}` } };
    }
    // (2) Bloco no <configDir>\AGENTS.md (alvo CONSTANTE — trava estrutural).
    // Falha aqui => 500 documentado: settings.json PERMANECE salvo; repetir o
    // PUT é idempotente; sem rollback automático (janela estreita — §2.3).
    try {
      const final = obsBuildAgentsMd(plan.mode, orig, obsBlockLines(o));
      fs.writeFileSync(agentsMd, final, 'utf8');
    } catch (err) {
      return { status: 500, body: { error: `não foi possível gravar o AGENTS.md da instância: ${settingsShortReason(err)}` } };
    }
    return { status: 200, body: { ok: true, note: OBS_SAVE_NOTE } }; // SEM echo — FE refaz GET
  } finally {
    settingsWriteLock = false;
  }
}

// Dispatcher dedicado das rotas /api/settings* — chamado em handleApi por
// pathname (parts[1] === 'settings'; não colide com /api/chat*, /api/model*,
// /api/model-config, /api/agents/:id). Roteia:
//   GET  /api/settings                -> settingsGet
//   POST /api/settings/obsidian/test  -> settingsObsidianTest
//   PUT  /api/settings/obsidian       -> settingsObsidianPut
//   GET|PUT /api/settings/agents      -> buildAgentsList | agentsSettingsPut
//   DELETE /api/settings/agents/<id>  -> agentsSettingsDelete (id = segmento
//     cru — fora da whitelist scanDefs => 400; nunca compõe caminho)
//   GET  /api/settings/providers     -> providersSettingsGet (read-only — §1)
//   PUT|DELETE /api/settings/providers/<id> -> providersSettingsPut|Delete (id =
//     segmento cru — regex §0 decide; nunca compõe caminho)
//   POST /api/settings/providers/<id>/test -> providerSettingsTest (read-only,
//     SEM lock — §4)
//   POST /api/settings/opencode/restart -> settingsOpencodeRestart (restart
//     manual do serve pela UI — single-flight compartilhado com o laço de health)
//   partes >= 5 (travessias com / literal; exceto providers/<id>/test) => 404 do rodapé.
// Padrões do repo: 405 'método não permitido'; 404 'rota não encontrada';
// 400 via readBody ('JSON inválido'/'payload muito grande'). SEM 503.
async function handleSettingsApi(req, res, parts) {
  if (parts.length === 2) { // ['api','settings']
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'método não permitido' });
    const r = settingsGet();
    return sendJson(res, r.status, r.body);
  }
  if (parts.length === 3 && parts[2] === 'obsidian') { // PUT /api/settings/obsidian
    if (req.method !== 'PUT') return sendJson(res, 405, { error: 'método não permitido' });
    const r = await settingsObsidianPut(req);
    return sendJson(res, r.status, r.body);
  }
  if (parts.length === 4 && parts[2] === 'obsidian' && parts[3] === 'test') { // POST .../test
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'método não permitido' });
    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
    const r = settingsObsidianTest(body);
    return sendJson(res, r.status, r.body);
  }
  if (parts.length === 3 && parts[2] === 'agents') { // GET|PUT /api/settings/agents
    if (req.method !== 'GET' && req.method !== 'PUT') return sendJson(res, 405, { error: 'método não permitido' });
    const r = req.method === 'GET' ? buildAgentsList() : await agentsSettingsPut(req);
    return sendJson(res, r.status, r.body);
  }
  if (parts.length === 4 && parts[2] === 'agents') { // DELETE /api/settings/agents/<agent_id>
    if (req.method !== 'DELETE') return sendJson(res, 405, { error: 'método não permitido' });
    const r = await agentsSettingsDelete(parts[3]); // segmento cru — whitelist decide
    return sendJson(res, r.status, r.body);
  }
  if (parts.length === 3 && parts[2] === 'providers') { // GET /api/settings/providers
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'método não permitido' });
    const r = providersSettingsGet(); // read-only — SEM lock (§1)
    return sendJson(res, r.status, r.body);
  }
  if (parts.length === 4 && parts[2] === 'providers') { // PUT|DELETE /api/settings/providers/<id>
    if (req.method !== 'PUT' && req.method !== 'DELETE') return sendJson(res, 405, { error: 'método não permitido' });
    // id = segmento cru — regex §0 decide; nunca compõe caminho (precedente agents)
    const r = req.method === 'PUT' ? await providersSettingsPut(req, parts[3]) : await providersSettingsDelete(parts[3]);
    return sendJson(res, r.status, r.body);
  }
  if (parts.length === 5 && parts[2] === 'providers' && parts[4] === 'test') { // POST .../<id>/test
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'método não permitido' });
    const r = await providerSettingsTest(req, parts[3]); // read-only — SEM lock (§4)
    return sendJson(res, r.status, r.body);
  }
  if (parts.length === 4 && parts[2] === 'opencode' && parts[3] === 'restart') { // POST ...
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'método não permitido' });
    const r = await settingsOpencodeRestart();
    return sendJson(res, r.status, r.body);
  }
  return sendJson(res, 404, { error: 'rota não encontrada' });
}

// ---------- chat com agentes opencode (demanda chat-agentes) ----------
// Runtime dedicado: `opencode serve` na porta OPENCODE_SITE_PORT (default 4096),
// instância autocontida por XDG (<repo>\.instance\ — default desde 2026-12-23,
// demanda portabilidade-instancia; antes .opencode-site\) gerenciada por
// scripts\start-serve.ps1. Este bloco cobre o contrato congelado
// (docs\contrato-api.md — seção "Demanda chat-agentes"):
//   (a) health-check ~15 s + restart com backoff reacionando o start script (§1);
//   (b) proxy /api/chat/* (sessões, histórico, mensagem, cancel, permissão,
//       pergunta, status — §2);
//   (c) UM único assinante do GET /event do serve, retransmitido como evento
//       'chat' no /stream do site, filtrado pelos agentes do site (§3).
// Segurança (AC-23): segredos do runtime (auth.json / apiKey inline no jsonc)
// nunca são logados nem ecoados em resposta — em erro de upstream registra-se
// apenas status/_tag estrutural.
const SERVE_PORT = Number(process.env.OPENCODE_SITE_PORT) || 4096;
// Guard anti-respingo dev->prod (2026-12-24): instância com PORT != 3000 NUNCA
// pode gerenciar o serve da produção (4096) — default ausente de OPENCODE_SITE_PORT
// cairia nele e spawnServeScript/health-restart derrubaria o serve da prod.
if (PORT !== 3000 && SERVE_PORT === 4096) {
  console.error('[serve-guard] PORT!=3000 com OPENCODE_SITE_PORT ausente/4096 — recusando gerenciar o serve da produção. Set OPENCODE_SITE_PORT.');
  process.exit(1);
}
const SERVE_HOST = '127.0.0.1';
const SERVE_HEALTH_MS = 15000; // ciclo de health-check (§1: ~15 s)
const SERVE_DOWN_AFTER = 3; // falhas consecutivas => estado serveDown (§1)
const SERVE_PROBE_TIMEOUT_MS = 3000;
// Backoff de restart (§1: 5 s -> 30 s, máx. 5 tentativas). Esgotadas, o ciclo
// de health continua reportando serveDown até intervenção manual (log warns).
const SERVE_RESTART_DELAYS = [5000, 10000, 20000, 30000, 30000];
const SERVE_SPAWN_TIMEOUT_MS = 90000; // teto do spawn do script (readiness 15 s + npm eventual do 1º boot)
const SERVE_CALL_TIMEOUT_MS = 10000; // chamadas de controle (abort/legacy reply/listagem/status)
// POST de mensagem: SEM timeout — turno de modelo pode levar minutos (§2).
const CHAT_CACHE_MS = 30000; // TTL do cache sid -> agentId e da varredura de defs

// ---- SQLite do site (demanda chat-sqlite-historico — contrato §1) ----
// Persistência PRÓPRIA das sessões de chat por agente: chat_session (ciclo
// active/archived + resumo + timestamps + last_status) e chat_active (ponteiro
// da sessão ativa — D2/R6). Journal default — processo único síncrono não
// precisa de WAL (-wal/-shm ainda gitignored por precaução). R1: rows de
// chat_session NUNCA são removidas; arquivar apenas muda status (a única
// transação que arquiva é a rotação). Init idempotente no boot (IF NOT
// EXISTS); clone fresco não tem data/ — mkdirSync recursivo do dir do DB.
const CHAT_DB_FILE = process.env.CHAT_DB_FILE || path.join(ROOT, 'data', 'apartamento.db');
let chatDb = null;

function initChatDb() {
  try {
    fs.mkdirSync(path.dirname(CHAT_DB_FILE), { recursive: true });
    chatDb = new DatabaseSync(CHAT_DB_FILE);
    chatDb.exec(`
      CREATE TABLE IF NOT EXISTS chat_session (
        session_id  TEXT PRIMARY KEY,
        agent_id    TEXT NOT NULL,               -- defId (D1)
        status      TEXT NOT NULL CHECK (status IN ('active','archived')),
        summary     TEXT NOT NULL DEFAULT '',    -- trunc(120)+'…' da 1ª msg user; '' legado até backfill (F2)
        created_at  TEXT NOT NULL,               -- ISO-8601 UTC
        archived_at TEXT,                        -- NULL quando active
        last_status TEXT CHECK (last_status IN ('done','truncated','error'))
      );
      CREATE INDEX IF NOT EXISTS ix_chat_session_agent ON chat_session(agent_id, status);
      CREATE UNIQUE INDEX IF NOT EXISTS ux_chat_session_active ON chat_session(agent_id) WHERE status = 'active';
      CREATE TABLE IF NOT EXISTS chat_active (
        agent_id   TEXT PRIMARY KEY,             -- ponteiro (D2); ≤1 por agente por construção
        session_id TEXT NOT NULL,
        updated_at TEXT NOT NULL                 -- ISO-8601 UTC
      );
    `);
  } catch (err) {
    // DB corrompido/inderrotável não derruba o site (padrão graceful do repo —
    // cf. loadAgents): chatDb fica null e as rotas de chat que tocam o DB
    // caem no 500 do dispatcher via chatDbx().
    console.error('[chat-db] init falhou:', err.message);
    chatDb = null;
  }
}

// ---- helpers do SQLite do site ----
// Guard único: init falhou (chatDb null) => erro claro que o dispatcher
// mapeia em 500, em vez de TypeError críptico em cada prepare.
function chatDbx() {
  if (!chatDb) throw new Error('chat db indisponível (ver log [chat-db])');
  return chatDb;
}

// Ponteiro da sessão ativa (D2/R6): ≤1 por agente por construção (PK agent_id).
function chatActivePointer(agentId) {
  const row = chatDbx().prepare('SELECT session_id FROM chat_active WHERE agent_id = ?').get(agentId);
  return row ? row.session_id : null;
}

// Upsert do ponteiro (adoção D3 / reparo F4 / 1ª mensagem R2b).
function chatSetActivePointer(agentId, sid) {
  chatDbx()
    .prepare('INSERT OR REPLACE INTO chat_active (agent_id, session_id, updated_at) VALUES (?, ?, ?)')
    .run(agentId, sid, new Date().toISOString());
}

// Row active de sessão nova (R2a adoção / R2b 1ª mensagem). INSERT OR IGNORE:
// PK session_id já presente (corrida entre GETs concorrentes) mantém a row
// existente — a adoção é idempotente por construção.
function chatInsertActiveSession(agentId, sid, createdAtIso, summary) {
  chatDbx()
    .prepare(
      "INSERT OR IGNORE INTO chat_session (session_id, agent_id, status, summary, created_at, archived_at, last_status) VALUES (?, ?, 'active', ?, ?, NULL, NULL)"
    )
    .run(sid, agentId, summary, createdAtIso);
}

// ISO-8601 UTC a partir do epoch ms do runtime (S.time.created — adoção D3);
// string ISO também aceita (defensivo); ausente/inválido => agora (adoção
// nunca pode falhar por timestamp malformado).
function chatIsoFromEpoch(v) {
  if (typeof v === 'string') {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return new Date(t).toISOString();
  }
  const n = Number(v);
  const d = Number.isFinite(n) && n > 0 ? new Date(n) : new Date();
  return d.toISOString();
}

// Resumo da sessão (R12): whitespace colapsado + truncagem no padrão do FE
// (chat.js trunc: >120 chars => slice(0,120)+'…'). Usado na criação (1ª msg)
// e no backfill do arquivamento (F2).
function chatTruncSummary(s) {
  const t = typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '';
  return t.length > 120 ? t.slice(0, 120) + '…' : t;
}

// ---- demanda chat-sessao-real (contrato congelado §1-§6) ----
// DB principal do opencode: leitura read-only das rotas reais (active/
// real-history/old-sessions + classificação da sid no message). Default =
// caminho real da máquina (produção); QA aponta para uma cópia temp
// (OPENCODE_MAIN_DB) — o arquivo real NUNCA é escrito (AC-22).
const OPENCODE_MAIN_DB =
  process.env.OPENCODE_MAIN_DB || path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');
// Base do serve da INSTÂNCIA PRINCIPAL — plug de ESCRITA na sessão real (§4).
// Default AUSENTE: env não setada OU serve inacessível/timeout => 503
// escrita_em_sessao_real_indisponivel (AC-19). O site nunca sobe/mata
// opencode/serve (D1 — proibido); só faz proxy.
const OPENCODE_MAIN_SERVE_URL = String(process.env.OPENCODE_MAIN_SERVE_URL || '').trim();
// Janela de `running` CONGELADA (D9/§1): atividade (time_updated /
// time.updated) nos últimos 5 min => running:true. Inválido => false.
const REAL_RUNNING_WINDOW_MS = 300000;
// Part types renderizáveis (§2 — espelha RENDERABLE_PARTS do FE + step-finish
// usado nos chips); step-start/snapshot/patch/etc. são "parts internas" e
// saem filtradas (spec §2.2 / contrato §2).
const REAL_PART_TYPES = new Set(['text', 'reasoning', 'tool', 'step-finish', 'file']);

// ---- leitura read-only do DB principal (§1-§3) ----
// Handle readOnly NOVO por chamada (precedente bridge.js DatabaseSync
// readOnly): AC-22 — nenhuma rota de leitura abre o arquivo p/ escrita, o
// hash do DB real fica inalterado e reabrir por chamada sempre lê a versão
// corrente do arquivo (snapshot/rollback do TUI não engana o handle velho).
function mainDbReadOnly() {
  return new DatabaseSync(OPENCODE_MAIN_DB, { readOnly: true });
}

// Sessão top-level mais recente do defId — mesmo critério do bridge
// (agent = defId, ORDER BY time_updated DESC) + filtro top-level (parent_id
// nulo — B18). LANÇA em DB ilegível/ausente: active degrada p/ ponteiro do
// chat; real-history/old-sessions respondem 502 'falha na leitura do DB
// principal' (catálogo do contrato §0).
function mainLatestTopSession(db, agentId) {
  const row = db
    .prepare(
      `SELECT id, title, time_created, time_updated FROM session
       WHERE agent = ? AND (parent_id IS NULL OR parent_id = '')
       ORDER BY time_updated DESC, id DESC LIMIT 1`
    )
    .get(agentId);
  if (!row) return null;
  return {
    id: row.id,
    title: row.title || '',
    createdAt: Number(row.time_created) || 0,
    timeUpdated: Number(row.time_updated) || 0,
  };
}

// A sid existe no DB principal? Classificação do ramo real (§4). Falha de
// leitura => false (degrada p/ o fluxo chat vigente — nunca bloqueia o chat).
function mainDbHasSession(sid) {
  let db = null;
  try {
    db = mainDbReadOnly();
    return !!db.prepare('SELECT id FROM session WHERE id = ?').get(sid);
  } catch (err) {
    console.warn('[chat-real] DB principal ilegível — degradando p/ o ramo chat:', err.message);
    return false;
  } finally {
    if (db) { try { db.close(); } catch { /* já fechado */ } }
  }
}

// Regra de `running` congelada (D9/§1): atividade há <= 5 min.
// Ausente/inválido => false (nunca lança).
function runningFromTime(timeMs) {
  const t = Number(timeMs);
  return Number.isFinite(t) && t > 0 && Date.now() - t <= REAL_RUNNING_WINDOW_MS;
}

// HTTP genérico contra o serve da instância PRINCIPAL (ramo real §4) — mesmo
// formato de resolve {status, body} do serveHttp, mas com base vinda de
// OPENCODE_MAIN_SERVE_URL. Só http:// (endpoint local por contrato — rejeita
// esquema não-http); URL malformada REJECT cai no 503 do §4. timeoutMs
// opcional: o POST de mensagem NÃO passa timeout (turno de modelo minutos).
function httpCall(method, baseUrl, pathname, opts = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(pathname, baseUrl);
    } catch (err) {
      reject(new Error('OPENCODE_MAIN_SERVE_URL inválida: ' + err.message));
      return;
    }
    if (u.protocol !== 'http:') {
      reject(new Error('OPENCODE_MAIN_SERVE_URL deve começar com http://'));
      return;
    }
    const data = opts.body !== undefined ? JSON.stringify(opts.body) : null;
    const headers = {};
    if (data !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(data);
    }
    const req = http.request(
      { host: u.hostname, port: u.port || 80, method, path: u.pathname + u.search, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          if (raw) {
            try {
              parsed = JSON.parse(raw);
            } catch {
              parsed = raw; // corpo não-JSON
            }
          }
          resolve({ status: res.statusCode || 0, body: raw === '' ? null : parsed });
        });
      }
    );
    if (opts.timeoutMs) req.setTimeout(opts.timeoutMs, () => req.destroy(new Error('timeout do serve principal')));
    req.on('error', reject);
    if (data !== null) req.write(data);
    req.end();
  });
}

let serveUp = false; // último estado conhecido do probe de health
let serveFails = 0; // falhas consecutivas do probe
let serveRestarts = 0; // tentativas de restart já gastas na janela atual
let restartRunning = false; // single-flight do laço de restart
let chatSseReq = null; // assinante SSE do serve (http.ClientRequest ou null)
let chatSseBackoff = 1000; // backoff de reconexão do assinante (cap 10 s)
let chatSseTimer = null;
const sessionAgentCache = new Map(); // sid -> { agentId, ts }
const knownSiteSessions = new Set(); // sids já atribuídos a um agente do site
let chatDefsCache = { ts: 0, ids: new Set() };

// ---- helper HTTP contra o serve (node:http; timeout por chamada) ----
// resolve {status, body(json|texto|null)}; REJECT em erro de rede/timeout — o
// chamador decide o mapeamento (POST de mensagem não usa timeout).
function serveHttp(method, pathname, opts = {}) {
  return new Promise((resolve, reject) => {
    const data = opts.body !== undefined ? JSON.stringify(opts.body) : null;
    const headers = {};
    if (data !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(data);
    }
    const req = http.request(
      { host: SERVE_HOST, port: SERVE_PORT, method, path: pathname, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          if (raw) {
            try {
              parsed = JSON.parse(raw);
            } catch {
              parsed = raw; // corpo não-JSON
            }
          }
          resolve({ status: res.statusCode || 0, body: raw === '' ? null : parsed });
        });
      }
    );
    if (opts.timeoutMs) req.setTimeout(opts.timeoutMs, () => req.destroy(new Error('timeout do serve')));
    req.on('error', reject);
    if (data !== null) req.write(data);
    req.end();
  });
}

async function serveProbe() {
  try {
    const r = await serveHttp('GET', '/global/health', { timeoutMs: SERVE_PROBE_TIMEOUT_MS });
    return r.status === 200;
  } catch {
    return false;
  }
}

// ============================================================================
// Fallback de provedor por agente (demanda fallback-provedor-cota, 2026-12-24)
// ----------------------------------------------------------------------------
// Contrato congelado: docs/contrato-api.md — seção "Demanda fallback-provedor-cota"
// (v1.0 — §1 estado/ciclo, §2 rotas, §3 SSE, §4 detecção, §5 guard, §6 settings,
// §7 retentativa, §8 injeção, §9 hook de teste). Regras-mestras:
//  - Retentativa ÚNICA automática por episódio de erro (AC-07/AC-08); o erro do
//    turno de retentativa NUNCA re-dispara um novo episódio.
//  - Guard: SOMENTE o provider padrão online (modelGetState 'online') retenta —
//    offline/parando/iniciando/erro => blocked + notificação (nunca troca às cegas).
//  - NUNCA escreve config/jsonc (AC-20 — a troca é INJEÇÃO de model por mensagem
//    no proxy); conteúdo de erro nunca é logado/ecoado (AC-23 — só error.name/sid/id).
//  - Estado em memória (Map defId -> shape §1): o restart do processo do site zera
//    (AC-27); restart em voo do serve isolado => reset de episódio (§1: active
//    preservado, failed/blocked limpos + SSE).
// ============================================================================

const FALLBACK_SCAN_MS = 3000;               // tick do scan dual-read (precedente LOOP_MS do bridge)
const FALLBACK_SCAN_LIMIT = 500;             // teto de mensagens por tick (precedente chatHistory)
const FALLBACK_DEDUP_CAP = 2000;             // FIFO dos conjuntos de dedup por messageID
const FALLBACK_TEST_ENV = 'FALLBACK_TEST_HOOK';
// Franquia da 2ª tentativa da VERIFICAÇÃO de limpeza (§7): se a releitura do DB
// logo após o DELETE ainda vê mensagem do turno falho, reconfere após esta
// janela (race de escrita do runtime) antes de declarar 'failed'.
const FALLBACK_CLEANUP_VERIFY_GRACE_MS = 300;

// defId -> shape §1 {state, from, to, reason, episodeId, at, dismissedEpisodeId,
// sessionId?, retryOfMessageId?}. Em memória — restart do processo zera (AC-27).
const fallbackStates = new Map();
const fallbackRetryInFlight = new Set();     // defIds com retentativa em voo (single-flight — AC-07)

// Dedup FIFO por messageID: (a) assistants já processados (o mesmo erro nunca
// dispara 2 episódios — fast-path vs scan); (b) assistants gerados pelo turno de
// RETENTATIVA (AC-08 — o erro dele nunca re-dispara). Set + array p/ eviction.
function fallbackIdSet() {
  const arr = [];
  const set = new Set();
  return {
    has: (id) => set.has(id),
    add: (id) => {
      if (!id || set.has(id)) return;
      arr.push(id);
      set.add(id);
      while (arr.length > FALLBACK_DEDUP_CAP) set.delete(arr.shift());
    },
  };
}
const fallbackSeen = fallbackIdSet();
const fallbackRetryGenerated = fallbackIdSet();

let fallbackScanCursor = Date.now();         // epoch ms — mensagens com time_updated > cursor
let fallbackScanSessionCursor = Date.now();  // epoch ms — sessões criadas após o boot (reset §1)

// Card do site de um defId (chave da resposta GET §2 = uuid do card — o FE casa
// fallbackMap por agent.id). Primeiro card com o defId (ordem de inserção —
// determinística). Sem card vivo => null (poda preguiçosa do snapshot — AC-28).
function fallbackCardForDef(defId) {
  for (const card of agents.values()) {
    if (card && card.defId === defId) return card;
  }
  return null;
}

function fallbackEpisodeId() {
  return 'fb_' + crypto.randomUUID();
}

// SSE `fallback` (§3) — payload mínimo {type, agentId}; o FE NÃO consome o
// payload (re-consulta GET /api/fallback). agentId = uuid do card quando
// resolvível; senão o próprio defId. Emitido em QUALQUER mudança (set/update/
// clear/dismiss/reset/restart).
function fallbackEmit(defId) {
  const card = fallbackCardForDef(defId);
  broadcast('fallback', { type: 'fallback', agentId: card ? card.id : defId });
}

// Merge do patch no estado do defId + emit. Campos undefined do patch são
// descartados (shape §1: sessionId?/retryOfMessageId? opcionais).
function fallbackSet(defId, fields) {
  const patch = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined) patch[k] = v;
  }
  const prev = fallbackStates.get(defId);
  fallbackStates.set(defId, prev ? Object.assign({}, prev, patch) : patch);
  fallbackEmit(defId);
  return fallbackStates.get(defId);
}

// Remove o estado do defId (+ emit somente quando havia estado — mudança real).
function fallbackClear(defId) {
  if (!fallbackStates.has(defId)) return false;
  fallbackStates.delete(defId);
  fallbackEmit(defId);
  return true;
}

// Classificação por NATUREZA (§4 — decisão 4 congelada; o desenho NUNCA depende
// de string exata de cota). Abort é EXCLUÍDO (MessageAbortedError/AbortError —
// abort manual do usuário nunca dispara troca). reason 'quota' quando
// 429/quota/rate-limit detectável no error {name, data}; senão 'provider'.
// finish=length não é erro (nem chega aqui); tool errors são part-level (fora —
// bridge R5). O conteúdo do erro NUNCA é logado/ecoado (AC-23).
function fallbackClassify(errorObj) {
  if (!errorObj || typeof errorObj !== 'object') return { abort: false, reason: 'provider' };
  const name = typeof errorObj.name === 'string' ? errorObj.name : '';
  if (name === 'MessageAbortedError' || name === 'AbortError') return { abort: true, reason: 'provider' };
  const bits = [name];
  const d = errorObj.data;
  if (typeof d === 'string') bits.push(d);
  else if (d && typeof d === 'object') {
    if (typeof d.message === 'string') bits.push(d.message);
    const sc = d.statusCode !== undefined ? d.statusCode : d.status;
    if (sc !== undefined && sc !== null) bits.push('status:' + sc);
  }
  const hay = bits.join(' ').toLowerCase();
  const quota = /quota|rate.?limit|too many requests|\b429\b/.test(hay);
  return { abort: false, reason: quota ? 'quota' : 'provider' };
}

// from/to (§4/AC-25 — config VIVO da instância, nunca hardcode): readOpenCodeConfig
// (3 níveis: OPENCODE_CONFIG_FILE > instância > fallback global). to = modelo
// global do jsonc (json.model — o provider padrão do sistema); from = modelo
// observado na mensagem falha (defensivo: data.model ?? providerID+modelID —
// nomes de campo a verificar no QA/AC-25) ?? modelo do agente no jsonc
// (agent.<defId>.model — o que o settings PUT escreve) ?? global. Config
// ilegível/sem modelo global => to null => episódio failed (não há alvo — borda 13).
function fallbackResolveModels(defId, observed) {
  const cfg = readOpenCodeConfig();
  const json = cfg.error ? null : cfg.json;
  let from = null;
  if (observed && typeof observed === 'object') {
    if (typeof observed.model === 'string' && observed.model.trim()) from = observed.model.trim();
    else if (
      typeof observed.providerID === 'string' && observed.providerID &&
      typeof observed.modelID === 'string' && observed.modelID
    ) {
      from = observed.providerID + '/' + observed.modelID;
    }
  }
  const agentSec =
    json && json.agent && typeof json.agent === 'object' && !Array.isArray(json.agent) ? json.agent : null;
  if (!from && agentSec) {
    const a = agentSec[defId];
    if (a && typeof a === 'object' && typeof a.model === 'string' && a.model.trim()) from = a.model.trim();
  }
  const globalModel = json && typeof json.model === 'string' && json.model.trim() ? json.model.trim() : null;
  if (!from) from = globalModel;
  return { from, to: globalModel };
}

// Injeção (§8): override model:{providerID,modelID} POR mensagem quando o agente
// está `active`. Split de `to` no PRIMEIRO '/' (shape já validado por MODEL_ID_RE
// na origem). Null => o POST segue com o body vigente (AC-21 — nada muda fora do
// fallback). A precedência do runtime (input.model ?? agent.model ??
// lastModel(session) — spec L18) faz o override vencer SEM tocar config (AC-20).
function fallbackInjectionModel(defId) {
  const st = fallbackStates.get(defId);
  if (!st || st.state !== 'active' || typeof st.to !== 'string') return null;
  if (!MODEL_ID_RE.test(st.to)) return null;
  const i = st.to.indexOf('/');
  if (i <= 0 || i === st.to.length - 1) return null;
  return { providerID: st.to.slice(0, i), modelID: st.to.slice(i + 1) };
}

// ---- leitura read-only dos DOIS DBs opencode (detecção/pré-voo/retry) ----
// DB da instância do site (mesma regra de instanceDir()/bridge SITE_DB) e DB
// principal (OPENCODE_MAIN_DB). Handle NOVO readOnly por chamada (precedente
// mainDbReadOnly — AC-22: o arquivo nunca é aberto p/ escrita; reabrir por
// chamada lê sempre a versão corrente). DB ausente/ilegível => null/[] — o tick
// seguinte tenta de novo (degradação graciosa; nunca derruba o site).
function fallbackSiteDbFile() {
  return path.join(instanceDir(), 'data', 'opencode', 'opencode.db');
}

function fallbackOpenDb(file) {
  return new DatabaseSync(file, { readOnly: true });
}

// data JSON de uma row (malformado/ausente => {}).
function fallbackParseData(raw) {
  try {
    const d = raw ? JSON.parse(raw) : null;
    return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
  } catch {
    return {};
  }
}

// Borda 9/AC-10: sessão FILHA de subagente — o pai AINDA está aguardando essa
// filha no instante da detecção? Evidência direta do DB (mesma semântica da
// running-task do bridge): última part tool 'task' do pai com state.status
// 'running'. true => retenta a filha; false => o pai seguiu em frente (re-
// delegação pelo orquestrador) => só notifica, SEM probe/retentiva; null =>
// indeterminável (DB ilegível/sessão ausente/direto-com-usuário) => prossegue
// (a retentativa única é o teto de qualquer forma). Aproximação documentada:
// com múltiplas filhas concorrentes vale a ÚLTIMA task part do pai (limitação
// D1 do bridge — idem).
function fallbackChildGate(sid, dbFile) {
  if (!sid) return null;
  let db = null;
  try {
    db = fallbackOpenDb(dbFile);
    const row = db.prepare('SELECT parent_id FROM session WHERE id = ?').get(sid);
    if (!row) return null;
    const pid = typeof row.parent_id === 'string' ? row.parent_id.trim() : '';
    if (!pid) return null; // sessão direto-com-usuário
    const prow = db
      .prepare(
        `SELECT json_extract(data, '$.state.status') AS st
         FROM part
         WHERE session_id = ? AND json_extract(data, '$.type') = 'tool'
           AND (json_extract(data, '$.tool') = 'task' OR json_extract(data, '$.tool.name') = 'task')
         ORDER BY time_created DESC, id DESC LIMIT 1`
      )
      .get(pid);
    return prow && prow.st === 'running' ? true : false;
  } catch {
    return null;
  } finally {
    if (db) { try { db.close(); } catch { /* já fechado */ } }
  }
}

// Pré-voo da limpeza (§7): o turno falho AINDA é a última message da sessão?
// (Se o runtime gravou algo depois — o usuário mandou outra mensagem — a
// limpeza cega (revert+DELETE) apagaria turno novo => aborta => failed +
// notificação.)
// Retorna {ok, msgId}: ok=true/false/null (null = DB ilegível => indeterminado
// => prossegue, degradação graciosa); msgId = id da última message (alvo do
// revert quando o chamador não conhece o assistantMsgId).
function fallbackIsLatestFailedTurn(sid, dbFile) {
  if (!sid) return { ok: null, msgId: null };
  let db = null;
  try {
    db = fallbackOpenDb(dbFile);
    const row = db
      .prepare('SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT 1')
      .get(sid);
    if (!row) return { ok: false, msgId: null };
    const d = fallbackParseData(row.data);
    return { ok: d.role === 'assistant' && !!d.error, msgId: typeof row.id === 'string' ? row.id : null };
  } catch {
    return { ok: null, msgId: null }; // ilegível => indeterminado => prossegue
  } finally {
    if (db) { try { db.close(); } catch { /* já fechado */ } }
  }
}

// Última mensagem do USUÁRIO da sessão — {id, text} para o reenvio da retentiva
// (§7: reenviar a última mensagem do usuário). Via DB (funciona offline e nos
// dois ramos): última role='user' + parts type='text' concatenadas. Null => não
// há o que reenviar (a retentiva aborta => failed).
function fallbackLastUserTurn(sid, dbFile) {
  let db = null;
  try {
    db = fallbackOpenDb(dbFile);
    const row = db
      .prepare(
        `SELECT id FROM message
         WHERE session_id = ? AND json_extract(data, '$.role') = 'user'
         ORDER BY time_created DESC, id DESC LIMIT 1`
      )
      .get(sid);
    if (!row) return null;
    const parts = db
      .prepare(
        `SELECT data FROM part
         WHERE message_id = ? AND json_extract(data, '$.type') = 'text'
         ORDER BY time_created ASC, id ASC`
      )
      .all(row.id);
    const txt = parts
      .map((p) => {
        const d = fallbackParseData(p.data);
        return typeof d.text === 'string' ? d.text : '';
      })
      .join(' ');
    return { id: row.id, text: txt };
  } catch {
    return null;
  } finally {
    if (db) { try { db.close(); } catch { /* já fechado */ } }
  }
}

// ---- helpers de verificação da limpeza (§7) — leitura read-only (AC-22) ----
// As mensagens do turno falho AINDA existem no DB da sessão após o DELETE?
// {assistant, user}: true = ainda presente; false = removida; null =
// indeterminável (sem dbFile/sid/id, ou DB ilegível — degradação graciosa: o
// chamador confia na semântica HTTP do DELETE). Handle NOVO readOnly por
// chamada (precedente fallbackIsLatestFailedTurn).
function fallbackTurnPresence(dbFile, sid, assistantMsgId, userMsgId) {
  if (!dbFile || !sid) return { assistant: null, user: null };
  let db = null;
  try {
    db = fallbackOpenDb(dbFile);
    const q = db.prepare('SELECT 1 AS x FROM message WHERE session_id = ? AND id = ?');
    return {
      assistant: assistantMsgId ? !!q.get(sid, assistantMsgId) : null,
      user: userMsgId ? !!q.get(sid, userMsgId) : null,
    };
  } catch {
    return { assistant: null, user: null }; // ilegível => indeterminado
  } finally {
    if (db) { try { db.close(); } catch { /* já fechado */ } }
  }
}

// Contagem de mensagens da sessão — evidência de limpeza para o log estrutural
// (apenas CONTAGENS, nunca conteúdo — AC-23). null = DB ilegível.
function fallbackSessionMsgCount(dbFile, sid) {
  if (!dbFile || !sid) return null;
  let db = null;
  try {
    db = fallbackOpenDb(dbFile);
    const row = db.prepare('SELECT COUNT(*) AS n FROM message WHERE session_id = ?').get(sid);
    return row && typeof row.n === 'number' ? row.n : null;
  } catch {
    return null;
  } finally {
    if (db) { try { db.close(); } catch { /* já fechado */ } }
  }
}

// Limpeza do turno falho (§7) — invariantes (a)/(b)/(c) INEGOCIÁVEIS.
// Semântica MEDIDA empiricamente no runtime 1.18.18 (evidência do QA — achado
// F1 desta demanda; ambiente isolado):
//   - POST /session/{sid}/revert {messageID} => 200 (objeto da sessão;
//     time.updated/title mudam) MAS NÃO remove mensagens (medido 6→6) — cobre
//     os patchings de arquivo (invariante c) e deixa o turno no histórico;
//   - DELETE /session/{sid}/message/{id} => 200 e REMOVE (medido 6→5) — único
//     mecanismo que de fato apaga mensagens (invariantes a/b).
// Mecanismo (combinação — a aproximação anterior "revert 2xx cobre as 3
// invariantes" era FALSA empiricamente e causou o F1: turno falho visível +
// bolha de usuário duplicada após a retentiva):
//   (1) REVERT primeiro — patchings de arquivo (invariante c), best-effort:
//       falha/indisponibilidade NÃO bloqueia o DELETE (patchings perdidos, mas
//       remoção das mensagens — a/b — tem prioridade);
//   (2) DUPLO DELETE (assistant + user; 404 = já apagada = OK) — SEMPRE
//       tentado, mesmo após revert 2xx (revert NÃO remove mensagens);
//   (3) VERIFICAÇÃO empírica da remoção via releitura do DB (handle NOVO
//       readOnly; 2ª tentativa após franquia para race de escrita — o QA mediu
//       6→6 imediatamente após o revert). Mensagem ainda presente => 'failed':
//       a retentiva aborta (=> failed + notificação — degradação graciosa;
//       NUNCA reenviar por cima de turno sujo).
// viaMain=true usa httpCall/OPENCODE_MAIN_SERVE_URL; false usa serveHttp
// (serve isolado). 'cleaned' => pode reenviar; 'failed' => limpeza impossível.
async function fallbackCleanupTurn(sid, assistantMsgId, userMsgId, viaMain, dbFile) {
  const doReq = (method, pathname, body) => {
    const opts = { timeoutMs: SERVE_CALL_TIMEOUT_MS };
    if (body !== undefined) opts.body = body;
    return viaMain
      ? httpCall(method, OPENCODE_MAIN_SERVE_URL, pathname, opts)
      : serveHttp(method, pathname, opts);
  };
  const n0 = fallbackSessionMsgCount(dbFile, sid); // evidência no log (contagem — AC-23)
  const fmtN = (n) => (n === null ? '?' : String(n));
  // (1) REVERT — patchings de arquivo (invariante c). NUNCA curto-circuita o
  // fluxo: o 200 medido NÃO remove mensagens (F1).
  let revertOk = false;
  if (assistantMsgId) {
    try {
      const r = await doReq('POST', '/session/' + encodeURIComponent(sid) + '/revert', { messageID: assistantMsgId });
      revertOk = r.status >= 200 && r.status < 300;
    } catch { /* revert indisponível — segue para o DELETE */ }
  }
  // (2) DUPLO DELETE — remoção real das mensagens (invariantes a/b). 404 = OK.
  let okAny = false;
  const del = async (msgId) => {
    if (!msgId) return;
    try {
      const r = await doReq('DELETE', '/session/' + encodeURIComponent(sid) + '/message/' + encodeURIComponent(msgId));
      if (r.status === 404 || (r.status >= 200 && r.status < 300)) okAny = true;
    } catch { /* os dois podem falhar — okAny decide */ }
  };
  await del(assistantMsgId);
  await del(userMsgId);
  if (!okAny) {
    console.warn('[fallback] cleanup: DELETE do turno falho falhou (sid=' + sid + '; revert=' + (revertOk ? 'ok' : 'falha/ausente') + '; msgs=' + fmtN(n0) + ')');
    return 'failed';
  }
  // (3) VERIFICAÇÃO — releitura do DB: as mensagens foram de fato removidas?
  // null = indeterminável (DB ilegível) => confia na semântica HTTP do DELETE.
  let pres = fallbackTurnPresence(dbFile, sid, assistantMsgId, userMsgId);
  const stillThere = () => pres.assistant === true || pres.user === true;
  if (stillThere()) {
    // Franquia p/ race de escrita: reconfere antes de declarar falha.
    await sleep(FALLBACK_CLEANUP_VERIFY_GRACE_MS);
    pres = fallbackTurnPresence(dbFile, sid, assistantMsgId, userMsgId);
  }
  const n1 = fallbackSessionMsgCount(dbFile, sid);
  if (stillThere()) {
    console.warn('[fallback] cleanup: turno falho AINDA presente apos DELETE (sid=' + sid + '; assistant=' + (pres.assistant === true ? 'presente' : 'n/d') + ', user=' + (pres.user === true ? 'presente' : 'n/d') + '; msgs=' + fmtN(n0) + '->' + fmtN(n1) + ')');
    return 'failed';
  }
  const verified = pres.assistant === null && pres.user === null ? 'indeterminada(DB ilegivel - confia HTTP)' : 'DB_ok';
  console.log('[fallback] cleanup: turno falho removido (sid=' + sid + '; msgs=' + fmtN(n0) + '->' + fmtN(n1) + '; revert=' + (revertOk ? 'ok' : 'falha/ausente') + '; verificacao=' + verified + ')');
  return 'cleaned';
}

// Retentiva do turno (§7): pré-voo (turno falho ainda é o último) -> limpeza
// (REVERT de patchings + DUPLO DELETE verificado na releitura do DB —
// semântica medida do 1.18.18; ver fallbackCleanupTurn) -> reenvio da ÚLTIMA
// mensagem do usuário com o modelo injetado (messageID NOVO; o POST de retry
// NÃO passa por noteModelErrorIn200 — o desfecho da retentiva é decidido aqui,
// AC-08).
// Desfecho: {resolved:'active'|'failed'|'aborted', assistantId}. 'aborted' = o
// usuário parou o turno de retentiva manualmente (borda 5 — o episódio termina
// e o estado prévio permanece intacto).
async function fallbackRetryTurn(ctx, ep) {
  const defId = ctx.agentId;
  const sid = ctx.sid;
  // (0) Texto do reenvio: fast-path usa ctx.text (conhecido); scan/test/caixas
  // extraem do DB (última msg user + parts text — funciona offline).
  let userTurn = null;
  if (typeof ctx.text === 'string' && ctx.text.trim()) userTurn = { id: ctx.userMsgId || null, text: ctx.text };
  else if (sid) userTurn = fallbackLastUserTurn(sid, ctx.dbFile);
  if (!userTurn || !userTurn.text || !userTurn.text.trim()) {
    console.warn('[fallback] ' + defId + ': retentiva abortada — sem texto de usuário p/ reenvio (sid=' + (sid || '?') + ')');
    return { resolved: 'failed', assistantId: null };
  }
  // (1) Pré-voo: o turno falho AINDA é o último da sessão (ok=null => ilegível
  // => prossegue; false => não é mais => aborta). Sem assistantMsgId conhecido,
  // o id da última message serve de alvo do revert.
  const latest = fallbackIsLatestFailedTurn(sid, ctx.dbFile);
  if (latest.ok === false) {
    console.warn('[fallback] ' + defId + ': retentiva abortada — turno falho não é mais o último (sid=' + sid + ')');
    return { resolved: 'failed', assistantId: null };
  }
  const assistantMsgId = ctx.assistantMsgId || latest.msgId || null;
  // (2) Limpeza do turno falho (REVERT patchings + DUPLO DELETE + verificação
  // na releitura do DB — F1: o revert 2xx sozinho NÃO remove mensagens).
  const cleaned = await fallbackCleanupTurn(sid, assistantMsgId, userTurn.id, ctx.viaMain, ctx.dbFile);
  if (cleaned !== 'cleaned') {
    console.warn('[fallback] ' + defId + ': retentiva abortada — limpeza do turno falho falhou (sid=' + sid + ')');
    return { resolved: 'failed', assistantId: null };
  }
  // (3) Reenvio com o modelo injetado (messageID novo — dedupe do runtime).
  const messageID = 'msg_' + crypto.randomUUID();
  const body = { messageID, agent: defId, parts: [{ type: 'text', text: userTurn.text }] };
  if (ep.to && MODEL_ID_RE.test(ep.to)) {
    const i = ep.to.indexOf('/');
    body.model = { providerID: ep.to.slice(0, i), modelID: ep.to.slice(i + 1) };
  }
  let r;
  try {
    r = ctx.viaMain
      ? await httpCall('POST', OPENCODE_MAIN_SERVE_URL, '/session/' + encodeURIComponent(sid) + '/message', { body })
      : await serveHttp('POST', '/session/' + encodeURIComponent(sid) + '/message', { body });
  } catch (err) {
    // Rede/timeout/serve down (borda 15) — gracioso: failed + notificação.
    console.warn('[fallback] ' + defId + ': POST de retentiva falhou (' + (err && err.message ? err.message : 'erro') + ')');
    return { resolved: 'failed', assistantId: null };
  }
  if (r.status !== 200 && r.status !== 201) {
    console.warn('[fallback] ' + defId + ': POST de retentiva status=' + r.status + ' (sid=' + sid + ')');
    return { resolved: 'failed', assistantId: null };
  }
  // (4) Desfecho do turno de Retentiva (mesma leitura do noteModelErrorIn200 —
  // 200 ≠ sucesso do modelo; conteúdo não logado — AC-23).
  const info =
    r.body && typeof r.body === 'object' && !Array.isArray(r.body)
      ? r.body.info && typeof r.body.info === 'object'
        ? r.body.info
        : 'role' in r.body
          ? r.body
          : null
      : null;
  const assistantId = info && typeof info.id === 'string' ? info.id : null;
  if (info && info.error && typeof info.error === 'object') {
    const name = typeof info.error.name === 'string' && info.error.name ? info.error.name : 'Desconhecido';
    if (name === 'MessageAbortedError' || name === 'AbortError') {
      return { resolved: 'aborted', assistantId }; // borda 5 — usuário parou a retentiva
    }
    console.warn('[fallback] ' + defId + ': turno de retentiva falhou (sid=' + sid + ', error.name=' + name + ')');
    return { resolved: 'failed', assistantId };
  }
  return { resolved: 'active', assistantId };
}

// ============================================================================
// Pipeline de episódios (§1/§4-§7) — NUNCA lança (chamadores são fire-and-
// forget / tick; toda falha vira log estrutural — AC-23).
// ctx: { agentId(defId), sid?, userMsgId?, text?, assistantMsgId?, errorObj,
//        observed?, dbFile, viaMain, mode? } — mode 'test-notify' (§9) pula
// cleanup/retentiva (decide guard/derivação/estado e simula desfecho).
// ============================================================================
async function fallbackHandleEpisode(ctx) {
  const defId = ctx.agentId;
  try {
    // (0) Retentativa em voo => erros novos são SUPRIMIDOS (single-flight —
    // AC-07; o desfecho da retentiva é decidido no fim deste pipeline).
    if (fallbackRetryInFlight.has(defId)) return;
    // (1) Classificação por natureza — abort manual NUNCA dispara (§4/decisão 2).
    const cls = fallbackClassify(ctx.errorObj);
    if (cls.abort) return;
    const reason = cls.reason;
    // (2) Episódio durante `active` (borda 7): erro novo do usuário => SOMENTE
    // notificação — renova episodeId (+at/razão); from/to/retryOfMessageId
    // CONGELADOS. dismissedEpisodeId antigo != novo episodeId => bolha do FE
    // reaparece. Sem novo probe, sem nova retentiva.
    const prev = fallbackStates.get(defId);
    if (prev && prev.state === 'active') {
      fallbackSet(defId, { reason, episodeId: fallbackEpisodeId(), at: new Date().toISOString() });
      console.log('[fallback] ' + defId + ': episódio active renovado (erro novo do usuário; reason=' + reason + ')');
      return;
    }
    // (3) Derivação from/to a partir do config VIVO (§4/AC-25). Sem alvo ou
    // from==to (borda 13 — troca às cegas proibida): failed + notificação.
    const episodeId = fallbackEpisodeId();
    const { from, to } = fallbackResolveModels(defId, ctx.observed);
    const base = {
      reason,
      episodeId,
      at: new Date().toISOString(),
      dismissedEpisodeId: null,
      sessionId: ctx.sid || undefined,
      retryOfMessageId: ctx.userMsgId || undefined,
    };
    if (!to || !MODEL_ID_RE.test(to) || from === to) {
      fallbackSet(defId, Object.assign({ state: 'failed', from, to }, base));
      console.warn('[fallback] ' + defId + ': episódio ' + episodeId + ' => failed (sem alvo ou from==to; reason=' + reason + ')');
      return;
    }
    // (4) Borda 9/AC-10 — filha cujo pai já seguiu em frente: SOMENTE
    // notificação (sem probe/retentiva). null/true => prossegue.
    const gate = fallbackChildGate(ctx.sid, ctx.dbFile);
    if (gate === false) {
      fallbackSet(defId, Object.assign({ state: 'failed', from, to }, base));
      console.warn('[fallback] ' + defId + ': episódio ' + episodeId + ' => failed (pai já seguiu — filha órfã; reason=' + reason + ')');
      return;
    }
    // (5) Guard (§5/AC-06): SOMENTE o provider padrão online retenta. Probe
    // NOVO por episódio (borda 1 — sem cache). offline/parando/iniciando/erro
    // => blocked + notificação (nunca troca às cegas).
    let guard = null;
    try {
      guard = await modelGetState();
    } catch {
      guard = null;
    }
    if (!guard || guard.state !== 'online') {
      fallbackSet(defId, Object.assign({ state: 'blocked', from, to }, base));
      console.warn('[fallback] ' + defId + ': episódio ' + episodeId + ' => blocked (guard=' + (guard && guard.state ? guard.state : 'erro') + '; reason=' + reason + ')');
      return;
    }
    // (6) §9 test-notify: guard online && from!=to => simula desfecho ativo —
    // SEM cleanup/retentiva.
    if (ctx.mode === 'test-notify') {
      fallbackSet(defId, Object.assign({ state: 'active', from, to }, base));
      console.log('[fallback] ' + defId + ': episódio ' + episodeId + ' => active (test-notify; reason=' + reason + ')');
      return;
    }
    // (7) Retentiva única (§7) — single-flight por agente.
    fallbackRetryInFlight.add(defId);
    let outcome;
    try {
      outcome = await fallbackRetryTurn(ctx, { to });
    } catch (err) {
      outcome = { resolved: 'failed', assistantId: null };
      console.warn('[fallback] ' + defId + ': retentiva lançou exceção (' + (err && err.message ? err.message : err) + ')');
    } finally {
      fallbackRetryInFlight.delete(defId);
    }
    // Borda 5: usuário parou o turno de retentiva => o episódio TERMINA e o
    // estado prévio permanece intacto (sem notificação; nunca re-dispara).
    if (outcome.resolved === 'aborted') {
      console.log('[fallback] ' + defId + ': borda 5 — retentiva abortada pelo usuário; estado prévio preservado');
      return;
    }
    // ids do turno de retentiva => dedupe permanente (AC-08 — erro deles
    // NUNCA re-dispara; o scan também os pula via fallbackSeen).
    if (outcome.assistantId) {
      fallbackRetryGenerated.add(outcome.assistantId);
      fallbackSeen.add(outcome.assistantId);
    }
    fallbackSet(defId, Object.assign({ state: outcome.resolved, from, to }, base));
    console.log('[fallback] ' + defId + ': episódio ' + episodeId + ' => ' + outcome.resolved + ' (to=' + to + '; reason=' + reason + ')');
  } catch (err) {
    // Nunca derruba o site/tick — log estrutural SEM conteúdo de erro (AC-23).
    console.warn('[fallback] erro inesperado no episódio (agent=' + defId + '): ' + (err && err.message ? err.message : err));
  }
}

// ============================================================================
// Scan dual-read (§4) — o fast-path (noteModelErrorIn200) cobre o POST 200 do
// chat; o scan cobre o resto (turnos com erro fora do chatMessage: subagentes/
// task, sessões reais de outros clientes, retentativas de outras superfícies).
// A cada FALLBACK_SCAN_MS lê os DOIS DBs read-only (site + principal), filtra
// assistants com data.error mais novos que o cursor (só agentes do site —
// s.agent IN siteIds), dispara episódios. Resets §1: assistant de SUCESSO
// (finish != length, sem error) e sessão NOVA top-level limpam o estado do
// agente. Cursores monotônicos (máximo do time_* visto — nunca rebobinam).
// DB ilegível/ausente => tick degradado (o seguinte tenta de novo — AC-22:
// nunca abre os arquivos p/ escrita).
// ============================================================================
function fallbackScanTick() {
  let siteIds = [];
  try {
    siteIds = [...siteAgentIds()];
  } catch {
    return;
  }
  if (!siteIds.length) return;
  const ph = siteIds.map(() => '?').join(', ');
  let maxSeen = 0;
  let maxSessionSeen = 0;
  const dbs = [
    { file: fallbackSiteDbFile(), viaMain: false },
    { file: OPENCODE_MAIN_DB, viaMain: true },
  ];
  for (const { file, viaMain } of dbs) {
    let db = null;
    try {
      db = fallbackOpenDb(file);
    } catch {
      continue; // DB ilegível/ausente — o tick seguinte tenta de novo
    }
    try {
      // (a) Assistants com erro mais novos que o cursor (agentes do site).
      const rows = db
        .prepare(
          `SELECT m.id AS msg_id, m.session_id, m.time_updated, m.data, s.agent
           FROM message m JOIN session s ON s.id = m.session_id
           WHERE s.agent IN (${ph}) AND m.time_updated > ?
           ORDER BY m.time_updated ASC, m.id ASC
           LIMIT ${FALLBACK_SCAN_LIMIT}`
        )
        .all(...siteIds, fallbackScanCursor);
      for (const row of rows) {
        if (typeof row.time_updated === 'number' && row.time_updated > maxSeen) maxSeen = row.time_updated;
        const defId = typeof row.agent === 'string' ? row.agent.trim() : '';
        if (!defId || !siteIds.includes(defId)) continue;
        if (!fallbackCardForDef(defId)) continue; // sem card vivo => poda preguiçosa (AC-28)
        if (fallbackSeen.has(row.msg_id)) continue; // já processado (fast-path ou tick anterior)
        if (fallbackRetryInFlight.has(defId)) continue; // retentativa em voo — pipeline decide
        const data = fallbackParseData(row.data);
        const errorObj = data.error && typeof data.error === 'object' ? data.error : null;
        if (errorObj) {
          // Guard de dedup (§1): estado cujo episódio nasceu DEPOIS do último
          // update da message já o cobre — não re-dispara.
          const st = fallbackStates.get(defId);
          if (st && typeof st.at === 'string' && Date.parse(st.at) >= row.time_updated) {
            fallbackSeen.add(row.msg_id);
            continue;
          }
          fallbackSeen.add(row.msg_id);
          if (fallbackClassify(errorObj).abort) continue; // abort manual nunca dispara
          fallbackHandleEpisode({
            agentId: defId,
            sid: typeof row.session_id === 'string' ? row.session_id : null,
            userMsgId: null,
            text: null,
            assistantMsgId: typeof row.msg_id === 'string' ? row.msg_id : null,
            errorObj,
            observed: data,
            dbFile: file,
            viaMain,
            mode: 'detect',
          }).catch(() => { /* pipeline já engole — só defesa */ });
        } else if (data.role === 'assistant' && data.finish && data.finish !== 'length') {
          // (b) §1 reset: assistant de SUCESSO => provider voltou a funcionar —
          // limpa o estado (+ SSE). Turnos de RETENTIVA são pulados
          // (fallbackRetryGenerated — o desfecho deles é do pipeline, AC-08).
          if (fallbackRetryGenerated.has(row.msg_id)) continue;
          fallbackClear(defId);
        }
      }
      // (c) §1 reset — sessão NOVA top-level de agente do site: conversa nova
      // => estado obsoleto limpo. Filhas (parent_id) FORA — sessão de
      // subagente não reseta o agente chat-level.
      const srows = db
        .prepare(
          `SELECT id, agent, time_created FROM session
           WHERE agent IN (${ph}) AND time_created > ? AND (parent_id IS NULL OR parent_id = '')
           ORDER BY time_created ASC
           LIMIT ${FALLBACK_SCAN_LIMIT}`
        )
        .all(...siteIds, fallbackScanSessionCursor);
      for (const srow of srows) {
        if (typeof srow.time_created === 'number' && srow.time_created > maxSessionSeen) maxSessionSeen = srow.time_created;
        const defId = typeof srow.agent === 'string' ? srow.agent.trim() : '';
        if (!defId || fallbackRetryInFlight.has(defId)) continue;
        fallbackClear(defId); // no-op (sem emit) quando não há estado
      }
    } catch {
      /* DB ilegível/erro de query — gracioso; o tick seguinte tenta de novo */
    } finally {
      try { db.close(); } catch { /* já fechado */ }
    }
  }
  if (maxSeen > fallbackScanCursor) fallbackScanCursor = maxSeen;
  if (maxSessionSeen > fallbackScanSessionCursor) fallbackScanSessionCursor = maxSessionSeen;
}

// AC-27 (borda de restart em voo): restart de sucesso do serve isolado (laço de
// backoff E restart manual da UI) — episódios em voo perdem contexto: `active`
// PERMANECE (modelo injetado segue válido p/ novos turnos — config intocada,
// AC-20), failed/blocked são limpos + SSE. Restart do PROCESSO do site zera o
// Map naturalmente (estado em memória — AC-27 primário).
function fallbackResetRuntime() {
  let cleared = 0;
  for (const [defId, st] of [...fallbackStates.entries()]) {
    if (st.state !== 'active') {
      fallbackStates.delete(defId);
      fallbackEmit(defId);
      cleared += 1;
    }
  }
  if (cleared) console.log('[fallback] restart do serve isolado: ' + cleared + ' episódio(s) failed/blocked limpo(s) (active preservado)');
}

// ============================================================================
// Rotas /api/fallback (§2 — contrato congelado) + hook de teste (§9)
// ============================================================================
// GET  /api/fallback          => 200 {agents:{<uuidDoCard>:state}} — SEMPRE 200;
//                                poda preguiçosa de defIds sem card vivo (AC-28).
// POST /api/fallback/dismiss  => {agentId} (uuid do card OU defId) — 200
//                                {ok:true} IDEMPOTENTE (sem estado => 200 no-op;
//                                repeat dismiss do mesmo episódio => no-op sem
//                                novo emit). Desconhecido => 404
//                                FALLBACK_AGENT_NOT_FOUND; body inválido => 400
//                                FALLBACK_BODY_INVALID.
// POST /api/fallback/__test   => SOMENTE com env FALLBACK_TEST_HOOK (gate POR
//                                requisição; sem env => 404 indistinguível de
//                                rota inexistente). Modos (§9):
//   • notify (sem sessionId): decisão do pipeline (guard/derivação/estado) SEM
//     cleanup/retentiva — espera e responde {ok,mode:'notify',state}.
//   • cycle  (com sessionId) : pipeline completo (cleanup+retentiva) em
//     background; responde 200 imediato {ok,mode:'cycle',started:true}.
// Conteúdo de erro do hook NUNCA é logado (AC-23).
async function fallbackTestHook(req, res) {
  let body;
  try {
    body = await readBody(req);
  } catch {
    return sendJson(res, 400, { error: 'FALLBACK_BODY_INVALID' });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return sendJson(res, 400, { error: 'FALLBACK_BODY_INVALID' });
  }
  const raw = typeof body.agentId === 'string' ? body.agentId.trim() : '';
  if (!raw) return sendJson(res, 400, { error: 'FALLBACK_BODY_INVALID' });
  const defId = resolveSiteAgentId(raw);
  if (!defId) return sendJson(res, 404, { error: 'FALLBACK_AGENT_NOT_FOUND' });
  // Erro sintetizável (notify) — default: quota simulada (name/data shape do
  // runtime). Conteúdo nunca logado (AC-23).
  const errorObj =
    body.error && typeof body.error === 'object' && !Array.isArray(body.error)
      ? {
          name: typeof body.error.name === 'string' ? body.error.name : 'TestError',
          data: body.error.data !== undefined ? body.error.data : { statusCode: 429, message: 'hook de teste' },
        }
      : { name: 'TestQuotaError', data: { statusCode: 429, message: 'hook de teste' } };
  const sid = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : null;
  let dbFile = fallbackSiteDbFile();
  let viaMain = false;
  if (sid && mainDbHasSession(sid)) {
    dbFile = OPENCODE_MAIN_DB;
    viaMain = true;
  }
  if (!sid) {
    // notify: decisão do pipeline sem cleanup/retentiva — espera o desfecho.
    await fallbackHandleEpisode({
      agentId: defId,
      sid: null,
      userMsgId: null,
      text: null,
      assistantMsgId: null,
      errorObj,
      observed: body.observed && typeof body.observed === 'object' ? body.observed : null,
      dbFile,
      viaMain,
      mode: 'test-notify',
    });
    return sendJson(res, 200, { ok: true, mode: 'notify', state: fallbackStates.get(defId) || null });
  }
  // cycle: pipeline completo em background — resposta imediata.
  const assistantMsgId =
    typeof body.messageId === 'string' && body.messageId.trim() ? body.messageId.trim() : null;
  fallbackHandleEpisode({
    agentId: defId,
    sid,
    userMsgId: null,
    text: null,
    assistantMsgId,
    errorObj,
    observed: null,
    dbFile,
    viaMain,
    mode: 'detect',
  }).catch(() => { /* pipeline já engole — só defesa */ });
  return sendJson(res, 200, { ok: true, mode: 'cycle', started: true });
}

async function handleFallbackApi(req, res, parts) {
  // parts: ['api','fallback', sub?]
  if (parts.length === 2) {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'método não permitido' });
    const out = {};
    for (const [defId, st] of [...fallbackStates.entries()]) {
      const card = fallbackCardForDef(defId);
      if (!card) {
        fallbackStates.delete(defId); // poda preguiçosa — sem card vivo (AC-28)
        continue;
      }
      out[card.id] = st; // chave = uuid do card (o FE casa por agent.id)
    }
    return sendJson(res, 200, { agents: out });
  }
  if (parts.length === 3 && parts[2] === 'dismiss') {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'método não permitido' });
    let body;
    try {
      body = await readBody(req);
    } catch {
      return sendJson(res, 400, { error: 'FALLBACK_BODY_INVALID' });
    }
    const raw = body && typeof body === 'object' && !Array.isArray(body) && typeof body.agentId === 'string'
      ? body.agentId.trim()
      : '';
    if (!raw) return sendJson(res, 400, { error: 'FALLBACK_BODY_INVALID' });
    const defId = resolveSiteAgentId(raw);
    if (!defId) return sendJson(res, 404, { error: 'FALLBACK_AGENT_NOT_FOUND' });
    const st = fallbackStates.get(defId);
    // Idempotência: marca o episódio CORRENTE como dispensado; repeat do mesmo
    // episódio (ou sem estado) => 200 no-op SEM novo emit.
    if (st && st.episodeId && st.dismissedEpisodeId !== st.episodeId) {
      fallbackSet(defId, { dismissedEpisodeId: st.episodeId });
    }
    return sendJson(res, 200, { ok: true });
  }
  if (parts.length === 3 && parts[2] === '__test' && process.env[FALLBACK_TEST_ENV]) {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'método não permitido' });
    return fallbackTestHook(req, res);
  }
  return sendJson(res, 404, { error: 'rota não encontrada' });
}

// ---- defs do site (validação de agentId + filtro do assinante SSE) ----
function siteAgentIds() {
  const now = Date.now();
  if (now - chatDefsCache.ts > CHAT_CACHE_MS) {
    try {
      chatDefsCache = { ts: now, ids: new Set(scanDefs().map((d) => d.id)) };
    } catch {
      /* scan falhou: mantém cache anterior (vazio na 1ª) */
    }
  }
  return chatDefsCache.ids;
}

// Resolução de identidade do card <-> runtime (QA bug #1, ciclo 1 de retrabalho):
// o FE abre o chat com o `id` do card (app.js openDrawer -> chat agentIn.id; nos
// auto-agentes é uuid gerado), mas o runtime isolado trabalha com o `defId` da
// def (session.agent). Os endpoints /api/chat/* que recebem identidade de agente
// (GET sessions ?agent= e POST message agentId) aceitam as DUAS formas: defId
// passa direto (retrocompat); uuid do card é resolvido pelo registro (agents
// Map — auto-cards têm auto=true + defId). Card manual (sem defId) não tem def
// a executar => resolve para null => segue 400 'agente desconhecido'. Retorno:
// defId resolvido ou null (nunca o uuid — chamadas abaixo só usam defId).
function resolveSiteAgentId(raw) {
  if (typeof raw !== 'string') return null;
  const id = raw.trim();
  if (!id) return null;
  const ids = siteAgentIds();
  if (ids.has(id)) return id; // já é defId
  const card = agents.get(id); // uuid do card
  if (card && typeof card.defId === 'string' && ids.has(card.defId)) return card.defId;
  return null;
}

function rememberSessionAgent(sid, agentId) {
  if (!sid || !agentId) return;
  sessionAgentCache.set(sid, { agentId, ts: Date.now() });
  knownSiteSessions.add(sid);
}

function lookupSessionAgent(sid) {
  const e = sessionAgentCache.get(sid);
  if (!e) return null;
  if (Date.now() - e.ts > CHAT_CACHE_MS) {
    sessionAgentCache.delete(sid);
    return null;
  }
  return e.agentId;
}

// ---- restart do serve (§1): 3 falhas => laço com backoff reacionando o script ----
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Spawn do start-serve.ps1 (Action=Start é idempotente: shutdown escopado +
// sync + readiness <= 15 s embutidos). Stdio capturado só para log operacional
// (últimas linhas) — o script nunca imprime segredos. Envs do processo atual
// (incl. SERVE_SITE_DIR em QA) são herdadas; OPENCODE_SITE_PORT é fixado na
// porta deste servidor para o script subir o serve "do lado certo".
// extraArgs (opcional): argumentos extras do script — o restart manual da UI
// passa ['-Action','Stop'] para o shutdown escopado antes do Start padrão.
function spawnServeScript(extraArgs = []) {
  return new Promise((resolve) => {
    // Guard anti-respingo: instância dev não pode spawnar/restartar o serve da prod.
    if (PORT !== 3000 && SERVE_PORT === 4096) {
      console.error('[serve-guard] spawnServeScript recusado: PORT!=3000 e SERVE_PORT=4096 (produção).');
      resolve({ code: -1, tail: 'spawnServeScript recusado: SERVE_PORT=4096 em instância não-prod' });
      return;
    }
    const script = path.join(ROOT, 'scripts', 'start-serve.ps1');
    let cp;
    try {
      cp = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...extraArgs], {
        cwd: ROOT,
        env: { ...process.env, OPENCODE_SITE_PORT: String(SERVE_PORT) },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ code: -1, tail: err.message });
      return;
    }
    let out = '';
    const cap = (chunk) => {
      out = (out + String(chunk)).slice(-4000);
    };
    cp.stdout.setEncoding('utf8');
    cp.stdout.on('data', cap);
    cp.stderr.setEncoding('utf8');
    cp.stderr.on('data', cap);
    const killer = setTimeout(() => {
      try {
        cp.kill('SIGKILL');
      } catch {
        /* já morreu */
      }
    }, SERVE_SPAWN_TIMEOUT_MS);
    cp.on('close', (code) => {
      clearTimeout(killer);
      resolve({ code, tail: out.split(/\r?\n/).filter(Boolean).slice(-6).join(' | ') });
    });
    cp.on('error', (err) => {
      clearTimeout(killer);
      resolve({ code: -1, tail: err.message });
    });
  });
}

async function runServeRestartLoop() {
  if (restartRunning) return; // single-flight: o ciclo de health pode disparar de novo
  restartRunning = true;
  try {
    while (!serveUp) {
      if (serveRestarts >= SERVE_RESTART_DELAYS.length) {
        console.warn('[chat] restart do serve esgotado (' + SERVE_RESTART_DELAYS.length + ' tentativas) — aguardando intervenção manual');
        break;
      }
      const delay = SERVE_RESTART_DELAYS[serveRestarts];
      await sleep(delay);
      if (serveUp) break; // health do ciclo pegou o serve de pé durante a espera
      serveRestarts += 1;
      console.log('[chat] restart do serve: tentativa ' + serveRestarts + '/' + SERVE_RESTART_DELAYS.length);
      const r = await spawnServeScript();
      if (r.code !== 0) console.warn('[chat] start-serve.ps1 saiu com code=' + r.code + ' :: ' + r.tail);
      const up = await serveProbe();
      if (up) {
        serveUp = true;
        serveFails = 0;
        serveRestarts = 0;
        console.log('[chat] serve religado (porta ' + SERVE_PORT + ')');
        ensureChatSse();
        fallbackResetRuntime(); // AC-27 — episódios failed/blocked limpos; active preservado
        break;
      }
    }
  } finally {
    restartRunning = false;
  }
}

// ---- restart MANUAL do serve pela UI (pedido direto do usuário — 2026-12-23) ----
// POST /api/settings/opencode/restart (Configurações → Agentes → Runtime
// opencode): single-flight COMPARTILHADO com o laço de backoff (restartRunning)
// — responde 409 se qualquer um dos dois estiver em voo. Sequência:
// start-serve.ps1 -Action Stop (shutdown escopado: wrapper PID salvo +
// listeners da porta + remoção do pidfile) e em seguida o Start padrão (sync +
// spawn + readiness <= 15 s embutidos — o script só sai quando o serve está de
// pé ou falhou). Após o Start, o probe sincroniza os estados (serveUp/
// serveFails/serveRestarts); se o serve não voltou, o ciclo de health segue
// conduzindo o laço automático (recuperação sem intervenção). O detail leva
// apenas as caudas dos scripts — NUNCA segredos (AC-23).
const OC_RESTART_LOCK_MSG = 'Reinício do opencode já em andamento — aguarde.';

async function settingsOpencodeRestart() {
  if (restartRunning) return { status: 409, body: { error: OC_RESTART_LOCK_MSG } };
  restartRunning = true;
  try {
    const stop = await spawnServeScript(['-Action', 'Stop']);
    const start = await spawnServeScript();
    const up = await serveProbe();
    serveUp = up;
    if (up) {
      serveFails = 0;
      serveRestarts = 0;
      ensureChatSse();
      fallbackResetRuntime(); // AC-27 — episódios failed/blocked limpos; active preservado
    } else {
      console.warn('[settings] restart manual: serve não respondeu ao probe (stop.code=' + stop.code + ' start.code=' + start.code + (stop.tail ? ' :: ' + stop.tail : '') + (start.tail ? ' :: ' + start.tail : '') + ')');
    }
    console.log('[settings] restart manual do opencode: concluído — serveUp=' + up);
    const detail = [stop.tail, start.tail].filter(Boolean).join(' | ');
    return { status: 200, body: { ok: up, serveUp: up, port: SERVE_PORT, detail } };
  } finally {
    restartRunning = false;
  }
}

async function chatHealthCycle() {
  const up = await serveProbe(); // serveProbe já engole erro de rede
  if (up) {
    // serveUp ANTES de ensureChatSse: o guard de startChatSse exige serveUp=true
    // (chamá-lo ainda false fazia a transição ser no-op silencioso — bug visto na
    // validação isolada: assinante nunca conectava, 0 eventos 'chat' no /stream).
    const wasUp = serveUp;
    serveUp = true;
    serveFails = 0;
    serveRestarts = 0;
    if (!wasUp) {
      console.log('[chat] serve up na porta ' + SERVE_PORT);
      ensureChatSse();
    }
    return;
  }
  serveFails += 1;
  if (serveUp) {
    serveUp = false;
    dropChatSse();
    console.warn('[chat] serve DOWN na porta ' + SERVE_PORT);
  }
  if (serveFails >= SERVE_DOWN_AFTER && !restartRunning) {
    // fire-and-forget: o laço tem o próprio backoff e o guard single-flight
    runServeRestartLoop().catch(() => {});
  }
}

// ---- assinante SSE único do serve -> broadcast 'chat' no /stream (§3) ----
function dropChatSse() {
  if (chatSseTimer) {
    clearTimeout(chatSseTimer);
    chatSseTimer = null;
  }
  if (chatSseReq) {
    try {
      chatSseReq.destroy();
    } catch {
      /* já fechado */
    }
    chatSseReq = null;
  }
}

// sessionID defensivo: o shape varia por tipo de evento (session.created usa
// info.id + sessionID; deltas/legados usam sessionID direto — medido nos
// probes da demanda; fallbacks cobrem permission/request e question).
function eventSessionID(props) {
  if (!props || typeof props !== 'object') return null;
  const cands = [
    props.sessionID,
    props.info && props.info.id,
    props.message && props.message.sessionID,
    props.request && props.request.sessionID,
    props.question && props.question.sessionID,
    props.session_id,
  ];
  for (const c of cands) if (typeof c === 'string' && c) return c;
  return null;
}

function handleServeEvent(ev) {
  // ev = {id, type, properties} cru do fio de eventos do serve. O type SSE não
  // leva sufixo de versão (o DB versiona; o fio não — medido nos probes).
  if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string') return;
  let props = ev.properties;
  if (typeof props === 'string') {
    try {
      props = JSON.parse(props);
    } catch {
      props = null;
    }
  }
  // priming de cache: session.created traz a sessão com o agente.
  if (ev.type === 'session.created' && props && props.info && typeof props.info.id === 'string') {
    if (siteAgentIds().has(props.info.agent)) rememberSessionAgent(props.info.id, props.info.agent);
  }
  const sid = eventSessionID(props);
  if (!sid) return; // eventos globais (server.connected etc.) não são de chat
  // Filtro (§3): só repassa evento de sessão de agente do site (cache TTL ou
  // já conhecida de listagens/criação). Sessões internas do runtime
  // (title/summary/compaction) e de fora não vazam para o FE.
  const agentId = lookupSessionAgent(sid);
  const isSite = (agentId && siteAgentIds().has(agentId)) || knownSiteSessions.has(sid);
  if (!isSite) return;
  // data = evento COMPLETO ({id, type, properties}) — FE dedupeia por (messageID,
  // partID) e por id do evento (D4); envelope fechado pelo contrato §3.
  broadcast('chat', { type: 'chat', sessionID: sid, agentId: agentId || null, data: ev });
}

function startChatSse() {
  if (chatSseReq || !serveUp) return;
  const req = http.get(
    { host: SERVE_HOST, port: SERVE_PORT, path: '/event', headers: { Accept: 'text/event-stream' } },
    (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        scheduleChatSseReconnect();
        return;
      }
      chatSseReq = req;
      chatSseBackoff = 1000; // conexão estabelecida: reset do backoff
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        // Frames SSE: separados por linha em branco; data multiline join com \n.
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLines = [];
          for (const line of frame.split('\n')) {
            if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
          }
          if (!dataLines.length) continue; // comment/keepalive
          try {
            handleServeEvent(JSON.parse(dataLines.join('\n')));
          } catch {
            /* frame não-JSON: ignora */
          }
        }
      });
      const onClose = () => {
        if (chatSseReq === req) {
          chatSseReq = null;
          scheduleChatSseReconnect();
        }
      };
      res.on('end', onClose);
      res.on('error', onClose);
    }
  );
  req.on('error', () => {
    if (chatSseReq === req) chatSseReq = null;
    scheduleChatSseReconnect();
  });
}

function scheduleChatSseReconnect() {
  // serve down: não agenda — o ciclo de health religa via ensureChatSse().
  if (chatSseTimer || !serveUp) return;
  const wait = chatSseBackoff;
  chatSseBackoff = Math.min(10000, chatSseBackoff * 2);
  chatSseTimer = setTimeout(() => {
    chatSseTimer = null;
    startChatSse();
  }, wait);
}

function ensureChatSse() {
  startChatSse();
}

// ---- endpoints /api/chat/* (§2) ----
function chatErr(res, status, error) {
  return sendJson(res, status, { error });
}

async function chatBody(req, res) {
  try {
    return await readBody(req);
  } catch (err) {
    chatErr(res, 400, err.message); // 'JSON inválido' / 'payload muito grande'
    return null;
  }
}

// Mapeamento de erro de upstream para o catálogo do contrato (§2):
// 404 -> 404 pt-BR; 409 (ou _tag SessionBusyError) -> 409 busy;
// demais inesperados -> 502 (loga só status/_tag — nunca corpo com conteúdo).
function chatUpstreamErr(res, r, notFoundMsg) {
  if (r.status === 404) return chatErr(res, 404, notFoundMsg || 'sessão desconhecida');
  if (r.status === 409 || (r.body && typeof r.body === 'object' && r.body._tag === 'SessionBusyError')) {
    return chatErr(res, 409, 'busy');
  }
  const tag = r.body && typeof r.body === 'object' && r.body._tag ? ' (' + r.body._tag + ')' : '';
  console.error('[chat] upstream HTTP ' + r.status + tag);
  return chatErr(res, 502, 'falha no runtime do serve');
}

async function chatSessions(req, res, url) {
  const agentQ = url.searchParams.get('agent');
  // uuid do card OU defId — ambos resolvem para o defId do runtime (QA bug #1).
  // Desconhecido (string qualquer, uuid de card manual sem defId) => 400 como antes.
  let agentFilter = null;
  if (agentQ !== null && agentQ !== '') {
    agentFilter = resolveSiteAgentId(agentQ);
    if (!agentFilter) return chatErr(res, 400, 'agente desconhecido: ' + agentQ);
  }
  let r;
  try {
    r = await serveHttp('GET', '/session', { timeoutMs: SERVE_CALL_TIMEOUT_MS });
  } catch (err) {
    console.error('[chat] GET /session falhou:', err.message);
    return chatErr(res, 502, 'falha no runtime do serve');
  }
  if (r.status !== 200 || !Array.isArray(r.body)) return chatUpstreamErr(res, r);
  const ids = siteAgentIds();
  // Top-level (parentID vazio), mais recentes primeiro (o /session já vem por
  // time.updated desc). Defensivo: aceita parentID (spec) e parent_id (DB).
  // Obs.: o Session.agent devolvido permanece o defId nativo do runtime (shape
  // do contrato inalterado — o FE casa por s.id, não por s.agent).
  const isTop = (s) => !s.parentID && !s.parent_id;
  let sessions = r.body.filter(isTop);
  if (agentFilter) sessions = sessions.filter((s) => s.agent === agentFilter);
  else sessions = sessions.filter((s) => ids.has(s.agent));
  for (const s of sessions) rememberSessionAgent(s.id, s.agent);
  return sendJson(res, 200, { sessions });
}

async function chatHistory(req, res, url) {
  const sid = url.searchParams.get('sessionId');
  if (!sid) return chatErr(res, 400, 'sessionId obrigatório');
  let limit = 50;
  const limitQ = url.searchParams.get('limit');
  if (limitQ !== null) {
    const n = Number(limitQ);
    if (!Number.isInteger(n) || n < 1) return chatErr(res, 400, 'limit deve ser inteiro >= 1');
    limit = Math.min(n, 500); // teto defensivo (o serve aceita até MAX; 500 cobre a UI)
  }
  const before = url.searchParams.get('before'); // pass-through (cursor não documentado no spec)
  let qs = '?limit=' + limit;
  if (before) qs += '&before=' + encodeURIComponent(before);
  let r;
  try {
    r = await serveHttp('GET', '/session/' + encodeURIComponent(sid) + '/message' + qs, { timeoutMs: SERVE_CALL_TIMEOUT_MS });
  } catch (err) {
    console.error('[chat] GET history falhou:', err.message);
    return chatErr(res, 502, 'falha no runtime do serve');
  }
  if (r.status === 404) return chatErr(res, 404, 'sessão desconhecida');
  if (r.status === 400) return chatErr(res, 400, 'parâmetro de histórico inválido');
  if (r.status !== 200 || !Array.isArray(r.body)) return chatUpstreamErr(res, r);
  const messages = r.body; // [{info, parts}] em ordem ascendente (medido nos probes)
  // priming de cache: info.agent da 1ª mensagem ancora o sid como sessão de chat.
  const firstAgent = messages.length && messages[0] && messages[0].info ? messages[0].info.agent : null;
  if (firstAgent && siteAgentIds().has(firstAgent)) rememberSessionAgent(sid, firstAgent);
  // pending (D2): estado ATUAL do serve via v1 (NÃO replay de eventos).
  // 1.18.18 medido (2026-12-23): os asks do runtime vivem na família v1
  // top-level (GET /permission|/question — array cru, itens com sessionID);
  // /api/session/{sid}/permission|question são família v2 (store separado —
  // nunca lista os asks do runtime; reply v2 devolve 404).
  const [perm, quest] = await Promise.all([
    serveHttp('GET', '/permission', { timeoutMs: SERVE_CALL_TIMEOUT_MS }).catch(() => null),
    serveHttp('GET', '/question', { timeoutMs: SERVE_CALL_TIMEOUT_MS }).catch(() => null),
  ]);
  const askList = (r) => (r && r.status === 200 && Array.isArray(r.body) ? r.body : []);
  const permissions = askList(perm).filter((p) => p && p.sessionID === sid);
  const questions = askList(quest).filter((q) => q && q.sessionID === sid);
  // hasMore heurístico: voltou a página cheia => pode haver mais antigas.
  // (Cursor `before` do serve não tem formato documentado no spec — todos os
  // formatos testados nos probes retornaram 400; FE v1 não pagina retroativo.)
  return sendJson(res, 200, { messages, pending: { permissions, questions }, hasMore: messages.length >= limit });
}

// portabilidade-instancia §8 (achado (b)): HTTP 200 no POST de mensagem NÃO implica
// sucesso do modelo — erro interno volta DENTRO do 200 como info.error (+ finish:null;
// evidência S2b: 401 dentro de 200). O shape {sessionId, messageId} está CONGELADO
// (chat-agentes §2 / chat-sessao-real §4), então a checagem é observabilidade
// estrutural: loga status/_tag SEM conteúdo nem segredos (AC-23). O sinal ao FE
// segue pelos eventos /stream (bridge.js: finish==='length' => truncated, error =>
// chip de erro) e pelo last_status do history (chatRotateProbe). Best-effort:
// nunca lança nem bloqueia a resposta.
function noteModelErrorIn200(ramo, sid, body, ctx) {
  try {
    const info = body && typeof body === 'object' && !Array.isArray(body)
      ? (body.info && typeof body.info === 'object' ? body.info : ('role' in body ? body : null))
      : null;
    if (!info) return;
    if (info.error && typeof info.error === 'object') {
      const name = typeof info.error.name === 'string' && info.error.name ? info.error.name : 'Desconhecido';
      console.warn('[chat] ' + ramo + ': erro de modelo DENTRO de HTTP 200 (sid=' + sid + ', error.name=' + name + ') — §8 portabilidade; conteúdo não logado (AC-23)');
      // Fast-path (§4 fallback-provedor-cota): dispara o pipeline de episódio
      // fire-and-forget (NUNCA bloqueia a resposta; o pipeline engole erros e
      // tem single-flight próprio). ctx preenchido pelo chamador:
      // {agentId(defId), messageID, text, dbFile, viaMain} — ramo real => DB
      // principal + httpCall; ramo chat => DB do site + serveHttp local.
      if (ctx && typeof ctx.agentId === 'string' && ctx.agentId) {
        fallbackHandleEpisode({
          agentId: ctx.agentId,
          sid: sid || null,
          userMsgId: typeof ctx.messageID === 'string' ? ctx.messageID : null,
          text: typeof ctx.text === 'string' ? ctx.text : null,
          assistantMsgId: typeof info.id === 'string' ? info.id : null,
          errorObj: info.error,
          observed: info,
          dbFile: ctx.dbFile || fallbackSiteDbFile(),
          viaMain: !!ctx.viaMain,
          mode: 'detect',
        }).catch(() => { /* pipeline já engole — só defesa */ });
      }
      return;
    }
    if (info.finish === 'length') {
      console.warn('[chat] ' + ramo + ': turno truncado (finish=length) dentro de HTTP 200 (sid=' + sid + ') — §8 portabilidade');
    }
  } catch { /* sonda best-effort — nunca bloqueia a resposta */ }
}

async function chatMessage(req, res) {
  const body = await chatBody(req, res);
  if (!body) return;
  // agentId: uuid do card (o que o FE envia) ou defId — resolvido para o defId
  // do runtime (QA bug #1; tudo abaixo — busca/criação de sessão, cache sid->agente
  // e o campo `agent` do corpo do POST ao serve — exige o defId). Desconhecido =>
  // 400 PT-BR com o valor cru recebido (mesma mensagem de antes).
  const agentIdRaw = typeof body.agentId === 'string' ? body.agentId.trim() : '';
  const agentId = resolveSiteAgentId(agentIdRaw);
  if (!agentId) {
    return chatErr(res, 400, 'agente desconhecido: ' + (agentIdRaw || '(vazio)'));
  }
  const text = typeof body.text === 'string' ? body.text : '';
  if (!text.trim()) return chatErr(res, 400, 'texto obrigatório');
  // D4: messageID do cliente (dedupe no FE); gerado quando ausente.
  const messageID =
    typeof body.messageID === 'string' && body.messageID.trim() ? body.messageID.trim() : 'msg_' + crypto.randomUUID();
  let sid = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : null;

  // Demanda chat-sessao-real §4 — RAMO REAL: sid RECEBIDA do FE (o ramo real
  // nunca cria sessão nem usa ponteiro) e presente no DB principal. Ponto certo
  // do desvio: ANTES de toda a lógica de ponteiro/criação do ramo chat (fica
  // intocada — AC-21) e antes do rememberSessionAgent (ramo real não toca cache
  // sid->agente nem SQLite do site; D1 — o site jamais sobe/mata serve).
  // mainDbHasSession degrada p/ false em DB ilegível => cai no fluxo chat
  // vigente (sid inexistente em ambos => 404 via POST ao serve :4096, como hoje).
  if (sid && mainDbHasSession(sid)) {
    if (!OPENCODE_MAIN_SERVE_URL) {
      // AC-19: 503 DISTINTO de serve_down — FE mostra aviso no input (nunca
      // banner offline, nunca input morto). Não deriva base URL de nada: só o env.
      return chatErr(res, 503, 'escrita_em_sessao_real_indisponivel');
    }
    let rr;
    try {
      // SEM timeout: turno de modelo pode levar minutos. Rejeição do httpCall
      // (URL inválida/não-http, conexão recusada) cai no MESMO 503 (AC-19).
      // §8 fallback-provedor-cota: override model POR mensagem quando o agente
      // está `active` (AC-20 config intocada; AC-21 null => body vigente).
      const msgBody = { messageID, agent: agentId, parts: [{ type: 'text', text }] };
      const injModel = fallbackInjectionModel(agentId);
      if (injModel) msgBody.model = injModel;
      rr = await httpCall('POST', OPENCODE_MAIN_SERVE_URL, '/session/' + encodeURIComponent(sid) + '/message', {
        body: msgBody,
      });
    } catch (err) {
      console.error('[chat-real] POST message falhou:', err.message);
      return chatErr(res, 503, 'escrita_em_sessao_real_indisponivel');
    }
    if (rr.status === 404) return chatErr(res, 404, 'sessão desconhecida');
    if (rr.status === 409 || (rr.body && typeof rr.body === 'object' && rr.body._tag === 'SessionBusyError')) {
      return chatErr(res, 409, 'busy'); // AC-18 — mesma semântica do ramo chat
    }
    if (rr.status !== 200 && rr.status !== 201) return chatUpstreamErr(res, rr);
    noteModelErrorIn200('ramo-real', sid, rr.body, {
      agentId, messageID, text, dbFile: OPENCODE_MAIN_DB, viaMain: true,
    }); // §8 portabilidade (200 ≠ sucesso do modelo) + fast-path do fallback (§4)
    return sendJson(res, 200, { sessionId: sid, messageId: messageID }); // mesmo shape do contrato §4
  }

  if (!sid) {
    // AJUSTE DE CONTRATO (R4-ii/F4 — demanda chat-sqlite-historico): a regra
    // R3.1 ("reutilizar última sessão top-level") MORRE — o vetor de
    // ressurreição de sessão arquivada fecha aqui. sessionId ausente => PONTEIRO
    // (D2/R6): existe => usa o sid do ponteiro; NULL => cria sessão NOVA (R2b —
    // a adoção retrocompat vive só no GET /api/chat/active, §2.2/F4).
    sid = chatActivePointer(agentId);
    if (!sid) {
      // R2b: 1ª mensagem pós-rotação/ponteiro NULL — sessão NOVA no serve
      // (directory = repo — decisão Q3 inalterada) + persistência da row active
      // e do ponteiro. Summary capturado na CRIAÇÃO (F2): whitespace colapsado
      // do text da mensagem + trunc(120). created_at = agora.
      let created;
      try {
        created = await serveHttp('POST', '/session?directory=' + encodeURIComponent(ROOT), {
          body: { agent: agentId, title: 'Chat ' + agentId },
          timeoutMs: SERVE_CALL_TIMEOUT_MS,
        });
      } catch (err) {
        console.error('[chat] criação de sessão falhou:', err.message);
        return chatErr(res, 502, 'falha no runtime do serve');
      }
      if ((created.status !== 200 && created.status !== 201) || !created.body || !created.body.id) {
        return chatUpstreamErr(res, created);
      }
      sid = created.body.id;
      // Transação única row+pointer: falha no meio não deixa ponteiro órfão
      // (sessão órfã no serve é absorvida pela adoção F4 no próximo GET active).
      const db = chatDbx();
      db.exec('BEGIN');
      try {
        chatInsertActiveSession(agentId, sid, new Date().toISOString(), chatTruncSummary(text));
        chatSetActivePointer(agentId, sid);
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* já revertido */ }
        throw err; // dispatcher => 500 'erro interno'
      }
    }
  }
  rememberSessionAgent(sid, agentId);

  // CRÍTICO (medido nos probes repro3/4/5): o campo `agent` no corpo do POST de
  // mensagem é OBRIGATÓRIO — sem ele o runtime processa o turno com 'build' e
  // SOBRESCREVE session.agent (sessão migraria de agente sozinha). O contrato
  // §2 só lista messageID+parts; o agent é detalhe interno de implementação
  // (registrado no handoff, sem alterar o contrato do FE).
  let r;
  try {
    // SEM timeout: turno de modelo pode levar minutos.
    // §8 fallback-provedor-cota: override model POR mensagem quando o agente
    // está `active` (AC-20 config intocada; AC-21 null => body vigente).
    const msgBody = { messageID, agent: agentId, parts: [{ type: 'text', text }] };
    const injModel = fallbackInjectionModel(agentId);
    if (injModel) msgBody.model = injModel;
    r = await serveHttp('POST', '/session/' + encodeURIComponent(sid) + '/message', {
      body: msgBody,
    });
  } catch (err) {
    console.error('[chat] POST message falhou:', err.message);
    return chatErr(res, 502, 'falha no runtime do serve');
  }
  if (r.status === 404) return chatErr(res, 404, 'sessão desconhecida');
  if (r.status === 409 || (r.body && typeof r.body === 'object' && r.body._tag === 'SessionBusyError')) {
    return chatErr(res, 409, 'busy'); // ocupada sem fila nativa (medido: runtime enfileira; 409 é o caso SessionBusyError)
  }
  if (r.status !== 200 && r.status !== 201) return chatUpstreamErr(res, r);
  noteModelErrorIn200('ramo-chat', sid, r.body, {
    agentId, messageID, text, dbFile: fallbackSiteDbFile(), viaMain: false,
  }); // §8 portabilidade (200 ≠ sucesso do modelo) + fast-path do fallback (§4)
  return sendJson(res, 200, { sessionId: sid, messageId: messageID });
}

async function chatCancel(req, res) {
  const body = await chatBody(req, res);
  if (!body) return;
  const sid = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
  if (!sid) return chatErr(res, 400, 'sessionId obrigatório');
  // Contrato §2: POST /session/{sid}/abort (+ interrupt legado "se necessário").
  // Medido nos probes: abort responde 200 true mesmo ocioso — interrupt NÃO é
  // necessário (registrado no handoff).
  let r;
  try {
    r = await serveHttp('POST', '/session/' + encodeURIComponent(sid) + '/abort', { timeoutMs: SERVE_CALL_TIMEOUT_MS });
  } catch (err) {
    console.error('[chat] POST abort falhou:', err.message);
    return chatErr(res, 502, 'falha no runtime do serve');
  }
  if (r.status === 404) return chatErr(res, 404, 'sessão desconhecida');
  if (r.status !== 200) return chatUpstreamErr(res, r);
  return sendJson(res, 200, { ok: true });
}

// Enums validados CONTRA O SERVE VIVO (contrato §5.1): reply de permissão
// aceita once|always|reject (400 fora disso — medido no probe v1; 2026-12-23:
// a rota v2 /api/session/{sid}/permission/{rid}/reply devolve 404 para os
// asks do runtime no 1.18.18); answers de pergunta é matriz de strings
// (schema string[][], additionalProperties false — medido no probe question).
const PERM_REPLIES = new Set(['once', 'always', 'reject']);

async function chatPermission(req, res) {
  const body = await chatBody(req, res);
  if (!body) return;
  const sid = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
  const rid = typeof body.requestID === 'string' ? body.requestID.trim() : '';
  if (!sid) return chatErr(res, 400, 'sessionId obrigatório');
  if (!rid) return chatErr(res, 400, 'requestID obrigatório');
  if (!PERM_REPLIES.has(body.reply)) return chatErr(res, 400, 'reply deve ser once, always ou reject');
  const upstream = { reply: body.reply };
  if (typeof body.message === 'string' && body.message) upstream.message = body.message;
  let r;
  try {
    // v1 top-level: o requestID é global (a rota não usa sessionID no path).
    r = await serveHttp('POST', '/permission/' + encodeURIComponent(rid) + '/reply', {
      body: upstream,
      timeoutMs: SERVE_CALL_TIMEOUT_MS,
    });
  } catch (err) {
    console.error('[chat] POST permission reply falhou:', err.message);
    return chatErr(res, 502, 'falha no runtime do serve');
  }
  if (r.status === 404) return chatErr(res, 404, 'permissão não encontrada');
  if (r.status === 400) return chatErr(res, 400, 'resposta de permissão rejeitada pelo runtime');
  if (r.status !== 200 && r.status !== 204) return chatUpstreamErr(res, r, 'permissão não encontrada');
  return sendJson(res, 200, { ok: true });
}

async function chatQuestion(req, res) {
  const body = await chatBody(req, res);
  if (!body) return;
  const rid = typeof body.requestID === 'string' ? body.requestID.trim() : '';
  if (!rid) return chatErr(res, 400, 'requestID obrigatório');
  let r;
  try {
    if (body.reject === true) {
      r = await serveHttp('POST', '/question/' + encodeURIComponent(rid) + '/reject', { timeoutMs: SERVE_CALL_TIMEOUT_MS });
    } else {
      const answers = body.answers;
      const valid =
        Array.isArray(answers) &&
        answers.length > 0 &&
        answers.every((a) => Array.isArray(a) && a.every((s) => typeof s === 'string'));
      if (!valid) return chatErr(res, 400, 'answers deve ser uma matriz não-vazia de strings (ou reject=true)');
      r = await serveHttp('POST', '/question/' + encodeURIComponent(rid) + '/reply', {
        body: { answers },
        timeoutMs: SERVE_CALL_TIMEOUT_MS,
      });
    }
  } catch (err) {
    console.error('[chat] POST question falhou:', err.message);
    return chatErr(res, 502, 'falha no runtime do serve');
  }
  if (r.status === 404) return chatErr(res, 404, 'pergunta não encontrada');
  if (r.status === 400) return chatErr(res, 400, 'resposta de pergunta rejeitada pelo runtime');
  if (r.status !== 200 && r.status !== 204) return chatUpstreamErr(res, r, 'pergunta não encontrada');
  return sendJson(res, 200, { ok: true });
}

async function chatStatus(req, res, url) {
  const sid = url.searchParams.get('sessionId');
  if (!sid) return chatErr(res, 400, 'sessionId obrigatório');
  // Fonte do contrato §2: GET /session/status — mapa GLOBAL {sid: entry} (medido
  // nos probes: ocioso => {} sem a chave; busy => {type:'busy'}; retry =>
  // {type:'retry', attempt, message, action, next}). Sid ausente no mapa = idle.
  let r;
  try {
    r = await serveHttp('GET', '/session/status', { timeoutMs: SERVE_CALL_TIMEOUT_MS });
  } catch (err) {
    console.error('[chat] GET /session/status falhou:', err.message);
    return chatErr(res, 502, 'falha no runtime do serve');
  }
  if (r.status !== 200 || !r.body || typeof r.body !== 'object') return chatUpstreamErr(res, r);
  const entry = r.body[sid];
  if (!entry || typeof entry !== 'object') return sendJson(res, 200, { status: 'idle' });
  if (entry.type === 'busy') return sendJson(res, 200, { status: 'busy' });
  if (entry.type === 'retry') {
    const out = { status: 'retry' };
    if (entry.attempt !== undefined) out.attempt = entry.attempt;
    if (typeof entry.message === 'string') out.message = entry.message;
    return sendJson(res, 200, out);
  }
  return sendJson(res, 200, { status: 'idle' });
}

// ---- demanda chat-sqlite-historico (§2 do contrato congelado) ----

// Sonda best-effort do history da sessão (R14 last_status + F2 backfill do
// summary — UMA leitura do serve serves os dois): GET /session/{sid}/message
// com limit 500 (teto defensivo do chatHistory). Falha do serve/404/shape
// inesperado => { lastStatus:null, firstUserText:null } — a rotação NUNCA é
// bloqueada pela sonda (D7: last_status best-effort; resumo cai no fallback
// A.11 'Sessão sem mensagens').
async function chatRotateProbe(sid) {
  try {
    const r = await serveHttp('GET', '/session/' + encodeURIComponent(sid) + '/message?limit=500', {
      timeoutMs: SERVE_CALL_TIMEOUT_MS,
    });
    if (r.status !== 200 || !Array.isArray(r.body)) return { lastStatus: null, firstUserText: null };
    let lastAssistant = null; // info da última msg assistant (percorre ASC — a última wins)
    let firstUserText = null; // text das parts da 1ª msg user (F2/R12)
    for (const m of r.body) {
      if (!m || !m.info) continue;
      if (m.info.role === 'assistant') {
        lastAssistant = m.info;
      } else if (m.info.role === 'user' && firstUserText === null && Array.isArray(m.parts)) {
        const txt = m.parts
          .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
          .map((p) => p.text)
          .join(' ');
        if (txt.trim()) firstUserText = txt; // collapse de whitespace fica no chatTruncSummary
      }
    }
    // R14/F3: precedência truncated>error espelhando bridge.js:232-239 —
    // finish==='length' (teto de output) VENCE; 'error' só sem truncamento;
    // senão 'done'. Sem msg assistant => null (chip ausente no seletor do FE).
    let lastStatus = null;
    if (lastAssistant) {
      if (lastAssistant.finish === 'length') lastStatus = 'truncated';
      else if (lastAssistant.error) lastStatus = 'error';
      else lastStatus = 'done';
    }
    return { lastStatus, firstUserText };
  } catch {
    return { lastStatus: null, firstUserText: null };
  }
}

// POST /api/chat/rotate — "Nova sessão" (§2.1). Serve UP: ordem do contrato
// integral — 400 agente desconhecido > 200 no-op {archived:false} sem
// ponteiro (R10 — rotação dupla: a 2ª cai aqui) > 409 busy/retry (R8) >
// last_status best-effort (R14) > backfill summary (F2) > transação única
// archive+delete (R7) > 200. Serve DOWN: 503 {error:'serve_down'} pelo guard
// do dispatcher (antes do dispatch — mesmo padrão das demais rotas de chat
// existentes; D7/R9).
async function chatRotate(req, res) {
  const body = await chatBody(req, res);
  if (!body) return;
  // uuid do card OU defId (mesmo resolvedor/catálogo de chatSessions).
  const agentIdRaw = typeof body.agentId === 'string' ? body.agentId.trim() : '';
  const agentId = resolveSiteAgentId(agentIdRaw);
  if (!agentId) return chatErr(res, 400, 'agente desconhecido: ' + (agentIdRaw || '(vazio)'));
  const sid = chatActivePointer(agentId);
  if (!sid) return sendJson(res, 200, { ok: true, archived: false }); // R10: no-op idempotente
  // R8: entrada busy/retry do mapa global do serve bloqueia a rotação (mesma
  // fonte do chatStatus; sid ausente do mapa = idle — não bloqueia).
  let st;
  try {
    st = await serveHttp('GET', '/session/status', { timeoutMs: SERVE_CALL_TIMEOUT_MS });
  } catch (err) {
    console.error('[chat] rotate: GET /session/status falhou:', err.message);
    return chatErr(res, 502, 'falha no runtime do serve');
  }
  if (st.status !== 200 || !st.body || typeof st.body !== 'object') return chatUpstreamErr(res, st);
  const entry = st.body[sid];
  if (entry && typeof entry === 'object' && (entry.type === 'busy' || entry.type === 'retry')) {
    return chatErr(res, 409, 'busy');
  }
  const probe = await chatRotateProbe(sid);
  // F2: summary='' (sessão legada pré-demanda) => backfill da 1ª msg user do
  // history (trunc 120); sem msg user/falha => 'Sessão sem mensagens' (A.11 —
  // texto vazio após collapse também cai aqui). Summary já capturado na
  // criação é IMUTÁVEL (R1).
  const row = chatDbx().prepare('SELECT summary FROM chat_session WHERE session_id = ?').get(sid);
  let summary = row ? row.summary : '';
  if (!summary) summary = chatTruncSummary(probe.firstUserText || '') || 'Sessão sem mensagens';
  // R7: transação única — archive da row + delete do ponteiro. Rows nunca
  // removidas (R1); nada além daqui arquiva (R3 — bridge/SSE/reabertura/F5 não).
  const db = chatDbx();
  db.exec('BEGIN');
  try {
    db.prepare(
      "UPDATE chat_session SET status = 'archived', archived_at = ?, last_status = ?, summary = ? WHERE session_id = ?"
    ).run(new Date().toISOString(), probe.lastStatus, summary, sid);
    db.prepare('DELETE FROM chat_active WHERE agent_id = ?').run(agentId);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* já revertido */ }
    throw err; // dispatcher => 500 'erro interno'
  }
  return sendJson(res, 200, { ok: true, archived: true, sessionId: sid });
}

// Fonte 'chat' do active (§1): running = busy|retry no mapa global do serve
// OU atividade (time.updated do serve) <= 5 min; title = session.title
// (best-effort); endedAt = epoch ms da última atividade quando parada (null
// quando running). Serve down / sid órfão / serve sem a sessão =>
// {running:false, title:'', endedAt:null} — NUNCA 503 (D-prod-3).
async function chatActiveChatInfo(sid, knownSession) {
  let title = knownSession && typeof knownSession.title === 'string' ? knownSession.title : '';
  let updated = knownSession && knownSession.time ? Number(knownSession.time.updated) : NaN;
  let busy = false;
  if (serveUp) {
    try {
      const st = await serveHttp('GET', '/session/status', { timeoutMs: SERVE_CALL_TIMEOUT_MS });
      if (st.status === 200 && st.body && typeof st.body === 'object') {
        const e = st.body[sid];
        busy = !!(e && typeof e === 'object' && (e.type === 'busy' || e.type === 'retry'));
      }
    } catch { /* best-effort: sem info de busy — janela de 5 min cobre */ }
    if (!title || !Number.isFinite(updated)) {
      try {
        const s = await serveHttp('GET', '/session/' + encodeURIComponent(sid), { timeoutMs: SERVE_CALL_TIMEOUT_MS });
        if (s.status === 200 && s.body && typeof s.body === 'object') {
          if (!title && typeof s.body.title === 'string') title = s.body.title;
          if (s.body.time) {
            const u = Number(s.body.time.updated);
            if (Number.isFinite(u)) updated = u;
          }
        }
      } catch { /* best-effort: título/tempo degradam p/ ''/null */ }
    }
  }
  const running = busy || runningFromTime(updated);
  return {
    sessionId: sid,
    source: 'chat',
    running,
    title: title || '',
    endedAt: running ? null : Number.isFinite(updated) ? updated : null,
  };
}

// GET /api/chat/active?agent=<id> — seleção inicial do FE (R6/D2). AJUSTE
// chat-sessao-real (contrato §1): SESSÃO REAL primeiro (top-level mais
// recente do defId no DB principal — mesmo critério do bridge pickByAgent,
// time_updated DESC) com source/running/title/endedAt; fallback no ponteiro
// e na adoção F4 do chat (source:'chat') — lógica F4/adoção intacta. Fallback
// FINAL (demanda chat-subagente-visivel): sem top-level do defId, a sessão
// FILHA (Task) mais recente ocupada no mapa global de status é devolvida com
// source:'filha' (FE acompanha read-only; history/SSE inalterados).
// Nunca 503 (site-DB-first preservado): DB principal ilegível degrada p/ o
// ponteiro chat. 400 'agente desconhecido' permanece (o FE NUNCA trata 400
// como offline — AC-13).
async function chatActive(req, res, url) {
  const agentQ = url.searchParams.get('agent');
  const agentId = resolveSiteAgentId(agentQ);
  if (!agentId) return chatErr(res, 400, 'agente desconhecido: ' + (agentQ || '(vazio)'));

  // 1) real-first (§1): leitura read-only do DB principal; falha de leitura
  //    => degrada p/ o fluxo chat abaixo (nunca 502/503 nesta rota).
  let real = null;
  let dbMain = null;
  try {
    dbMain = mainDbReadOnly();
    real = mainLatestTopSession(dbMain, agentId);
  } catch (err) {
    console.warn('[chat-real] active: DB principal ilegível — fallback ponteiro chat:', err.message);
  } finally {
    if (dbMain) { try { dbMain.close(); } catch { /* já fechado */ } }
  }
  if (real) {
    const running = runningFromTime(real.timeUpdated);
    return sendJson(res, 200, {
      sessionId: real.id,
      source: 'real',
      running,
      title: real.title,
      endedAt: running ? null : real.timeUpdated || null,
    });
  }

  // 2) fallback: ponteiro do chat (D2/R6) — serve down também responde.
  const sid = chatActivePointer(agentId);
  if (sid) return sendJson(res, 200, await chatActiveChatInfo(sid, null));
  if (!serveUp) {
    return sendJson(res, 200, { sessionId: null, source: null, running: false, title: '', endedAt: null });
  }

  // adoção retrocompat F4/D3 — ÚNICO lugar onde adoção vive (o AJUSTE R4-ii
  // no chatMessage fechou o vetor R3.1). Idempotente: só na 1ª vez (depois o
  // ponteiro responde direto).
  let r;
  try {
    r = await serveHttp('GET', '/session', { timeoutMs: SERVE_CALL_TIMEOUT_MS });
  } catch (err) {
    console.error('[chat] active: GET /session falhou:', err.message);
    return chatErr(res, 502, 'falha no runtime do serve');
  }
  if (r.status !== 200 || !Array.isArray(r.body)) return chatUpstreamErr(res, r);
  // Mesmo filtro da listagem (chatSessions): top-level do agente, mais recente
  // primeiro — o /session do serve já vem por time.updated desc.
  const isTop = (s) => !s.parentID && !s.parent_id;
  const top = r.body.filter(isTop).filter((s) => s.agent === agentId && s.id);
  const S = top.length ? top[0] : null;
  if (!S) {
    // Subagente (demanda chat-subagente-visivel): sem sessão top-level do
    // defId — a filho (Task) mais recente OCUPADA no mapa global de status é
    // devolvida read-only (source:'filha'); o FE esconde o input e segue com
    // history/SSE inalterados. Priming do cache SSE mantém o relay repassando
    // os eventos do filho. Sem filho ocupada (ou status indisponível) => null
    // — nunca 503.
    const kids = r.body.filter((s) => (s.parentID || s.parent_id) && s.agent === agentId && s.id);
    if (kids.length) {
      try {
        const st = await serveHttp('GET', '/session/status', { timeoutMs: SERVE_CALL_TIMEOUT_MS });
        const map = (st.status === 200 && st.body && typeof st.body === 'object') ? st.body : null;
        if (map) {
          for (const kid of kids) { // /session já vem por time.updated desc — mais recente primeiro
            const e = map[kid.id];
            if (e && typeof e === 'object' && (e.type === 'busy' || e.type === 'retry')) {
              rememberSessionAgent(kid.id, agentId);
              return sendJson(res, 200, {
                sessionId: kid.id,
                source: 'filha',
                running: true,
                title: typeof kid.title === 'string' ? kid.title : '',
                endedAt: null,
              });
            }
          }
        }
      } catch { /* status indisponível => trata como sem filho ocupada (null) */ }
    }
    return sendJson(res, 200, { sessionId: null, source: null, running: false, title: '', endedAt: null });
  }
  // F4 (anti-ressurreição): só adota sid AUSENTE em chat_session; row 'active'
  // (deriva: row active + ponteiro NULL) => repara o ponteiro e retorna; row
  // 'archived' => NUNCA adota (R4 — rotação é soberana) => null.
  const row = chatDbx().prepare('SELECT status FROM chat_session WHERE session_id = ?').get(S.id);
  if (row && row.status === 'archived') {
    return sendJson(res, 200, { sessionId: null, source: null, running: false, title: '', endedAt: null });
  }
  const db = chatDbx();
  db.exec('BEGIN');
  try {
    if (!row) chatInsertActiveSession(agentId, S.id, chatIsoFromEpoch(S.time && S.time.created), ''); // summary='' legado — F2 backfill no arquivamento
    chatSetActivePointer(agentId, S.id);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* já revertido */ }
    throw err;
  }
  rememberSessionAgent(S.id, agentId); // priming do cache SSE (mesma fonte da listagem)
  return sendJson(res, 200, await chatActiveChatInfo(S.id, S));
}

// GET /api/chat/archive?agent=<id> — §2.3: SOMENTE sessões archived do agente,
// created_at DESC. SQLite do site PURO (D-prod-3): nunca toca o serve, nunca
// 503 — serve down não muda a resposta (summary/last_status já capturados no
// arquivamento; o CONTEÚDO é que exige serve — endpoint history existente, D4).
// createdAt = epoch ms Number (mesmo tipo de time.created do runtime);
// lastStatus ∈ 'done'|'truncated'|'error'|null (F3 — FE renderiza via STATUS_PT).
// Array vazio OK (FE oculta o seletor — R18).
async function chatArchive(req, res, url) {
  const agentQ = url.searchParams.get('agent');
  const agentId = resolveSiteAgentId(agentQ);
  if (!agentId) return chatErr(res, 400, 'agente desconhecido: ' + (agentQ || '(vazio)'));
  const rows = chatDbx()
    .prepare(
      "SELECT session_id, summary, created_at, last_status FROM chat_session WHERE agent_id = ? AND status = 'archived' ORDER BY created_at DESC"
    )
    .all(agentId);
  const sessions = rows.map((r) => {
    const t = Date.parse(r.created_at); // ISO-8601 UTC gravado pelo BE => epoch ms
    return {
      sessionId: r.session_id,
      summary: r.summary,
      createdAt: Number.isFinite(t) ? t : 0,
      lastStatus: r.last_status || null,
    };
  });
  return sendJson(res, 200, { sessions });
}

// ---- [NOVO] GET /api/chat/real-history (contrato §2) ----
// Leitura paginada da sessão REAL no DB principal. Read-only (AC-22),
// isenta de 503 (nunca toca o :4096), SEM `pending` (perguntas/permissões
// só existem no runtime vivo — spec §2.2, desvio §7.4). Shape de messages =
// history vigente ({info, parts}) p/ o FE reaproveitar o renderer: info =
// spread do message.data + id/sessionID das colunas (espelha o GET
// /session/{sid}/message do serve); parts = spread do part.data + ids das
// colunas, filtradas aos tipos renderizáveis (§2).
function chatRealInfo(m, data) {
  const info = Object.assign({}, data);
  info.id = m.id;
  info.sessionID = m.session_id;
  const t = info.time && typeof info.time === 'object' ? info.time : {};
  const created = Number.isFinite(Number(t.created)) ? Number(t.created) : Number(m.time_created) || 0;
  info.time = Object.assign({}, t, { created });
  return info;
}

async function chatRealHistory(req, res, url) {
  const sid = (url.searchParams.get('sessionId') || '').trim();
  if (!sid) return chatErr(res, 400, 'sessionId obrigatório');
  const limitRaw = url.searchParams.get('limit');
  let limit = 50;
  if (limitRaw !== null && limitRaw !== '') {
    const n = Number(limitRaw);
    if (!Number.isInteger(n) || n < 1) return chatErr(res, 400, 'limit inválido (inteiro >= 1)');
    limit = Math.min(n, 500); // teto 500 (AC-15)
  }
  const beforeRaw = url.searchParams.get('before');
  let before = null;
  if (beforeRaw !== null && beforeRaw !== '') {
    const b = Number(beforeRaw);
    if (!Number.isInteger(b) || b < 0) return chatErr(res, 400, 'before inválido (epoch ms)');
    before = b;
  }

  let db = null;
  try {
    db = mainDbReadOnly();
    const srow = db.prepare('SELECT id FROM session WHERE id = ?').get(sid);
    if (!srow) return chatErr(res, 404, 'sessão desconhecida');
    // Página: `limit` mais recentes (DESC) + 1 p/ hasMore; `before` estrito
    // (<) busca mais antigas. Resposta invertida p/ ASC de renderização.
    const page =
      before === null
        ? db.prepare(
            'SELECT id, session_id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT ?'
          ).all(sid, limit + 1)
        : db.prepare(
            'SELECT id, session_id, time_created, data FROM message WHERE session_id = ? AND time_created < ? ORDER BY time_created DESC, id DESC LIMIT ?'
          ).all(sid, before, limit + 1);
    const hasMore = page.length > limit;
    if (page.length > limit) page.length = limit;
    page.reverse(); // ASC (mais antiga primeiro — idem history do serve)
    const partStmt = db.prepare(
      'SELECT id, session_id, message_id, time_created, data FROM part WHERE message_id = ? ORDER BY time_created ASC, id ASC'
    );
    const messages = page.map((m) => {
      let data = {};
      try {
        data = m.data ? JSON.parse(m.data) : {};
      } catch {
        data = {}; // data malformado => info só com id/sessionID (não derruba a página)
      }
      const parts = partStmt
        .all(m.id)
        .map((p) => {
          let pd = {};
          try {
            pd = p.data ? JSON.parse(p.data) : {};
          } catch {
            pd = {};
          }
          return Object.assign({}, pd, { id: p.id, sessionID: p.session_id, messageID: p.message_id });
        })
        .filter((p) => REAL_PART_TYPES.has(p.type)); // parts internas filtradas
      return { info: chatRealInfo(m, data), parts };
    });
    return sendJson(res, 200, {
      messages,
      hasMore,
      // Cursor opaco: epoch ms da msg mais antiga devolvida (só se há mais
      // antigas — colisão de ms exata no limite pula item, documentado §3).
      nextBefore: hasMore && page.length ? String(Number(page[0].time_created)) : null,
    });
  } catch (err) {
    console.error('[chat-real] real-history falhou:', err.message);
    return chatErr(res, 502, 'falha na leitura do DB principal');
  } finally {
    if (db) { try { db.close(); } catch { /* já fechado */ } }
  }
}

// ---- [NOVO] GET /api/chat/old-sessions (contrato §3, desvio D2) ----
// Lista unificada (real + chat) por agente p/ o feed contínuo do FE — o FE
// pula o item igual a active.sessionId (o BE NÃO exclui). Read-only (AC-22),
// isenta de 503. `archive` permanece intacto (regressão AC-20).
async function chatOldSessions(req, res, url) {
  const agentQ = url.searchParams.get('agent');
  const agentId = resolveSiteAgentId(agentQ);
  if (!agentId) return chatErr(res, 400, 'agente desconhecido: ' + (agentQ || '(vazio)'));
  const limitRaw = url.searchParams.get('limit');
  let limit = 20;
  if (limitRaw !== null && limitRaw !== '') {
    const n = Number(limitRaw);
    if (!Number.isInteger(n) || n < 1) return chatErr(res, 400, 'limit inválido (inteiro >= 1)');
    limit = Math.min(n, 100); // teto 100
  }
  const beforeRaw = url.searchParams.get('before');
  let before = null;
  if (beforeRaw !== null && beforeRaw !== '') {
    const b = Number(beforeRaw);
    if (!Number.isInteger(b) || b < 0) return chatErr(res, 400, 'before inválido (epoch ms)');
    before = b;
  }

  // (a) real: TODAS as top-level do defId no DB principal (parent_id nulo —
  // B18), limit+1 por fonte (§3), cursor time_created < before (D8: ordem
  // createdAt DESC). DB ilegível/ausente => fonte (a) vazia e o feed segue SÓ
  // com o chat (degradação §5 — mesma postura do fallback de `active`; site
  // desacoplado do opencode global, ver deploy-site.ps1 OPENCODE_MAIN_DB).
  const realRows = [];
  let db = null;
  try {
    db = mainDbReadOnly();
    const rows =
      before === null
        ? db
            .prepare(
              `SELECT id, title, time_created, time_updated FROM session
               WHERE agent = ? AND (parent_id IS NULL OR parent_id = '')
               ORDER BY time_created DESC, id DESC LIMIT ?`
            )
            .all(agentId, limit + 1)
        : db
            .prepare(
              `SELECT id, title, time_created, time_updated FROM session
               WHERE agent = ? AND (parent_id IS NULL OR parent_id = '') AND time_created < ?
               ORDER BY time_created DESC, id DESC LIMIT ?`
            )
            .all(agentId, before, limit + 1);
    for (const r of rows) {
      realRows.push({
        sessionId: r.id,
        source: 'real',
        title: r.title || '',
        createdAt: Number(r.time_created) || 0,
        lastStatus: null, // last_status é invenção do chat (F3) — real ⇒ null
        timeUpdated: Number(r.time_updated) || 0,
      });
    }
  } catch (err) {
    console.warn('[chat-real] old-sessions: DB principal ilegível — feed só com chat:', err.message);
  } finally {
    if (db) { try { db.close(); } catch { /* já fechado */ } }
  }

  // (b) chat: TODAS as rows do agente (active+archived — nada inalcançável
  // quando sombreada por sessão real, §3/§7.5), limit+1, cursor ISO estrito
  // (< before em epoch ms — colisão de ms documentada em §3).
  const cursorIso = before === null ? '9999-12-31T23:59:59.999Z' : new Date(before).toISOString();
  const rowsC = chatDbx()
    .prepare(
      "SELECT session_id, summary, created_at, last_status FROM chat_session WHERE agent_id = ? AND created_at < ? ORDER BY created_at DESC LIMIT ?"
    )
    .all(agentId, cursorIso, limit + 1);
  const chatRows = rowsC.map((r) => {
    const t = Date.parse(r.created_at);
    return {
      sessionId: r.session_id,
      source: 'chat',
      title: r.summary || '',
      createdAt: Number.isFinite(t) ? t : 0,
      lastStatus: r.last_status || null,
      timeUpdated: NaN, // preenchido via serve abaixo (se disponível)
    };
  });

  // merge + ordenação createdAt DESC (D8); devolve `limit`, hasMore = total.
  const merged = realRows.concat(chatRows).sort((a, b) => b.createdAt - a.createdAt);
  const hasMore = merged.length > limit;
  const page = merged.slice(0, limit);

  // running/endedAt (regra §1) best-effort via serve do site: itens chat
  // precisam do status map (busy|retry) + time.updated; itens real usam SÓ a
  // janela de 5 min do time_updated do DB (§1 fonte real — sem serve).
  // Serve down/falha => chat com running:false, endedAt:null (nunca 503).
  let statusMap = null;
  let serveList = null;
  if (serveUp && page.some((i) => i.source === 'chat')) {
    const [st, ls] = await Promise.all([
      serveHttp('GET', '/session/status', { timeoutMs: SERVE_CALL_TIMEOUT_MS }).catch(() => null),
      serveHttp('GET', '/session', { timeoutMs: SERVE_CALL_TIMEOUT_MS }).catch(() => null),
    ]);
    if (st && st.status === 200 && st.body && typeof st.body === 'object') statusMap = st.body;
    if (ls && ls.status === 200 && Array.isArray(ls.body)) {
      serveList = new Map(ls.body.filter((s) => s && s.id).map((s) => [s.id, s]));
    }
  }
  const sessions = page.map((i) => {
    let running;
    let endedAt;
    if (i.source === 'real') {
      running = runningFromTime(i.timeUpdated);
      endedAt = running ? null : i.timeUpdated || null;
    } else {
      const e = statusMap && statusMap[i.sessionId];
      const busy = !!(e && typeof e === 'object' && (e.type === 'busy' || e.type === 'retry'));
      const s = serveList && serveList.get(i.sessionId);
      const t = s && s.time ? Number(s.time.updated) : NaN;
      running = busy || runningFromTime(t);
      endedAt = running ? null : Number.isFinite(t) ? t : null;
    }
    return {
      sessionId: i.sessionId,
      source: i.source,
      title: i.title,
      createdAt: i.createdAt,
      endedAt,
      running,
      lastStatus: i.lastStatus,
    };
  });
  return sendJson(res, 200, {
    sessions,
    hasMore,
    // Cursor opaco: createdAt do último item devolvido (próxima chamada busca
    // estritamente mais antigos; colisão de ms exata pula item — §3).
    nextBefore: hasMore && page.length ? String(page[page.length - 1].createdAt) : null,
  });
}

// Dispatcher do prefixo /api/chat (chamado por handleApi antes das rotas
// genéricas). Mapa de métodos explícito; health NUNCA cai no guard 503 (é o
// endpoint que o FE usa para detectar serve down — contrato §1/§2). Demanda
// chat-sqlite-historico: active/archive também são EXCEÇÕES ao guard 503 —
// leem só o SQLite do site (contrato §2.2/§2.3, D-prod-3: site-DB-first).
// Demanda chat-sessao-real: real-history/old-sessions também são EXCEÇÕES ao
// guard 503 (contrato §2/§3) — leem o DB principal (cópia QA) e/ou o SQLite
// do site, jamais o serve de chat; DB ilegível ⇒ 502 decidido internamente
// pelo handler. rotate segue exigindo serveUp (D7/R9 — o guard original já
// cobre).
const CHAT_ROUTES = {
  health: 'GET',
  sessions: 'GET',
  history: 'GET',
  status: 'GET',
  message: 'POST',
  cancel: 'POST',
  permission: 'POST',
  question: 'POST',
  rotate: 'POST',
  active: 'GET',
  archive: 'GET',
  'real-history': 'GET',
  'old-sessions': 'GET',
};

// Rotas isentas do guard 503 (NUNCA caem em serve_down — contrato §2/§3):
// active/archive leem só o SQLite do site; real-history/old-sessions leem
// OPENCODE_MAIN_DB (cópia em QA) e/ou o SQLite do site, jamais o serve de
// chat — DB ilegível ⇒ 502 'falha na leitura do DB principal' decidido
// internamente pelo handler (nunca 503).
const CHAT_SITE_DB_ROUTES = new Set(['active', 'archive', 'real-history', 'old-sessions']);

async function handleChatApi(req, res, url, parts) {
  const sub = parts.slice(2); // ex.: ['sessions'], ['message'], []
  const route = sub.join('/');
  if (route === 'health') {
    if (req.method !== 'GET') return chatErr(res, 405, 'método não permitido');
    return sendJson(res, 200, { serveUp, port: SERVE_PORT });
  }
  if (!serveUp && !CHAT_SITE_DB_ROUTES.has(route)) return sendJson(res, 503, { error: 'serve_down' });
  if (sub.length !== 1 || !Object.prototype.hasOwnProperty.call(CHAT_ROUTES, route)) {
    return chatErr(res, 404, 'rota não encontrada');
  }
  if (req.method !== CHAT_ROUTES[route]) return chatErr(res, 405, 'método não permitido');
  try {
    switch (route) {
      case 'sessions':
        return await chatSessions(req, res, url);
      case 'history':
        return await chatHistory(req, res, url);
      case 'status':
        return await chatStatus(req, res, url);
      case 'message':
        return await chatMessage(req, res);
      case 'cancel':
        return await chatCancel(req, res);
      case 'permission':
        return await chatPermission(req, res);
      case 'question':
        return await chatQuestion(req, res);
      case 'rotate':
        return await chatRotate(req, res);
      case 'active':
        return await chatActive(req, res, url);
      case 'archive':
        return await chatArchive(req, res, url);
      case 'real-history':
        return await chatRealHistory(req, res, url);
      case 'old-sessions':
        return await chatOldSessions(req, res, url);
      default:
        return chatErr(res, 404, 'rota não encontrada');
    }
  } catch (err) {
    console.error('[chat] erro interno em /api/chat/' + route + ':', err.message);
    return chatErr(res, 500, 'erro interno');
  }
}

// ---------- API ----------
async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', 'agents', id?]
  const id = parts[2];

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }

  // ---------- rotas /api/chat (demanda chat-agentes) ----------
  // Dispatcher próprio: parts[1] === 'chat' não colide com /api/agents (que usa
  // parts[2] como id) nem com /api/model|/api/model-config. Contrato congelado
  // — seção "Demanda chat-agentes" de docs/contrato-api.md.
  if (parts[0] === 'api' && parts[1] === 'chat') return handleChatApi(req, res, url, parts);

  // ---------- rotas /api/model* (demanda model_toggle) ----------
  // Dispatch antes das rotas genéricas de /api/agents (parts.length coincide).
  if (parts[0] === 'api' && parts[1] === 'model') {
    if (parts.length === 2) {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'método não permitido' });
      return sendJson(res, 200, await modelGetState());
    }
    if (parts.length === 3 && (parts[2] === 'start' || parts[2] === 'stop')) {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'método não permitido' });
      const r = parts[2] === 'start' ? await modelStartOp() : await modelStopOp();
      return sendJson(res, r.status, r.body);
    }
    return sendJson(res, 404, { error: 'rota não encontrada' });
  }

  // ---------- rotas /api/model-config (demanda agent-model-config) ----------
  // GET (?refresh=1) e PUT — contrato congelado na seção "Demanda
  // agent-model-config" de docs/contrato-api.md. PUT tem corpo (agents staged);
  // sem shell com input externo em nenhuma das duas (listagem = env fixo).
  if (parts[0] === 'api' && parts[1] === 'model-config') {
    if (parts.length !== 2) return sendJson(res, 404, { error: 'rota não encontrada' });
    if (req.method === 'GET') {
      const r = await modelConfigGet(url);
      return sendJson(res, r.status, r.body);
    }
    if (req.method === 'PUT') {
      let body;
      try {
        body = await readBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      const r = await modelConfigPut(body);
      return sendJson(res, r.status, r.body);
    }
    return sendJson(res, 405, { error: 'método não permitido' });
  }

  // ---------- rotas /api/settings* (demanda config-obsidian) ----------
  // Dispatcher dedicado (parts[1] === 'settings') — não colide com /api/chat*,
  // /api/model*, /api/model-config nem /api/agents/:id. Contrato congelado na
  // seção "Demanda config-obsidian" de docs/contrato-api.md. SEM guard 503
  // serve_down (settings é file-based — funciona com serve :4096 fora).
  if (parts[0] === 'api' && parts[1] === 'settings') return handleSettingsApi(req, res, parts);

  // ---------- rotas /api/fallback (demanda fallback-provedor-cota) ----------
  // Dispatcher dedicado (parts[1] === 'fallback') — não colide com /api/chat,
  // /api/model*, /api/settings nem /api/agents/:id. Contrato congelado:
  // docs/contrato-api.md — seção "Demanda fallback-provedor-cota" (§2 rotas;
  // §9 hook de teste gateado por env FALLBACK_TEST_HOOK — sem env => 404
  // indistinguível de rota inexistente).
  if (parts[0] === 'api' && parts[1] === 'fallback') return handleFallbackApi(req, res, parts);

  if (req.method === 'GET' && parts.length === 2) {
    return sendJson(res, 200, [...agents.values()]);
  }

  if (req.method === 'POST' && parts.length === 2) {
    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
    if (!body || typeof body !== 'object' || !body.name) {
      return sendJson(res, 400, { error: 'campo "name" é obrigatório' });
    }
    const agent = normalizeAgent({ ...body, id: body.id || crypto.randomUUID() });
    if (agents.has(agent.id)) agent.id = crypto.randomUUID();
    agents.set(agent.id, agent);
    saveAgents();
    broadcast('agent:create', agent);
    return sendJson(res, 201, agent);
  }

  if (id) {
    const agent = agents.get(id);
    if (!agent) return sendJson(res, 404, { error: 'agente não encontrado' });

    if (req.method === 'GET') return sendJson(res, 200, agent);

    if (req.method === 'PATCH' || req.method === 'PUT') {
      let body;
      try {
        body = await readBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      if (body.status !== undefined && !VALID_STATUS.has(body.status)) {
        return sendJson(res, 400, {
          error: `status inválido; use um de: ${[...VALID_STATUS].join(', ')}`,
        });
      }
      const merged = normalizeAgent({
        ...agent,
        ...body,
        id: agent.id,
        createdAt: agent.createdAt,
      });
      agents.set(id, merged);
      saveAgents();
      broadcast('agent:update', merged);
      return sendJson(res, 200, merged);
    }

    if (req.method === 'DELETE') {
      agents.delete(id);
      // AC-28 fallback-provedor-cota: morte do card => limpa o episódio de
      // fallback (+ SSE — o FE re-consulta GET /api/fallback).
      if (typeof agent.defId === 'string' && agent.defId) fallbackClear(agent.defId);
      saveAgents();
      broadcast('agent:delete', { id });
      return sendJson(res, 200, { ok: true, id });
    }
  }

  return sendJson(res, 405, { error: 'método não permitido' });
}

// ---------- auto-registro de agentes (defs do opencode) ----------
// Todo def do diretório resolvido (agent-defs.js: instância/config-site/global)
// ganha um card automático (auto=true, defId=id). ROSTER FIXO (demanda
// orquestracao-fixa): withCanonical garante os 7 canônicos MESMO sem def — os
// cards padrão nunca são removidos (se apagados via API voltam no próximo
// sync). Cards manuais (POST) nunca são tocados — única exceção: fix R7 (§5
// demanda chat-sessao-real) adere SÓ o defId quando uma def casa com card
// manual por nome e o card não tem defId. Def NÃO canônico removido remove o
// card automático correspondente. Falha de scan nunca derruba o servidor.
function syncAutoAgents() {
  try {
    const defs = withCanonical(scanDefs());
    const defIds = new Set(defs.map((d) => d.id));
    let changed = false;

    // CRIAÇÃO: def sem agente correspondente (por defId OU por nome,
    // case-insensitive/trim). Casou com card por nome: fix R7 (§5) adere o
    // defId quando o card NÃO tem (ver abaixo); resto intocado.
    for (const d of defs) {
      const wantName = nameFor(d.id);
      const wantKey = wantName.trim().toLowerCase();
      let matched = false;
      let matchedAgent = null;
      for (const a of agents.values()) {
        if (a.defId === d.id || String(a.name).trim().toLowerCase() === wantKey) {
          matched = true;
          matchedAgent = a;
          break;
        }
      }
      if (matched) {
        // FIX R7 (contrato §5 / AC-1..AC-4, B10): def casa com card MANUAL por
        // nome e o card NÃO tem defId — era exatamente o bug que deixou 6 cards
        // sem defId (chat devolvia 400 'agente desconhecido'). Adota SÓ o
        // defId (+ changed p/ o saveAgents() do fim). PROIBIDO e não tocado:
        // renomear, apagar, setar auto:true, role/emoji/status/task. Card que
        // já tem defId (mesmo de outra def) ou match por defId: intocado.
        if (!matchedAgent.defId) {
          matchedAgent.defId = d.id;
          changed = true;
        }
        continue;
      }
      const agent = normalizeAgent({
        name: wantName,
        role: (d.description || '').slice(0, 120),
        emoji: emojiFor(d.id),
        status: 'idle',
        task: 'Subagente ainda não executado',
      });
      agent.defId = d.id;
      agent.auto = true;
      agents.set(agent.id, agent);
      changed = true;
      broadcast('agent:create', agent);
    }

    // REMOÇÃO: auto-agentes cujo defId sumiu do scan (canônicos nunca caem
    // aqui — withCanonical os mantém em defIds).
    for (const a of [...agents.values()]) {
      if (a.auto === true && a.defId && !defIds.has(a.defId)) {
        agents.delete(a.id);
        // AC-28 fallback-provedor-cota: morte do card automático => limpa o
        // episódio de fallback (+ SSE; no-op sem estado).
        fallbackClear(a.defId);
        changed = true;
        broadcast('agent:delete', { id: a.id });
      }
    }

    if (changed) saveAgents();
  } catch (err) {
    console.error('[auto-agents] sync falhou:', err && err.message ? err.message : err);
  }
}

// ---------- static ----------
function serveStatic(req, res, url) {
  let filePath = url.pathname === '/' ? '/index.html' : url.pathname;
  const resolved = path.normalize(path.join(PUBLIC_DIR, filePath));
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(resolved, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 — não encontrado');
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

// ---------- simulator ----------
const SIM_DEMO = [
  { name: 'Ana', role: 'Pesquisa', emoji: '🔍' },
  { name: 'Bruno', role: 'Código', emoji: '💻' },
  { name: 'Carla', role: 'Design', emoji: '🎨' },
  { name: 'Diego', role: 'Dados', emoji: '📊' },
  { name: 'Elisa', role: 'Testes', emoji: '🧪' },
];

const SIM_TASKS = [
  ['Buscando referências na web', [5, 90]],
  ['Refatorando módulo de auth', [10, 80]],
  ['Ajustando protótipo no Figma', [15, 85]],
  ['Limpando dataset de treino', [0, 95]],
  ['Rodando suíte de testes E2E', [20, 100]],
  ['Escrevendo documentação da API', [0, 70]],
  ['Analisando logs de erro', [10, 60]],
  ['Gerando relatórios semanais', [30, 90]],
];

const SIM_STATUS = ['working', 'working', 'thinking', 'idle', 'error', 'done'];

function startSimulator() {
  const simAgents = [];
  for (const demo of SIM_DEMO) {
    const [task] = SIM_TASKS[Math.floor(Math.random() * SIM_TASKS.length)];
    const agent = normalizeAgent({
      name: demo.name,
      role: demo.role,
      emoji: demo.emoji,
      status: 'working',
      task: task,
      progress: Math.floor(Math.random() * 40),
    });
    agent.sim = true;
    agents.set(agent.id, agent);
    simAgents.push(agent);
  }
  saveAgents();
  broadcast('agent:create', null); // init já cobre; evento vazio é ignorado pelo client

  setInterval(() => {
    for (const agent of simAgents) {
      if (Math.random() < 0.35) {
        // nova tarefa / mudança de estado
        const [task, range] = SIM_TASKS[Math.floor(Math.random() * SIM_TASKS.length)];
        agent.task = task;
        agent.status = SIM_STATUS[Math.floor(Math.random() * SIM_STATUS.length)];
        agent.progress = range[0] + Math.floor(Math.random() * (range[1] - range[0]));
      } else if (agent.status === 'working' || agent.status === 'thinking') {
        agent.progress = clampProgress(agent.progress + Math.floor(Math.random() * 12));
        if (agent.progress >= 100) {
          agent.status = 'done';
          agent.task = 'Tarefa concluída';
        }
      }
      agent.updatedAt = new Date().toISOString();
      agents.set(agent.id, agent);
      broadcast('agent:update', agent);
    }
    saveAgents();
  }, 2500);
}

// ---------- server ----------
const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (url.pathname === '/stream') return handleStream(req, res);
  if (url.pathname.startsWith('/api/')) return handleApi(req, res, url);
  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, url);

  res.writeHead(405);
  res.end();
});

loadAgents();
initChatDb(); // SQLite do site (demanda chat-sqlite-historico) — idempotente no boot
syncAutoAgents();
const AGENT_SYNC_MS = Number(process.env.AGENT_SYNC_MS) || 30000;
const agentSyncTimer = setInterval(syncAutoAgents, AGENT_SYNC_MS);
agentSyncTimer.unref();
startSystemMetrics();
// chat-agentes (§1): health do serve isolado + assinante SSE quando up.
// Probe inicial não bloqueia o listen; ciclo a cada 15 s (timer unref — mesmo
// padrão do agentSyncTimer; o server handle mantém o processo vivo).
const chatHealthTimer = setInterval(chatHealthCycle, SERVE_HEALTH_MS);
chatHealthTimer.unref();
chatHealthCycle().catch(() => {});
// fallback-provedor-cota (§4): scan dual-read dos DOIS DBs opencode a cada
// FALLBACK_SCAN_MS — mesmo padrão de timer unref dos acima (agentSyncTimer/
// chatHealthTimer); o server handle mantém o processo vivo. Cursores nascem em
// Date.now() (boot) — mensagens antigas ao boot NÃO disparam episódio retroativo.
const fallbackScanTimer = setInterval(fallbackScanTick, FALLBACK_SCAN_MS);
fallbackScanTimer.unref();
if (!process.argv.includes('--no-sim') && agents.size === 0) {
  startSimulator();
}

server.listen(PORT, () => {
  console.log(`Apartamento de Agentes rodando em http://localhost:${PORT}`);
  // Log de configuração do modelo (demanda model_toggle): visível no log do
  // site; em produção é só informativo (nunca logar segredos — envs aqui não são).
  console.log(`[model] probe=${MODEL_API_BASE} porta=${MODEL_PORT || '(sem porta)'} start=${MODEL_START_CMD ? 'override (MODEL_START_CMD)' : 'default (python em ' + MODEL_DIR + ')'}`);
  // Log do modo de configuração (demanda agent-model-config) — informativo.
  console.log(`[model-config] arquivo=${opencodeConfigFile()} listagem="${String(process.env.OPENCODE_MODELS_CMD || '').trim() || 'cmd /c opencode models'}"`);
  // Log de Configurações -> Agentes (demanda config-agentes-modelos) — informativo; só
  // o CAMINHO do arquivo de overrides (nunca conteúdo — AC-23).
  console.log(`[settings-agents] arquivo=${AGENTS_OVERRIDES_FILE}`);
  // Log das configurações do site (demanda config-obsidian) — informativo; só
  // CAMINHOS (jamais conteúdo/segredos — AC-23).
  console.log(`[settings] arquivo=${SETTINGS_FILE} instance=${instanceDir()} config=${instanceConfigDir()}`);
  // Log do runtime de chat (demanda chat-agentes) — informativo, sem segredos (AC-23).
  console.log(`[chat] serve isolado: http://${SERVE_HOST}:${SERVE_PORT} (OPENCODE_SITE_PORT) script=scripts\\start-serve.ps1`);
  // Log do SQLite do site (demanda chat-sqlite-historico) — informativo.
  console.log(`[chat-db] arquivo=${CHAT_DB_FILE}`);
  if (process.argv.includes('--no-sim')) console.log('Simulador desativado (--no-sim)');
});