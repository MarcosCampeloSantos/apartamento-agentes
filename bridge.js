'use strict';

const { DatabaseSync } = require('node:sqlite');

const API = 'http://localhost:3000';
const DB = 'C:/Users/marco/.local/share/opencode/opencode.db';
const ACTIVE_MS = 10000;
const LOOP_MS = 3000;

// Todo agente exibido no site deve espelhar um agente REAL do opencode.
// kind 'global'  -> última atividade de qualquer sessão (a instância opencode desta máquina)
// kind 'byAgent' -> sessões cujo campo session.agent == agent (subagente real do opencode)
const SOURCES = [
  { site: 'Tech Lead', kind: 'global' },
  { site: 'Front-end', kind: 'byAgent', agent: 'front-end' },
  { site: 'Back-end', kind: 'byAgent', agent: 'back-end' },
  { site: 'QA', kind: 'byAgent', agent: 'qa' },
  { site: 'DevOps', kind: 'byAgent', agent: 'devops' },
];

function detailFromPartData(raw) {
  try {
    const d = JSON.parse(raw);
    if (d.type === 'reasoning') return { status: 'thinking', detail: 'Raciocínio em curso' };
    if (d.type === 'tool') {
      const tool = typeof d.tool === 'string' ? d.tool : (d.tool && d.tool.name) || 'tool';
      return { status: 'working', detail: 'Executando ferramenta: ' + tool };
    }
    if (d.type === 'step-finish') return { status: 'working', detail: 'Passo concluído' };
    return { status: 'working', detail: 'Processando mensagens' };
  } catch {
    return { status: 'working', detail: 'Atividade em curso' };
  }
}

function lastPartType(raw) {
  try {
    return JSON.parse(raw).type;
  } catch {
    return '';
  }
}

function globalState(db) {
  const live = db
    .prepare("SELECT id FROM session WHERE agent IN ('build', 'plan', 'tech-lead') ORDER BY time_updated DESC LIMIT 1")
    .get();
  if (!live) return null;
  const row = db
    .prepare(
      'SELECT p.time_updated AS t, p.data AS d, s.title AS title FROM part p LEFT JOIN session s ON s.id = p.session_id WHERE p.session_id = ? ORDER BY p.time_updated DESC LIMIT 1'
    )
    .get(live.id);
  if (!row) return null;
  if (Date.now() - row.t > ACTIVE_MS) {
    return { status: 'idle', task: 'Sessão ociosa — aguardando comandos' };
  }
  const { status, detail } = detailFromPartData(row.d);
  const title = row.title ? ' — sessão "' + row.title + '"' : '';
  return { status, task: detail + title };
}

function agentState(db, agentId) {
  const s = db
    .prepare('SELECT id, title, time_updated FROM session WHERE agent = ? ORDER BY time_updated DESC LIMIT 1')
    .get(agentId);
  if (!s) return { status: 'idle', task: 'Subagente ainda não executado' };
  const p = db
    .prepare('SELECT time_updated AS t, data AS d FROM part WHERE session_id = ? ORDER BY time_updated DESC LIMIT 1')
    .get(s.id);
  if (!p) return { status: 'idle', task: 'Sessão "' + (s.title || agentId) + '" registrada, sem atividade' };
  if (Date.now() - p.t > ACTIVE_MS) {
    const type = lastPartType(p.d);
    const done = type === 'step-finish' || type === 'text';
    return {
      status: done ? 'done' : 'idle',
      task: 'Sessão "' + (s.title || agentId) + '" ' + (done ? 'concluída' : 'encerrada'),
    };
  }
  const { status, detail } = detailFromPartData(p.d);
  return { status, task: 'Sessão "' + (s.title || agentId) + '" — ' + detail };
}

const cache = new Map();

async function push(name, state) {
  if (!state) return;
  const key = state.status + '|' + state.task;
  if (cache.get(name) === key) return;
  cache.set(name, key);
  try {
    const res = await fetch(API + '/api/agents');
    const agents = await res.json();
    const agent = agents.find((a) => a.name === name);
    if (!agent) return;
    await fetch(API + '/api/agents/' + agent.id, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: state.status, task: state.task }),
    });
    console.log(new Date().toISOString(), name, '->', state.status, '|', state.task);
  } catch {
    cache.delete(name);
  }
}

async function tick() {
  let db;
  try {
    db = new DatabaseSync(DB, { readOnly: true });
  } catch {
    return;
  }
  try {
    for (const src of SOURCES) {
      const state = src.kind === 'byAgent' ? agentState(db, src.agent) : globalState(db);
      await push(src.site, state);
    }
  } finally {
    db.close();
  }
}

console.log('bridge v2 iniciado — mapeando agentes reais:', SOURCES.map((s) => s.site + (s.agent ? '=' + s.agent : '=global')).join(', '));
tick();
setInterval(tick, LOOP_MS);