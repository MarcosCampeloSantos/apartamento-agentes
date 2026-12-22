// ============================================================================
// chat.js — chat do drawer (demanda `chat-agentes`; spec-produto.md + contrato
// §4 congelado). Substitui integralmente o feed "Conversa" antigo por um chat
// estilo OpenCode:
// - Streaming via evento proxyado `chat` no /stream EXISTENTE (contrato §3 — o
//   FE não abre um segundo EventSource); envelope {type,sessionID,agentId,data}.
//   O FE só processa eventos da sessão do agente aberto (sid) — conteúdo de
//   sessão filha de delegação NÃO entra na lista (spec §3.4/§11 — só banner).
// - Hidratação via /api/chat/* (sessions → history+pending → status) e polling
//   de /api/chat/health (serve down → banner + input off, spec §6.9/AC-18).
// - Markdown vendorizado (window.marked — <script> clássico carregado antes
//   deste módulo em index.html; zero CDN, precedente Three.js) renderizado por
//   construção sanitizada: NENHUM innerHTML; token html vira texto literal;
//   esquemas não-HTTP rebaixados a texto (spec §3.1/§7.5, AC-10).
// - Superfície pública (app.js): open/close/syncAgent/onEvent/onReconnect/
//   isOpenFor. Timers e estado são resetados em open/close (spec §5.7).
// ============================================================================

// ---------- estado do módulo (resetado em open()/close()) ----------
let drawerEl = null;        // <aside class="drawer"> — propriedade do app.js
let agent = null;           // {id, name, emoji, role} do agente aberto
let agentId = null;
let opts = null;            // {numFmt, costFmt, horaLocal, onClose} injetados
let sid = null;             // sessão de chat (top-level); null = sem sessão (§6.3)
let sessTitle = '';
let modelShort = '';        // ex.: "qwen4" (spec §2.4)
let modelFull = '';         // ex.: "basalt/qwen4" (tooltip)
let modelCfgLoaded = false;

let msgs = new Map();       // messageID → registro de mensagem
let order = [];             // messageIDs em ordem de chegada (render ASC)
let openParts = new Set();  // chaves de blocos expandidos (persistem entre re-renders)
let hydrated = false;
let hydrating = false;
let hydrateFailed = false;
let busy = false;
let retryInfo = null;       // {attempt, message} — session.status retry (§6.5)
let sendInFlight = false;   // POST em voo até ACEITE (admitted/prompted ou 200)
let pendingSends = new Map(); // messageID → texto aguardando aceite do runtime
let lastSend = null;        // {messageID, text} — base do Reenviar (AC-24)
let queuedMids = new Set(); // selo "Na fila" por messageID (AC-21)
let seenEvts = new Set();   // dedupe por id de evento (contrato §3/D4)
let ctxPct = null;          // % de contexto (parser defensivo — desvio registrado)
let lastTokens = null;      // {total,input,output,reasoning,cacheRead,cacheWrite,cost}
let followEnd = true;       // âncora de scroll (≤80px do fim = acompanha, §6.10)
let pendingNew = false;     // conteúdo novo chegou com usuário rolado pra cima
let delegs = new Map();     // chave → delegação {name, callID, state, text, el}
let delegOrder = [];        // chaves em ordem de chegada (banner = primeira ativa)
let childAgent = new Map(); // sid filha → nome do subagente (session.created c/ parentID)
let asks = new Map();       // requestID → {kind, el, state, renderQ}
let serveDown = false;
let healthTimer = null;
let thinkTimer = null;
const reasoningLive = new Map(); // chave → fn de atualização (reasoning sem time.end)
let dirtyRenders = new Map();    // chave → fn (coalescência via rAF — streaming)
let rafId = 0;
let els = {};                // refs do shell criado em buildShell()
let closed = false;          // guard contra callbacks tardios após close()
let creatingSession = false;
let gen = 0;

// ---------- demanda chat-sqlite-historico: ponteiro ativo / rotação / histórico ----------
let roView = null;           // vista somente-leitura: item arquivado {sessionId,summary,createdAt,lastStatus}; null = vista da sessão ativa
let roActiveSid = null;      // snapshot do sid ativo na entrada do read-only (null => ação de saída "Iniciar nova sessão" — R16/R20)
let archiveItems = [];       // lista de arquivadas do último GET /api/chat/archive (seletor — R18)
let rotateInFlight = false;  // POST /api/chat/rotate em voo
let rotateBusy409 = false;   // última rotação caiu em 409 {error:'busy'} => aviso A.4 até idle/sucesso (R8/E8)
let rotateError = '';        // última falha de rotação (503/rede) => aviso A.9 até nova tentativa/sucesso
let hydrateSeq = 0;          // token de sobreposição: hidratação mais nova invalida a anterior (entrada/saída do read-only)

const RENDERABLE_PARTS = new Set(['text', 'reasoning', 'tool', 'file']);

// Literais exatos do Apêndice A (handoff-produto; correção F1 do contrato) —
// QA asserta literalmente. Nomenclatura A.x conforme a TABELA do apêndice.
const TXT_NEW_SESSION = 'Nova sessão';                     // A.1 — botão de rotação
const TXT_NEW_SESSION_ARIA = 'Iniciar nova sessão';       // A.1 — aria-label do botão
const TXT_HIST_PLACEHOLDER = 'Histórico';                 // A.2 — placeholder do seletor
const TXT_HIST_ARIA = 'Histórico de sessões encerradas';  // A.2 — aria-label do seletor
const TXT_BUSY_WARN = 'Agente em execução — aguarde terminar para iniciar nova sessão.'; // A.4 — aviso de bloqueio (texto no DOM + title do botão)
const TXT_RO_BAND = 'Histórico (somente leitura)';        // A.5 — faixa read-only (pattern .chat-banner)
const TXT_RO_BACK = 'Voltar para sessão ativa';           // ação de retorno com sessão ativa (contrato §3.4/§3.5)
const TXT_RO_NEW = 'Iniciar nova sessão';                 // ação sem sessão ativa (contrato §3.4/§3.5)
const TXT_EMPTY_RESET = 'Contexto zerado — envie uma mensagem para iniciar a nova sessão.'; // A.7 — estado vazio pós-rotação e na saída "Iniciar nova sessão" (R16/R20)
const TXT_EMPTY_COLD = 'Sem mensagens ainda — envie a primeira mensagem para iniciar a conversa.'; // A.8 — mesmo literal do buildShell (NÃO alterar)
const TXT_ROTATE_FAIL = 'Não foi possível iniciar nova sessão. Tente novamente.'; // A.9 — falha genérica de rotação (503/rede)
const TXT_OFFLINE_TITLE = 'Serviço de chat offline — tentará reconectar em instantes.'; // A.10 — title do botão desabilitado por serveDown
const TXT_NO_MSGS = 'Sessão sem mensagens';               // A.11 — fallback de resumo (defensivo no FE; BE garante via F2)
// Status de sessão arquivada — valores IDÊNTICOS ao STATUS_PT (public/app.js:4-12;
// contrato F3: API retorna código interno 'done'|'truncated'|'error'|null; sem
// import entre módulos — chat.js usa texto local em minúsculas, cf. updateChip).
const ARCHIVE_STATUS_PT = { done: 'concluído', truncated: 'truncado', error: 'erro' };

// ---------- utilidades ----------
function el(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}

function uid() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return 'msg_' + crypto.randomUUID();
    }
  } catch { /* contexto sem crypto */ }
  return 'msg_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
}

function num(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0';
  return opts && typeof opts.numFmt === 'function' ? opts.numFmt(v) : String(v);
}

function custo(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0';
  return opts && typeof opts.costFmt === 'function' ? opts.costFmt(v) : String(v);
}

function hora(ts) {
  try {
    return opts && typeof opts.horaLocal === 'function' ? opts.horaLocal(ts) || '' : '';
  } catch { return ''; }
}

function trunc(s, n) {
  const t = typeof s === 'string' ? s : (s == null ? '' : String(s));
  return t.length > n ? t.slice(0, n) + '…' : t;
}

// Data curta do seletor de histórico (R13/A.3): `dd/mm hh:mm` 24h local. Helper
// local consistente com hora() — opts.horaLocal injetado pelo app.js exibe
// hh:mm:ss (formato diferente; não reaproveitável aqui).
function dataHoraCurta(ts) {
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => (n < 10 ? '0' + n : String(n));
  return p(d.getDate()) + '/' + p(d.getMonth() + 1) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

// Opção do seletor (A.3): `<resumo> · dd/mm hh:mm[ · <status>]` — sufixo de
// status só quando lastStatus não-null (F3: a API retorna o código interno;
// ARCHIVE_STATUS_PT espelha STATUS_PT). Resumo vazio => fallback A.11
// (defensivo — o BE já garante não-vazio via backfill F2).
function archiveOptionLabel(it) {
  let sum = typeof it.summary === 'string' ? it.summary.replace(/\s+/g, ' ').trim() : '';
  if (!sum) sum = TXT_NO_MSGS;
  let label = sum + ' · ' + dataHoraCurta(it.createdAt);
  const st = it.lastStatus && ARCHIVE_STATUS_PT[it.lastStatus];
  if (st) label += ' · ' + st;
  return label;
}

function announce(text) {
  if (els.live) els.live.textContent = text;
}

// properties pode chegar como objeto OU string JSON: o relay repassa o evento
// cru do fio (server.js handleServeEvent parseia apenas a cópia local do filtro).
function getProps(ev) {
  let p = ev && ev.properties;
  if (typeof p === 'string') {
    try { p = JSON.parse(p); } catch { p = null; }
  }
  if (!p || typeof p !== 'object') {
    p = (ev && ev.data && typeof ev.data === 'object') ? ev.data : {};
  }
  return p;
}

function matchesAgent(id) {
  if (typeof id !== 'string' || !id) return false;
  if (id === agentId) return true;
  return !!(agent && typeof agent.defId === 'string' && id === agent.defId);
}

// ---------- Markdown (spec §3.1) — marked.lexer → DOM puro, sanitizado por
// construção: zero innerHTML; token html vira texto literal (AC-10); links só
// com esquema http/https/mailto; img externa não é carregada (privacidade).
const SAFE_SCHEME = /^(https?:|mailto:)/i;

function safeHref(href) {
  if (typeof href !== 'string') return null;
  const h = href.trim();
  return SAFE_SCHEME.test(h) ? h : null; // javascript:/data: etc. => null
}

function renderInline(tokens, parent) {
  for (const t of tokens || []) {
    switch (t.type) {
      case 'text':
        if (Array.isArray(t.tokens)) { renderInline(t.tokens, parent); break; }
        parent.appendChild(document.createTextNode(typeof t.text === 'string' ? t.text : (t.raw || '')));
        break;
      case 'br':
        parent.appendChild(el('br'));
        break;
      case 'strong': {
        const s = el('strong');
        renderInline(t.tokens || [], s);
        parent.appendChild(s);
        break;
      }
      case 'em': {
        const s = el('em');
        renderInline(t.tokens || [], s);
        parent.appendChild(s);
        break;
      }
      case 'del': {
        const s = el('del');
        renderInline(t.tokens || [], s);
        parent.appendChild(s);
        break;
      }
      case 'codespan':
        parent.appendChild(el('code', 'chat-inline-code', t.text || ''));
        break;
      case 'link': {
        const label = el('span');
        renderInline(t.tokens || [], label);
        if (!label.childNodes.length && t.text) label.textContent = t.text;
        const href = safeHref(t.href);
        if (href) {
          const a = el('a', 'chat-link');
          a.href = href;
          a.target = '_blank';
          a.rel = 'noopener noreferrer'; // AC-09
          a.appendChild(label);
          parent.appendChild(a);
        } else {
          parent.appendChild(label); // esquema não-HTTP: rebaixado a texto (AC-10)
        }
        break;
      }
      case 'image': {
        // Não carrega <img> externo (vazamento/IP + rastreamento): link com alt.
        const alt = (typeof t.text === 'string' && t.text.trim()) || 'imagem';
        const href = safeHref(t.href);
        if (href) {
          const a = el('a', 'chat-link');
          a.href = href;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.textContent = alt;
          parent.appendChild(a);
        } else {
          parent.appendChild(document.createTextNode(alt));
        }
        break;
      }
      default:
        // escape/autolink/desconhecido: texto bruto (textContent já escapa)
        if (typeof t.text === 'string') parent.appendChild(document.createTextNode(t.text));
        else if (typeof t.raw === 'string') parent.appendChild(document.createTextNode(t.raw));
    }
  }
}

function renderBlocks(tokens, parent) {
  for (const t of tokens || []) {
    switch (t.type) {
      case 'space':
        break; // espaçamento entre blocos via margens CSS
      case 'hr':
        parent.appendChild(el('hr', 'chat-hr'));
        break;
      case 'heading': {
        const depth = Math.min(6, Math.max(1, Number(t.depth) || 1));
        const h = el('h' + depth, 'chat-heading');
        renderInline(t.tokens || [], h);
        if (!h.childNodes.length && t.text) h.textContent = t.text;
        parent.appendChild(h);
        break;
      }
      case 'paragraph': {
        const p = el('p', 'chat-p');
        renderInline(t.tokens || [], p);
        if (!p.childNodes.length && t.text) p.textContent = t.text;
        parent.appendChild(p);
        break;
      }
      case 'blockquote': {
        const b = el('blockquote', 'chat-quote');
        renderBlocks(t.tokens || [], b);
        parent.appendChild(b);
        break;
      }
      case 'list':
        parent.appendChild(listEl(t));
        break;
      case 'code':
        parent.appendChild(codeEl(t));
        break;
      case 'table':
        parent.appendChild(tableEl(t));
        break;
      case 'html':
        // AC-10: tag não-Markdown vira TEXTO LITERAL (escape por construção)
        parent.appendChild(el('p', 'chat-p', typeof t.raw === 'string' ? t.raw : ''));
        break;
      default:
        if (typeof t.raw === 'string' && t.raw.trim()) parent.appendChild(el('p', 'chat-p', t.raw));
    }
  }
}

function listEl(t) {
  const ul = el(t.ordered ? 'ol' : 'ul', 'chat-md-list');
  if (t.ordered && Number(t.start) > 1) ul.start = Number(t.start);
  for (const item of t.items || []) {
    const li = el('li', 'chat-li');
    if (item.task) {
      const cb = el('input', 'chat-task-cb');
      cb.type = 'checkbox';
      cb.checked = !!item.checked;
      cb.disabled = true;
      li.appendChild(cb);
      li.classList.add('chat-li-task');
    }
    let renderedBlock = false;
    for (const tok of item.tokens || []) {
      if (tok.type === 'list') {
        li.appendChild(listEl(tok)); // aninhada (spec §3.1)
        renderedBlock = true;
      } else if (tok.type === 'paragraph') {
        renderInline(tok.tokens || [], li);
        renderedBlock = true;
      }
    }
    if (!renderedBlock) {
      renderInline(item.tokens || [], li);
      if (!li.childNodes.length && item.text) li.appendChild(document.createTextNode(item.text));
    }
    ul.appendChild(li);
  }
  return ul;
}

// Bloco de código com botão Copiar (AC-08): copia o conteúdo EXATO (sem o
// rótulo de idioma) + feedback "Copiado ✓" por 2 s. Fallback execCommand para
// contextos não seguros (clipboard API exige secure context).
function codeEl(t) {
  const wrap = el('div', 'chat-code');
  const lang = typeof t.lang === 'string' ? t.lang.trim() : '';
  const head = el('div', 'chat-code-head');
  if (lang) head.appendChild(el('span', 'chat-code-lang', lang));
  const code = (typeof t.text === 'string' ? t.text : '').replace(/\r\n?/g, '\n');
  const btn = el('button', 'chat-copy-btn', 'Copiar');
  btn.type = 'button';
  btn.setAttribute('aria-label', 'Copiar código');
  btn.addEventListener('click', async () => {
    let ok = false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(code);
        ok = true;
      }
    } catch { ok = false; }
    if (!ok) {
      try {
        const ta = document.createElement('textarea');
        ta.value = code;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        ta.remove();
      } catch { ok = false; }
    }
    btn.textContent = ok ? 'Copiado ✓' : 'Falha ao copiar';
    setTimeout(() => { btn.textContent = 'Copiar'; }, 2000);
  });
  head.appendChild(btn);
  wrap.appendChild(head);
  const pre = el('pre', 'chat-pre');
  pre.appendChild(el('code', null, code));
  wrap.appendChild(pre);
  return wrap;
}

