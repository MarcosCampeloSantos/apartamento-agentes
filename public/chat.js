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
//   isOpenFor/syncFallback. Timers e estado são resetados em open/close
//   (spec §5.7).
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
// R2 (melhorias-ux-chat lote 1): o usuário digitou algo (evento `input`) desde a
// limpeza/restauração programática mais recente do campo? Atribuição via JS NÃO
// dispara `input` — flag só reflete digitação real. Base do ACEITE não destruir
// rascunho novo (QC-7); resetada em toda atribuição programática.
let taTypedSinceClear = false;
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

// ---------- demanda chat-sessao-real: sessão real + feed contínuo (Decisão 1=A) ----------
let activeSource = null;     // 'real' | 'chat' | null — origem do sid (contrato §1)
let activeReadOnly = false;  // source:'filha' normalizado p/ 'chat' internamente; drawer acompanha sessão subagente (Task) somente-leitura (demanda chat-subagente-visivel)
let activeRunning = false;   // sessão real em execução (D9 — booleano vindo do BE; em filha: seed até o primeiro evento/idle)
let activeEndedAt = null;    // epoch ms da última atividade quando running:false
let activeHasMore = false;   // há página mais antiga na sessão ativa (real-history cursor)
let activeNextBefore = null; // cursor da página anterior da sessão ativa
let activeLoadingPrev = false;
let activeInsertBefore = null; // âncora de inserção durante prepend (null = append)
let prepending = false;      // suppressão do markNew() durante prepend (followEnd intacto)
let prevLoadAt = 0;          // cooldown anti-encadeamento das paginações (scroll programático)
let real404Tried = false;    // 1 tentativa de reativar o active em 404 da sessão real
let unknownAgent = false;    // 400 agente desconhecido ⇒ estado "agente sem chat" (AC-13)
let realWriteBlocked = false;// 503 escrita_em_sessao_real_indisponivel (AC-19)
let sendBusy409 = false;     // 409 busy no envio ⇒ aviso A.4 (AC-18/B13)
let oldItems = [];           // sessões antigas carregadas (createdAt DESC — D8)
let oldStarted = false;      // 1ª página de old-sessions já solicitada
let oldHasMore = false;
let oldNextBefore = null;
let oldLoading = false;
let realPollTimer = null;    // polling ≤10 s (D6) enquanto running:true
let loadMoreRaf = 0;         // rAF do gatilho de carga por scroll

const RENDERABLE_PARTS = new Set(['text', 'reasoning', 'tool', 'file']);
const REAL_POLL_MS = 10000;  // D6: ≤10 s
const FEED_PAGE = 20;        // old-sessions: 1ª página pequena (B17)
const FEED_LIMIT = 500;      // teto de mensagens por segmento/sessão
const ACTIVE_PAGE = 50;      // real-history: default do contrato
const LOAD_MORE_GAP = 200;   // faixa de gatilho no topo do corpo rolável
const LOAD_COOLDOWN_MS = 600;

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

// ---------- demanda chat-sessao-real (estados de erro/aviso — PT-BR estável) ----------
const TXT_HYDRATE_ERR = 'Não foi possível carregar a conversa.';   // padrão .chat-hydrate-error (502/leitura)
const TXT_SESSION_NOT_FOUND = 'Sessão não encontrada.';            // 404 (R5)
const TXT_UNKNOWN_AGENT = 'Agente sem chat — este agente não possui conversa disponível.'; // 400 (B9)
const TXT_REAL_WRITE_OFF = 'Escrita em sessão real indisponível — o servidor não aceita mensagens nesta sessão agora.'; // 503 escrita (AC-19)
const TXT_OLD_LOADING = 'Carregando…';                             // placeholder de segmento antigo
const TXT_OLD_DIVIDER = 'Sessão antiga';                           // prefixo da divisória (D7 — literal completo montado abaixo)
const TXT_FILHA_BAND = 'Sessão de subagente (Task) — somente leitura; o envio permanece com o agente que delegou.'; // faixa informativa da vista filha (demanda chat-subagente-visivel)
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

// ---------- ícones (demanda chat-ui-polish — Lucide vendorizado) ----------
// <i data-lucide="nome"> vira <svg> no paintIcons() via window.lucide.createIcons
// (monta o SVG com DOM API — NENHUM innerHTML, invariante de sanitização do
// módulo intacto). Botões de estado duplo (enviar/cancelar/fullscreen) nascem
// com os DOIS ícones (.ico-main/.ico-alt) e alternam só via CSS — nenhum
// repaint dinâmico é necessário. Sem lib carregada (defensivo): os <i>
// permanecem vazios e o aria-label/title do botão segura a acessibilidade.
function iconEl(name, cls) {
  const i = document.createElement('i');
  i.setAttribute('data-lucide', name);
  if (cls) i.className = cls;
  return i;
}

function paintIcons(root) {
  try {
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons({ root: root || document, icons: window.lucide.icons });
    }
  } catch { /* defensivo: botão segue legível via aria-label/title */ }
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

