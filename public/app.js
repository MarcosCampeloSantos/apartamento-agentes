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
  iniciando: 'Qwen4 — iniciando. Carregando o modelo (leva ~25 a 60 s). Aguarde…',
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

// F4 (ciclo 1): mensagem da API pode chegar com "." final e os templates §5.2/
// §5.4 pontuam próprios — normaliza na fonte removendo a terminação pontuada
// (evita ".."); linhas E tooltips leem a mesma msg limpa. Strings do §5 não
// mudam; contrato não muda.
function modelMsgClean(m) {
  return typeof m === 'string' ? m.trim().replace(/\.+$/, '') : '';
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
    // Contador SOMENTE em start clicado no site (§3.3): "iniciando… <n> s";
    // start externo sem clique ⇒ só "iniciando…".
    value = modelIniciandoSince ? 'iniciando… ' + modelIniciandoSecs + ' s' : 'iniciando…';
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

// Linha inline de erro (§3.5): visível só em erro; title carrega o texto
// completo (linha única com ellipsis — mensagem sem truncamento).
function modelShowLine(text) {
  hudModelLine.hidden = false;
  hudModelLine.textContent = text;
  hudModelLine.title = text;
}
function modelHideLine() {
  hudModelLine.hidden = true;
  hudModelLine.textContent = '';
  hudModelLine.title = '';
}

// Transição para estado normal (offline/online/iniciando/parando): limpa a
// linha de erro; announce apenas em mudança real de estado (§4.6).
function modelShowState(state) {
  const prev = modelDisplayState;
  // Sair de 'iniciando' mata o contador local: um 'iniciando' posterior
  // (ex.: start externo) é exibido sem contador (§3.3).
  if (state !== 'iniciando' && prev === 'iniciando') {
    modelIniciandoSince = 0;
    modelIniciandoSecs = 0;
  }
  modelRenderChip(state);
  modelHideLine();
  modelSyncTick();
  if (prev !== state) modelAnnounce(MODEL_LABEL + ': ' + state);
}

// Transição para erro (overlay client-side §2.4.1–§2.4.4 ou BE §2.4.6):
// chip 'erro' + linha. Anunciada UMA única vez por ocorrência (na entrada —
// §3.5); repetições do mesmo estado não re-anunciam.
function modelEnterErro(overlay) {
  const prev = modelDisplayState;
  modelOverlay = overlay;
  modelIniciandoSince = 0; // operação resolvida: o contador local morre
  modelIniciandoSecs = 0;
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
  chipModelValue.textContent = 'iniciando… ' + modelIniciandoSecs + ' s';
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
  // Otimista 'iniciando' (§4.1/§4.3): contador local a partir de 0 (§3.3).
  modelIniciandoSince = Date.now();
  modelIniciandoSecs = 0;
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
  if (e.key !== 'Escape') return;
  // §4.6/crit. 22: com o popover de desligar aberto, Esc fecha SÓ o popover
  // (não propaga para o drawer); com o popover fechado, o drawer fecha como antes.
  if (modelPopover) { modelClosePopover(); return; }
  if (drawerAgentId !== null) closeDrawer();
});
resize();
connect();
loop();