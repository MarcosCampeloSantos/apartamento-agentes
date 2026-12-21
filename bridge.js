'use strict';

const { DatabaseSync } = require('node:sqlite');
const { scanDefs, nameFor } = require('./agent-defs');

const API = 'http://localhost:3000';
const DB = 'C:/Users/marco/.local/share/opencode/opencode.db';
const ACTIVE_MS = 10000;
const LOOP_MS = 3000;
// BRIDGE_IDLE_SECONDS: segundos sem atividade para considerar o agente ocioso
// (default 120s). Mesmo padrão de config do server.js (Number(process.env.X) || default).
// Ferramenta em andamento mantém o agente 'working' dentro dessa janela — a row
// do part não atualiza enquanto a tool roda, então tools longas não fariam o
// card cair para idle; tool presa em 'running' (sessão morta) vira idle no limiar.
const IDLE_MS = Math.max(1, Number(process.env.BRIDGE_IDLE_SECONDS) || 120) * 1000;

// Conjunto de sessões que alimenta o card 'global' (mode primary): o mesmo
// filtro que globalState já usa para escolher a sessão de exibição.
const GLOBAL_ORIGIN_AGENTS = ['build', 'plan', 'tech-lead'];

// Teto de saída por mensagem — espelha o valor de "limit" -> "output" em
// ~/.config/opencode/opencode.jsonc. Constante por contrato (demanda
// ux-status-agentes, seção 3): o bridge reporta o mesmo número que o site
// usa como denominador no card de stats.
const OUTPUT_CAP = 8192;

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
    if (d.type === 'step-finish') {
      // reason 'length': a mensagem bateu no teto de output (limit.output) e o
      // fluxo parou anormalmente — status de telemetria 'truncated'.
      if (d.reason === 'length') return { status: 'truncated', detail: 'Saída truncada — teto de tokens atingido' };
      return { status: 'working', detail: 'Passo concluído' };
    }
    return { status: 'working', detail: 'Processando mensagens' };
  } catch {
    return { status: 'working', detail: 'Atividade em curso' };
  }
}

// Detalhes do último part usados na decisão de status quando a sessão está
// quieta: type, reason do step-finish e se há ferramenta em andamento
// ('running'/'pending' — tudo que ainda não é 'completed'/'error').
function partInfo(raw) {
  try {
    const d = JSON.parse(raw);
    const info = { type: d.type, reason: d.reason };
    if (d.type === 'tool') {
      const st = d.state && d.state.status;
      info.toolInProgress = st === 'running' || st === 'pending';
      info.toolName = toolNameOf(d);
    }
    return info;
  } catch {
    return { type: '' };
  }
}

// Sinal de truncamento no último part: step-finish com reason 'length'
// (a mensagem atingiu o teto de output — limit.output).
function isTruncatedPart(info) {
  return info.type === 'step-finish' && info.reason === 'length';
}

// finish da última mensagem da sessão ('length' = bateu no teto de output).
// Complementar ao isTruncatedPart: cobre o caso de a mensagem ter registrado
// finish='length' sem o part step-finish correspondente.
function lastMessageFinish(db, sessionId) {
  try {
    const row = db
      .prepare(
        `SELECT json_extract(data, '$.finish') AS finish FROM message
         WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT 1`
      )
      .get(sessionId);
    return row ? row.finish : null;
  } catch {
    return null;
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
      `SELECT title, agent, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, cost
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
    // Nome de exibição do agente da sessão de origem (contrato §2): no card
    // global (Tech Lead) a sessão exibida pode vir de build/plan — o prefixo
    // do drawer revela a origem real. nameFor é o mesmo mapeamento dos cards.
    originAgent: nameFor(s.agent),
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

// ---------- stats por agente (contrato §3 da demanda ux-status-agentes) ----------
// Conjunto de origem do card = MESMO mapeamento que alimenta o status:
//   global  -> session.agent IN GLOBAL_ORIGIN_AGENTS (D1/D2)
//   demais  -> session.agent = defId
// D2: contam TODAS as sessões do conjunto, inclusive sub-sessões (parent_id
// NOT NULL — sub-execução via Task é uso real do agente).
// D3: peakTokens ACUMULADO — máximo de tokens.output + tokens.reasoning de UMA
// mensagem (tokens NULL contam 0) em todas as mensagens assistant dessas
// sessões. Sem mensagem com tokens -> null. Retorna null em erro de DB
// (tick seguinte tenta de novo); o campo stats fica ausente nesse tick.
function originAgentsOf(src) {
  return src.kind === 'global' ? GLOBAL_ORIGIN_AGENTS.slice() : [src.agent];
}

function buildAgentStats(db, agents) {
  if (!Array.isArray(agents) || !agents.length) return null;
  const ph = agents.map(() => '?').join(', ');
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM session WHERE agent IN (${ph})`).get(...agents);
    const sessionCount = Number(row && row.n) || 0;
    const peak = db
      .prepare(
        `SELECT MAX(COALESCE(json_extract(m.data, '$.tokens.output'), 0)
                + COALESCE(json_extract(m.data, '$.tokens.reasoning'), 0)) AS peak
         FROM message m JOIN session s ON s.id = m.session_id
         WHERE s.agent IN (${ph}) AND json_extract(m.data, '$.role') = 'assistant'`
      )
      .get(...agents);
    // MAX sem linhas correspondentes -> NULL: sem mensagem com tokens o pico
    // é null (rotulo "pico —" no FE), nunca 0.
    const rawPeak = peak && peak.peak !== null && peak.peak !== undefined ? Number(peak.peak) : NaN;
    return {
      sessionCount,
      peakTokens: Number.isFinite(rawPeak) && rawPeak >= 0 ? Math.trunc(rawPeak) : null,
      outputCap: OUTPUT_CAP,
    };
  } catch {
    return null; // DB ilegível/erro de query — sem stats neste tick
  }
}