// Divisória do feed (Decisão 1=A / D7): `Sessão antiga — <dd/mm/yyyy hh:mm>`
// (em dash U+2014, com ano e hora). QA asserta o literal completo.
function dataHoraLonga(ts) {
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => (n < 10 ? '0' + n : String(n));
  return p(d.getDate()) + '/' + p(d.getMonth() + 1) + '/' + d.getFullYear() +
    ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function oldDividerLabel(item) {
  const ts = (item && Number(item.createdAt)) || (item && Number(item.endedAt)) || 0;
  const stamp = dataHoraLonga(ts);
  return stamp ? TXT_OLD_DIVIDER + ' — ' + stamp : TXT_OLD_DIVIDER;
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
  // Toggle fullscreen (demanda chat-ui-polish): botão-ícone entre badge e ✕.
  // Dois ícones Lucide nascem juntos e alternam via CSS (.fs no drawer => classe
  // .on no botão) — sem repaint. aria-pressed espelha o estado; o rótulo
  // (aria-label/title) troca junto. O estado vive na classe .fs do <aside>
  // (elemento criado uma vez no app.js): persiste ao fechar/reabrir o drawer
  // na mesma página e reseta no reload (sem localStorage — só UI).
  const fsBtn = el('button', 'chat-fs-btn');
  fsBtn.type = 'button';
  fsBtn.appendChild(iconEl('maximize-2', 'ico-main'));
  fsBtn.appendChild(iconEl('minimize-2', 'ico-alt'));
  fsBtn.addEventListener('click', toggleFullscreen);
  head.appendChild(chip);
  head.appendChild(badge);
  head.appendChild(fsBtn);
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
  // ícone Lucide "+" antes do texto (textContent NÃO muda — literal A.1 intacto)
  newBtn.insertBefore(iconEl('plus', 'chat-btn-ico'), newBtn.firstChild);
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
  const hydrateErrText = el('span', null, TXT_HYDRATE_ERR);
  hydrateErr.appendChild(hydrateErrText);
  const hydrateRetryBtn = el('button', 'chat-retry-btn', 'Tentar novamente');
  hydrateRetryBtn.type = 'button';
  hydrateRetryBtn.addEventListener('click', () => {
    if (closed) return;
    // read-only: o retry re-entra no MESMO item arquivado (R19 — o item
    // permanece no seletor); caso contrário, mesma fonte do loadActive.
    if (roView) hydrate(roView.sessionId, 'chat'); // arquivada: sempre history (§1)
    else loadActive();
  });
  hydrateErr.appendChild(hydrateRetryBtn);
  body.appendChild(hydrateErr);
  // Loading de CONTEÚDO (demanda chat-ui-polish): spinner + texto + skeleton de
  // bolhas, mostrado enquanto hydrate() busca a conversa (a lista fica oculta
  // nesse intervalo — evita flash da sessão anterior). role=status anuncia uma
  // vez; oculto por padrão.
  const loadEl = el('div', 'chat-load');
  loadEl.hidden = true;
  loadEl.setAttribute('role', 'status');
  const loadHead = el('div', 'chat-load-head');
  loadHead.appendChild(el('span', 'chat-load-spin'));
  loadHead.appendChild(el('span', 'chat-load-text', 'Carregando conversa…'));
  loadEl.appendChild(loadHead);
  const skelRow1 = el('div', 'chat-skel-row');
  skelRow1.appendChild(el('span', 'chat-skel-bar w70'));
  skelRow1.appendChild(el('span', 'chat-skel-bar w45'));
  const skelRow2 = el('div', 'chat-skel-row right');
  skelRow2.appendChild(el('span', 'chat-skel-bar w60'));
  const skelRow3 = el('div', 'chat-skel-row');
  skelRow3.appendChild(el('span', 'chat-skel-bar w90'));
  skelRow3.appendChild(el('span', 'chat-skel-bar w55'));
  loadEl.appendChild(skelRow1);
  loadEl.appendChild(skelRow2);
  loadEl.appendChild(skelRow3);
  body.appendChild(loadEl);
  // Feed contínuo (Decisão 1=A): topo = sessões antigas (divisória por
  // sessão), base = mensagens da sessão ativa (input logo abaixo).
  const list = el('div', 'chat-list');
  const oldWrap = el('div', 'chat-old-feed');
  const activeWrap = el('div', 'chat-active-feed');
  list.appendChild(oldWrap);
  list.appendChild(activeWrap);
  // Indicador de AGUARDO (demanda chat-ui-polish): 3 pontos animados + rótulo,
  // visível enquanto o turno está em curso e o assistente ainda não produziu
  // conteúdo (última mensagem = do usuário) e sem ask aberto (o card de ask é
  // o próprio indicador nesse caso). aria-hidden: o chip do header já comunica
  // o estado a leitores de tela — sem anúncio duplicado.
  const waitEl = el('div', 'chat-wait');
  waitEl.hidden = true;
  waitEl.setAttribute('aria-hidden', 'true');
  const waitDots = el('span', 'chat-wait-dots');
  waitDots.appendChild(el('i'));
  waitDots.appendChild(el('i'));
  waitDots.appendChild(el('i'));
  waitEl.appendChild(waitDots);
  waitEl.appendChild(el('span', 'chat-wait-text', 'aguardando resposta…'));
  list.appendChild(waitEl);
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
  // Aviso de escrita indisponível em sessão real (AC-19): explícito, estável
  // e visível — NUNCA silencioso, NUNCA "offline"; input segue visível.
  const realWarn = el('div', 'chat-real-warn');
  realWarn.hidden = true;
  const realWarnText = el('span', 'chat-real-warn-text', TXT_REAL_WRITE_OFF);
  const realWarnRetry = el('button', 'chat-retry-btn', 'Tentar novamente');
  realWarnRetry.type = 'button';
  realWarnRetry.addEventListener('click', () => {
    if (closed) return;
    realWriteBlocked = false;
    realWarn.hidden = true;
    refreshControls();
    if (els.ta) els.ta.focus({ preventScroll: true });
  });
  realWarn.appendChild(realWarnText);
  realWarn.appendChild(realWarnRetry);
  const row = el('div', 'chat-input-row');
  const ta = el('textarea', 'chat-textarea');
  ta.rows = 2;
  ta.placeholder = 'Escreva uma mensagem…';
  ta.setAttribute('aria-label', 'Mensagem para o agente');
  ta.disabled = true; // libera após hidratação (ou nunca, se serviço offline)
  // Envio/parada só-ícone (demanda chat-ui-polish): Lucide send/square +
  // loader-circle de carregamento; rótulo acessível via aria-label/title (o
  // texto visível sai — decisão de UI pedida pelo usuário). disabled e todos
  // os guards de estado seguem intocados (spec §6.6).
  const sendBtn = el('button', 'chat-send-btn');
  sendBtn.type = 'button';
  sendBtn.disabled = true;
  sendBtn.setAttribute('aria-label', 'Enviar mensagem');
  sendBtn.title = 'Enviar mensagem';
  sendBtn.appendChild(iconEl('send', 'ico-main'));
  sendBtn.appendChild(iconEl('loader-circle', 'ico-load'));
  sendBtn.addEventListener('click', sendMessage);
  const cancelBtn = el('button', 'chat-cancel-btn');
  cancelBtn.type = 'button';
  cancelBtn.hidden = true;
  cancelBtn.disabled = true;
  cancelBtn.setAttribute('aria-label', 'Parar execução');
  cancelBtn.title = 'Parar execução';
  cancelBtn.dataset.state = 'idle';
  cancelBtn.appendChild(iconEl('square', 'ico-main'));
  cancelBtn.appendChild(iconEl('loader-circle', 'ico-load'));
  cancelBtn.addEventListener('click', cancelSession);
  row.appendChild(ta);
  row.appendChild(sendBtn);
  row.appendChild(cancelBtn);
  inputArea.appendChild(realWarn);
  inputArea.appendChild(sendError);
  inputArea.appendChild(row);

  // live region (polite): asks, truncamento, delegação, falhas de envio
  const live = el('div', 'visually-hidden');
  live.setAttribute('role', 'status');
  live.setAttribute('aria-live', 'polite');
  live.setAttribute('aria-atomic', 'true');

  els = {
    head, emoji, nameEl, roleEl, chip, chipText, closeBtn, fsBtn,
    titleRow, titleModel, titleSep, titleSession,
    badge,
    controls, newBtn, histSel, rotateWarn,
    bannerSlot, roBar, body, hydrateErr, hydrateErrText, loadEl, list, oldWrap, activeWrap, waitEl, emptyEl, newBelow,
    inputArea, realWarn, sendError, sendErrorText,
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

  paintIcons(drawerEl); // <i data-lucide> -> <svg> (1x por shell; estado via CSS)

  body.addEventListener('scroll', onBodyScroll);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendMessage();
    }
  });
  ta.addEventListener('input', () => {
    // R2: digitação real do usuário (atribuição programática não dispara input)
    taTypedSinceClear = true;
    ta.style.height = 'auto';
    ta.style.height = Math.min(160, ta.scrollHeight) + 'px';
  });

  syncHeader();
  syncFsBtn(); // estado do fullscreen herdado do <aside> (shell reconstruído por abertura)
  renderBanner();
  syncControls(); // linha de controles: oculta até loadActive/loadArchive decidirem (R11/R18)
  syncRoBar();    // faixa read-only: oculta fora do modo (roView null após resetState)
}

// ---------- fullscreen do drawer (demanda chat-ui-polish) ----------
// Alterna .fs no <aside class="drawer"> (elemento único do app.js): width 100vw
// via CSS. Só UI — nenhum estado de negócio/contrato é afetado.
function toggleFullscreen() {
  if (!drawerEl) return;
  const on = drawerEl.classList.toggle('fs');
  syncFsBtn(on);
}

