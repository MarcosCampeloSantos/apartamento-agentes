'use strict';

const { DatabaseSync } = require('node:sqlite');
const { scanDefs, nameFor } = require('./agent-defs');

const API = 'http://localhost:3000';
const DB = 'C:/Users/marco/.local/share/opencode/opencode.db';
const ACTIVE_MS = 10000;
const LOOP_MS = 3000;

// Todo agente exibido no site deve espelhar um agente REAL do opencode.
// As fontes agora são derivadas dos defs (~/.config/opencode/agents/*.md) a
// cada tick, usando o MESMO nameFor do server (nomes casam 1:1 com os cards).
// kind 'global'  -> mode primary (última atividade de qualquer sessão)
// kind 'byAgent' -> sessões cujo campo session.agent == agent (subagente real)
function buildSources() {
  return scanDefs().map((d) => ({
    site: nameFor(d.id),
    kind: /primary/.test(d.mode || '') ? 'global' : 'byAgent',
    agent: d.id,
  }));
}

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

// ---------- insights (raciocínio + tokens) ----------
const INSIGHT_MAX_STEPS = 12;
const INSIGHT_MAX_THINKING = 600;

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function isoFromMs(ms) {
  const n = Number(ms);
  return new Date(Number.isFinite(n) ? n : Date.now()).toISOString();
}

function toolNameOf(d) {
  if (typeof d.tool === 'string') return d.tool;
  if (d.tool && typeof d.tool === 'object' && typeof d.tool.name === 'string') return d.tool.name;
  return 'tool';
}

function toolStatusOf(d, hasFinish) {
  const st = d.state && d.state.status;
  if (st === 'error') return 'error';
  if (st === 'completed') return 'ok';
  if (st === 'running') return 'running';
  return hasFinish ? 'ok' : 'running';
}

// Constrói o campo `insights` de uma sessão: totais da linha da sessão +
// até INSIGHT_MAX_STEPS mensagens assistant mais recentes (ordem cronológica).
function buildInsights(db, sessionId) {
  const s = db
    .prepare(
      `SELECT title, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, cost
       FROM session WHERE id = ?`
    )
    .get(sessionId);
  if (!s) return null;

  const msgs = db
    .prepare(
      `SELECT id, time_created, data FROM message
       WHERE session_id = ? AND json_extract(data, '$.role') = 'assistant'
       ORDER BY time_created DESC LIMIT ?`
    )
    .all(sessionId, INSIGHT_MAX_STEPS);
  msgs.reverse(); // mais antiga primeiro

  const byMsg = new Map();
  if (msgs.length) {
    const ph = msgs.map(() => '?').join(', ');
    const parts = db
      .prepare(
        `SELECT message_id, data FROM part
         WHERE session_id = ? AND message_id IN (${ph})
         ORDER BY time_created ASC, id ASC`
      )
      .all(sessionId, ...msgs.map((m) => m.id));
    for (const p of parts) {
      let arr = byMsg.get(p.message_id);
      if (!arr) {
        arr = [];
        byMsg.set(p.message_id, arr);
      }
      arr.push(p.data);
    }
  }

  const steps = [];
  for (const m of msgs) {
    let thinking = '';
    let hasFinish = false;
    const toolRaw = [];
    for (const raw of byMsg.get(m.id) || []) {
      let d;
      try {
        d = JSON.parse(raw);
      } catch {
        continue;
      }
      if (d.type === 'reasoning' && typeof d.text === 'string') thinking += d.text;
      else if (d.type === 'tool') toolRaw.push(d);
      else if (d.type === 'step-finish') hasFinish = true;
    }
    let mt = { input: 0, output: 0, reasoning: 0 };
    try {
      const t = JSON.parse(m.data).tokens || {};
      mt = { input: num(t.input), output: num(t.output), reasoning: num(t.reasoning) };
    } catch {
      // message.data ilegível — tokens zerados
    }
    steps.push({
      id: m.id,
      ts: isoFromMs(m.time_created),
      thinking: thinking.slice(0, INSIGHT_MAX_THINKING),
      tools: toolRaw.map((d) => ({ name: toolNameOf(d), status: toolStatusOf(d, hasFinish) })),
      tokens: mt,
    });
  }

  const input = num(s.tokens_input);
  const output = num(s.tokens_output);
  const reasoning = num(s.tokens_reasoning);
  return {
    sessionId,
    title: s.title || '',
    tokens: {
      input,
      output,
      reasoning,
      cacheRead: num(s.tokens_cache_read),
      cacheWrite: num(s.tokens_cache_write),
      total: input + output + reasoning,
      cost: Number.isFinite(Number(s.cost)) ? Number(s.cost) : 0,
    },
    steps,
  };
}

