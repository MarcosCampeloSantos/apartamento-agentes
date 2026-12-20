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
}

function removeAgent(id) {
  const node = nodes.get(id);
  if (!node) return;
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
resize();
connect();
loop();