// Espelha o estado .fs do drawer nos atributos do botão (aria-pressed,
// aria-label/title) — chamado no build (shell novo) e no toggle.
function syncFsBtn(on) {
  if (!els.fsBtn) return;
  const isOn = typeof on === 'boolean' ? on : !!(drawerEl && drawerEl.classList.contains('fs'));
  els.fsBtn.classList.toggle('on', isOn);
  els.fsBtn.setAttribute('aria-pressed', String(isOn));
  const label = isOn ? 'Reduzir painel' : 'Expandir para tela cheia';
  els.fsBtn.setAttribute('aria-label', label);
  els.fsBtn.title = label;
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
  syncWaiting(); // choke point de estado: chip muda => aguardo do feed recalcula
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
  } else if (activeReadOnly) {
    // sessão subagente (filha): busy vem dos eventos SSE; até o primeiro evento
    // o `running` semeado pelo BE (activeRunning) cobre; idle limpa activeRunning.
    cls = activeRunning ? 'chip-working' : 'chip-idle';
    txt = activeRunning ? 'trabalhando' : 'ocioso';
  } else if (activeSource === 'real') {
    // sessão real (chat-sessao-real): chip deriva do `running` do BE (D9) e o
    // serve `:4096` nunca o marca "offline" (D5 — fontes independentes)
    cls = activeRunning ? 'chip-working' : 'chip-idle';
    txt = activeRunning ? 'trabalhando' : 'ocioso';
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

// ---------- indicador de aguardo no feed (demanda chat-ui-polish) ----------
// Mostra os 3 pontos + "aguardando resposta…" quando o turno está em curso e o
// assistente ainda não tem nada no feed (última mensagem = do usuário, ou feed
// vazio). Esconde quando: ask aberto (o card É o indicador), read-only, fora de
// turno, ou assim que a 1ª mensagem assistant aparece (ensureMsg chama aqui).
// Chamado também via updateChip/refreshControls (envio em voo, idle, erros).
function syncWaiting() {
  const w = els.waitEl;
  if (!w) return;
  let show = false;
  if (!closed && !roView && hydrated &&
      (busy || activeRunning || sendInFlight || creatingSession)) {
    const lastMid = order.length ? order[order.length - 1] : null;
    const last = lastMid ? msgs.get(lastMid) : null;
    show = (!last || last.role === 'user') && openAsks().length === 0;
  }
  if (w.hidden === !show) return;
  w.hidden = !show;
}

// ---------- banners (delegação > serviço offline > fallback) ----------
let bannerKind = null;
let bannerPaintAt = 0;
let bannerTimer = null;

// Fallback de provedor (demanda fallback-provedor-cota, §6.2): estado do
// agente ABERTO neste drawer, empurrado pelo app.js via syncFallback() (fonte
// única = GET /api/fallback — o chat nunca busca sozinho). kind de MENOR
// prioridade na fila: filha > deleg > offline > fallback (AC-18 — cede o slot).
let fallbackState = null;    // {state, from, to, reason} | null
let fallbackAnnounced = '';  // último texto anunciado (evita re-anúncio)

// Último segmento do model id (padrão modelShort — chat.js modelFromSession).
function fallbackModelShort(m) {
  return typeof m === 'string' && m ? (m.split('/').pop() || m) : '';
}

// Textos do banner (§6.2 — 4 variantes pt-BR de frase completa; montados no
// FE a partir de state/reason/to — servidor nunca envia texto pronto).
function fallbackBannerText(s) {
  if (!s || typeof s !== 'object') return '';
  const to = fallbackModelShort(s.to);
  if (s.state === 'active' && s.reason === 'quota') {
    return 'Cota do provedor original esgotada. Este agente segue com o provider padrão (' + to + ') até você definir outro modelo nas Configurações.';
  }
  if (s.state === 'active') {
    return 'Erro de provider na conversa. Este agente segue com o provider padrão (' + to + ') até você definir outro modelo nas Configurações.';
  }
  if (s.state === 'failed') {
    return 'Não foi possível retomar com o provider padrão (' + to + '). O agente permanece em erro — reenvie a mensagem ou ajuste o modelo nas Configurações.';
  }
  return 'O provider padrão (' + to + ') está indisponível — o agente permanece em erro. Nova tentativa no próximo erro.';
}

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
  // filha (subagente Task) tem prioridade: o drawer acompanha a sessão do
  // filho, não o fluxo de delegação deste agente. Fallback é a kind de MENOR
  // prioridade (informativa — AC-18): cede o slot a qualquer banner maior.
  const kind = activeReadOnly ? 'filha' : (active ? 'deleg' : (serveDown ? 'offline' : (fallbackState ? 'fallback' : null)));
  if (kind !== bannerKind) {
    bannerKind = kind;
    slot.textContent = '';
    slot.hidden = kind === null;
    if (kind === 'deleg') slot.appendChild(el('div', 'chat-banner chat-banner-deleg'));
    else if (kind === 'filha') slot.appendChild(el('div', 'chat-banner chat-banner-filha', TXT_FILHA_BAND));
    else if (kind === 'offline') {
      slot.appendChild(el('div', 'chat-banner chat-banner-offline', 'Serviço de chat offline. Tentando reconectar…'));
    }
    else if (kind === 'fallback') slot.appendChild(el('div', 'chat-banner chat-banner-fallback'));
    fallbackAnnounced = ''; // kind trocou ⇒ texto atual (se for fallback) será anunciado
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
  if (kind === 'fallback') {
    // Texto reavaliado a cada render (estado pode mudar sem trocar de kind —
    // mesmo padrão do texto da delegação). Puro informativo: NUNCA desabilita
    // input, NUNCA marca serveDown (AC-17).
    const bar = slot.firstChild;
    if (bar) {
      const txt = fallbackBannerText(fallbackState);
      if (bar.textContent !== txt) bar.textContent = txt;
      // active ⇒ âmbar (aviso); failed/blocked ⇒ --error — o texto já carrega
      // o significado (cor nunca é o único portador).
      bar.classList.toggle('fb-err', !!fallbackState && fallbackState.state !== 'active');
      // AC-26: texto anunciado na live region do drawer (precedente offline).
      if (txt && txt !== fallbackAnnounced) {
        fallbackAnnounced = txt;
        announce(txt);
      }
    }
  }
}

// Empurrado pelo app.js (fonte única GET /api/fallback): define o estado do
// agente aberto aqui. Id diferente do agente deste drawer ⇒ ignorado
// (§6.2 — banner SOMENTE no drawer do agente afetado). Sem mudança de
// estado ⇒ no-op (não repinta nem re-anuncia).
function syncFallback(id, info) {
  if (typeof id !== 'string' || id !== agentId) return;
  const next = info && typeof info === 'object' ? info : null;
  const same = (!next && !fallbackState) ||
    (next && fallbackState && next.state === fallbackState.state &&
      next.reason === fallbackState.reason && next.to === fallbackState.to &&
      next.from === fallbackState.from);
  fallbackState = next;
  if (same || closed || !drawerEl) return;
  renderBanner();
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
  // feed contínuo: pagina sessões antigas / página anterior da sessão ativa /
  // conteúdo de segmento visível (uma carga por frame)
  if (!loadMoreRaf) {
    loadMoreRaf = requestAnimationFrame(() => { loadMoreRaf = 0; maybeLoadMore(); });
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
  if (closed || followEnd || prepending || !els.newBelow) return;
  pendingNew = true;
  els.newBelow.hidden = false;
}

// Inserção de linha da sessão ativa: append no fim (base do feed) ou antes da
// âncora durante prepend de página mais antiga.
function appendActiveRow(row) {
  if (!row) return;
  if (activeInsertBefore && activeInsertBefore.parentNode === els.activeWrap) {
    els.activeWrap.insertBefore(row, activeInsertBefore);
  } else if (els.activeWrap) {
    els.activeWrap.appendChild(row);
  } else if (els.list) {
    els.list.appendChild(row);
  }
}

// Compensa o scrollTop em toda inserção no TOPO do feed (página nova de
// sessões antigas, prepend de mensagens, conteúdo de segmento) — a posição
// visual do usuário não pula (âncora de scroll).
function withAnchoredScroll(fn) {
  const b = els.body;
  if (!b) { fn(); return; }
  const prev = b.scrollHeight;
  fn();
  const delta = b.scrollHeight - prev;
  if (delta > 0) b.scrollTop += delta;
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
    appendActiveRow(m.row);
    markNew();
  } else if (info) {
    m.info = info; // convergência: message.updated enriquece o registro
    if (info.role === 'user') m.role = 'user';
  }
  if (info && info.time && info.time.created) {
    m.row.title = hora(info.time.created);
  }
  // mensagem nova muda o "último do feed" => indicador de aguardo recalcula
  syncWaiting();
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
// P-C (melhorias-ux-chat lote 1, R17): o toggle fica EMBAIXO do corpo — com o
// streaming crescendo o conteúdo, o controle de colapsar continua operável com
// UM clique sem precisar voltar ao topo do bloco (pedido explícito do usuário).
// Visível também com o corpo colapsado (único controle nesse estado).
function createReasoningEl(m, part) {
  const key = m.mid + '|' + part.id;
  const block = el('div', 'chat-reasoning');
  const btn = el('button', 'chat-reasoning-toggle drawer-toggle');
  btn.type = 'button';
  btn.setAttribute('aria-expanded', 'false'); // R18/QC-23: reflete `hidden` do corpo
  const bodyEl = el('div', 'drawer-think chat-reasoning-body');
  bodyEl.hidden = true; // R13: default colapsado (durante o streaming e após a conclusão)
  btn.addEventListener('click', () => {
    bodyEl.hidden = !bodyEl.hidden;
    btn.setAttribute('aria-expanded', String(!bodyEl.hidden));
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
      // R15: colapsar ESCONDE, nunca descarta — o texto continua sendo
      // atualizado em background com o corpo oculto; reexpandir mostra o
      // conteúdo completo e atual.
      bodyEl.textContent = typeof p.text === 'string' ? p.text : '';
      // estado expandido/recolhido persiste por mensagem entre re-renders (§3.2)
      bodyEl.hidden = !openParts.has(key);
      btn.setAttribute('aria-expanded', String(!bodyEl.hidden)); // R18/QC-23
      if (end) reasoningLive.delete(key);
      else reasoningLive.set(key, () => { const cur = m.parts.find((x) => x.id === part.id); if (cur) entry.render(cur); });
      ensureThinkTimer();
    },
  };
  block.appendChild(bodyEl); // corpo primeiro…
  block.appendChild(btn);    // …toggle DEBAIXO do corpo (P-C/R17)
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
      const err = new Error(msg);
      err.status = r.status; // classificação de erro no chamador (400/409/503)
      throw err;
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
  (els.activeWrap || els.list).appendChild(card);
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
  (els.activeWrap || els.list).appendChild(card);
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

function showHydrateError(msg) {
  hydrateFailed = true;
  setHydrateLoading(false); // erro encerra qualquer skeleton em voo (choke point)
  if (!els.hydrateErr) return;
  if (els.hydrateErrText) els.hydrateErrText.textContent = msg || TXT_HYDRATE_ERR;
  els.hydrateErr.hidden = false;
  if (els.emptyEl) els.emptyEl.hidden = true;
}

function hideHydrateError() {
  hydrateFailed = false;
  if (!els.hydrateErr) return;
  els.hydrateErr.hidden = true;
  if (els.hydrateErrText) els.hydrateErrText.textContent = TXT_HYDRATE_ERR;
  // read-only: o vazio é decidido pelo fim da hidratação (syncEmptyState 'ro')
  if (els.emptyEl) els.emptyEl.hidden = roView ? true : msgs.size > 0;
}

// Loading de CONTEÚDO (demanda chat-ui-polish): skeleton .chat-load visível +
// lista oculta durante a busca da conversa (evita flash do conteúdo anterior).
// Ao desligar, o estado vazio é restaurado pelo chamador (syncEmptyState no
// sucesso; showHydrateError já esconde o vazio no erro).
function setHydrateLoading(on) {
  if (els.loadEl) els.loadEl.hidden = !on;
  if (els.list) els.list.hidden = on;
  if (on && els.emptyEl) els.emptyEl.hidden = true;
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

// Seleção inicial (contrato §3.1/R6 + chat-sessao-real §1): o `active` decide
// a sessão exibida — shape {sessionId, source, running, title, endedAt}:
//   source:'real' => conteúdo via GET /api/chat/real-history (DB principal);
//   source:'chat' => fluxo vigente intacto (history + pending + status);
//   null          => estado vazio frio A.8 (input habilitado, cria no chat).
// Erros distinguidos por STATUS (AC-13 — fix do "400 vira offline eterno"):
//   400 => estado "agente sem chat" (sem markServeDown, sem banner, sem input
//          travado); 502/leitura => .chat-hydrate-error + "Tentar novamente";
//          só falha de REDE/5xx inesperado marca serveDown (health corrige).
// GET /api/chat/active NUNCA responde 503 (site-DB-first) e nunca se usa o
// list[0] do serve. O modo read-only NÃO é tocado (R15).
async function loadActive() {
  if (!agentId || closed || roView) return;
  const g = gen;
  let j = null;
  try {
    const r = await fetch('/api/chat/active?agent=' + encodeURIComponent(agentId));
    if (!r.ok) {
      const body = await r.json().catch(() => null);
      const err = new Error((body && typeof body.error === 'string' && body.error) || ('HTTP ' + r.status));
      err.status = r.status;
      throw err;
    }
    j = await r.json();
  } catch (e) {
    if (closed || gen !== g || roView) return;
    const st = (e && e.status) || 0;
    if (st === 400) { markUnknownAgent(); return; }              // B9/AC-13
    if (st === 502) {                                           // B12: leitura falhou
      hydrated = false;
      showHydrateError();
      refreshControls();
      announce(TXT_HYDRATE_ERR);
      return;
    }
    markServeDown(); // rede/5xx inesperado => serviço fora; health corrige depois
    return;
  }
  const prevSid = sid;
  const nextSid = (j && typeof j.sessionId === 'string' && j.sessionId) ? j.sessionId : null;
  const nextRaw = (j && (j.source === 'real' || j.source === 'chat' || j.source === 'filha')) ? j.source : null;
  if (nextSid !== prevSid) {
    real404Tried = false;
    activeInsertBefore = null;
    // A sessão que deixou de ser ativa volta ao feed como segmento antigo (o BE
    // não devolve itens já renderizados de propósito): refaz a página mais
    // recente de old-sessions — dedupe por sessionId cobre o restante.
    if (prevSid) { oldStarted = false; oldNextBefore = null; oldHasMore = true; }
  }
  const activeChanged = !!prevSid && prevSid !== nextSid;
  unknownAgent = false;
  sid = nextSid;
  // 'filha' (subagente Task): drawer read-only acompanha a conversa pelo fluxo
  // chat (history/SSE intactos) — activeSource interno vira 'chat'.
  activeReadOnly = nextRaw === 'filha';
  activeSource = activeReadOnly ? 'chat' : nextRaw;
  activeRunning = !!(j && j.running);
  activeEndedAt = (j && j.endedAt != null) ? j.endedAt : null;
  activeHasMore = false;      // paginação da sessão ativa reinicia na hidratação
  activeNextBefore = null;
  activeLoadingPrev = false;
  sendBusy409 = false;        // nova avaliação do active limpa o aviso A.4 (AC-18)
  pruneActiveFromFeed();      // a sessão ativa é renderizada à parte (nunca no feed)
  if (activeChanged) loadOldSessionsPage(); // devolve a antiga ativa ao feed
  if (sid) {
    if (typeof j.title === 'string' && j.title) sessTitle = j.title;
    // Enriquecimento DISPLAY-ONLY do título (C8) — só no fluxo chat (a lista
    // /api/chat/sessions não contém sessões do DB principal).
    // Título vazio/falha NÃO apaga o título corrente.
    if (activeSource === 'chat') {
      const t = await loadSessionTitle(sid);
      if (closed || gen !== g || roView) return;
      if (t) sessTitle = t;
    }
    updateTitle();
    hydrate(sid, activeSource);
  } else {
    // sem sessão ainda: estado vazio, input habilitado (AC-20; R20: frio => A.8)
    sessTitle = ''; // re-hidratação: sessão sumiu => título volta ao default
    hydrated = true;
    hideHydrateError();
    setHydrateLoading(false); // sessão sumiu => para qualquer skeleton em voo
    clearMessages();
    syncEmptyState('cold'); // A.8 (literal existente no buildShell) + visível
    refreshControls();
    updateTitle();
    updateChip();
    syncControls();
  }
  syncRealPoll();
  renderBanner(); // banner reavalia (filha > delegação > offline) a cada loadActive
}

// 400 `agente desconhecido` (B9/AC-13): estado específico "agente sem chat".
// NUNCA marca serveDown, NUNCA ativa o banner offline e NUNCA deixa o input
// travado — o campo segue habilitado e um eventual envio mostra o erro do
// próprio POST (visível, não silencioso).
function markUnknownAgent() {
  unknownAgent = true;
  activeSource = null;
  activeReadOnly = false;
  activeRunning = false;
  activeEndedAt = null;
  activeHasMore = false;
  activeNextBefore = null;
  activeLoadingPrev = false;
  sid = null;
  sessTitle = '';
  hydrated = true; // input habilitado — 400 não desabilita o campo (AC-13)
  busy = false;
  retryInfo = null;
  sendBusy409 = false;
  setHydrateLoading(false); // 400 nunca hidrata — skeleton não pode ficar preso
  clearMessages();
  showHydrateError(TXT_UNKNOWN_AGENT);
  refreshControls();
  updateTitle();
  updateChip();
  syncControls();
  syncRealPoll();
  announce(TXT_UNKNOWN_AGENT);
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

// ============================================================================
// Feed contínuo de sessões (demanda chat-sessao-real — Decisão 1=A do usuário)
// ============================================================================
// .chat-old-feed (segmentos antigos, topo) + .chat-active-feed (sessão ativa,
// base; input logo abaixo). Divisória literal D7 por sessão antiga:
// `Sessão antiga — <dd/mm/yyyy hh:mm>`. Sessão antiga é exibição PURA — o
// input SEMPRE endereça a sessão ativa (não há seleção/roView no feed).
// Paginação em DOIS níveis, server-side com cursor (AC-9/AC-11/B7):
//   1. entre sessões: GET /api/chat/old-sessions?before=<nextBefore>
//   2. dentro da sessão ativa (source:'real'): GET /api/chat/real-history?before=

function pruneActiveFromFeed() {
  if (!sid || !oldItems.length) return;
  const keep = [];
  for (const it of oldItems) {
    if (it.sessionId === sid) { // a ativa é renderizada à parte — nunca no feed
      if (it.segEl && it.segEl.parentNode) it.segEl.remove();
      continue;
    }
    keep.push(it);
  }
  oldItems = keep;
}

// Cursor `before` (epoch ms opaco — o BE pode devolver número ou string;
// contrato §2/§3). Qualquer outro valor => null (próxima página começa do topo).
function cursorOf(j) {
  const v = j && j.nextBefore;
  if (typeof v === 'number' && isFinite(v)) return v;
  if (typeof v === 'string' && v) return v;
  return null;
}

// 1ª página no open(); demais páginas só no scroll até o topo. `hasMore:false`
// => nenhuma requisição nova (AC-9/B7); dedupe por sessionId (colisão de cursor).
async function loadOldSessionsPage() {
  if (!agentId || closed || roView) return;
  if (oldLoading) return;
  if (oldStarted && !oldHasMore) return;
  oldLoading = true;
  const g = gen;
  try {
    let url = '/api/chat/old-sessions?agent=' + encodeURIComponent(agentId) + '&limit=' + FEED_PAGE;
    if (oldNextBefore) url += '&before=' + encodeURIComponent(oldNextBefore);
    const r = await fetch(url);
    if (!r.ok) {
      const err = new Error('HTTP ' + r.status);
      err.status = r.status;
      throw err;
    }
    const j = await r.json();
    if (closed || gen !== g || roView) return;
    oldStarted = true;
    oldHasMore = !!(j && j.hasMore);
    oldNextBefore = cursorOf(j);
    const list = (j && Array.isArray(j.sessions)) ? j.sessions : [];
    const seen = new Set(oldItems.map((x) => x.sessionId));
    const fresh = [];
    for (const s of list) {
      if (!s || typeof s.sessionId !== 'string' || !s.sessionId) continue;
      if (s.sessionId === sid) continue;
      if (seen.has(s.sessionId)) continue;
      seen.add(s.sessionId);
      fresh.push(s);
    }
    if (fresh.length) appendOldPage(fresh);
    // corrida com o loadActive do open(): se a sessão ativa chegou aqui antes
    // do ponteiro ser resolvido, ela sai do feed (é renderizada à parte).
    pruneActiveFromFeed();
  } catch (e) {
    if (closed || gen !== g) return;
    if ((e && e.status) === 400) { oldStarted = true; oldHasMore = false; } // agente desconhecido
    // 502/rede: degradação silenciosa — o feed não avança (sem spinner eterno)
  } finally {
    if (!closed && gen === g) {
      oldLoading = false;
      // cooldown mesmo sem itens novos (página só de duplicados): evita que a
      // chamada encadeada do maybeLoadMore re-fetch em loop no mesmo frame.
      prevLoadAt = Date.now();
    }
  }
  if (!closed && gen === g) maybeLoadMore();
}

// Páginas chegam em createdAt DESC (D8); o topo do feed é o mais antigo =>
// bloco invertido e inserido no topo do oldWrap (página nova = mais antiga).
function appendOldPage(items) {
  if (!els.oldWrap || !items.length) return;
  const frag = document.createDocumentFragment();
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    it.state = 'idle';
    it.segEl = buildOldSegment(it);
    oldItems.unshift(it); // oldItems permanece em DESC (índice 0 = mais recente)
    frag.appendChild(it.segEl);
  }
  prevLoadAt = Date.now(); // cooldown: o scroll programático não re-dispara
  withAnchoredScroll(() => { els.oldWrap.insertBefore(frag, els.oldWrap.firstChild); });
}

function buildOldSegment(item) {
  const seg = el('div', 'chat-old-seg');
  seg.appendChild(el('div', 'chat-old-divider', oldDividerLabel(item)));
  const bodyEl = el('div', 'chat-old-body');
  seg.appendChild(bodyEl);
  item.bodyEl = bodyEl;
  item.state = 'idle';
  return seg;
}

// Mais recente primeiro (base do feed) — carrega um segmento por vez; os
// demais entram no viewport conforme o conteúdo cresce.
function nextPendingOldSegment() {
  for (const it of oldItems) if (it.state === 'idle') return it;
  return null;
}

// Conteúdo da sessão antiga, lazy (fronteira do scroll). `source:'real'` =>
// real-history; `source:'chat'` => /api/chat/history vigente. Erro => placeholder
// NO segmento (o feed nunca quebra — B12/isolamento de fontes).
async function loadOldSegment(item) {
  if (!item || item.state !== 'idle' || closed || !item.bodyEl) return;
  item.state = 'loading';
  const g = gen;
  const segSid = item.sessionId;
  item.bodyEl.textContent = '';
  item.bodyEl.appendChild(el('div', 'chat-old-loading', TXT_OLD_LOADING));
  const isReal = item.source === 'real';
  const base = isReal ? '/api/chat/real-history?sessionId=' : '/api/chat/history?sessionId=';
  // real: teto do contrato (500). chat: 200 = mesmo limite já medido no
  // hydrate vigente (o history não documenta teto maior; sem paginação aqui).
  const limit = isReal ? FEED_LIMIT : 200;
  const url = base + encodeURIComponent(segSid) + '&limit=' + limit;
  try {
    const r = await fetch(url);
    if (!r.ok) {
      const err = new Error('HTTP ' + r.status);
      err.status = r.status;
      throw err;
    }
    const j = await r.json();
    if (closed || gen !== g) return;
    item.state = 'done';
    item.bodyEl.textContent = '';
    const list = (j && Array.isArray(j.messages)) ? j.messages : [];
    if (!list.length) item.bodyEl.appendChild(el('div', 'chat-old-empty', TXT_NO_MSGS));
    else renderStaticMessages(item.bodyEl, list, segSid);
  } catch (e) {
    if (closed || gen !== g) return;
    item.state = 'error';
    item.bodyEl.textContent = '';
    const wrap = el('div', 'chat-old-error');
    wrap.appendChild(el('span', null, (e && e.status === 404) ? TXT_SESSION_NOT_FOUND : TXT_HYDRATE_ERR));
    const btn = el('button', 'chat-retry-btn', 'Tentar novamente');
    btn.type = 'button';
    btn.addEventListener('click', () => { if (closed || !item) return; item.state = 'idle'; loadOldSegment(item); });
    wrap.appendChild(btn);
    item.bodyEl.appendChild(wrap);
  }
  if (!closed && gen === g) maybeLoadMore();
}

// Gatilho único das cargas do feed (chamado no scroll, via rAF, e após cada
// carga). 1) segmento antigo visível; 2) página anterior da sessão ativa
// (real); 3) próxima página de sessões antigas — as 2 últimas exigem o usuário
// fora do fim (B7) e respeitam cooldown anti-encadeamento.
function maybeLoadMore() {
  if (closed || roView || !els.body) return;
  const box = els.body.getBoundingClientRect();
  const seg = nextPendingOldSegment();
  if (seg && seg.segEl) {
    const st = seg.segEl.getBoundingClientRect().top - box.top;
    const h = seg.segEl.offsetHeight || 40;
    if (st < box.height && st + h > 0) { loadOldSegment(seg); return; }
  }
  if (followEnd) return; // no fim do feed: rolar não dispara nada (B7)
  if (Date.now() - prevLoadAt < LOAD_COOLDOWN_MS) return;
  if (activeSource === 'real' && activeHasMore && !activeLoadingPrev && els.activeWrap && els.activeWrap.firstChild) {
    const at = els.activeWrap.getBoundingClientRect().top - box.top;
    if (at >= 0 && at <= LOAD_MORE_GAP) { loadActivePrevPage(); return; }
  }
  if (oldHasMore && !oldLoading && els.oldWrap) {
    const ot = els.oldWrap.getBoundingClientRect().top - box.top;
    if (ot >= 0 && ot <= LOAD_MORE_GAP) loadOldSessionsPage();
  }
}

// Página mais antiga da sessão ativa (AC-11): cursor `before` do real-history.
async function loadActivePrevPage() {
  if (closed || activeLoadingPrev || !sid || activeSource !== 'real' || !activeNextBefore) return;
  activeLoadingPrev = true;
  prevLoadAt = Date.now();
  const g = gen;
  const mySid = sid;
  try {
    const r = await fetch('/api/chat/real-history?sessionId=' + encodeURIComponent(mySid) +
      '&limit=' + ACTIVE_PAGE + '&before=' + encodeURIComponent(activeNextBefore));
    if (!r.ok) {
      const err = new Error('HTTP ' + r.status);
      err.status = r.status;
      throw err;
    }
    const j = await r.json();
    if (closed || gen !== g || sid !== mySid || roView) return;
    activeHasMore = !!(j && j.hasMore);
    activeNextBefore = cursorOf(j);
    prependActiveMessages((j && Array.isArray(j.messages)) ? j.messages : []);
  } catch {
    if (closed || gen !== g) return;
    activeHasMore = false; // falha => interrompe a paginação retroativa (sem loop)
  } finally {
    if (!closed && gen === g) activeLoadingPrev = false;
  }
  if (!closed && gen === g) maybeLoadMore();
}

// Insere a página (ASC, mais antiga que tudo) no TOPO da sessão ativa, com
// âncora de scroll e reordenação do `order[]` (cronologia preservada).
function prependActiveMessages(list) {
  if (!list.length || !els.activeWrap) return;
  const anchor = els.activeWrap.firstChild;
  const newMids = [];
  prepending = true;
  activeInsertBefore = anchor;
  try {
    withAnchoredScroll(() => {
      for (const msg of list) {
        const info = (msg && msg.info) || {};
        const m = ensureMsg(info.id, info.role, info);
        if (!m) continue;
        for (const part of msg.parts || []) upsertPart(m.mid, part);
        if (m.role === 'user' && m.parts.some((p) => p.type === 'text')) renderUserText(m);
        if (m.role === 'assistant') {
          if (info.error) applyMessageError(m, info.error);
          updateTurnTokens(m);
        }
        newMids.push(m.mid);
      }
    });
  } finally {
    activeInsertBefore = null;
    prepending = false;
  }
  if (newMids.length) {
    const set = new Set(newMids);
    order = [...newMids, ...order.filter((x) => !set.has(x))];
  }
}

// ---------- render ESTÁTICO de sessão antiga (exibição pura) ----------
// Não toca em msgs/order do fluxo ativo; reusa markdown/tool com chave escopada
// por sessão (openParts persiste o estado expandido sem colisão).
function renderStaticMessages(container, list, scope) {
  for (const msg of list) {
    if (!msg || typeof msg !== 'object') continue;
    const info = msg.info || {};
    const role = info.role === 'user' ? 'user' : 'assistant';
    const row = el('div', 'chat-msg chat-msg-' + role);
    if (info.time && info.time.created) row.title = hora(info.time.created);
    if (role === 'user') {
      let txt = '';
      for (const p of msg.parts || []) if (p && p.type === 'text' && typeof p.text === 'string') txt += p.text;
      if (!txt && typeof info.text === 'string') txt = info.text;
      row.appendChild(el('div', 'chat-user-text', txt));
      container.appendChild(row);
      continue;
    }
    const body = el('div', 'chat-msg-parts');
    row.appendChild(body);
    for (const part of msg.parts || []) {
      const node = staticPartEl(part, scope + '|' + (info.id || ''));
      if (node) body.appendChild(node);
    }
    if (info.error) {
      const foot = el('div', 'chat-msg-foot');
      const name = info.error && typeof info.error.name === 'string' ? info.error.name : '';
      const dmsg = (info.error && typeof info.error.message === 'string' && info.error.message) || name || 'erro';
      foot.appendChild(el('span', 'chat-chip-error', '⚠ ' + trunc(dmsg, 200)));
      row.appendChild(foot);
    }
    container.appendChild(row);
  }
}

function staticPartEl(part, key) {
  if (!part || typeof part.type !== 'string' || !RENDERABLE_PARTS.has(part.type)) return null;
  switch (part.type) {
    case 'text': {
      if (typeof part.text !== 'string' || !part.text) return null;
      const md = el('div', 'chat-md');
      renderMarkdown(md, part.text);
      return md;
    }
    case 'reasoning': {
      const block = el('div', 'chat-reasoning');
      const btn = el('button', 'chat-reasoning-toggle drawer-toggle');
      btn.type = 'button';
      const bodyEl = el('div', 'drawer-think chat-reasoning-body');
      const ck = key + '|' + part.id;
      bodyEl.hidden = !openParts.has(ck);
      btn.setAttribute('aria-expanded', String(!bodyEl.hidden)); // R18/QC-23
      btn.addEventListener('click', () => {
        bodyEl.hidden = !bodyEl.hidden;
        btn.setAttribute('aria-expanded', String(!bodyEl.hidden));
        if (bodyEl.hidden) openParts.delete(ck); else openParts.add(ck);
      });
      const start = part.time && part.time.start;
      const end = part.time && part.time.end;
      const label = (start && end)
        ? '+ Thought: ' + Math.max(0, Math.round((end - start) / 1000)) + 's'
        : '+ Pensando…';
      btn.textContent = label;
      btn.title = label;
      bodyEl.textContent = typeof part.text === 'string' ? part.text : '';
      block.appendChild(bodyEl); // corpo primeiro…
      block.appendChild(btn);    // …toggle DEBAIXO do corpo (P-C/R17 — mesmo padrão do render AO VIVO)
      return block;
    }
    case 'tool': {
      const entry = createToolEl({ mid: key }, part); // stub: createToolEl só usa m.mid
      try { entry.render(part); } catch { /* defensivo */ }
      return entry.el;
    }
    case 'file': {
      const f = el('div', 'chat-file');
      const name = part.filename || (part.url ? String(part.url).split('/').pop() : '') || 'arquivo';
      f.textContent = '📎 ' + name;
      return f;
    }
    default: return null;
  }
}

// ---------- polling da sessão real (D6: ≤10 s enquanto running:true) ----------
function stopRealPoll() {
  if (realPollTimer) { clearTimeout(realPollTimer); realPollTimer = null; }
}

function syncRealPoll() {
  if (closed) { stopRealPoll(); return; }
  const want = !roView && activeSource === 'real' && !!sid && activeRunning;
  if (want) {
    if (!realPollTimer) realPollTimer = setTimeout(realPollTick, REAL_POLL_MS);
  } else {
    stopRealPoll();
  }
}

// Poll imediato após envio aceito (a resposta chega por polling — AC-17).
function nudgeRealPoll(delayMs) {
  if (closed || activeSource !== 'real') return;
  stopRealPoll();
  realPollTimer = setTimeout(realPollTick, delayMs || 2000);
}

async function realPollTick() {
  realPollTimer = null;
  if (closed || !agentId) return;
  const g = gen;
  try {
    const r = await fetch('/api/chat/active?agent=' + encodeURIComponent(agentId));
    if (closed || gen !== g || roView) return;
    if (r.ok) {
      const j = await r.json();
      const newSid = (j && typeof j.sessionId === 'string' && j.sessionId) || null;
      const newSource = (j && (j.source === 'real' || j.source === 'chat')) ? j.source : null;
      if (newSid !== sid || newSource !== activeSource) {
        await loadActive(); // troca de sessão/fonte => recarrega (syncRealPoll no fim)
        return;
      }
      const wasRunning = activeRunning;
      activeRunning = !!(j && j.running);
      activeEndedAt = (j && j.endedAt != null) ? j.endedAt : null;
      if (typeof j.title === 'string' && j.title && j.title !== sessTitle) {
        sessTitle = j.title;
        updateTitle();
      }
      if (!activeRunning) sendBusy409 = false; // turno terminou => aviso A.4 some
      if (wasRunning !== activeRunning) syncControls();
      updateChip();
    }
    if (sid && activeSource === 'real') await pollRealHistory(g);
  } catch {
    /* rotas reais são isentas de 503; falha de rede => próximo tick tenta de novo */
  } finally {
    if (!closed && gen === g) syncRealPoll();
  }
}

async function pollRealHistory(g) {
  const mySid = sid;
  try {
    const r = await fetch('/api/chat/real-history?sessionId=' + encodeURIComponent(mySid) + '&limit=' + ACTIVE_PAGE);
    if (!r.ok) return;
    const j = await r.json();
    if (closed || gen !== g || roView || sid !== mySid) return;
    mergeRealMessages((j && Array.isArray(j.messages)) ? j.messages : []);
  } catch { /* defensivo */ }
}

// Merge ASC por id: mensagens novas entram no FIM do feed (append preserva a
// ordem); mensagens já renderizadas são atualizadas no lugar (sem duplicar).
function mergeRealMessages(list) {
  if (!list.length) return;
  let added = false;
  for (const msg of list) {
    if (!msg || typeof msg !== 'object') continue;
    const info = msg.info || {};
    if (!info.id) continue;
    const existed = msgs.has(info.id);
    const m = ensureMsg(info.id, info.role, info);
    if (!m) continue;
    for (const part of msg.parts || []) upsertPart(m.mid, part);
    if (m.role === 'user' && m.parts.some((p) => p.type === 'text')) renderUserText(m);
    if (m.role === 'assistant') {
      if (info.error) applyMessageError(m, info.error);
      updateTurnTokens(m);
    }
    if (!existed) added = true;
  }
  if (followEnd) scrollToEnd();
  else if (added) markNew();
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
  // Feed contínuo: esvazia só a SESSÃO ATIVA (mensagens + asks no activeWrap);
  // segmentos de sessões antigas (oldWrap) permanecem — são exibição pura.
  if (els.activeWrap) els.activeWrap.textContent = '';
  if (els.list) {
    for (const n of Array.from(els.list.childNodes)) {
      // waitEl (chat-ui-polish) é filho fixo do feed — preservado junto com os
      // wraps; seu estado é recalculado por syncWaiting() após o reset.
      if (n !== els.oldWrap && n !== els.activeWrap && n !== els.waitEl) n.remove();
    }
  }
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

// `source` decide a fonte do conteúdo (chat-sessao-real §1/§2): 'real' =>
// GET /api/chat/real-history (DB principal, sem pending/status — isento de
// 503 e sem dependência do :4096); demais => /api/chat/history vigente.
async function hydrate(sessionId, source) {
  if (closed || !sessionId) return;
  const src = source || activeSource;
  const isRealSrc = src === 'real';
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
  setHydrateLoading(true); // skeleton de conteúdo + lista oculta (chat-ui-polish)
  try {
    const url = isRealSrc
      ? '/api/chat/real-history?sessionId=' + encodeURIComponent(sessionId) + '&limit=' + ACTIVE_PAGE
      : '/api/chat/history?sessionId=' + encodeURIComponent(sessionId) + '&limit=200';
    const r = await fetch(url);
    if (!r.ok) {
      const err = new Error('HTTP ' + r.status);
      err.status = r.status;
      throw err;
    }
    const j = await r.json();
    if (closed || gen !== g || seq !== hydrateSeq) return; // staleness/sobreposição
    if (sid !== sessionId) { hydrating = false; setHydrateLoading(false); return; }
    clearMessages();
    // Paginação retroativa (AC-11): só o real-history devolve cursor. A
    // primeira chamada é a página mais recente — `nextBefore` aponta pra ela.
    if (isRealSrc) {
      activeHasMore = !!(j && j.hasMore);
    activeNextBefore = cursorOf(j);
    } else {
      activeHasMore = false;
      activeNextBefore = null;
    }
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
    // Sessão REAL (chat-sessao-real): `pending` não existe (contrato §2) e o
    // status vem do `running` do active via polling — sem fetchStatus.
    if (!roView && !isRealSrc) {
      const pending = j.pending || {};
      for (const p of pending.permissions || []) buildPermAsk(p);
      for (const q of pending.questions || []) buildQuestionAsk(q);
      // status atual (busy/retry) — eventos SSE continuam a partir daqui
      fetchStatus(sessionId).catch(() => {});
    }
    if (!roView) {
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
    setHydrateLoading(false); // conteúdo renderizado => lista de volta + vazio restaurado abaixo
    refreshControls();
    updateChip();
    syncEmptyState(roView ? 'ro' : 'cold');
    scrollToEnd();
    replayBuf();
  } catch (e) {
    if (closed || gen !== g || seq !== hydrateSeq) return;
    hydrating = false;
    hydrated = false;
    setHydrateLoading(false); // erro => lista restaurada; showHydrateError esconde o vazio
    const st = (e && e.status) || 0;
    // 404 (R5/B11): sid inexistente na fonte => 1ª tentativa reavalia o active
    // (a sessão pode ter mudado); persistindo => texto específico + retry.
    if (st === 404 && isRealSrc && !real404Tried) {
      real404Tried = true;
      loadActive();
      return;
    }
    const msg = st === 404 ? TXT_SESSION_NOT_FOUND : TXT_HYDRATE_ERR;
    showHydrateError(msg);
    announce(msg);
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
    if (els.realWarn) els.realWarn.hidden = true;
    syncControls();
    return;
  }
  if (activeReadOnly) {
    // Sessão subagente (Task): acompanhamento somente-leitura — área de input
    // oculta como no read-only arquivado; guards redundantes ficam em
    // sendMessage/cancelSession/rotateSession. Asks (permissão/pergunta) do
    // filho CONTINUAM respondíveis (chips não são input de mensagem).
    if (els.inputArea) els.inputArea.hidden = true;
    els.ta.hidden = true;
    els.ta.disabled = true;
    els.sendBtn.hidden = true;
    els.sendBtn.disabled = true;
    els.cancelBtn.hidden = true;
    if (els.sendError) els.sendError.hidden = true;
    if (els.resendBtn) els.resendBtn.hidden = true;
    if (els.realWarn) els.realWarn.hidden = true;
    syncControls();
    return;
  }
  if (els.inputArea) els.inputArea.hidden = false;
  els.ta.hidden = false;
  els.sendBtn.hidden = false;
  const real = activeSource === 'real';
  const offline = serveDown;
  // D5/AC-14: serve `:4096` down NÃO bloqueia leitura/escrita da sessão real
  // (fontes independentes) — o bloqueio por offline vale só no fluxo chat.
  const ready = hydrated && (!offline || real);
  els.ta.disabled = !ready;
  els.sendBtn.disabled = !ready || sendInFlight || realWriteBlocked;
  // spinner no envio enquanto o POST está em voo (chat-ui-polish — visual)
  els.sendBtn.classList.toggle('is-loading', !!sendInFlight);
  // cancel não existe no ramo real (contrato §4 — sem rota equivalente)
  els.cancelBtn.hidden = !busy || real;
  els.cancelBtn.disabled = offline || cancelInFlight;
  els.sendError.hidden = !(sendFailed || cancelFailed);
  // A.10 (AC-14): título do envio bloqueado por offline — só no fluxo chat
  if (!ready && offline && !real) els.sendBtn.title = TXT_OFFLINE_TITLE;
  else els.sendBtn.title = 'Enviar mensagem';
  // AC-19: aviso de escrita indisponível em sessão real (visível, explícito)
  if (els.realWarn) els.realWarn.hidden = !realWriteBlocked;
  if (ready && !sendInFlight && !realWriteBlocked) els.ta.focus({ preventScroll: true });
  syncControls(); // busy/estado muda aqui -> linha de controles reavalia botão/histórico (R8/E3/E8)
  syncWaiting();   // sendInFlight/estado de envio muda aqui -> indicador de aguardo recalcula
}

// ---------- rotação + read-only (demanda chat-sqlite-historico, contrato §3) ----------

// Linha de controles (R11/R18/R8/E3/E8):
// - "Nova sessão" visível só com sessão ativa do FLUXO CHAT (R11) e OCULTO
//   quando source:'real' (D4 — não existe "arquivar sessão real" nesta entrega);
//   disabled com title quando bloqueado: serveDown => A.10; agente em execução
//   => A.4 (o aviso A.10 também aparece como banner offline — o title é a forma
//   específica do botão);
// - aviso estático de bloqueio/falha A.4/A.9 no DOM (E3/C6 — não só tooltip);
//   no envio, 409 {error:'busy'} também alimenta A.4 via sendBusy409 (AC-18);
// - seletor "Histórico" (A.2) OCULTO: substituído pelas divisórias do feed
//   contínuo (Decisão 1=A / §7.2 do contrato) — sem seleção/roView no feed.
function syncControls() {
  if (!els.controls) return;
  const real = activeSource === 'real';
  const blocked = busy || !!retryInfo;
  const showNew = !!sid && !roView && !real && !activeReadOnly; // R11 + D4 + filha (rotação de subagente não existe aqui)
  const showHist = false;                            // Decisão 1=A: sem seletor/dropdown (§7.2)
  let warnText = '';
  if (!roView && !activeReadOnly) {
    if (real) warnText = sendBusy409 ? TXT_BUSY_WARN : '';             // AC-18: A.4 só após 409
    else if (blocked || rotateBusy409 || sendBusy409) warnText = TXT_BUSY_WARN; // E3/E8
    else warnText = rotateError;                                        // A.9 em falha
  }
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
  if (closed || !agentId || rotateInFlight || roView || activeReadOnly) return; // roView/filha: botão some (R11) — guarda redundante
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
  stopRealPoll(); // roView assume a tela: polling da ativa pausa (reativa na saída)
  hydrate(sid, 'chat'); // arquivada sempre lê /api/chat/history (§1)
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
  syncRealPoll(); // saída do read-only: retoma/para o polling conforme o estado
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

// ---------- envio (spec §6.6/AC-04/AC-24 + melhorias-ux-chat lote 1 R1-R7) ----------
// messageID do cliente (D4): aceito = POST 200 OU prompt.admitted/prompted do
// mesmo messageID (o primeiro que chegar). Com a LIMPEZA OTIMISTA (R1) o campo
// limpa no instante do envio (mesmo instante da bolha otimista) — o POST não tem
// timeout e o turno pode levar minutos, então esperar o ACEITE deixava o texto
// enviado no campo por todo o turno (causa-raiz de P-A). Em falha, o texto volta
// ao campo SOMENTE se ele estiver vazio (R3 — colisão com rascunho novo é
// impossível); "Reenviar" reenvia a mensagem SEM tocar no campo (R6/D1).
function sendMessage() {
  // roView: conversa arquivada é estática (R5). realWriteBlocked: escrita em
  // sessão real indisponível (AC-19 — aviso visível no input, campo não morto).
  // activeReadOnly (sessão subagente "filha"): acompanhamento somente-leitura —
  // área de input oculta; envio impossível (E6 — limpeza otimista nunca dispara).
  if (closed || !agentId || !hydrated || roView || activeReadOnly || realWriteBlocked) return;
  // D5/AC-14: serve `:4096` down NÃO bloqueia o envio na sessão real — o
  // offline (A.10) vale só para o fluxo do chat do site.
  if (serveDown && activeSource !== 'real') return;
  const text = (els.ta.value || '').trim();
  if (!text) return; // R8/E1: vazio ou só whitespace = no-op (campo intocado)
  // R9/E15: texto idêntico ao último envio com POST ainda em voo = ignorado
  // silenciosamente (guard ANTES da limpeza — o campo permanece com o texto).
  // Reenviar reutiliza o messageID quando o texto NÃO mudou (AC-24 — sem
  // duplicação no runtime); texto editado => messageID novo (R7/E14).
  const reuse = sendFailed && lastSend && lastSend.text === text;
  if (!reuse && pendingSends.size && lastSend && lastSend.text === text) return;
  const mid = reuse ? lastSend.messageID : uid();
  doSend(text, mid, { clearField: true });
}

// Núcleo de envio compartilhado (manual e Reenviar). `opts.clearField`: R1 —
// limpeza otimista no instante do envio SOMENTE no caminho manual; Reenviar
// (R6/D1) NUNCA toca no campo (nem aqui, nem no sucesso, nem na falha).
function doSend(text, mid, opts) {
  const o = opts || {};
  const g = gen;
  pendingSends.set(mid, text);
  sendInFlight = true;
  sendFailed = false;
  cancelFailed = false;
  lastSend = { messageID: mid, text };
  hideSendError();
  if (!sid) creatingSession = true;
  // R1: limpeza OTIMISTA no instante do envio (mesmo instante da bolha
  // otimista) — não se espera o ACEITE do POST. A flag de digitação (R2) é
  // resetada: a atribuição programática NÃO conta como digitação do usuário.
  if (o.clearField) clearTaInput();
  // mensagem otimista (some se o POST falhar)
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
        hydrate(sid, activeSource);
      }
      ackMessage(mid);
      if (activeSource === 'real') {
        // Sessão real: aceite do envio => turno ativo + a resposta chega por
        // polling (AC-17) — 1º poll rápido, depois a cadência de 10 s (D6).
        sendBusy409 = false;
        activeRunning = true;
        updateChip();
        syncControls();
        nudgeRealPoll(2000);
      }
    })
    .catch((e) => {
      if (closed || gen !== g) return;
      creatingSession = false;
      pendingSends.delete(mid);
      sendInFlight = pendingSends.size > 0;
      sendFailed = true;
      // desfaz a otimista (vigente): conteúdo de assistente já streamado
      // permanece (é mensagem real da sessão — E3)
      const m = msgs.get(mid);
      if (m && m.row && m.row.parentNode) m.row.remove();
      msgs.delete(mid);
      const i = order.indexOf(mid);
      if (i >= 0) order.splice(i, 1);
      // R3: restauração segura — o texto enviado volta ao campo SOMENTE se ele
      // estiver vazio no instante da falha; texto mais novo do usuário vence
      // (nunca sobrescrever). Vale também com a área de input oculta (E6 — o
      // texto reaparece quando a área voltar a ficar visível). No caminho
      // Reenviar o campo nunca foi limpo: restauração só se ele esvaziou.
      const restored = restoreTaIfEmpty(text);
      const msg = (e && e.message) || 'falha ao enviar';
      // AC-19: escrita em sessão real indisponível => aviso EXPLÍCITO no input
      // (nunca silencioso, nunca "offline"); o campo continua visível/editável
      // e o envio fica bloqueado até "Tentar novamente" (ou reabrir o drawer).
      // Sem Reenviar (sendFailed=false) — o caminho de recuperação é o retry e
      // o texto estará restaurado no campo (R4/E11).
      if (e && e.status === 503 && /escrita_em_sessao_real_indisponivel/.test(msg)) {
        realWriteBlocked = true;
        sendFailed = false;
        hideSendError();
      } else if (msg === 'busy') {
        // AC-18/B13: 409 => aviso A.4 existente na linha de controles
        sendBusy409 = true;
        if (activeSource === 'real') { activeRunning = true; updateChip(); nudgeRealPoll(2000); }
        showSendError(TXT_BUSY_WARN, restored); // R4: + restauração R3
      } else {
        showSendError(msg, restored);
      }
      refreshControls();
    });
}

// R1/R2:limpeza programática do campo (otimista no envio e no ACEITE protetivo).
// Atribuição via JS NÃO dispara o evento `input` — a flag de digitação é
// resetada aqui explicitamente (a flag só reflete input real do usuário).
function clearTaInput() {
  if (!els.ta) return;
  els.ta.value = '';
  els.ta.style.height = 'auto';
  taTypedSinceClear = false;
}

// R3: restaura `text` no campo SOMENTE se ele estiver vazio (colisão com
// rascunho novo é impossível — o texto mais novo vence). Retorna true quando a
// restauração de fato ocorreu (base da cópia honesta de showSendError).
function restoreTaIfEmpty(text) {
  if (!els.ta) return false;
  if ((els.ta.value || '').trim() !== '') return false;
  els.ta.value = text;
  els.ta.style.height = 'auto';
  taTypedSinceClear = false;
  return true;
}

function ackMessage(mid) {
  // R2: ACEITE nunca destrói rascunho novo — limpa o campo SOMENTE se X é o
  // último envio E o campo ainda contém exatamente o texto enviado E o usuário
  // NÃO digitou nada desde a limpeza otimista do R1 (flag via evento `input`;
  // atribuição programática não conta). Caso contrário (campo vazio — já limpo
  // pela otimista — ou com texto diferente/editado): campo intocado.
  if (!pendingSends.has(mid)) return;
  const sentText = pendingSends.get(mid);
  pendingSends.delete(mid);
  sendInFlight = pendingSends.size > 0;
  if (closed) return;
  const isLast = lastSend && lastSend.messageID === mid;
  if (isLast) {
    if (!taTypedSinceClear && (els.ta.value || '').trim() === sentText) clearTaInput();
    sendFailed = false;
    hideSendError();
  }
  refreshControls();
}

// Linha de erro de envio + Reenviar (sempre disponível quando há falha com
// sendFailed). R3: a copy "preservada no campo" só aparece quando a restauração
// de fato ocorreu; caso contrário a linha não pode afirmar preservação — e não
// faz NENHUMA afirmação sobre o estado do campo (invariante "nada de falso":
// ex. reenvio falhando de novo com o texto ainda no campo por restauração
// anterior). A copy neutra orienta para o Reenviar, que sempre funciona.
function showSendError(msg, restored) {
  els.sendError.hidden = false;
  const base = restored
    ? 'Falha ao enviar — sua mensagem foi preservada no campo.'
    : 'Falha ao enviar — sua mensagem não foi restaurada no campo; use Reenviar para reenviá-la.';
  els.sendErrorText.textContent = base + (msg ? ' (' + trunc(msg, 80) + ')' : '');
  els.resendBtn.hidden = false;
}

function hideSendError() {
  if (!els.sendError) return;
  els.sendError.hidden = true;
  els.sendErrorText.textContent = '';
}

// R6/D1: "Reenviar" reenvia AQUELA mensagem — lastSend.text com o MESMO
// messageID (AC-24) — INDEPENDENTEMENTE do conteúdo atual do campo e SEM
// tocá-lo em nenhum instante (antes, no sucesso ou na falha). E4: mesmo mid já
// em voo => ignorado (sem POST duplicado); E5: clique defensivo em estado
// obsoleto reenvia (runtime deduplica) e não altera o campo.
function resendLast() {
  if (!lastSend) return;
  // guards vigentes de envio (defesa em profundidade — o botão some nestes
  // modos, cf. refreshControls; E5: clique defensivo não altera o campo)
  if (closed || !agentId || !hydrated || roView || activeReadOnly || realWriteBlocked) return;
  if (serveDown && activeSource !== 'real') return;
  const mid = lastSend.messageID;
  const text = lastSend.text;
  if (pendingSends.has(mid)) return; // E4: reenvio já em voo — sem duplicação
  doSend(text, mid, { clearField: false });
}

// ---------- cancelar (spec §6.7) ----------
let cancelFailed = false;
// Estado textual do botão só-ícone (chat-ui-polish): o rótulo visível sai, o
// estado passa a viver em data-state (spinner via CSS) + aria-label/title —
// leitores de tela continuam sabendo "Parar execução" vs "Cancelando…".
function setCancelLabel(cancelling) {
  if (!els.cancelBtn) return;
  els.cancelBtn.dataset.state = cancelling ? 'cancelling' : 'idle';
  const label = cancelling ? 'Cancelando…' : 'Parar execução';
  els.cancelBtn.setAttribute('aria-label', label);
  els.cancelBtn.title = label;
}
function cancelSession() {
  // roView: botão oculto (defesa em profundidade). Sessão real: não existe
  // rota de cancel no contrato (§4) — botão também fica oculto.
  if (!sid || cancelInFlight || serveDown || roView || activeReadOnly || activeSource === 'real') return;
  const g = gen;
  cancelInFlight = true;
  cancelFailed = false;
  setCancelLabel(true); // 'Cancelando…' via aria-label/title + data-state (ícone gira)
  els.cancelBtn.disabled = true;
  postJSON('/api/chat/cancel', { sessionId: sid })
    .then(() => {
      // busy resolve via SSE session.idle; reabilita no idle
    })
    .catch((e) => {
      if (closed || gen !== g) return;
      cancelInFlight = false;
      cancelFailed = true;
      setCancelLabel(false);
      els.sendError.hidden = false;
      els.sendErrorText.textContent = 'Falha ao cancelar — tente novamente' + (e && e.message ? ' (' + trunc(e.message, 60) + ')' : '');
      els.resendBtn.hidden = true;
      refreshControls();
    });
}

function afterIdle() {
  cancelInFlight = false;
  cancelFailed = false;
  setCancelLabel(false);
  els.sendError.hidden = true;
  els.resendBtn.hidden = true;
  busy = false;
  retryInfo = null;
  rotateBusy409 = false; // E3/E8: agente liberou => aviso A.4 some e botão habilita
  sendBusy409 = false;   // AC-18: turno liberado => aviso A.4 do envio some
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
  // Sessão real (chat-sessao-real): o fio SSE pertence ao serve do chat e não
  // alcança a sessão do DB principal — a atualização real vem do polling ≤10 s
  // (AC-17). Sem este guard, um status sem sessionID poluiria o feed ativo.
  if (activeSource === 'real') return;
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
  // sessão subagente (filha): o `running` semeado pelo BE acaba no idle — chip
  // volta a 'ocioso' sem precisar reabrir o drawer.
  if (activeReadOnly) activeRunning = false;
  afterIdle();
}

function onSessionError(p) {
  const psid = typeof p.sessionID === 'string' ? p.sessionID : null;
  if (psid && sid && psid !== sid) return;
  busy = false;
  retryInfo = null;
  cancelInFlight = false;
  if (els.cancelBtn) { setCancelLabel(false); els.cancelBtn.hidden = true; }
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
  taTypedSinceClear = false; // R16: estado novo a cada abertura/troca de agente
  ctxPct = null;
  lastTokens = null;
  followEnd = true;
  pendingNew = false;
  serveDown = false;
  bannerKind = null;
  // fallback-provedor-cota: estado/banner voltam ao default a cada abertura
  // (o app.js re-empurra via syncFallback logo após open()).
  fallbackState = null;
  fallbackAnnounced = '';
  // demanda chat-sqlite-historico: estado do ciclo rotação/read-only volta ao
  // default (E6/R15: troca de agente/reabertura descartam read-only — nada lê
  // do modo anterior)
  roView = null;
  roActiveSid = null;
  archiveItems = [];
  rotateInFlight = false;
  rotateBusy409 = false;
  rotateError = '';
  // chat-sessao-real: feed/paginação/polling/estado de escrita voltam ao
  // default a cada abertura (troca de agente ou reabrir o drawer) — nunca
  // arrastar segmentos antigos ou bloqueios para outra sessão.
  activeSource = null;
  activeReadOnly = false;
  activeRunning = false;
  activeEndedAt = null;
  activeHasMore = false;
  activeNextBefore = null;
  activeLoadingPrev = false;
  activeInsertBefore = null;
  prepending = false;
  prevLoadAt = 0;
  real404Tried = false;
  unknownAgent = false;
  realWriteBlocked = false;
  sendBusy409 = false;
  oldItems = [];
  oldStarted = false;
  oldHasMore = false;
  oldNextBefore = null;
  oldLoading = false;
  stopRealPoll();
  if (loadMoreRaf) { cancelAnimationFrame(loadMoreRaf); loadMoreRaf = 0; }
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
  // chat-sessao-real: 1ª página das sessões antigas (exibição pura no feed) e
  // arranque do polling do real (nada a ler ainda ⇒ para em seguida — AC-17).
  loadOldSessionsPage();
  syncRealPoll();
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

export { open, close, syncAgent, isOpenFor, onEvent, onReconnect, syncFallback };