// Retorna { state, sessionId } — state pode ser null (sem nada a publicar);
// sessionId identifica a sessão de origem para extração de insights.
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
  if (!row) return { state: null, sessionId: live.id };
  if (Date.now() - row.t > ACTIVE_MS) {
    return { state: { status: 'idle', task: 'Sessão ociosa — aguardando comandos' }, sessionId: live.id };
  }
  const { status, detail } = detailFromPartData(row.d);
  const title = row.title ? ' — sessão "' + row.title + '"' : '';
  return { state: { status, task: detail + title }, sessionId: live.id };
}

function agentState(db, agentId) {
  const s = db
    .prepare('SELECT id, title, time_updated FROM session WHERE agent = ? ORDER BY time_updated DESC LIMIT 1')
    .get(agentId);
  if (!s) return { state: { status: 'idle', task: 'Subagente ainda não executado' }, sessionId: null };
  const p = db
    .prepare('SELECT time_updated AS t, data AS d FROM part WHERE session_id = ? ORDER BY time_updated DESC LIMIT 1')
    .get(s.id);
  if (!p) return { state: { status: 'idle', task: 'Sessão "' + (s.title || agentId) + '" registrada, sem atividade' }, sessionId: s.id };
  if (Date.now() - p.t > ACTIVE_MS) {
    const type = lastPartType(p.d);
    const done = type === 'step-finish' || type === 'text';
    return {
      state: {
        status: done ? 'done' : 'idle',
        task: 'Sessão "' + (s.title || agentId) + '" ' + (done ? 'concluída' : 'encerrada'),
      },
      sessionId: s.id,
    };
  }
  const { status, detail } = detailFromPartData(p.d);
  return {
    state: { status, task: 'Sessão "' + (s.title || agentId) + '" — ' + detail },
    sessionId: s.id,
  };
}

const cache = new Map();

// Assinatura dos insights: muda quando há atividade real (novo step ou tokens novos),
// evitando PATCH supérfluo sem bloquear updates legítimos.
function insightsSig(insights) {
  if (!insights) return '';
  const last = insights.steps.length ? insights.steps[insights.steps.length - 1].id : '';
  return last + '|' + insights.tokens.total;
}

async function push(name, state, insights) {
  if (!state) return;
  const key = state.status + '|' + state.task + '|' + insightsSig(insights);
  if (cache.get(name) === key) return;
  cache.set(name, key);
  try {
    const res = await fetch(API + '/api/agents');
    const agents = await res.json();
    const agent = agents.find((a) => a.name === name);
    if (!agent) return;
    const body = { status: state.status, task: state.task };
    if (insights) body.insights = insights;
    await fetch(API + '/api/agents/' + agent.id, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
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
    const sources = buildSources();
    for (const src of sources) {
      const res = src.kind === 'byAgent' ? agentState(db, src.agent) : globalState(db);
      if (!res) continue;
      const insights = res.state && res.sessionId ? buildInsights(db, res.sessionId) : null;
      await push(src.site, res.state, insights);
    }
  } finally {
    db.close();
  }
}

// Só inicia o loop de poll quando executado diretamente (node bridge.js).
// Ao ser importado (ex.: testes/dumps isolados), apenas expõe as funções.
if (require.main === module) {
  console.log('bridge v2 iniciado — mapeando agentes reais:', buildSources().map((s) => s.site + '=' + (s.kind === 'global' ? 'global' : s.agent)).join(', '));
  tick();
  setInterval(tick, LOOP_MS);
}

module.exports = { buildInsights, globalState, agentState, tick, buildSources, DB };