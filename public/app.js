import { createScene } from './scene3d.js';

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
let drawerSig = '';
let drawerLastFocus = null;
const drawerOpenSteps = new Set();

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

function insightsSig(agent) {
  try { return JSON.stringify(agent.insights || null); } catch { return ''; }
}

function currentAgent(id) {
  return list.find((a) => a.id === id) || null;
}

function closeDrawer() {
  if (drawerAgentId === null) return;
  drawerAgentId = null;
  drawerSig = '';
  drawerOpenSteps.clear();
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
  drawer.textContent = '';
  const restore = drawerLastFocus;
  drawerLastFocus = null;
  if (restore && document.contains(restore)) restore.focus();
}

// Prefixo de toda entrada do feed (contrato drawer-desc §1): "#N · <autor> ·
// <hh:mm:ss>". Sem nome de autor (ex.: step sem originAgent em payload antigo)
// degrada para "#N · <hh:mm:ss>" sem erro de console.
function feedPrefix(num, author, ts) {
  const hora = horaLocal(ts) || '—';
  return '#' + num + (author ? ' · ' + author : '') + ' · ' + hora;
}

// Bloco de texto colapsável do feed (mesmo mecanismo do raciocínio — contrato
// drawer-desc §1.4 estendido pela demanda drawer_chat): clamp visual de ~6
// linhas quando o conteúdo excede + botão "expandir/recolher". O estado fica em
// drawerOpenSteps com chave bloco+parte (...#thinking / ...#text) e é preservado
// entre re-renders do syncDrawer; resetado em openDrawer/closeDrawer.
// Texto vazio/ausente ⇒ nenhum bloco e nenhum botão órfão (retorna null).
function collapsibleEl(parent, text, blockClass, key) {
  const t = typeof text === 'string' ? text.trim() : '';
  if (!t) return null;
  const block = el('div', blockClass, t);
  const btn = el('button', 'drawer-toggle', 'expandir');
  btn.type = 'button';
  if (drawerOpenSteps.has(key)) {
    block.classList.add('open');
    btn.textContent = 'recolher';
  }
  btn.addEventListener('click', () => {
    const open = block.classList.toggle('open');
    btn.textContent = open ? 'recolher' : 'expandir';
    if (open) drawerOpenSteps.add(key);
    else drawerOpenSteps.delete(key);
  });
  parent.appendChild(block);
  parent.appendChild(btn);
  return btn;
}

// Base ASC do feed unificado (contrato drawer_chat §1 D2 / spec §4.4): steps
// (mensagens assistant) + events (task/user) ordenados por ts — mesma regra de
// string da implementação atual (localeCompare); empate de ts é determinístico:
// evento ANTES do step; mesma categoria preserva a ordem de chegada (sort estável).
// #N = posição 1-based na base ASC retida. A janela (14 entradas) e a preservação
// da tarefa são decidido pelo bridge — o FE só renderiza o que recebe. Entradas
// malformadas (null/não-objeto, kind fora de {task,user}) são descartadas sem erro.
function buildFeedBase(insights) {
  if (!insights || typeof insights !== 'object') return [];
  const merged = [];
  if (Array.isArray(insights.steps)) {
    for (const s of insights.steps) {
      if (s && typeof s === 'object') merged.push({ kind: 'step', ref: s });
    }
  }
  if (Array.isArray(insights.events)) {
    for (const ev of insights.events) {
      if (!ev || typeof ev !== 'object') continue;
      if (ev.kind === 'task' || ev.kind === 'user') merged.push({ kind: ev.kind, ref: ev });
    }
  }
  merged.sort((a, b) => {
    const ta = String(a.ref.ts || '');
    const tb = String(b.ref.ts || '');
    if (ta !== tb) return ta.localeCompare(tb);
    if (a.kind !== 'step' && b.kind === 'step') return -1; // empate: evento antes
    if (a.kind === 'step' && b.kind !== 'step') return 1;
    return 0; // mesma categoria: ordem de chegada preservada (sort estável)
  });
  return merged;
}

