import { createScene } from './scene3d.js';
import * as chat from './chat.js';

const STATUS_PT = {
  working: 'trabalhando',
  thinking: 'pensando',
  esperando: 'esperando',
  idle: 'ocioso',
  done: 'concluído',
  error: 'erro',
  truncated: 'truncado',
};

// Significado de cada status para o tooltip nativo (title) — contrato §1 da
// demanda ux-status-agentes. Fonte ÚNICA dos textos: card (.card-status) e
// legenda do rodapé (.lg). Textos do Produto (handoff §2.1), sem alteração.
const STATUS_MEANING = {
  working: 'Atividade em curso — executando ferramentas ou processando mensagens.',
  thinking: 'Gerando raciocínio antes de agir ou responder.',
  esperando: 'Aguardando a resposta de um subagente — delegação em andamento.',
  idle: 'Sem atividade recente — aguardando novos comandos.',
  done: 'A última atividade terminou normalmente — tarefa concluída.',
  error: 'A última atividade terminou com falha.',
  truncated: 'A resposta atingiu o teto de 8.192 tokens de saída e foi cortada.',
};

const SPEED = { working: 2.2, thinking: 0.8, esperando: 1.6, idle: 1, done: 1, error: 3, truncated: 1 };
const ANCHOR = { x: 0.35, y: 1.62, z: -0.9 };

const stage = document.querySelector('.stage');
const canvas = document.getElementById('scene');
const overlay = document.getElementById('overlay');
const connDot = document.getElementById('conn-dot');
const connText = document.getElementById('conn-text');

/* ===== HUD de consumo do PC (evento SSE `system` no /stream) =====
 * Snapshot + history (seed) no connect; push a cada 2 s depois.
 * Buffer local dos últimos 300 s. Gráfico em canvas 2D puro (sem libs). */
const SYS_WINDOW_MS = 300000; // 5 min

const hudEls = {
  cpu: document.getElementById('chip-cpu'),
  gpu: document.getElementById('chip-gpu'),
  ram: document.getElementById('chip-ram'),
  vram: document.getElementById('chip-vram'),
};
const hudExpandBtn = document.getElementById('hud-expand-btn');
const hudChart = document.getElementById('hud-chart');
const hudCanvas = document.getElementById('hud-chart-canvas');
const hudEmpty = document.getElementById('hud-chart-empty');
const hudCtx = hudCanvas.getContext('2d');

let systemReceived = false; // já chegou algum `system`?
let sseErrored = false;     // SSE em falha antes do 1º snapshot => estado erro
let lastSystem = null;      // último snapshot {ts,cpu,gpu,ram}
let sysBuffer = [];         // pontos {ts,cpu,gpu,ram} na janela de 300 s
let chartOpen = false;

function cssVar(name, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}
// Cores por série (paleta existente): CPU --working, GPU --done, RAM --thinking, VRAM --idle
const SERIES_COLORS = {
  cpu: cssVar('--working', '#4ade80'),
  gpu: cssVar('--done', '#60a5fa'),
  ram: cssVar('--thinking', '#facc15'),
  vram: cssVar('--idle', '#94a3b8'),
};

// ---- formatação PT-BR (vírgula decimal, tabular-nums via CSS) ----
function fmtPct(v) {
  if (v == null || !Number.isFinite(v)) return '—';
  const r = Math.round(v * 10) / 10;
  if (Number.isInteger(r)) return r.toLocaleString('pt-BR') + '%';
  return r.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + '%';
}
function fmtGB(mb) {
  // MB→GB com 1 decimal (vírgula); inteiro sem decimal ("16", não "16,0")
  const r = Math.round((mb / 1024) * 10) / 10;
  if (Number.isInteger(r)) return r.toLocaleString('pt-BR');
  return r.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}
function fmtMem(usedMB, totalMB) {
  const u = Number.isFinite(usedMB) ? usedMB : null;
  const t = Number.isFinite(totalMB) ? totalMB : null;
  if (u == null && t == null) return '—';
  if (t == null) return fmtGB(u) + ' GB';
  if (u == null) return '— / ' + fmtGB(t) + ' GB';
  return fmtGB(u) + ' / ' + fmtGB(t) + ' GB';
}

function setChip(chipEl, valueText, title, state) {
  chipEl.classList.remove('hud-loading', 'hud-na', 'hud-error');
  if (state) chipEl.classList.add('hud-' + state);
  const val = chipEl.querySelector('.hud-chip-value');
  if (val) val.textContent = valueText;
  if (title != null) chipEl.title = title;
}

function renderSystemChips() {
  if (!systemReceived || !lastSystem) {
    // carregando (aguardando) OU erro (SSE falhou antes do 1º snapshot)
    const st = sseErrored ? 'error' : 'loading';
    const tip = sseErrored ? 'falha ao coletar métricas' : 'aguardando métricas';
    for (const key of ['cpu', 'gpu', 'ram', 'vram']) {
      setChip(hudEls[key], '—', key.toUpperCase() + ' — ' + tip, st);
    }
    return;
  }
  const snap = lastSystem;
  const cpu = snap.cpu || {};
  const gpu = snap.gpu || {};
  const ram = snap.ram || {};
  const gpuAvail = gpu.available === true;

  // CPU
  const cpuTxt = fmtPct(cpu.pct);
  setChip(hudEls.cpu, cpuTxt, 'CPU — uso atual: ' + cpuTxt, cpu.pct == null ? 'na' : null);

  // GPU — nunca esconder; indisponível => neutro "GPU indisponível" (dot idle)
  if (gpuAvail) {
    const gTxt = fmtPct(gpu.pct);
    const namePart = gpu.name ? ' — ' + gpu.name : '';
    setChip(hudEls.gpu, gTxt, 'GPU' + namePart + ' — ' + gTxt, gpu.pct == null ? 'na' : null);
  } else {
    setChip(hudEls.gpu, 'indisponível', 'GPU — indisponível', 'na');
  }

  // RAM
  const ramTxt = fmtMem(ram.usedMB, ram.totalMB);
  const ramPctPart = ram.pct != null ? ' (' + fmtPct(ram.pct) + ')' : '';
  setChip(hudEls.ram, ramTxt, 'RAM — ' + ramTxt + ramPctPart,
    (ram.usedMB == null && ram.totalMB == null) ? 'na' : null);

  // VRAM (campos do bloco gpu)
  if (gpuAvail && Number.isFinite(gpu.vramUsedMB) && Number.isFinite(gpu.vramTotalMB)) {
    const vTxt = fmtMem(gpu.vramUsedMB, gpu.vramTotalMB);
    setChip(hudEls.vram, vTxt, 'VRAM — ' + vTxt, null);
  } else {
    setChip(hudEls.vram, '—', 'VRAM — sem dados', 'na');
  }
}

// ---- buffer de 300 s (merge da history no connect + append + descarte) ----
function toPoint(p) {
  if (!p || typeof p.ts !== 'number' || !Number.isFinite(p.ts)) return null;
  return { ts: p.ts, cpu: p.cpu || null, gpu: p.gpu || null, ram: p.ram || null };
}
function mergeSystemPayload(data) {
  // seed de history só no connect: substitui o buffer; depois garante o snapshot atual
  if (Array.isArray(data.history)) {
    const pts = [];
    for (const h of data.history) {
      const p = toPoint(h);
      if (p) pts.push(p);
    }
    pts.sort((a, b) => a.ts - b.ts);
    sysBuffer = pts;
  }
  const sp = toPoint({ ts: data.ts, cpu: data.cpu, gpu: data.gpu, ram: data.ram });
  if (sp) {
    const last = sysBuffer[sysBuffer.length - 1];
    if (!last) sysBuffer.push(sp);
    else if (sp.ts > last.ts) sysBuffer.push(sp);
    else if (sp.ts === last.ts) sysBuffer[sysBuffer.length - 1] = sp;
  }
  // descarta o mais antigo fora da janela de 300 s
  if (sysBuffer.length) {
    const cutoff = sysBuffer[sysBuffer.length - 1].ts - SYS_WINDOW_MS;
    let i = 0;
    while (i < sysBuffer.length && sysBuffer[i].ts < cutoff) i++;
    if (i > 0) sysBuffer.splice(0, i);
  }
  if (sysBuffer.length > 1000) sysBuffer.splice(0, sysBuffer.length - 1000);
}

// ---- gráfico canvas 2D puro ----
function chartHeightCss() {
  return window.innerWidth < 640 ? 80 : 90;
}
function sizeCanvas() {
  const wrap = hudCanvas.parentElement;
  const w = Math.max(1, wrap.clientWidth);
  const h = chartHeightCss();
  const dpr = window.devicePixelRatio || 1;
  hudCanvas.style.height = h + 'px';
  hudCanvas.width = Math.round(w * dpr);
  hudCanvas.height = Math.round(h * dpr);
  hudCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { w, h };
}
function drawSeriesLine(ctx, points, color, xFor, yFor) {
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.beginPath();
  let started = false;
  for (const p of points) {
    if (p.v == null || !Number.isFinite(p.v)) { started = false; continue; } // quebra em null
    const x = xFor(p.ts);
    const y = yFor(p.v);
    if (!started) { ctx.moveTo(x, y); started = true; }
    else ctx.lineTo(x, y);
  }
  ctx.stroke();
}
function drawChart() {
  if (!chartOpen) return; // não desenha colapsado (evita canvas de altura 0)
  const { w, h } = sizeCanvas();
  const ctx = hudCtx;
  ctx.clearRect(0, 0, w, h);

  const usable = sysBuffer.length >= 2;
  hudEmpty.hidden = usable;
  if (!usable) return; // faixa "coletando histórico…" visível

  const padL = 8, padR = 8, padT = 6, padB = 16;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const now = Date.now();
  const t0 = now - SYS_WINDOW_MS;
  const xFor = (ts) => padL + ((ts - t0) / SYS_WINDOW_MS) * plotW;
  const yFor = (pct) => padT + (1 - Math.max(0, Math.min(100, pct)) / 100) * plotH;

  // linhas-guia tracejadas 25/50/75%
  ctx.save();
  ctx.strokeStyle = 'rgba(255,255,255,0.08)';
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 4]);
  for (const g of [25, 50, 75]) {
    const y = yFor(g);
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(w - padR, y);
    ctx.stroke();
  }
  ctx.restore();

  // marcadores "-5 min" / "agora"
  ctx.save();
  ctx.fillStyle = cssVar('--text-dim', '#b8aed0');
  ctx.font = '10px "Segoe UI", system-ui, sans-serif';
  ctx.textBaseline = 'bottom';
  ctx.textAlign = 'left';
  ctx.fillText('-5 min', padL, h);
  ctx.textAlign = 'right';
  ctx.fillText('agora', w - padR, h);
  ctx.restore();

  // séries (GPU ignorada quando indisponível, sem quebrar as demais)
  const gpuAvail = lastSystem && lastSystem.gpu && lastSystem.gpu.available === true;
  const series = [
    { color: SERIES_COLORS.cpu, get: (p) => (p.cpu ? p.cpu.pct : null) },
    { color: SERIES_COLORS.gpu, get: (p) => (gpuAvail && p.gpu ? p.gpu.pct : null) },
    { color: SERIES_COLORS.ram, get: (p) => (p.ram ? p.ram.pct : null) },
    { color: SERIES_COLORS.vram, get: (p) => (gpuAvail && p.gpu && Number.isFinite(p.gpu.vramUsedMB) && Number.isFinite(p.gpu.vramTotalMB) && p.gpu.vramTotalMB > 0 ? (p.gpu.vramUsedMB / p.gpu.vramTotalMB) * 100 : null) },
  ];
  for (const s of series) {
    const pts = sysBuffer.map((p) => ({ ts: p.ts, v: s.get(p) }));
    drawSeriesLine(ctx, pts, s.color, xFor, yFor);
  }
}

// ---- expansão/colapso (só pelo botão; clicar fora NÃO colapsa) ----
function setChartOpen(open) {
  chartOpen = open;
  hudChart.classList.toggle('hud-open', open);
  hudExpandBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  hudExpandBtn.textContent = open ? '▴' : '▾';
  if (open) requestAnimationFrame(drawChart); // redesenha após abrir (altura já aplicada)
}
hudExpandBtn.addEventListener('click', () => setChartOpen(!chartOpen));

// ---- recebimento do evento `system` ----
function onSystemEvent(e) {
  let data;
  try {
    data = JSON.parse(e.data);
  } catch {
    return; // payload malformado: ignora, nunca lança exceção não tratada
  }
  if (!data || typeof data !== 'object') return;
  systemReceived = true;
  sseErrored = false; // dado chegou => sai de eventual estado de erro
  lastSystem = { ts: data.ts, cpu: data.cpu, gpu: data.gpu, ram: data.ram };
  mergeSystemPayload(data);
  renderSystemChips();
  if (chartOpen) drawChart();
}

// Estado inicial: carregando (— + pulso sutil + "aguardando métricas")
renderSystemChips();

const view = createScene(canvas);

let list = [];
const nodes = new Map();
let hintEl = null;

const HIST_KEY = 'apartamento-historico';
const HIST_MAX = 8;
let historico = {};
try { historico = JSON.parse(localStorage.getItem(HIST_KEY)) || {}; } catch { historico = {}; }
const prevTasks = new Map();
const expanded = new Set();

function persistHistorico() {
  try { localStorage.setItem(HIST_KEY, JSON.stringify(historico)); } catch {}
}

function trackTask(agent) {
  const atual = agent.task || '';
  const prev = prevTasks.get(agent.id);
  prevTasks.set(agent.id, atual);
  if (prev === undefined || prev === atual || !prev.trim()) return;
  const h = historico[agent.id] || (historico[agent.id] = []);
  h.unshift({ task: prev, ts: Date.now() });
  if (h.length > HIST_MAX) h.length = HIST_MAX;
  persistHistorico();
}

