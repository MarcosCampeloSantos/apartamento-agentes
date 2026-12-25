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
  // Banner de fallback (§6.2): empurra o estado vigente do agente recém-aberto
  // (o chat ignora se não for o dele) — F5 com drawer aberto reexibe certo.
  pushFallbackToDrawer();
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

// ==================== Controle do motor (demanda model_toggle + config-provedores) ====================
// Fonte ÚNICA dos textos: spec Produto §5 (handoff-produto.md) — strings EXATAS.
// Shape da API: contrato §1 (congelado) — GET /api/model {state,message?};
// POST /api/model/start|stop ⇒ 200 {ok:true} | não-2xx {error: "<PT-BR>"} |
// lock do motor ⇒ 409 {error: "Operação em andamento no Qwen4 — aguarde."}
// (AC-1.8 — literal exibido COMO VEIO, sem mensagem própria do FE).
// Polling puro (D4/§2.5): 5 s estável, 2 s em transitório (iniciando/parando)
// ou overlay de erro, imediato após ação. Entrega 3 §8 (D6): o polling só
// acontece com a seção Provedores ABERTA (modelPollActive — pvEnter/pvDeactivate).
// Iniciar/Parar vivem no card basalt, os DOIS com confirmação inline (D7); a
// habilitação é definida pelo ÚLTIMO ESTADO DE MOTOR confirmado pelo polling
// (§4.1), nunca pelo overlay client-side.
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
// `.pm-line` da linha de erro no card do motor (modelRenderCard), variante
// verde (classe `pm-line-ok`; C29: nunca simultâneas). Some por: 10 s (C6a),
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
// null = SEM percentual (o valor cai no contador/texto §4.1) — nunca clamp,
// nunca erro, nunca announce, nunca console (C3); a resposta ainda conta como
// sucesso de consulta (C3/C32).
function modelParseProgress(data) {
  const p = data && data.progress;
  if (!p || typeof p !== 'object') return null;
  const n = p.percent;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 100) return null;
  return n;
}

// Entrega 3 (demanda config-provedores — contrato §8): o chip #chip-model e a
// linha de erro inline do HUD foram REMOVIDOS. O estado do motor e os botões
// Iniciar/Parar vivem agora no card basalt de Configurações → Provedores
// (construído por pvBuildEngine, parte de pvBuildSection). A live region ABAIXO PERMANECE (P3 —
// compartilhada com fallbackAnnounce).
const chipModelLive = document.getElementById('chip-model-live');
// Referências do DOM do card do motor (construído junto com a seção Provedores;
// null enquanto o painel está fechado ou a seção não está aberta — D6).
let modelCardRefs = null;
// D6: o polling de GET /api/model só acontece com a seção Provedores ABERTA.
let modelPollActive = false;
// Barra de confirmação inline (D7): null | 'start' | 'stop' — as DUAS ações do
// motor exigem confirmação prévia (o popover flutuante foi removido na Entrega 3).
let modelConfirmKind = null;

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
// (Entrega 3 §8: modelPopover e o handler de clique-fora foram removidos — a
// confirmação de Parar é a barra inline do card, D7.)

// ---- announce para leitores de tela (§4.6) ----
// Live region polite FORA do chip: o contador por segundo NÃO entra aqui —
// só o rótulo do estado (e a linha de erro, uma única vez por ocorrência).
function modelAnnounce(text) {
  chipModelLive.textContent = text;
}

// ---- render do card do motor (data-state para QA, valor, botões, linha) ----
// Entrega 3 §8: o alvo deixou de ser o chip do HUD e passou a ser o card
// basalt da seção Provedores (modelCardRefs). Com a seção fechada (refs null)
// as variáveis de estado continuam atualizando — o DOM só é escrito com o card
// montado (D6: seção aberta). A linha (erro/sucesso) é RE-APLICADA em todo
// render: o card se auto-restaura ao reabrir a seção (overlay/sucesso vigentes).
function modelRenderCard(state) {
  modelDisplayState = state;
  const refs = modelCardRefs;
  let value = MODEL_VALUES[state];
  if (state === 'iniciando') {
    // §4.1 (agent_model_config): percent > contador local > texto simples.
    // Contador SOMENTE em start clicado no site (§3.3); percent escrito
    // direto no valor — NUNCA na live region (C2/C28).
    if (modelProgressPercent != null) value = 'Carregando… ' + modelProgressPercent + '%';
    else value = modelIniciandoSince ? 'Carregando… ' + modelIniciandoSecs + ' s' : 'Carregando…';
  }
  if (!refs) return; // seção fechada: sem DOM (D6)
  refs.root.dataset.state = state;
  refs.value.textContent = value;
  if (state === 'erro') {
    const msg = modelOverlay ? modelOverlay.message : modelEngineMsg;
    refs.root.title = msg
      ? 'Qwen4 — erro. ' + msg
      : 'Qwen4 — erro.';
  } else {
    refs.root.title = MODEL_TOOLTIPS[state] || '';
  }
  // Pulse de carga (estados de carregamento reusam o vocabulário hud-pulse).
  refs.root.classList.toggle('pm-loading', state === 'verificando' || state === 'iniciando');
  // Botões Iniciar/Parar: D7 — os DOIS exigem confirmação prévia (barra inline
  // do card). Habilitação pelo estado EXIBIDO; em 'erro', pelo último estado de
  // MOTOR confirmado (§4.1/§4.5 — mesma semântica do antigo clique do chip,
  // agora explícita). Transitórios/verificando: ambos desabilitados (§4.3).
  const transient = state === 'verificando' || state === 'iniciando' || state === 'parando';
  const canStart = !transient && (state === 'offline' || (state === 'erro' && modelEngineState === 'offline'));
  const canStop = !transient && (state === 'online' || (state === 'erro' && modelEngineState === 'online'));
  refs.startBtn.disabled = !canStart;
  refs.stopBtn.disabled = !canStop;
  // Linha inline (§3.5 erro / §5.1 sucesso — mesmo slot, classes .pm-line-ok).
  if (refs.line) {
    if (modelOverlay) {
      refs.line.hidden = false;
      refs.line.textContent = modelOverlay.line;
      refs.line.title = modelOverlay.line;
      refs.line.classList.remove('pm-line-ok');
    } else if (modelSuccessTimer) {
      refs.line.hidden = false;
      refs.line.textContent = MODEL_LINE_SUCCESS;
      refs.line.title = MODEL_LINE_SUCCESS;
      refs.line.classList.add('pm-line-ok');
    } else {
      refs.line.hidden = true;
      refs.line.textContent = '';
      refs.line.title = '';
      refs.line.classList.remove('pm-line-ok');
    }
  }
}

// Linha inline do card (§3.5 erro / §5.1 agente_model_config sucesso): alvo é
// modelCardRefs.line (null com a seção fechada — o render re-aplica a linha a
// partir de modelOverlay/modelSuccessTimer). title carrega o texto completo
// (linha única com ellipsis — mensagem sem truncamento).
function modelShowLine(text) {
  modelSuccessClear(); // C6c: entrada em overlay de erro derruba a linha de sucesso
  if (!modelCardRefs) return;
  modelCardRefs.line.hidden = false;
  modelCardRefs.line.textContent = text;
  modelCardRefs.line.title = text;
  modelCardRefs.line.classList.remove('pm-line-ok');
}
function modelHideLine() {
  modelSuccessClear();
  if (!modelCardRefs) return;
  modelCardRefs.line.hidden = true;
  modelCardRefs.line.textContent = '';
  modelCardRefs.line.title = '';
}
// Linha de sucesso (§4.2 passo 4, §5.1): some por 10 s (C6a), mudança de
// estado (C6b — modelShowState) ou overlay de erro (C6c — modelShowLine/model
// HideLine); nunca reaparece sozinha (exigência C6).
function modelSuccessClear() {
  if (modelSuccessTimer) {
    clearTimeout(modelSuccessTimer);
    modelSuccessTimer = null;
  }
  if (modelCardRefs) modelCardRefs.line.classList.remove('pm-line-ok');
}
function modelShowSuccess() {
  modelSuccessClear();
  if (modelCardRefs) {
    modelCardRefs.line.hidden = false;
    modelCardRefs.line.textContent = MODEL_LINE_SUCCESS;
    modelCardRefs.line.title = MODEL_LINE_SUCCESS;
    modelCardRefs.line.classList.add('pm-line-ok');
  }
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
  if (changed) modelConfirmKind = null; // D7: mudança de estado fecha a barra de confirmação inline
  modelRenderCard(state);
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
  modelConfirmKind = null; // D7: mudança de estado fecha a barra de confirmação
  modelRenderCard('erro');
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
  if (modelProgressPercent == null && modelCardRefs) modelCardRefs.value.textContent = 'Carregando… ' + modelIniciandoSecs + ' s';
}