// Entrada do feed: step (mensagem assistant) — estrutura do bloco INALTERADA
// (prefixo, raciocínio colapsável ≤600, chips de ferramentas, linha de tokens);
// NOVO bloco .drawer-msg com a resposta do agente (steps[].text), omitido quando
// vazio/ausente. Chave de âncora/estado: agentId#(id||ts) — fórmula drawer-desc.
function renderStepEntry(step, agentId, num, originAgent) {
  const wrap = el('div', 'drawer-step');
  const stepKey = agentId + '#' + (step.id != null ? step.id : step.ts);
  wrap.dataset.anchor = stepKey;
  wrap.appendChild(el('div', 'drawer-step-time', feedPrefix(num, originAgent, step.ts)));

  if (typeof step.thinking === 'string' && step.thinking.trim()) {
    collapsibleEl(wrap, step.thinking, 'drawer-think drawer-collapsible', stepKey + '#thinking');
  }
  if (typeof step.text === 'string' && step.text.trim()) {
    collapsibleEl(wrap, step.text, 'drawer-msg drawer-collapsible', stepKey + '#text');
  }

  const tools = Array.isArray(step.tools) ? step.tools : [];
  if (tools.length) {
    const toolsWrap = el('div', 'drawer-tools');
    for (const tool of tools) {
      const status = tool.status || 'ok';
      const chip = el('span', 'drawer-tool tool-' + status, tool.name || '?');
      chip.title = (tool.name || '?') + ': ' + status;
      toolsWrap.appendChild(chip);
    }
    wrap.appendChild(toolsWrap);
  }

  const t = step.tokens || {};
  wrap.appendChild(el('div', 'drawer-step-tokens',
    'in ' + numFmt.format(t.input || 0) +
    ' · out ' + numFmt.format(t.output || 0) +
    ' · reason ' + numFmt.format(t.reasoning || 0)));
  return wrap;
}

// Entrada do feed: tarefa recebida (events kind:'task', spec §6) — destaque
// informativo --done (borda esquerda 2px + fundo sutil via CSS). Rótulo negrito
// "Tarefa recebida de <from>"; from vazio degrada para "origem desconhecida"
// (defensivo — o bridge já garante fallback). Texto da delegação com clamp +
// expandir; quando vazio (origin sem descrição resolvível) só o rótulo.
function renderTaskEntry(ev, agentId, num, originAgent) {
  const wrap = el('div', 'drawer-step drawer-task');
  const taskKey = agentId + '#' + (ev.id != null && ev.id !== '' ? ev.id : ev.ts);
  wrap.dataset.anchor = taskKey;
  wrap.appendChild(el('div', 'drawer-step-time', feedPrefix(num, originAgent, ev.ts)));
  const from = typeof ev.from === 'string' && ev.from.trim() ? ev.from.trim() : 'origem desconhecida';
  wrap.appendChild(el('div', 'drawer-task-label', 'Tarefa recebida de ' + from));
  collapsibleEl(wrap, ev.text, 'drawer-task-text drawer-collapsible', taskKey + '#text');
  return wrap;
}

// Entrada do feed: mensagem do usuário (events kind:'user', só card global —
// spec §4.5). Prefixo com o rótulo fixo "Você" (no lugar do nome do agente);
// texto neutro, sem acento cromático (o prefixo já identifica o autor).
function renderUserEntry(ev, agentId, num) {
  const wrap = el('div', 'drawer-step drawer-user');
  const userKey = agentId + '#' + (ev.id != null && ev.id !== '' ? ev.id : ev.ts);
  wrap.dataset.anchor = userKey;
  wrap.appendChild(el('div', 'drawer-step-time', feedPrefix(num, 'Você', ev.ts)));
  collapsibleEl(wrap, ev.text, 'drawer-user-text drawer-collapsible', userKey + '#text');
  return wrap;
}

// Linha-resumo fixa (contrato drawer_chat §1 D3): FORA do .drawer-body (não
// rola com o feed), exibida SOMENTE quando há evento task no payload. Texto
// exato "Atribuído por <from> · <hh:mm:ss>"; degrada para "origem desconhecida".
function buildAssignedLine(feed) {
  const taskEv = feed.find((e) => e.kind === 'task');
  if (!taskEv) return null;
  const from = typeof taskEv.ref.from === 'string' && taskEv.ref.from.trim()
    ? taskEv.ref.from.trim()
    : 'origem desconhecida';
  const line = el('div', 'drawer-assigned',
    'Atribuído por ' + from + ' · ' + (horaLocal(taskEv.ref.ts) || '—'));
  line.title = line.textContent; // tooltip nativo quando ellipsis truncar (from ≤120 chars)
  return line;
}