function tableEl(t) {
  const wrap = el('div', 'chat-table-wrap');
  const table = el('table', 'chat-table');
  const aligns = Array.isArray(t.align) ? t.align : [];
  const thead = el('thead');
  const htr = el('tr');
  (t.header || []).forEach((cell, i) => {
    const th = el('th');
    const align = cell.align || aligns[i];
    if (align) th.style.textAlign = align;
    renderInline(cell.tokens || [], th);
    if (!th.childNodes.length && cell.text) th.textContent = cell.text;
    htr.appendChild(th);
  });
  thead.appendChild(htr);
  table.appendChild(thead);
  const tbody = el('tbody');
  for (const row of t.rows || []) {
    const tr = el('tr');
    row.forEach((cell, i) => {
      const td = el('td');
      const align = cell.align || aligns[i];
      if (align) td.style.textAlign = align;
      renderInline(cell.tokens || [], td);
      if (!td.childNodes.length && cell.text) td.textContent = cell.text;
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  wrap.appendChild(table);
  return wrap;
}

// Entrada única de render markdown (streaming tolerante: marked.lexer aceita
// markdown parcial — cerca aberta/inline incompleto não quebram o layout).
function renderMarkdown(container, text) {
  container.textContent = '';
  const src = typeof text === 'string' ? text : '';
  if (!src.trim()) return;
  const marked = (typeof window !== 'undefined' && window.marked) || null;
  if (!marked || typeof marked.lexer !== 'function') {
    // Fallback defensivo (asset não carregou): texto puro com quebras
    container.appendChild(el('div', 'chat-md-plain', src));
    return;
  }
  let tokens = null;
  try {
    tokens = marked.lexer(src, { gfm: true, breaks: true });
  } catch { tokens = null; }
  if (!Array.isArray(tokens)) {
    container.appendChild(el('div', 'chat-md-plain', src));
    return;
  }
  renderBlocks(tokens, container);
}

// ---------- parser defensivo de contexto (spec §2.3 badge ctx%) ----------
// context.updated só traz `text` livre (sem números estruturados — medido no
// schema). Estratégia: % explícito antes; senão razão usado/total; senão
// oculta o ctx (badge mostra só Σ). Desvio registrado no handoff ao QA.
function toNumTok(s) {
  let t = String(s).trim();
  let mult = 1;
  if (/k$/i.test(t)) { mult = 1e3; t = t.slice(0, -1); }
  else if (/m$/i.test(t)) { mult = 1e6; t = t.slice(0, -1); }
  if (t.includes(',') && t.includes('.')) t = t.replace(/\./g, '').replace(',', '.');
  else if (t.includes(',')) t = t.replace(',', '.');
  const v = parseFloat(t);
  return Number.isFinite(v) ? v * mult : null;
}

function parseCtxPct(text) {
  if (typeof text !== 'string' || !text) return null;
  let m = text.match(/([\d.,]+)\s*%/);
  if (m) {
    const v = toNumTok(m[1]);
    if (v != null) return Math.round(Math.min(100, Math.max(0, v)) * 10) / 10;
  }
  m = text.match(/([\d.,]+\s*[kM]?)\s*\/\s*([\d.,]+\s*[kM]?)/i);
  if (m) {
    const a = toNumTok(m[1]);
    const b = toNumTok(m[2]);
    if (a != null && b != null && b > 0) {
      return Math.round(Math.min(100, Math.max(0, (a / b) * 100)) * 10) / 10;
    }
  }
  return null;
}

// ---------- shell do chat (criado em open(), removido em close()) ----------
// Estrutura: .drawer-head (emoji/nomes/chip/badge Σ ctx%/fechar) + .drawer-title
// (modelo · título da sessão) + .chat-banner-slot (delegação/serviço offline) +
// .drawer-body (lista rolável) + .chat-input-area (textarea + enviar/cancelar +
// erro de envio).
function buildShell(agentIn, optsIn) {
  agent = agentIn;
  opts = optsIn || {};
  closed = false;
  drawerEl.textContent = '';

  const head = el('div', 'drawer-head');
  const emoji = el('div', 'drawer-emoji', (agentIn && agentIn.emoji) || '🤖');
  const names = el('div', 'drawer-names');
  const nameEl = el('div', 'drawer-name', (agentIn && agentIn.name) || 'agente');
  const roleEl = el('div', 'drawer-role', (agentIn && agentIn.role) || '');
  names.appendChild(nameEl);
  names.appendChild(roleEl);
  const chip = el('span', 'drawer-chip chip-idle');
  chip.appendChild(el('span', 'dot'));
  const chipText = el('span', null, 'ocioso');
  chip.appendChild(chipText);
  const closeBtn = el('button', 'drawer-close', '✕');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', 'Fechar conversa');
  closeBtn.addEventListener('click', () => { if (opts && typeof opts.onClose === 'function') opts.onClose(); });
  head.appendChild(emoji);
  head.appendChild(names);
  // badge compacto "S tokens · ctx%" (spec §2.1: à direita chip + badge + ✕;
  // contrato §Header: substitui os totais antigos) — oculto até o primeiro
  // step-finish/context.updated
  const badge = el('span', 'chat-badge');
  badge.hidden = true;
  head.appendChild(chip);
  head.appendChild(badge);
  head.appendChild(closeBtn);

  // Sub-linha do header (spec §2.1/§2.4): "<modelo curto> · <título da sessão>"
  // com ellipsis; sem sessão ainda → "qwen4 · sem sessão" (a sessão é criada na
  // 1ª mensagem). Tooltip do modelo: provider/model completo (ex. basalt/qwen4).
  const titleRow = el('div', 'drawer-title');
  const titleModel = el('span', null, '');
  const titleSep = el('span', null, ' · ');
  const titleSession = el('span', null, 'sem sessão');
  titleRow.appendChild(titleModel);
  titleRow.appendChild(titleSep);
  titleRow.appendChild(titleSession);

  // Linha de controles (demanda chat-sqlite-historico — contrato §3.2/§3.3):
  // botão "Nova sessão" (A.1 — visível só com sessão ativa, R11; disabled +
  // title A.10 em serveDown, A.4 em busy) + seletor "Histórico" (A.2 — visível
  // só com ≥1 arquivada, R18) + aviso estático de bloqueio/falha (A.4/A.9 —
  // E3/C6: "não só tooltip", precisa ser assertável no DOM). Linha oculta
  // quando não há nada para mostrar. Fixa no topo da área do chat (R18 — não
  // rola junto com a lista).
  const controls = el('div', 'chat-controls');
  controls.hidden = true;
  const newBtn = el('button', 'chat-new-btn', TXT_NEW_SESSION);
  newBtn.type = 'button';
  newBtn.setAttribute('aria-label', TXT_NEW_SESSION_ARIA);
  newBtn.addEventListener('click', rotateSession);
  const histSel = el('select', 'chat-hist-select');
  histSel.setAttribute('aria-label', TXT_HIST_ARIA);
  histSel.hidden = true;
  const histPh = el('option', null, TXT_HIST_PLACEHOLDER);
  histPh.value = '';
  histPh.disabled = true; // placeholder não re-selecionável pelo usuário (value '' reposto via JS)
  histSel.appendChild(histPh);
  histSel.addEventListener('change', onHistChange);
  const rotateWarn = el('div', 'chat-rotate-warn');
  rotateWarn.hidden = true;
  controls.appendChild(newBtn);
  controls.appendChild(histSel);
  controls.appendChild(rotateWarn);

  // slot de banners: delegação tem prioridade sobre serviço offline (spec §3.4/§6.9)
  const bannerSlot = el('div', 'chat-banner-slot');
  bannerSlot.hidden = true;

  // Faixa read-only (contrato §3.4 — pattern .chat-banner, independente dos
  // outros banners: pode coexistir com offline): indicação fixa A.5 + ação de
  // saída (Voltar para sessão ativa / Iniciar nova sessão — aria-label idêntico
  // ao texto). Oculta fora do modo somente-leitura.
  const roBar = el('div', 'chat-robar');
  roBar.hidden = true;

  // lista rolável (.drawer-body existe no CSS: flex:1 + overflow-y:auto)
  const body = el('div', 'drawer-body chat-list-wrap');
  body.setAttribute('tabindex', '-1');
  const hydrateErr = el('div', 'chat-hydrate-error');
  hydrateErr.hidden = true;
  hydrateErr.appendChild(el('span', null, 'Não foi possível carregar a conversa.'));
  const hydrateRetryBtn = el('button', 'chat-retry-btn', 'Tentar novamente');
  hydrateRetryBtn.type = 'button';
  hydrateRetryBtn.addEventListener('click', () => {
    if (closed) return;
    // read-only: o retry re-entra no MESMO item arquivado (R19 — o item
    // permanece no seletor); caso contrário, mesma fonte do loadActive.
    if (roView) hydrate(roView.sessionId);
    else loadActive();
  });
  hydrateErr.appendChild(hydrateRetryBtn);
  body.appendChild(hydrateErr);
  const list = el('div', 'chat-list');
  body.appendChild(list);
  const emptyEl = el('div', 'drawer-empty', 'Sem mensagens ainda — envie a primeira mensagem para iniciar a conversa.');
  body.appendChild(emptyEl);
  const newBelow = el('button', 'chat-newbelow', 'novas mensagens ↓');
  newBelow.type = 'button';
  newBelow.hidden = true;
  newBelow.addEventListener('click', scrollToEnd);
  body.appendChild(newBelow);

  // área de input (spec §6.6): textarea + enviar + cancelar + erro de envio
  const inputArea = el('div', 'chat-input-area');
  const sendError = el('div', 'chat-send-error');
  sendError.hidden = true;
  const sendErrorText = el('span', 'chat-send-error-text');
  const resendBtn = el('button', 'chat-resend-btn', 'Reenviar');
  resendBtn.type = 'button';
  resendBtn.addEventListener('click', resendLast);
  sendError.appendChild(sendErrorText);
  sendError.appendChild(resendBtn);
  const row = el('div', 'chat-input-row');
  const ta = el('textarea', 'chat-textarea');
  ta.rows = 2;
  ta.placeholder = 'Escreva uma mensagem…';
  ta.setAttribute('aria-label', 'Mensagem para o agente');
  ta.disabled = true; // libera após hidratação (ou nunca, se serviço offline)
  const sendBtn = el('button', 'chat-send-btn', 'Enviar');
  sendBtn.type = 'button';
  sendBtn.disabled = true;
  sendBtn.addEventListener('click', sendMessage);
  const cancelBtn = el('button', 'chat-cancel-btn', 'Cancelar');
  cancelBtn.type = 'button';
  cancelBtn.hidden = true;
  cancelBtn.disabled = true;
  cancelBtn.addEventListener('click', cancelSession);
  row.appendChild(ta);
  row.appendChild(sendBtn);
  row.appendChild(cancelBtn);
  inputArea.appendChild(sendError);
  inputArea.appendChild(row);

  // live region (polite): asks, truncamento, delegação, falhas de envio
  const live = el('div', 'visually-hidden');
  live.setAttribute('role', 'status');
  live.setAttribute('aria-live', 'polite');
  live.setAttribute('aria-atomic', 'true');

  els = {
    head, emoji, nameEl, roleEl, chip, chipText, closeBtn,
    titleRow, titleModel, titleSep, titleSession,
    badge,
    controls, newBtn, histSel, rotateWarn,
    bannerSlot, roBar, body, hydrateErr, list, emptyEl, newBelow, inputArea, sendError, sendErrorText,
    resendBtn, ta, sendBtn, cancelBtn, live,
  };

  drawerEl.appendChild(head);
  drawerEl.appendChild(titleRow);
  drawerEl.appendChild(controls);
  drawerEl.appendChild(bannerSlot);
  drawerEl.appendChild(roBar);
  drawerEl.appendChild(body);
  drawerEl.appendChild(inputArea);
  drawerEl.appendChild(live);

  body.addEventListener('scroll', onBodyScroll);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendMessage();
    }
  });
  ta.addEventListener('input', () => {
    ta.style.height = 'auto';
    ta.style.height = Math.min(160, ta.scrollHeight) + 'px';
  });

  syncHeader();
  renderBanner();
  syncControls(); // linha de controles: oculta até loadActive/loadArchive decidirem (R11/R18)
  syncRoBar();    // faixa read-only: oculta fora do modo (roView null após resetState)
}