function horaBr(ts) {
  return new Date(ts).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

function renderHistorico(refs, id) {
  const h = historico[id] || [];
  refs.histEl.textContent = '';
  if (!h.length) {
    const vazio = document.createElement('div');
    vazio.className = 'card-hist-empty';
    vazio.textContent = 'sem histórico ainda';
    refs.histEl.appendChild(vazio);
    return;
  }
  for (const item of h) {
    const linha = document.createElement('div');
    linha.className = 'card-hist-item';
    const hora = document.createElement('b');
    hora.textContent = horaBr(item.ts) + ' · ';
    linha.appendChild(hora);
    linha.appendChild(document.createTextNode(item.task));
    refs.histEl.appendChild(linha);
  }
}

const drawer = document.createElement('aside');
drawer.className = 'drawer';
drawer.setAttribute('role', 'dialog');
drawer.setAttribute('aria-modal', 'false');
drawer.setAttribute('aria-label', 'Painel de conversa do agente');
drawer.setAttribute('aria-hidden', 'true');
document.body.appendChild(drawer);

const numFmt = new Intl.NumberFormat('pt-BR');
const costFmt = new Intl.NumberFormat('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 4 });

let drawerAgentId = null;
let drawerLastFocus = null;

function el(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}

function horaLocal(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function currentAgent(id) {
  return list.find((a) => a.id === id) || null;
}

function closeDrawer() {
  if (drawerAgentId === null) return;
  drawerAgentId = null;
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
  chat.close(); // timers/estado do chat param antes de limpar o DOM (spec §5.7)
  drawer.textContent = '';
  const restore = drawerLastFocus;
  drawerLastFocus = null;
  if (restore && document.contains(restore)) restore.focus();
}

// ==================== Drawer chat (demanda `chat-agentes`) ====================
// O feed "Conversa" antigo (insights.steps/events do bridge) foi substituído
// INTEGRALMENTE por public/chat.js: o chat consome o evento proxyado `chat` no
// /stream (contrato §3 — um único EventSource, registrado em connect()) e os
// endpoints /api/chat/*. openDrawer injeta os formatters já existentes em app.js
// (numFmt/costFmt/horaLocal — contrato §4, reuso sem duplicação); closeDrawer e
// syncDrawer delegam ao módulo (estado/timers vivem lá — spec §5.7).
function openDrawer(agent) {
  const cur = currentAgent(agent.id) || agent;
  drawerLastFocus = document.activeElement;
  drawerAgentId = cur.id;
  chat.open(drawer, cur, {
    numFmt: (v) => numFmt.format(v),
    costFmt: (v) => costFmt.format(v),
    horaLocal,
    onClose: closeDrawer,
  });
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  const closeBtn = drawer.querySelector('.drawer-close');
  if (closeBtn) closeBtn.focus();
}

// agent:update com o drawer aberto: atualização LEVE do header (avatar/nome/
// papel). chat.syncAgent guarda contra troca de agente (o app nunca reusa o
// mesmo drawer para dois agentes — card fecha/reabre; defesa fica no módulo).
function syncDrawer(agent) {
  if (drawerAgentId === null || agent.id !== drawerAgentId) return;
  chat.syncAgent(agent);
}

// ==================== Controle do Qwen4 (demanda model_toggle) ====================
// Fonte ÚNICA dos textos: spec Produto §5 (handoff-produto.md) — strings EXATAS.
// Shape da API: contrato §1 (congelado) — GET /api/model {state,message?};
// POST /api/model/start|stop ⇒ 200 {ok:true} | não-2xx {error: "<PT-BR>"}.
// Polling puro (D4/§2.5): 5 s estável, 2 s em transitório (iniciando/parando)
// ou overlay de erro, imediato após ação. O clique é definido pelo ÚLTIMO
// ESTADO DE MOTOR confirmado pelo polling (§4.1), nunca pelo overlay client-side.
const MODEL_LABEL = 'Qwen4';
const MODEL_ENGINE_STATES = new Set(['offline', 'online', 'iniciando', 'parando', 'erro']);
const MODEL_POLL_STABLE_MS = 5000;
const MODEL_POLL_TRANSIENT_MS = 2000;
const MODEL_START_TIMEOUT_MS = 120000; // §2.4.2
const MODEL_STOP_TIMEOUT_MS = 10000;   // §2.4.3
const MODEL_QUERY_FAIL_MAX = 3;        // §2.4.4

// Valores visíveis do chip (§5.1). 'iniciando' é composto no render
// ("iniciando…" ou "iniciando… <n> s" conforme o contador local).
const MODEL_VALUES = { verificando: '—', offline: 'offline', online: 'online', parando: 'parando…', erro: 'erro' };
// Tooltips exatos (§5.2 — formato "PREFIX — explicação"). O de 'erro' é
// composto com a message no render (§5.2).
const MODEL_TOOLTIPS = {
  verificando: 'Qwen4 — verificando status…',
  offline: 'Qwen4 — offline. Clique para ligar.',
  online: 'Qwen4 — online. Clique para desligar.',
  // §5.1 (agent_model_config): o tooltip de 'iniciando' muda para o texto
  // literal abaixo (prefixo alinhado ao novo rótulo "Carregando…"); os demais
  // estados permanecem idênticos à §5.2 da spec anterior.
  iniciando: 'Qwen4 — carregando o modelo (leva ~25 a 60 s). Aguarde…',
  parando: 'Qwen4 — parando. Encerrando o processo local…',
};
// Linhas inline de erro (§5.4 — prefixo "⚠ " incluso). Mensagens do BE são
// compostas nos pontos de uso, sem truncamento pelo FE.
const MODEL_LINE_FAIL_START_GENERIC = '⚠ Falha ao ligar o Qwen4 — tente novamente.';
const MODEL_LINE_FAIL_STOP_GENERIC = '⚠ Falha ao desligar o Qwen4 — tente novamente.';
const MODEL_LINE_START_TIMEOUT = '⚠ Falha ao ligar o Qwen4 — o início não foi confirmado em 120 s.';
const MODEL_LINE_STOP_TIMEOUT = '⚠ Falha ao desligar o Qwen4 — a parada não foi confirmada em 10 s.';
const MODEL_LINE_QUERY_FAIL = '⚠ Não foi possível consultar o status do Qwen4.';
const MODEL_LINE_BE_ERR_GENERIC = '⚠ Erro no Qwen4 — verifique o servidor local.';
// Demanda agent_model_config (§5.1): linha inline de SUCESSO — mesmo slot
// `.hud-model-line` da linha de erro, variante verde (classe
// `hud-model-line-success`; C29: nunca simultâneas). Some por: 10 s (C6a),
// mudança de estado do motor (C6b) ou entrada em overlay de erro (C6c) — o
// que ocorrer primeiro; nunca reaparece sozinha.
const MODEL_LINE_SUCCESS = '✓ Qwen4 pronto para usar';

// F4 (ciclo 1): mensagem da API pode chegar com "." final e os templates §5.2/
// §5.4 pontuam próprios — normaliza na fonte removendo a terminação pontuada
// (evita ".."); linhas E tooltips leem a mesma msg limpa. Strings do §5 não
// mudam; contrato não muda.
function modelMsgClean(m) {
  return typeof m === 'string' ? m.trim().replace(/\.+$/, '') : '';
}

// Progresso de carregamento (contrato da demanda agent_model_config §1 /
// spec §2.1 + §4.1): 'progress' só vale durante 'iniciando'. percent aceito
// APENAS como inteiro 0-100; ausente/null/não-numérico/string/fora da faixa ⇒
// null = SEM percentual (o chip cai no contador/texto §4.1) — nunca clamp,
// nunca erro, nunca announce, nunca console (C3); a resposta ainda conta como
// sucesso de consulta (C3/C32).
function modelParseProgress(data) {
  const p = data && data.progress;
  if (!p || typeof p !== 'object') return null;
  const n = p.percent;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 100) return null;
  return n;
}

const chipModel = document.getElementById('chip-model');
const chipModelValue = chipModel.querySelector('.hud-chip-value');
const chipModelLive = document.getElementById('chip-model-live');
// Linha inline de erro (§3.2/§3.5): criada em app.js (precedente: drawer/hint)
// e inserida ENTRE .hud-chips e .hud-chart; visível só durante erro.
const hudModelLine = document.createElement('div');
hudModelLine.className = 'hud-model-line';
hudModelLine.hidden = true;
document.getElementById('hud-metrics').insertBefore(hudModelLine, document.getElementById('hud-chart'));

// ---- estado ----
let modelDisplayState = 'verificando'; // estado exibido no chip (§5.1)
let modelEngineState = null; // último estado de MOTOR válido via GET — reportes BE
// 'erro' NÃO atualizam esta variável (não são estado de processo); é a base do
// clique (§4.1: "último estado de motor confirmado pelo polling").
let modelEngineMsg = '';     // 'message' do reporte BE 'erro' vigente (§2.4.6)
let modelOverlay = null;     // { kind, line, message, preOp } — erro client-side (§2.4)
let modelPollTimer = null;   // ciclo de polling (5 s / 2 s)
let modelPollSeq = 0;        // sequência: descarta resposta velha de GET sobreposto
let modelOp = null;          // 'start' | 'stop' — operação ACEITA em curso neste browser
let modelOpTimer = null;     // timeout de segurança start 120 s / stop 10 s (§2.4.2–3)
let modelQueryFails = 0;     // falhas consecutivas de GET (§2.4.4)
let modelTickTimer = null;   // contador 1 s (somente start local; §3.3)
let modelIniciandoSince = 0; // instante do contador local (0 = sem contador)
let modelIniciandoSecs = 0;
let modelProgressPercent = null; // 'progress.percent' do GET durante 'iniciando' (null = sem percentual — C3)
let modelSuccessTimer = null; // timer de 10 s da linha de sucesso (§5.1/C6a)
let modelPopover = null;         // painel de confirmação de desligar (§3.4) ou null
// Handler de "clique fora fecha" = function modelPopoverOutside(e) no bloco do popover (§3.4).

// ---- announce para leitores de tela (§4.6) ----
// Live region polite FORA do chip: o contador por segundo NÃO entra aqui —
// só o rótulo do estado (e a linha de erro, uma única vez por ocorrência).
function modelAnnounce(text) {
  chipModelLive.textContent = text;
}

// ---- render do chip (data-state para QA, valor, tooltip, disabled, classes) ----
function modelRenderChip(state) {
  modelDisplayState = state;
  chipModel.dataset.state = state;
  let value = MODEL_VALUES[state];
  if (state === 'iniciando') {
    // §4.1 (agent_model_config): percent > contador local > texto simples.
    // Contador SOMENTE em start clicado no site (§3.3); percent escrito
    // direto no valor — NUNCA na live region (C2/C28).
    if (modelProgressPercent != null) value = 'Carregando… ' + modelProgressPercent + '%';
    else value = modelIniciandoSince ? 'Carregando… ' + modelIniciandoSecs + ' s' : 'Carregando…';
  }
  chipModelValue.textContent = value;
  if (state === 'erro') {
    const msg = modelOverlay ? modelOverlay.message : modelEngineMsg;
    chipModel.title = msg
      ? 'Qwen4 — erro. ' + msg + '. Clique para tentar novamente.'
      : 'Qwen4 — erro. Clique para tentar novamente.';
  } else {
    chipModel.title = MODEL_TOOLTIPS[state] || '';
  }
  // Desabilitado em verificando/iniciando/parando (§4.1 + §4.3 — atributo
  // `disabled` nativo: clique/Enter/Espaço não produzem efeito nenhum).
  chipModel.disabled = state === 'verificando' || state === 'iniciando' || state === 'parando';
  // Carregamento reusa o vocabulário HUD (— e contador pulsam via hud-pulse).
  chipModel.classList.toggle('hud-loading', state === 'verificando' || state === 'iniciando');
}

// Linha inline (§3.5 erro / §5.1 agent_model_config sucesso): visível só
// durante erro OU sucesso transitório; title carrega o texto completo (linha
// única com ellipsis — mensagem sem truncamento).
function modelShowLine(text) {
  modelSuccessClear(); // C6c: entrada em overlay de erro derruba a linha de sucesso
  hudModelLine.hidden = false;
  hudModelLine.textContent = text;
  hudModelLine.title = text;
}
function modelHideLine() {
  modelSuccessClear();
  hudModelLine.hidden = true;
  hudModelLine.textContent = '';
  hudModelLine.title = '';
}
// Linha de sucesso (§4.2 passo 4, §5.1): some por 10 s (C6a), mudança de
// estado (C6b — modelShowState) ou overlay de erro (C6c — modelShowLine/model
// HideLine); nunca reaparece sozinha (exigência C6).
function modelSuccessClear() {
  if (modelSuccessTimer) {
    clearTimeout(modelSuccessTimer);
    modelSuccessTimer = null;
  }
  hudModelLine.classList.remove('hud-model-line-success');
}
function modelShowSuccess() {
  modelSuccessClear();
  hudModelLine.hidden = false;
  hudModelLine.textContent = MODEL_LINE_SUCCESS;
  hudModelLine.title = MODEL_LINE_SUCCESS;
  hudModelLine.classList.add('hud-model-line-success');
  modelSuccessTimer = setTimeout(function () {
    modelSuccessTimer = null;
    modelHideLine();
  }, 10000);
}

// Transição para estado normal (offline/online/iniciando/parando): limpa a
// linha anterior; announce e linha de sucesso só em mudança REAL de estado
// (§4.6 + §5.1 agent_model_config). Polls repetidos do MESMO estado nunca
// redesenham a linha de sucesso (10 s — C6) nem reanunciam (C5/C10/C28).
function modelShowState(state) {
  const prev = modelDisplayState;
  const changed = prev !== state;
  // Sair de 'iniciando' mata o contador local e o percent (§3.3 + contrato
  // §1): um 'iniciando' posterior (ex.: start externo) recomeça limpo.
  if (changed && state !== 'iniciando' && prev === 'iniciando') {
    modelIniciandoSince = 0;
    modelIniciandoSecs = 0;
    modelProgressPercent = null;
  }
  if (changed) modelSuccessClear(); // C6b: mudança de estado derruba a linha de sucesso
  modelRenderChip(state);
  if (changed) modelHideLine();
  modelSyncTick();
  if (!changed) return;
  // Announce (§4.6 + §5.1): entrada em 'iniciando' = "carregando o modelo"
  // (substitui o antigo "iniciando", 1× — C10); 'iniciando'→'online' =
  // "pronto para usar" + linha de sucesso; transição direta para 'online'
  // sem 'iniciando' exibido mantém o announce vigente "Qwen4: online" (§5.1).
  if (state === 'iniciando') modelAnnounce(MODEL_LABEL + ': carregando o modelo');
  else if (state === 'online' && prev === 'iniciando') {
    modelAnnounce(MODEL_LABEL + ': pronto para usar');
    modelShowSuccess();
  } else modelAnnounce(MODEL_LABEL + ': ' + state);
}

// Transição para erro (overlay client-side §2.4.1–§2.4.4 ou BE §2.4.6):
// chip 'erro' + linha. Anunciada UMA única vez por ocorrência (na entrada —
// §3.5); repetições do mesmo estado não re-anunciam.
function modelEnterErro(overlay) {
  const prev = modelDisplayState;
  modelOverlay = overlay;
  modelIniciandoSince = 0; // operação resolvida: o contador local morre
  modelIniciandoSecs = 0;
  modelProgressPercent = null; // idem percent (§5.1): morre com o estado transitório
  modelRenderChip('erro');
  modelShowLine(overlay.line);
  modelSyncTick();
  if (prev !== 'erro') modelAnnounce(overlay.line.replace(/^⚠ /, ''));
}

// Contador 1 s: roda apenas com o chip exibindo 'iniciando' E contador local
// ativo. Escreve direto no valor — NUNCA na live region (§4.6).
function modelSyncTick() {
  if (modelDisplayState === 'iniciando' && modelIniciandoSince) {
    if (!modelTickTimer) modelTickTimer = setInterval(modelTimerTick, 1000);
    modelTimerTick();
  } else {
    clearInterval(modelTickTimer);
    modelTickTimer = null;
  }
}
function modelTimerTick() {
  if (modelDisplayState !== 'iniciando' || !modelIniciandoSince) return;
  modelIniciandoSecs = Math.max(0, Math.floor((Date.now() - modelIniciandoSince) / 1000));
  // §4.1 (agent_model_config): percent substitui o contador quando presente —
  // o tick NUNCA sobrescreve o valor escrito pelo render/poll nesse caso.
  if (modelProgressPercent == null) chipModelValue.textContent = 'Carregando… ' + modelIniciandoSecs + ' s';
}

// ---- polling GET /api/model (§2.5: 5 s / 2 s / imediato pós-ação) ----
function modelPollPace() {
  const transient = modelDisplayState === 'iniciando' || modelDisplayState === 'parando';
  return (transient || modelOverlay) ? MODEL_POLL_TRANSIENT_MS : MODEL_POLL_STABLE_MS;
}
function modelSchedulePoll() {
  clearTimeout(modelPollTimer);
  modelPollTimer = setTimeout(modelPoll, modelPollPace());
}
function modelPollImmediate() {
  clearTimeout(modelPollTimer);
  modelPoll();
}

async function modelPoll() {
  const seq = ++modelPollSeq;
  let data;
  try {
    const r = await fetch('/api/model', { cache: 'no-store' });
    if (!r.ok) throw new Error('non-2xx');
    data = await r.json();
  } catch {
    // falha de consulta (§2.4.4): rede, não-2xx (404 incluso) ou JSON inválido
    if (seq === modelPollSeq) handleModelQueryFail();
    modelSchedulePoll(); // responde-ou-falha: o ciclo nunca quebra
    return;
  }
  if (seq !== modelPollSeq) return; // resposta velha de GET sobreposto: descarta
  // (o GET mais recente, se houver, cuida do próprio reagendamento)
  handleModelQueryOk(data);
  modelSchedulePoll(); // ritmo recalculado DEPOIS do estado processado (§2.5)
}

function handleModelQueryOk(data) {
  // Payload malformado (critério 26): o chip permanece no último estado válido
  // e a resposta CONTA como falha de consulta (§2.4.4) — sem exceção lançada.
  // A limpeza da contagem só ocorre com payload VÁLIDO: 3 malformados
  // consecutivos precisam atingir o limite sem reset no meio (§2.4.4/crit. 26).
  if (!data || typeof data !== 'object' || typeof data.state !== 'string' || !MODEL_ENGINE_STATES.has(data.state)) {
    handleModelQueryFail();
    return;
  }
  modelQueryFails = 0; // sucesso limpa a contagem (§2.4.4)
  const state = data.state;
  if (state === 'erro') {
    // 'erro' vindo do BE (§2.4.6): chip 'erro' + linha "Erro no Qwen4 —
    // <message>." (genérica sem message). preOp null: o stickiness de §2.4.5
    // vale para overlays de operação client-side; o reporte BE limpa quando o
    // polling informar OUTRO estado (next poll com 'offline'/'online'/etc.
    // sai daqui e cai no ramo normal, que limpa preOp null). Resolve também a
    // operação em curso (clock de segurança morre — o BE reportou o desfecho).
    const msg = modelMsgClean(data.message); // F4: sem "." final duplicado na linha
    modelEngineMsg = msg;
    modelOp = null;
    modelOpTimerClear();
    modelEnterErro({
      kind: 'be-erro',
      message: msg,
      preOp: null,
      line: msg ? '⚠ Erro no Qwen4 — ' + msg + '.' : MODEL_LINE_BE_ERR_GENERIC,
    });
    return;
  }
  // Estado normal de MOTOR: atualiza a base do clique (§4.1).
  modelEngineState = state;
  modelEngineMsg = '';
  // Progresso (contrato agent_model_config §1 / spec §4.1): 'progress' só vale
  // durante 'iniciando'; nos demais estados é ignorado. Malformado ⇒ null =
  // sem percentual (C3) — sem exceção no console, sem announce, e a resposta
  // continua contando como sucesso de consulta (contagem já zerada acima).
  modelProgressPercent = state === 'iniciando' ? modelParseProgress(data) : null;
  // Sticky overlay (§2.4.5): motor informando o MESMO estado pré-operação
  // mantém o erro visível (falha de stop com modelo ainda online ⇒ continua
  // 'erro'); estado diferente — ou pré-operação desconhecida (falha de
  // consulta, §2.4.4) — limpa e restaura o estado real.
  if (modelOverlay) {
    const preOp = modelOverlay.preOp;
    if (preOp != null && state === preOp) return; // mantém o overlay (chip 'erro')
    modelOverlay = null;
  }
  // Operação resolvida: start confirmado online / stop confirmado offline.
  if (modelOp === 'start' && state === 'online') { modelOp = null; modelOpTimerClear(); }
  if (modelOp === 'stop' && state === 'offline') { modelOp = null; modelOpTimerClear(); }
  modelShowState(state);
}

function handleModelQueryFail() {
  modelQueryFails++;
  if (modelQueryFails < MODEL_QUERY_FAIL_MAX) return; // < 3 falhas: segue o ritmo
  modelQueryFails = 0; // o overlay genérico assume o ritmo de 2 s (§2.4.4)
  if (modelOverlay) return; // overlay já ativo: mantém o existente (não troca a linha)
  // preOp null ⇒ o próximo sucesso limpa e restaura o estado real (§2.4.4).
  modelEnterErro({ kind: 'query-fail', message: '', preOp: null, line: MODEL_LINE_QUERY_FAIL });
}

// ---- timeout de segurança das operações (clock local; §2.4.2–§2.4.3) ----
function modelOpTimerClear() {
  if (modelOpTimer) {
    clearTimeout(modelOpTimer);
    modelOpTimer = null;
  }
}

// ---- POST start/stop (§2.3: resposta ≤ 3 s; operação assíncrona) ----
// Retorna { ok, data } quando o HTTP respondeu; null em falha de rede.
async function modelPost(path) {
  try {
    const r = await fetch(path, { method: 'POST' });
    let data = null;
    try { data = await r.json(); } catch { data = null; }
    return { ok: r.ok, data };
  } catch {
    return null; // rede indisponível — também conta como falha de POST (§2.4.1)
  }
}
// Mensagem de erro como veio do BE (contrato §1: non-2xx sempre {error});
// '' quando ausente ⇒ linha genérica (§5.4). FE exibe sem truncar — apenas a
// terminação pontuada é normalizada na fonte (F4 ciclo 1: modelMsgClean).
function modelErrorMsg(res) {
  return res && res.data && typeof res.data.error === 'string' ? modelMsgClean(res.data.error) : '';
}

async function modelDoStart() {
  // Nova tentativa (§2.4.5a): overlay limpo no início da operação; clock de
  // segurança e contagem de consultas falhas zerados.
  modelOverlay = null;
  modelOp = null;
  modelOpTimerClear();
  modelQueryFails = 0;
  // Pré-operação lembrada p/ sticky (§2.4.1/§2.4.5): estado de motor agora.
  const preOp = modelEngineState;
  // Otimista 'iniciando' (§4.1/§4.3): contador local a partir de 0 (§3.3);
  // percent ainda não chegou (virá no poll — §4.2 passo 2 da nova spec).
  modelIniciandoSince = Date.now();
  modelIniciandoSecs = 0;
  modelProgressPercent = null;
  modelShowState('iniciando');
  const res = await modelPost('/api/model/start');
  if (!res || !res.ok) {
    // Falha de POST (§2.4.1): chip 'erro' + linha com a mensagem como veio
    // (genérica sem mensagem — §5.4). Sticky contra a pré-operação (§2.4.5):
    // polling repetindo 'offline' mantém o erro; estado diferente limpa.
    const msg = modelErrorMsg(res);
    modelEnterErro({
      kind: 'start-fail',
      message: msg,
      preOp,
      line: msg ? '⚠ Falha ao ligar o Qwen4 — ' + msg + '.' : MODEL_LINE_FAIL_START_GENERIC,
    });
    modelSchedulePoll(); // overlay ativo ⇒ ritmo de 2 s (§2.5)
    return;
  }
  // Aceita (≤ 3 s): polling imediato (§2.5) + timeout de segurança de 120 s
  // (§2.4.2 — o load real leva ~25–60 s; o FE nunca segura a request).
  modelOp = 'start';
  modelOpTimerClear();
  modelOpTimer = setTimeout(modelStartTimeout, MODEL_START_TIMEOUT_MS);
  modelPollImmediate();
}

// Timeout de start (§2.4.2): aceito, mas 120 s sem confirmação ⇒ 'erro' +
// linha. Pré-operação = estado de motor NO INSTANTE do disparo: polling
// repetindo o mesmo mantém o sticky (§2.4.5); 'online' posterior limpa e o
// chip recupera sozinho (crit. 14). O polling continua durante o overlay.
function modelStartTimeout() {
  modelOpTimer = null;
  if (modelOp !== 'start') return; // operação resolvida no meio do caminho
  modelOp = null;
  modelEnterErro({
    kind: 'start-timeout',
    message: '',
    preOp: modelEngineState,
    line: MODEL_LINE_START_TIMEOUT,
  });
  modelSchedulePoll(); // overlay ativo ⇒ ritmo de 2 s
}

async function modelDoStop() {
  modelOverlay = null;
  modelOp = null;
  modelOpTimerClear();
  modelQueryFails = 0;
  const preOp = modelEngineState;
  // Otimista 'parando…' (§4.2.2): transiente < 2 s no caso real.
  modelShowState('parando');
  const res = await modelPost('/api/model/stop');
  if (!res || !res.ok) {
    // Falha de POST (§2.4.1). O modelo pode continuar online (§4.5): sticky
    // contra a pré-operação mantém o erro visível (crit. 15 — o clique
    // seguinte reabre a confirmação, pois o motor segue 'online'); o BE, com
    // probe online, devolve 'online' (contrato §2) e o sticky preserva.
    const msg = modelErrorMsg(res);
    modelEnterErro({
      kind: 'stop-fail',
      message: msg,
      preOp,
      line: msg ? '⚠ Falha ao desligar o Qwen4 — ' + msg + '.' : MODEL_LINE_FAIL_STOP_GENERIC,
    });
    modelSchedulePoll();
    return;
  }
  // Aceita: polling imediato + timeout de segurança de 10 s (§2.4.3).
  modelOp = 'stop';
  modelOpTimerClear();
  modelOpTimer = setTimeout(modelStopTimeout, MODEL_STOP_TIMEOUT_MS);
  modelPollImmediate();
}

// Timeout de stop (§2.4.3): aceito, mas 10 s sem confirmar 'offline' ⇒ 'erro'
// + linha. Mesma lógica de pré-operação do start (instante do disparo).
function modelStopTimeout() {
  modelOpTimer = null;
  if (modelOp !== 'stop') return;
  modelOp = null;
  modelEnterErro({
    kind: 'stop-timeout',
    message: '',
    preOp: modelEngineState,
    line: MODEL_LINE_STOP_TIMEOUT,
  });
  modelSchedulePoll();
}

// ---- clique no chip (§4.1): semântica pelo ÚLTIMO ESTADO DE MOTOR
// confirmado pelo polling — nunca pelo overlay client-side ----
function modelOnChipClick() {
  // Popover aberto ⇒ clique no chip fecha (toggle §4.2.4/crit. 11), sem POST.
  if (modelPopover) {
    modelClosePopover();
    return;
  }
  switch (modelDisplayState) {
    case 'verificando':
    case 'iniciando':
    case 'parando':
      return; // desabilitado (§4.3); guarda defensiva (Enter/Espaço/2º clique)
    case 'offline':
      modelDoStart(); // ação inofensiva: 1 clique ⇒ POST start, sem confirmação
      return;
    case 'online':
      modelOpenPopover(); // ação destrutiva: só com confirmação prévia (§4.2)
      return;
    case 'erro':
      // §4.1/§4.5: o que define a tentativa é o estado de motor pré-erro.
      if (modelEngineState === 'offline') modelDoStart(); // nova tentativa de start
      else if (modelEngineState === 'online') modelOpenPopover(); // reabre a confirmação
      else modelPollImmediate(); // motor desconhecido/transiente: tenta consultar de novo
      return;
  }
}
// <button> nativo: Enter/Espaço disparam 'click' com a mesma semântica (§4.6).
chipModel.addEventListener('click', modelOnChipClick);

// ---- popover de confirmação de desligar (§3.4, D1a) ----
// Criado em app.js (precedente: drawer/hint) e apensado ao body;
// position:fixed ancorado abaixo do chip com clamp na viewport; z-index 1200
// > drawer (1000) — confirmação bloqueante. Sobrepor chips/gráfico É por
// design (overlay flutuante — F2 ciclo 1, ver handoff). Fecha por: Cancelar,
// clique fora,
// Esc (handler global do drawer — §4.6/crit. 22) ou "Desligar" confirmado.
function modelBuildPopover() {
  const pop = document.createElement('div');
  pop.className = 'hud-popover';
  pop.id = 'hud-model-popover';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-modal', 'false');
  pop.setAttribute('aria-label', 'Confirmar desligamento do Qwen4');
  pop.hidden = true;

  const title = document.createElement('div');
  title.className = 'hud-popover-title';
  title.textContent = 'Desligar o Qwen4?'; // §5.3 exato

  const text = document.createElement('div');
  text.className = 'hud-popover-text';
  text.textContent = 'As sessões dos agentes em andamento serão interrompidas — o modelo alimenta as sessões do opencode. Você poderá ligá-lo de novo a qualquer momento.'; // §5.3 exato

  const actions = document.createElement('div');
  actions.className = 'hud-popover-actions';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'hud-popover-btn';
  cancelBtn.textContent = 'Cancelar'; // §5.3 exato
  const stopBtn = document.createElement('button');
  stopBtn.type = 'button';
  stopBtn.className = 'hud-popover-btn hud-popover-btn-danger';
  stopBtn.textContent = 'Desligar'; // §5.3 exato
  actions.append(cancelBtn, stopBtn);
  pop.append(title, text, actions);
  document.body.appendChild(pop);

  // A11y (§3.4/§4.6/crit. 21): Tab circula entre os 2 botões (os únicos
  // focáveis do painel); foco inicial em "Cancelar" (default seguro — Enter
  // não desliga por acidente).
  pop.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    e.preventDefault();
    (document.activeElement === cancelBtn ? stopBtn : cancelBtn).focus();
  });
  cancelBtn.addEventListener('click', () => modelClosePopover()); // §4.2.3: nenhum POST
  stopBtn.addEventListener('click', () => {
    modelClosePopover(); // fecha primeiro: foco volta ao chip (§3.4)
    modelDoStop(); // §4.2.2: POST stop + optimista 'parando…'
  });
  return { pop, cancelBtn, stopBtn };
}

