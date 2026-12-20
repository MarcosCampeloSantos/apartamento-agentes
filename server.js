'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_FILE = path.join(ROOT, 'data', 'agents.json');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const VALID_STATUS = new Set(['working', 'thinking', 'idle', 'error', 'done']);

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
// Valida shape, trunca steps > 12 e thinking > 600 chars, descarta se inválido
// ou se exceder ~64 KB. Retorna undefined quando o campo deve ser omitido.
const INSIGHTS_MAX_BYTES = 64 * 1024;
const INSIGHTS_MAX_STEPS = 12;
const INSIGHTS_MAX_THINKING = 600;
const INSIGHTS_TOOL_STATUS = new Set(['ok', 'error', 'running']);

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
    steps.push({
      id: typeof s.id === 'string' ? s.id : '',
      ts: typeof s.ts === 'string' ? s.ts : '',
      thinking,
      tools,
      tokens: { input: intField(st.input), output: intField(st.output), reasoning: intField(st.reasoning) },
    });
  }

  return {
    sessionId,
    title: typeof raw.title === 'string' ? raw.title : '',
    tokens,
    steps,
  };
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
  const insights = sanitizeInsights(a.insights);
  if (insights) normalized.insights = insights;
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
if (!process.argv.includes('--no-sim') && agents.size === 0) {
  startSimulator();
}

server.listen(PORT, () => {
  console.log(`Apartamento de Agentes rodando em http://localhost:${PORT}`);
  if (process.argv.includes('--no-sim')) console.log('Simulador desativado (--no-sim)');
});