import { createScene } from './scene3d.js';

const STATUS_PT = {
  working: 'trabalhando',
  thinking: 'pensando',
  idle: 'ocioso',
  done: 'concluído',
  error: 'erro',
};

const SPEED = { working: 2.2, thinking: 0.8, idle: 1, done: 1, error: 3 };
const ANCHOR = { x: 0.35, y: 1.62, z: -0.9 };

const stage = document.querySelector('.stage');
const canvas = document.getElementById('scene');
const overlay = document.getElementById('overlay');
const connDot = document.getElementById('conn-dot');
const connText = document.getElementById('conn-text');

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

/* ---------- Drawer lateral: raciocínio do agente ---------- */
const drawer = document.createElement('aside');
drawer.className = 'drawer';
drawer.setAttribute('role', 'dialog');
drawer.setAttribute('aria-modal', 'false');
drawer.setAttribute('aria-label', 'Painel de raciocínio do agente');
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

// Assinatura leve do conteúdo do drawer: só re-renderiza quando o payload muda.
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

function drawerStepEl(step, agentId) {
  const wrap = el('div', 'drawer-step');
  wrap.appendChild(el('div', 'drawer-step-time', horaLocal(step.ts) || '—'));

  const thinking = typeof step.thinking === 'string' ? step.thinking.trim() : '';
  if (thinking) {
    const key = agentId + '#' + (step.id != null ? step.id : step.ts);
    const block = el('div', 'drawer-think', thinking);
    const btn = el('button', 'drawer-think-toggle', 'expandir');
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
    wrap.appendChild(block);
    wrap.appendChild(btn);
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

function renderDrawer(agent) {
  const insights = agent.insights && typeof agent.insights === 'object' ? agent.insights : null;
  const tokens = (insights && insights.tokens) || {};
  const steps = insights && Array.isArray(insights.steps)
    ? [...insights.steps].sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')))
    : [];

  drawer.textContent = '';

  // Header: emoji, nome, chip de status, fechar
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
  closeBtn.setAttribute('aria-label', 'Fechar painel de raciocínio');
  closeBtn.title = 'fechar (Esc)';
  closeBtn.addEventListener('click', closeDrawer);
  head.appendChild(closeBtn);
  drawer.appendChild(head);

  drawer.appendChild(el('div', 'drawer-title', (insights && insights.title) || 'Sem sessão ativa'));

  const body = el('div', 'drawer-body');

  // Seção Raciocínio (steps em ordem cronológica)
  const rcSection = el('section', 'drawer-section');
  rcSection.appendChild(el('h2', 'drawer-section-title', 'Raciocínio'));
  if (!steps.length) {
    rcSection.appendChild(el('div', 'drawer-empty', 'Sem dados de raciocínio para esta sessão'));
  } else {
    for (const step of steps) rcSection.appendChild(drawerStepEl(step, agent.id));
  }
  body.appendChild(rcSection);

  // Seção Totais da sessão
  const totSection = el('section', 'drawer-section');
  totSection.appendChild(el('h2', 'drawer-section-title', 'Totais da sessão'));
  const grid = el('div', 'drawer-totals');
  const rows = [
    ['input', numFmt.format(tokens.input || 0)],
    ['output', numFmt.format(tokens.output || 0)],
    ['reasoning', numFmt.format(tokens.reasoning || 0)],
    ['cache read', numFmt.format(tokens.cacheRead || 0)],
    ['cache write', numFmt.format(tokens.cacheWrite || 0)],
    ['total', numFmt.format(tokens.total || 0)],
    ['custo', costFmt.format(tokens.cost || 0)],
  ];
  for (const [label, value] of rows) {
    const line = el('div', 'drawer-total-line');
    line.appendChild(el('span', 'drawer-total-label', label));
    line.appendChild(el('span', 'drawer-total-value', value));
    grid.appendChild(line);
  }
  totSection.appendChild(grid);
  body.appendChild(totSection);

  drawer.appendChild(body);

  // Visibilidade dos toggles só pode ser decidida com o conteúdo já no DOM
  // (elementos detached não têm layout). Step já expandido mantém o botão.
  for (const block of drawer.querySelectorAll('.drawer-think')) {
    const btn = block.nextElementSibling;
    if (!btn || !btn.classList.contains('drawer-think-toggle')) continue;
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
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  const closeBtn = drawer.querySelector('.drawer-close');
  if (closeBtn) closeBtn.focus();
}

// Re-render só quando o payload do agente aberto muda; mantém scroll
// no fundo se o usuário já estava no fim (auto-scroll condicional).
function syncDrawer(agent) {
  if (drawerAgentId === null || agent.id !== drawerAgentId) return;
  const sig = insightsSig(agent);
  if (sig === drawerSig) return;
  drawerSig = sig;
  const body = drawer.querySelector('.drawer-body');
  const nearBottom = body ? body.scrollHeight - body.scrollTop - body.clientHeight < 24 : true;
  const prevTop = body ? body.scrollTop : 0;
  renderDrawer(agent);
  const nb = drawer.querySelector('.drawer-body');
  if (!nb) return;
  nb.scrollTop = nearBottom ? nb.scrollHeight : prevTop;
}

function createCard(agent) {
  const card = document.createElement('div');
  card.className = 'card';

  const head = document.createElement('div');
  head.className = 'card-head';
  const emoji = document.createElement('div');
  emoji.className = 'card-emoji';
  const names = document.createElement('div');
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
  status.append(dot, statusLabel);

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

  card.append(head, status, task, histEl, bar);
  overlay.appendChild(card);
  const refs = { card, emoji, nameEl, roleEl, statusLabel, task, fill, histBtn, histEl };
  if (expanded.has(agent.id)) card.classList.add('expanded');
  histBtn.addEventListener('click', () => {
    if (expanded.has(agent.id)) expanded.delete(agent.id);
    else expanded.add(agent.id);
    renderHistorico(refs, agent.id);
    card.classList.toggle('expanded');
  });
  // Clique no corpo do card abre/fecha o drawer (o botão 🕘 é excluído).
  card.addEventListener('click', (e) => {
    if (e.target.closest('.card-hist-btn')) return;
    if (drawerAgentId === agent.id) closeDrawer();
    else openDrawer(agent);
  });
  return refs;
}

function updateCard(refs, agent) {
  refs.card.className = 'card st-' + agent.status;
  refs.emoji.textContent = agent.emoji || '🤖';
  refs.nameEl.textContent = agent.name;
  refs.roleEl.textContent = agent.role || '';
  refs.statusLabel.textContent = STATUS_PT[agent.status] || agent.status;
  refs.task.textContent = agent.task || 'Sem tarefa no momento';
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
    // anchor por nó (scene3d.js) corrige a mesa executiva rotacionada 45°;
    // ANCHOR fixo fica como fallback para mesas normais.
    const a = node.parts.anchor || ANCHOR;
    const sx = p.x + a.x;
    const sy = p.y + a.y;
    const sz = p.z + a.z;
    const v = view.toScreen(sx, sy, sz, rect);
    node.refs.card.style.transform =
      'translate(-50%, -100%) translate(' + v.x + 'px, ' + (v.y - 14) + 'px)';
    node.refs.card.style.zIndex = String(100 + i);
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
  es.onerror = () => setConn(false, 'reconectando…');
  es.addEventListener('init', (e) => rebuild(JSON.parse(e.data)));
  es.addEventListener('agent:create', (e) => upsert(JSON.parse(e.data)));
  es.addEventListener('agent:update', (e) => upsert(JSON.parse(e.data)));
  es.addEventListener('agent:delete', (e) => {
    const { id } = JSON.parse(e.data);
    list = list.filter((a) => a.id !== id);
    removeAgent(id);
  });
}

function resize() {
  const rect = stage.getBoundingClientRect();
  view.resize(rect.width, rect.height);
}

if (!hintEl) {
  hintEl = document.createElement('div');
  hintEl.className = 'empty-hint';
  hintEl.textContent = 'Nenhum agente por aqui…\nCadastre um via POST /api/agents';
  hintEl.style.whiteSpace = 'pre-line';
  overlay.appendChild(hintEl);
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