// Seção "Conversa" (antes "Raciocínio" — arbitragem D1): feed unificado DESC
// (topo = maior #). Numeração cronológica #1..#N pela posição na base ASC
// (empates preservam a ordem da API + regra evento-antes-do-step); NÃO
// renumerar por posição visual — os números saem do índice ASC e a ordem de
// render é percorrida de trás para frente (contrato drawer-desc §1 intacto).
function buildFeedSection(feed, agentId, originAgent) {
  const section = el('section', 'drawer-section');
  section.appendChild(el('h2', 'drawer-section-title', 'Conversa'));
  if (!feed.length) {
    section.appendChild(el('div', 'drawer-empty', 'Sem atividade nesta sessão'));
  } else {
    for (let i = feed.length - 1; i >= 0; i--) {
      const entry = feed[i];
      if (entry.kind === 'task') section.appendChild(renderTaskEntry(entry.ref, agentId, i + 1, originAgent));
      else if (entry.kind === 'user') section.appendChild(renderUserEntry(entry.ref, agentId, i + 1));
      else section.appendChild(renderStepEntry(entry.ref, agentId, i + 1, originAgent));
    }
  }
  return section;
}

function buildTotalsSection(tokens) {
  const totSection = el('section', 'drawer-section');
  totSection.appendChild(el('h2', 'drawer-section-title', 'Totais da sessão'));
  const grid = el('div', 'drawer-totals');
  const detail = [
    ['input', numFmt.format(tokens.input || 0)],
    ['output', numFmt.format(tokens.output || 0)],
    ['reasoning', numFmt.format(tokens.reasoning || 0)],
    ['cache read', numFmt.format(tokens.cacheRead || 0)],
    ['cache write', numFmt.format(tokens.cacheWrite || 0)],
  ];
  for (const [label, value] of detail) {
    const line = el('div', 'drawer-total-line');
    line.appendChild(el('span', 'drawer-total-label', label));
    line.appendChild(el('span', 'drawer-total-value', value));
    grid.appendChild(line);
  }
  const summary = [
    ['total', numFmt.format(tokens.total || 0)],
    ['custo', costFmt.format(tokens.cost || 0)],
  ];
  for (const [label, value] of summary) {
    const line = el('div', 'drawer-total-line drawer-total-strong');
    line.appendChild(el('span', 'drawer-total-label', label));
    line.appendChild(el('span', 'drawer-total-value', value));
    grid.appendChild(line);
  }
  totSection.appendChild(grid);
  return totSection;
}

function renderDrawer(agent) {
  const insights = agent.insights && typeof agent.insights === 'object' ? agent.insights : null;
  const tokens = (insights && insights.tokens) || {};
  // Base do feed unificado: ASC por ts (steps + events; empate ⇒ evento antes do
  // step — buildFeedBase) — daí sai a numeração #1..#N; a exibição é invertida em
  // buildFeedSection (topo = mais recente = #N, contrato drawer-desc §1).
  const feed = buildFeedBase(insights);
  // Agente de origem da sessão exibida (campo opcional novo; string já vem de
  // nameFor no bridge). Ausente/vazio => prefixo do bloco degrada sem erro.
  const originAgent = insights && typeof insights.originAgent === 'string'
    ? insights.originAgent.trim()
    : '';

  drawer.textContent = '';

  const head = el('div', 'drawer-head');
  head.appendChild(el('div', 'drawer-emoji', agent.emoji || '🤖'));
  const names = el('div', 'drawer-names');
  names.appendChild(el('div', 'drawer-name', agent.name || 'Agente'));
  if (agent.role) names.appendChild(el('div', 'drawer-role', agent.role));
  head.appendChild(names);
  const stCls = STATUS_PT[agent.status] ? agent.status : 'idle';
  const chip = el('div', 'drawer-chip chip-' + stCls);
  chip.appendChild(el('span', 'dot'));
  chip.appendChild(el('span', null, STATUS_PT[agent.status] || stCls));
  head.appendChild(chip);
  const closeBtn = el('button', 'drawer-close', '✕');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', 'Fechar painel de conversa');
  closeBtn.title = 'fechar (Esc)';
  closeBtn.addEventListener('click', closeDrawer);
  head.appendChild(closeBtn);
  drawer.appendChild(head);

  drawer.appendChild(el('div', 'drawer-title', (insights && insights.title) || 'Sem sessão ativa'));

  // Linha-resumo fixa (D3): entre o título da sessão e o corpo — NÃO rola com o
  // feed; some quando o payload deixa de ter evento task (re-render inteiro).
  const assigned = buildAssignedLine(feed);
  if (assigned) drawer.appendChild(assigned);

  const body = el('div', 'drawer-body');
  body.appendChild(buildTotalsSection(tokens));
  body.appendChild(buildFeedSection(feed, agent.id, originAgent));
  drawer.appendChild(body);

  // Botão expandir/recolher oculto quando o bloco NÃO excede o clamp (só quando
  // colapsado — bloco já aberto mantém o botão "recolher" sempre visível).
  // Generalizado: vale para raciocínio, resposta do agente, texto da tarefa e
  // mensagem do usuário (todos os pares bloco+botão .drawer-toggle).
  for (const btn of drawer.querySelectorAll('.drawer-toggle')) {
    const block = btn.previousElementSibling;
    if (!block || !block.classList.contains('drawer-collapsible')) continue;
    const isOpen = block.classList.contains('open');
    btn.hidden = !isOpen && block.scrollHeight <= block.clientHeight + 2;
  }
}