// Clique fora fecha (§3.4/§4.2.3/crit. 10): o chip fica EXCLUÍDO — clique no
// chip com popover aberto é toggle (§4.2.4/crit. 11), tratado pelo handler de
// clique dele; "▾"/abrir o gráfico fecha o popover como "fora" (§4.7).
function modelPopoverOutside(e) {
  if (!modelPopover) return;
  if (modelPopover.pop.contains(e.target) || chipModel.contains(e.target)) return;
  // C10 (ciclo 1): o default do mousedown sobre alvo não-focável move o foco
  // (para o body) DEPOIS do handler — sobrescrevia o focus() no chip. O
  // preventDefault bloqueia esse default; o popover fecha e o foco volta ao
  // chip (§4.2.3). O comportamento externo não depende do default de mousedown;
  // os caminhos Cancelar (interno) e Esc não passam por este handler.
  e.preventDefault();
  modelClosePopover();
}

// Âncora abaixo do chip, alinhado à esquerda dele; estourando à direita, alinha
// a borda direita do painel a 8px da borda da viewport (§3.4/crit. 27); sem
// espaço abaixo, inverte para cima. position:fixed é recalculada em
// scroll/resize enquanto aberto (o chip acompanha o layout da página).
function modelPositionPopover() {
  if (!modelPopover || modelPopover.pop.hidden) return;
  const pop = modelPopover.pop;
  pop.style.visibility = 'hidden'; // mede sem flash na posição antiga
  const r = chipModel.getBoundingClientRect();
  const w = pop.offsetWidth;
  const h = pop.offsetHeight;
  let left = r.left;
  if (left + w > window.innerWidth - 8) left = window.innerWidth - 8 - w; // clamp direita
  left = Math.max(8, left);
  let top = r.bottom + 6;
  if (top + h > window.innerHeight - 8) top = r.top - h - 6; // inverte para cima
  top = Math.max(8, top);
  pop.style.left = left + 'px';
  pop.style.top = top + 'px';
  pop.style.visibility = '';
}

function modelOpenPopover() {
  if (modelPopover) return; // já aberto (o toggle é tratado pelo clique do chip)
  modelPopover = modelBuildPopover();
  modelPopover.pop.hidden = false;
  modelPositionPopover();
  document.addEventListener('mousedown', modelPopoverOutside);
  window.addEventListener('resize', modelPositionPopover);
  window.addEventListener('scroll', modelPositionPopover, true);
  modelPopover.cancelBtn.focus(); // §4.2.1/crit. 8: foco inicial em "Cancelar"
}

function modelClosePopover() {
  if (!modelPopover) return;
  document.removeEventListener('mousedown', modelPopoverOutside);
  window.removeEventListener('resize', modelPositionPopover);
  window.removeEventListener('scroll', modelPositionPopover, true);
  // F1 (ciclo 1): o nó SAI DO DOM no fechamento (antes só escondia — reabrir
  // acumulava cópias de #hud-model-popover, id duplicado; QA viu 2 nós).
  // Ciclo build-on-open / remove-on-close ⇒ no máximo 1 nó, zero ids duplicados.
  modelPopover.pop.remove();
  modelPopover = null;
  chipModel.focus(); // §3.4/§4.2.3: ao fechar, por qualquer motivo, foco volta ao chip
}