// ---- polling GET /api/model (§2.5: 5 s / 2 s / imediato pós-ação) ----
function modelPollPace() {
  const transient = modelDisplayState === 'iniciando' || modelDisplayState === 'parando';
  return (transient || modelOverlay) ? MODEL_POLL_TRANSIENT_MS : MODEL_POLL_STABLE_MS;
}
// D6 (Entrega 3 §8): o polling só acontece com a seção Provedores ABERTA —
// modelPollActive é ligado por pvEnter e desligado por pvDeactivate (troca de
// seção ou fechamento do painel). Com a seção fechada, NENHUM GET é emitido.
function modelSchedulePoll() {
  if (!modelPollActive) return;
  clearTimeout(modelPollTimer);
  modelPollTimer = setTimeout(modelPoll, modelPollPace());
}
function modelPollImmediate() {
  if (!modelPollActive) return;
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
// Retorna { ok, status, data } quando o HTTP respondeu; null em falha de rede.
// O status é necessário para distinguir o 409 de lock do motor (AC-1.8).
async function modelPost(path) {
  try {
    const r = await fetch(path, { method: 'POST' });
    let data = null;
    try { data = await r.json(); } catch { data = null; }
    return { ok: r.ok, status: r.status, data };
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
// Erro do BE COMO VEIO (sem normalizar pontuação) — usado nos literais de
// 409 (AC-1.8: exibidos como vieram; nenhum template do FE pontua em volta).
function modelErrorMsgRaw(res) {
  return res && res.data && typeof res.data.error === 'string' ? res.data.error.trim() : '';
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
  if (res && res.status === 409) {
    // Lock do motor (contrato Entrega 3 / AC-1.8): literal do BE exibido COMO
    // VEIO (sem mensagem própria do FE) e NENHUMA segunda operação automática.
    // preOp null: o próximo poll com estado diferente limpa o overlay.
    const raw = modelErrorMsgRaw(res);
    modelEnterErro({
      kind: 'engine-locked',
      message: '',
      preOp: null,
      line: raw || MODEL_LINE_BE_ERR_GENERIC,
    });
    modelSchedulePoll();
    return;
  }
  if (!res || !res.ok) {
    // Falha de POST (§2.4.1): card 'erro' + linha com a mensagem como veio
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
  if (res && res.status === 409) {
    // Lock do motor (contrato Entrega 3 / AC-1.8): literal do BE exibido COMO
    // VEIO (sem mensagem própria do FE) e NENHUMA segunda operação automática.
    const raw = modelErrorMsgRaw(res);
    modelEnterErro({
      kind: 'engine-locked',
      message: '',
      preOp: null,
      line: raw || MODEL_LINE_BE_ERR_GENERIC,
    });
    modelSchedulePoll();
    return;
  }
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

// ---- ops do motor: clique no chip + popover flutuante REMOVIDOS (Entrega 3 §8) ----
// Iniciar/Parar vivem no card basalt da seção Provedores (pvBuildEngineCard),
// com barra de confirmação INLINE e os DOIS exigeando confirmação prévia (D7 —
// redação congelada no handoff §2.1). O fio dos botões/Confirmação/Cancelar
// vive nesse bloco; modelDoStart/modelDoStop (máquina, sticky, timeouts,
// polling e o 409 de lock) permanecem acima, inalterados na semântica.

// ---- boot (Entrega 3 §8 / D6): SEM polling automático ----
// O chip #chip-model e o GET imediato dele foram removidos: o estado do motor
// só é consultado com a seção Provedores ABERTA (pvEnter ⇒ modelPollActive +
// modelPollImmediate). O estado inicial permanece 'verificando' — o card só é
// renderizado na entrada da seção (a primeira resposta do GET o sincroniza).

// ==================== Configurações do site (demandas config-obsidian + config-agentes-modelos + config-provedores) ====================
// Entrada `#btn-config` (🛠️ Configurações) abre painel build-on-open / remove-
// on-close (lição F1), com algoritmo de clamp/inversão para ancoragem na
// viewport (precedente). Navegação interna (§3.7.2/AC-1.3 + Entrega 3):
// Obsidian/Memória, Agentes e Provedores são seções FUNCIONAIS (botões com
// aria-current, troca via cfgSwitchSection). Seção Obsidian: badge de
// escopo SEMPRE visível (§3.7.3/AC-4.1 — literal, nunca sugere o OpenCode
// principal/global) + nota curta (§3.7.4/AC-4.6); form de 4 campos pré-
// preenchido via GET /api/settings (§2.1 — fonte única = servidor; ZERO
// cache/localStorage no FE; defaults como placeholder; default vaultPath ""
// — D3). "Testar caminho" = POST /api/settings/obsidian/test com os valores
// ATUAIS do form (não exige save — §3.7.6); feedback POR ITEM com status+reason
// do BE (§2.2 — o FE NÃO inventa mensagem própria). "Salvar" = PUT
// /api/settings/obsidian único (flat, 4 campos obrigatórios — §2.3/§3.7.7):
// loading + bloqueio de duplo clique (backstop: 409 do BE); 200 ⇒ refaz GET +
// exibe o `note` recebido (D2); 4xx/5xx ⇒ linha inline com o texto do BE.
// GET falho ⇒ campos vazios + mensagem discreta (a tela nunca quebra —
// §3.7.8). Sem guard 503 de serve (settings é file-based — funciona com serve
// :4096 fora). A seção Agentes (Entrega 2 — contrato v2.0 §7) tem implementação
// própria no bloco "Seção Agentes" abaixo, e a seção Provedores (Entrega 3 —
// contrato config-provedores §1-§4/§8) no bloco "Seção Provedores" abaixo. FE
// implementado contra o contrato congelado (a integração real é responsabilidade do QA).
const CFG_TITLE = 'Configurações';
const CFG_NAV_OBSIDIAN = 'Obsidian / Memória';
const CFG_NAV_AGENTS = 'Agentes';
const CFG_NAV_PROVIDERS = 'Provedores';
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
const CFG_ERR_LOAD_GENERIC = '⚠ Não foi possível ler as configurações.';
const CFG_ERR_SAVE_WITH = '⚠ Falha ao salvar — ';
const CFG_ERR_SAVE_GENERIC = '⚠ Falha ao salvar — tente novamente.';
const CFG_ERR_TEST_WITH = '⚠ Falha ao testar — ';
const CFG_ERR_TEST_GENERIC = '⚠ Falha ao testar — tente novamente.';
const CFG_SUCCESS_PREFIX = '✓ '; // decoração de tom antes do `note` do BE (D2)
// Timeouts: file-based e rápidos (contrato §2); PUT com folga maior.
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
let cfgSection = 'obsidian';       // seção ativa do painel: 'obsidian' | 'agentes' | 'provedores' (zera por abertura)

const cfgEntryBtn = document.getElementById('btn-config');

// ---- construção do painel (build-on-open — lição F1) ----
function cfgBuildPanel() {
  const root = document.createElement('div');
  root.className = 'hud-popover hud-config-panel';
  root.id = 'hud-config-panel'; // mira estática do aria-controls da entry
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'false'); // não bloqueia o site (precedente popover Qwen4)
  root.setAttribute('aria-labelledby', 'cfg-panel-title');
  root.tabIndex = -1; // foco inicial cai no container

  const title = document.createElement('div');
  title.className = 'hud-popover-title';
  title.id = 'cfg-panel-title';
  title.textContent = CFG_TITLE;

  // Navegação interna (§3.7.2/AC-1.3 + Entrega 3): Obsidian, Agentes e
  // Provedores são BOTÕES funcionais (a seção ativa ganha .cfg-nav-active +
  // aria-current — cfgRender mantém o estado). Troca de seção =
  // cfgSwitchSection.
  const nav = document.createElement('nav');
  nav.className = 'cfg-nav';
  nav.setAttribute('aria-label', 'Seções das configurações');
  const navObsidian = document.createElement('button');
  navObsidian.type = 'button';
  navObsidian.className = 'cfg-nav-item cfg-nav-active';
  navObsidian.setAttribute('aria-current', 'true');
  navObsidian.textContent = CFG_NAV_OBSIDIAN;
  navObsidian.addEventListener('click', () => cfgSwitchSection('obsidian'));
  const navAgents = document.createElement('button');
  navAgents.type = 'button';
  navAgents.className = 'cfg-nav-item';
  navAgents.textContent = CFG_NAV_AGENTS;
  navAgents.addEventListener('click', () => cfgSwitchSection('agentes'));
  const navProviders = document.createElement('button');
  navProviders.type = 'button';
  navProviders.className = 'cfg-nav-item';
  navProviders.textContent = CFG_NAV_PROVIDERS;
  navProviders.addEventListener('click', () => cfgSwitchSection('provedores'));
  nav.append(navObsidian, navAgents, navProviders);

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

  // Seção Agentes (Entrega 2 — contrato v2.0 §7): construção própria no bloco
  // "Seção Agentes" (agBuildSection). Nasce OCULTA — a seção padrão da abertura
  // é Obsidian; cfgSwitchSection alterna a visibilidade.
  const ag = agBuildSection();
  ag.root.hidden = true;

  // Seção Provedores (Entrega 3 — contrato config-provedores §1-§4/§8):
  // construção própria no bloco "Seção Provedores" (pvBuildSection). Nasce
  // OCULTA — cfgSwitchSection alterna a visibilidade; as cargas (GET providers
  // e o polling GET /api/model do card do motor) só acontecem com a seção
  // ABERTA (D6 — pvEnter/pvDeactivate).
  const pv = pvBuildSection();
  pv.root.hidden = true;

  // Rodapé (§3.7.6/§3.7.7): Fechar (esquerda — margin-right auto no CSS) +
  // Testar caminho + Salvar. Enter num campo = submit (Salvar); Testar/Fechar
  // são type=button (nunca fazem submit). Nas seções Agentes/Provedores,
  // Testar/Salvar do Obsidian ficam OCULTOS (cfgRender) — as ações dessas
  // seções são as do próprio bloco ag-*/pv-* (Salvar global / Salvar agente /
  // Restaurar padrão / Salvar provedor / Remover / Testar por linha).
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

  root.append(title, nav, section, ag.root, pv.root, footer);
  document.body.appendChild(root); // position:fixed (CSS) — fora do fluxo do HUD

  const cfg = { root, status, testEl, inputs, testBtn, saveBtn, closeBtn,
                navObsidian, navAgents, navProviders, obsidianSection: section, ag, pv };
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

  // Seções (Entrega 2+3 — §3.7.2/AC-1.3): a visibilidade das seções é controlada
  // por cfgSwitchSection; aqui a nav reflete o estado (classe + aria-current) e
  // o rodapé esconde Testar/Salvar do Obsidian fora da seção Obsidian (as ações
  // das outras seções são as do próprio bloco ag-*/pv-*).
  const obsidianActive = cfgSection === 'obsidian';
  const agentsActive = cfgSection === 'agentes';
  const providersActive = cfgSection === 'provedores';
  p.navObsidian.classList.toggle('cfg-nav-active', obsidianActive);
  if (obsidianActive) p.navObsidian.setAttribute('aria-current', 'true');
  else p.navObsidian.removeAttribute('aria-current');
  p.navAgents.classList.toggle('cfg-nav-active', agentsActive);
  if (agentsActive) p.navAgents.setAttribute('aria-current', 'true');
  else p.navAgents.removeAttribute('aria-current');
  p.navProviders.classList.toggle('cfg-nav-active', providersActive);
  if (providersActive) p.navProviders.setAttribute('aria-current', 'true');
  else p.navProviders.removeAttribute('aria-current');
  p.testBtn.hidden = !obsidianActive;
  p.saveBtn.hidden = !obsidianActive;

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

// Âncora ABAIXO da entrada, alinhado à esquerda; MESMO algoritmo do popover do
// chip Qwen4: estourando à direita alinha a borda direita a 8px da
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

// ---- trap de Tab (precedente C27): circula DENTRO do painel, na ORDEM DO DOM
// (nav → seção ativa → rodapé). Itens disabled/ocultos nunca recebem foco: a
// seção inativa tem offsetParent null (container com display:none) e sai do
// ciclo inteiro; `hidden` (Testar/Salvar do rodapé na seção Agentes/Provedores)
// também. Em voo (Obsidian carregando/salvando/testando OU qualquer operação
// ag/pv em voo) ⇒ ciclo vazio: Tab mantém o foco no container. ----
function cfgFocusableNodes() {
  const p = cfgPanel;
  if (!p) return [];
  if (cfgState === 'carregando' || cfgSaving || cfgTesting || agBusy() || pvBusy()) return [];
  const nodes = [];
  for (const node of p.root.querySelectorAll('button, input, select, textarea')) {
    if (node.disabled || node.hidden) continue;
    if (node.offsetParent === null) continue; // seção inativa / oculto
    nodes.push(node);
  }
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
  cfgSection = 'obsidian'; // seção padrão a cada abertura (AC-5.6/AC-5.7)
  agResetForOpen();        // estado zero da seção Agentes (nada persiste — AC-5.6)
  pvResetForOpen();        // estado zero da seção Provedores (nada persiste — D6/AC)
  modelPollActive = false; // D6: abrir o painel ≠ abrir a seção Provedores — o
                           // polling do motor só liga em pvEnter (1ª visita).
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
  cfgSeq++; cfgTestSeq++; agSeq++; pvSeq++; // respostas em voo viram órfãs — não tocam estado
  pvDeactivate(); // D6: o polling do motor morre com o painel (refs do card nil)
  cfgPanel.root.remove(); // F1 (ciclo 1): nó SAI do DOM — nunca 2 nós/id duplicado
  cfgPanel = null;
  cfgEntryBtn.setAttribute('aria-expanded', 'false');
  cfgEntryBtn.focus(); // por qualquer motivo, o foco volta à entry (§4.4)
}

// Esc/fora/Fechar: PUT em voo ⇒ ignorado (painel travado — §3.7.7). Não há
// barra de descarte (§3.7 não exige): edição não salva se perde ao fechar — o
// próximo abrir refaz o GET (§3.7.5). Em teste em voo, fechar é permitido
// (test é read-only/imutável; a resposta órfã é descartada pelo seq).
function cfgRequestClose() {
  if (!cfgPanel) return;
  // Save em voo (Obsidian OU qualquer escrita da seção Agentes OU Provedores):
  // painel travado — fechar no meio de um PUT/DELETE/POST perderia o feedback do
  // 200 (a resposta ainda seria aplicada? NÃO — cfgClosePanel incrementa os seq
  // e zera cfgPanel; o enviado persiste no disco e o próximo abrir recarrega —
  // aceitável, mas o trava aqui evita o meio-caminho por engano).
  if (cfgSaving || agBusy() || pvBusy()) return;
  cfgClosePanel();
}

// Clique fora fecha (precedente §4.4/C10): a entrada fica EXCLUÍDA (toggle
// próprio); com este painel aberto, o clique em qualquer outro lugar do HUD é
// "fora" (fecha este painel).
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
// drawer junto (precedente C22).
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
// 4xx/5xx ⇒ texto do BE na linha de status (modelMsgClean normaliza o termo
// final — F4). Sem PUT: rede/timeout ⇒ genérica.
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

// Refetch silencioso pós-PUT (§2.3 SEM echo):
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

// ==================== Seção Agentes (demanda config-agentes-modelos — contrato v2.0 §7) ====================
// A seção vive DENTRO do painel Configurações: construída uma vez por abertura
// (agBuildSection, chamada por cfgBuildPanel) e nasce OCULTA — a troca com a
// seção Obsidian é cfgSwitchSection (nav funcional — AC-1.3). Dados (fonte
// única = servidor, zero cache no FE — AC-5.6): GET /api/model-config INTACTA
// (globalModel + models.items — D2-A: o consumidor chat.js não sabe desta UI) +
// GET /api/settings/agents (agentes na ordem do BE — alfabética via scanDefs();
// o FE NÃO reordena nem hardcode). Escritas: PUT /api/settings/agents (campos
// opcionais; null limpa; ausente não toca) + DELETE /api/settings/agents/<id>
// (restauração por agente, SEMPRE oferecida — §7; sem override o BE responde
// 200 idempotente). Cargas: lazy na 1ª visita por abertura, retries
// independentes (linhas próprias com "Tentar de novo"); pós-200 refetch
// silencioso (PUT/DELETE sem echo — D2). TRAVAS visuais: D4 (resumo read-only
// VERBATIM — sem truncagem; edição SOMENTE do corpo do prompt) e D1-A (aviso
// EXPLÍCITO quando modelInFrontmatter=true — nunca divergir em silêncio). Hint
// de restart persistente obrigatório (literal reaproveitado do bloco MC
// removido — contrato §7) + bloco de runtime com restart MANUAL do opencode do
// site (pedido direto do usuário — 2026-12-23; POST /api/settings/opencode/
// restart — single-flight compartilhado com o laço de health). FE implementado
// contra o contrato congelado (a integração real é responsabilidade do QA).
const AG_RESTART_NOTE = '⚠ As alterações só valem após reiniciar o opencode — use o botão de reinício do bloco "Runtime opencode" abaixo.';
// Mesmo shape do BE (server.js MODEL_ID_RE) — validação defensiva da lista:
const AG_MODEL_ID_RE = /^[a-z0-9-]+\/[a-z0-9._-]+$/;
const AG_INHERIT = 'Herdar o padrão global'; // option '' ⇒ model null no corpo (precedente C16)
const AG_GLOBAL_NONE = 'Nenhum modelo padrão definido'; // EB4 — estado discreto (globalModel null)
const AG_GLOBAL_CLEAR = 'Limpar override (voltar ao padrão do config)'; // option '' ⇒ globalModel null
const AG_SAVE = CFG_SAVE; // 'Salvar' — mesmo vocabulário da seção Obsidian
const AG_SAVING = CFG_SAVING; // 'Salvando…'
const AG_RESTORE = 'Restaurar padrão';
const AG_RETRY = 'Tentar de novo';
const AG_CONFIRM_TEXT = 'Isto limpa os overrides do agente e restaura o conteúdo versionado. Continuar?';
const AG_CONFIRM_KEEP = 'Cancelar';
const AG_CONFIRM_DO = 'Restaurar';
const AG_RESTORE_DONE = '✓ Agente restaurado para o padrão.';
const AG_ERR_SAVE_WITH = '⚠ Falha ao salvar — ';
const AG_ERR_SAVE_GENERIC = '⚠ Falha ao salvar — tente novamente.';
const AG_ERR_RESTORE_WITH = '⚠ Falha ao restaurar — ';
const AG_ERR_RESTORE_GENERIC = '⚠ Falha ao restaurar — tente novamente.';
const AG_ERR_MODELS_WITH = '⚠ Não foi possível carregar os modelos — ';
const AG_ERR_MODELS_GENERIC = '⚠ Não foi possível carregar os modelos.';
const AG_ERR_AGENTS_WITH = '⚠ Não foi possível carregar os agentes — ';
const AG_ERR_AGENTS_GENERIC = '⚠ Não foi possível carregar os agentes.';
const AG_BADGE_DEFAULT = 'Padrão';     // §2.2/§7: model null (herda o efetivo global)
const AG_BADGE_CUSTOM = 'Customizado'; // §2.2/§7: model string
const AG_BADGE_DIRTY = 'não salvo';    // edição local ainda não enviada
const AG_EMPTY = 'Nenhum agente retornado.';
const AG_OVERRIDDEN_NOTE = 'Há alteração local neste agente (override em data\).'; // §2.2
const AG_LABEL_GLOBAL = 'Modelo padrão global';
const AG_LABEL_MODEL = 'Modelo';
const AG_LABEL_SUMMARY = 'Resumo (somente leitura)';
const AG_LABEL_PROMPT = 'Corpo do prompt';
const AG_PROMPT_HINT = 'Somente o corpo é editável — o frontmatter é protegido (verbatim).';
const AG_PERMS_LABEL = 'permissions (verbatim)'; // D4 — linhas VERBATIM, sem truncagem
const AG_NO_PERMS = '(sem permissões declaradas)';
const AG_GET_TIMEOUT_MS = CFG_GET_TIMEOUT_MS; // 12 s (precedente §2)
const AG_PUT_TIMEOUT_MS = CFG_PUT_TIMEOUT_MS; // 15 s (precedente §2.3/§4.3)
// ---- bloco "Runtime opencode" (pedido direto do usuário — 2026-12-23) ----
// Status via GET /api/chat/health (já é o endpoint que o chat usa p/ detectar
// serve down); restart via POST /api/settings/opencode/restart (Stop+Start no
// start-serve.ps1 — o BE responde só quando o probe finalizou). Teto do FE
// cobre os DOIS spawns do script + readiness embutida (Stop é rápido; Start
// <= 15 s + sync/eventual npm do 1º boot).
const AG_RT_HEAD = 'Runtime opencode (instância do site)';
const AG_RT_CHECKING = 'opencode: verificando status…';
const AG_RT_ONLINE = 'online';
const AG_RT_OFFLINE = 'offline';
const AG_RT_UNKNOWN = 'opencode: status indisponível';
const AG_RT_RESTART = 'Reiniciar opencode';
const AG_RT_CONFIRM_TEXT = 'Reiniciar o opencode do site? Turnos de agente em andamento serão interrompidos.';
const AG_RT_CONFIRM_KEEP = 'Cancelar';
const AG_RT_CONFIRM_DO = 'Reiniciar';
const AG_RT_RESTARTING = 'Reiniciando o opencode…';
const AG_RT_DONE = '✓ opencode reiniciado';
const AG_RT_FAIL = '⚠ Falha ao reiniciar — ';
const AG_RT_FAIL_GENERIC = '⚠ Falha ao reiniciar — tente novamente.';
const AG_RT_LOCK = '⚠ Reinício já em andamento — aguarde. (409 do BE: laço de health ou outro clique)';
const AG_RT_TIMEOUT_MSG = '⚠ Reinício não confirmado no tempo esperado — verifique o status acima.';
const AG_RT_TIMEOUT_MS = 160000;
function agRtStatusText(up, port) {
  return 'opencode: ' + (up ? AG_RT_ONLINE : AG_RT_OFFLINE) + (port ? ' · porta ' + port : '');
}

// D1-A/EB13/AC-5.9 — aviso EXPLÍCITO quando modelInFrontmatter=true (redação do
// exemplo do handoff §2.2, com o id interpolado):
function agFrontmatterWarn(id) {
  return '⚠ O frontmatter de ' + id + '.md contém `model:` — o site usa apenas `agent.' + id + '.model` do JSON; o runtime prioriza o frontmatter — divergência possível.';
}

// ---- estado (zero por abertura — agResetForOpen; nada persiste — AC-5.6) ----
let agLoaded = false;           // as duas cargas concluíram ≥1 vez nesta abertura
let agModelsState = 'idle';     // idle | carregando | pronto | erro
let agModelsItems = [];         // items limpos da GET model-config (strings trimadas)
let agModelsErrorMessage = '';  // texto do BE da carga de modelos ('' = genérico)
let agAgentsState = 'idle';     // idle | carregando | pronto | erro
let agAgents = [];              // agents[] do GET (ordem do BE = alfabética)
let agAgentsErrorMessage = '';
let agSeq = 0;                  // descarta respostas órfãs (fechar/reabrir/refresh)
let agGlobalShown = null;       // globalModel EFETIVO exibido (string|null) — base do bloco global
let agStagedGlobal = '';        // seleção atual do bloco global ('' = limpar ⇒ null)
let agSelectedId = '';          // agente selecionado no detalhe ('' = nenhum)
let agStaged = new Map();       // id → { model?, prompt? } — edições locais até o Salvar
let agSavingGlobal = false;     // PUT em voo (global) — bloqueio de duplo clique (AC-2.6)
let agSavingAgent = false;      // PUT em voo (agente)
let agRestoring = false;        // DELETE em voo
let agSaveError = null;         // null sem falha; '' genérica; string = texto do BE
let agRestoreError = null;      // idem para o Restaurar
let agSaveNote = '';            // `note` do 200 das rotas novas (exibido com ✓ — D2)
let agRestoreDone = false;      // ✓ Restaurar — até o próximo ciclo do usuário
let agConfirmOpen = false;      // barra de confirmação do Restaurar aberta
let agRestarting = false;       // POST /api/settings/opencode/restart em voo (bloco runtime)
let agRestartConfirmOpen = false; // barra de confirmação do reinício aberta

// ---- helpers ----
// Trava ÚNICA de escrita (FE): PUT/DELETE em voo ⇒ controles travam + trap de
// Tab tem ciclo vazio (backstop: 409 do BE — lock único compartilhado §3.4).
// Cargas NÃO travam o painel inteiro (retries independentes por carga).
function agBusy() { return agSavingGlobal || agSavingAgent || agRestoring; }

// Zero por abertura (cfgOpenPanel chama antes de construir): nada sobrevive a
// fechar/reabrir/F5 — cada abrir refaz as cargas na 1ª visita (AC-5.6).
function agResetForOpen() {
  agLoaded = false;
  agModelsState = 'idle';
  agModelsItems = [];
  agModelsErrorMessage = '';
  agAgentsState = 'idle';
  agAgents = [];
  agAgentsErrorMessage = '';
  agGlobalShown = null;
  agStagedGlobal = '';
  agSelectedId = '';
  agStaged = new Map();
  agSavingGlobal = false;
  agSavingAgent = false;
  agRestoring = false;
  agSaveError = null;
  agRestoreError = null;
  agSaveNote = '';
  agRestoreDone = false;
  agConfirmOpen = false;
  agRestarting = false;
  agRestartConfirmOpen = false;
}

// Nome/emoji: mesma fonte dos cards (`list` — auto-agentes do BE). O match usa
// `defId` PRIMEIRO (card auto tem id gerado; defId = id da def); `id` só casa
// como fallback. Ausente ⇒ prettify do id (mesma regra do nameFor: palavra ≤2
// letras só-letras vai para MAIÚSCULA) + 🤖 genérico (defensivo — o contrato
// garante os 7; C32 exige robustez). Nome de exibição vem do BE (`agent.name`);
// o prettify é só rede de segurança.
function agFindCard(id) {
  return list.find((a) => a && a.defId === id) || list.find((a) => a && a.id === id) || null;
}
function agPrettifyId(id) {
  return String(id)
    .split(/[-_]/)
    .filter(Boolean)
    .map((w) => (/^[a-zA-Z]{1,2}$/.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ');
}
function agNameFor(agent) {
  if (agent && typeof agent.name === 'string' && agent.name.trim()) return agent.name.trim();
  return agent ? agPrettifyId(agent.id) : '';
}
function agEmojiFor(agent) {
  const card = agent ? agFindCard(agent.id) : null;
  return card && typeof card.emoji === 'string' && card.emoji ? card.emoji : '🤖';
}

// Agrupamento por provider: `basalt (local)` PRIMEIRO, demais em ordem
// alfabética; dentro do grupo, a ordem da CLI (lógica idêntica ao mcBuildGroups
// removido — o shape dos items é o mesmo: 'provider/model' completo).
function agBuildGroups(items) {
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

// Options de um <select> de modelo: 1ª option de herança/limpeza (value '' — a
// conversão '' ⇒ null acontece só na fronteira de rede, precedente C16) +
// optgroups dos items + option SINTÉTICA para valor efetivo fora da lista
// vigente (EB7 — exibe o que está no disco em vez de degradar em silêncio; a
// option sintética só existe com a lista PRONTA — com lista falhou, EB16, o
// select fica EM BRANCO (valor não representável) e Herdar/Clear segue
// selecionável; a linha de erro com retry explica — nada fica phantom-dirty).
// Retorna o conjunto de values representáveis.
function agAppendModelOptions(select, inheritLabel, effective) {
  const inherit = document.createElement('option');
  inherit.value = '';
  inherit.textContent = inheritLabel;
  select.appendChild(inherit);
  const values = new Set(['']);
  for (const g of agBuildGroups(agModelsItems)) {
    const og = document.createElement('optgroup');
    og.label = g.label;
    for (const it of g.items) {
      const opt = document.createElement('option');
      opt.value = it.value; // id completo 'provider/model'
      opt.textContent = it.label; // só o segmento após a barra
      og.appendChild(opt);
      values.add(it.value);
    }
    select.appendChild(og);
  }
  if (agModelsState === 'pronto' && typeof effective === 'string' && effective && !values.has(effective)) {
    const opt = document.createElement('option');
    opt.value = effective;
    opt.textContent = effective; // fora da lista: exibe o id completo (EB7)
    select.appendChild(opt);
    values.add(effective);
  }
  return values;
}

// ---- troca de seção (nav — AC-1.3 + Entrega 3) ----
// Alterna a visibilidade Obsidian↔Agentes↔Provedores; a nav reflete o estado no
// cfgRender (classe + aria-current) e o rodapé esconde Testar/Salvar do Obsidian
// fora da seção Obsidian. A carga das seções Agentes/Provedores é lazy: dispara
// na 1ª visita por abertura (agEnter/pvEnter). D6: sair da seção Provedores
// DESLIGA o polling do motor (pvDeactivate); entrar liga (pvEnter).
function cfgSwitchSection(which) {
  if (!cfgPanel) return;
  const next = which === 'agentes' ? 'agentes' : which === 'provedores' ? 'provedores' : 'obsidian';
  if (cfgSection === next) return;
  const prev = cfgSection;
  cfgSection = next;
  cfgPanel.obsidianSection.hidden = next !== 'obsidian';
  cfgPanel.ag.root.hidden = next !== 'agentes';
  cfgPanel.pv.root.hidden = next !== 'provedores';
  cfgRender();
  if (prev === 'provedores' && next !== 'provedores') pvDeactivate(); // D6 para o polling
  if (next === 'agentes') agEnter();
  else if (next === 'provedores') pvEnter();
}

// Entrada na seção: 1ª visita por abertura dispara as DUAS cargas (independentes,
// cada uma com retry próprio); visitas seguintes só re-renderizam com o estado
// vigente (o refetch silencioso pós-200 o mantém fresco; reabrir o painel refaz
// tudo — agResetForOpen na abertura).
function agEnter() {
  if (!cfgPanel) return;
  if (!agLoaded && agModelsState === 'idle' && agAgentsState === 'idle' && !agBusy()) {
    agModelsState = 'carregando';
    agAgentsState = 'carregando';
    agRender(); // skeleton das duas cargas
    agLoadModels();
    agLoadAgents();
    return;
  }
  agRender();
}

// As duas cargas concluíram (pronto ou erro) ⇒ a visita seguinte não recarrega
// automaticamente; retries são sempre explícitos (botão nas linhas de erro).
function agMaybeLoaded() {
  const done = (s) => s === 'pronto' || s === 'erro';
  if (done(agModelsState) && done(agAgentsState)) agLoaded = true;
}

// ---- construção do DOM (uma vez por abertura — cfgBuildPanel chama) ----
// Linha de erro de CARGA com retry próprio (oculta até o erro vigente; texto do
// BE quando presente, genérico quando ausente — C32: shape defensivo). Retries
// são sempre EXPLÍCITOS (botão) — carga automática só na 1ª visita por abertura.
function agBuildErrorRow() {
  const el = document.createElement('div');
  el.className = 'ag-err-row';
  el.hidden = true;
  const text = document.createElement('span');
  text.className = 'ag-err-text';
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'hud-popover-btn';
  retry.textContent = AG_RETRY;
  el.append(text, retry);
  return { el, text, retry };
}

// Detalhe do agente selecionado: cabeçalho (emoji+nome, id, indicador
// Padrão/Customizado), aviso de override local (§2.2), aviso D1-A
// (modelInFrontmatter — AC-5.9), seletor de Modelo (Herdar o padrão global),
// resumo read-only (description/mode/color + permissions VERBATIM — D4, sem
// truncagem), editor do corpo do prompt (D4 — só o corpo), ações (Salvar +
// Restaurar padrão) e a barra de confirmação inline do Restaurar (AC-4.3).
function agBuildDetail() {
  const root = document.createElement('div');
  root.className = 'ag-detail';
  root.hidden = true;

  const head = document.createElement('div');
  head.className = 'ag-detail-head';
  const headName = document.createElement('span');
  headName.className = 'ag-detail-name';
  const headId = document.createElement('span');
  headId.className = 'ag-detail-id';
  const headBadge = document.createElement('span');
  headBadge.className = 'ag-badge';
  head.append(headName, headId, headBadge);

  const overriddenEl = document.createElement('div');
  overriddenEl.className = 'ag-overridden';
  overriddenEl.textContent = AG_OVERRIDDEN_NOTE;
  overriddenEl.hidden = true;

  const warnEl = document.createElement('div');
  warnEl.className = 'ag-warn'; // D1-A — aviso EXPLÍCITO (AC-5.9)
  warnEl.hidden = true;

  const modelField = document.createElement('div');
  modelField.className = 'ag-field';
  const modelLabel = document.createElement('label');
  modelLabel.className = 'cfg-label';
  modelLabel.setAttribute('for', 'ag-detail-select');
  modelLabel.appendChild(document.createTextNode(AG_LABEL_MODEL));
  const modelSel = document.createElement('select');
  modelSel.className = 'ag-select';
  modelSel.id = 'ag-detail-select';
  modelField.append(modelLabel, modelSel);

  const summary = document.createElement('div');
  summary.className = 'ag-summary';
  const summaryHead = document.createElement('div');
  summaryHead.className = 'ag-summary-head';
  summaryHead.textContent = AG_LABEL_SUMMARY;
  const summaryBody = document.createElement('div');
  summaryBody.className = 'ag-summary-body';
  summary.append(summaryHead, summaryBody);

  const promptField = document.createElement('div');
  promptField.className = 'ag-field';
  const promptLabel = document.createElement('label');
  promptLabel.className = 'cfg-label';
  promptLabel.setAttribute('for', 'ag-detail-prompt');
  promptLabel.appendChild(document.createTextNode(AG_LABEL_PROMPT));
  const promptHint = document.createElement('div');
  promptHint.className = 'cfg-hint';
  promptHint.textContent = AG_PROMPT_HINT;
  const promptTa = document.createElement('textarea');
  promptTa.className = 'ag-textarea';
  promptTa.id = 'ag-detail-prompt';
  promptTa.rows = 12;
  promptTa.spellcheck = false;
  promptField.append(promptLabel, promptHint, promptTa);

  const actions = document.createElement('div');
  actions.className = 'ag-actions';
  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'hud-popover-btn hud-popover-btn-save';
  saveBtn.textContent = AG_SAVE;
  const restoreBtn = document.createElement('button');
  restoreBtn.type = 'button';
  restoreBtn.className = 'hud-popover-btn hud-popover-btn-danger';
  restoreBtn.textContent = AG_RESTORE;
  actions.append(saveBtn, restoreBtn);

  // Barra de confirmação inline (AC-4.3): confirmação SIMPLES, sem
  // window.confirm. Cancelar ⇒ nada acontece (estado intacto). Restaurar ⇒
  // DELETE idempotente (§7 — sempre oferecido; sem override o BE responde 200).
  const confirm = document.createElement('div');
  confirm.className = 'ag-confirm';
  confirm.hidden = true;
  const confirmText = document.createElement('span');
  confirmText.className = 'ag-confirm-text';
  confirmText.textContent = AG_CONFIRM_TEXT;
  const confirmKeep = document.createElement('button');
  confirmKeep.type = 'button';
  confirmKeep.className = 'hud-popover-btn';
  confirmKeep.textContent = AG_CONFIRM_KEEP;
  const confirmDo = document.createElement('button');
  confirmDo.type = 'button';
  confirmDo.className = 'hud-popover-btn hud-popover-btn-danger';
  confirmDo.textContent = AG_CONFIRM_DO;
  confirm.append(confirmText, confirmKeep, confirmDo);

  root.append(head, overriddenEl, warnEl, modelField, summary, promptField, actions, confirm);
  return { root, headName, headId, headBadge, overriddenEl, warnEl, modelSel, summaryBody, promptTa, saveBtn, restoreBtn, confirm, confirmKeep, confirmDo };
}

// Bloco "Runtime opencode" (pedido direto do usuário — 2026-12-23): status do
// serve do site (GET /api/chat/health) + botão de restart MANUAL com
// confirmação explícita (mesmo padrão da barra do Restaurar) + linha de
// feedback. O restart em si é do BE (POST /api/settings/opencode/restart —
// Stop+Start no start-serve.ps1, single-flight compartilhado com o laço de
// health); o FE apenas orquestra cliques/feedback. Constrói os elementos e os
// fios ficam em agBuildSection (mesmo padrão de agBuildDetail).
function agBuildRuntime() {
  const root = document.createElement('div');
  root.className = 'ag-runtime';

  const head = document.createElement('div');
  head.className = 'ag-runtime-head';
  head.textContent = AG_RT_HEAD;

  const row = document.createElement('div');
  row.className = 'ag-runtime-row';
  const status = document.createElement('span');
  status.className = 'ag-runtime-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.textContent = AG_RT_CHECKING;
  const restartBtn = document.createElement('button');
  restartBtn.type = 'button';
  restartBtn.className = 'hud-popover-btn';
  restartBtn.textContent = AG_RT_RESTART;
  restartBtn.setAttribute('aria-label', AG_RT_RESTART + ' — opencode do site');

  // Barra de confirmação (reusa .ag-confirm do Restaurar — texto à esquerda,
  // botões à direita; tom de aviso: reinício INTERROMPE turnos em andamento).
  const confirm = document.createElement('div');
  confirm.className = 'ag-confirm';
  confirm.hidden = true;
  const confirmText = document.createElement('span');
  confirmText.className = 'ag-confirm-text';
  confirmText.textContent = AG_RT_CONFIRM_TEXT;
  const confirmKeep = document.createElement('button');
  confirmKeep.type = 'button';
  confirmKeep.className = 'hud-popover-btn';
  confirmKeep.textContent = AG_RT_CONFIRM_KEEP;
  const confirmDo = document.createElement('button');
  confirmDo.type = 'button';
  confirmDo.className = 'hud-popover-btn hud-popover-btn-danger';
  confirmDo.textContent = AG_RT_CONFIRM_DO;
  confirm.append(confirmText, confirmKeep, confirmDo);

  // Linha de feedback do ciclo de reinício (pulse durante, ✓/⚠ no fim).
  const feedback = document.createElement('div');
  feedback.className = 'ag-runtime-feedback';
  feedback.hidden = true;
  feedback.setAttribute('role', 'status');
  feedback.setAttribute('aria-live', 'polite');
  feedback.setAttribute('aria-atomic', 'true');

  row.append(status, restartBtn);
  root.append(head, row, confirm, feedback);
  return { root, status, restartBtn, confirm, confirmKeep, confirmDo, feedback };
}

// Seção Agentes completa (contrato v2.0 §7): badge de escopo + bloco do modelo
// padrão global + linha ÚNICA de status (role=status polite) + lista de agentes
// (ordem do BE — alfabética via scanDefs(); o FE NÃO reordena nem hardcode) +
// detalhe + hint de restart PERSISTENTE (obrigatório — AC-2.6) + bloco de
// runtime com restart manual do opencode do site (pedido direto do usuário —
// 2026-12-23).
function agBuildSection() {
  const root = document.createElement('div');
  root.className = 'cfg-section ag-section';
  root.id = 'cfg-section-agentes';

  // Badge de escopo: as escritas desta seção também miram a instância do site
  // (data\ + .instance\) — mesma pílula discreta da seção Obsidian (§3.7.3).
  const scopeRow = document.createElement('div');
  scopeRow.className = 'cfg-scope-row';
  const badge = document.createElement('span');
  badge.className = 'cfg-badge';
  badge.textContent = CFG_SCOPE_BADGE;
  scopeRow.appendChild(badge);

  // Bloco do modelo padrão global (AC-1.5): select com os models.items da GET
  // model-config INTACTA + option de limpeza ('' ⇒ globalModel null). EB4: sem
  // globalModel, a option '' vira o placeholder "Nenhum modelo padrão definido"
  // (desabilitada enquanto nada está staged — não é uma escolha recaindo nela).
  const globalBlock = document.createElement('div');
  globalBlock.className = 'ag-global';
  const globalLabel = document.createElement('label');
  globalLabel.className = 'cfg-label';
  globalLabel.setAttribute('for', 'ag-global-select');
  globalLabel.appendChild(document.createTextNode(AG_LABEL_GLOBAL));
  const globalControls = document.createElement('div');
  globalControls.className = 'ag-global-controls';
  const globalSelect = document.createElement('select');
  globalSelect.className = 'ag-select';
  globalSelect.id = 'ag-global-select';
  const globalSave = document.createElement('button');
  globalSave.type = 'button';
  globalSave.className = 'hud-popover-btn hud-popover-btn-save';
  globalSave.textContent = AG_SAVE;
  globalSave.setAttribute('aria-label', AG_SAVE + ' — ' + AG_LABEL_GLOBAL);
  globalControls.append(globalSelect, globalSave);
  const modelsErr = agBuildErrorRow();
  globalBlock.append(globalLabel, globalControls, modelsErr.el);

  // Linha ÚNICA de ciclo de vida/feedback (precedente §3.3/§4.5): carregando,
  // ✓ note do BE, ⚠ texto do BE. Erros de CARGA têm linhas próprias (retry) —
  // não duplicam aqui. Texto idêntico não é reescrito (C28 — não reanuncia).
  const status = document.createElement('div');
  status.className = 'ag-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.setAttribute('aria-atomic', 'true');

  // Lista dos agentes: cabeçalho + linhas (construídas no agRenderList) + linha
  // de erro de carga (retry próprio) + vazio ("Nenhum agente retornado." — só
  // com carga PRONTA e lista vazia; falha NÃO mostra vazio, mostra o retry).
  const listHead = document.createElement('div');
  listHead.className = 'ag-list-head';
  listHead.textContent = CFG_NAV_AGENTS;
  const listWrap = document.createElement('div');
  listWrap.className = 'ag-list';
  const agentsErr = agBuildErrorRow();
  const emptyEl = document.createElement('div');
  emptyEl.className = 'ag-empty';
  emptyEl.textContent = AG_EMPTY;
  emptyEl.hidden = true;

  const detail = agBuildDetail();

  // Hint de restart persistente (AC-2.6/contrato §7): o custo de saber que as
  // alterações dependem de reinício — sempre visível; logo abaixo, o bloco de
  // runtime com o botão de restart manual (pedido direto do usuário
  // 2026-12-23 — o hint referencia o bloco pelo nome).
  const hint = document.createElement('div');
  hint.className = 'ag-hint';
  hint.textContent = AG_RESTART_NOTE;

  const rt = agBuildRuntime();

  root.append(scopeRow, globalBlock, status, listHead, listWrap, agentsErr.el, emptyEl, detail.root, hint, rt.root);

  // Fios: conteúdo dinâmico (linhas do lista) é construído nos renders; os
  // controles PERMANENTES ficam presos aqui (uma vez por abertura).
  globalSelect.addEventListener('change', () => agOnGlobalSelectChange(globalSelect.value));
  globalSave.addEventListener('click', agDoSaveGlobal);
  modelsErr.retry.addEventListener('click', agRetryModels);
  agentsErr.retry.addEventListener('click', agRetryAgents);
  detail.modelSel.addEventListener('change', () => agOnAgentModelChange(detail.modelSel.value));
  detail.promptTa.addEventListener('input', () => agOnPromptInput(detail.promptTa.value));
  detail.saveBtn.addEventListener('click', agDoSaveAgent);
  detail.restoreBtn.addEventListener('click', () => { agConfirmOpen = true; agRender(); });
  detail.confirmKeep.addEventListener('click', () => {
    agConfirmOpen = false; // cancelar ⇒ NADA (AC-4.3); foco de volta ao gatilho
    agRender();
    detail.restoreBtn.focus();
  });
  detail.confirmDo.addEventListener('click', agDoRestore);

  // Runtime opencode: abrir confirmação (com status fresco antes da decisão),
  // cancelar sem efeito, reiniciar com confirmação — o POST e o feedback vivem
  // em agDoRestart (fios só de ciclo de vida do bloco).
  rt.restartBtn.addEventListener('click', () => {
    agRestartConfirmOpen = true;
    agRefreshRuntime(rt);
    agRenderRuntime();
    rt.confirmKeep.focus();
  });
  rt.confirmKeep.addEventListener('click', () => {
    agRestartConfirmOpen = false; // cancelar ⇒ NADA; foco de volta ao gatilho
    agRenderRuntime();
    rt.restartBtn.focus();
  });
  rt.confirmDo.addEventListener('click', () => agDoRestart(rt));
  agRefreshRuntime(rt); // status inicial assim que a seção é construída

  return {
    root, status,
    global: { select: globalSelect, saveBtn: globalSave, err: modelsErr },
    list: listWrap, err: agentsErr, emptyEl,
    detail,
    runtime: rt,
  };
}

// ---- render ----
const AG_STATUS_LOADING = 'Carregando…';
const AG_STATUS_RESTORING = 'Restaurando…';

// Render geral da seção. O textarea NÃO é reconstruído (agRenderDetail só
// escreve value quando ele muda — caret preservado); options de <select> são
// reconstruídas (seguras — select não tem caret). Rede de segurança de foco
// espelha o cfgRender: elemento focado que ficou oculto/disabled/removido ⇒
// foco volta ao container do painel — nunca cai no body.
function agRender() {
  if (!cfgPanel) return;
  agRenderGlobal();
  agRenderList();
  agRenderDetail();
  agRenderStatus();
  agRenderConfirm();
  agRenderRuntime();
  const af = document.activeElement;
  if (af && af !== cfgPanel.root && (af === document.body || !document.contains(af) || af.disabled || (cfgPanel.root.contains(af) && af.offsetParent === null))) {
    cfgPanel.root.focus();
  }
  cfgPositionPanel(); // altura muda por estado (status/confirmação/detalhe) — mantém a âncora
}

// Bloco do modelo padrão global: options = Herdar/Clear ('') + optgroups dos
// items + Option SINTÉTICA quando o efetivo não está na lista e a lista está
// PRONTA (EB7 — exibe o que está no disco em vez de degradar em silêncio).
// EB4: sem globalModel, a option '' é o placeholder "Nenhum modelo padrão
// definido" — desabilitada enquanto nada está staged (não é uma escolha
// recaindo nela; volta a valer depois de staged um modelo). Valor staged
// não representável (EB16 — lista falhou) ⇒ select fica EM BRANCO: a linha de
// erro com retry explica, e "Limpar override" segue a um clique.
function agRenderGlobal() {
  const g = cfgPanel.ag.global;
  const locked = agBusy() || agModelsState === 'carregando';
  g.select.disabled = locked;
  g.saveBtn.disabled = locked || !agGlobalDirty();
  g.saveBtn.textContent = agSavingGlobal ? AG_SAVING : AG_SAVE;
  g.err.el.hidden = agModelsState !== 'erro';
  if (agModelsState === 'erro') {
    g.err.text.textContent = agModelsErrorMessage ? '⚠ ' + agModelsErrorMessage : AG_ERR_MODELS_GENERIC;
  }
  g.select.replaceChildren();
  agAppendModelOptions(g.select, agGlobalShown === null ? AG_GLOBAL_NONE : AG_GLOBAL_CLEAR, agGlobalShown);
  const first = g.select.options.length ? g.select.options[0] : null;
  if (first && first.value === '' && agGlobalShown === null) first.disabled = agStagedGlobal === '';
  g.select.value = agStagedGlobal;
}

// Linha ÚNICA de status (role=status — anunciado uma vez; C28: texto idêntico
// não é reescrito ⇒ não reanuncia). Prioridade: escrita em voo > erro de save >
// erro de restore > ✓ note do BE > ✓ restaurado > carregando. Erros de CARGA
// NÃO vêm aqui (linhas próprias com retry) — a linha de status é só de ciclo
// de vida/feedback de AÇÃO.
function agRenderStatus() {
  const el = cfgPanel.ag.status;
  let text = '';
  let pulse = false;
  let tone = ''; // '' | 'error' | 'success'
  if (agSavingGlobal || agSavingAgent) { text = AG_SAVING; pulse = true; }
  else if (agRestoring) { text = AG_STATUS_RESTORING; pulse = true; }
  else if (agSaveError !== null) {
    // Texto do BE quando presente ('⚠ Falha ao salvar — ' é decoração do
    // prefixo; modelMsgClean normaliza o termo final — precedente F4); genérica
    // quando ausente (rede/timeout/corpo ilegível).
    text = agSaveError === '' ? AG_ERR_SAVE_GENERIC : AG_ERR_SAVE_WITH + agSaveError + '.';
    tone = 'error';
  }
  else if (agRestoreError !== null) {
    text = agRestoreError === '' ? AG_ERR_RESTORE_GENERIC : AG_ERR_RESTORE_WITH + agRestoreError + '.';
    tone = 'error';
  }
  else if (agSaveNote) { text = CFG_SUCCESS_PREFIX + agSaveNote; tone = 'success'; } // ✓ + note do BE (D2)
  else if (agRestoreDone) { text = AG_RESTORE_DONE; tone = 'success'; }
  else if (agModelsState === 'carregando' || agAgentsState === 'carregando') { text = AG_STATUS_LOADING; pulse = true; }
  if (el.textContent !== text) el.textContent = text;
  el.hidden = !text;
  el.classList.toggle('ag-status-pulse', pulse);
  el.classList.toggle('ag-status-error', tone === 'error');
  el.classList.toggle('ag-status-success', tone === 'success');
}

// Barra de confirmação do Restaurar (AC-4.3): visível só com detalhe aberto e
// confirmação disarmada. Os botões entram no ciclo do trap de Tab
// (cfgFocusableNodes) enquanto visíveis; oculta ⇒ offsetParent null ⇒ fora.
function agRenderConfirm() {
  if (!cfgPanel) return;
  const d = cfgPanel.ag.detail;
  d.confirm.hidden = !(agConfirmOpen && !d.root.hidden);
}

// ---- bloco "Runtime opencode" (pedido direto do usuário — 2026-12-23) ----
// Render SOMENTE do ciclo de vida da UI do bloco (barra de confirmação +
// botão); o TEXTO do status é do agRefreshRuntime (assíncrono — /api/chat/
// health). Reinício em voo ⇒ barra some, gatilho trava (duplo clique impossível
// no FE; backstop: 409 do BE com single-flight compartilhado com o laço).
function agRenderRuntime() {
  if (!cfgPanel || !cfgPanel.ag || !cfgPanel.ag.runtime) return;
  const rt = cfgPanel.ag.runtime;
  rt.confirm.hidden = !(agRestartConfirmOpen && !agRestarting);
  rt.restartBtn.disabled = agRestarting || agRestartConfirmOpen;
  rt.confirmDo.disabled = agRestarting;
}

// Status na ponta: GET /api/chat/health (o MESMO endpoint do banner do chat —
// serveUp + porta). Falha de rede ⇒ "status indisponível" (o bloqueio real é
// do botão, não do status). Resposta pós-desmontagem do painel é descartada
// (isConnected — padrão agSeq).
function agRefreshRuntime(rt) {
  if (!rt || !rt.root.isConnected) return;
  fetch('/api/chat/health', { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => {
      if (!rt.root.isConnected) return;
      const up = !!(j && j.serveUp);
      const text = agRtStatusText(up, j && j.port);
      if (rt.status.textContent !== text) rt.status.textContent = text;
      rt.status.className = 'ag-runtime-status ' + (up ? 'ag-runtime-status-ok' : 'ag-runtime-status-off');
    })
    .catch(() => {
      if (!rt.root.isConnected) return;
      if (rt.status.textContent !== AG_RT_UNKNOWN) rt.status.textContent = AG_RT_UNKNOWN;
      rt.status.className = 'ag-runtime-status';
    });
}

function agSetRtFeedback(rt, mod, text) {
  rt.feedback.hidden = false;
  if (rt.feedback.textContent !== text) rt.feedback.textContent = text;
  rt.feedback.className = 'ag-runtime-feedback' + (mod ? ' ' + mod : '');
}

// Reinício manual: POST sem corpo (o BE não lê payload) com AbortController no
// teto do FE. Sucesso = j.ok (probe finalizou com serve de pé). 409 = laço de
// health (ou outro clique) em voo — mensagem própria. Demais falhas: texto do
// BE quando houver (error/detail — caudas dos scripts, nunca segredos), senão
// genérica. Timeout ⇒ "não confirmado" (o restart pode ter concluído depois —
// o status é refrescado no fim de qualquer forma).
async function agDoRestart(rt) {
  if (agRestarting) return;
  agRestartConfirmOpen = false;
  agRestarting = true;
  agRenderRuntime();
  agSetRtFeedback(rt, 'ag-status-pulse', AG_RT_RESTARTING);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), AG_RT_TIMEOUT_MS);
  try {
    const r = await fetch('/api/settings/opencode/restart', { method: 'POST', cache: 'no-store', signal: ctrl.signal });
    const j = await r.json().catch(() => null);
    if (r.status === 409) {
      agSetRtFeedback(rt, 'error', AG_RT_LOCK);
    } else if (r.ok && j && j.ok) {
      agSetRtFeedback(rt, 'success', AG_RT_DONE + (j.port ? ' (porta ' + j.port + ')' : '') + '.');
    } else {
      const detail = j && typeof j.detail === 'string' ? j.detail.trim() : '';
      agSetRtFeedback(rt, 'error', AG_RT_FAIL + (detail || 'tente novamente.') + (detail ? ' — ' + detail.slice(0, 160) : ''));
    }
  } catch (err) {
    if (err && err.name === 'AbortError') agSetRtFeedback(rt, 'error', AG_RT_TIMEOUT_MSG);
    else agSetRtFeedback(rt, 'error', AG_RT_FAIL_GENERIC);
  } finally {
    clearTimeout(timer);
    agRestarting = false;
    agRenderRuntime();
    agRefreshRuntime(rt); // status fresco pós-ciclo (online/offline real)
  }
}

// Lista dos agentes: uma linha por agente (emoji+nome, id, modelo efetivo,
// indicador Padrão/Customizado + marca "não salvo" se há edição local). Ordem
// = ordem do BE (alphabética via scanDefs()) — o FE NÃO reordena. O rebuild das
// linhas remove o botão focado (clique do usuário) ⇒ se o foco estava numa
// linha, volta para a selecionada (ou a primeira) após o rebuild.
function agRenderList() {
  const ag = cfgPanel.ag;
  ag.err.el.hidden = agAgentsState !== 'erro';
  if (agAgentsState === 'erro') {
    ag.err.text.textContent = agAgentsErrorMessage ? '⚠ ' + agAgentsErrorMessage : AG_ERR_AGENTS_GENERIC;
  }
  ag.emptyEl.hidden = !(agAgentsState === 'pronto' && agAgents.length === 0);
  const active = document.activeElement;
  const hadRowFocus = !!active && active !== document.body && ag.list.contains(active);
  ag.list.replaceChildren();
  for (const a of agAgents) {
    const selected = a.id === agSelectedId;
    const dirty = agAgentDirty(a);
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'ag-row' + (selected ? ' ag-row-selected' : '') + (dirty ? ' ag-row-dirty' : '');
    if (selected) row.setAttribute('aria-current', 'true');
    const emoji = document.createElement('span');
    emoji.className = 'ag-row-emoji';
    emoji.textContent = agEmojiFor(a);
    const name = document.createElement('span');
    name.className = 'ag-row-name';
    name.textContent = agNameFor(a);
    const id = document.createElement('span');
    id.className = 'ag-row-id';
    id.textContent = a.id;
    const model = document.createElement('span');
    model.className = 'ag-row-model';
    model.textContent = a.model || agGlobalShown || '—'; // efetivo: override ?? global ?? —
    const badge = document.createElement('span');
    badge.className = 'ag-badge';
    badge.textContent = (a.model ? AG_BADGE_CUSTOM : AG_BADGE_DEFAULT) + (dirty ? ' · ' + AG_BADGE_DIRTY : '');
    row.append(emoji, name, id, model, badge);
    row.addEventListener('click', () => agSelectAgent(a.id));
    ag.list.appendChild(row);
  }
  if (hadRowFocus) {
    const target = ag.list.querySelector('.ag-row-selected') || ag.list.firstChild;
    if (target) target.focus();
  }
}

// Detalhe do agente selecionado. O textarea SÓ é escrito quando o valor muda
// (caret preservado durante a digitação); o resumo é reconstruído (read-only —
// sem foco); as options do select são reconstruídas (seguras). Baseline = dado
// carregado do BE (agAgents); edições locais vivem em agStaged até o Salvar.
function agRenderDetail() {
  const d = cfgPanel.ag.detail;
  const a = agSelectedId ? agAgents.find((x) => x.id === agSelectedId) || null : null;
  d.root.hidden = !a;
  if (!a) return; // sem seleção — detalhe oculto (a barra de confirmação também: agRenderConfirm)

  d.headName.textContent = agEmojiFor(a) + ' ' + agNameFor(a);
  d.headId.textContent = a.id;
  d.headBadge.textContent = a.model ? AG_BADGE_CUSTOM : AG_BADGE_DEFAULT;
  d.overriddenEl.hidden = !a.overridden;
  // D1-A/AC-5.9: aviso EXPLÍCITO quando o frontmatter contém `model:` — nunca
  // divergir em silêncio (o runtime prioriza o frontmatter; o site só lê o JSON).
  d.warnEl.hidden = !a.modelInFrontmatter;
  if (a.modelInFrontmatter) d.warnEl.textContent = agFrontmatterWarn(a.id);

  // Modelo: options = "Herdar o padrão global" + items (+ sintética EB7). A
  // seleção é o valor CRUDO (staged ?? a.model); não representável (EB16 —
  // lista falhou) ⇒ o select fica em branco e "Herdar o padrão global" segue
  // selecionável (limpa o override — EB16: PUT null funciona).
  const staged = agStaged.get(a.id) || {};
  d.modelSel.replaceChildren();
  agAppendModelOptions(d.modelSel, AG_INHERIT, typeof a.model === 'string' ? a.model : '');
  d.modelSel.value = typeof staged.model === 'string' ? staged.model : (a.model || '');

  // Resumo read-only (D4): description/mode/color + permissions VERBATIM —
  // <pre> preserva os espaços/quebras das linhas do BE (sem truncate/corromer;
  // ausente ⇒ AG_NO_PERMS). Nada aqui é editável nem focoável.
  d.summaryBody.replaceChildren();
  const lines = [];
  if (a.description) lines.push('description: ' + a.description);
  if (a.mode) lines.push('mode: ' + a.mode);
  if (a.color) lines.push('color: ' + a.color);
  for (const text of lines) {
    const div = document.createElement('div');
    div.className = 'ag-summary-line';
    div.textContent = text;
    d.summaryBody.appendChild(div);
  }
  const permsHead = document.createElement('div');
  permsHead.className = 'ag-summary-perms-head';
  permsHead.textContent = AG_PERMS_LABEL;
  const perms = document.createElement('pre');
  perms.className = 'ag-perms';
  perms.textContent = a.permissions.length ? a.permissions.join('\n') : AG_NO_PERMS;
  d.summaryBody.append(permsHead, perms);

  // Corpo do prompt (D4 — só o corpo; frontmatter é protegido): staged ??
  // efetivo. Escrita no textarea SOMENTE quando o valor muda.
  const stagedPrompt = typeof staged.prompt === 'string' ? staged.prompt : a.prompt;
  if (d.promptTa.value !== stagedPrompt) d.promptTa.value = stagedPrompt;
  const locked = agBusy() || agAgentsState === 'carregando';
  d.promptTa.disabled = locked;

  // Ações: Salvar só com edição local; loading + bloqueio de duplo clique
  // (AC-2.6 — backstop: 409 do BE, lock único compartilhado §3.4).
  d.saveBtn.disabled = locked || !agAgentDirty(a);
  d.saveBtn.textContent = agSavingAgent ? AG_SAVING : AG_SAVE;
  d.restoreBtn.disabled = locked;
}

// Dirty em espaço CRUDO (o que vai no corpo do PUT): baseline do model = a.model
// (null ⇒ ''); staged '' significa limpar (null). "Não tocado" (sem staged.model)
// ⇒ lado do model não está dirty. prompt: baseline = a.prompt (corpo VERBATIM
// conforme carrega; o frontmatter é protegido §2.4 e nem chega aqui).
function agAgentRawModel(a) {
  return typeof a.model === 'string' && a.model ? a.model : '';
}
function agAgentDirty(a) {
  const staged = agStaged.get(a.id);
  if (!staged) return false;
  if (typeof staged.model === 'string' && staged.model !== agAgentRawModel(a)) return true;
  if (typeof staged.prompt === 'string' && staged.prompt !== a.prompt) return true;
  return false;
}
function agGlobalDirty() {
  return agStagedGlobal !== (agGlobalShown === null ? '' : agGlobalShown);
}

// Novo ciclo do usuário (troca de agente / nova edição de prompt ou modelo /
// troca da seleção global): o feedback antigo ficou defasado — some limpo
// (precedente cfgOnInput/MC §4.4.3), junto com a barra de confirmação aberta
// (ela só faz sentido para o agente do ciclo corrente).
function agClearCycle() {
  agSaveError = null;
  agRestoreError = null;
  agSaveNote = '';
  agRestoreDone = false;
  agConfirmOpen = false;
}

// Seleção de agente (linha da lista): troca o agente selecionado ⇒ novo ciclo de
// feedback. Clicar a linha já selecionada não faz nada (sem re-render, feedback
// corrente preservado).
function agSelectAgent(id) {
  if (!cfgPanel || agSelectedId === id) return;
  agClearCycle();
  agSelectedId = id;
  agRender();
}

// Snapshot do estado LOCAL (modelos staged + agente selecionado + edições por
// agente) para o guard do refresh silencioso pós-200-sem-eco (D2): se o usuário
// progredir além deste ponto, o refresh NÃO sobrescreve as edições em voo.
// Entradas ordenadas por id para a serialização ser determinística.
function agSnapshot() {
  return JSON.stringify({
    g: agStagedGlobal,
    s: agSelectedId,
    e: Array.from(agStaged.entries()).sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)),
  });
}

// ---- cargas (§2.3/§2.6 — D2-A: contratos INTACTOS) ----
// Wrapper mínimo com timeout (precedente §2: AbortSignal.timeout). NÃO lança em
// 4xx/5xx — o corpo pode trazer `error` (texto do BE, exibido cru via
// modelMsgClean). Rede/timeout/corpo ilegível ⇒ { ok:false, status:0, data:null }
// (o chamador cai no genérico — o FE não inventa mensagem de falha de rede).
function agFetchJSON(url, method, body, timeoutMs) {
  const opts = { method, signal: AbortSignal.timeout(timeoutMs) };
  if (body !== undefined) {
    opts.headers = { 'Content-Type': 'application/json' };
    opts.body = JSON.stringify(body);
  }
  return fetch(url, opts)
    .then(async (res) => {
      let data = null;
      try { data = await res.json(); } catch (e) { data = null; }
      return { ok: res.ok, status: res.status, data };
    })
    .catch(() => ({ ok: false, status: 0, data: null }));
}

// Falha de CARGA: estado 'erro' + mensagem ('' = genérica). Itens já carregados,
// globalModel efetivo e seleções locais são MANTIDOS (EB16/precedente §7: a
// seção segue funcional; o retry é EXPLÍCITO — botão na linha de erro).
function agModelsFail(msg) {
  agModelsState = 'erro';
  agModelsErrorMessage = msg;
}
function agAgentsFail(msg) {
  agAgentsState = 'erro';
  agAgentsErrorMessage = msg;
}

// Apply da GET model-config — shape §2.3: { globalModel, models: { items, error,
// cachedAt } }. Itens = ids 'provider/model' (string) — trim + filtro por
// AG_MODEL_ID_RE (defensivo — C32). Falha PARCIAL (EB16: items null/ausente OU
// models.error string) ⇒ estado 'erro' + retry; items JÁ CARREGADOS continuam.
// O re-base da seleção staged só replace quando ela ainda bate com o baseline
// anterior: escolha feita durante o estado 'erro' (retry) NÃO é pisada.
function agApplyModels(data) {
  if (!data || typeof data !== 'object') {
    agModelsFail('');
    return;
  }
  const m = data.models && typeof data.models === 'object' ? data.models : null;
  const items = m && Array.isArray(m.items) ? m.items : null;
  const prevBaseRaw = agGlobalShown === null ? '' : agGlobalShown;
  const stagedBefore = agStagedGlobal;
  const gm = data.globalModel;
  agGlobalShown = typeof gm === 'string' && gm ? gm : null;
  if (!items || (m && typeof m.error === 'string' && m.error)) {
    agModelsState = 'erro';
    agModelsErrorMessage = m && typeof m.error === 'string' ? modelMsgClean(m.error) : '';
  } else {
    agModelsState = 'pronto';
    agModelsErrorMessage = '';
    agModelsItems = items
      .map((x) => (typeof x === 'string' ? x.trim() : ''))
      .filter((x) => x && AG_MODEL_ID_RE.test(x));
  }
  agStagedGlobal = stagedBefore !== prevBaseRaw ? stagedBefore : (agGlobalShown === null ? '' : agGlobalShown);
}

// Apply da GET settings/agents — shape §2.6: agents[] com os 7 alfabéticos
// (scanDefs() no BE — o FE NÃO reordena nem hardcode). Parse defensivo POR
// ENTRADA (descarta id não-string — C32); defaults seguros nos campos opcionais
// para o render nunca quebrar. A seleção corrente é mantida se o agente ainda
// existir (refresh não desloca o usuário sem motivo).
function agApplyAgents(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.agents)) {
    agAgentsFail('');
    return;
  }
  const next = [];
  for (const a of data.agents) {
    if (!a || typeof a !== 'object' || typeof a.id !== 'string' || !a.id) continue;
    next.push({
      id: a.id,
      name: typeof a.name === 'string' ? a.name : '',
      model: typeof a.model === 'string' && a.model ? a.model : null,
      overridden: !!a.overridden,
      description: typeof a.description === 'string' ? a.description : '',
      mode: typeof a.mode === 'string' ? a.mode : '',
      color: typeof a.color === 'string' ? a.color : '',
      permissions: Array.isArray(a.permissions) ? a.permissions.filter((p) => typeof p === 'string') : [],
      prompt: typeof a.prompt === 'string' ? a.prompt : '',
      modelInFrontmatter: !!a.modelInFrontmatter,
    });
  }
  agAgents = next;
  agAgentsState = 'pronto';
  agAgentsErrorMessage = '';
  if (agSelectedId && !next.some((x) => x.id === agSelectedId)) agSelectedId = '';
}

// Carga das seções Agentes (independente da Provedores — cada uma com sua
// linha de erro/retry). Chamadas na 1ª visita por abertura (agEnter); o retry
// (botão) refaz a MESMA carga — o seq protege contra fechamento/reabertura
// entre pedido e resposta.
function agLoadModels() {
  const seq = agSeq;
  agModelsState = 'carregando';
  agRender();
  agFetchJSON('/api/model-config', 'GET', undefined, AG_GET_TIMEOUT_MS).then((r) => {
    if (!cfgPanel || seq !== agSeq) return; // órfã (fechou/reabriu)
    if (!r.ok) {
      agModelsFail(r.data && typeof r.data.error === 'string' ? modelMsgClean(r.data.error) : '');
    } else {
      agApplyModels(r.data);
    }
    agMaybeLoaded();
    agRender();
  });
}
function agRetryModels() {
  if (!cfgPanel || agBusy() || agModelsState === 'carregando') return;
  agLoadModels();
}

function agLoadAgents() {
  const seq = agSeq;
  agAgentsState = 'carregando';
  agRender();
  agFetchJSON('/api/settings/agents', 'GET', undefined, AG_GET_TIMEOUT_MS).then((r) => {
    if (!cfgPanel || seq !== agSeq) return;
    if (!r.ok) {
      agAgentsFail(r.data && typeof r.data.error === 'string' ? modelMsgClean(r.data.error) : '');
    } else {
      agApplyAgents(r.data);
    }
    agMaybeLoaded();
    agRender();
  });
}
function agRetryAgents() {
  if (!cfgPanel || agBusy() || agAgentsState === 'carregando') return;
  agLoadAgents();
}

// Ressincronização silenciosa pós-200 (D2 — PUT/DELETE SEM echo): as DUAS cargas
// rodam de novo e só são aplicadas se o estado local NÃO divergiu do snapshot
// tirado logo após o apply otimista — usuário progrediu além dele ⇒ mantém as
// edições locais. Falha individual é silenciosa por decisão de UX (o estado
// enviado já foi persistido; reabrir o painel recarrega tudo). Órfã ⇒ no-op.
function agSilentRefresh(snap) {
  const seq = agSeq;
  Promise.all([
    agFetchJSON('/api/model-config', 'GET', undefined, AG_GET_TIMEOUT_MS),
    agFetchJSON('/api/settings/agents', 'GET', undefined, AG_GET_TIMEOUT_MS),
  ]).then(([m, a]) => {
    if (!cfgPanel || seq !== agSeq) return;
    if (agSnapshot() !== snap) return; // usuário progrediu além do snapshot
    if (m.ok) agApplyModels(m.data);
    if (a.ok) agApplyAgents(a.data);
    agRender();
  }).catch(() => {}); // rede na ressincronização ⇒ estado atual continua valendo
}

// ---- ações ----
// Select global: stageia a seleção ('' = limpar ⇒ null — a conversão acontece
// SÓ na fronteira de rede, precedente C16). Novo ciclo: o feedback antigo
// (✓/⚠ de outra operação) fica defasado e some.
function agOnGlobalSelectChange(value) {
  if (!cfgPanel) return;
  agClearCycle();
  agStagedGlobal = typeof value === 'string' ? value : '';
  agRender();
}

// Modelo do agente: staged.model em espaço CRUDO ('' = herdar ⇒ null na fronteira).
// Novo ciclo para o agente selecionado (feedback + barra de confirmação saem).
function agOnAgentModelChange(value) {
  if (!cfgPanel || !agSelectedId) return;
  agClearCycle();
  const staged = agStaged.get(agSelectedId) || {};
  staged.model = typeof value === 'string' ? value : '';
  agStaged.set(agSelectedId, staged);
  agRender();
}

// Corpo do prompt (D4 — só o corpo; o frontmatter é protegido e nem chega
// aqui). staged.prompt. Novo ciclo; o agRender só escreve no textarea quando o
// valor dele muda (o caret da digitação é preservado).
function agOnPromptInput(value) {
  if (!cfgPanel || !agSelectedId) return;
  agClearCycle();
  const staged = agStaged.get(agSelectedId) || {};
  staged.prompt = typeof value === 'string' ? value : '';
  agStaged.set(agSelectedId, staged);
  agRender();
}

// Salvar modelo global (AC-1.5/§7): PUT /api/settings/agents com { globalModel }
// (corpo tudo-ou-nada — só o campo tocado; '' ⇒ null — EB4/EB16: null não
// depende da lista de modelos). 200 = {ok:true, note} SEM echo (D2/AC-2.6):
// apply otimista (o efetivo passa a ser o enviado ⇒ baseline limpo na hora),
// ✓ note do BE + refresh silencioso com guard de snapshot. 4xx/5xx ⇒ texto do
// BE na linha de status (modelMsgClean — F4); rede/timeout ⇒ genérica.
// Loading + bloqueio de duplo clique (AC-2.6; backstop: 409 do lock BE).
function agDoSaveGlobal() {
  if (!cfgPanel || !agGlobalDirty() || agBusy()) return;
  agClearCycle(); // novo ciclo: feedback de outras operações e confirmação saem
  agSavingGlobal = true;
  const seq = agSeq;
  agRender();
  const body = { globalModel: agStagedGlobal === '' ? null : agStagedGlobal };
  agFetchJSON('/api/settings/agents', 'PUT', body, AG_PUT_TIMEOUT_MS).then((r) => {
    if (!cfgPanel || seq !== agSeq) return; // órfã (fechou/reabriu)
    agSavingGlobal = false;
    if (r.ok) {
      const value = body.globalModel; // otimista: o enviado É o persistido agora
      agGlobalShown = value;
      agStagedGlobal = value === null ? '' : value;
      agSaveNote = r.data && typeof r.data.note === 'string' ? r.data.note : '';
      const snap = agSnapshot(); // tirado DEPOIS do apply otimista
      agSilentRefresh(snap);
    } else {
      agSaveError = r.data && typeof r.data.error === 'string' ? modelMsgClean(r.data.error) : '';
    }
    agRender();
  });
}

// Salvar agente (AC-2.1/2.2/§7): PUT /api/settings/agents com { agents: { <id>:
// patch } } — patch SÓ com os campos alterados (model: '' ⇒ null — herdar;
// prompt: corpo D4; ausente ⇒ o BE não toca). Tudo-ou-nada do BE (EB11) — o FE
// manda um agente por vez. 200 SEM echo: apply otimista (baseline assume o
// enviado; staged do agente descartado — não fica phantom-dirty), ✓ note +
// refresh silencioso com guard de snapshot.
function agDoSaveAgent() {
  if (!cfgPanel || !agSelectedId || agBusy()) return;
  const a = agAgents.find((x) => x.id === agSelectedId);
  if (!a || !agAgentDirty(a)) return;
  agClearCycle();
  agSavingAgent = true;
  const seq = agSeq;
  const id = agSelectedId;
  agRender();
  const staged = agStaged.get(id) || {};
  const patch = {};
  const hasModel = typeof staged.model === 'string' && staged.model !== agAgentRawModel(a);
  const hasPrompt = typeof staged.prompt === 'string' && staged.prompt !== a.prompt;
  if (hasModel) patch.model = staged.model === '' ? null : staged.model;
  if (hasPrompt) patch.prompt = staged.prompt;
  if (!hasModel && !hasPrompt) { agSavingAgent = false; agRender(); return; } // backstop (guard de dirty acima)
  agFetchJSON('/api/settings/agents', 'PUT', { agents: { [id]: patch } }, AG_PUT_TIMEOUT_MS).then((r) => {
    if (!cfgPanel || seq !== agSeq) return;
    agSavingAgent = false;
    if (r.ok) {
      const entry = agAgents.find((x) => x.id === id);
      if (entry) { // otimista: o enviado É o persistido agora
        if (patch.model !== undefined) entry.model = patch.model;
        if (patch.prompt !== undefined) entry.prompt = patch.prompt;
      }
      // Mudança manual de modelo (§3.7/borda 10): servidor limpa o estado de
      // fallback + emite SSE clear; aqui o balão/banner somem na hora.
      if (patch.model !== undefined) clearFallbackAgent(id);
      agStaged.delete(id);
      agSaveNote = r.data && typeof r.data.note === 'string' ? r.data.note : '';
      const snap = agSnapshot();
      agSilentRefresh(snap);
    } else {
      agSaveError = r.data && typeof r.data.error === 'string' ? modelMsgClean(r.data.error) : '';
    }
    agRender();
  });
}

// Restaurar padrão (AC-4.1/4.4/§7): DELETE /api/settings/agents/<id> — POR
// agente, idempotente (sem override ⇒ 200) e NÃO toca globalModel (AC-4.4).
// Sem echo: o staged local do agente é descartado (o restore É a intenção
// explícita da barra de confirmação — mantê-lo criaria phantom-dirty contra o
// baseline restaurado); otimista: override limpo (model null). ✓ + refresh
// silencioso confirma/refina o conteúdo versionado completo (md byte-a-byte).
// 4xx/5xx ⇒ texto do BE; rede/timeout ⇒ genérica.
function agDoRestore() {
  if (!cfgPanel || !agSelectedId || agBusy()) return;
  agClearCycle(); // fecha a barra de confirmação (novo ciclo)
  agRestoring = true;
  const seq = agSeq;
  const id = agSelectedId;
  agRender();
  agFetchJSON('/api/settings/agents/' + encodeURIComponent(id), 'DELETE', undefined, AG_PUT_TIMEOUT_MS).then((r) => {
    if (!cfgPanel || seq !== agSeq) return;
    agRestoring = false;
    if (r.ok) {
      const entry = agAgents.find((x) => x.id === id);
      if (entry) entry.model = null; // otimista: override limpo
      clearFallbackAgent(id); // restauração manual ⇒ servidor limpa o estado (§3.7/borda 10)
      agStaged.delete(id);
      agRestoreDone = true;
      const snap = agSnapshot();
      agSilentRefresh(snap);
    } else {
      agRestoreError = r.data && typeof r.data.error === 'string' ? modelMsgClean(r.data.error) : '';
    }
    agRender();
  });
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

// ==================== Seção Provedores (demanda config-provedores — contrato config-provedores §1-§4/§8) ====================
// A seção vive DENTRO do painel Configurações: construída uma vez por abertura
// (pvBuildSection, chamada por cfgBuildPanel) e nasce OCULTA — a troca com as
// seções Obsidian/Agentes é cfgSwitchSection (nav funcional). Dados (fonte
// única = servidor, zero cache no FE): GET /api/settings/providers (read-only,
// SEM lock). Escritas: PUT /api/settings/providers/:id (upsert — patch de
// conhecido; criação exige baseURL+npm, D2 npm pré-preenchido) + DELETE :id (só
// o que a UI criou/patcheou — Remover aparece apenas para custom/overridden;
// basalt local NÃO é removível) + POST :id/test (SEMPRE 200 com
// {ok,status,latencyMs,message} — falha de conexão é RESULTADO, não erro HTTP;
// a message é literal congelado do BE, exibida sem alteração). 200 ⇒ `note` do
// BE (hint de reinício MANUAL — o site NUNCA reinicia opencode/serve sozinho; o
// botão de reinício vive na seção Agentes) + refetch silencioso SEM echo. Erros:
// o texto do BE é exibido COMO VEIO (decisão §5 do handoff — sem prefixo ou
// pontuação acrescentada; rede/timeout/caixa vazia ⇒ genérico do FE).
// CARD DO MOTOR (basalt — isLocalManaged): o estado em tempo real é a máquina
// "Controle do Qwen4" (polling D6 ligado/desligado por pvEnter/pvDeactivate;
// refs do card = modelCardRefs). Iniciar/Parar exigem confirmação INLINE nos
// DOIS (D7 — redação congelada; cancelar ⇒ zero POSTs; Esc fecha a barra e
// devolve o foco ao gatilho). O 409 de lock do motor exibe a literal do BE
// (modelErrorMsgRaw). O basalt vive SÓ no card — a lista genérica exclui
// isLocalManaged (sem duplicação). Segredos: o valor da chave nunca é lido/exibido
// (apenas hasKey do GET); o checkbox "Limpar chave" só habilita com hasKey:true
// (D8); o form do basalt só oferece name+models (baseURL é infra do site — patch
// é 400 no BE). Validação é 100% do servidor (precedente §3.7.5 — o FE não
// duplica validação). FE implementado contra o contrato congelado (a integração
// real é responsabilidade do QA).

// ---- literais ----
const PV_NPM_DEFAULT = '@ai-sdk/openai-compatible'; // D2 — pré-preenchido no form de criação (editável)
const PV_NEW = 'Novo provedor';
const PV_EDIT = 'Editar';
const PV_REMOVE = 'Remover';
const PV_TEST = 'Testar';
const PV_TESTING = 'Testando…';
const PV_SAVE = CFG_SAVE;      // 'Salvar' — mesmo vocabulário das seções Obsidian/Agentes
const PV_SAVING = CFG_SAVING;  // 'Salvando…'
const PV_REMOVING = 'Removendo…';
const PV_CANCEL = 'Cancelar';
const PV_ENGINE_TITLE = 'Motor Qwen4 — engine local gerenciado pelo site (basalt)';
const PV_ENGINE_START = 'Iniciar';
const PV_ENGINE_STOP = 'Parar';
const PV_CONFIRM_KEEP = 'Cancelar';
const PV_CONFIRM_GO = 'Confirmar';
// D7 — redação CONGELADA (handoff §2.1): a semântica é regra de negócio; o FE
// não inventa alternativa. Os DOIS botões do card exigem confirmação prévia.
const PV_CONFIRM_START_TEXT = 'Iniciar vai carregar o modelo local na GPU (~25–60 s) e consome recursos de GPU. Confirma?';
const PV_CONFIRM_STOP_TEXT = 'Parar vai encerrar o processo local do Qwen4 — turnos em andamento podem ser interrompidos, inclusive no site e em outros consumidores do engine local (TUI). Confirma?';
// Remoção: sem literal congelado no contrato — redação do repo (padrão ag: ação
// explícita com o id interpolado + "Continuar?").
function pvRemoveConfirmText(id) {
  return 'Remover o provedor «' + id + '»? Ele sai da lista e a chave salva no site é apagada. Continuar?';
}
const PV_SAVED = '✓ Provedores salvos.'; // fallback quando o 200 vem SEM note
const PV_REMOVE_DONE = '✓ Provedor removido.'; // idem (o note do BE é o hint de reinício)
const PV_KEY_WITH = 'chave salva no site';
const PV_KEY_WITHOUT = 'sem chave';
const PV_KEY_LOCAL = 'chave local — não necessária'; // provedor isLocalManaged (basalt)
const PV_EMPTY = 'Nenhum provedor retornado.';
const PV_STATUS_LOADING = 'Carregando provedores…';
const PV_BADGE_DEFAULT = 'Padrão'; // mesmo vocabulário da seção Agentes
const PV_BADGE_CUSTOM = 'Customizado'; // custom OU overridden (§1)
const PV_ERR_LIST_GENERIC = '⚠ Não foi possível carregar os provedores.';
const PV_ERR_SAVE_GENERIC = '⚠ Falha ao salvar — tente novamente.';
const PV_ERR_REMOVE_GENERIC = '⚠ Falha ao remover — tente novamente.';
const PV_ERR_TEST_GENERIC = '⚠ Falha ao testar — tente novamente.';
const PV_ID_HINT = 'minúsculas, dígitos e hífens (até 64 caracteres)';
const PV_MODELS_HINT = 'um por linha — forma completa provider/model';
const PV_KEY_HINT = 'até 4096 caracteres — o site nunca exibe o valor da chave';

// ---- estado ----
let pvSeq = 0;               // sequência: descarta respostas órfãs (fechou painel / trocou de seção)
let pvProviders = [];        // fonte única: GET /api/settings/providers (zero cache no FE)
let pvListState = 'idle';    // 'idle' | 'carregando' | 'pronto' | 'erro'
let pvListErrorMessage = ''; // '' = genérica (rede/timeout/caixa vazia)
let pvLoaded = false;        // a carga já concluiu nesta visita (retry é EXPLÍCITO)
let pvFormState = 'hidden';  // 'hidden' | 'create' | 'edit'
let pvFormId = '';           // id do item em edição ('' na criação)
let pvOriginal = null;       // snapshot {name,npm,baseURL,models,hasKey,isLocalManaged} (diff → PUT parcial)
let pvSaving = false;        // PUT/DELETE em voo
let pvTestingId = '';        // id com POST :id/test em voo
let pvConfirmRemoveId = '';  // id aguardando confirmação na barra de remoção
let pvStatusText = '';       // linha ÚNICA de status (role=status polite)
let pvStatusKind = '';       // '' | 'ok' | 'err'

// Trava de ciclo (cfgRequestClose/cfgFocusableNodes): operação em voo ou carga
// da lista bloqueia fechar o painel e o ciclo de Tab.
function pvBusy() {
  return pvSaving || pvListState === 'carregando' || !!pvTestingId;
}

// Reset total na ABERTURA do painel (cfgOpenPanel) — a lista recarrega na 1ª
// visita à seção; o polling do motor só liga com a seção aberta (D6).
function pvResetForOpen() {
  pvSeq++;
  pvProviders = [];
  pvListState = 'idle';
  pvListErrorMessage = '';
  pvLoaded = false;
  pvFormState = 'hidden';
  pvFormId = '';
  pvOriginal = null;
  pvSaving = false;
  pvTestingId = '';
  pvConfirmRemoveId = '';
  pvStatusText = '';
  pvStatusKind = '';
}

// Saída da seção (cfgSwitchSection) OU fechamento do painel (cfgClosePanel): o
// polling para (D6), as refs do card morrem (modelRenderCard vira no-op), a
// barra de confirmação do motor some (D7) e o seq descarta respostas em voo.
// Form/barra de remoção voltam ao inicial — reabrir refaz tudo. Itens já
// carregados e pvLoaded PERSISTEM (a visita seguinte não recarrega sozinha).
function pvDeactivate() {
  modelPollActive = false;
  clearTimeout(modelPollTimer);
  modelPollTimer = null;
  modelCardRefs = null;
  modelConfirmKind = null;
  pvSeq++;
  pvSaving = false;
  pvTestingId = '';
  pvConfirmRemoveId = '';
  pvFormState = 'hidden';
  pvFormId = '';
  pvOriginal = null;
  if (pvListState === 'carregando') { pvListState = 'idle'; pvListErrorMessage = ''; }
}

// Entrada na seção: refs do card + polling IMEDIATO do motor (D6) + carga da
// lista na 1ª visita por abertura (retries são sempre explícitos — linha
// própria com "Tentar de novo").
function pvEnter() {
  if (!cfgPanel) return;
  modelCardRefs = cfgPanel.pv.engine;
  modelPollActive = true;
  pvRender();
  modelPollImmediate(); // GET /api/model imediato; o ciclo 5s/2s continua a partir daqui
  if (!pvLoaded && pvListState === 'idle' && !pvBusy()) pvLoad();
}

// ---- carga da lista (fonte única = GET; SEM lock no BE) ----
// O seq guarda contra fechamento/reabertura/troca de seção entre pedido e
// resposta (resposta órfã é descartada sem tocar o estado).
function pvLoad() {
  const seq = pvSeq;
  pvListState = 'carregando';
  pvListErrorMessage = '';
  pvRender();
  agFetchJSON('/api/settings/providers', 'GET', undefined, CFG_GET_TIMEOUT_MS).then((r) => {
    if (!cfgPanel || cfgSection !== 'provedores' || seq !== pvSeq) return; // órfã
    if (!r.ok || !r.data || !Array.isArray(r.data.providers)) {
      pvListState = 'erro';
      // Texto do BE COMO VEIO (sem modelMsgClean — decisão §5 do handoff).
      pvListErrorMessage = r.data && typeof r.data.error === 'string' ? r.data.error.trim() : '';
    } else {
      pvApplyProviders(r.data.providers);
      pvListState = 'pronto';
      pvLoaded = true;
    }
    pvRender();
  });
}
function pvRetryList() {
  if (!cfgPanel || cfgSection !== 'provedores' || pvBusy()) return;
  pvLoad();
}

// Parse defensivo POR item (C32 — descarta entrada não-objecto/id não-string;
// defaults seguros nos campos opcionais — o render nunca quebra com shape
// inesperado). A ordem do BE é preservada (config resolvido → customs
// alfabéticos — §1) — o FE NÃO reordena nem hardcode.
function pvApplyProviders(list) {
  const next = [];
  for (const p of list) {
    if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !p.id) continue;
    next.push({
      id: p.id,
      name: typeof p.name === 'string' ? p.name : p.id,
      npm: typeof p.npm === 'string' ? p.npm : '',
      baseURL: typeof p.baseURL === 'string' ? p.baseURL : '',
      models: Array.isArray(p.models) ? p.models.filter((x) => typeof x === 'string') : [],
      hasKey: p.hasKey === true,
      isLocalManaged: p.isLocalManaged === true,
      custom: p.custom === true,
      overridden: p.overridden === true,
    });
  }
  pvProviders = next;
}

// ---- construção do DOM (uma vez por abertura — cfgBuildPanel chama) ----
// Seção completa: badge de escopo + card do motor (basalt) + linha ÚNICA de
// status + lista (cabeça com "Novo provedor") + barra de remoção + form.
// Controles permanentes ficam presos aqui; as linhas da lista são
// reconstruídas nos renders (pvRenderList) com restauração de foco.
function pvBuildSection() {
  const root = document.createElement('div');
  root.className = 'cfg-section pv-section';
  root.id = 'cfg-section-provedores';

  // Badge de escopo: as escritas desta seção miram a instância do site
  // (data\provider-overrides.json + .instance\) — mesma pílula das outras seções.
  const scopeRow = document.createElement('div');
  scopeRow.className = 'cfg-scope-row';
  const badge = document.createElement('span');
  badge.className = 'cfg-badge';
  badge.textContent = CFG_SCOPE_BADGE;
  scopeRow.appendChild(badge);

  const engine = pvBuildEngine();

  // Linha ÚNICA de ciclo de vida/feedback (precedente §3.3/§4.5/ag):
  // carregando, ✓ note do BE, ⚠ texto do BE. Erros de CARGA têm linha própria
  // (retry) — não duplicam aqui. Texto idêntico não é reescrito (C28).
  const status = document.createElement('div');
  status.className = 'pv-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.setAttribute('aria-atomic', 'true');

  const listHead = document.createElement('div');
  listHead.className = 'pv-list-head';
  const headText = document.createElement('span');
  headText.textContent = CFG_NAV_PROVIDERS;
  const newBtn = document.createElement('button');
  newBtn.type = 'button';
  newBtn.className = 'hud-popover-btn';
  newBtn.textContent = PV_NEW;
  listHead.append(headText, newBtn);

  const list = document.createElement('div');
  list.className = 'pv-list';
  const errEl = agBuildErrorRow(); // retry próprio (mesma família visual da seção Agentes)
  const emptyEl = document.createElement('div');
  emptyEl.className = 'pv-empty';
  emptyEl.textContent = PV_EMPTY;
  emptyEl.hidden = true;

  // Barra ÚNICA de remoção (abaixo da lista): abre com o Remover de uma linha;
  // Confirmar ⇒ 1 DELETE; Cancelar ⇒ nada. Form e barra são contextos
  // EXCLUSIVOS (abrir um fecha o outro).
  const removeBar = document.createElement('div');
  removeBar.className = 'pv-confirm';
  removeBar.hidden = true;
  const removeText = document.createElement('span');
  removeText.className = 'pv-confirm-text';
  const removeKeep = document.createElement('button');
  removeKeep.type = 'button';
  removeKeep.className = 'hud-popover-btn';
  removeKeep.textContent = PV_CANCEL;
  const removeDo = document.createElement('button');
  removeDo.type = 'button';
  removeDo.className = 'hud-popover-btn pv-confirm-do';
  removeDo.textContent = PV_REMOVE;
  removeBar.append(removeText, removeKeep, removeDo);

  const form = pvBuildForm();

  root.append(scopeRow, engine.root, status, listHead, list, errEl.el, emptyEl, removeBar, form.el);

  // Fios dos controles permanentes.
  newBtn.addEventListener('click', () => pvOpenForm(null));
  errEl.retry.addEventListener('click', pvRetryList);
  removeKeep.addEventListener('click', () => {
    const id = pvConfirmRemoveId; // cancelar ⇒ NADA; foco de volta ao gatilho da linha
    pvConfirmRemoveId = '';
    pvRender();
    pvFocusRemoveTrigger(id);
  });
  removeDo.addEventListener('click', pvDoRemove);
  form.saveBtn.addEventListener('click', pvDoSave);
  form.cancelBtn.addEventListener('click', pvCloseForm);

  return {
    root, engine, status, newBtn, list, errEl, emptyEl,
    removeBar: { el: removeBar, text: removeText, keep: removeKeep, do: removeDo },
    form,
  };
}

// Card do motor (basalt): o DOM que a máquina "Controle do Qwen4" escreve
// (modelRenderCard: dataset.state, valor, linha, title, habilitação dos botões)
// + a barra de confirmação D7. Iniciar/Parar NÃO fazem POST direto — abrem a
// barra; Confirmar emite exatamente 1 POST (modelDoStart/modelDoStop);
// Cancelar/Esc ⇒ zero POSTs. Editar abre o form do basalt (só name+models).
function pvBuildEngine() {
  const root = document.createElement('div');
  root.className = 'pv-engine';
  root.id = 'pv-engine-card';

  const head = document.createElement('div');
  head.className = 'pv-engine-head';
  const dot = document.createElement('span');
  dot.className = 'pv-engine-dot';
  dot.setAttribute('aria-hidden', 'true');
  const title = document.createElement('span');
  title.className = 'pv-engine-title';
  title.textContent = PV_ENGINE_TITLE;
  const value = document.createElement('span');
  value.className = 'pv-engine-value';
  value.textContent = MODEL_VALUES[modelDisplayState]; // a máquina pinta no primeiro render
  head.append(dot, title, value);

  // Meta da linha basalt (nome · models · chave) — do item da GET quando
  // presente; defaults honestos enquanto a lista não carga.
  const meta = document.createElement('div');
  meta.className = 'pv-engine-meta';
  meta.textContent = 'basalt';

  const line = document.createElement('div');
  line.className = 'pm-line';
  line.hidden = true;

  const controls = document.createElement('div');
  controls.className = 'pv-engine-controls';
  const startBtn = document.createElement('button');
  startBtn.type = 'button';
  startBtn.className = 'hud-popover-btn';
  startBtn.textContent = PV_ENGINE_START;
  const stopBtn = document.createElement('button');
  stopBtn.type = 'button';
  stopBtn.className = 'hud-popover-btn';
  stopBtn.textContent = PV_ENGINE_STOP;
  const editBtn = document.createElement('button');
  editBtn.type = 'button';
  editBtn.className = 'hud-popover-btn';
  editBtn.textContent = PV_EDIT;
  editBtn.setAttribute('aria-label', PV_EDIT + ' — ' + PV_ENGINE_TITLE);
  controls.append(startBtn, stopBtn, editBtn);

  // Barra de confirmação D7 (mesma família visual da .ag-confirm).
  const confirm = document.createElement('div');
  confirm.className = 'pv-confirm';
  confirm.hidden = true;
  const confirmText = document.createElement('span');
  confirmText.className = 'pv-confirm-text';
  const confirmKeep = document.createElement('button');
  confirmKeep.type = 'button';
  confirmKeep.className = 'hud-popover-btn';
  confirmKeep.textContent = PV_CONFIRM_KEEP;
  const confirmGo = document.createElement('button');
  confirmGo.type = 'button';
  confirmGo.className = 'hud-popover-btn';
  confirmGo.textContent = PV_CONFIRM_GO;
  confirm.append(confirmText, confirmKeep, confirmGo);

  root.append(head, meta, line, controls, confirm);

  // Fios D7: os botões abrem a barra (foco no Confirmar); cancelar devolve o
  // foco ao gatilho; Confirmar emite o POST do ciclo em curso (a barra some
  // antes — o novo estado do motor renderiza por cima).
  startBtn.addEventListener('click', () => {
    modelConfirmKind = 'start';
    pvRenderEngine();
    confirmGo.focus();
  });
  stopBtn.addEventListener('click', () => {
    modelConfirmKind = 'stop';
    pvRenderEngine();
    confirmGo.focus();
  });
  confirmKeep.addEventListener('click', () => {
    const trigger = modelConfirmKind === 'start' ? startBtn : stopBtn;
    modelConfirmKind = null; // cancelar ⇒ NENHUM POST (D7)
    pvRenderEngine();
    if (trigger && !trigger.disabled) trigger.focus();
  });
  confirmGo.addEventListener('click', () => {
    const kind = modelConfirmKind;
    modelConfirmKind = null;
    pvRenderEngine();
    if (kind === 'start') modelDoStart();
    else if (kind === 'stop') modelDoStop();
  });
  editBtn.addEventListener('click', () => {
    const p = pvProviders.find((x) => x.isLocalManaged);
    if (p) pvOpenForm(p.id); // basalt é o único isLocalManaged (contrato §1)
  });

  return { root, dot, title, value, meta, line, startBtn, stopBtn, editBtn, confirm, confirmText, confirmKeep, confirmGo };
}

// ---- render ----
// Render geral da seção: card do motor + lista + barra de remoção + form +
// status. Rede de segurança de foco espelha agRender (o rebuild das linhas
// remove o botão focado ⇒ foco volta ao container, nunca cai no body) +
// reposiciona o painel (a altura muda por estado).
function pvRender() {
  if (!cfgPanel) return;
  pvRenderEngine();
  pvRenderList();
  pvRenderRemoveBar();
  pvRenderForm();
  pvRenderStatus();
  const af = document.activeElement;
  if (af && af !== cfgPanel.root && (af === document.body || !document.contains(af) || af.disabled || (cfgPanel.root.contains(af) && af.offsetParent === null))) {
    cfgPanel.root.focus();
  }
  cfgPositionPanel();
}

// Card do motor: barra D7 + máquina (modelRenderCard) + Editar (só com a
// lista PRONTA — o item basalt precisa existir para o form) + meta da linha.
function pvRenderEngine() {
  if (!cfgPanel) return;
  const e = cfgPanel.pv.engine;
  // barra de confirmação (D7): visível só com a seção aberta E.kind pendente
  e.confirm.hidden = !(modelConfirmKind && modelCardRefs === e);
  e.confirmText.textContent = modelConfirmKind === 'stop' ? PV_CONFIRM_STOP_TEXT : PV_CONFIRM_START_TEXT;
  // estado do motor (valor/linha/botões/title/dataset) — a máquina escreve
  modelRenderCard(modelDisplayState);
  const basalt = pvProviders.find((x) => x.isLocalManaged) || null;
  e.editBtn.disabled = pvListState !== 'pronto' || !basalt;
  // meta: nome · models · chave — defaults honestos sem a GET
  const name = basalt && basalt.name ? basalt.name : 'basalt';
  const models = basalt ? basalt.models : [];
  const modelsText = models.length ? models.length + (models.length === 1 ? ' modelo' : ' modelos') : 'sem modelos';
  const keyText = basalt && basalt.hasKey ? PV_KEY_WITH : PV_KEY_LOCAL;
  const metaText = [name, modelsText, keyText].join(' · ');
  if (e.meta.textContent !== metaText) e.meta.textContent = metaText;
}

// Lista: linhas reconstruídas a cada render (o rebuild remove o botão focado —
// id + ação lembrados e restaurados, mesmo padrão de agRenderList). O basalt
// (isLocalManaged) NÃO entra aqui — vive só no card do motor. Vazio só com
// carga PRONTA e lista visível vazia; falha NÃO mostra vazio (mostra o retry).
function pvRenderList() {
  const pv = cfgPanel.pv;
  pv.errEl.el.hidden = pvListState !== 'erro';
  if (pvListState === 'erro') {
    // Texto do BE COMO VEIO (sem prefixo/pontuação acrescentados — decisão §5).
    pv.errEl.text.textContent = pvListErrorMessage || PV_ERR_LIST_GENERIC;
  }
  const visible = pvListState === 'pronto' ? pvProviders.filter((x) => !x.isLocalManaged) : [];
  pv.emptyEl.hidden = !(pvListState === 'pronto' && visible.length === 0);
  const active = document.activeElement;
  let restoreId = '';
  let restoreAction = '';
  if (active && active !== document.body && pv.list.contains(active)) {
    const row = active.closest('.pv-row');
    if (row) {
      restoreId = row.dataset.id || '';
      restoreAction = active.dataset.action || '';
    }
  }
  const busy = pvBusy();
  pv.list.replaceChildren();
  for (const p of visible) pv.list.appendChild(pvBuildRow(p, busy));
  if (restoreId && restoreAction) {
    const row = pv.list.querySelector('.pv-row[data-id="' + restoreId + '"]');
    const btn = row && row.querySelector('button[data-action="' + restoreAction + '"]');
    if (btn && !btn.disabled) btn.focus();
  }
  pv.newBtn.disabled = busy;
}

// Linha da lista: nome + badge (Padrão/Customizado) + meta (id · npm · baseURL ·
// models) + chave (hasKey) + ações [Testar] [Editar] [Remover]. Remover só para
// o que a UI criou/patcheou (custom||overridden — contrato §3: base não
// patcheada ⇒ 400 `provedor desconhecido` é o comportamento honesto; o botão
// nem aparece). Em voo (pvBusy) as ações ficam desabilitadas.
function pvBuildRow(p, busy) {
  const row = document.createElement('div');
  row.className = 'pv-row';
  row.dataset.id = p.id;

  const main = document.createElement('div');
  main.className = 'pv-row-main';
  const nameLine = document.createElement('div');
  nameLine.className = 'pv-row-name-line';
  const nameEl = document.createElement('span');
  nameEl.className = 'pv-row-name';
  nameEl.textContent = p.name || p.id;
  const badgeEl = document.createElement('span');
  badgeEl.className = 'pv-badge';
  badgeEl.textContent = (p.custom || p.overridden) ? PV_BADGE_CUSTOM : PV_BADGE_DEFAULT;
  nameLine.append(nameEl, badgeEl);
  const metaEl = document.createElement('div');
  metaEl.className = 'pv-row-meta';
  const modelsText = p.models.length ? p.models.join(', ') : 'sem modelos';
  metaEl.textContent = [p.id, p.npm || 'sem pacote npm', p.baseURL || 'sem URL base', modelsText].join(' · ');
  const keyEl = document.createElement('div');
  keyEl.className = 'pv-row-key';
  keyEl.textContent = p.hasKey ? PV_KEY_WITH : PV_KEY_WITHOUT;
  main.append(nameLine, metaEl, keyEl);

  const actions = document.createElement('div');
  actions.className = 'pv-row-actions';
  const testBtn = pvRowButton(PV_TEST, 'test', busy, () => pvDoTest(p.id));
  testBtn.setAttribute('aria-label', PV_TEST + ' — ' + p.id);
  const editBtn = pvRowButton(PV_EDIT, 'edit', busy, () => pvOpenForm(p.id));
  editBtn.setAttribute('aria-label', PV_EDIT + ' — ' + p.id);
  actions.append(testBtn, editBtn);
  if (p.custom || p.overridden) {
    const removeBtn = pvRowButton(PV_REMOVE, 'remove', busy, () => pvAskRemove(p.id));
    removeBtn.classList.add('pv-btn-remove'); // tom de erro — ação destrutiva
    actions.appendChild(removeBtn);
  }

  row.append(main, actions);
  return row;
}
function pvRowButton(label, action, busy, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'hud-popover-btn';
  b.textContent = label;
  b.dataset.action = action;
  b.disabled = busy;
  b.addEventListener('click', onClick);
  return b;
}

// Barra ÚNICA de remoção: visível só com id pendente; texto com o id
// interpolado; Confirmar desabilita em voo (pvDoRemove re-valida).
function pvRenderRemoveBar() {
  const pv = cfgPanel.pv;
  const id = pvConfirmRemoveId;
  pv.removeBar.el.hidden = !id;
  if (!id) return;
  pv.removeBar.text.textContent = pvRemoveConfirmText(id);
  pv.removeBar.do.disabled = pvBusy();
}

// Foco de volta ao botão Remover da linha (rebuilt em pvRender) — se a linha
// sumiu (reload concorrente), a rede de segurança de pvRender cobre.
function pvFocusRemoveTrigger(id) {
  if (!cfgPanel || !id) return;
  const row = cfgPanel.pv.list.querySelector('.pv-row[data-id="' + id + '"]');
  const btn = row && row.querySelector('button[data-action="remove"]');
  if (btn && !btn.disabled) btn.focus();
}

// ---- form (Criar/Editar) ----
// Campo único de formulário (wrap .cfg-field + label + input). hint é opcional.
function pvBuildField(inputId, labelText, hintText) {
  const wrap = document.createElement('div');
  wrap.className = 'cfg-field';
  const label = document.createElement('label');
  label.className = 'cfg-label';
  label.setAttribute('for', inputId);
  label.textContent = labelText;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'cfg-input';
  input.id = inputId;
  wrap.append(label, input);
  if (hintText) {
    const hint = document.createElement('div');
    hint.className = 'cfg-hint';
    hint.textContent = hintText;
    wrap.appendChild(hint);
  }
  return { wrap, input };
}

// Form: id/name/npm/base/models/chave + "Limpar chave salva" + [Cancelar]
// [Salvar]. Estados: 'hidden' | 'create' | 'edit'. Diferença entre eles vive
// no snapshot pvOriginal (diff → corpo parcial do PUT). Regras de campo são
// 100% do servidor (precedente §3.7.5 — o FE não duplica validação; os dois
// guard do FE: Salvar desabilitado com id vazio na criação — é o alvo da
// escrita — e os campos locais desabilitados/ocultos por estado).
function pvBuildForm() {
  const el = document.createElement('div');
  el.className = 'pv-form';
  el.hidden = true;

  const title = document.createElement('div');
  title.className = 'pv-form-title';
  title.textContent = PV_NEW;

  const idField = pvBuildField('pv-in-id', 'Id', PV_ID_HINT);
  const nameField = pvBuildField('pv-in-name', 'Nome');
  const npmField = pvBuildField('pv-in-npm', 'Pacote npm');
  const baseField = pvBuildField('pv-in-base', 'URL base', 'http:// ou https://');

  // models: textarea (1 por linha — forma COMPLETA provider/model, D5).
  const modelsField = document.createElement('div');
  modelsField.className = 'cfg-field';
  const modelsLabel = document.createElement('label');
  modelsLabel.className = 'cfg-label';
  modelsLabel.setAttribute('for', 'pv-in-models');
  modelsLabel.textContent = 'Modelos';
  const modelsTa = document.createElement('textarea');
  modelsTa.className = 'cfg-input pv-textarea';
  modelsTa.id = 'pv-in-models';
  modelsTa.rows = 3;
  const modelsHint = document.createElement('div');
  modelsHint.className = 'cfg-hint';
  modelsHint.textContent = PV_MODELS_HINT;
  modelsField.append(modelsLabel, modelsTa, modelsHint);

  const keyField = pvBuildField('pv-in-key', 'Chave (API Key)', PV_KEY_HINT);
  keyField.input.type = 'password';
  keyField.input.setAttribute('autocomplete', 'new-password');
  // Em edição, campo nasce SEMPRE vazio (o segredo jamais é lido/exibido —
  // D8): em branco não altera a chave (contrato §2: "PRESERVA"); o checkbox
  // abaixo é o canal de remoção. Placeholder é a instrução honesta.
  keyField.input.placeholder = 'em branco não altera a chave';

  const clearRow = document.createElement('div');
  clearRow.className = 'pv-clear-row';
  const clearCb = document.createElement('input');
  clearCb.type = 'checkbox';
  clearCb.id = 'pv-in-clearkey';
  const clearLabel = document.createElement('label');
  clearLabel.className = 'cfg-label';
  clearLabel.setAttribute('for', 'pv-in-clearkey');
  clearLabel.textContent = 'Limpar chave salva';
  clearRow.append(clearCb, clearLabel);

  const actions = document.createElement('div');
  actions.className = 'pv-form-actions';
  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'hud-popover-btn hud-popover-btn-save';
  saveBtn.textContent = PV_SAVE;
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'hud-popover-btn';
  cancelBtn.textContent = PV_CANCEL;
  actions.append(saveBtn, cancelBtn);

  el.append(title, idField.wrap, nameField.wrap, npmField.wrap, baseField.wrap, modelsField, keyField.wrap, clearRow, actions);
  el.noValidate = true;

  // Fios: input/checkbox re-renderizam (dirty + gating). Os campos locais do
  // basalt nunca são enviados (pvCollectBody) — não precisam de listener.
  for (const inp of [idField.input, nameField.input, npmField.input, baseField.input, modelsTa, keyField.input]) {
    inp.addEventListener('input', () => { if (pvFormState !== 'hidden') pvRender(); });
  }
  clearCb.addEventListener('change', () => { if (pvFormState !== 'hidden') pvRender(); });

  return {
    el, title,
    idInput: idField.input, idField: idField.wrap,
    nameInput: nameField.input,
    npmInput: npmField.input, npmField: npmField.wrap,
    baseInput: baseField.input, baseField: baseField.wrap,
    modelsTa, modelsField,
    keyInput: keyField.input, keyField: keyField.wrap,
    clearRow, clearCb,
    saveBtn, cancelBtn,
  };
}

// Form é do basalt somente em EDIÇÃO do item isLocalManaged (create nunca é).
function pvFormIsLocal() {
  return pvFormState === 'edit' && !!pvOriginal && pvOriginal.isLocalManaged;
}

// Abrir o form: create ⇒ campos vazios + npm pré-preenchido (D2) + id focado e
// editável; edit ⇒ snapshot do snapshot + campos filled + id DESABILITADO
// (alvo da escrita). Contextos exclusivos: abrir o form fecha a barra de
// remoção (e vice-versa — pvAskRemove). Local ⇒ só name+models visíveis.
function pvOpenForm(id) {
  if (!cfgPanel || pvBusy()) return;
  const p = id ? pvProviders.find((x) => x.id === id) : null;
  if (id && !p) return; // linha sumiu (reload concorrente) — nada a fazer
  const f = cfgPanel.pv.form;
  pvConfirmRemoveId = '';
  pvSetStatus('', ''); // feedback é por ação — abrir o form limpa o anterior
  if (p) {
    pvFormState = 'edit';
    pvFormId = p.id;
    pvOriginal = {
      name: p.name || '',
      npm: p.npm || '',
      baseURL: p.baseURL || '',
      models: p.models.slice(),
      hasKey: p.hasKey,
      isLocalManaged: p.isLocalManaged,
    };
    f.idInput.value = p.id;
    f.nameInput.value = p.name || '';
    f.npmInput.value = p.npm || '';
    f.baseInput.value = p.baseURL || '';
    f.modelsTa.value = p.models.join('\n');
    f.keyInput.value = ''; // segredo JAMAIS é lido/exibido (D8)
    f.clearCb.checked = false;
  } else {
    pvFormState = 'create';
    pvFormId = '';
    pvOriginal = null;
    f.idInput.value = '';
    f.nameInput.value = '';
    f.npmInput.value = PV_NPM_DEFAULT; // D2 — editável
    f.baseInput.value = '';
    f.modelsTa.value = '';
    f.keyInput.value = '';
    f.clearCb.checked = false; // criação: sem chave anterior a limpar
  }
  const local = pvFormIsLocal();
  f.npmField.hidden = local;
  f.baseField.hidden = local;
  f.keyField.hidden = local;
  f.clearRow.hidden = local;
  pvRender();
  (pvFormState === 'create' ? f.idInput : f.nameInput).focus(); // create ⇒ id; edit ⇒ nome (o id está desabilitado em edit — foco ali seria no-op)
}

// Fechar o form (Cancelar): descarta valores, foco de volta em "Novo provedor"
// (rede de segurança de pvRender cobre o botão desabilitado em voo).
function pvCloseForm() {
  if (!cfgPanel || pvFormState === 'hidden') return;
  pvFormState = 'hidden';
  pvFormId = '';
  pvOriginal = null;
  pvRender();
  cfgPanel.pv.newBtn.focus();
}

// Parse de models: 1 por linha, trim, descarta vazias. Sem validação de
// formato no FE (é regra do servidor — 400 `modelo indisponível: <modelo>`
// aparece verbatim na linha de status).
function pvParseModels(text) {
  return text.split('\n').map((l) => l.trim()).filter(Boolean);
}

// Dirty: create ⇒ id vazio (trim) ⇒ Salvar desabilitado (único guard do FE —
// editável, é o alvo da escrita). edit ⇒ qualquer campo difere do snapshot
// (npm/base NÃO contam para o basalt — campos ocultos; apiKey não-vazio ou
// Limpar ligado também contam).
function pvFormDirty() {
  const f = cfgPanel.pv.form;
  if (pvFormState === 'create') return f.idInput.value.trim() !== '';
  if (!pvOriginal) return false;
  const local = pvFormIsLocal();
  if (f.nameInput.value !== (pvOriginal.name || '')) return true;
  if (!local) {
    if (f.npmInput.value !== (pvOriginal.npm || '')) return true;
    if (f.baseInput.value !== (pvOriginal.baseURL || '')) return true;
  }
  const nextModels = pvParseModels(f.modelsTa.value).join('\n');
  if (nextModels !== pvOriginal.models.join('\n')) return true;
  if (f.keyInput.value.trim() !== '') return true;
  if (f.clearCb.checked) return true;
  return false;
}

// Corpo do PUT (contrato §2): TODOS os campos opcionais; id fica na ROTA.
// create ⇒ envia o que foi preenchido (servidor valida — `criação de provedor
// exige baseURL e npm` aparece verbatim se faltar). edit ⇒ SOMENTE o que
// mudou (patch parcial). apiKey: em branco NUNCA vai (PRESERVA o segredo);
// Sem mutex FE apiKey×clearKey (decisão registrada — validação é do servidor;
// os dois enviados ⇒ 400 literal exibido).
function pvCollectBody() {
  const f = cfgPanel.pv.form;
  const body = {};
  const local = pvFormIsLocal();
  if (pvFormState === 'edit') {
    if (f.nameInput.value !== (pvOriginal.name || '')) body.name = f.nameInput.value;
    if (!local) {
      if (f.npmInput.value !== (pvOriginal.npm || '')) body.npm = f.npmInput.value;
      if (f.baseInput.value !== (pvOriginal.baseURL || '')) body.baseURL = f.baseInput.value;
    }
    const nextModels = pvParseModels(f.modelsTa.value);
    if (nextModels.join('\n') !== pvOriginal.models.join('\n')) body.models = nextModels;
  } else {
    const name = f.nameInput.value.trim();
    if (name) body.name = name;
    const npm = f.npmInput.value.trim();
    if (npm) body.npm = npm;
    const base = f.baseInput.value.trim();
    if (base) body.baseURL = base;
    const models = pvParseModels(f.modelsTa.value);
    if (models.length) body.models = models;
  }
  const apiKey = f.keyInput.value.trim();
  if (apiKey) body.apiKey = apiKey;
  if (pvFormState === 'edit' && f.clearCb.checked) body.clearKey = true;
  return body;
}

// Gating do form: hidden por estado; Salvar desabilitado sem dirty ou em voo
// (texto vira "Salvando…"); Cancelar desabilitado em voo; id DESABILITADO em
// edição (alvo da escrita); "Limpar chave" só habilita com hasKey:true na
// origem (D8) — nunca em criação. Campos do basalt: ocultos pelo pvOpenForm.
function pvRenderForm() {
  const f = cfgPanel.pv.form;
  f.el.hidden = pvFormState === 'hidden';
  if (pvFormState === 'hidden') return;
  f.title.textContent = pvFormState === 'edit' ? PV_EDIT + ': ' + pvFormId : PV_NEW;
  const locked = pvSaving;
  f.saveBtn.disabled = locked || !pvFormDirty();
  f.saveBtn.textContent = pvSaving ? PV_SAVING : PV_SAVE;
  f.cancelBtn.disabled = locked;
  f.idInput.disabled = pvFormState === 'edit';
  const local = pvFormIsLocal();
  f.clearCb.disabled = pvFormState !== 'edit' || !!local || !pvOriginal || !pvOriginal.hasKey;
}

// Salvar (PUT /api/settings/providers/:id — upsert): corpo do diff (create ou
// patch parcial); em voo o form trava ("Salvando…", focusable bloqueado).
// Sucesso: `note` do BE (hint de reinício MANUAL) OU fallback PV_SAVED na
// linha única; form fecha; refetch SILENCIOSO (a lista re-renderiza; o
// snapshot do form morre junto). Erro: texto do BE COMO VEIO (pvErrText —
// rede/timeout/caixa vazia ⇒ genérico); form PERMANECE valores (não destrói o
// trabalho); foco no Salvar. Sem echo — o estado real vem do refetch.
function pvDoSave() {
  if (!cfgPanel || pvSaving || !pvFormDirty()) return;
  const f = cfgPanel.pv.form;
  const id = pvFormState === 'edit' ? pvFormId : f.idInput.value.trim();
  if (!id) return;
  const body = pvCollectBody();
  const seq = pvSeq;
  pvSaving = true;
  pvSetStatus('', '');
  pvRender();
  agFetchJSON('/api/settings/providers/' + encodeURIComponent(id), 'PUT', body, CFG_PUT_TIMEOUT_MS).then((r) => {
    if (seq !== pvSeq || !cfgPanel) return; // órfão (painel fechado/trocado)
    pvSaving = false;
    if (!r.ok) {
      pvSetStatus(pvErrText(r.data, PV_ERR_SAVE_GENERIC), 'err');
      pvRender();
      if (!f.saveBtn.disabled) f.saveBtn.focus();
      return;
    }
    pvCloseForm();
    pvSetStatus(pvNote(r.data) || PV_SAVED, 'ok');
    pvLoad(); // refetch silencioso — nova fonte única
  });
}

// Remoção: barra ÚNICA (abaixo da lista). Confirmar emite EXATAMENTE 1 DELETE;
// em erro a barra PERMANECE (texto do BE COMO VEIO — pvErrText) para o usuário
// poder repetir/cauteladosmente desistir; Cancelar fecha sem efeito (foco de
// volta ao gatilho da linha — pvFocusRemoveTrigger). Sem echo no 200: note ou
// fallback PV_REMOVE_DONE + refetch.
function pvAskRemove(id) {
  if (!cfgPanel || pvBusy() || !id) return;
  pvFormState = 'hidden'; // contextos exclusivos — o form fecha
  pvFormId = '';
  pvOriginal = null;
  pvConfirmRemoveId = id;
  pvSetStatus('', '');
  pvRender();
  const keep = cfgPanel.pv.removeBar.keep;
  if (keep && !keep.disabled) keep.focus();
}

function pvDoRemove() {
  if (!cfgPanel || pvSaving || !pvConfirmRemoveId) return;
  const id = pvConfirmRemoveId;
  const seq = pvSeq;
  pvSaving = true;
  pvSetStatus('', '');
  pvRender();
  agFetchJSON('/api/settings/providers/' + encodeURIComponent(id), 'DELETE', undefined, CFG_PUT_TIMEOUT_MS).then((r) => {
    if (seq !== pvSeq || !cfgPanel) return;
    pvSaving = false;
    if (!r.ok) {
      pvSetStatus(pvErrText(r.data, PV_ERR_REMOVE_GENERIC), 'err');
      pvRender();
      const doBtn = cfgPanel.pv.removeBar.do;
      if (doBtn && !doBtn.disabled) doBtn.focus();
      return;
    }
    pvConfirmRemoveId = '';
    pvSetStatus(pvNote(r.data) || PV_REMOVE_DONE, 'ok');
    pvLoad();
  });
}

// Testar (POST /api/settings/providers/:id/test — SEM lock, SIEmpre 200): a
// `message` é literal congelado do BE — exibida SEM alteração; o tom (ok/err)
// vem de `data.ok`, NÃO do status HTTP (falha de conexão é resultado). Em
// voo a linha fica desabilitada via pvTestandoId (pvBusy). Rede/timeout do
// request ⇒ genérico do FE.
function pvDoTest(id) {
  if (!cfgPanel || pvTestingId || !id) return;
  pvTestingId = id;
  pvSetStatus('', '');
  pvRender();
  agFetchJSON('/api/settings/providers/' + encodeURIComponent(id) + '/test', 'POST', undefined, CFG_TEST_TIMEOUT_MS).then((r) => {
    if (!cfgPanel || pvTestingId !== id) return;
    pvTestingId = '';
    if (!r.ok || !r.data || typeof r.data.message !== 'string') {
      pvSetStatus(pvErrText(r.data, PV_ERR_TEST_GENERIC), 'err');
    } else {
      // message VERBATIM (decisão §5 do handoff — sem modelMsgClean); tom por ok
      pvSetStatus(r.data.message.trim(), r.data.ok === true ? 'ok' : 'err');
    }
    pvRender();
  });
}

// ---- status único ----
// linha única (role=status polite): '' | 'ok' (✓ — nota/hint do BE ou literal
// local) | 'err' (⚠ — texto do BE verbatim ou genérico do FE). Sem duplicação
// com errEl da carga (linha própria + "Tentar de novo") e com as barras (contextos próprios).
function pvSetStatus(text, kind) {
  pvStatusText = typeof text === 'string' ? text.trim() : '';
  pvStatusKind = pvStatusText ? (kind === 'ok' ? 'ok' : 'err') : '';
  if (cfgPanel) pvRenderStatus();
}

// note do 200 (hint de reinício manual do BE — o site NUNCA reinicia
// opencode/serve sozinho; o hint é informação, não ação automática do FE).
function pvNote(data) {
  return data && typeof data.note === 'string' ? data.note.trim() : '';
}

// erro: texto do BE COMO VEIO (sem prefixo, sem pontuação acrescentada —
// decisão §5 do handoff); rede/timeout/caixa vazia ⇒ genérico do FE.
function pvErrText(data, generic) {
  return data && typeof data.error === 'string' && data.error.trim() ? data.error.trim() : generic;
}

function pvRenderStatus() {
  const pv = cfgPanel.pv;
  pv.status.hidden = !pvStatusText;
  pv.status.textContent = pvStatusText;
  pv.status.className = 'pv-status'
    + (pvStatusKind === 'ok' ? ' pv-status-success' : '')
    + (pvStatusKind === 'err' ? ' pv-status-error' : '')
    + (pvStatusKind === '' && pvStatusText ? ' pv-status-pulse' : '');
}

// ============ Fallback de provedor (demanda fallback-provedor-cota, §6) ============
// Estado por agente vindo de GET /api/fallback (contrato §1/§2 — ZERO cache no
// FE: o servidor é a verdade; consultado no boot do connect() e re-consultado
// a cada evento SSE `fallback`). TODO texto visível é montado AQUI a partir de
// state/reason/from/to (borda 11 — o servidor nunca envia texto pronto).
const fallbackMap = new Map();       // agentId → entrada crua do servidor
const fallbackHidden = new Map();    // agentId → episodeId oculto localmente (dismiss clique ou auto-clear)
const fallbackShownTask = new Map(); // agentId → task registrada na exibição (base do auto-clear AC-15)

// Último segmento do model id (padrão modelShort do chat.js L895): qwen4, etc.
function fallbackModelShort(m) {
  return typeof m === 'string' && m ? (m.split('/').pop() || m) : '';
}

// Variantes do balão (§6.1 — 4 textos pt-BR congelados) + tooltip `title`
// com a frase completa (padrão title dos cards). Ícone+texto sempre juntos
// (⚡ quota / ⚠ demais) — a cor de estado é reforço, nunca o único portador.
function fallbackBalloonCopy(entry) {
  const to = fallbackModelShort(entry.to);
  const from = fallbackModelShort(entry.from);
  if (entry.state === 'active' && entry.reason === 'quota') {
    return {
      icon: '⚡',
      text: 'Cota esgotada — seguindo com ' + to,
      full: 'A cota do provedor original (' + from + ') esgotou. O agente segue com o provider padrão (' + to + ') até você definir outro modelo em Configurações.',
    };
  }
  if (entry.state === 'active') {
    return {
      icon: '⚠',
      text: 'Erro de provider — seguindo com ' + to,
      full: 'Erro de provider no provedor original (' + from + '). O agente segue com o provider padrão (' + to + ') até você definir outro modelo em Configurações.',
    };
  }
  if (entry.state === 'failed') {
    return {
      icon: '⚠',
      text: 'Retomada falhou — agente em erro',
      full: 'Não foi possível retomar com o provider padrão (' + to + '). O agente permanece em erro — reenvie a mensagem ou ajuste o modelo nas Configurações.',
    };
  }
  return {
    icon: '⚠',
    text: to + ' indisponível — sem troca',
    full: 'O provider padrão (' + to + ') está indisponível — o agente permanece em erro, sem troca. Nova tentativa no próximo erro.',
  };
}

// AC-26: aparição/atualização do balão anunciada em live region polite —
// REUSA o #chip-model-live existente (index.html L63, padrão §6.3).
function fallbackAnnounce(text) {
  chipModelLive.textContent = text;
}

// Re-consultar GET /api/fallback (boot + evento SSE — contrato §3, zero cache).
function fetchFallback() {
  fetch('/api/fallback')
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => { if (d) applyFallback(d); })
    .catch(() => {});
}

// Aplica o snapshot do servidor (substituição total) e repinta todos os cards.
function applyFallback(data) {
  const agents = data && typeof data.agents === 'object' && data.agents ? data.agents : {};
  fallbackMap.clear();
  for (const id of Object.keys(agents)) {
    const v = agents[id];
    if (v && typeof v === 'object') fallbackMap.set(id, v);
  }
  // servidor confirmou dismissal vigente ⇒ marcador local obsoleto é descartado
  for (const [id, entry] of fallbackMap) {
    if (entry.dismissedEpisodeId === entry.episodeId) fallbackHidden.delete(id);
  }
  for (const agent of list) renderBalloon(agent);
  pushFallbackToDrawer();
}

// Empurra o estado do agente aberto no drawer para o chat.js (banner §6.2).
// O chat ignora ids diferentes do agente dele (§6.2 — SOMENTE no drawer afetado).
function pushFallbackToDrawer() {
  if (drawerAgentId === null) return;
  chat.syncFallback(drawerAgentId, fallbackMap.get(drawerAgentId) || null);
}

// Oculta o balão do agentId se ele estiver no board.
function renderFallbackById(id) {
  const agent = currentAgent(id);
  if (agent) renderBalloon(agent);
}

// Dismiss (§6.1/AC-12/13): marca oculto LOCALMENTE por episodeId (resposta
// imediata, sem esperar rede) e registra no servidor — idempotente (contrato
// §2). Falha de rede ⇒ some na hora e reaparece só no próximo F5 (degradado
// aceitável). NÃO toca o banner do drawer (§6.2 — superfícies distintas).
function dismissFallback(agentId, episodeId) {
  if (typeof episodeId === 'string' && episodeId) fallbackHidden.set(agentId, episodeId);
  renderFallbackById(agentId);
  fetch('/api/fallback/dismiss', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentId }),
  }).catch(() => {});
}