function openDrawer(agent) {
  const cur = currentAgent(agent.id) || agent;
  drawerLastFocus = document.activeElement;
  drawerAgentId = cur.id;
  drawerSig = insightsSig(cur);
  drawerOpenSteps.clear();
  renderDrawer(cur);
  // Abrir/troca de card: render novo ⇒ topo (contrato drawer-desc §1.3d) —
  // o bloco mais recente (#N) fica visível com scrollTop = 0.
  const nb = drawer.querySelector('.drawer-body');
  if (nb) nb.scrollTop = 0;
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  const closeBtn = drawer.querySelector('.drawer-close');
  if (closeBtn) closeBtn.focus();
}

// Primeiro .drawer-step visível no viewport do container rolável: chave estável
// (data-anchor = agentId#(id||ts)) + offsetTop — base da âncora de scroll.
function drawerVisibleAnchor(body) {
  const bodyTop = body.getBoundingClientRect().top;
  for (const step of body.querySelectorAll('.drawer-step')) {
    if (step.getBoundingClientRect().bottom > bodyTop) {
      return { key: step.dataset.anchor, top: step.offsetTop };
    }
  }
  return null;
}

function syncDrawer(agent) {
  if (drawerAgentId === null || agent.id !== drawerAgentId) return;
  const sig = insightsSig(agent);
  if (sig === drawerSig) return;
  drawerSig = sig;
  const body = drawer.querySelector('.drawer-body');
  const prevTop = body ? body.scrollTop : 0;
  // (a) Usuário no topo: mantém 0 sem compensação — bloco novo nasce visível
  // entrando em cima (feed natural), repaint instantâneo, sem animação.
  const nearTop = !body || prevTop < 24;
  // (b) Usuário no meio/fundo: registra o primeiro .drawer-step visível antes
  // do render (chave + offsetTop) para compensar o delta depois.
  const anchor = body && !nearTop ? drawerVisibleAnchor(body) : null;
  renderDrawer(agent);
  const nb = drawer.querySelector('.drawer-body');
  if (!nb) return;
  if (nearTop) {
    nb.scrollTop = 0;
    return;
  }
  if (anchor && anchor.key != null) {
    let again = null;
    for (const step of nb.querySelectorAll('.drawer-step')) {
      if (step.dataset.anchor === anchor.key) { again = step; break; }
    }
    if (again) {
      // Reencontrou o bloco: desloca o scrollTop para mantê-lo na mesma
      // posição do viewport (deslocamento ≈ 0 px).
      nb.scrollTop = prevTop + (again.offsetTop - anchor.top);
      return;
    }
  }
  // (c) Âncora descartada (bloco fora da janela de 12): mantém o scrollTop
  // anterior com clamp ao novo scrollHeight (D2 do contrato drawer-desc).
  nb.scrollTop = Math.max(0, Math.min(prevTop, nb.scrollHeight - nb.clientHeight));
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
  if (e.key === 'Escape' && drawerAgentId !== null) closeDrawer();
});
resize();
connect();
loop();