// ---------- header / badge / chip ----------
function syncHeader() {
  if (!els.nameEl) return;
  if (agent) {
    els.emoji.textContent = agent.emoji || '🤖';
    els.nameEl.textContent = agent.name || 'agente';
    els.roleEl.textContent = agent.role || '';
  }
  // modelo: exibido na .drawer-title (§2.4) — sessão aberta > /api/model-config
  // (fallback, carregado lazy)
  if (!modelShort && !modelCfgLoaded) loadModelConfig();
  updateTitle();
  updateBadge();
  updateChip();
}

// .drawer-title: "<modelo curto> · <título da sessão>" (spec §2.1/§2.4).
// Fontes: modelShort/modelFull (sessão > /api/model-config) e sessTitle
// (hidratação > session.created/session.updated). Sem sessão: "sem sessão".
function updateTitle() {
  if (!els.titleRow) return;
  els.titleModel.textContent = modelShort || '';
  els.titleModel.title = modelFull || '';
  els.titleModel.hidden = !modelShort;
  els.titleSep.hidden = !modelShort;
  els.titleSession.textContent = sessTitle || 'sem sessão';
  els.titleSession.title = sessTitle || '';
}

function modelFromSession(info) {
  try {
    const m = info && info.model;
    if (m && typeof m.id === 'string') {
      const prov = typeof m.providerID === 'string' ? m.providerID : '';
      modelFull = prov ? prov + '/' + m.id : m.id;
      modelShort = modelFull.split('/').pop() || modelFull;
      syncHeader();
    }
  } catch { /* defensivo */ }
}

function loadModelConfig() {
  modelCfgLoaded = true;
  const g = gen;
  fetch('/api/model-config')
    .then((r) => (r.ok ? r.json() : null))
    .then((cfg) => {
      if (closed || gen !== g || !agentId) return;
      if (!cfg || !Array.isArray(cfg.agents)) return;
      const defId = agent && typeof agent.defId === 'string' && agent.defId ? agent.defId : agentId;
      const entry = cfg.agents.find((a) => a && (a.id === defId || a.id === agentId));
      if (entry && typeof entry.model === 'string' && !modelShort) {
        modelFull = entry.model;
        modelShort = modelFull.split('/').pop() || modelFull;
        syncHeader();
      }
    })
    .catch(() => { modelCfgLoaded = false; }); // tenta de novo na próxima sync
}

function updateBadge() {
  // Σ total + ctx% (spec §2.3). Sem dados (nova sessão) => badge oculto.
  if (!els.badge) return;
  if (roView) { els.badge.hidden = true; return; } // R17/E5: badge oculto no read-only
  const t = lastTokens;
  if (!t || !(t.total > 0)) {
    els.badge.hidden = true;
    return;
  }
  let txt = 'Σ ' + num(t.total);
  if (ctxPct != null) txt += ' · ctx ' + String(ctxPct).replace('.', ',') + '%';
  els.badge.textContent = txt;
  els.badge.title = 'entrada ' + num(t.input) + ' · saída ' + num(t.output) +
    ' · raciocínio ' + num(t.reasoning) + ' · cache R/W ' + num(t.cacheRead) + '/' + num(t.cacheWrite) +
    ' · custo ' + custo(t.cost);
  els.badge.hidden = false;
}

function updateChip() {
  if (!els.chip) return;
  if (roView) { els.chip.hidden = true; return; } // R17/E5: chip oculto no read-only (guard .drawer-chip[hidden] no CSS)
  els.chip.hidden = false;
  els.chip.classList.remove('chip-working', 'chip-thinking', 'chip-esperando', 'chip-idle', 'chip-error');
  let cls = 'chip-idle';
  let txt = 'ocioso';
  let title = '';
  if (retryInfo) {
    cls = 'chip-esperando';
    txt = 'tentativa ' + retryInfo.attempt;
    title = retryInfo.message || '';
  } else if (busy && openAsks().length) {
    cls = 'chip-esperando';
    txt = 'esperando resposta';
  } else if (busy) {
    cls = 'chip-working';
    txt = 'trabalhando';
  } else if (sid && serveDown) {
    cls = 'chip-error';
    txt = 'offline';
  } else if (sid) {
    cls = 'chip-idle';
    txt = 'ocioso';
  }
  els.chip.classList.add(cls);
  els.chipText.textContent = txt;
  els.chip.title = title;
}

function openAsks() {
  const out = [];
  for (const a of asks.values()) if (a.state === 'open') out.push(a);
  return out;
}

// ---------- banners (delegação > serviço offline) ----------
let bannerKind = null;
let bannerPaintAt = 0;
let bannerTimer = null;

function renderBanner() {
  if (!els.bannerSlot) return;
  // read-only (R15/E5): banners pertencem ao fluxo ATIVO (delegação/serviço) —
  // ocultos em vista arquivada (a robar é o feedback do modo; o histórico lê o
  // SQLite do site, logo o serve offline não impede a leitura).
  if (roView) {
    bannerKind = null;
    els.bannerSlot.textContent = '';
    els.bannerSlot.hidden = true;
    return;
  }
  bannerPaintAt = Date.now();
  const slot = els.bannerSlot;
  const active = delegOrder.map((k) => delegs.get(k)).find((d) => d && d.state === 'active');
  const kind = active ? 'deleg' : (serveDown ? 'offline' : null);
  if (kind !== bannerKind) {
    bannerKind = kind;
    slot.textContent = '';
    slot.hidden = kind === null;
    if (kind === 'deleg') slot.appendChild(el('div', 'chat-banner chat-banner-deleg'));
    else if (kind === 'offline') {
      slot.appendChild(el('div', 'chat-banner chat-banner-offline', 'Serviço de chat offline. Tentando reconectar…'));
    }
  }
  if (kind === 'deleg') {
    const bar = slot.firstChild;
    let label = bar.firstChild;
    if (!label) {
      label = el('span', 'chat-deleg-text');
      bar.appendChild(label);
    }
    const full = active.text ? String(active.text).replace(/\s+/g, ' ').trim() : '';
    label.textContent = full ? active.name + ' — ' + trunc(full, 100) : active.name;
    label.title = full || active.name;
  }
}

function scheduleBannerRepaint() {
  if (bannerTimer) return;
  const wait = 500 - (Date.now() - bannerPaintAt);
  if (wait <= 0) { renderBanner(); return; }
  bannerTimer = setTimeout(() => { bannerTimer = null; renderBanner(); }, wait);
}

// ---------- scroll (âncora ≤80px, spec §6.10 / AC-13) ----------
function onBodyScroll() {
  const b = els.body;
  if (!b) return;
  const near = b.scrollHeight - b.scrollTop - b.clientHeight <= 80;
  if (near) {
    followEnd = true;
    pendingNew = false;
    if (els.newBelow) els.newBelow.hidden = true;
  } else {
    followEnd = false;
  }
}

function scrollToEnd() {
  const b = els.body;
  if (!b) return;
  b.scrollTop = b.scrollHeight;
  followEnd = true;
  pendingNew = false;
  if (els.newBelow) els.newBelow.hidden = true;
}

function markNew() {
  if (closed || followEnd || !els.newBelow) return;
  pendingNew = true;
  els.newBelow.hidden = false;
}

// ---------- registros de mensagem (spec §2.5: ASC, horaLocal no title) ----------
function ensureMsg(mid, roleHint, info) {
  if (!mid || typeof mid !== 'string') return null;
  let m = msgs.get(mid);
  if (!m) {
    const role = roleHint || (info && info.role) || 'assistant';
    m = {
      mid, role: role === 'user' ? 'user' : 'assistant',
      info: info || null,
      parts: [], partEls: new Map(),
      stepEnd: null, turn: null, queued: false,
      truncated: false, aborted: false, errorMsg: '',
    };
    m.row = el('div', 'chat-msg chat-msg-' + m.role);
    if (m.role === 'user') {
      m.body = m.row; // texto do usuário direto na linha
    } else {
      m.body = el('div', 'chat-msg-parts');
      m.tokensEl = el('div', 'chat-turn-tokens drawer-step-tokens');
      m.tokensEl.hidden = true;
      m.foot = el('div', 'chat-msg-foot');
      m.foot.hidden = true;
      m.row.appendChild(m.body);
      m.row.appendChild(m.tokensEl);
      m.row.appendChild(m.foot);
    }
    msgs.set(mid, m);
    order.push(mid);
    if (els.emptyEl) els.emptyEl.hidden = true;
    els.list.appendChild(m.row);
    markNew();
  } else if (info) {
    m.info = info; // convergência: message.updated enriquece o registro
    if (info.role === 'user') m.role = 'user';
  }
  if (info && info.time && info.time.created) {
    m.row.title = hora(info.time.created);
  }
  return m;
}

function userText(m) {
  // mensagem do usuário: texto simples com quebras preservadas (§2.5), sem markdown
  let txt = '';
  for (const p of m.parts) if (p.type === 'text' && typeof p.text === 'string') txt += p.text;
  if (!txt && m.info && typeof m.info.text === 'string') txt = m.info.text;
  return txt;
}

function renderUserText(m) {
  if (!m.textEl) {
    m.textEl = el('div', 'chat-user-text');
    m.row.insertBefore(m.textEl, m.row.firstChild);
    if (m.queuedEl && m.queuedEl.parentNode === m.row) m.row.appendChild(m.queuedEl);
  }
  m.textEl.textContent = userText(m);
}

// Selo "Na fila" (AC-21): prompt.admitted/prompted com delivery 'queue'.
function markQueued(m) {
  if (!m || m.role !== 'user') return;
  m.queued = true;
  queuedMids.add(m.mid);
  if (!m.queuedEl) {
    m.queuedEl = el('span', 'chat-queue-seal', 'Na fila');
  }
  if (m.queuedEl.parentNode !== m.row) m.row.appendChild(m.queuedEl);
  m.row.title = (m.row.title ? m.row.title + ' · ' : '') + 'fila (steer/queue)';
}

function unmarkQueued(mid) {
  if (!queuedMids.has(mid)) return;
  queuedMids.delete(mid);
  const m = msgs.get(mid);
  if (m && m.queuedEl && m.queuedEl.parentNode) {
    m.queuedEl.remove();
    m.queued = false;
  }
}

// ---------- partes da mensagem ----------
function upsertPart(mid, part) {
  if (!part || typeof part !== 'object' || typeof part.type !== 'string') return;
  const m = msgs.get(mid);
  if (!m) return;
  if (part.ignored) {
    const e = m.partEls.get(part.id);
    if (e && e.el.parentNode) e.el.remove();
    m.partEls.delete(part.id);
    m.parts = m.parts.filter((p) => p.id !== part.id);
    return;
  }
  const idx = m.parts.findIndex((p) => p.id === part.id);
  if (idx >= 0) m.parts[idx] = part; else m.parts.push(part);
  if (part.type === 'step-finish') { handleStepFinish(m, part); return; }
  if (part.type === 'subtask') { registerDelegation(m, part, null); return; }
  if (part.type === 'tool' && part.tool === 'task') { registerDelegation(m, part, part.callID || null); }
  if (!RENDERABLE_PARTS.has(part.type)) return; // step-start/snapshot/patch/agent/retry/compaction
  if (m.role === 'user' && part.type === 'text') {
    if (part.id !== mid + '|opt') {
      const optIdx = m.parts.findIndex((p) => p.id === mid + '|opt');
      if (optIdx >= 0 && optIdx !== idx) m.parts.splice(optIdx, 1);
    }
    renderUserText(m);
    return;
  }
  renderPart(mid, part);
  // ferramenta task converge de estado => fecha delegação (complemento dos eventos)
  if (part.type === 'tool' && part.tool === 'task') {
    const st = part.state || {};
    const d = delegs.get(m.mid + '|task|' + (part.callID || part.id));
    if (st.status === 'completed') closeDelegation(d, true);
    else if (st.status === 'error') closeDelegation(d, false);
  }
}

function renderPart(mid, part) {
  const m = msgs.get(mid);
  if (!m) return;
  let entry = m.partEls.get(part.id);
  if (!entry) {
    entry = createPartEl(m, part);
    if (!entry) return;
    m.partEls.set(part.id, entry);
    m.body.appendChild(entry.el);
    markNew();
  }
  scheduleRender(mid + '|' + part.id, () => { try { entry.render(part); } catch { /* defensivo */ } });
}

function scheduleRender(key, fn) {
  dirtyRenders.set(key, fn);
  if (!rafId) rafId = requestAnimationFrame(flushRenders);
}

