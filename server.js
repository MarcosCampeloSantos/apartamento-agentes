'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { spawn } = require('child_process');
const { scanDefs, nameFor, emojiFor } = require('./agent-defs');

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
      saveAgents();
      broadcast('agent:delete', { id });
      return sendJson(res, 200, { ok: true, id });
    }
  }

  return sendJson(res, 405, { error: 'método não permitido' });
}

// ---------- auto-registro de agentes (defs do opencode) ----------
// Todo def em ~/.config/opencode/agents/*.md ganha um card automático (auto=true,
// defId=id). Cards manuais (POST) nunca são tocados; def removido remove o card
// automático correspondente. Falha de scan nunca derruba o servidor.
function syncAutoAgents() {
  try {
    const defs = scanDefs();
    const defIds = new Set(defs.map((d) => d.id));
    let changed = false;

    // CRIAÇÃO: def sem agente correspondente (por defId OU por nome,
    // case-insensitive/trim). Casou com card manual por nome: não mexe em nada.
    for (const d of defs) {
      const wantName = nameFor(d.id);
      const wantKey = wantName.trim().toLowerCase();
      let matched = false;
      for (const a of agents.values()) {
        if (a.defId === d.id || String(a.name).trim().toLowerCase() === wantKey) {
          matched = true;
          break;
        }
      }
      if (matched) continue;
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

    // REMOÇÃO: auto-agentes cujo defId sumiu do scan.
    for (const a of [...agents.values()]) {
      if (a.auto === true && a.defId && !defIds.has(a.defId)) {
        agents.delete(a.id);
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
syncAutoAgents();
const AGENT_SYNC_MS = Number(process.env.AGENT_SYNC_MS) || 30000;
const agentSyncTimer = setInterval(syncAutoAgents, AGENT_SYNC_MS);
agentSyncTimer.unref();
startSystemMetrics();
if (!process.argv.includes('--no-sim') && agents.size === 0) {
  startSimulator();
}

server.listen(PORT, () => {
  console.log(`Apartamento de Agentes rodando em http://localhost:${PORT}`);
  if (process.argv.includes('--no-sim')) console.log('Simulador desativado (--no-sim)');
});