// Escrita manual em settings (§3.7/borda 10): o servidor limpa o estado e
// emite SSE `fallback` (clear) — aqui o balão/banner somem de forma otimista
// (o re-consult do evento confirma). Só para patch com `model` (agDoSaveAgent)
// ou restauração DELETE; globalModel não limpa (contrato §6).
function clearFallbackAgent(id) {
  fallbackMap.delete(id);
  fallbackHidden.delete(id);
  fallbackShownTask.delete(id);
  renderFallbackById(id);
  pushFallbackToDrawer();
}

// Render do balão do card (§6.1): 1 balão por agente, UPDATE NO LUGAR (AC-16 —
// nunca empilha; o <button> é reutilizado e só o conteúdo muda). Visível
// enquanto o episodeId vigente não foi dismissed (servidor) nem ocultado
// localmente (dismiss/auto-clear). Chamado no updateCard de cada agente e no
// applyFallback do snapshot completo.
function renderBalloon(agent) {
  const node = nodes.get(agent.id);
  if (!node) return;
  const refs = node.refs;
  const entry = fallbackMap.get(agent.id);
  const ep = entry && typeof entry.episodeId === 'string' && entry.episodeId ? entry.episodeId : null;
  const hiddenLocal = !!ep && fallbackHidden.get(agent.id) === ep;
  const visible = !!ep && entry.dismissedEpisodeId !== ep && !hiddenLocal;

  // Auto-clear "próximo trabalho" (AC-15/§6.1): a task do agente mudou para
  // texto DIFERENTE (e não vazio) do registrado na exibição ⇒ limpa. A MESMA
  // task (retentiva ou conclusão do mesmo trabalho) NÃO limpa; task vazia
  // (transição) também não — só texto novo de trabalho.
  if (refs.balloonShown && ep && refs.balloonEpisode === ep && !hiddenLocal) {
    const t = (agent.task || '').trim();
    const reg = fallbackShownTask.get(agent.id);
    if (t && reg !== undefined && t !== reg) {
      dismissFallback(agent.id, ep); // oculta + registra no servidor (persiste entre F5)
      return;
    }
  }

  if (!visible) {
    if (refs.balloonShown) {
      refs.balloon.hidden = true;
      refs.balloonShown = false;
      refs.balloonEpisode = null;
      refs.balloonSig = '';
    }
    return;
  }

  const copy = fallbackBalloonCopy(entry);
  const sig = ep + '|' + entry.state + '|' + entry.reason + '|' + (entry.from || '') + '|' + (entry.to || '');
  if (refs.balloonShown && refs.balloonSig === sig) return; // nada mudou: sem DOM, sem anúncio

  refs.balloonIcon.textContent = copy.icon;
  refs.balloonText.textContent = copy.text;
  refs.balloon.title = copy.full; // tooltip frase completa (padrão title dos cards)
  refs.balloon.setAttribute('aria-label', 'Fechar aviso de fallback do ' + (agent.name || 'agente') + ': ' + copy.text);
  refs.balloon.classList.toggle('fb-err', entry.state !== 'active'); // failed/blocked ⇒ --error; active ⇒ âmbar
  refs.balloon.hidden = false;
  const wasShown = refs.balloonShown;
  refs.balloonShown = true;
  refs.balloonEpisode = ep;
  refs.balloonSig = sig;
  fallbackShownTask.set(agent.id, agent.task || ''); // base do auto-clear
  // AC-26: aparição (e atualização de texto) anunciada em live region polite
  if (!wasShown || refs.balloonAnnounced !== copy.text) {
    refs.balloonAnnounced = copy.text;
    fallbackAnnounce('Aviso de fallback do ' + (agent.name || 'agente') + ': ' + copy.text);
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

  // Balão de fallback (demanda fallback-provedor-cota, §6.1): filho do .card,
  // posicionado sobre a borda superior (position:absolute no CSS — herda
  // transform/z-index do card, sem novo loop de layout). <button> REAL
  // (AC-26): Tab + Enter funcionam; aria-label pt-BR; texto montado no FE.
  const balloon = document.createElement('button');
  balloon.type = 'button';
  balloon.className = 'card-fallback-balloon';
  balloon.hidden = true;
  const balloonIcon = document.createElement('span');
  balloonIcon.className = 'card-fallback-ico';
  balloonIcon.setAttribute('aria-hidden', 'true'); // ícone redundante: live region/label já falam
  const balloonText = document.createElement('span');
  balloonText.className = 'card-fallback-text';
  balloon.append(balloonIcon, balloonText);
  balloon.addEventListener('click', () => {
    // dismiss idempotente (contrato §2) + ocultação local; o guard do card
    // acima impede abrir o drawer.
    const entry = fallbackMap.get(agent.id);
    if (entry && typeof entry.episodeId === 'string' && entry.episodeId) {
      dismissFallback(agent.id, entry.episodeId);
    }
  });

  card.append(head, status, statsEl, task, histEl, bar, balloon);
  overlay.appendChild(card);
  const refs = { card, emoji, nameEl, roleEl, statusEl: status, statsEl, statusLabel, task, fill, histBtn, histEl, hover: false, balloon, balloonIcon, balloonText, balloonShown: false, balloonEpisode: null, balloonSig: '', balloonAnnounced: '' };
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
    // Balão de fallback (demanda fallback-provedor-cota, §6.1/AC-12): o
    // dismiss é do próprio <button> do balão; o click NUNCA abre o drawer —
    // mesmo precedente do hist-btn, + stopPropagation (não chega a nenhum
    // listener de documento). Esc NÃO fecha o balão (prioridade congelada
    // config > popover > drawer permanece intacta).
    if (e.target.closest('.card-fallback-balloon')) { e.stopPropagation(); return; }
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
  // Balão de fallback: repinta aqui para (a) aparecer quando o estado chega
  // depois do card e (b) rodar o auto-clear "próximo trabalho" (AC-15) a cada
  // atualização de task do agente.
  renderBalloon(agent);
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
  // NOTA fallback-provedor-cota: o estado NÃO é limpo aqui — rebuild() chama
  // removeAgent para todos os cards a cada reconexão/SSE `init` e o snapshot de
  // fallbackMap (verdade do servidor) deve sobreviver a esse ciclo. A limpeza
  // por remoção real de roster está no listener agent:delete (borda 14/AC-28);
  // applyFallback substitui o mapa inteiro a cada re-consult, descartando
  // entradas órfãs.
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
    // Fallback de provedor (contrato §2/AC-13/14): snapshot no boot junto do
    // GET /api/agents — balão/banner persistem entre F5 (decisão 5).
    fetchFallback();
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
    // Remoção real do roster (borda 14/AC-28): estado e marcadores de
    // fallback descartados junto com o card — nenhuma notificação órfã.
    fallbackMap.delete(id);
    fallbackHidden.delete(id);
    fallbackShownTask.delete(id);
  });
  es.addEventListener('system', onSystemEvent);
  // Evento proxyado `chat` (contrato §3 da demanda chat-agentes): envelope
  // {type:'chat', sessionID, agentId, data=evento cru do fio}. Único listener —
  // o chat.js NÃO abre segundo EventSource (decisão D do contrato).
  es.addEventListener('chat', (e) => {
    try { chat.onEvent(JSON.parse(e.data)); } catch { /* envelope malformado */ }
  });
  // Evento SSE `fallback` (contrato §3 — payload {type:'fallback',agentId}):
  // RE-CONSULTA GET /api/fallback (zero cache: o servidor é a verdade) ⇒
  // balão/banner em tempo real sem F5 (AC-22). O payload não é consumido —
  // qualquer mudança do agente refaz o snapshot inteiro.
  es.addEventListener('fallback', () => fetchFallback());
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
  // Prioridade de Esc: barra de confirmação do motor (D7 — Entrega 3; fecha SÓ
  // a barra, sem POST — mesmo papel do antigo popover do chip); depois o Painel
  // de Configurações (demandas config-obsidian + config-agentes-modelos +
  // config-provedores) ⇒ com ele aberto, Esc fecha SÓ ele (save em voo ⇒
  // ignorado — cfgRequestClose); sem nenhum dos dois ⇒ o drawer fecha como
  // antes (C22).
  if (modelConfirmKind && modelCardRefs) {
    // D7: Esc fecha SÓ a barra (cancelar ⇒ zero POSTs) e devolve o foco ao
    // botão-gatilho que a abriu (Iniciar/Parar) — não ao botão interno.
    const trigger = modelConfirmKind === 'start' ? modelCardRefs.startBtn : modelCardRefs.stopBtn;
    modelConfirmKind = null;
    pvRenderEngine(); // barra some; estado do motor é re-renderizado sem POST
    if (trigger && !trigger.disabled) trigger.focus();
    return;
  }
  if (cfgPanel) { cfgRequestClose(); return; }
  if (drawerAgentId !== null) closeDrawer();
});
resize();
connect();
loop();