// ---- boot: 'verificando' até a 1ª resposta do GET (§2.5: imediato) ----
// O index.html já renderiza o estado inicial (data-state="verificando", valor
// "—", title e disabled); o render sincroniza tooltip/classes/contador.
modelRenderChip('verificando');
modelPollImmediate();

// ==================== Modo de configuração dos modelos (demanda agent_model_config — Feature B) ====================
// Entrada `#btn-model-config` (⚙️ Modelos, imediatamente depois do chip Qwen4 —
// §3.2) abre um painel build-on-open / remove-on-close (lição F1) ancorado
// ABAIXO da entrada, com o MESMO algoritmo de clamp/inversão do popover de
// desligar (§3.3). Linhas de agente com <select> nativo: 1ª option
// `(padrão — <globalModel>)` (selecionar = limpar override), optgroups por
// provider com `basalt (local)` primeiro (§3.3). Staging local + UMA escrita
// no "Salvar" (D5a/§4.4): PUT só com as entradas staged (contrato §3 — "FE
// envia SOMENTE os staged; BE aceita subconjunto"); 200 {ok:true} SEM echo
// ⇒ refaz o GET (§4.3.5/B2). Nada é cacheado no FE: cada abrir refaz o GET
// (§4.3.7). Textos: §5.2/§5.3 (fonte única — não alterar).
const MC_TITLE = 'Modelos dos agentes';
const MC_RESTART_NOTE = '⚠ As alterações só valem após reiniciar o opencode — o site não reinicia o opencode.';
const MC_STATUS_LOADING = 'Carregando configuração e modelos…';
const MC_STATUS_SAVING = 'Salvando configuração…';
const MC_STATUS_SUCCESS = '✓ Configuração salva. Reinicie o opencode para aplicar.';
const MC_SAVE = 'Salvar';
const MC_SAVING = 'Salvando…';
const MC_CANCEL = 'Cancelar';
const MC_RETRY = 'Tentar de novo';
const MC_BAR_TEXT = 'Descartar as alterações não salvas?';
const MC_KEEP = 'Manter';
const MC_DISCARD = 'Descartar';
const MC_ERR_LIST_WITH = '⚠ Não foi possível listar os modelos do opencode — ';
const MC_ERR_LIST_GENERIC = '⚠ Não foi possível listar os modelos do opencode.';
const MC_ERR_CONFIG_WITH = '⚠ Não foi possível ler a configuração de modelos — ';
const MC_ERR_CONFIG_GENERIC = '⚠ Não foi possível ler a configuração de modelos.';
const MC_ERR_SAVE_WITH = '⚠ Falha ao salvar — ';
const MC_ERR_SAVE_GENERIC = '⚠ Falha ao salvar — tente novamente.';
const MC_DEFAULT_PREFIX = '(padrão — ';
// Mesmo shape do BE (server.js MODEL_ID_RE): provider/model em minúsculas.
const MC_MODEL_ID_RE = /^[a-z0-9-]+\/[a-z0-9._-]+$/;
const MC_GET_TIMEOUT_MS = 12000; // pior caso BE ~8-10 s (contrato §2) + margem
const MC_PUT_TIMEOUT_MS = 15000; // §2.2 B2 — o FE espera até ~15 s o PUT

// ---- estado ----
let mcPanel = null;         // referências do painel aberto, ou null (fechado)
let mcState = 'carregando'; // carregando | pronto | erro-lista | erro-config
let mcSaving = false;       // PUT em voo (§4.3.4)
let mcGetRefresh = false;   // retry da próxima carga usa ?refresh=1 (só erro-lista — contrato §6/D7a)
let mcGetErrorMessage = ''; // message do BE do estado de erro vigente ('' = genérico)
let mcGlobalModel = '';     // "model" global do jsonc (compõe a 1ª option)
let mcRows = [];            // [{ id, select }] na ordem do GET (já alfabética por defIds)
let mcBaseline = new Map(); // id → valor EFETIVO persistido (null ou id completo)
let mcStaged = new Map();   // id → seleção atual da UI (local até o "Salvar")
let mcGetSeq = 0;           // descarta resposta velha de GET (retry/reabertura)
let mcSaveErrorMessage = null; // save: null sem falha; '' genérica; string = message do BE
let mcSaveSuccess = false;     // ✓ Configuração salva — até o próximo change/reabertura

const mcEntryBtn = document.getElementById('btn-model-config');

// Nome de exibição/emoji: mesma fonte dos cards (agent-defs.js NAME_OVERRIDES/
// EMOJIS aplicados pelo BE nos auto-agentes — server.js syncAutoAgents). O
// match usa `defId` PRIMEIRO: o card auto tem `id` gerado (UUID) e `defId` =
// id da def; `id` só casa como fallback. Ausente na lista ⇒ prettify do id
// (mesma regra do nameFor: palavra ≤2 letras só-letras vai para MAIÚSCULA)
// + 🤖 genérico (defensivo — o contrato garante os 7, mas C32 exige robustez).
function mcFindAgent(id) {
  return list.find((a) => a && a.defId === id) || list.find((a) => a && a.id === id) || null;
}
function mcNameFor(id) {
  const a = mcFindAgent(id);
  if (a && typeof a.name === 'string' && a.name.trim()) return a.name.trim();
  return String(id)
    .split(/[-_]/)
    .filter(Boolean)
    .map((w) => (/^[a-zA-Z]{1,2}$/.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ');
}
function mcEmojiFor(id) {
  const a = mcFindAgent(id);
  return a && typeof a.emoji === 'string' && a.emoji ? a.emoji : '🤖';
}

// Validação defensiva do payload (C32 — sem exceção não tratada): qualquer
// campo fora do shape do contrato ⇒ falha. globalModel ausente/null/vazio ⇒
// config malformada (a option `(padrão…)` não tem como compor o rótulo — edge
// documentado no handoff). `model` null/ausente/vazio ⇒ override limpo (null).
function mcParseConfig(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false };
  const gm = data.globalModel;
  if (typeof gm !== 'string' || !gm.trim()) return { ok: false };
  if (!Array.isArray(data.agents)) return { ok: false };
  const agents = [];
  for (const a of data.agents) {
    if (!a || typeof a !== 'object' || Array.isArray(a)) return { ok: false };
    if (typeof a.id !== 'string' || !a.id) return { ok: false };
    const m = a.model;
    if (m !== null && m !== undefined && typeof m !== 'string') return { ok: false };
    agents.push({ id: a.id, model: typeof m === 'string' && m.trim() ? m.trim() : null });
  }
  return { ok: true, globalModel: gm.trim(), agents };
}
// Metade "lista": items array de strings no shape do regex ⇒ ok (vazios são
// descartados item a item — 96 options com um inválido não derrubam o painel,
// C32); não-array ou sem nenhum válido ⇒ falha (C19 "saída vazia" também é
// erro); message do BE quando string (§5.3 linha 1), senão genérica (C19).
function mcParseModels(data) {
  const models = data && data.models;
  if (!models || typeof models !== 'object' || Array.isArray(models)) return { ok: false, message: '' };
  if (Array.isArray(models.items)) {
    const clean = models.items.filter((x) => typeof x === 'string' && MC_MODEL_ID_RE.test(x.trim()));
    if (!clean.length) return { ok: false, message: '' };
    return { ok: true, items: clean };
  }
  const err = typeof models.error === 'string' ? modelMsgClean(models.error) : '';
  return { ok: false, message: err };
}

// Agrupamento por provider (§3.3): `basalt (local)` PRIMEIRO, demais em ordem
// alfabética; dentro do grupo, a ordem da CLI. Label da option = segmento após
// a barra; value = id completo.
function mcBuildGroups(items) {
  const byProvider = new Map();
  for (const raw of items) {
    const t = raw.trim();
    const slash = t.indexOf('/');
    const provider = t.slice(0, slash);
    if (!byProvider.has(provider)) byProvider.set(provider, []);
    byProvider.get(provider).push({ value: t, label: t.slice(slash + 1) });
  }
  const providers = Array.from(byProvider.keys()).sort((a, b) => {
    if (a === 'basalt' && b !== 'basalt') return -1;
    if (b === 'basalt' && a !== 'basalt') return 1;
    return a.localeCompare(b);
  });
  return providers.map((prov) => ({ label: prov === 'basalt' ? 'basalt (local)' : prov, items: byProvider.get(prov) }));
}

// Dirty = algum staged ≠ baseline (§4.4.3). O PUT leva SOMENTE as diferenças
// (contrato §3 "SOMENTE os staged" + C15 "contendo SOMENTE os staged"; BE
// aceita subconjunto — merge cirúrgico por id). `null` ⇒ limpar override (§3).
// Guard defensivo: staged vazio (0 mudanças) ⇒ PUT {} evitado no chamador.
function mcDirty() {
  for (const entry of mcStaged) {
    if (entry[1] !== mcBaseline.get(entry[0])) return true;
  }
  return false;
}
function mcStagedChanges() {
  const out = {};
  for (const entry of mcStaged) {
    if (entry[1] !== mcBaseline.get(entry[0])) {
      // QA ciclo 1 (C16): a option "(padrão — …)" tem value '' no select; no
      // corpo do PUT, '' significa LIMPAR override ⇒ converte para null
      // (contrato §3: null apaga a chave `model` no jsonc). Dirty, baseline e
      // re-render seguem com '' — a conversão acontece só aqui, na fronteira
      // de rede (a UI não muda).
      out[entry[0]] = entry[1] === '' ? null : entry[1];
    }
  }
  return out;
}

// ---- construção do painel (build-on-open — lição F1) ----
function mcBuildPanel() {
  const root = document.createElement('div');
  root.className = 'hud-popover hud-model-config-panel';
  root.id = 'hud-model-config-panel'; // mira estática do aria-controls da entry
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'false'); // não bloqueia o site (§3.3)
  root.setAttribute('aria-labelledby', 'mc-panel-title');
  root.tabIndex = -1; // foco inicial do container (§4.4.1)

  const title = document.createElement('div');
  title.className = 'hud-popover-title mc-title';
  title.id = 'mc-panel-title';
  title.textContent = MC_TITLE; // §5.2

  const note = document.createElement('div');
  note.className = 'mc-note';
  note.textContent = MC_RESTART_NOTE; // §5.2 — sempre visível, tom warning

  const body = document.createElement('div');
  body.className = 'mc-body';
  const rowsEl = document.createElement('div');
  rowsEl.className = 'mc-rows';
  const status = document.createElement('div');
  status.className = 'mc-status';
  status.setAttribute('role', 'status'); // §3.3/§4.5 — anúncio polite
  status.setAttribute('aria-live', 'polite');
  status.setAttribute('aria-atomic', 'true');
  const retryWrap = document.createElement('div');
  retryWrap.className = 'mc-retry-wrap';
  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'hud-popover-btn mc-retry';
  retryBtn.textContent = MC_RETRY; // §5.2
  retryWrap.appendChild(retryBtn);
  retryWrap.hidden = true;
  body.append(rowsEl, status, retryWrap);

  const footer = document.createElement('div');
  footer.className = 'hud-popover-actions mc-footer';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'hud-popover-btn';
  cancelBtn.textContent = MC_CANCEL; // §5.2
  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'hud-popover-btn hud-popover-btn-save';
  saveBtn.textContent = MC_SAVE; // §5.2
  footer.append(cancelBtn, saveBtn);

  root.append(title, note, body, footer);
  document.body.appendChild(root); // position:fixed (CSS) — fora do fluxo do chip

  const mc = { root, rowsEl, status, retryWrap, retryBtn, footer, cancelBtn, saveBtn, bar: null };
  cancelBtn.addEventListener('click', () => mcRequestClose());
  saveBtn.addEventListener('click', () => mcDoSave());
  retryBtn.addEventListener('click', () => {
    // Refaz o GET (§4.3.3): erro-lista força lista fresca (?refresh=1 —
    // contrato §6/D7a); erro-config refaz simples (a config é o que falhou).
    mcLoad(mcGetRefresh);
  });
  root.addEventListener('keydown', mcOnKeydown); // trap de Tab (C27)
  return mc;
}

// ---- render único por estado (§4.3) ----
function mcRender() {
  if (!mcPanel) return;
  const p = mcPanel;
  const loading = mcState === 'carregando';
  const erro = mcState === 'erro-lista' || mcState === 'erro-config';
  const saving = mcSaving;
  const dirty = mcDirty();

  // Linhas de agente: só em pronto/salvando (§4.3.1 ocultos no carregando;
  // §4.3.3 sem linhas nos erros — sem lista não há options válidas).
  p.rowsEl.hidden = loading || erro;
  for (const row of mcRows) row.select.disabled = saving;

  // Linha de status (role=status polite): texto único do ciclo de vida —
  // carregando / salvando / sucesso / falha (§3.3, §4.3.4–6, §5.3). Em pronto
  // fica vazia e oculta (não há texto de "pronto" na §5.2). Texto idêntico
  // não é reescrito ⇒ não reanuncia (C28).
  let statusText = '';
  let pulse = false;
  if (saving) statusText = MC_STATUS_SAVING;
  else if (loading) { statusText = MC_STATUS_LOADING; pulse = true; }
  else if (erro) {
    statusText = mcState === 'erro-lista'
      ? (mcGetErrorMessage ? MC_ERR_LIST_WITH + mcGetErrorMessage + '.' : MC_ERR_LIST_GENERIC)
      : (mcGetErrorMessage ? MC_ERR_CONFIG_WITH + mcGetErrorMessage + '.' : MC_ERR_CONFIG_GENERIC);
  }
  else if (mcSaveErrorMessage !== null) {
    statusText = mcSaveErrorMessage === '' ? MC_ERR_SAVE_GENERIC : MC_ERR_SAVE_WITH + mcSaveErrorMessage + '.';
  }
  else if (mcSaveSuccess) statusText = MC_STATUS_SUCCESS; // §4.3.5: ✓ até o próximo change/abrir
  if (p.status.textContent !== statusText) p.status.textContent = statusText;
  p.status.hidden = !statusText;
  p.status.classList.toggle('mc-status-pulse', pulse);
  // Tom de erro/sucesso na MESMA região role=status (§3.3): classes espelham o
  // texto vigente — erro ⚠ (--error), sucesso ✓ (--working).
  p.status.classList.toggle('mc-status-error', erro || mcSaveErrorMessage !== null);
  p.status.classList.toggle('mc-status-success', mcSaveSuccess && !saving);

  // Retry: visível apenas nos estados de erro (§4.3.3 — corpo = linha ⚠ + botão).
  p.retryWrap.hidden = !erro;

  // Rodapé: Cancelar habilitado fora de carregando/salvando; Save só com dirty
  // e sem PUT em voo (C14; §4.3.4 "Salvando…"). Rede de segurança de foco
  // (§4.5 — o foco nunca cai no body): elementos que o render desabilitou/
  // escondeu ⇒ volta ao container (root é position:fixed ⇒ offsetParent null,
  // excluído da checagem).
  const af = document.activeElement;
  if (af && af !== p.root && (af === document.body || !document.contains(af) || af.disabled || (p.root.contains(af) && af.offsetParent === null))) {
    p.root.focus(); // foco no body, elemento detachmentado (rebuild de linhas)
    // ou desabilitado/escondido pelo render ⇒ volta ao container (§4.5).
  }
  p.cancelBtn.disabled = loading || saving;
  p.saveBtn.disabled = saving || !dirty;
  p.saveBtn.textContent = saving ? MC_SAVING : MC_SAVE; // §5.2 (em voo: "Salvando…")
  mcPositionPanel(); // altura muda por estado (linhas/rodapé/barra) — mantém a âncora
}