function flushRenders() {
  rafId = 0;
  const jobs = Array.from(dirtyRenders.values());
  dirtyRenders.clear();
  for (const fn of jobs) {
    try { fn(); } catch { /* defensivo */ }
  }
  if (!jobs.length) return;
  if (followEnd) scrollToEnd();
  else markNew();
}

function createPartEl(m, part) {
  switch (part.type) {
    case 'text': {
      if (m.role === 'user') {
        return { el: el('div', 'chat-user-text'), render: () => renderUserText(m) };
      }
      const md = el('div', 'chat-md');
      return { el: md, render: (p) => renderMarkdown(md, p && p.text) };
    }
    case 'reasoning': return createReasoningEl(m, part);
    case 'tool': return createToolEl(m, part);
    case 'file': {
      const row = el('div', 'chat-file');
      return {
        el: row,
        render: (p) => {
          const name = (p.filename || (p.url ? String(p.url).split('/').pop() : '') || 'arquivo');
          row.textContent = '📎 ' + name;
        },
      };
    }
    default: return null;
  }
}

// --- raciocínio: toggle "+ Thought: <n>s" / "+ Pensando… <n>s", corpo mono ---
function createReasoningEl(m, part) {
  const key = m.mid + '|' + part.id;
  const block = el('div', 'chat-reasoning');
  const btn = el('button', 'chat-reasoning-toggle drawer-toggle');
  btn.type = 'button';
  const bodyEl = el('div', 'drawer-think');
  bodyEl.hidden = true;
  btn.addEventListener('click', () => {
    bodyEl.hidden = !bodyEl.hidden;
    if (bodyEl.hidden) openParts.delete(key); else openParts.add(key);
  });
  let latest = part;
  const entry = {
    el: block,
    render: (p) => {
      latest = p;
      const start = (p.time && p.time.start) || Date.now();
      const end = p.time && p.time.end;
      const secs = Math.max(0, Math.round(((end || Date.now()) - start) / 1000));
      const label = end ? '+ Thought: ' + secs + 's' : '+ Pensando… ' + secs + 's';
      btn.textContent = label;
      btn.title = label;
      bodyEl.textContent = typeof p.text === 'string' ? p.text : '';
      // estado expandido/recolhido persiste por mensagem entre re-renders (§3.2)
      bodyEl.hidden = !openParts.has(key);
      if (end) reasoningLive.delete(key);
      else reasoningLive.set(key, () => { const cur = m.parts.find((x) => x.id === part.id); if (cur) entry.render(cur); });
      ensureThinkTimer();
    },
  };
  block.appendChild(btn);
  block.appendChild(bodyEl);
  return entry;
}

function ensureThinkTimer() {
  if (reasoningLive.size && !thinkTimer) thinkTimer = setInterval(tickThink, 1000);
  if (!reasoningLive.size && thinkTimer) { clearInterval(thinkTimer); thinkTimer = null; }
}
function tickThink() { for (const fn of reasoningLive.values()) { try { fn(); } catch { /* defensivo */ } } }

// --- ferramenta: chip visível com estado, detalhe entrada/saída colapsável ---
function createToolEl(m, part) {
  const key = m.mid + '|' + part.id;
  const row = el('div', 'chat-tool');
  const toggle = el('button', 'chat-tool-toggle');
  toggle.type = 'button';
  const caret = el('span', 'chat-tool-caret', '▸');
  const titleEl = el('span', 'chat-tool-title');
  toggle.appendChild(caret);
  toggle.appendChild(titleEl);
  const detail = el('div', 'chat-tool-detail');
  detail.hidden = true;
  toggle.addEventListener('click', () => {
    detail.hidden = !detail.hidden;
    caret.textContent = detail.hidden ? '▸' : '▾';
    if (detail.hidden) openParts.delete(key); else openParts.add(key);
  });
  row.appendChild(toggle);
  row.appendChild(detail);
  return {
    el: row,
    render: (p) => {
      const st = p.state || {};
      const status = typeof st.status === 'string' ? st.status : 'pending';
      row.classList.remove('chat-tool-pending', 'chat-tool-running', 'chat-tool-ok', 'chat-tool-error');
      row.classList.add('chat-tool-' + (status === 'completed' ? 'ok' : status === 'error' ? 'error' : status));
      let title = typeof st.title === 'string' && st.title.trim() ? st.title.trim() : (p.tool || 'ferramenta');
      if (status === 'running') title += ' …';
      if (status === 'pending') title += ' (pendente)';
      titleEl.textContent = title;
      toggle.title = (p.tool || 'ferramenta') + (status === 'error' && st.error ? ': ' + st.error : ' · ' + status);
      // detalhe reconstruído a cada render (só muda quando o estado muda — barato)
      renderToolDetail(p, st, detail, key);
      if (openParts.has(key) && detail.hidden) { detail.hidden = false; caret.textContent = '▾'; }
      else if (!openParts.has(key) && !detail.hidden) { detail.hidden = true; caret.textContent = '▸'; }
    },
  };
}

function normOutput(o) {
  if (typeof o === 'string') return o;
  if (o == null) return '';
  try { return JSON.stringify(o); } catch { return String(o); }
}

function renderToolDetail(p, st, detail, key) {
  detail.textContent = '';
  let inputStr = '';
  try { inputStr = JSON.stringify(st.input != null ? st.input : p.input, null, 1); } catch { inputStr = ''; }
  detail.appendChild(collapsibleSec(key + '#i', 'entrada', inputStr, 200));
  if (st.status === 'completed') {
    detail.appendChild(collapsibleSec(key + '#o', 'saída', normOutput(st.output), 2000, 'ver tudo'));
  }
  if (st.status === 'error' && typeof st.error === 'string') {
    const err = el('div', 'chat-tool-error');
    err.textContent = 'erro: ' + trunc(st.error, 120);
    err.title = st.error;
    detail.appendChild(err);
  }
}

// Bloco colapsável entrada/saída: truncated + "expandir"/"recolher" (ou "ver
// tudo" p/ saída longa). Estado em openParts (persiste entre renders).
function collapsibleSec(ckey, label, text, cap, moreLabel) {
  const wrap = el('div', 'chat-tool-sec');
  const head = el('div', 'chat-tool-sec-head');
  head.appendChild(el('span', 'chat-tool-sec-label', label));
  const full = typeof text === 'string' && text.length > cap;
  const more = moreLabel || 'expandir';
  let btn = null;
  const pre = el('pre', 'chat-tool-pre');
  if (full) {
    btn = el('button', 'chat-tool-more', more);
    btn.type = 'button';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = openParts.has(ckey);
      if (isOpen) openParts.delete(ckey); else openParts.add(ckey);
      apply();
    });
    head.appendChild(btn);
  }
  function apply() {
    const isOpen = full && openParts.has(ckey);
    pre.textContent = full && !isOpen ? trunc(text, cap) : text;
    if (btn) btn.textContent = isOpen ? (more === 'ver tudo' ? 'recolher' : 'recolher') : more;
  }
  apply();
  wrap.appendChild(head);
  wrap.appendChild(pre);
  return wrap;
}

// ---------- step-finish / erros / interrupção (spec §3.5) ----------
function handleStepFinish(m, part) {
  m.turn = {
    finish: typeof part.reason === 'string' ? part.reason : null,
    cost: part.cost != null ? Number(part.cost) : null,
    tokens: (part.tokens && typeof part.tokens === 'object') ? part.tokens : null,
  };
  if (m.turn.finish === 'length') {
    m.truncated = true;
    announce('Resposta truncada (teto de saída).');
  }
  updateMsgFoot(m);
  updateTurnTokens(m);
  if (m.turn.tokens) {
    lastTokens = mergeTokenStats(lastTokens, m.turn.tokens, m.turn.cost);
    updateBadge();
  }
}

function mergeTokenStats(base, tokens, cost) {
  const t = tokens || {};
  const cache = t.cache && typeof t.cache === 'object' ? t.cache : {};
  const total = t.total != null ? Number(t.total)
    : (Number(t.input) || 0) + (Number(t.output) || 0) + (Number(t.reasoning) || 0);
  return {
    total: total > 0 ? total : (base ? base.total : 0),
    input: Number(t.input) || 0,
    output: Number(t.output) || 0,
    reasoning: Number(t.reasoning) || 0,
    cacheRead: Number(cache.read) || 0,
    cacheWrite: Number(cache.write) || 0,
    cost: cost != null && Number.isFinite(Number(cost)) ? Number(cost) : (base ? base.cost : 0),
  };
}

function updateTurnTokens(m) {
  if (!m || m.role !== 'assistant' || !m.tokensEl) return;
  const info = m.info || {};
  let src = null;
  if (info.tokens && typeof info.tokens === 'object') src = { tokens: info.tokens, cost: info.cost };
  else if (m.stepEnd) src = m.stepEnd;
  if (!src || !src.tokens) { m.tokensEl.hidden = true; return; }
  const st = src.tokens;
  const cache = (st.cache && typeof st.cache === 'object') ? st.cache : {};
  const total = st.total != null ? Number(st.total)
    : (Number(st.input) || 0) + (Number(st.output) || 0) + (Number(st.reasoning) || 0);
  m.tokensEl.textContent = 'tokens ↑' + num(st.input) + ' · ↓' + num(st.output) +
    ' · rac ' + num(st.reasoning) + (total > 0 ? ' · Σ ' + num(total) : '') +
    (src.cost != null ? ' · custo ' + custo(src.cost) : '');
  m.tokensEl.title = 'cache leitura/escrita ' + num(cache.read) + '/' + num(cache.write);
  m.tokensEl.hidden = false;
}

function applyMessageError(m, err) {
  if (!m || m.role !== 'assistant') return;
  const name = err && typeof err.name === 'string' ? err.name : '';
  const data = (err && err.data && typeof err.data === 'object') ? err.data : {};
  if (name === 'MessageAbortedError') m.aborted = true;
  else if (name === 'MessageOutputLengthError') {
    m.truncated = true;
    announce('Resposta truncada (teto de saída).');
  } else {
    m.errorMsg = (typeof data.message === 'string' && data.message) || name || 'erro';
  }
  updateMsgFoot(m);
}

function updateMsgFoot(m) {
  if (!m || !m.foot) return;
  m.foot.textContent = '';
  let any = false;
  if (m.truncated) {
    m.foot.appendChild(el('span', 'chat-chip-trunc', '⚠ Resposta truncada (teto de saída)'));
    any = true;
  }
  if (m.aborted) {
    m.foot.appendChild(el('span', 'chat-chip-abort', '⚠ Interrompido'));
    any = true;
  }
  if (m.errorMsg) {
    m.foot.appendChild(el('span', 'chat-chip-error', '⚠ ' + trunc(m.errorMsg, 200)));
    any = true;
  }
  m.foot.hidden = !any;
}

// ---------- delegação (spec §3.4/AC-14) ----------
function taskName(part, callID) {
  try {
    const st = part.state || {};
    const input = st.input || part.input || {};
    const t = input && typeof input === 'object' ? input : {};
    if (typeof t.description === 'string' && t.description.trim()) return t.description.trim();
    if (typeof t.subagent_type === 'string' && t.subagent_type.trim()) return t.subagent_type.trim();
  } catch { /* defensivo */ }
  return 'subagente';
}

function registerDelegation(m, part, callID) {
  const key = part.type === 'subtask'
    ? m.mid + '|sub|' + part.id
    : m.mid + '|task|' + (callID || part.id);
  if (delegs.has(key)) {
    // convergência (message.part.updated repetido): só re-sincroniza o banner
    const d = delegs.get(key);
    if (part.type === 'subtask') {
      const nm = typeof part.agent === 'string' ? part.agent.trim() : '';
      if (nm) d.name = nm;
    } else if (d.state === 'active') {
      const st = part.state || {};
      if (st.status === 'completed') closeDelegation(d, true);
      else if (st.status === 'error') closeDelegation(d, false);
    }
    renderBanner();
    return;
  }
  let name = 'subagente';
  if (part.type === 'subtask') {
    const nm = typeof part.agent === 'string' ? part.agent.trim() : '';
    if (nm) name = nm;
  } else {
    name = taskName(part, callID);
    const st = part.state || {};
    const childSid = st.metadata && typeof st.metadata.sessionId === 'string' ? st.metadata.sessionId : null;
    if (childSid && childAgent.has(childSid)) name = childAgent.get(childSid);
  }
  const d = { key, mid: m.mid, name, callID: callID || null, state: 'active', text: '', el: null };
  delegs.set(key, d);
  delegOrder.push(key);
  d.el = el('div', 'chat-deleg-row');
  d.el.textContent = 'Delegando para ' + d.name + '…';
  // insere na posição da parte na lista (após o elemento-renderizável anterior);
  // pseudo-part (tool.called antecipado, fora de m.parts) => fim do corpo
  let anchor = null;
  const idx = m.parts.indexOf(part);
  if (idx >= 0) {
    for (let i = 0; i < idx; i++) {
      const e = m.partEls.get(m.parts[i].id);
      if (e) anchor = e.el;
    }
  }
  if (idx < 0) m.body.appendChild(d.el);
  else if (anchor && anchor.nextSibling) m.body.insertBefore(d.el, anchor.nextSibling);
  else if (anchor) m.body.appendChild(d.el);
  else m.body.insertBefore(d.el, m.body.firstChild);
  renderBanner();
  announce('Delegando para ' + d.name + '…');
}

function closeDelegationByCallID(callID) {
  for (const k of delegOrder) {
    const d = delegs.get(k);
    if (d && d.state === 'active' && callID && d.callID === callID) closeDelegation(d, true);
  }
}

function closeDelegation(d, ok) {
  if (!d || d.state !== 'active') return;
  d.state = ok ? 'done' : 'failed';
  if (d.el) {
    d.el.textContent = ok ? 'Delegação concluída ✓' : 'Delegação falhou ✗';
    d.el.classList.add(ok ? 'chat-deleg-done' : 'chat-deleg-failed');
  }
  announce(ok ? 'Delegação concluída.' : 'Delegação falhou.');
  renderBanner();
}