// Retorna { state, sessionId } — state pode ser null (sem nada a publicar);
// sessionId identifica a sessão de origem para extração de insights.
function globalState(db) {
  const ph = GLOBAL_ORIGIN_AGENTS.map(() => '?').join(', ');
  const live = db
    .prepare(`SELECT id FROM session WHERE agent IN (${ph}) ORDER BY time_updated DESC LIMIT 1`)
    .get(...GLOBAL_ORIGIN_AGENTS);
  if (!live) return null;
  const row = db
    .prepare(
      'SELECT p.time_updated AS t, p.data AS d, s.title AS title FROM part p LEFT JOIN session s ON s.id = p.session_id WHERE p.session_id = ? ORDER BY p.time_updated DESC LIMIT 1'
    )
    .get(live.id);
  if (!row) return { state: null, sessionId: live.id };
  if (Date.now() - row.t > IDLE_MS) {
    // Truncamento persiste como sinal terminal (o fluxo parou no teto de
    // output); sem ele, a sessão está ociosa.
    if (isTruncatedPart(partInfo(row.d)) || lastMessageFinish(db, live.id) === 'length') {
      return { state: { status: 'truncated', task: 'Sessão truncada — teto de output atingido' }, sessionId: live.id };
    }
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
  const title = 'Sessão "' + (s.title || agentId) + '"';
  const quiet = Date.now() - p.t;
  const info = partInfo(p.d);

  // 1) Atividade recente (<= ACTIVE_MS): status fino pelo último part
  //    (step-finish com reason 'length' já mapeia para 'truncated').
  if (quiet <= ACTIVE_MS) {
    const { status, detail } = detailFromPartData(p.d);
    return { state: { status, task: title + ' — ' + detail }, sessionId: s.id };
  }

  // 2) Janela de ociosidade (ACTIVE_MS..IDLE_MS): truncamento e fim de fluxo
  //    são terminais; ferramenta em andamento mantém o agente ativo (o part
  //    não atualiza enquanto a tool roda); o demais permanece ativo até o
  //    limiar de ociosidade configurável.
  if (quiet <= IDLE_MS) {
    if (info.type === 'tool' && info.toolInProgress) {
      return { state: { status: 'working', task: title + ' — Executando ferramenta: ' + info.toolName }, sessionId: s.id };
    }
    if (isTruncatedPart(info)) {
      return { state: { status: 'truncated', task: title + ' truncada — teto de output atingido' }, sessionId: s.id };
    }
    const terminal = info.type === 'step-finish' || info.type === 'text';
    if (terminal) {
      return { state: { status: 'done', task: title + ' concluída' }, sessionId: s.id };
    }
    // Último part não-terminal (reasoning, tool finalizada, step-start…): a
    // sessão pode ter parado no teto de output (mensagem finish='length') —
    // truncamento tem precedência; senão permanece ativa até o limiar.
    if (lastMessageFinish(db, s.id) === 'length') {
      return { state: { status: 'truncated', task: title + ' truncada — teto de output atingido' }, sessionId: s.id };
    }
    return { state: { status: 'working', task: title + ' — Atividade em curso' }, sessionId: s.id };
  }

  // 3) Além do limiar de ociosidade: truncamento persiste como sinal terminal;
  //    sem ele, concluída (done) ou encerrada (idle) conforme o último part.
  const terminal = info.type === 'step-finish' || info.type === 'text';
  if (isTruncatedPart(info) || (!terminal && lastMessageFinish(db, s.id) === 'length')) {
    return { state: { status: 'truncated', task: title + ' truncada — teto de output atingido' }, sessionId: s.id };
  }
  return {
    state: {
      status: terminal ? 'done' : 'idle',
      task: title + ' ' + (terminal ? 'concluída' : 'encerrada'),
    },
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

// Assinatura dos stats (contrato §3): os 3 campos DEVEM participar da chave de
// mudança do push() — senão uma variação de stats com status/task/insights
// estáveis nunca seria enviada. Serialização estável: ordem fixa dos campos,
// peakTokens null distinto de 0 ('null' via String(null)).
function statsSig(stats) {
  if (!stats) return '';
  return String(stats.sessionCount) + '|' + String(stats.peakTokens) + '|' + String(stats.outputCap);
}

async function push(name, state, insights, stats) {
  if (!state) return;
  const key = state.status + '|' + state.task + '|' + insightsSig(insights) + '|' + statsSig(stats);
  if (cache.get(name) === key) return;
  cache.set(name, key);
  try {
    const res = await fetch(API + '/api/agents');
    const agents = await res.json();
    const agent = agents.find((a) => a.name === name);
    if (!agent) return;
    const body = { status: state.status, task: state.task };
    if (insights) body.insights = insights;
    if (stats) body.stats = stats;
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
      const stats = buildAgentStats(db, originAgentsOf(src));
      await push(src.site, res.state, insights, stats);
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

module.exports = { buildInsights, globalState, agentState, tick, push, buildSources, buildAgentStats, originAgentsOf, statsSig, DB };