// Âncora ABAIXO da entrada, alinhado à esquerda; MESMO algoritmo do popover
// (§3.3): estourando à direita alinha a borda direita a 8px da viewport; sem
// espaço abaixo inverte para cima. position:fixed recalculada em scroll/resize
// enquanto aberto (a entrada acompanha o layout da página).
function mcPositionPanel() {
  if (!mcPanel) return;
  const root = mcPanel.root;
  root.style.visibility = 'hidden'; // mede sem flash na posição antiga
  const r = mcEntryBtn.getBoundingClientRect();
  const w = root.offsetWidth;
  const h = root.offsetHeight;
  let left = r.left;
  if (left + w > window.innerWidth - 8) left = window.innerWidth - 8 - w; // clamp direita
  left = Math.max(8, left);
  let top = r.bottom + 6;
  if (top + h > window.innerHeight - 8) top = r.top - h - 6; // inverte para cima
  top = Math.max(8, top);
  root.style.left = left + 'px';
  root.style.top = top + 'px';
  root.style.visibility = '';
}

// ---- trap de Tab (C27): circula DENTRO do painel ----
// Ciclo literal da spec: selects (habilitados) → Cancelar → Salvar (habilitado)
// → wrap; Shift+Tab reverso. Sem focáveis (carregando/salvando: ocultos/
// desabilitados) o Tab mantém o foco no container. Com a barra de descarte
// visível: selects → Manter → Descartar. O container (tabindex -1) recebe o
// foco inicial e o de volta após as operações — fora do ciclo. Setas/type-ahead
// dos <select> são NATIVOS (só Tab é interceptado, §4.5).
function mcFocusableNodes() {
  const p = mcPanel;
  if (!p) return [];
  if (p.bar) {
    const nodes = [];
    if (!p.rowsEl.hidden) for (const row of mcRows) if (!row.select.disabled) nodes.push(row.select);
    nodes.push(p.bar.keep, p.bar.discard);
    return nodes;
  }
  if (mcState === 'pronto' && !mcSaving) {
    const nodes = [];
    for (const row of mcRows) if (!row.select.disabled) nodes.push(row.select);
    nodes.push(p.cancelBtn); // no estado de erro só Cancelar continua acessível
    if (!p.saveBtn.disabled) nodes.push(p.saveBtn); // Salvar sai do ciclo quando desabilitado (C14)
    return nodes;
  }
  if (mcState === 'erro-lista' || mcState === 'erro-config') return [p.retryBtn, p.cancelBtn];
  return []; // carregando / salvando ⇒ Tab mantém o foco no container
}
function mcOnKeydown(e) {
  if (e.key !== 'Tab') return;
  const nodes = mcFocusableNodes();
  const idx = nodes.indexOf(document.activeElement);
  e.preventDefault(); // o foco SEMPRE fica dentro do painel (§4.5)
  if (idx === -1) { // container/body: entra pelo 1º focável do ciclo
    if (nodes.length) nodes[0].focus();
    else mcPanel.root.focus();
    return;
  }
  if (!nodes.length) { mcPanel.root.focus(); return; }
  const next = e.shiftKey ? (idx - 1 + nodes.length) % nodes.length : (idx + 1) % nodes.length;
  nodes[next].focus();
}

// ---- barra de confirmação de descarte (§4.4 — substitui o rodapé) ----
function mcShowDiscardBar() {
  const p = mcPanel;
  if (!p || p.bar) return;
  const bar = document.createElement('div');
  bar.className = 'hud-popover-actions mc-bar';
  const text = document.createElement('span');
  text.className = 'mc-bar-text';
  text.textContent = MC_BAR_TEXT; // §5.2 literal
  const keep = document.createElement('button');
  keep.type = 'button';
  keep.className = 'hud-popover-btn';
  keep.textContent = MC_KEEP; // §5.2
  const discard = document.createElement('button');
  discard.type = 'button';
  discard.className = 'hud-popover-btn hud-popover-btn-danger';
  discard.textContent = MC_DISCARD; // §5.2
  keep.addEventListener('click', () => mcKeepChanges());
  discard.addEventListener('click', () => mcDiscardChanges());
  bar.append(text, keep, discard);
  p.root.appendChild(bar);
  p.bar = { el: bar, keep, discard };
  p.footer.hidden = true; // a barra SUBSTITUI o rodapé enquanto visível
  keep.focus(); // foco em "Manter" (default seguro — Enter não descarta)
}
function mcHideDiscardBar() {
  const p = mcPanel;
  if (!p || !p.bar) return;
  p.bar.el.remove();
  p.bar = null;
  p.footer.hidden = false;
}
// "Manter" (§4.5): barra sai, staged é PRESERVADO, foco volta ao container.
function mcKeepChanges() {
  if (!mcPanel || !mcPanel.bar) return;
  mcHideDiscardBar();
  mcPanel.root.focus();
}
// "Descartar" (C21): staging limpo (seleções voltam ao persistido), painel
// fecha, foco volta à entrada; reabrir mostra os valores salvos (§4.4).
function mcDiscardChanges() {
  if (!mcPanel || !mcPanel.bar) return;
  mcHideDiscardBar();
  for (const row of mcRows) row.select.value = mcBaseline.get(row.id) === null ? '' : mcBaseline.get(row.id);
  mcStaged.clear();
  mcRender(); // Salvar desabilita (limpo) antes do nó sair
  mcClosePanel(); // foco volta à entrada
}

// ---- fechar/toggle (§4.4) ----
// Esc/outside/Cancelar com: PUT em voo ⇒ ignorado (§4.3.4, painel travado);
// barra visível ⇒ "Manter" (§4.5 — nunca descarta sem clique explícito);
// staged ≠ persistido ⇒ pede confirmação (barra); limpo ⇒ fecha direto.
function mcRequestClose() {
  if (!mcPanel) return;
  if (mcSaving) return;
  if (mcPanel.bar) { mcKeepChanges(); return; }
  if (!mcDirty()) { mcClosePanel(); return; }
  mcShowDiscardBar();
}

// Clique fora fecha (§4.4, crit. 10 — padrão do popover, C10): a entrada fica
// EXCLUÍDA (toggle próprio); `#chip-model` NÃO é excluído: com o painel aberto
// é "fora" (fecha com regra dirty) e o clique do chip segue a semântica dele.
function mcPanelOutside(e) {
  if (!mcPanel) return;
  if (mcPanel.root.contains(e.target) || mcEntryBtn.contains(e.target)) return;
  // C10 (ciclo 1): o default do mousedown move o foco (para o body) DEPOIS do
  // handler; o preventDefault bloqueia isso. O click do alvo externo acontece
  // normalmente (preventDefault no mousedown não cancela o click).
  e.preventDefault();
  mcRequestClose();
}

function mcOpenPanel() {
  if (mcPanel) return; // já aberto — toggle tratado pelo clique da entrada
  // Estado zero por abertura (§4.3.7 — cada abrir refaz o GET; nada de cache):
  mcState = 'carregando';
  mcSaving = false;
  mcGetRefresh = false;
  mcGetErrorMessage = '';
  mcGlobalModel = '';
  mcRows = [];
  mcBaseline = new Map();
  mcStaged = new Map();
  mcGetSeq++;
  mcPanel = mcBuildPanel();
  mcPositionPanel();
  mcRender(); // skeleton 'carregando' (linhas ocultas, status pulsando)
  document.addEventListener('mousedown', mcPanelOutside);
  window.addEventListener('resize', mcPositionPanel);
  window.addEventListener('scroll', mcPositionPanel, true);
  mcPanel.root.focus(); // §4.4.1: foco inicial no container (tabindex -1)
  mcEntryBtn.setAttribute('aria-expanded', 'true');
  mcLoad(false);
}

function mcClosePanel() {
  if (!mcPanel) return;
  document.removeEventListener('mousedown', mcPanelOutside);
  window.removeEventListener('resize', mcPositionPanel);
  window.removeEventListener('scroll', mcPositionPanel, true);
  mcGetSeq++; // GET em voo vira órfão — resposta tardia não toca estado nenhum
  mcPanel.root.remove(); // F1 (ciclo 1): node SAI DO DOM — nunca 2 nós/ids duplicados
  mcPanel = null;
  mcEntryBtn.setAttribute('aria-expanded', 'false');
  mcEntryBtn.focus(); // por qualquer motivo, o foco volta à entry (§4.4)
}

// Toggle da entrada: com painel aberto, o clique segue a regra de fechamento
// (dirty ⇒ barra), limpo ⇒ fecha (C21) — nunca fecha o drawer junto (C22).
mcEntryBtn.addEventListener('click', () => {
  if (mcPanel) mcRequestClose();
  else mcOpenPanel();
});

// ---- carga (§4.3.1/§4.3.2) ----
// Um GET ao abrir o painel (sem cache no FE — §4.3.7); retry refaz. Resposta
// só é aplicada se pertencer à abertura vigente (seq) — fechamento/reabertura
// descartam resposta órfã. Falha da metade config (ou payload malformado,
// C32) ⇒ erro-config; falha da metade lista ⇒ erro-lista com a message do BE
// quando houver (§5.3 linha 1), genérica senão (C19). Rede/timeout sem
// resposta ⇒ erro-config genérico (não dá para afirmar qual metade falhou).
function mcLoad(withRefresh) {
  if (!mcPanel) return;
  mcSaveErrorMessage = null; // novo ciclo de carga: status de save antigos saem
  mcSaveSuccess = false;
  mcState = 'carregando';
  mcGetErrorMessage = '';
  mcRender(); // skeleton: linhas ocultas + status "Carregando configuração e modelos…"
  const seq = mcGetSeq;
  const url = withRefresh ? '/api/model-config?refresh=1' : '/api/model-config';
  fetch(url, { signal: AbortSignal.timeout(MC_GET_TIMEOUT_MS) })
    .then(async (res) => {
      let data = null;
      try { data = await res.json(); } catch (e) { data = null; } // corpo inválido ⇒ malformado
      if (!res.ok) {
        // 500 com {error} string (§5.3 linha 4) ou sem corpo legível (linha 5).
        const msg = res.status === 500 && data && typeof data.error === 'string' ? modelMsgClean(data.error) : '';
        mcShowGetError('config', msg, seq);
        return;
      }
      const cfg = mcParseConfig(data);
      if (!cfg.ok) { mcShowGetError('config', '', seq); return; }
      const models = mcParseModels(data);
      if (!models.ok) { mcShowGetError('lista', models.message, seq); return; }
      mcApplyLoaded(cfg, models.items, seq);
    })
    .catch(() => mcShowGetError('config', '', seq));
}

// Estado de erro de carga (§4.3.3): corpo = linha ⚠ + "Tentar de novo" (sem
// linhas de agente). Retry de erro-lista re-busca lista fresca (?refresh=1 —
// contrato §6/D7a); erro-config refaz simples. Resposta órfã (seq velho /
// painel fechado) ⇒ no-op.
function mcShowGetError(half, message, seq) {
  if (!mcPanel || seq !== mcGetSeq) return;
  mcGetErrorMessage = message || '';
  mcGetRefresh = half === 'lista';
  mcState = half === 'lista' ? 'erro-lista' : 'erro-config';
  mcRows = [];
  mcSaveErrorMessage = null;
  mcSaveSuccess = false;
  mcRender();
}

// Sucesso da carga (§4.3.2): preenche as linhas NA ORDEM DO GET (o BE já
// entrega alfabética por defIds — sem reordenação no cliente) e congela o
// baseline. 1ª option `(padrão — <globalModel>)` (value '' = limpar override);
// optgroups `basalt (local)` primeiro, demais alfabéticas (§3.3). Valor
// persistido fora da lista vigente ⇒ degrada para a 1ª option e o baseline
// acompanha: nada fica phantom-dirty e o PUT cirúrgico não toca o que o
// usuário não mexeu (edge documentado no handoff).
function mcApplyLoaded(cfg, items, seq) {
  if (!mcPanel || seq !== mcGetSeq) return; // resposta órfã
  mcGlobalModel = cfg.globalModel;
  const groups = mcBuildGroups(items);
  const values = new Set(items.map((x) => x.trim()));
  mcRows = [];
  mcBaseline.clear();
  mcStaged.clear();
  const frag = document.createDocumentFragment();
  for (const agent of cfg.agents) {
    const row = document.createElement('label');
    row.className = 'mc-row';
    row.setAttribute('for', 'mc-sel-' + agent.id);
    const select = document.createElement('select');
    select.className = 'mc-select';
    select.id = 'mc-sel-' + agent.id;
    const def = document.createElement('option');
    def.value = '';
    def.textContent = MC_DEFAULT_PREFIX + cfg.globalModel + ')'; // ex.: "(padrão — basalt/qwen4)"
    select.appendChild(def);
    for (const g of groups) {
      const og = document.createElement('optgroup');
      og.label = g.label;
      for (const it of g.items) {
        const opt = document.createElement('option');
        opt.value = it.value; // id completo 'provider/model'
        opt.textContent = it.label; // só o segmento após a barra
        og.appendChild(opt);
      }
      select.appendChild(og);
    }
    const base = agent.model !== null && values.has(agent.model) ? agent.model : '';
    select.value = base;
    select.addEventListener('change', () => mcOnSelectChange(agent.id, select.value));
    const label = document.createElement('span');
    label.className = 'mc-row-label';
    label.textContent = mcEmojiFor(agent.id) + ' ' + mcNameFor(agent.id); // mesmo nome/emoji do card (§3.3)
    row.append(label, select);
    frag.appendChild(row);
    mcRows.push({ id: agent.id, select });
    mcBaseline.set(agent.id, base); // persistido efetivo (o que está EXIBIDO)
    mcStaged.set(agent.id, base);
  }
  mcPanel.rowsEl.replaceChildren(frag); // substitui linhas sem innerHTML
  mcState = 'pronto';
  mcRender(); // selects habilitados; "Salvar" desabilitado enquanto limpo (C14)
}

// change no <select> = staging LOCAL (§4.4): nada sai para o servidor antes
// do "Salvar"; "Salvar" habilita na primeira diferença (C14). Status de
// sucesso/erro do save anterior sai (novo ciclo do usuário).
function mcOnSelectChange(id, value) {
  mcStaged.set(id, value);
  mcSaveErrorMessage = null;
  mcSaveSuccess = false;
  mcRender();
}

// ---- "Salvar" (§4.3.4–6) ----
// UM PUT no envelope { agents: {...} } (contrato §3 — corpo flat recebe 400
// "corpo inválido"; QA ciclo 1/C15) com SOMENTE as entradas staged ("FE envia
// SOMENTE os staged; BE aceita subconjunto", merge cirúrgico por id no jsonc).
// O value '' da option "(padrão)" já chega convertido para null (C16). 200
// {ok:true} SEM echo ⇒ refaz o GET silenciosamente para re-renderizar o
// estado persistido (§4.3.5/B2). Falha ⇒ staged PRESERVADO (§4.3.6).
function mcDoSave() {
  if (!mcPanel || mcSaving) return; // PUT em voo ⇒ ignora (§4.3.4)
  const changes = mcStagedChanges();
  if (Object.keys(changes).length === 0) return; // guard: limpo ⇒ nunca escreve (C14)
  mcSaving = true;
  mcSaveErrorMessage = null;
  mcSaveSuccess = false;
  // O foco estava em "Salvar"/selects que agora desabilitam — move para o
  // container ANTES do render (§4.5: o foco nunca cai no body).
  mcPanel.root.focus();
  mcRender(); // "Salvando configuração…" + "Salvar"="Salvando…", tudo travado
  const seq = mcGetSeq;
  fetch('/api/model-config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    // QA ciclo 1 (C15): envelope { agents: {...} } exigido pelo contrato §3
    // (BE rejeita corpo flat com 400). Dentro de `agents`, SOMENTE os staged.
    body: JSON.stringify({ agents: changes }), // ex.: {"agents":{"tech-lead":"basalt/qwen4","qa":null}}
    signal: AbortSignal.timeout(MC_PUT_TIMEOUT_MS),
  })
    .then(async (res) => {
      let data = null;
      try { data = await res.json(); } catch (e) { data = null; }
      return { res, data };
    })
    .then(({ res, data }) => {
      if (!mcPanel || seq !== mcGetSeq) return; // órfã (fechar durante save é ignorado — defensivo)
      if (res.ok) {
        // Sucesso (§4.3.5): status ✓ (mcSaveSuccess) enquanto o refetch
        // silencioso re-renderiza o estado persistido nos selects. Estado
        // OTIMISTA: baseline adota o que foi salvo (UI converge aos valores
        // enviados, sem dirty); o refetch confirma/sobrescreve com o
        // persistido real — se falhar, a UI fica coerente com o que o BE
        // gravou (handoff item 12).
        mcSaving = false;
        mcSaveSuccess = true;
        mcBaseline = new Map(mcStaged);
        mcRender();
        mcSilentRefresh(seq);
        return;
      }
      // Falha (§4.3.6): staged preservado, selects/"Salvar" reabilitados
      // (ainda dirty). 4xx/5xx com {error} string ⇒ message (§5.3 linha 6);
      // corpo ilegível/malformado ⇒ genérica.
      mcSaveError(data && typeof data.error === 'string' ? modelMsgClean(data.error) : '');
    })
    .catch(() => mcSaveError('')); // rede/timeout ⇒ "tente novamente" (C23)
}