function closeAllDelegations(ok) {
  for (const k of delegOrder) closeDelegation(delegs.get(k), ok);
}

// ---------- asks: permissão + pergunta (spec §3.6/AC-15/AC-16) ----------
// Cartões ficam no FIM da lista (rolam junto). Estados: open → waiting (POST em
// voo, aguardando SSE replied/rejected) → done (SSE) | expired (idle/erro) |
// erro-local (botões reabilitados + "Falha ao responder — tente novamente").
function postJSON(url, body) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(async (r) => {
    const j = await r.json().catch(() => null);
    if (!r.ok) {
      const msg = j && typeof j.error === 'string' ? j.error : 'HTTP ' + r.status;
      throw new Error(msg);
    }
    return j;
  });
}

function setAskDisabled(a, disabled) {
  if (a.btnWrap) a.btnWrap.querySelectorAll('button').forEach((b) => { b.disabled = disabled; });
  (a.inputs || []).forEach((i) => { i.disabled = disabled; });
}

function neutralizeAsk(a, text, cls) {
  a.state = 'done';
  if (a.btnWrap && a.btnWrap.parentNode) a.btnWrap.remove();
  (a.inputs || []).forEach((i) => { if (i.parentNode) i.remove(); });
  (a.optEls || []).forEach((list) => (list || []).forEach((b) => { b.disabled = true; }));
  a.el.classList.remove('chat-ask-open');
  a.el.classList.add('chat-ask-done');
  if (!a.el.querySelector('.chat-ask-result')) {
    a.el.appendChild(el('span', cls || 'chat-ask-result', text));
  }
  announce(text.replace(/[✓✗]/g, '').trim() + '.');
  updateChip();
}

function showAskError(a, msg) {
  if (!a.el) return;
  let line = a.el.querySelector('.chat-ask-error');
  if (!line) {
    line = el('div', 'chat-ask-error');
    a.el.appendChild(line);
  }
  line.textContent = 'Falha ao responder — tente novamente' + (msg ? ' (' + trunc(msg, 80) + ')' : '');
  setAskDisabled(a, false);
  announce('Falha ao responder. Tente novamente.');
}

// ---- permissão ----
function buildPermAsk(p) {
  const rid = p && (p.requestID || p.id);
  if (!rid || asks.has(rid) || closed) return;
  const a = { kind: 'perm', rid, state: 'open', el: null, btnWrap: null, inputs: [] };
  const card = el('div', 'chat-ask chat-ask-perm chat-ask-open');
  card.appendChild(el('div', 'chat-ask-title', 'Permissão solicitada'));
  let detail = typeof p.permission === 'string' ? p.permission : 'ferramenta';
  if (Array.isArray(p.patterns) && p.patterns.length) detail += ' · ' + trunc(p.patterns.join(', '), 160);
  if (p.tool && p.tool.callID) detail += ' · ' + trunc(String(p.tool.callID), 40);
  const det = el('div', 'chat-ask-detail', detail);
  det.title = detail;
  card.appendChild(det);
  const btnWrap = el('div', 'chat-ask-btns');
  const okBtn = el('button', 'chat-ask-yes', 'Aprovar');
  okBtn.type = 'button';
  const noBtn = el('button', 'chat-ask-no', 'Rejeitar');
  noBtn.type = 'button';
  okBtn.addEventListener('click', () => replyPermission(rid, 'once'));
  noBtn.addEventListener('click', () => replyPermission(rid, 'reject'));
  btnWrap.appendChild(okBtn);
  btnWrap.appendChild(noBtn);
  card.appendChild(btnWrap);
  a.btnWrap = btnWrap;
  a.el = card;
  asks.set(rid, a);
  els.list.appendChild(card);
  if (followEnd) scrollToEnd(); else markNew();
  updateChip();
  announce('Permissão solicitada: ' + trunc(detail, 120));
}

function replyPermission(rid, reply) {
  const a = asks.get(rid);
  if (!a || a.state !== 'open' || !sid) return;
  setAskDisabled(a, true);
  const err = a.el.querySelector('.chat-ask-error');
  if (err) err.remove();
  postJSON('/api/chat/permission', { sessionId: sid, requestID: rid, reply })
    .then(() => {
      // resultado final chega via SSE permission.replied (once|always|reject)
    })
    .catch((e) => {
      a.state = 'open';
      showAskError(a, e && e.message);
    });
}

function onPermReplied(p) {
  const rid = p && (p.requestID || p.id);
  const a = asks.get(rid);
  if (!a) return;
  neutralizeAsk(a, p.reply === 'reject' ? 'Permissão rejeitada ✗' : 'Permissão aprovada ✓');
}

// ---- pergunta ----
function buildQuestionAsk(q) {
  const rid = q && (q.requestID || q.id);
  if (!rid || asks.has(rid) || closed) return;
  const questions = Array.isArray(q.questions) ? q.questions : [];
  const a = {
    kind: 'question', rid, state: 'open', el: null, btnWrap: null,
    inputs: [], optEls: [], sel: [], custom: [], questions,
  };
  const card = el('div', 'chat-ask chat-ask-question chat-ask-open');
  for (let i = 0; i < questions.length; i++) {
    const qi = questions[i] || {};
    const qEl = el('div', 'chat-ask-q');
    qEl.appendChild(el('span', 'chat-ask-q-text', typeof qi.question === 'string' ? qi.question : 'Pergunta'));
    if (qi.header) qEl.appendChild(el('span', 'chat-ask-q-header', String(qi.header)));
    card.appendChild(qEl);
    a.sel[i] = new Set();
    a.custom[i] = '';
    a.optEls[i] = [];
    const opts = el('div', 'chat-ask-opts');
    for (const opt of qi.options || []) {
      const label = typeof opt === 'string' ? opt : (opt && opt.label) || '';
      const desc = opt && typeof opt === 'object' && typeof opt.description === 'string' ? opt.description : '';
      const b = el('button', 'chat-ask-opt', label);
      b.type = 'button';
      if (desc) b.title = desc;
      b.addEventListener('click', () => {
        if (a.state !== 'open') return;
        if (qi.multiple) {
          if (a.sel[i].has(label)) a.sel[i].delete(label); else a.sel[i].add(label);
        } else {
          const had = a.sel[i].has(label);
          a.sel[i].clear();
          if (!had) a.sel[i].add(label);
        }
        if ((a.custom[i] || '').trim()) { a.custom[i] = ''; if (a.inputs[i]) a.inputs[i].value = ''; }
        syncQSelection(a, i);
        validateQuestion(a);
      });
      opts.appendChild(b);
      a.optEls[i].push(b);
    }
    card.appendChild(opts);
    const ci = el('input', 'chat-ask-custom');
    ci.type = 'text';
    ci.placeholder = 'outra resposta';
    ci.setAttribute('aria-label', 'outra resposta');
    ci.addEventListener('input', () => {
      if (a.state !== 'open') return;
      a.custom[i] = ci.value;
      if (ci.value.trim()) {
        // texto livre substitui opções marcadas (evita resposta contraditória)
        a.sel[i].clear();
        syncQSelection(a, i);
      }
      validateQuestion(a);
    });
    card.appendChild(ci);
    a.inputs[i] = ci;
  }
  const foot = el('div', 'chat-ask-btns');
  const sendBtn = el('button', 'chat-ask-send', 'Responder');
  sendBtn.type = 'button';
  sendBtn.disabled = true;
  sendBtn.addEventListener('click', () => submitQuestion(a));
  const rejBtn = el('button', 'chat-ask-no', 'Rejeitar');
  rejBtn.type = 'button';
  rejBtn.addEventListener('click', () => rejectQuestion(a));
  foot.appendChild(sendBtn);
  foot.appendChild(rejBtn);
  card.appendChild(foot);
  a.btnWrap = foot;
  a.sendBtn = sendBtn;
  a.el = card;
  asks.set(rid, a);
  els.list.appendChild(card);
  if (followEnd) scrollToEnd(); else markNew();
  updateChip();
  announce('Pergunta do agente aguardando resposta. Selecione uma opção ou escreva uma resposta.');
}

function syncQSelection(a, i) {
  (a.optEls[i] || []).forEach((b, j) => {
    const qi = a.questions[i] || {};
    const opt = qi.options && qi.options[j];
    const label = typeof opt === 'string' ? opt : (opt && opt.label) || '';
    b.classList.toggle('chat-ask-opt-sel', a.sel[i].has(label));
  });
}

function validateQuestion(a) {
  const sendBtn = a.sendBtn || null;
  if (!sendBtn) return;
  const ok = a.questions.every((qi, i) => (a.sel[i] && a.sel[i].size > 0) || (a.custom[i] || '').trim().length > 0);
  sendBtn.disabled = !ok;
}

function submitQuestion(a) {
  if (!a || a.state !== 'open' || !sid) return;
  const answers = a.questions.map((qi, i) => {
    const list = Array.from(a.sel[i] || []);
    const custom = (a.custom[i] || '').trim();
    if (custom) list.push(custom);
    return list;
  });
  if (!answers.every((l) => l.length > 0)) return;
  setAskDisabled(a, true);
  const err = a.el.querySelector('.chat-ask-error');
  if (err) err.remove();
  a.echo = answers.flat().join(', ');
  postJSON('/api/chat/question', { requestID: a.rid, answers })
    .then(() => {
      // resultado final chega via SSE question.replied | question.rejected
    })
    .catch((e) => {
      a.state = 'open';
      showAskError(a, e && e.message);
    });
}

function rejectQuestion(a) {
  if (!a || a.state !== 'open' || !sid) return;
  setAskDisabled(a, true);
  const err = a.el.querySelector('.chat-ask-error');
  if (err) err.remove();
  postJSON('/api/chat/question', { requestID: a.rid, reject: true }).catch((e) => {
    a.state = 'open';
    showAskError(a, e && e.message);
  });
}

function onQuestionReplied(p) {
  const rid = p && (p.requestID || p.id);
  const a = rid ? asks.get(rid) : null;
  const target = (a && a.kind === 'question')
    ? a
    : Array.from(asks.values()).find((x) => x.kind === 'question' && (x.state === 'waiting' || x.state === 'open'));
  if (!target) return;
  neutralizeAsk(target, 'Pergunta respondida ✓');
  if (target.echo) target.el.appendChild(el('div', 'chat-ask-detail', target.echo));
}

function onQuestionRejected(p) {
  const rid = p && (p.requestID || p.id);
  const a = rid && asks.get(rid);
  if (a) neutralizeAsk(a, 'Pergunta rejeitada ✗');
}

// sessão idle/erro com ask aberto => marca "sem resposta" (desvio registrado)
function expireOpenAsks() {
  for (const a of asks.values()) {
    if (a.state !== 'open' && a.state !== 'waiting') continue;
    if (a.btnWrap && a.btnWrap.parentNode) a.btnWrap.remove();
    (a.inputs || []).forEach((i) => { if (i.parentNode) i.remove(); });
    (a.optEls || []).forEach((list) => (list || []).forEach((b) => { b.disabled = true; }));
    a.state = 'expired';
    a.el.classList.remove('chat-ask-open');
    a.el.classList.add('chat-ask-done');
    if (!a.el.querySelector('.chat-ask-result')) {
      a.el.appendChild(el('span', 'chat-ask-result', '…sem resposta (sessão interrompida)'));
    }
  }
  updateChip();
}

// ---------- hidratação (spec §6.3/AC-04/AC-20) ----------
let hydrateBuf = [];      // eventos SSE bufferizados durante a hidratação
let cancelInFlight = false;
let sendFailed = false;

function showHydrateError() {
  hydrateFailed = true;
  if (!els.hydrateErr) return;
  els.hydrateErr.hidden = false;
  if (els.emptyEl) els.emptyEl.hidden = true;
}

function hideHydrateError() {
  hydrateFailed = false;
  if (!els.hydrateErr) return;
  els.hydrateErr.hidden = true;
  // read-only: o vazio é decidido pelo fim da hidratação (syncEmptyState 'ro')
  if (els.emptyEl) els.emptyEl.hidden = roView ? true : msgs.size > 0;
}

// Estado vazio (.drawer-empty) por modo (contrato §3.6/R20):
// - 'cold':  A.8 — literal EXISTENTE do buildShell (abertura fria/F5/ponteiro
//            NULL; o indicador de rotação é feedback de ação, não estado durável);
// - 'reset': A.7 — pós-rotação bem-sucedida e saída "Iniciar nova sessão" sem
//            ativa (feedback da ação);
// - 'ro':    read-only sem mensagens => A.11 ('Sessão sem mensagens'); com
//            mensagens => oculto.
function syncEmptyState(mode) {
  if (!els.emptyEl) return;
  if (mode === 'reset') {
    els.emptyEl.textContent = TXT_EMPTY_RESET;
    els.emptyEl.hidden = false;
    return;
  }
  if (mode === 'ro') {
    if (msgs.size === 0) {
      els.emptyEl.textContent = TXT_NO_MSGS;
      els.emptyEl.hidden = false;
    } else {
      els.emptyEl.hidden = true;
    }
    return;
  }
  els.emptyEl.textContent = TXT_EMPTY_COLD;
  els.emptyEl.hidden = msgs.size > 0;
}

// Seleção inicial (contrato §3.1/R6): o ponteiro ativo decide o que hidratar —
// GET /api/chat/active NUNCA responde 503 (site-DB-first) e nunca se usa o
// list[0] do serve. Falha (502/rede) => marca offline (health corrige depois;
// banner offline cobre o contexto — padrão do antigo loadSessions). O modo
// read-only NÃO é tocado (R15 — vista efêmera; F5/reabertura voltam ao ponteiro).
async function loadActive() {
  if (!agentId || closed || roView) return;
  const g = gen;
  let activeSid = null;
  try {
    const r = await fetch('/api/chat/active?agent=' + encodeURIComponent(agentId));
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    if (closed || gen !== g || roView) return;
    activeSid = (j && typeof j.sessionId === 'string' && j.sessionId) ? j.sessionId : null;
  } catch {
    if (closed || gen !== g || roView) return;
    markServeDown(); // 502/erro => serviço fora; health corrige depois
    return;
  }
  sid = activeSid;
  if (sid) {
    // Enriquecimento DISPLAY-ONLY do título (C8 — preserva o ".drawer-title"
    // atual): /api/chat/sessions permanece no contrato (§2.4) mas não é mais o
    // seletor inicial (R6) — aqui é só busca do título pelo sid já decidido.
    // Título vazio/falha NÃO apaga o título corrente (semântica antiga do
    // loadSessions: `if (list[0].title) sessTitle = ...`).
    const t = await loadSessionTitle(sid);
    if (closed || gen !== g || roView) return;
    if (t) sessTitle = t;
    updateTitle();
    hydrate(sid);
  } else {
    // sem sessão ainda: estado vazio, input habilitado (AC-20; R20: frio => A.8)
    sid = null;
    sessTitle = ''; // re-hidratação: sessão sumiu => título volta ao default
    hydrated = true;
    hideHydrateError();
    clearMessages();
    syncEmptyState('cold'); // A.8 (literal existente no buildShell) + visível
    refreshControls();
    updateTitle();
    updateChip();
    syncControls();
  }
}

// Título da sessão ativa via /api/chat/sessions (busca por id — NÃO seleção,
// R6/§2.4). Falha => '' silencioso (título fica "sem sessão"/SSE atualiza depois).
async function loadSessionTitle(sessionId) {
  try {
    const r = await fetch('/api/chat/sessions?agent=' + encodeURIComponent(agentId));
    if (!r.ok) return '';
    const j = await r.json();
    const list = (j && Array.isArray(j.sessions)) ? j.sessions : [];
    const hit = list.find((s) => s && s.id === sessionId);
    return (hit && typeof hit.title === 'string') ? hit.title : '';
  } catch { return ''; }
}

// Lista de arquivadas do seletor (contrato §3.3/R18): GET /api/chat/archive —
// SQLite do site puro (não toca o serve; a lista aparece mesmo com serve down).
// Chamada no open e após rotação. Falha na listagem => oculto silenciosamente
// (degradação graciosa; banner offline já cobre o contexto).
async function loadArchive() {
  if (!agentId || closed) return;
  const g = gen;
  try {
    const r = await fetch('/api/chat/archive?agent=' + encodeURIComponent(agentId));
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    if (closed || gen !== g) return;
    const list = (j && Array.isArray(j.sessions)) ? j.sessions : [];
    archiveItems = list.filter((s) => s && typeof s.sessionId === 'string' && s.sessionId);
  } catch {
    if (closed || gen !== g) return;
    archiveItems = []; // R18: falha => seletor oculto, sem erro visível extra
  }
  renderArchiveSelect();
  syncControls();
}

// (Re)monta as opções do seletor (A.3 — ordenação created_at DESC já vem do BE)
// e preserva a seleção atual (read-only; R19 — item permanece no seletor).
function renderArchiveSelect() {
  const sel = els.histSel;
  if (!sel) return;
  sel.textContent = '';
  const ph = el('option', null, TXT_HIST_PLACEHOLDER);
  ph.value = '';
  ph.disabled = true;
  sel.appendChild(ph);
  for (const it of archiveItems) {
    const opt = el('option', null, archiveOptionLabel(it));
    opt.value = it.sessionId;
    sel.appendChild(opt);
  }
  sel.value = (roView && roView.sessionId) ? roView.sessionId : '';
}

// Mudança no seletor (R16): entra no read-only do item escolhido. O placeholder
// (value '') é disabled — não re-selecionável pelo usuário; defesa: valor
// reverte para a seleção atual (read-only) ou placeholder.
function onHistChange() {
  if (closed || !els.histSel) return;
  const v = els.histSel.value;
  const item = archiveItems.find((s) => s.sessionId === v);
  const revert = () => { els.histSel.value = (roView && roView.sessionId) ? roView.sessionId : ''; };
  if (!item) { revert(); return; }
  if (!enterReadOnly(item)) revert();
}

function clearMessages() {
  for (const m of msgs.values()) if (m.row && m.row.parentNode) m.row.remove();
  msgs.clear();
  order = [];
  openParts.clear();
  reasoningLive.clear();
  ensureThinkTimer();
  delegs.clear();
  delegOrder = [];
  if (els.list) els.list.textContent = '';
  // read-only: vazio permanece oculto (decidido no fim da hidratação — 'ro')
  if (els.emptyEl) els.emptyEl.hidden = roView ? true : msgs.size > 0;
  queuedMids.clear();
  lastTokens = null;
  ctxPct = null;
  retryInfo = null;
  busy = false;
  updateBadge();
  renderBanner();
  updateChip();
}

async function hydrate(sessionId) {
  if (closed || !sessionId) return;
  // Sobreposição (demanda chat-sqlite-historico): hidratação mais nova (entrada/
  // saída do read-only, re-hidratação rápida) prevalece sobre a em voo — a
  // anterior vira zumbi e sai calada na checagem de seq abaixo (sem pisar na
  // flag hydrating da nova). Fluxo único comportamento idêntico ao anterior.
  if (hydrating) hydrateSeq += 1;
  const seq = ++hydrateSeq;
  const g = gen;
  hydrating = true;
  hydrateBuf = [];
  hideHydrateError();
  try {
    const r = await fetch('/api/chat/history?sessionId=' + encodeURIComponent(sessionId) + '&limit=200');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    if (closed || gen !== g || seq !== hydrateSeq) return; // staleness/sobreposição
    if (sid !== sessionId) { hydrating = false; return; }
    clearMessages();
    let lastAssistant = null;
    for (const msg of (j.messages || [])) {
      const info = msg.info || {};
      const m = ensureMsg(info.id, info.role, info);
      if (!m) continue;
      for (const part of msg.parts || []) upsertPart(m.mid, part);
      if (m.role === 'user' && m.parts.some((p) => p.type === 'text')) renderUserText(m);
      if (m.role === 'assistant') {
        if (info.error) applyMessageError(m, info.error);
        updateTurnTokens(m);
        lastAssistant = m;
      }
    }
    // modelo: último assistant info (fallback /api/model-config se vazio)
    if (lastAssistant && lastAssistant.info && lastAssistant.info.model) modelFromSession(lastAssistant.info);
    else if (j.messages && !j.messages.some((x) => x.info && x.info.role === 'assistant')) {
      const first = j.messages.find((x) => x.info && x.info.model);
      if (first) modelFromSession(first.info);
    }
    // Sessão ATIVA apenas: asks pendentes + status + repõe otimista. No
    // read-only (R17): pending de arquivada NUNCA renderiza (defesa em
    // profundidade), sem fetchStatus e sem lastSend (input ausente no modo).
    if (!roView) {
      const pending = j.pending || {};
      for (const p of pending.permissions || []) buildPermAsk(p);
      for (const q of pending.questions || []) buildQuestionAsk(q);
      // status atual (busy/retry) — eventos SSE continuam a partir daqui
      fetchStatus(sessionId).catch(() => {});
      // mensagem otimista ainda ausente do histórico (corrida de corrida) => repõe
      if (lastSend && !msgs.has(lastSend.messageID)) {
        const m = ensureMsg(lastSend.messageID, 'user', { role: 'user', time: { created: Date.now() } });
        if (m) {
          upsertPart(m.mid, { id: m.mid + '|opt', type: 'text', text: lastSend.text, messageID: m.mid });
          renderUserText(m);
        }
      }
    }
    hydrated = true;
    hydrating = false;
    refreshControls();
    updateChip();
    syncEmptyState(roView ? 'ro' : 'cold');
    scrollToEnd();
    replayBuf();
  } catch (e) {
    if (closed || gen !== g || seq !== hydrateSeq) return;
    hydrating = false;
    hydrated = false;
    showHydrateError(e && e.message);
    announce('Não foi possível carregar a conversa.');
  }
}

async function fetchStatus(sessionId) {
  const g = gen;
  try {
    const r = await fetch('/api/chat/status?sessionId=' + encodeURIComponent(sessionId));
    if (!r.ok) return;
    const j = await r.json();
    if (closed || gen !== g || sid !== sessionId) return;
    if (j && j.status === 'busy') busy = true;
    else if (j && j.status === 'retry') { busy = true; retryInfo = { attempt: j.attempt || 1, message: j.message || '' }; }
    else { busy = false; retryInfo = null; }
    updateChip();
    refreshControls();
  } catch { /* defensivo: SSE corrige em seguida */ }
}

function replayBuf() {
  const buf = hydrateBuf;
  hydrateBuf = [];
  // dispatch direto: o dedupe já marcou esses ids no buffer (não re-filterizar)
  for (const ev of buf) {
    try { dispatchEvent(ev || {}); } catch { /* defensivo */ }
  }
}

// ---------- controles de input (spec §6.6/§6.9) ----------
function refreshControls() {
  if (!els.ta) return;
  if (roView) {
    // Read-only (R17/E5): área de input, erro de envio e reenvio ocultos/des
    //abilitados — conversa estática; SSE não alcança o fluxo de envio
    // (guard em handleEnvelope). Mensagens seguem roláveis.
    if (els.inputArea) els.inputArea.hidden = true;
    els.ta.hidden = true;
    els.ta.disabled = true;
    els.sendBtn.hidden = true;
    els.sendBtn.disabled = true;
    els.cancelBtn.hidden = true;
    if (els.sendError) els.sendError.hidden = true;
    if (els.resendBtn) els.resendBtn.hidden = true;
    syncControls();
    return;
  }
  if (els.inputArea) els.inputArea.hidden = false;
  els.ta.hidden = false;
  els.sendBtn.hidden = false;
  const offline = serveDown;
  const ready = hydrated && !offline;
  els.ta.disabled = !ready;
  els.sendBtn.disabled = !ready || sendInFlight;
  els.cancelBtn.hidden = !busy;
  els.cancelBtn.disabled = offline || cancelInFlight;
  els.sendError.hidden = !(sendFailed || cancelFailed);
  if (ready && !sendInFlight) els.ta.focus({ preventScroll: true });
  syncControls(); // busy/estado muda aqui -> linha de controles reavalia botão/histórico (R8/E3/E8)
}

// ---------- rotação + read-only (demanda chat-sqlite-historico, contrato §3) ----------

// Linha de controles (R11/R18/R8/E3/E8):
// - "Nova sessão" visível só com sessão ativa (R11; some no read-only e sem sid);
//   disabled com title quando bloqueado: serveDown => A.10; agente em execução =>
//   A.4 (o aviso A.10 também aparece como banner offline — o title é a forma
//   específica do botão);
// - aviso estático de bloqueio/falha A.4/A.9 no DOM (E3/C6 — não só tooltip);
// - seletor "Histórico" visível só com ≥1 arquivada (R18) — também em read-only:
//   a seleção reflete o item em vista e a troca entre arquivadas segue disponível
//   (onHistChange => enterReadOnly do novo item).
function syncControls() {
  if (!els.controls) return;
  const blocked = busy || !!retryInfo;
  const showNew = !!sid && !roView;                 // R11: sem sessão ativa, some
  const showHist = archiveItems.length > 0;         // R18: só se há arquivadas (visível também em read-only — troca de item via seletor segue disponível)
  const warnText = roView ? '' : ((blocked || rotateBusy409) ? TXT_BUSY_WARN : rotateError); // E3/E8: A.4 em execução, A.9 em falha
  els.controls.hidden = !(showNew || showHist || warnText);
  if (els.newBtn) {
    els.newBtn.hidden = !showNew;
    els.newBtn.disabled = !!rotateInFlight || blocked || serveDown || rotateBusy409;
    if (serveDown) els.newBtn.title = TXT_OFFLINE_TITLE;               // A.10 (E4)
    else if (blocked || rotateBusy409) els.newBtn.title = TXT_BUSY_WARN; // A.4 (E3/E8)
    else els.newBtn.title = '';
    els.newBtn.setAttribute('aria-disabled', String(els.newBtn.disabled));
  }
  if (els.histSel) els.histSel.hidden = !showHist;
  if (els.rotateWarn) {
    els.rotateWarn.textContent = warnText;
    els.rotateWarn.hidden = !warnText;
    // A.4 (bloqueio) => tom --esperando; A.9 (falha) => tom --error (CSS)
    els.rotateWarn.classList.toggle('warn-error', warnText !== '' && warnText !== TXT_BUSY_WARN);
  }
}