// Falha ao salvar (§4.3.6/C23): painel volta ao estado operativo com status ⚠
// (message '' ⇒ genérica — rede/timeout/corpo sem message; string ⇒ com
// message). Staged PRESERVADO — "Salvar" segue habilitado (dirty).
function mcSaveError(message) {
  if (!mcPanel) return;
  mcSaving = false;
  mcSaveErrorMessage = message || '';
  mcSaveSuccess = false;
  mcRender();
}

// Refetch silencioso pós-PUT (§4.3.5/B2 — 200 sem echo): re-renderiza os
// selects com o estado persistido devolvido pelo BE. NÃO toca o status ✓
// (mcSaveSuccess segue) e não marca dirty (baseline/staged vêm juntos da
// resposta). Se o usuário já avançou (dirty na chegada) ⇒ aplica-pular — não
// sobrescreve mudança local nova. Falha: mantém o que há (painel funcional;
// o próximo abrir recarrega) — erro silencioso por decisão de UX (§4.3.5).
function mcSilentRefresh(seq) {
  fetch('/api/model-config', { signal: AbortSignal.timeout(MC_GET_TIMEOUT_MS) })
    .then(async (res) => {
      if (!res.ok) return null;
      try { return await res.json(); } catch (e) { return null; }
    })
    .then((data) => {
      if (!mcPanel || seq !== mcGetSeq || mcDirty()) return; // órfã ou usuário avançou
      const cfg = mcParseConfig(data);
      const models = cfg.ok ? mcParseModels(data) : { ok: false };
      if (!cfg.ok || !models.ok) return; // falha silenciosa: mantém o último estado conhecido
      mcApplyLoaded(cfg, models.items, seq);
    })
    .catch(() => {}); // rede na ressincronização ⇒ estado atual continua valendo
}

// ==================== Configurações do site (demanda config-obsidian — Entrega 1) ====================
// Entrada `#btn-config` (🛠️ Configurações, imediatamente depois do chip "⚙️
// Modelos" — §3.7.1 do handoff produto) abre painel build-on-open / remove-on-close
// (lição F1), com o MESMO algoritmo de clamp/inversão do painel de modelos
// (precedente §4.4). Navegação interna: Obsidian/Memória ativa (única funcional
// nesta entrega) + Agentes/Provedores como placeholders discretos "em breve"
// (disabled — sem controles funcionais falsos, sem dados fake — AC-4.5). Seção
// Obsidian: badge de escopo SEMPRE visível (§3.7.3/AC-4.1 — literal, nunca
// sugere o OpenCode principal/global) + nota curta (§3.7.4/AC-4.6); form de 4
// campos pré-preenchido via GET /api/settings (§2.1 — fonte única = servidor;
// ZERO cache/localStorage no FE; defaults como placeholder; default vaultPath
// "" — D3). "Testar caminho" = POST /api/settings/obsidian/test com os valores
// ATUAIS do form (não exige save — §3.7.6); feedback POR ITEM com status+reason
// do BE (§2.2 — o FE NÃO inventa mensagem própria). "Salvar" = PUT
// /api/settings/obsidian único (flat, 4 campos obrigatórios — §2.3/§3.7.7):
// loading + bloqueio de duplo clique (backstop: 409 do BE); 200 ⇒ refaz GET +
// exibe o `note` recebido (D2); 4xx/5xx ⇒ linha inline no padrão MC_ERR_*.
// GET falho ⇒ campos vazios + mensagem discreta (a tela nunca quebra —
// §3.7.8). Sem guard 503 de serve (settings é file-based — funciona com serve
// :4096 fora). FE implementado contra o contrato congelado v1.0 (a integração
// real é responsabilidade do QA).
const CFG_TITLE = 'Configurações';
const CFG_NAV_OBSIDIAN = 'Obsidian / Memória';
const CFG_NAV_AGENTS = 'Agentes';
const CFG_NAV_PROVIDERS = 'Provedores';
const CFG_SOON = 'em breve';
const CFG_SCOPE_BADGE = 'Instância do site (.instance)'; // §3.7.3 — literal (AC-4.1)
// §3.7.4/AC-4.6 — decisões/arquitetura duráveis no Obsidian; histórico/
// raciocínio do chat NÃO vai (fica nos bancos do site/instância).
const CFG_NOTE_OBSIDIAN = 'O Obsidian guarda as decisões e a arquitetura duráveis do projeto. O histórico e o raciocínio do chat NÃO vão para o Obsidian — ficam nos bancos do site/instância (ex. data/apartamento.db e dados do opencode isolado em .instance).';
const CFG_STATUS_LOADING = 'Carregando configurações…';
const CFG_STATUS_SAVING = 'Salvando configurações…';
const CFG_SAVE = 'Salvar';
const CFG_SAVING = 'Salvando…';
const CFG_CLOSE = 'Fechar';
const CFG_TEST = 'Testar caminho';
const CFG_ERR_LOAD_GENERIC = '⚠ Não foi possível ler as configurações.'; // padrão MC_ERR_CONFIG_GENERIC
const CFG_ERR_SAVE_WITH = '⚠ Falha ao salvar — '; // padrão MC_ERR_SAVE_WITH
const CFG_ERR_SAVE_GENERIC = '⚠ Falha ao salvar — tente novamente.';
const CFG_ERR_TEST_WITH = '⚠ Falha ao testar — ';
const CFG_ERR_TEST_GENERIC = '⚠ Falha ao testar — tente novamente.';
const CFG_SUCCESS_PREFIX = '✓ '; // decoração de tom antes do `note` do BE (D2)
// Timeouts: file-based e rápidos (contrato §2); PUT com folga maior (precedente MC).
const CFG_GET_TIMEOUT_MS = 12000;
const CFG_TEST_TIMEOUT_MS = 12000;
const CFG_PUT_TIMEOUT_MS = 15000;
// Os 4 campos em ordem de exibição (rótulos = redação do template do bloco §3.4;
// keys = contrato §2). hint = expectativa estrutural do BE (§2.2) — preventiva;
// o feedback de validação é 100% do servidor.
const CFG_FIELDS = [
  { key: 'vaultPath', label: 'Caminho do vault', hint: 'caminho absoluto' },
  { key: 'indexFile', label: 'Arquivo de índice', hint: 'apenas o nome do arquivo' },
  { key: 'decisionsFile', label: 'Arquivo de decisões', hint: 'apenas o nome do arquivo' },
  { key: 'projectDir', label: 'Pasta do projeto', hint: 'caminho relativo dentro do vault' },
];
// Nomes dos itens do feedback de teste (keys = `results` do §2.2).
const CFG_TEST_NAMES = {
  vault: 'Vault',
  indexFile: 'Arquivo de índice',
  decisionsFile: 'Arquivo de decisões',
  projectDir: 'Pasta do projeto',
};
const CFG_TEST_KEYS = ['vault', 'indexFile', 'decisionsFile', 'projectDir'];

// ---- estado (zera por abertura; nada persiste) ----
let cfgPanel = null;             // referências do painel aberto, ou null (fechado)
let cfgState = 'carregando';     // carregando | pronto | erro-get
let cfgSaving = false;           // PUT em voo (§3.7.7 — bloqueio de duplo clique)
let cfgTesting = false;          // POST /test em voo
let cfgSeq = 0;                  // descarta respostas órfãs de GET/refetch (abrir/fechar)
let cfgTestSeq = 0;              // descarta resposta órfã de teste (editou durante o voo)
let cfgBaseline = null;          // valores efetivos do último GET (baseline de dirty); null = não carregou
let cfgGetErrorMessage = '';     // texto do BE do GET falho ('' = genérico)
let cfgSaveErrorMessage = null;  // save: null sem falha; '' genérica; string = texto do BE
let cfgSaveNote = '';            // `note` do 200 do PUT (D2) — até o próximo input/ação
let cfgTestError = null;         // test: null sem falha; '' genérica; string = texto do BE
let cfgSentValues = null;        // valores enviados no último PUT (guarda do refetch silencioso)

const cfgEntryBtn = document.getElementById('btn-config');

// ---- construção do painel (build-on-open — lição F1) ----
function cfgBuildPanel() {
  const root = document.createElement('div');
  root.className = 'hud-popover hud-config-panel';
  root.id = 'hud-config-panel'; // mira estática do aria-controls da entry
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'false'); // não bloqueia o site (precedente painel MC)
  root.setAttribute('aria-labelledby', 'cfg-panel-title');
  root.tabIndex = -1; // foco inicial cai no container

  const title = document.createElement('div');
  title.className = 'hud-popover-title';
  title.id = 'cfg-panel-title';
  title.textContent = CFG_TITLE;

  // Navegação interna (§3.7.2): a seção ativa é RÓTULO (span + aria-current —
  // botão sem ação seria controle inoperante); Agentes/Provedores são
  // placeholders `disabled` "em breve" (AC-4.5 — sem controles falsos, sem
  // dados fake).
  const nav = document.createElement('nav');
  nav.className = 'cfg-nav';
  nav.setAttribute('aria-label', 'Seções das configurações');
  const navObsidian = document.createElement('span');
  navObsidian.className = 'cfg-nav-item cfg-nav-active';
  navObsidian.setAttribute('aria-current', 'true');
  navObsidian.textContent = CFG_NAV_OBSIDIAN;
  nav.appendChild(navObsidian);
  for (const label of [CFG_NAV_AGENTS, CFG_NAV_PROVIDERS]) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'cfg-nav-item cfg-nav-soon';
    item.disabled = true;
    item.textContent = label + ' — ' + CFG_SOON;
    nav.appendChild(item);
  }

  // Seção Obsidian/Memória (§3.7.3–§3.7.8).
  const section = document.createElement('section');
  section.className = 'cfg-section';
  section.setAttribute('aria-label', CFG_NAV_OBSIDIAN);

  // Badge de escopo — SEMPRE visível (§3.7.3/AC-4.1).
  const scopeRow = document.createElement('div');
  scopeRow.className = 'cfg-scope-row';
  const badge = document.createElement('span');
  badge.className = 'cfg-badge';
  badge.textContent = CFG_SCOPE_BADGE;
  scopeRow.appendChild(badge);

  // Nota curta (§3.7.4/AC-4.6).
  const note = document.createElement('p');
  note.className = 'cfg-note';
  note.textContent = CFG_NOTE_OBSIDIAN;

  // Form de 4 campos (§3.7.5): label via <label for>; validação nativa OFF
  // (noValidate) — mensagens vêm do BE (§2.2/§2.3), o FE não duplica validação.
  const form = document.createElement('form');
  form.className = 'cfg-form';
  form.noValidate = true;
  const inputs = {};
  for (const f of CFG_FIELDS) {
    const field = document.createElement('div');
    field.className = 'cfg-field';
    const label = document.createElement('label');
    label.className = 'cfg-label';
    label.setAttribute('for', 'cfg-in-' + f.key);
    label.appendChild(document.createTextNode(f.label));
    const hint = document.createElement('span');
    hint.className = 'cfg-hint';
    hint.textContent = f.hint;
    label.appendChild(hint);
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'cfg-input';
    input.id = 'cfg-in-' + f.key;
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.value = '';       // pré-preenchido via GET (§2.1) — zero cache no FE
    input.placeholder = ''; // defaults como placeholder quando úteis (§3.7.5)
    input.addEventListener('input', cfgOnInput);
    field.append(label, input);
    form.appendChild(field);
    inputs[f.key] = input;
  }

  // Feedback de teste por item (§3.7.6): oculto até o primeiro "Testar caminho";
  // texto exibido SEMPRE do BE (status + reason — o FE não inventa mensagem).
  const testEl = document.createElement('div');
  testEl.className = 'cfg-test';
  testEl.hidden = true;
  testEl.setAttribute('role', 'status'); // anúncio polite do diagnóstico
  form.appendChild(testEl);

  // Linha ÚNICA de ciclo de vida (role=status polite — precedentes §3.3/§4.5).
  const status = document.createElement('div');
  status.className = 'cfg-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.setAttribute('aria-atomic', 'true');

  section.append(scopeRow, note, form, status);

  // Rodapé (§3.7.6/§3.7.7): Fechar (esquerda — margin-right auto no CSS) +
  // Testar caminho + Salvar. Enter num campo = submit (Salvar); Testar/Fechar
  // são type=button (nunca fazem submit).
  const footer = document.createElement('div');
  footer.className = 'hud-popover-actions cfg-footer';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'hud-popover-btn cfg-close';
  closeBtn.textContent = CFG_CLOSE;
  const testBtn = document.createElement('button');
  testBtn.type = 'button';
  testBtn.className = 'hud-popover-btn cfg-test-btn';
  testBtn.textContent = CFG_TEST;
  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'hud-popover-btn hud-popover-btn-save';
  saveBtn.textContent = CFG_SAVE;
  footer.append(closeBtn, testBtn, saveBtn);

  root.append(title, nav, section, footer);
  document.body.appendChild(root); // position:fixed (CSS) — fora do fluxo do chip

  const cfg = { root, status, testEl, inputs, testBtn, saveBtn, closeBtn };
  closeBtn.addEventListener('click', cfgRequestClose);
  testBtn.addEventListener('click', cfgDoTest);
  saveBtn.addEventListener('click', cfgDoSave);
  form.addEventListener('submit', (e) => { e.preventDefault(); cfgDoSave(); });
  root.addEventListener('keydown', cfgOnKeydown); // trap de Tab (precedente C27)
  return cfg;
}

// ---- render único por estado (precedente §4.3) ----
function cfgRender() {
  if (!cfgPanel) return;
  const p = cfgPanel;
  const loading = cfgState === 'carregando';
  const busy = cfgSaving || cfgTesting;
  // Controles travam em carregando/salvando/testando. No erro-get os campos
  // PERMANECEM editáveis (a tela nunca quebra — §3.7.8 — dá para preencher e
  // salvar sem GET). Fechar trava só em carregando/salvando (precedente MC).
  const locked = loading || busy;
  for (const f of CFG_FIELDS) p.inputs[f.key].disabled = locked;
  p.testBtn.disabled = locked;
  p.saveBtn.disabled = locked || !cfgDirty();
  p.closeBtn.disabled = loading || cfgSaving;
  p.saveBtn.textContent = cfgSaving ? CFG_SAVING : CFG_SAVE;

  // Linha de status única (role=status polite — §3.3/§4.5): eventos NOVOS
  // (falha de save / erro de teste / nota de sucesso) têm prioridade sobre
  // erro antigo de GET. Texto idêntico não é reescrito ⇒ não reanuncia (C28).
  let statusText = '';
  let pulse = false;
  let tone = ''; // '' | 'error' | 'success'
  if (cfgSaving) statusText = CFG_STATUS_SAVING;
  else if (loading) { statusText = CFG_STATUS_LOADING; pulse = true; }
  else if (cfgSaveErrorMessage !== null) {
    // Texto do BE quando presente ('⚠ ' é decoração do prefixo); genérica
    // quando ausente (rede/timeout/corpo ilegível — padrão MC_ERR_SAVE_*).
    statusText = cfgSaveErrorMessage === '' ? CFG_ERR_SAVE_GENERIC : CFG_ERR_SAVE_WITH + cfgSaveErrorMessage + '.';
    tone = 'error';
  }
  else if (cfgTestError !== null) {
    statusText = cfgTestError === '' ? CFG_ERR_TEST_GENERIC : CFG_ERR_TEST_WITH + cfgTestError + '.';
    tone = 'error';
  }
  else if (cfgSaveNote) { statusText = CFG_SUCCESS_PREFIX + cfgSaveNote; tone = 'success'; }
  else if (cfgState === 'erro-get') {
    statusText = cfgGetErrorMessage ? '⚠ ' + cfgGetErrorMessage : CFG_ERR_LOAD_GENERIC;
    tone = 'error';
  }
  if (p.status.textContent !== statusText) p.status.textContent = statusText;
  p.status.hidden = !statusText;
  p.status.classList.toggle('cfg-status-pulse', pulse);
  p.status.classList.toggle('cfg-status-error', tone === 'error');
  p.status.classList.toggle('cfg-status-success', tone === 'success');

  // Rede de segurança de foco (precedente §4.5 — o foco nunca cai no body):
  // se o render desabilitou/escondeu o elemento focado ⇒ volta ao container
  // (root é position:fixed ⇒ offsetParent null, excluído da checagem).
  const af = document.activeElement;
  if (af && af !== p.root && (af === document.body || !document.contains(af) || af.disabled || (p.root.contains(af) && af.offsetParent === null))) {
    p.root.focus();
  }
  cfgPositionPanel(); // altura muda por estado (status/teste) — mantém a âncora
}

// Âncora ABAIXO da entrada, alinhado à esquerda; MESMO algoritmo do painel de
// modelos (§4.4): estourando à direita alinha a borda direita a 8px da
// viewport; sem espaço abaixo inverte para cima. O painel tem max-height +
// scroll interno (CSS) — cabe em viewport baixa sem overflow (§3.7.9/AC-4.7).
function cfgPositionPanel() {
  if (!cfgPanel) return;
  const root = cfgPanel.root;
  root.style.visibility = 'hidden'; // mede sem flash na posição antiga
  const r = cfgEntryBtn.getBoundingClientRect();
  const w = root.offsetWidth;
  const h = root.offsetHeight;
  let left = r.left;
  if (left + w > window.innerWidth - 8) left = window.innerWidth - 8 - w; // clamp direita
  left = Math.max(8, left);
  let top = r.bottom + 6;
  if (top + h > window.innerHeight - 8) top = r.top - h - 6; // inverte para cima
  top = Math.max(8, top);
  root.style.left = left + 'px';
  root.style.top = top + 'px';
  root.style.visibility = '';
}

// ---- trap de Tab (precedente C27): circula DENTRO do painel. O item ativo da
// nav é rótulo (fora do ciclo); placeholders disabled nunca recebem foco. ----
function cfgFocusableNodes() {
  const p = cfgPanel;
  if (!p) return [];
  if (cfgState === 'carregando' || cfgSaving || cfgTesting) return []; // em voo ⇒ Tab mantém o foco no container
  const nodes = [];
  for (const f of CFG_FIELDS) if (!p.inputs[f.key].disabled) nodes.push(p.inputs[f.key]);
  if (!p.closeBtn.disabled) nodes.push(p.closeBtn);
  if (!p.testBtn.disabled) nodes.push(p.testBtn);
  if (!p.saveBtn.disabled) nodes.push(p.saveBtn); // Salvar sai do ciclo quando desabilitado (C14)
  return nodes;
}
function cfgOnKeydown(e) {
  if (e.key !== 'Tab') return;
  const nodes = cfgFocusableNodes();
  const idx = nodes.indexOf(document.activeElement);
  e.preventDefault(); // o foco SEMPRE fica dentro do painel
  if (idx === -1) { // container/body: entra pelo 1º focável do ciclo
    if (nodes.length) nodes[0].focus();
    else cfgPanel.root.focus();
    return;
  }
  if (!nodes.length) { cfgPanel.root.focus(); return; }
  const next = e.shiftKey ? (idx - 1 + nodes.length) % nodes.length : (idx + 1) % nodes.length;
  nodes[next].focus();
}

// ---- valores/dirty (§3.7.5) ----
// Valores ATUAIS do form (brutos — §2.2/§2.3 pedem "valores atuais do
// formulário"; trim/normalização é atribuição do BE).
function cfgCurrentValues() {
  const out = {};
  for (const f of CFG_FIELDS) out[f.key] = cfgPanel ? cfgPanel.inputs[f.key].value : '';
  return out;
}
// Dirty = qualquer campo diferente do baseline efetivo (último GET). Baseline
// null (GET falhou) ⇒ compara com '' — dá para preencher e salvar sem GET.
function cfgDirty() {
  if (!cfgPanel) return false;
  const cur = cfgCurrentValues();
  for (const f of CFG_FIELDS) {
    const base = cfgBaseline && typeof cfgBaseline[f.key] === 'string' ? cfgBaseline[f.key] : '';
    if (cur[f.key] !== base) return true;
  }
  return false;
}

// Input em campo = novo ciclo: resultados de teste anteriores (ficariam
// defasados), erros de teste/save e nota de sucesso saem (precedente MC
// §4.4.3 — ciclo novo do usuário).
function cfgOnInput() {
  cfgTestSeq++; // teste em voo vira órfão — resultado não é aplicado
  if (cfgTesting) cfgTesting = false; // destrava os controles p/ o novo ciclo
  cfgClearTestResults();
  cfgTestError = null;
  cfgSaveErrorMessage = null;
  cfgSaveNote = '';
  cfgRender();
}
function cfgClearTestResults() {
  if (!cfgPanel) return;
  cfgPanel.testEl.replaceChildren();
  cfgPanel.testEl.hidden = true;
}

// ---- abrir/fechar/toggle (§3.7 — precedente §4.4) ----
function cfgOpenPanel() {
  if (cfgPanel) return; // já aberto — o toggle é tratado pelo clique da entrada
  // Estado zero por abertura (§3.7.5/§3.7.8 — cada abrir refaz o GET; nada de
  // cache): nada sobrevive a fechar/reabrir/F5.
  cfgState = 'carregando';
  cfgSaving = false;
  cfgTesting = false;
  cfgSeq++;
  cfgTestSeq++;
  cfgBaseline = null;
  cfgGetErrorMessage = '';
  cfgSaveErrorMessage = null;
  cfgSaveNote = '';
  cfgTestError = null;
  cfgSentValues = null;
  cfgPanel = cfgBuildPanel();
  cfgPositionPanel();
  cfgRender(); // skeleton 'carregando' (campos travados + status pulsando)
  document.addEventListener('mousedown', cfgPanelOutside);
  window.addEventListener('resize', cfgPositionPanel);
  window.addEventListener('scroll', cfgPositionPanel, true);
  cfgPanel.root.focus(); // foco inicial no container (tabindex -1)
  cfgEntryBtn.setAttribute('aria-expanded', 'true');
  cfgLoad();
}

function cfgClosePanel() {
  if (!cfgPanel) return;
  document.removeEventListener('mousedown', cfgPanelOutside);
  window.removeEventListener('resize', cfgPositionPanel);
  window.removeEventListener('scroll', cfgPositionPanel, true);
  cfgSeq++; cfgTestSeq++; // respostas em voo viram órfãs — não tocam estado
  cfgPanel.root.remove(); // F1 (ciclo 1): nó SAI do DOM — nunca 2 nós/id duplicado
  cfgPanel = null;
  cfgEntryBtn.setAttribute('aria-expanded', 'false');
  cfgEntryBtn.focus(); // por qualquer motivo, o foco volta à entry (§4.4)
}

// Esc/fora/Fechar: PUT em voo ⇒ ignorado (painel travado — §3.7.7; precedente
// §4.3.4 do painel MC). Diferente do painel de modelos NÃO há barra de
// descarte (§3.7 não exige): edição não salva se perde ao fechar — o próximo
// abrir refaz o GET (§3.7.5). Em teste em voo, fechar é permitido (test é
// read-only/imutável; a resposta órfã é descartada pelo seq).
function cfgRequestClose() {
  if (!cfgPanel) return;
  if (cfgSaving) return; // save em voo: painel travado
  cfgClosePanel();
}

// Clique fora fecha (precedente §4.4/C10): a entrada fica EXCLUÍDA (toggle
// próprio); o chip "Modelos" NÃO é excluído — com este painel aberto o clique
// nele é "fora" (fecha este painel) e a semântica do outro chip segue.
function cfgPanelOutside(e) {
  if (!cfgPanel) return;
  if (cfgPanel.root.contains(e.target) || cfgEntryBtn.contains(e.target)) return;
  // C10 (ciclo 1): o default do mousedown move o foco (para o body) DEPOIS do
  // handler; o preventDefault bloqueia isso. O click do alvo externo acontece
  // normalmente (preventDefault no mousedown não cancela o click).
  e.preventDefault();
  cfgRequestClose();
}

// Toggle da entrada: com o painel aberto, o clique o fecha; nunca fecha o
// drawer nem o painel de modelos junto (precedente C22).
cfgEntryBtn.addEventListener('click', () => {
  if (cfgPanel) cfgRequestClose();
  else cfgOpenPanel();
});

// ---- carga (§2.1/§3.7.5/§3.7.8) ----
// Um GET por abertura (zero cache no FE); a resposta só é aplicada se pertencer
// à abertura vigente (seq) — fechar/reabrir descarta resposta órfã. Falha
// (rede/timeout/4xx-5xx/corpo malformado) ⇒ erro-get: campos VAZIOS + mensagem
// discreta (a tela nunca quebra — §3.7.8); sem "defaults locais" — o servidor é
// a fonte única (D3: o FE nunca hardcode caminho de vault). O usuário pode
// preencher e salvar mesmo sem GET (o PUT envia os valores atuais).
function cfgLoad() {
  if (!cfgPanel) return;
  cfgState = 'carregando';
  cfgGetErrorMessage = '';
  cfgSaveErrorMessage = null;
  cfgSaveNote = '';
  cfgTestError = null;
  cfgClearTestResults();
  cfgRender(); // skeleton: campos travados + "Carregando configurações…"
  const seq = cfgSeq;
  fetch('/api/settings', { signal: AbortSignal.timeout(CFG_GET_TIMEOUT_MS) })
    .then(async (res) => {
      let data = null;
      try { data = await res.json(); } catch (e) { data = null; } // corpo ilegível ⇒ malformado
      if (!res.ok) {
        // 500 com {error} string (§2.1) ou corpo sem texto legível ⇒ genérica.
        const msg = data && typeof data.error === 'string' ? modelMsgClean(data.error) : '';
        cfgShowGetError(msg, seq);
        return;
      }
      const parsed = cfgParseSettings(data);
      if (!parsed.ok) { cfgShowGetError('', seq); return; }
      cfgApplyLoaded(parsed, seq);
    })
    .catch(() => cfgShowGetError('', seq)); // rede/timeout ⇒ genérica (seq conferido)
}

// Validação defensiva do shape do GET (§2.1): obsidian PRECISA ser objeto com
// os 4 campos string (vale tudo — inclusive '' do vaultPath default D3). Sem
// isso o painel degrada para erro-get em vez de pré-preencher lixo.
function cfgParseSettings(data) {
  if (!data || typeof data !== 'object' || !data.obsidian || typeof data.obsidian !== 'object') {
    return { ok: false };
  }
  const values = {};
  for (const f of CFG_FIELDS) {
    const v = data.obsidian[f.key];
    if (typeof v !== 'string') return { ok: false };
    values[f.key] = v;
  }
  // defaults (§2.1) só alimentam placeholder quando úteis; shape furado aqui
  // não derruba a carga (o valor efetivo já veio de obsidian).
  const defaults = {};
  for (const f of CFG_FIELDS) {
    const d = data.defaults && typeof data.defaults === 'object' ? data.defaults[f.key] : null;
    defaults[f.key] = typeof d === 'string' ? d : '';
  }
  return { ok: true, values, defaults };
}

// Erro de carga (§3.7.8): campos ficam VAZIOS (baseline null ⇒ dirty compara
// com '') + mensagem discreta na linha de status; o painel permanece operativo
// (dá para preencher/testar/salvar). Sem botão de retry: reabrir o painel refaz
// o GET (§3.7.5). Resposta órfã (seq velho / painel fechado) ⇒ no-op.
function cfgShowGetError(message, seq) {
  if (!cfgPanel || seq !== cfgSeq) return;
  cfgGetErrorMessage = message || '';
  cfgState = 'erro-get';
  cfgBaseline = null;
  cfgSaveErrorMessage = null;
  cfgSaveNote = '';
  cfgRender();
}

// Sucesso da carga (§3.7.5): pré-preenche os 4 campos com o obsidian EFETIVO
// (fonte única = servidor) e congela o baseline de dirty. Placeholder =
// default do GET quando útil (vaultPath default '' — D3 — não tem placeholder).
// Resposta órfã ⇒ no-op.
function cfgApplyLoaded(parsed, seq) {
  if (!cfgPanel || seq !== cfgSeq) return;
  cfgState = 'pronto';
  cfgBaseline = parsed.values;
  for (const f of CFG_FIELDS) {
    const input = cfgPanel.inputs[f.key];
    input.value = parsed.values[f.key];
    const def = parsed.defaults[f.key];
    input.placeholder = def !== '' ? def : '';
  }
  cfgRender();
}

// ---- testar caminho (§2.2/§3.7.6) ----
// POST com os valores ATUAIS do form (não exige save). Caminho ruim é
// RESULTADO do diagnóstico (200 com status por item), não erro HTTP — o FE só
// espelha status+reason do BE (textos são do BE; o FE não inventa mensagem).
// Itens n/a (vault falhou) são exibidos discretos, sem reason. Resposta só é
// aplicada se pertencer ao ciclo vigente (seq): editou durante o voo ⇒ órfã.
function cfgDoTest() {
  if (!cfgPanel || cfgState === 'carregando' || cfgSaving || cfgTesting) return;
  cfgTesting = true;
  cfgSaveErrorMessage = null; // novo ciclo: erros de save antigos saem
  cfgSaveNote = '';
  cfgClearTestResults(); // resultados anteriores ficam defasados p/ novos valores
  cfgRender();
  const seq = ++cfgTestSeq;
  const body = cfgCurrentValues();
  fetch('/api/settings/obsidian/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(CFG_TEST_TIMEOUT_MS),
  })
    .then(async (res) => {
      if (seq !== cfgTestSeq || !cfgPanel) return; // órfã (editou/fechou)
      let data = null;
      try { data = await res.json(); } catch (e) { data = null; }
      if (!res.ok) {
        cfgTestError = data && typeof data.error === 'string' ? modelMsgClean(data.error) : '';
        return;
      }
      if (!data || typeof data !== 'object' || !data.results || typeof data.results !== 'object') {
        cfgTestError = ''; // shape fora do contrato (§2.2) ⇒ mensagem genérica
        return;
      }
      cfgTestError = null;
      cfgRenderTest(data.results);
    })
    .catch(() => {
      if (seq !== cfgTestSeq || !cfgPanel) return;
      cfgTestError = ''; // rede/timeout ⇒ genérica
    })
    .then(() => {
      if (seq !== cfgTestSeq || !cfgPanel) return;
      cfgTesting = false;
      cfgRender();
    });
}