// Botão de rotação (contrato §3.2/R7/R8/R20): POST /api/chat/rotate. Sem sid
// não há ação (botão some — R11). 409 {error:'busy'} => aviso A.4 até o agente
// liberar; outras falhas (503/rede) => A.9 até nova tentativa. Sucesso: entrada
// nova zera o contexto da aba (A.7 — R20) e recarrega a lista de arquivadas.
async function rotateSession() {
  if (closed || !agentId || rotateInFlight || roView) return; // roView: botão some (R11) — guarda redundante
  if (!sid) return; // R11: sem sessão ativa não há rotação (botão hidden; defesa)
  if (busy || retryInfo || rotateBusy409 || serveDown) { syncControls(); return; } // já bloqueado — nada a fazer
  const g = gen;
  rotateInFlight = true;
  rotateError = '';
  syncControls();
  try {
    const j = await postJSON('/api/chat/rotate', { agentId });
    if (closed || gen !== g) return;
    rotateBusy409 = false;
    rotateError = '';
    if (j && j.archived === true) {
      // R7: transação de rotação done — ponteiro cai p/ NULL, ctx zerado; o sid
      // antigo sai da aba e vira item do seletor (recarregado abajo via F2)
      sid = null;
      hydrated = true;
      retryInfo = null;
      busy = false;
      clearMessages();
      hideSendError();
      syncEmptyState('reset'); // A.7 — R20: estado vazio pós-rotação é a mensagem de rotação
      if (els.histSel) els.histSel.value = '';
      refreshControls();
      updateTitle();
      updateChip();
      loadArchive(); // lista ganha o item recém-arquivado (F2: resumo já preenchido)
      announce(TXT_EMPTY_RESET);
    } else {
      // {ok:true, archived:false} — R10 no-op: não havia sessão p/ arquivar; o
      // estado da aba não muda. Silencioso (não é falha — sem A.9).
      syncControls();
    }
  } catch (e) {
    if (closed || gen !== g) return;
    rotateInFlight = false;
    if (e && e.message === 'busy') {
      rotateBusy409 = true; // E8: aviso A.4 até liberar (após idle/sucesso)
    } else {
      rotateError = TXT_ROTATE_FAIL; // A.9: 503/rede/4xx genérico
    }
    syncControls();
  } finally {
    if (!closed && gen === g) rotateInFlight = false;
    syncControls();
  }
}

// Entrada no modo somente-leitura (R15/R16/R17) de um item arquivado:
// snapshot da sessão ativa p/ ação de saída (R20 — sem ativa => "Iniciar nova
// sessão"); sid vira o item; vista estática (sem SSE/asks); título = resumo
// da sessão (A.11 fallback). Retorna false se o item já está em vista.
function enterReadOnly(item) {
  if (closed || !item || typeof item.sessionId !== 'string' || !item.sessionId) return false;
  if (roView && roView.sessionId === item.sessionId && hydrated) return false; // já em vista (select reposto pelo chamador)
  if (!roView) roActiveSid = sid; // 1ª entrada do ciclo: snapshot do sid ativo (null => saída "Iniciar nova sessão", R20)
  roView = item;
  // flags de fluxo ativo: limpeza p/ a entrada não herdar estado da sessão ativa
  retryInfo = null;
  busy = false;
  sendFailed = false;
  cancelInFlight = false;
  cancelFailed = false;
  lastSend = null;
  for (const k of Array.from(pendingSends.keys())) pendingSends.delete(k);
  sendInFlight = false;
  hideSendError();
  clearMessages(); // esvazia a lista anterior (ativa ou outro arquivado) antes da hidratação do item
  asks.clear();    // cards de ask saem do DOM via clearMessages; o Map precisa de limpeza manual
  // (asks da sessão ativa são re-buscados do pending na saída — loadActive/hydrate)
  sid = item.sessionId; // vista reusa o mesmo fluxo de hidratação/estado do chat
  sessTitle = (typeof item.summary === 'string' && item.summary.replace(/\s+/g, ' ').trim()) || TXT_NO_MSGS;
  updateTitle();
  renderBanner(); // guard roView: delegação/offline some (robar é o feedback do modo)
  syncRoBar();
  updateChip();
  hydrate(sid);
  announce(TXT_RO_BAND);
  return true;
}

// Saída do modo somente-leitura (R16/R20):
// - toActive=true  => volta p/ sessão ativa (carrega ponteiro; sem ptr/rede ok
//   => estado frio A.8 — hidratação decide);
// - toActive=false ("Iniciar nova sessão") => estado vazio A.7, ctx zerado.
function exitReadOnly(toActive) {
  if (closed || !roView) return;
  roView = null;
  const hadActive = !!roActiveSid;
  roActiveSid = null;
  sid = null; // vista read-only usa sid p/ o item; sai-sempre-reset (R20)
  retryInfo = null;
  busy = false;
  sendFailed = false;
  cancelInFlight = false;
  cancelFailed = false;
  lastSend = null;
  sendInFlight = false;
  hideSendError();
  hideHydrateError();
  clearMessages();
  if (els.histSel) els.histSel.value = '';
  syncRoBar();
  updateChip();
  if (toActive && hadActive) {
    sessTitle = ''; // título re-vem do ponteiro (loadActive)
    updateTitle();
    loadActive(); // sem ptr ou rede ok: A.8 frio (hidratação/syncEmptyState 'cold')
  } else {
    // sem sessão ativa para voltar: novo contexto zerado (A.7 — R20)
    hydrated = true;
    sessTitle = '';
    updateTitle();
    syncEmptyState('reset');
    refreshControls();
    updateChip();
    announce(TXT_EMPTY_RESET);
  }
  syncControls();
}

// Faixa read-only (contrato §3.4): A.5 + ação de saída única por estado.
// Sem ativa (roActiveSid null) => "Iniciar nova sessão"; com ativa => "Voltar
// para sessão ativa". aria-label idêntico ao texto. Sempre habilitada: o
// ponteiro lê o SQLite do site, sem dependência do serve.
function syncRoBar() {
  if (!els.roBar) return;
  if (!roView) { els.roBar.hidden = true; els.roBar.textContent = ''; return; }
  els.roBar.hidden = false;
  els.roBar.textContent = '';
  const txt = el('span', 'chat-robar-text', TXT_RO_BAND);
  const goActive = !!roActiveSid;
  const btn = el('button', 'chat-robar-btn', goActive ? TXT_RO_BACK : TXT_RO_NEW);
  btn.type = 'button';
  btn.setAttribute('aria-label', goActive ? TXT_RO_BACK : TXT_RO_NEW);
  btn.addEventListener('click', () => { if (!closed && roView) exitReadOnly(goActive); });
  els.roBar.appendChild(txt);
  els.roBar.appendChild(btn);
}

// ---------- envio (spec §6.6/AC-04/AC-24) ----------
// messageID do cliente (D4): aceito = POST 200 OU prompt.admitted/prompted do
// mesmo messageID (o primeiro que chegar). Textarea só limpa no ACEITE.
function sendMessage() {
  if (closed || !agentId || serveDown || !hydrated || roView) return; // roView: conversa arquivada é estática (R5)
  const text = (els.ta.value || '').trim();
  if (!text) return;
  const g = gen;
  // Reenviar reutiliza o messageID quando o texto NÃO mudou (AC-24 — sem
  // duplicação no runtime); texto editado => messageID novo.
  const reuse = sendFailed && lastSend && lastSend.text === text;
  if (!reuse && pendingSends.size && lastSend && lastSend.text === text) return;
  const mid = reuse ? lastSend.messageID : uid();
  pendingSends.set(mid, text);
  sendInFlight = true;
  sendFailed = false;
  cancelFailed = false;
  lastSend = { messageID: mid, text };
  hideSendError();
  if (!sid) creatingSession = true;
  // mensagem otimista (some se o POST falhar — texto volta pro campo)
  const m = ensureMsg(mid, 'user', { role: 'user', time: { created: Date.now() } });
  if (m) {
    upsertPart(mid, { id: mid + '|opt', type: 'text', text, messageID: mid });
    renderUserText(m);
    scrollToEnd();
  }
  refreshControls();
  postJSON('/api/chat/message', { agentId, sessionId: sid, text, messageID: mid })
    .then((j) => {
      if (closed || gen !== g) return;
      creatingSession = false;
      if (j && typeof j.sessionId === 'string' && j.sessionId && j.sessionId !== sid) {
        sid = j.sessionId; // primeira mensagem da sessão nova (AC-20)
        hydrate(sid);
      }
      ackMessage(mid);
    })
    .catch((e) => {
      if (closed || gen !== g) return;
      creatingSession = false;
      pendingSends.delete(mid);
      sendInFlight = pendingSends.size > 0;
      sendFailed = true;
      // desfaz a otimista: a mensagem permanece no campo (spec §6.6)
      const m = msgs.get(mid);
      if (m && m.row && m.row.parentNode) m.row.remove();
      msgs.delete(mid);
      const i = order.indexOf(mid);
      if (i >= 0) order.splice(i, 1);
      // o campo NUNCA foi limpo durante o envio: o texto preservado já está lá
      showSendError((e && e.message) || 'falha ao enviar');
      refreshControls();
    });
}

function ackMessage(mid) {
  // aceite: limpa o campo SOMENTE se o texto não mudou desde o envio
  if (!pendingSends.has(mid)) return;
  const sentText = pendingSends.get(mid);
  pendingSends.delete(mid);
  sendInFlight = pendingSends.size > 0;
  if (closed) return;
  const isLast = lastSend && lastSend.messageID === mid;
  if (isLast) {
    if (els.ta.value.trim() === sentText) {
      els.ta.value = '';
      els.ta.style.height = 'auto';
    }
    sendFailed = false;
    hideSendError();
  }
  refreshControls();
}

function showSendError(msg) {
  els.sendError.hidden = false;
  els.sendErrorText.textContent = 'Falha ao enviar — sua mensagem foi preservada no campo.' + (msg ? ' (' + trunc(msg, 80) + ')' : '');
  els.resendBtn.hidden = false;
}

function hideSendError() {
  if (!els.sendError) return;
  els.sendError.hidden = true;
  els.sendErrorText.textContent = '';
}

function resendLast() {
  if (!lastSend) return;
  // o campo já contém o texto preservado; reenvia com o mesmo messageID
  els.ta.value = lastSend.text;
  sendMessage();
}

// ---------- cancelar (spec §6.7) ----------
let cancelFailed = false;
function cancelSession() {
  if (!sid || cancelInFlight || serveDown || roView) return; // roView: botão oculto (defesa em profundidade)
  const g = gen;
  cancelInFlight = true;
  cancelFailed = false;
  els.cancelBtn.textContent = 'Cancelando…';
  els.cancelBtn.disabled = true;
  postJSON('/api/chat/cancel', { sessionId: sid })
    .then(() => {
      // busy resolve via SSE session.idle; reabilita no idle
    })
    .catch((e) => {
      if (closed || gen !== g) return;
      cancelInFlight = false;
      cancelFailed = true;
      els.cancelBtn.textContent = 'Cancelar';
      els.sendError.hidden = false;
      els.sendErrorText.textContent = 'Falha ao cancelar — tente novamente' + (e && e.message ? ' (' + trunc(e.message, 60) + ')' : '');
      els.resendBtn.hidden = true;
      refreshControls();
    });
}

function afterIdle() {
  cancelInFlight = false;
  cancelFailed = false;
  els.cancelBtn.textContent = 'Cancelar';
  els.sendError.hidden = true;
  els.resendBtn.hidden = true;
  busy = false;
  retryInfo = null;
  rotateBusy409 = false; // E3/E8: agente liberou => aviso A.4 some e botão habilita
  // selos "Na fila" pertencem à mensagem admitida; idle => fila drenada
  for (const mid of Array.from(queuedMids)) unmarkQueued(mid);
  closeAllDelegations(false);
  expireOpenAsks();
  refreshControls();
  updateChip();
}

// ---------- health do serviço (spec §6.9/AC-18) ----------
function startHealth() {
  stopHealth();
  const g = gen;
  const tick = async () => {
    if (closed || gen !== g) return;
    try {
      const r = await fetch('/api/chat/health');
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      if (closed || gen !== g) return;
      const up = !!(j && j.serveUp);
      if (!up && !serveDown) markServeDown();
      else if (up && serveDown) markServeUp();
    } catch {
      if (closed || gen !== g) return;
      if (!serveDown) markServeDown();
    } finally {
      if (!closed && gen === g) healthTimer = setTimeout(tick, 10000);
    }
  };
  tick();
}

function stopHealth() {
  if (healthTimer) { clearTimeout(healthTimer); healthTimer = null; }
}

function markServeDown() {
  if (serveDown) return;
  serveDown = true;
  renderBanner();
  refreshControls();
  updateChip();
  announce('Serviço de chat offline. Tentando reconectar…');
}

function markServeUp() {
  serveDown = false;
  renderBanner();
  refreshControls();
  updateChip();
  // reconexão do serviço => re-hidrata o que veio no intervalo (read-only:
  // loadActive early-return mantém a vista arquivada — R15)
  if (sid) loadActive();
}

// ---------- deltas de streaming (stub por partID; convergência via part.updated) ----------
function applyDelta(mid, partId, field, delta) {
  if (!mid || !partId || typeof delta !== 'string') return;
  let m = msgs.get(mid);
  if (!m) m = ensureMsg(mid, 'assistant', null);
  if (!m) return;
  if (m.role === 'user') {
    const p = m.parts.find((x) => x.id === partId);
    if (!p) return;
    if (typeof p.text !== 'string') p.text = '';
    p.text += delta;
    renderUserText(m);
    return;
  }
  let p = m.parts.find((x) => x.id === partId);
  if (!p) {
    // stub: message.part.updated ainda não chegou para este partID — o evento
    // completo posterior converge (substitui o stub pelo place real).
    p = {
      id: partId, sessionID: sid, messageID: mid,
      type: /reason/i.test(String(field || '')) ? 'reasoning' : 'text',
      text: '',
    };
    m.parts.push(p);
    renderPart(mid, p);
    return;
  }
  if (typeof p.text !== 'string') p.text = '';
  p.text += delta;
  const entry = m.partEls.get(partId);
  if (entry) scheduleRender(mid + '|' + partId, () => { try { entry.render(p); } catch { /* defensivo */ } });
}

// ---------- dispatcher SSE (contrato §3: envelope {type,sessionID,agentId,data}) ----------
function handleEnvelope(envelope) {
  if (closed || !envelope || typeof envelope !== 'object') return;
  // read-only (R15/E5): a vista é ESTÁTICA — eventos SSE são ignorados. O
  // estado do agente ativo é re-sincronizado na saída (loadActive/fetchStatus).
  if (roView) return;
  const envSid = typeof envelope.sessionID === 'string' ? envelope.sessionID : null;
  const ev = envelope.data;
  if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string') return;
  // filtro: só a sessão do agente aberto; exceção => adoption quando sid null
  if (envSid && sid && envSid !== sid) return;
  if (!sid) {
    if (ev.type === 'session.created') handleChatEvent(ev);
    else if (creatingSession && envSid && (envelope.agentId == null || matchesAgent(envelope.agentId))) {
      sid = envSid;
      handleChatEvent(ev);
    }
    return;
  }
  handleChatEvent(ev);
}