// Render do feedback por item (§3.7.6/AC-4.3): uma linha por checagem, na
// ordem fixa do contrato (vault, indexFile, decisionsFile, projectDir). Status
// é o enum cru do contrato (ok|aviso|erro|n/a — literal do BE, não é mensagem
// inventada); reason entra quando string não-vazia. Item malformado degrada
// para n/a discreto (sem inventar texto).
function cfgRenderTest(results) {
  if (!cfgPanel) return;
  const el = cfgPanel.testEl;
  el.replaceChildren();
  for (const key of CFG_TEST_KEYS) {
    const item = results[key];
    const known = item && typeof item === 'object';
    const status = known && typeof item.status === 'string' ? item.status : 'n/a';
    const reason = known && typeof item.reason === 'string' ? item.reason : '';
    const row = document.createElement('div');
    row.className = 'cfg-test-item' + (status === 'n/a' ? ' cfg-test-na' : '');
    const name = document.createElement('span');
    name.className = 'cfg-test-name';
    name.textContent = CFG_TEST_NAMES[key];
    const st = document.createElement('span');
    st.className = 'cfg-test-status cfg-test-' + (['ok', 'aviso', 'erro', 'n/a'].includes(status) ? status : 'n/a');
    st.textContent = status;
    row.append(name, st);
    if (reason) {
      const r = document.createElement('span');
      r.className = 'cfg-test-reason';
      r.textContent = reason;
      row.appendChild(r);
    }
    el.appendChild(row);
  }
  el.hidden = false;
}

// ---- salvar (§2.3/§3.7.7) ----
// PUT ÚNICO com os 4 campos (tudo-ou-nada — sem atualização parcial). Loading
// em voo + bloqueio de duplo clique no FE (backstop: 409 do BE). 200 ⇒ exibe o
// `note` recebido (D2 — literal é do BE) e refaz o GET silenciosamente;
// 4xx/5xx ⇒ texto do BE na linha de status (padrão MC_ERR_*, com modelMsgClean
// como no save do painel de modelos). Sem PUT: rede/timeout ⇒ genérica.
function cfgDoSave() {
  if (!cfgPanel || cfgState === 'carregando' || cfgSaving || !cfgDirty()) return;
  cfgSaving = true;
  cfgSaveNote = '';
  cfgTestError = null; // novo ciclo: erros antigos de teste saem
  cfgRender();
  const body = cfgCurrentValues();
  cfgSentValues = body; // snapshot p/ o refetch silencioso pós-200
  fetch('/api/settings/obsidian', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(CFG_PUT_TIMEOUT_MS),
  })
    .then(async (res) => {
      if (!cfgPanel) return;
      let data = null;
      try { data = await res.json(); } catch (e) { data = null; }
      cfgSaving = false;
      if (res.ok) {
        // 200 {ok:true, note} SEM echo (§2.3) — a ressincronização vem do GET.
        const note = data && typeof data.note === 'string' ? data.note : '';
        cfgSaveErrorMessage = null;
        cfgSaveNote = note;
        // O enviado É o persistido agora (PUT integral — E17): baseline assume
        // o snapshot ⇒ sem phantom-dirty, o botão Salvar desabilita na hora; o
        // GET silencioso só confirma/refina (placeholders/baseline efetivo).
        cfgBaseline = Object.assign({}, body);
        cfgSilentRefresh();
      } else {
        cfgSaveErrorMessage = data && typeof data.error === 'string' ? modelMsgClean(data.error) : '';
      }
      cfgRender();
    })
    .catch(() => {
      if (!cfgPanel) return;
      cfgSaving = false;
      cfgSaveErrorMessage = ''; // rede/timeout ⇒ genérica
      cfgRender();
    });
}

// Refetch silencioso pós-PUT (§2.3 SEM echo — precedente §4.3.5 do painel MC):
// re-aplica baseline/valores/placeholders do GET fresco. Se o usuário já
// avançou (inputs divergem do snapshot enviado — impossível durante o PUT
// travado, possível se o painel reagiu a outro evento), NÃO sobrescreve:
// mantém a edição local. Falha aqui é silenciosa por decisão de UX (o estado
// enviado já foi persistido; o próximo abrir recarrega). Resposta órfã ⇒ no-op.
function cfgSilentRefresh() {
  const seq = cfgSeq;
  const snapshot = cfgSentValues;
  fetch('/api/settings', { signal: AbortSignal.timeout(CFG_GET_TIMEOUT_MS) })
    .then(async (res) => {
      if (!res.ok) return null;
      try { return await res.json(); } catch (e) { return null; }
    })
    .then((data) => {
      if (!cfgPanel || seq !== cfgSeq || !data) return;
      if (!snapshot) return;
      const cur = cfgCurrentValues();
      for (const f of CFG_FIELDS) if (cur[f.key] !== snapshot[f.key]) return; // usuário avançou
      const parsed = cfgParseSettings(data);
      if (!parsed.ok) return; // falha silenciosa: mantém o que há
      cfgBaseline = parsed.values;
      for (const f of CFG_FIELDS) {
        const input = cfgPanel.inputs[f.key];
        input.value = parsed.values[f.key];
        const def = parsed.defaults[f.key];
        input.placeholder = def !== '' ? def : '';
      }
      cfgRender();
    })
    .catch(() => {}); // rede na ressincronização ⇒ estado atual continua valendo
}

// ---------- stats do card (contrato §3 da demanda ux-status-agentes) ----------
const OUTPUT_CAP_FALLBACK = 8192; // espelha limit.output do opencode.jsonc
const STATS_TITLE = 'Sessões acumuladas do agente e pico de tokens de uma mensagem vs teto de saída';

// Texto visível da linha de stats (pt-BR, milhar com ponto). Retorna null quando
// não há o que renderizar (campo stats ausente/malformado — a linha some por
// completo, sem placeholder). Formatos: "4 sessões · pico 7.936/8.192",
// "1 sessão · pico ..." (singular), "0 sessões" (sem pico), "N sessões · pico —".
function formatCardStats(stats) {
  if (!stats || typeof stats !== 'object') return null;
  const count = stats.sessionCount;
  if (!Number.isInteger(count) || count < 0) return null;
  const sessao = count === 1 ? '1 sessão' : numFmt.format(count) + ' sessões';
  if (count === 0) return sessao; // não existe pico sem sessão
  const peak = stats.peakTokens;
  if (!Number.isInteger(peak) || peak < 0) return sessao + ' · pico —';
  const cap = Number.isInteger(stats.outputCap) && stats.outputCap > 0
    ? stats.outputCap
    : OUTPUT_CAP_FALLBACK;
  return sessao + ' · pico ' + numFmt.format(peak) + '/' + numFmt.format(cap);
}

function renderCardStats(statsEl, stats) {
  const txt = formatCardStats(stats);
  if (txt == null) {
    statsEl.textContent = '';
    statsEl.hidden = true;
    statsEl.removeAttribute('title');
  } else {
    statsEl.textContent = txt;
    statsEl.hidden = false;
    statsEl.title = STATS_TITLE;
  }
}

function createCard(agent) {
  const card = document.createElement('div');
  card.className = 'card';

  const head = document.createElement('div');
  head.className = 'card-head';
  const emoji = document.createElement('div');
  emoji.className = 'card-emoji';
  const names = document.createElement('div');
  names.className = 'card-names';
  const nameEl = document.createElement('div');
  nameEl.className = 'card-name';
  const roleEl = document.createElement('div');
  roleEl.className = 'card-role';
  names.append(nameEl, roleEl);
  head.append(emoji, names);

  const status = document.createElement('div');
  status.className = 'card-status';
  const dot = document.createElement('span');
  dot.className = 'dot';
  const statusLabel = document.createElement('span');
  statusLabel.className = 'card-status-label';
  status.append(dot, statusLabel);

  // Linha de stats (contrato §3): imediatamente abaixo do chip de status e
  // antes da tarefa; hidden até o agente ter stats válidos.
  const statsEl = document.createElement('div');
  statsEl.className = 'card-stats';
  statsEl.hidden = true;

  const task = document.createElement('div');
  task.className = 'card-task';

  const histBtn = document.createElement('button');
  histBtn.className = 'card-hist-btn';
  histBtn.type = 'button';
  histBtn.textContent = '🕘';
  histBtn.title = 'histórico de tarefas';
  head.appendChild(histBtn);

  const histEl = document.createElement('div');
  histEl.className = 'card-history';

  const bar = document.createElement('div');
  bar.className = 'card-progress';
  const fill = document.createElement('i');
  bar.appendChild(fill);

  card.append(head, status, statsEl, task, histEl, bar);
  overlay.appendChild(card);
  const refs = { card, emoji, nameEl, roleEl, statusEl: status, statsEl, statusLabel, task, fill, histBtn, histEl, hover: false };
  card.addEventListener('mouseenter', () => { refs.hover = true; });
  card.addEventListener('mouseleave', () => { refs.hover = false; });
  if (expanded.has(agent.id)) card.classList.add('expanded');
  histBtn.addEventListener('click', () => {
    if (expanded.has(agent.id)) expanded.delete(agent.id);
    else expanded.add(agent.id);
    renderHistorico(refs, agent.id);
    card.classList.toggle('expanded');
  });
  card.addEventListener('click', (e) => {
    if (e.target.closest('.card-hist-btn')) return;
    if (drawerAgentId === agent.id) closeDrawer();
    else openDrawer(agent);
  });
  return refs;
}

// Texto do chip de status do card (contrato status_esperando §2): em
// `esperando` acrescenta o nome do filho (`waitingFor`, string opcional que só
// vem do bridge). A guarda é o próprio `status === 'esperando'` — o merge do
// server preserva o valor anterior, então um PATCH sem o campo após uma espera
// pode trazer um "nome zumbi". Payload antigo sem `waitingFor` => só o rótulo
// base ("esperando"), sem espaço sobrando nem "undefined" (retrocompat).
function statusChipText(agent) {
  const base = STATUS_PT[agent.status] || agent.status;
  if (agent.status === 'esperando' && agent.waitingFor) return base + ' ' + agent.waitingFor;
  return base;
}

function updateCard(refs, agent) {
  refs.card.className = 'card st-' + agent.status;
  refs.emoji.textContent = agent.emoji || '🤖';
  refs.nameEl.textContent = agent.name;
  refs.nameEl.title = agent.name || '';
  refs.roleEl.textContent = agent.role || '';
  refs.roleEl.title = agent.role || '';
  refs.statusLabel.textContent = statusChipText(agent);
  // Tooltip do status: atualizado junto com a troca de status via SSE (contrato §1).
  const meaning = STATUS_MEANING[agent.status];
  if (meaning) refs.statusEl.title = meaning;
  else refs.statusEl.removeAttribute('title');
  renderCardStats(refs.statsEl, agent.stats);
  refs.task.textContent = agent.task || 'Sem tarefa no momento';
  refs.task.title = agent.task || '';
  refs.fill.style.width = (agent.progress || 0) + '%';
  if (refs.card.classList.contains('expanded')) renderHistorico(refs, agent.id);
}

function addAgent(agent) {
  trackTask(agent);
  const parts = view.addAgent(agent);
  parts.speed = SPEED[agent.status] || 1;
  const refs = createCard(agent);
  nodes.set(agent.id, { parts, refs });
  updateCard(refs, agent);
}

function updateAgent(agent) {
  const node = nodes.get(agent.id);
  if (!node) return;
  view.updateAgent(agent);
  node.parts.speed = SPEED[agent.status] || 1;
  updateCard(node.refs, agent);
  syncDrawer(agent);
}

function removeAgent(id) {
  const node = nodes.get(id);
  if (!node) return;
  if (drawerAgentId === id) closeDrawer();
  view.removeAgent(id);
  node.refs.card.remove();
  nodes.delete(id);
  prevTasks.delete(id);
}

function layoutCards() {
  const rect = stage.getBoundingClientRect();
  list.forEach((agent, i) => {
    const node = nodes.get(agent.id);
    if (!node) return;
    const p = node.parts.group.position;
    const a = node.parts.anchor || ANCHOR;
    const sx = p.x + a.x;
    const sy = p.y + a.y;
    const sz = p.z + a.z;
    const v = view.toScreen(sx, sy, sz, rect);
    node.refs.card.style.transform =
      'translate(-50%, -100%) translate(' + v.x + 'px, ' + (v.y - 14) + 'px)';
    node.refs.card.style.zIndex = String(100 + i + (node.refs.hover ? 200 : 0));
  });
}

function upsert(agent) {
  if (!agent || !agent.id) return;
  trackTask(agent);
  const existing = list.findIndex((a) => a.id === agent.id);
  if (existing >= 0) list[existing] = agent;
  else list.push(agent);
  if (!nodes.has(agent.id)) addAgent(agent);
  else updateAgent(agent);
}

function rebuild(agents) {
  for (const id of [...nodes.keys()]) removeAgent(id);
  list = agents || [];
  for (const agent of list) addAgent(agent);
}

function setConn(on, text) {
  connDot.className = 'dot ' + (on ? 'dot-on' : 'dot-off');
  connText.textContent = text;
}

function connect() {
  const es = new EventSource('/stream');
  es.onopen = () => {
    setConn(true, 'conectado');
    // reconexão do fio => chat re-hidrata a conversa aberta (spec §6.9; guard
    // interno: no-op com o drawer fechado)
    chat.onReconnect();
    fetch('/api/agents')
      .then((r) => r.json())
      .then(rebuild)
      .catch(() => {});
  };
  es.onerror = () => {
    setConn(false, 'reconectando…');
    // se ainda não houve nenhum snapshot, marcamos estado de erro (sem exceção)
    if (!systemReceived) {
      sseErrored = true;
      renderSystemChips();
    }
  };
  es.addEventListener('init', (e) => rebuild(JSON.parse(e.data)));
  es.addEventListener('agent:create', (e) => upsert(JSON.parse(e.data)));
  es.addEventListener('agent:update', (e) => upsert(JSON.parse(e.data)));
  es.addEventListener('agent:delete', (e) => {
    const { id } = JSON.parse(e.data);
    list = list.filter((a) => a.id !== id);
    removeAgent(id);
  });
  es.addEventListener('system', onSystemEvent);
  // Evento proxyado `chat` (contrato §3 da demanda chat-agentes): envelope
  // {type:'chat', sessionID, agentId, data=evento cru do fio}. Único listener —
  // o chat.js NÃO abre segundo EventSource (decisão D do contrato).
  es.addEventListener('chat', (e) => {
    try { chat.onEvent(JSON.parse(e.data)); } catch { /* envelope malformado */ }
  });
}

function resize() {
  const rect = stage.getBoundingClientRect();
  view.resize(rect.width, rect.height);
  if (chartOpen) drawChart();
}

if (!hintEl) {
  hintEl = document.createElement('div');
  hintEl.className = 'empty-hint';
  hintEl.textContent = 'Nenhum agente por aqui…\nCadastre um via POST /api/agents';
  hintEl.style.whiteSpace = 'pre-line';
  overlay.appendChild(hintEl);
}

// Tooltips de status na legenda do rodapé (contrato §1): title nativo no item
// inteiro (.lg) cobre hover no swatch E no rótulo. Textos do STATUS_MEANING
// (fonte única); o status de cada item é derivado da classe sw-*.
for (const item of document.querySelectorAll('.legend .lg')) {
  const sw = item.querySelector('.sw');
  let key = '';
  if (sw) {
    for (const cls of sw.classList) {
      if (cls.startsWith('sw-')) { key = cls.slice(3); break; }
    }
  }
  const meaning = STATUS_MEANING[key];
  if (meaning) item.title = meaning;
}

function loop() {
  requestAnimationFrame(loop);
  view.animate();
  layoutCards();
  hintEl.style.display = list.length ? 'none' : 'block';
}

window.addEventListener('resize', resize);
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  // Prioridade de Esc (crit. 22 + §4.4/§4.5 da Feature B): com o painel de
  // modelos aberto, Esc trata SÓ o painel — barra de descarte visível ⇒
  // "Manter" (§4.5, nunca descarta), dirty ⇒ pede confirmação (barra),
  // limpo ⇒ fecha SEM tocar no drawer (C22). Popover de desligar ⇒ fecha só
  // o popover (não propaga); sem nenhum dos dois ⇒ o drawer fecha como antes.
  // Painel de Configurações (demanda config-obsidian, §3.7): prioridade — com
  // ele aberto, Esc fecha SÓ ele; depois segue a ordem original (C22).
  if (cfgPanel) { cfgRequestClose(); return; }
  if (mcPanel) { mcRequestClose(); return; }
  if (modelPopover) { modelClosePopover(); return; }
  if (drawerAgentId !== null) closeDrawer();
});
resize();
connect();
loop();