function handleChatEvent(ev) {
  // dedupe por id de evento (reconexões podem repetir o fio)
  const id = typeof ev.id === 'string' ? ev.id : null;
  if (id) {
    if (seenEvts.has(id)) return;
    seenEvts.add(id);
    if (seenEvts.size > 5000) {
      // mantém as 4000 mais recentes (Set preserva ordem de inserção)
      const drop = Array.from(seenEvts).slice(0, seenEvts.size - 4000);
      for (const d of drop) seenEvts.delete(d);
    }
  }
  if (hydrating) {
    if (hydrateBuf.length < 500) hydrateBuf.push(ev);
    return;
  }
  dispatchEvent(ev);
}

function dispatchEvent(ev) {
  const p = getProps(ev);
  try {
    switch (ev.type) {
      case 'session.created': return onSessionCreated(p);
      case 'session.updated': return onSessionUpdated(p);
      case 'session.status': return onSessionStatus(p);
      case 'session.idle': return onSessionIdle(p);
      case 'session.error': return onSessionError(p);
      case 'session.next.retried': return onSessionRetried(p);
      case 'message.updated': return onMessageUpdated(p);
      case 'message.part.updated': return onMessagePartUpdated(p);
      case 'message.part.delta': return onMessagePartDelta(p);
      case 'session.next.step.started': return onStepStarted(p);
      case 'session.next.step.ended': return onStepEnded(p);
      case 'session.next.step.failed': return onCloseStep(p, false);
      case 'session.next.tool.called': return onToolCalled(p);
      case 'session.next.tool.progress': return onToolProgress(p);
      case 'session.next.tool.success': return onToolSuccess(p);
      case 'session.next.tool.failed': return onToolFailed(p);
      case 'permission.asked': return buildPermAsk(p);
      case 'permission.replied': return onPermReplied(p);
      case 'question.asked': return buildQuestionAsk(p);
      case 'question.replied': return onQuestionReplied(p);
      case 'question.rejected': return onQuestionRejected(p);
      case 'session.next.prompted':
      case 'session.next.prompt.admitted': return onPromptEvent(ev.type, p);
      case 'session.next.context.updated': return onContextUpdated(p);
      default: return; // demais eventos do fio: ignorados (spec §11)
    }
  } catch { /* defensivo: evento malformado não derruba o chat */ }
}

// ---- sessão ----
function onSessionCreated(p) {
  const info = p && p.info && typeof p.info === 'object' ? p.info : null;
  const newSid = (info && typeof info.id === 'string' && info.id) || (p && typeof p.sessionID === 'string' ? p.sessionID : null);
  if (!newSid) return;
  const isChild = !!(info && typeof info.parentID === 'string' && info.parentID);
  if (isChild) {
    // sessão filha de delegação: nomeia o subagente (banner), NÃO renderiza
    const nm = info && typeof info.agent === 'string' ? info.agent.trim() : '';
    childAgent.set(newSid, nm || 'subagente');
    return;
  }
  if (sid) return;
  if (!info || !matchesAgent(info.agent)) return;
  if (creatingSession) {
    sid = newSid;
    return;
  }
  // adoção: o agente começou a sessão diretamente (ex.: outra aba/disparo)
  sid = newSid;
  hydrated = false;
  loadActive();
}

function onSessionUpdated(p) {
  const info = p && p.info && typeof p.info === 'object' ? p.info : null;
  if (!info) return;
  if (typeof info.id === 'string' && info.id && sid && info.id !== sid) return;
  if (typeof info.title === 'string' && info.title) { sessTitle = info.title; updateTitle(); }
  if (info.model) modelFromSession(info);
}

function onSessionStatus(p) {
  const psid = typeof p.sessionID === 'string' ? p.sessionID : null;
  if (psid && sid && psid !== sid) return;
  const st = p && p.status && typeof p.status === 'object' ? p.status : null;
  if (!st) return;
  if (st.type === 'busy') {
    busy = true;
    retryInfo = null;
  } else if (st.type === 'retry') {
    busy = true;
    retryInfo = { attempt: Number(st.attempt) || 1, message: typeof st.message === 'string' ? st.message : '' };
  } else if (st.type === 'idle') {
    afterIdle();
    return;
  }
  updateChip();
  refreshControls();
}

function onSessionIdle() {
  if (!sid) return;
  afterIdle();
}

function onSessionError(p) {
  const psid = typeof p.sessionID === 'string' ? p.sessionID : null;
  if (psid && sid && psid !== sid) return;
  busy = false;
  retryInfo = null;
  cancelInFlight = false;
  if (els.cancelBtn) { els.cancelBtn.textContent = 'Cancelar'; els.cancelBtn.hidden = true; }
  // erro associa-se à última mensagem assistant vista
  let lastAsst = null;
  for (const mid of order) {
    const m = msgs.get(mid);
    if (m && m.role === 'assistant') lastAsst = m;
  }
  if (lastAsst && p.error) applyMessageError(lastAsst, p.error);
  expireOpenAsks();
  closeAllDelegations(false);
  refreshControls();
  updateChip();
  announce('Erro na conversa do agente.');
}

function onSessionRetried(p) {
  if (retryInfo) {
    retryInfo.attempt = Number(p.attempt) || retryInfo.attempt;
    updateChip();
  }
}

// ---- mensagens/partes ----
function onMessageUpdated(p) {
  const info = p && p.info && typeof p.info === 'object' ? p.info : null;
  if (!info || typeof info.id !== 'string') return;
  const m = ensureMsg(info.id, info.role, info);
  if (!m) return;
  if (m.role === 'user') {
    if (m.parts.some((x) => x.type === 'text')) renderUserText(m);
    return;
  }
  modelFromSession(info);
  if (info.error) applyMessageError(m, info.error);
  updateTurnTokens(m);
  if (info.tokens || info.cost != null) {
    lastTokens = mergeTokenStats(lastTokens, info.tokens || {}, info.cost);
    updateBadge();
  }
}

function onMessagePartUpdated(p) {
  const part = p && p.part && typeof p.part === 'object' ? p.part : null;
  if (!part || typeof part.messageID !== 'string') return;
  upsertPart(part.messageID, part);
}

function onMessagePartDelta(p) {
  if (typeof p.messageID !== 'string' || typeof p.partID !== 'string') return;
  applyDelta(p.messageID, p.partID, p.field, p.delta);
}

// ---- steps ----
function onStepStarted(p) {
  if (typeof p.assistantMessageID !== 'string') return;
  ensureMsg(p.assistantMessageID, 'assistant', null);
  if (p.model && typeof p.model === 'object') modelFromSession({ model: p.model });
}

function onStepEnded(p) {
  if (typeof p.assistantMessageID !== 'string') return;
  const m = ensureMsg(p.assistantMessageID, 'assistant', null);
  if (!m) return;
  m.stepEnd = {
    finish: typeof p.finish === 'string' ? p.finish : null,
    cost: p.cost != null ? Number(p.cost) : null,
    tokens: (p.tokens && typeof p.tokens === 'object') ? p.tokens : null,
  };
  if (m.stepEnd.finish === 'length') {
    m.truncated = true;
    announce('Resposta truncada (teto de saída).');
  }
  updateMsgFoot(m);
  updateTurnTokens(m);
  if (m.stepEnd.tokens) {
    lastTokens = mergeTokenStats(lastTokens, m.stepEnd.tokens, m.stepEnd.cost);
    updateBadge();
  }
}

function onCloseStep(p) {
  if (typeof p.assistantMessageID !== 'string') return;
  const m = ensureMsg(p.assistantMessageID, 'assistant', null);
  if (m && !m.errorMsg) {
    m.errorMsg = (p.error && typeof p.error.message === 'string' && p.error.message) || 'step falhou';
    updateMsgFoot(m);
  }
  busy = false;
  updateChip();
}

// ---- ferramentas / delegação ----
function onToolCalled(p) {
  if (typeof p.assistantMessageID !== 'string' || typeof p.tool !== 'string') return;
  const m = ensureMsg(p.assistantMessageID, 'assistant', null);
  if (!m) return;
  if (p.tool === 'task' && typeof p.callID === 'string') {
    // registro ANTECIPA a part: pseudo-part state pendente alimenta o nome
    registerDelegation(m, {
      id: p.callID, type: 'tool', tool: 'task', callID: p.callID,
      state: { status: 'pending', input: p.input && typeof p.input === 'object' ? p.input : {} },
    }, p.callID);
  }
}

function onToolProgress(p) {
  if (typeof p.callID !== 'string') return;
  const d = delegOrder.map((k) => delegs.get(k)).find((x) => x && x.state === 'active' && x.callID === p.callID);
  if (!d) return;
  // texto do progresso (LLMToolContent[]: {type:'text',text}) alimenta o banner
  let txt = '';
  if (Array.isArray(p.content)) {
    for (const c of p.content) {
      if (c && c.type === 'text' && typeof c.text === 'string') txt += (txt ? '\n' : '') + c.text;
    }
  }
  if (txt) {
    d.text = txt;
    scheduleBannerRepaint();
  }
}

function onToolSuccess(p) {
  if (typeof p.callID !== 'string') return;
  closeDelegationByCallID(p.callID);
}

function onToolFailed(p) {
  if (typeof p.callID !== 'string') return;
  for (const k of delegOrder) {
    const d = delegs.get(k);
    if (d && d.state === 'active' && d.callID === p.callID) closeDelegation(d, false);
  }
}

// ---- asks ----
function onPromptEvent(kind, p) {
  const mid = typeof p.messageID === 'string' ? p.messageID : null;
  if (!mid) return;
  // aceite do runtime => limpa campo (se ainda em voo)
  if (pendingSends.has(mid)) ackMessage(mid);
  const m = msgs.get(mid);
  if (!m) return;
  if (p.delivery === 'queue') markQueued(m);
  else if (m.queued) unmarkQueued(mid);
}

function onContextUpdated(p) {
  if (typeof p.text !== 'string') return;
  const v = parseCtxPct(p.text);
  if (v != null) {
    ctxPct = v;
    updateBadge();
  }
}

// ---------- API pública (superfície fechada — consumo exclusivo do app.js) ----------
function resetState() {
  gen += 1;
  creatingSession = false;
  msgs.clear();
  order = [];
  openParts.clear();
  reasoningLive.clear();
  ensureThinkTimer();
  delegs.clear();
  delegOrder = [];
  childAgent.clear();
  asks.clear();
  queuedMids.clear();
  seenEvts.clear();
  sid = null;
  sessTitle = '';
  modelShort = '';
  modelFull = '';
  modelCfgLoaded = false;
  hydrated = false;
  hydrating = false;
  hydrateBuf = [];
  hydrateFailed = false;
  busy = false;
  retryInfo = null;
  sendInFlight = false;
  pendingSends.clear();
  lastSend = null;
  sendFailed = false;
  cancelInFlight = false;
  cancelFailed = false;
  ctxPct = null;
  lastTokens = null;
  followEnd = true;
  pendingNew = false;
  serveDown = false;
  bannerKind = null;
  // demanda chat-sqlite-historico: estado do ciclo rotação/read-only volta ao
  // default (E6/R15: troca de agente/reabertura descartam read-only — nada lê
  // do modo anterior)
  roView = null;
  roActiveSid = null;
  archiveItems = [];
  rotateInFlight = false;
  rotateBusy409 = false;
  rotateError = '';
  hydrateSeq = 0;
  if (bannerTimer) { clearTimeout(bannerTimer); bannerTimer = null; }
  dirtyRenders.clear();
  if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
  stopHealth();
  els = {};
}

function open(drawer, agentIn, optsIn) {
  if (!drawer || !agentIn || typeof agentIn.id !== 'string') return;
  resetState();
  closed = false;
  drawerEl = drawer;
  agentId = agentIn.id;
  buildShell(agentIn, optsIn || {});
  refreshControls(); // input desabilitado até hidratar (ou serviço voltar)
  loadActive();      // ponteiro decide a sessão exibida (contrato §3.1 — nunca list[0])
  loadArchive();     // seletor de arquivadas (R18: SQLite do site; independente do serve)
  startHealth();
}

function close() {
  if (!drawerEl && closed) return;
  closed = true;
  resetState();
  if (drawerEl) drawerEl.textContent = '';
  drawerEl = null;
  agent = null;
  agentId = null;
  opts = null;
}

// app.js chama syncDrawer a cada agent:update: atualização leve de header.
// Troca de agente no MESMO drawer nunca ocorre (app fecha/reabre) — defesa:
function syncAgent(agentIn) {
  if (!agentIn || typeof agentIn.id !== 'string') return;
  if (agentId && agentIn.id !== agentId) {
    if (drawerEl) open(drawerEl, agentIn, opts);
    return;
  }
  agent = agentIn;
  syncHeader();
}

function isOpenFor(id) {
  return !!agentId && id === agentId;
}

// evento proxyado `chat` do /stream (app.js registra o listener uma única vez)
function onEvent(envelope) {
  handleEnvelope(envelope);
}

// es.onopen: nova conexão => re-hidrata o que possa ter vindo no intervalo
// (contrato §3 — o EventSource é do app.js; o chat só escuta o evento `chat`)
function onReconnect() {
  if (closed) return;
  seenEvts.clear();
  loadActive(); // read-only: early-return mantém a vista arquivada (R15)
  startHealth();
}

export { open, close, syncAgent, isOpenFor, onEvent, onReconnect };
