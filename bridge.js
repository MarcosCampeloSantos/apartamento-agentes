'use strict';

const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { scanDefs, nameFor } = require('./agent-defs');

// BRIDGE_SITE_API (demanda reconciliacao-estado-orfao, contrato §6 — opção A
// aprovada pelo TL/Q1): override mínimo da base da API do site para instâncias
// isoladas de teste (porta >= 3123). DEFAULT INVARIANTE: sem env => :3000
// (comportamento atual idêntico; precedentes de env da casa: BRIDGE_IDLE_SECONDS,
// SERVE_SITE_DIR — tabela de envs docs/contrato-api.md:665-668).
const API = process.env.BRIDGE_SITE_API || 'http://localhost:3000';
// Guard anti-respingo dev->prod (2026-12-24): API default :3000 só é segura
// rodando do repo de produção. Fora dele (dev/QA/cópia de harness) sem
// BRIDGE_SITE_API explícito => aborta em vez de PATCH nos cards da prod.
if (API === 'http://localhost:3000') {
  const repoDir = __dirname.replace(/\\/g, '/');
  if (!repoDir.endsWith('/apartamento-agentes')) {
    console.error('[bridge-guard] API :3000 fora do repo de produção (' + __dirname + ') — abortando. Set BRIDGE_SITE_API.');
    process.exit(1);
  }
}
// DB principal (instancia TUI do usuario): resolvido por OPENCODE_MAIN_DB ou,
// no default, pelo diretorio global do opencode no home do usuario
// (~/.local/share/opencode/opencode.db) — MESMA env e MESMO default do
// server.js (demanda chat-sessao-real); portabilidade sem caminho hardcoded
// (demanda hardening-instancia, contrato §1). Degradação graciosa se o
// arquivo nao existir (maquina nova): o tick segue só com o DB do site (ver tick()).
const DB = process.env.OPENCODE_MAIN_DB || path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');
// Dual-read (demanda chat-agentes §1): DB do runtime isolado do site
// (opencode serve da instância do site). Só é consultado quando o arquivo
// existe; leitura readOnly com as MESMAS queries do DB principal. A união é
// por agente: a atividade mais recente (sessão/part) entre os dois DBs vence
// o card. A fonte 'global' (tech-lead) continua SÓ no DB principal (R1).
// Fonte ÚNICA do dir da instância (demanda portabilidade-instancia, contrato
// §5/achado (g)): SERVE_SITE_DIR - a MESMA env do start-serve.ps1 - default
// <repo>\.instance (F2; antes era .opencode-site hardcoded).
const SITE_DIR = process.env.SERVE_SITE_DIR
  ? path.resolve(process.env.SERVE_SITE_DIR)
  : path.join(__dirname, '.instance');
const SITE_DB = path.join(SITE_DIR, 'data', 'opencode', 'opencode.db');
const LOOP_MS = 3000;
// BRIDGE_IDLE_SECONDS: segundos sem atividade para considerar o agente ocioso
// (default 120s). Mesmo padrão de config do server.js (Number(process.env.X) || default).
// R2 (demanda status_precisao): o limiar só derruba o status quando o último
// part é terminal-comum (ou limbo — tool completed); part NÃO-terminal (geração
// /tool em curso) mantém o status corrente por qualquer idade até o teto R4
// (STUCK_MIN_* abaixo) — a row do part não atualiza durante a execução.
const IDLE_MS = Math.max(1, Number(process.env.BRIDGE_IDLE_SECONDS) || 120) * 1000;

// Tetos de "stuck" (demanda status_precisao, R4 — decisão TL: constantes
// INTERNAS em minutos, sem env nova). Último part NÃO-terminal com idade
// (quiet) acima do teto do seu tipo vira status 'error' ("Travado — ..."):
// o runtime opencode não escreve heartbeat durante geração/tool, então a
// idade é medida só por time_updated. Valores generosos de propósito —
// falso-error é pior que working longo; o teto só deve pegar processo morto.
// QA verifica os valores por inspeção de código (critério 9) e o
// comportamento numa cópia do bridge com os tetos reduzidos ÷100.
const STUCK_MIN_TASK = 30; // ferramenta 'task' (delegação) — DB real: task máx 23 min concluída
const STUCK_MIN_TOOL = 15; // demais ferramentas (bash etc.) — DB real: bash máx 7 min
const STUCK_MIN_GEN = 20; // reasoning/text em geração — DB real: geração máx 207 s;
// fallback para step-start/part desconhecido (não tipado na spec §4/R4 — ver
// stuckOfLastPart): mesmo teto de geração, coerente com "teto só pega morto".
const STUCK_MS_TASK = STUCK_MIN_TASK * 60 * 1000;
const STUCK_MS_TOOL = STUCK_MIN_TOOL * 60 * 1000;
const STUCK_MS_GEN = STUCK_MIN_GEN * 60 * 1000;

// ---------- R-REC: reconciliação de estado órfão (demanda reconciliacao-estado-orfao) ----------
// Contrato §3/§4 (TL v1.0 — prevalece; handoff Produto §2.5/§2.6/§4.1). O mapa
// vivo {sid: entry} é buscado no serve do opencode (mesmo env do site:
// OPENCODE_SITE_PORT — espelho de server.js:2587; instâncias isoladas do QA já
// setam essa env — docs/contrato-api.md:787-790). Shape congelado (chat §2,
// server.js:3531-3533): ocioso ⇒ chave AUSENTE (server.js:3542-3551); busy ⇒
// {type:'busy'}; retry ⇒ {type:'retry', attempt, message, action, next}.
// O mapa NUNCA emite status de card diretamente (handoff §2.1): busy/retry ⇒
// sessão viva ⇒ vale a derivação atual; sid ausente alimenta SOMENTE a
// reconciliação (R-REC, §4).
const SERVE_STATUS_URL = 'http://127.0.0.1:' + (Number(process.env.OPENCODE_SITE_PORT) || 4096) + '/session/status';
// Franquia da reconciliação (handoff §2.5): env nova BRIDGE_ZOMBIE_GRACE_SECONDS
// sobrepõe; inválida (NaN/ausente) ou ≤0 ⇒ default — e o default É o próprio
// BRIDGE_IDLE_SECONDS (120 s quando ausente). Padrão de env da casa (Number(env)
// || default) + precedente de teste T19 (env inválida ⇒ 120 s).
const GRACE_S_RAW = Number(process.env.BRIDGE_ZOMBIE_GRACE_SECONDS);
const ZOMBIE_GRACE_MS =
  (Number.isFinite(GRACE_S_RAW) && GRACE_S_RAW > 0 ? GRACE_S_RAW : Math.max(1, Number(process.env.BRIDGE_IDLE_SECONDS) || 120)) * 1000;
// Busca do mapa UMA vez por tick (contrato §3; R-REC4 §4). Timeout 4 s — dentro
// da faixa recomendada no handoff §2.6 (3–5 s; o site usa 10 s p/ controle,
// server.js:2596). Serve fora do ar, timeout, HTTP ≠ 200 ou body não-objeto ⇒
// NULL: a reconciliação NÃO roda naquele tick; nada muda; R2–R5 e os tetos R4
// seguem como fallback independente de mapa (handoff §2.6). NUNCA lança — a
// camada corretiva não pode quebrar o loop nem espiar estados.
const SERVE_STATUS_TIMEOUT_MS = 4000;
async function fetchServeStatusMap() {
  try {
    const res = await fetch(SERVE_STATUS_URL, { signal: AbortSignal.timeout(SERVE_STATUS_TIMEOUT_MS) });
    if (res.status !== 200) return null;
    const data = await res.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    return data;
  } catch {
    return null;
  }
}
// Sessão VIVA segundo o mapa (R-REC3/AC5b): entry com type 'busy' ou 'retry' —
// nunca reconcilia (handoff §4.1 R-REC3). Entry não-objeto/ausente ⇒ false:
// sid ausente = idle (§2.1 — alimenta SOMENTE a reconciliação).
function isBusyOrRetry(entry) {
  return !!entry && typeof entry === 'object' && (entry.type === 'busy' || entry.type === 'retry');
}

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
// toolError (demanda status_precisao, R5): state.status === 'error' — sinal
// terminal que vira status 'error' ("Erro na ferramenta: <nome>").
function partInfo(raw) {
  try {
    const d = JSON.parse(raw);
    const info = { type: d.type, reason: d.reason };
    if (d.type === 'tool') {
      const st = d.state && d.state.status;
      info.toolStatus = typeof st === 'string' ? st : '';
      info.toolInProgress = st === 'running' || st === 'pending';
      info.toolError = st === 'error';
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

// ---------- tabela de decisão unificada (demanda status_precisao, R1–R5) ----------
// Precedência obrigatória (spec §4): truncated (1) > error — R5 tool-error /
// R4 stuck (2) > esperando §2b+R3 (3) > thinking/working — R2 (4) >
// done/idle (5). Vale para OS DOIS caminhos de decisão: globalState (ramos
// ativo E morto — R1: o global passa a espelhar a tabela do agentState,
// incluindo lastMessageFinish no ramo ativo) e agentState (ramos 1/2/3).

// Part terminal COMUM (R2 / precedência 5): step-finish com reason ≠ 'length'
// OU text em mensagem realmente finalizada no DB (isLastPartInFinalizedMessage
// — §2b ciclo 2, não regredir). step-finish reason='length' é truncamento
// (isTruncatedPart — precede, nunca terminal-comum); text em mensagem em
// andamento é NÃO-terminal (geração em curso — R2 mantém o status corrente
// até o teto R4).
function isTerminalPartInfo(db, info, sessionId) {
  if (!info || !info.type) return false;
  if (info.type === 'step-finish') return info.reason !== 'length';
  if (info.type === 'text') return isLastPartInFinalizedMessage(db, sessionId);
  return false;
}

// Mensagem de erro best-effort de uma tool com state.status='error' (R5).
// Campos observados no DB real (probe 2026-12-21, read-only): state.error
// (string — presente em TODOS os tools em erro do DB, ex. grep "Ripgrep JSON
// record exceeded 65536 bytes"); fallbacks state.output / state.metadata.output
// (saída parcial de tools interrompidas). Normalizada em UMA linha e
// truncada em ~120 chars. NUNCA lança: a extração nunca pode impedir a
// emissão do status 'error' (sem mensagem → só o nome no detail).
function toolErrorMsgOf(raw) {
  try {
    const d = JSON.parse(raw);
    const st = d && d.state;
    if (!st || typeof st !== 'object') return '';
    const candidates = [st.error, st.output, st.metadata && st.metadata.output];
    for (const c of candidates) {
      if (typeof c === 'string' && c.trim()) {
        return c.replace(/\s+/g, ' ').trim().slice(0, 120);
      }
    }
  } catch {
    // part ilegível — sem mensagem extraível (detail fica só com o nome)
  }
  return '';
}

// Teto de stuck (ms) por tipo de último part NÃO-terminal (R4): tool 'task'
// = STUCK_MIN_TASK; demais tools = STUCK_MIN_TOOL; reasoning/text em geração
// = STUCK_MIN_GEN. Fallback (step-start / part não reconhecido — tipos
// incluídos na definição de NÃO-terminal da spec §4 sem teto próprio na
// tabela R4): STUCK_MIN_GEN, coerente com "teto generoso, só pega processo
// morto" (decisão de implementação registrada no handoff BE).
function stuckCeilingMs(info) {
  if (!info || !info.type) return STUCK_MS_GEN;
  if (info.type === 'tool') {
    return info.toolName === 'task' ? STUCK_MS_TASK : STUCK_MS_TOOL;
  }
  return STUCK_MS_GEN; // reasoning, text em geração, step-start, desconhecido
}

// Detail R4 quando o último part NÃO-terminal estourou o teto (idade = quiet):
// 'Travado — ferramenta sem atividade há N min' / 'Travado — geração sem
// atividade há N min' (N = floor dos minutos — strings EXATAS da spec §4/R4;
// QA regex critérios 7/8). null quando não há stuck (part terminal, tipo
// terminal-comum, ou idade dentro do teto).
function stuckDetailOf(info, quietMs) {
  if (!info || !info.type) return null;
  const ceiling = stuckCeilingMs(info);
  if (!(quietMs > ceiling)) return null;
  const minutes = Math.floor(quietMs / 60000);
  if (info.type === 'tool') return 'Travado — ferramenta sem atividade há ' + minutes + ' min';
  return 'Travado — geração sem atividade há ' + minutes + ' min';
}

// Órfã NÃO resolvível (decisão D1 corrigida do contrato status_precisao): a
// task running não aponta para sessão filha alguma (sem metadata.sessionId
// existente, sem filha via parent_id — só subagent_type). Órfã ⇒ SEM
// 'esperando' em qualquer janela (critério 14 redigido: "nunca esperando");
// o card segue a análise própria do pai (a tool task é último part
// NÃO-terminal ⇒ R2 mantém 'working' com o nome até o teto de 30 min ⇒ R4
// 'error' stuck). A proteção R3 (filho vivo — critérios a/b/c de
// hasLivingChild) vale APENAS havendo sessão filha resolvível.
function isOrphanRunningTask(db, taskData, parentSessionId) {
  return findLivingChildSession(db, taskData, parentSessionId) === null;
}

// Último part NÃO-terminal para os fins do R4/R2 (spec §4 — definição formal):
// step-start, reasoning, text em mensagem NÃO finalizada, tool com
// state.status ∈ {running, pending} (ou SEM status terminal recuperável —
// ausente/desconhecido), part não reconhecido/ilegível. EXCLUI: step-finish
// (terminal-comum, ou truncamento se reason='length'), text em mensagem
// finalizada (terminal-comum) e tool 'completed' (status terminal
// recuperável — nem terminal-comum nem stuck-eligible: no limiar cai em
// precedência 5 'idle … encerrada' como hoje; dentro do limiar mantém a
// montagem corrente).
function isStuckEligiblePart(db, info, sessionId) {
  if (!info || !info.type) return true; // ilegível/vazio — conservador: R4 pega processo morto
  if (info.type === 'step-finish') return false;
  if (info.type === 'text') return !isLastPartInFinalizedMessage(db, sessionId);
  if (info.type === 'tool') return info.toolStatus !== 'completed';
  return true; // reasoning, step-start, desconhecido
}

// ---------- reconciliação de estado órfão (R-REC — handoff Produto §4.1) ----------
// Detail canônico (handoff §2.3 — string NORMATIVA; o harness de teste extrai o
// núcleo do §2.3 e compara bytes com este arquivo — verify-string.js). A
// montagem segue o padrão do path de card (handoff §2.3), resolvida pelo fmt
// do chamador (fmt.rec): byAgent 'Sessão "<título>" — <núcleo>'; global
// '<núcleo> — sessão "<título>"'. Status de saída: 'error' existente
// (VALID_STATUS server.js:33 — handoff §2.2; 'truncated' NÃO é reutilizado).
// Estado terminal de reconciliação NUNCA carrega waitingFor (handoff §2.4 —
// push() só inclui o campo quando truthy; FE exibido apenas p/ esperando).
const RECONCILED_DETAIL = 'Interrompida por restart do servidor — re-delegação necessária';
// Elegibilidade (R-REC1(i)): último part NÃO-terminal — MESMA definição de
// isStuckEligiblePart (spec §4: step-start, reasoning, text em mensagem não
// finalizada, tool running/pending/sem status, ilegível), EXCETO a tool em
// 'error': R5 exige part terminal-erro e R-REC1 exige part não-terminal — são
// MUTUAMENTE EXCLUSIVOS (handoff §4.2, colisão): tool 'error' desce para o R5
// (2a). Tool 'completed' é status terminal recuperável (limbo — fora;
// R-REC6: part terminal nunca é alvo da reconciliação).
function isReconcileEligiblePart(db, info, sessionId) {
  if (!info || !info.type) return true; // ilegível/vazio — não-terminal pela definição §4
  if (info.type === 'step-finish') return false;
  if (info.type === 'text') return !isLastPartInFinalizedMessage(db, sessionId);
  if (info.type === 'tool') return info.toolStatus !== 'completed' && !info.toolError;
  return true; // reasoning, step-start, desconhecido
}

// ---------- núcleo de decisão compartilhado (R1–R5 + R-REC, tabela unificada) ----------
// Aplica a ordem de precedência OBRIGATÓRIA (spec §4 + R-REC — handoff §4.1/§4.2)
// sobre o último part de UMA sessão: 1 truncado > 2 R-REC (reconciliação de
// órfã — exige mapa) > 3 error (R5 tool-error ∨ R4 stuck) > 4 esperando
// (§2b + R3) > 5 thinking/working (R2) > 6 done/idle. R5 e R-REC são
// mutuamente exclusivos (R-REC exclui tool 'error'). Usado por globalState
// (ramos ativo E morto — R1) e agentState (ramos 1/2/3) — os ramos do global
// espelham a MESMA tabela (nota 1 da formalização da spec).
// Parâmetros:
// - db, sessionId: leitura read-only;
// - raw/quiet/info: linha do último part (data bruta + idade + partInfo);
// - map: mapa vivo de status {sid: entry} buscado por tick (R-REC — contrato
//   §3). OPCIONAL: undefined/null ⇒ R-REC morto por construção (retrocompat —
//   contrato §5; chamadas legadas sem o argumento não reconciliam);
// - fmt: { trunc, errR5(detail), errR4(detail), rec(detail), work(detail),
//   done(detail), idle } — strings de task por classe de decisão, montadas pelo
//   chamador no padrão do path (byAgent: 'Sessão "<título>" — <detail>'; global:
//   '<detail> — sessão "<título>"'). `done` recebe o detail do último part
//   (global monta com ele — R1; byAgent mantém a string fixa 'concluída').
//   `rec` (R-REC) recebe o núcleo canônico (§2.3 — RECONCILED_DETAIL).
// Retorno: o state final ({ status, task[, waitingFor] }) — todos os overlays
// (esperando do ramo morto, limiar) são resolvidos AQUI, não pelo chamador.
function decideLastPart(db, opts) {
  const { sessionId, raw, quiet, info, fmt, map } = opts;
  // 1) truncated — sempre vence (interseção 'esperando + truncated').
  //    Sinal 1: último part step-finish reason='length'. Sinal 2: última
  //    mensagem finish='length' — APLICADO EM TODAS AS JANELAS E SEM GATE por
  //    tipo de part (decisão registrada no handoff BE: precedência 1 'sempre
  //    vence'; espelha o ramo morto do global de hoje, bridge.js:488-489 —
  //    comportamento atual intacto citado pelo critério 22).
  if (isTruncatedPart(info) || lastMessageFinish(db, sessionId) === 'length') {
    return { status: 'truncated', task: fmt.trunc };
  }
  // 2-R) R-REC — reconciliação de estado órfão (contrato §4.1 precedência 2;
  //      handoff Produto §4.1 R-REC1/2). Gates: (i) mapa obtido neste tick
  //      (opts.map — null/undefined ⇒ bloco morto, R-REC4/§2.6: sem falso-
  //      positivo com causa não verificável); (ii) último part NÃO-terminal
  //      (isReconcileEligiblePart — tool 'error' fora: esse sinal é do R5,
  //      mutuamente exclusivos §4.2); (iii) sessão SEM entry busy/retry no
  //      mapa (sid ausente = idle §2.1) — busy/retry ⇒ viva ⇒ derivação atual
  //      (AC5b/R-REC3); (iv) quiet > franquia (ZOMBIE_GRACE_MS — §2.5: part não
  //      atualiza durante execução; medição idêntica à de R2/R4). Resultado:
  //      'error' + núcleo canônico (§2.3) via fmt.rec — waitingFor NUNCA (§2.4).
  //      Precedência: depois do truncated, ANTES do R5/R4 — causa mais
  //      específica vence (R-REC prova a ausência da sessão no mapa; R4 segue
  //      como fallback independente de mapa — §2.6). Boot sweep de graça:
  //      tick() roda imediato no startup + a cada LOOP_MS (R-REC9).
  if (map && isReconcileEligiblePart(db, info, sessionId)) {
    const recEntry = map[sessionId];
    if (!isBusyOrRetry(recEntry) && quiet > ZOMBIE_GRACE_MS) {
      return { status: 'error', task: fmt.rec(RECONCILED_DETAIL) };
    }
  }
  // 2a) R5 — tool com state.status='error': sinal terminal (vence espera e
  //     atividade; vale dentro e além do limiar — critério 16). Mensagem
  //     best-effort ~120 chars (toolErrorMsgOf); sem mensagem, só o nome — a
  //     extração NUNCA impede a emissão do status. Precedência 1>2: com a
  //     mensagem finish='length' o truncamento (acima) vence (critério 17).
  if (info.type === 'tool' && info.toolError) {
    const msg = toolErrorMsgOf(raw);
    const detail = 'Erro na ferramenta: ' + (info.toolName || 'tool') + (msg ? ' — ' + msg : '');
    return { status: 'error', task: fmt.errR5(detail) };
  }
  // 2b) R4 — último part NÃO-terminal com quiet > teto do tipo: 'error'
  //     stuck (strings EXATAS da spec §4/R4; N = floor dos minutos). Tool
  //     'completed' não é stuck-eligible (status terminal recuperável).
  //     Gate busy/retry (demanda fix-travado-busy-gate, spec §3 — D1/D2): mapa
  //     disponível (opts.map != null) E entry da sessão busy/retry ⇒ sessão
  //     VIVA ⇒ NÃO disparar R4 ('Travado — ...' seria falso-positivo; o pai
  //     busy aguardando tarefas dos filhos é o caso real do incidente) — cair
  //     na próxima prioridade (esperando §2b+R3 → R2 thinking/working). Entry
  //     ausente/idle/outro tipo do mapa, ou mapa null/undefined (fetch falhou/
  //     timeout) ⇒ R4 legacy INTACTO: sem prova de vivência a detecção é
  //     preservada (jamais "desligar tudo"); isBusyOrRetry já é false para
  //     entry não-objeto/ausente (mesma função do gate R-REC acima — D2).
  if (isStuckEligiblePart(db, info, sessionId)) {
    const stuck = stuckDetailOf(info, quiet);
    if (stuck && !(map && isBusyOrRetry(map[sessionId]))) return { status: 'error', task: fmt.errR4(stuck) };
  }
  // Detail fino do último part (detailFromPartData) — base das montagens de
  // 'esperando' (produto §3.3 — a decisão de espera não altera a montagem) e
  // de 'thinking/working' (R2). Tool 'completed' (nem terminal-comum, nem
  // stuck-eligible — limbo da spec): dentro do limiar mantém a montagem da
  // janela 2 de hoje ('Atividade em curso'); além do limiar cai em precedência
  // 5 'idle … encerrada' (comportamento atual do ramo 3 — decisão registrada
  // no handoff BE).
  const fine = detailFromPartData(raw);
  const limbo = info.type === 'tool' && info.toolStatus === 'completed';
  const detail = limbo ? 'Atividade em curso' : fine.detail;
  const pastLimiar = quiet > IDLE_MS;
  // 3) esperando — delegação viva (§2b + R3: task running do próprio card,
  //    idade do part task ≤ teto 30 min, filha RESOLVÍVEL — órfã D1 nunca
  //    espera, detectEsperando já exclui). Gate do ciclo 3 (§2b): ALÉM do
  //    limiar de ociosidade a espera só sobrevive com filho vivo
  //    (hasLivingChild — critérios a/b/c do R3: part não-terminal dentro do
  //    teto ∨ link canônico de spawn ∨ atividade dentro do limiar); R3 diz
  //    'fica esperando (ou working, conforme as regras §2b existentes para o
  //    último part)' — o gate §2b vale no ramo morto. Com link canônico
  //    (metadata.sessionId) o gate sempre passa ⇒ interseção #2 (filho done
  //    há > limiar + task running ⇒ pai CONTINUA esperando) e interseção #4
  //    (terminal finalizado + task running ⇒ espera) valem para o caso real
  //    do DB (task running tem metadata.sessionId — probe 2026-12-21).
  const waitingFor = detectEsperando(db, info, sessionId);
  if (waitingFor !== null && (!pastLimiar || livingChildGate(db, sessionId))) {
    const wf = { status: 'esperando', task: fmt.work(detail) };
    if (waitingFor) wf.waitingFor = waitingFor;
    return wf;
  }
  // (gate reprovado além do limiar: a espera morre — ciclo 3 — e o card
  //  segue a análise própria do pai nos passos 4/5; 'jamais idle/done' de R3
  //  permanece garantido estruturalmente: task running ≤ teto é
  //  não-terminal ⇒ passo 4/2b, nunca done/idle.)
  // 4) thinking/working — último part NÃO-terminal (R2): mantém o status
  //    corrente (detailFromPartData fino: 'Raciocínio em curso', 'Executando
  //    ferramenta: X', 'Processando mensagens') POR QUALQUER IDADE até o teto
  //    R4 (2b acima) — o limiar de ociosidade NÃO derruba (critérios 4/5/6).
  //    Limbo (tool completed)-além-do-limiar cai em idle (precedência 5:
  //    'não há parte terminal aplicável' — comportamento atual do ramo 3).
  if (!isTerminalPartInfo(db, info, sessionId)) {
    if (limbo && pastLimiar) return { status: 'idle', task: fmt.idle };
    return { status: fine.status, task: fmt.work(detail) };
  }
  // 5) done — último part terminal-comum sem espera viva: turno encerrado.
  //    O idle de 'sessão registrada sem atividade' (!p) é decisão do
  //    chamador (string própria por path).
  //    Arbitragem TL (2026-12-21): card done não pode alegar processamento —
  //    com último part `text` em mensagem finalizada (nesse caso o default de
  //    detailFromPartData é 'Processando mensagens'), o detail passa a
  //    'Passo concluído' (mesmo detail do step-finish reason≠length). byAgent
  //    intocado: seu done ignora detail ('<título> concluída').
  const doneDetail = info.type === 'text' ? 'Passo concluído' : detail;
  return { status: 'done', task: fmt.done(doneDetail) };
}

// Gate do ciclo 3 (§2b) para além do limiar: a espera só sobrevive com filho
// vivo (hasLivingChild — critérios a/b/c do R3). Detecta a task running da
// sessão (mesma query de detectEsperando) e avalia o gate; qualquer falha de
// leitura ⇒ false (sem espera — conservador, como o ciclo 3).
function livingChildGate(db, sessionId) {
  const row = findRunningTaskRow(db, sessionId);
  if (!row) return false;
  let taskData = null;
  try {
    taskData = JSON.parse(row.data);
  } catch {
    return false;
  }
  if (!taskData) return false;
  return hasLivingChild(db, taskData, sessionId);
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

// A mensagem dona do último part da sessão está FINALIZADA no DB? (linha 3 da
// tabela de precedência, refinada pelo TL no ciclo 2 / C6)
// Sinalizador — evidência do DB real (2026-12-21): mensagem em andamento tem
// `finish` ausente/null E `time.completed` ausente (9 assistentes nesse
// estado; o caso vivo do C6 — text gravado ~3 ms após a part task running,
// mesma mensagem aberta — é exatamente esse shape). Mensagens finalizadas têm
// `time.completed` presente — inclusive as 32 variantes com finish null
// (12 normais + 20 com error) — por isso o sinal é finish NÃO vazio OU
// time.completed presente (finish sozinho classificaria as 32 como abertas).
// Sem vínculo recuperável (message_id null/ausente, mensagem não encontrada)
// ou erro de leitura → assume FINALIZADA (conservador = comportamento antigo:
// suprime a espera). A query do último part espelha a ordenação dos chamadores
// (globalState/agentState: ORDER BY time_updated DESC, id DESC — tiebreaker
// canônico R-REC: empate de time_updated não pode deixar a helper e o
// chamador apontando para parts diferentes).
function isLastPartInFinalizedMessage(db, sessionId) {
  try {
    const row = db
      .prepare('SELECT message_id AS mid FROM part WHERE session_id = ? ORDER BY time_updated DESC, id DESC LIMIT 1')
      .get(sessionId);
    if (!row || !row.mid) return true;
    const m = db
      .prepare(
        `SELECT json_extract(data, '$.finish') AS finish,
                json_extract(data, '$.time.completed') AS completed
         FROM message WHERE id = ?`
      )
      .get(row.mid);
    if (!m) return true;
    const finish = typeof m.finish === 'string' ? m.finish.trim() : '';
    return finish !== '' || (m.completed !== null && m.completed !== undefined);
  } catch {
    return true;
  }
}

// ---------- status 'esperando' (demanda status_esperando, 2026-12-21) ----------
// Parte tool 'task' mais recente com status 'running' na sessão de exibição
// (D1: apenas a mais recente — 0 casos de simultâneas observadas). Read-only;
// qualquer erro (DB ilegível/query) -> null: sem espera neste tick, o próximo
// tenta de novo. Trigger é SOMENTE 'running' ('pending' nunca foi observado no
// DB — achado 1 do Produto; se um dia surgir, não dispara espera).
// Versão com linha completa (data + time_updated) — a idade do part task
// participa do limite R3 (proteção vale enquanto a idade ≤ teto 30 min).
function findRunningTaskRow(db, sessionId) {
  if (!sessionId) return null;
  try {
    const row = db
      .prepare(
        `SELECT data, time_updated AS t FROM part
         WHERE session_id = ?
           AND json_extract(data, '$.type') = 'tool'
           AND (json_extract(data, '$.tool') = 'task' OR json_extract(data, '$.tool.name') = 'task')
           AND json_extract(data, '$.state.status') = 'running'
         ORDER BY time_updated DESC, id DESC
         LIMIT 1`
      )
      .get(sessionId);
    return row || null;
  } catch {
    return null;
  }
}

function findRunningTask(db, sessionId) {
  const row = findRunningTaskRow(db, sessionId);
  if (!row) return null;
  try {
    return JSON.parse(row.data);
  } catch {
    return null;
  }
}

// Nome de exibição do filho na ordem do contrato §1.2:
// a) state.metadata.sessionId -> session.agent (link canônico — a filha nasce
//    no spawn, verificado ao vivo pelo Produto);
// b) fallback: filha mais recente via parent_id;
// c) fallback: state.input.subagent_type;
// d) nada resolvido -> '' (waitingFor omitido; chip só "esperando").
// input.description NUNCA é fonte de nome (6/24 ocorrências não casam o padrão
// "Nome: " — achado 4 do Produto).
function resolveWaitingFor(db, taskData, parentSessionId) {
  try {
    const st = taskData && taskData.state;
    const metaSid = st && st.metadata && typeof st.metadata.sessionId === 'string' ? st.metadata.sessionId.trim() : '';
    if (metaSid) {
      const row = db.prepare('SELECT agent FROM session WHERE id = ?').get(metaSid);
      if (row && row.agent) return nameFor(row.agent);
    }
    if (parentSessionId) {
      const row = db
        .prepare('SELECT agent FROM session WHERE parent_id = ? ORDER BY time_created DESC LIMIT 1')
        .get(parentSessionId);
      if (row && row.agent) return nameFor(row.agent);
    }
    const subagent = st && st.input && typeof st.input.subagent_type === 'string' ? st.input.subagent_type.trim() : '';
    if (subagent) return nameFor(subagent);
  } catch {
    // erro de leitura no meio da resolução — cai para omissão do nome
  }
  return '';
}

// ---------- limiar x filho vivo (ciclo 3 — decisão TL, contrato §2b) ----------
// A linha 1 (quiet > IDLE_MS) NÃO suprime 'esperando' quando a task running tem
// FILHO VIVO: sessão filha (mesma cadeia do ciclo 1 — metadata.sessionId,
// fallback filhas parent_id mais recentes) com atividade recente (último
// time_updated de partes/mensagens <= IDLE_MS — o mesmo limiar configurável).
// Filho morto/ausente/sem atividade (ex.: só subagent_type resolvível — não
// identifica sessão) -> false: linha 1 aplicada como hoje (órfãs voltam a
// idle no limiar; espera permanente fica limitada à janela do limiar).
// Consultas read-only extras só quando há task running no tick.
function findLivingChildSession(db, taskData, parentSessionId) {
  try {
    const st = taskData && taskData.state;
    const metaSid = st && st.metadata && typeof st.metadata.sessionId === 'string' ? st.metadata.sessionId.trim() : '';
    if (metaSid) {
      const row = db.prepare('SELECT id FROM session WHERE id = ?').get(metaSid);
      if (row) return metaSid;
    }
    if (parentSessionId) {
      const row = db
        .prepare('SELECT id FROM session WHERE parent_id = ? ORDER BY time_created DESC LIMIT 1')
        .get(parentSessionId);
      if (row) return row.id;
    }
    return null;
  } catch {
    return null;
  }
}

// Última atividade da filha (partes + mensagens), read-only; null sem nada.
// UNION ALL + MAX numa query só; espelha o schema real (message.time_updated
// existe no DB real — NOT NULL).
function childLastActivity(db, childId) {
  try {
    const row = db
      .prepare(
        `SELECT MAX(t) AS last FROM (
           SELECT time_updated AS t FROM part WHERE session_id = ?
           UNION ALL
           SELECT time_updated AS t FROM message WHERE session_id = ?
         )`
      )
      .get(childId, childId);
    if (!row || row.last === null || row.last === undefined) return null;
    const n = Number(row.last);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

// Filho vivo (R3 alargado — demanda status_precisao, critério de
// hasLivingChild usado no ramo morto do global e no ramo 3 do agentState):
// a sessão filha (mesma cadeia canônica do §2b — metadata.sessionId,
// fallback filha mais recente via parent_id) conta como VIVA se qualquer:
// (a) último part do filho é NÃO-terminal e dentro do teto R4 do tipo dele
//     (geração/tool em curso — lacuna de 158–207 s medida no DB, S2A: o part
//     não atualiza durante a execução; depois do teto a filha vira error
//     próprio — sai do critério (a)); OU
// (b) link canônico de spawn: a task running do pai aponta para a sessão da
//     filha (metadata.sessionId resolveu para o childId retornado) — o pai
//     está BLOQUEADO na tool; a filha vive enquanto a task roda, mesmo
//     quieta há > limiar (S2C/critério 11: filha terminal quieta 853 s +
//     task running ⇒ pai continua esperando até o teto de 30 min); OU
// (c) atividade (qualquer part/mensagem) do filho dentro do limiar IDLE_MS
//     (regra atual do ciclo 3, intacta).
// Órfã (nenhuma sessão filha resolvível — só subagent_type) permanece
// "morta": false — a proteção R3 não se aplica (D1 corrigida do contrato
// status_precisao: órfã ⇒ sem esperando; o card segue a análise própria).
// Consultas read-only extras só quando há task running no tick.
function hasLivingChild(db, taskData, parentSessionId) {
  try {
    const childId = findLivingChildSession(db, taskData, parentSessionId);
    if (!childId) return false; // órfã (D1)
    // (b) link canônico: metadata.sessionId da task resolveu para esta filha.
    const st = taskData && taskData.state;
    const metaSid = st && st.metadata && typeof st.metadata.sessionId === 'string' ? st.metadata.sessionId.trim() : '';
    if (metaSid && metaSid === childId) return true;
    // (a) último part do filho não-terminal dentro do teto R4 dele.
    const cp = db
      .prepare('SELECT time_updated AS t, data AS d FROM part WHERE session_id = ? ORDER BY time_updated DESC LIMIT 1')
      .get(childId);
    if (cp) {
      const cinfo = partInfo(cp.d);
      if (!isTerminalPartInfo(db, cinfo, childId) && Date.now() - Number(cp.t) <= stuckCeilingMs(cinfo)) return true;
    }
    // (c) atividade recente (ciclo 3 — regra atual intacta).
    const last = childLastActivity(db, childId);
    if (last === null) return false;
    return Date.now() - last <= IDLE_MS;
  } catch {
    return false;
  }
}

// Detecção de 'esperando' na janela ativa. Devolve o nome de exibição do filho
// (pode ser '' — não resolvido, waitingFor omitido) ou null quando a regra atual
// prevalece. Precedência (tabela do contrato §1 + interseções da spec §4 da
// demanda status_precisao):
// - truncamento ganha: último part com reason 'length' (isTruncatedPart) OU
//   última mensagem com finish 'length' (sinal terminal pré-existente);
// - tool 'task' running na sessão:
//   * ÓRFÃ não resolvível (D1 corrigida — contrato status_precisao §2): SEM
//     espera em NENHUMA janela ("nunca esperando", critério 14 redigido) — o
//     card segue a análise própria do pai (a tool task é último part
//     não-terminal ⇒ R2 mantém 'working' com o nome até o teto de 30 min ⇒
//     R4 'error' stuck). Órfã = findLivingChildSession não resolve sessão
//     (sem metadata.sessionId existente, sem filha via parent_id — só
//     subagent_type não identifica sessão);
//   * idade do part task > teto R3 (30 min): a proteção terminou — sem espera;
//     segue a análise própria (se a task é o último part, o R4 stuck já valeu
//     na precedência 2 > 3 — 'error' no pai);
//   * caso contrário (task running ≤ teto, filha resolvível): ESPERA vence —
//     inclusive sobre último part terminal em mensagem FINALIZADA (interseção
//     #4: o R3 sobrescreve o done de resíduo da linha 3 do ciclo 2 enquanto a
//     task roda ≤ teto; o done de resíduo só vale quando a task já não está
//     running — nesse caso não há task a suprimir). Linha 3 refinada (mensagem
//     EM ANDAMENTO + task → espera) e linha 4 (task é o último part / último
//     part não-terminal → espera) seguem intactas.
// Janelas: chamada por decideLastPart em TODA janela — dentro do limiar a
// espera vale sem gate de filho; além do limiar (quiet > IDLE_MS) o gate do
// ciclo 3 (livingChildGate → hasLivingChild com critérios a/b/c do R3) decide
// se a espera sobrevive; órfãs (D1) nunca esperam em nenhuma janela.
function detectEsperando(db, info, sessionId) {
  try {
    if (isTruncatedPart(info)) return null;
    const taskRow = findRunningTaskRow(db, sessionId);
    if (!taskRow) return null;
    if (lastMessageFinish(db, sessionId) === 'length') return null; // truncamento (finish:'length') ganha
    let task = null;
    try {
      task = JSON.parse(taskRow.data);
    } catch {
      task = null;
    }
    if (!task) return null;
    // D1: órfã não resolvível ⇒ nunca esperando (o card segue a análise própria).
    if (isOrphanRunningTask(db, task, sessionId)) return null;
    // R3: a proteção vale enquanto a idade do part task ≤ teto (30 min).
    const taskAge = Date.now() - Number(taskRow.t);
    if (!(taskAge <= STUCK_MS_TASK)) return null;
    return resolveWaitingFor(db, task, sessionId);
  } catch {
    return null;
  }
}

// Aplica 'esperando' sobre o estado já calculado: a string de task mantém a
// montagem atual (Produto §3.3 — a decisão de espera vem da detecção, não do
// último part); só o status muda e waitingFor entra apenas quando resolvido
// (contrato §0: campo presente somente quando há nome).
// Mantida exportada sem alteração (testes isolados da demanda status_esperando,
// bloco module.exports): a tabela unificada da demanda status_precisao
// (decideLastPart) incorpora a mesma lógica — detectEsperando + overlay — com o
// gate do ciclo 3 além do limiar (livingChildGate).
function applyWaiting(db, info, sessionId, current) {
  const waitingFor = detectEsperando(db, info, sessionId);
  if (waitingFor === null) return current;
  const next = { status: 'esperando', task: current.task };
  if (waitingFor) next.waitingFor = waitingFor;
  return next;
}

// ---------- insights (raciocínio + tokens + feed de conversa) ----------
const INSIGHT_MAX_THINKING = 600; // INALTERADO (contrato drawer-desc)
// Demanda drawer_chat — janela unificada (contrato TL D2): feed steps+events
// retém INSIGHT_WINDOW entradas; a entrada task é SEMPRE preservada (ocupa 1
// slot; as demais preenchem as INSIGHT_WINDOW-1 mais recentes). O SELECT de
// mensagens cobre ambos os papéis com margem (INSIGHT_MSG_FETCH) porque msg
// user sem parts text é omitida (spec §4.5) e poderia ocupar slot da janela.
const INSIGHT_WINDOW = 14;
const INSIGHT_MSG_FETCH = 16;
const INSIGHT_MAX_TEXT = 800; // steps[].text E events[kind='user'].text (spec §2)
const INSIGHT_MAX_TASK_TEXT = 1200; // events[kind='task'].text (spec §2/§4.3)
const INSIGHT_MAX_FROM = 120; // events[kind='task'].from — nome de quem atribuiu
// Fallback §4.2: pai presente mas irresolvível (sessão sumida/agent vazio/erro
// de leitura) — a entrada da tarefa CONTINUA exibida ("quem" degrada, "o quê"
// e "quando" não dependem disso).
const ORIGIN_UNKNOWN = 'origem desconhecida';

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

// ---------- feed de conversa (demanda drawer_chat, spec §4.2/§4.3) ----------
// Memoização da resolução do evento `task` (rework ciclo 1 — desempenho, critério
// 16): a resolução (§4.2/§4.3) é IMUTÁVEL após o commit da mensagem — callID,
// prompt/description da part task do pai, origin, from (agent do pai) e ts de
// spawn (time_created da filha) não mudam depois. Medido no DB real: a query da
// part task do pai custa ~73 ms/execução varrendo as ~5176 parts da sessão pai
// (a mais pesada) × cards de subagente POR TICK (+151% no tick vs baseline) — a
// cláusula de cache incremental da spec §5 ("extrair sem degradar o tick") é
// exatamente este caso. Map chaveado pelo id da sessão de exibição → evento
// resolvido completo OU null (sem task) — null também cacheado (medido: parts
// task em running/pending JÁ trazem state.metadata.sessionId — 1/1 no DB real —
// e 0/44 filhas ficam sem resolução; o cache não congela janela transitória).
// Sem TTL/invalidação (imutável); cap FIFO simples para uso de memória trivial.
// SOMENTE o evento task é memoizado — as queries mutáveis (steps/text, msgs
// user do global, tokens, status, stats) continuam por tick. Shape/regras
// visíveis inalterados (comportamento idêntico, só custo).
const TASK_CACHE_MAX = 200;
const taskEventCache = new Map(); // sessionId de exibição -> evento task | null

function rememberTaskEvent(sessionId, ev) {
  taskEventCache.set(sessionId, ev);
  // Cap FIFO: Map preserva ordem de inserção — remove as mais antigas além do cap.
  while (taskEventCache.size > TASK_CACHE_MAX) {
    const oldest = taskEventCache.keys().next().value;
    taskEventCache.delete(oldest);
  }
}

// Concatena as parts `text` de uma mensagem (join '\n\n') e devolve o resultado
// trimado — '' quando não há part text com conteúdo não-whitespace. Usado em
// steps[].text (parts text da própria mensagem assistant) e no fallback da
// descrição da tarefa (1ª msg user da filha). O clamp por campo é do chamador.
function textPartsOf(raws) {
  let out = '';
  for (const raw of raws || []) {
    let d;
    try {
      d = JSON.parse(raw);
    } catch {
      continue;
    }
    if (d && d.type === 'text' && typeof d.text === 'string') out += (out ? '\n\n' : '') + d.text;
  }
  return out.trim();
}

// §4.2 — quem atribuiu a tarefa: agente da sessão pai → nome de exibição.
// parent.agent ∈ GLOBAL_ORIGIN_AGENTS (build/plan/tech-lead) ⇒ 'Tech Lead'
// (no site essas sessões ficam atrás do card Tech Lead — é o nome que o
// usuário vê; medido no DB real: 40/40 filhas têm pai build). Senão
// nameFor(agenteDoPai) (ex.: front-end → 'Front-end'). Irrecuperável (linha
// do pai ausente, agent vazio ou erro de leitura) ⇒ ORIGIN_UNKNOWN.
// Consulta read-only extra — roda SOMENTE quando há parent_id (gate).
function resolveTaskFrom(db, parentId) {
  let from = ORIGIN_UNKNOWN;
  try {
    const row = db.prepare('SELECT agent FROM session WHERE id = ?').get(parentId);
    const agent = row && typeof row.agent === 'string' ? row.agent.trim() : '';
    if (agent) from = GLOBAL_ORIGIN_AGENTS.includes(agent) ? 'Tech Lead' : nameFor(agent);
  } catch {
    // erro de leitura no meio da resolução — cai no fallback
  }
  return String(from).slice(0, INSIGHT_MAX_FROM);
}

// §4.3 (1) — part `task` DO PAI que originou a sessão de exibição: a mais
// recente cuja state.metadata.sessionId == id da sessão filha (mesma cadeia
// canônica do §2b/§1.2 do bridge; medido 40/40 no DB real). Aceita o shape
// alternativo tool.name='task' (mesma detecção canônica de findRunningTaskRow).
// null quando nada resolve (o chamador cai no fallback §4.3 (2)).
function findSpawningTaskPart(db, parentId, childId) {
  try {
    const rows = db
      .prepare(
        `SELECT data FROM part
         WHERE session_id = ?
           AND json_extract(data, '$.type') = 'tool'
           AND (json_extract(data, '$.tool') = 'task' OR json_extract(data, '$.tool.name') = 'task')
         ORDER BY time_created DESC, id DESC`
      )
      .all(parentId);
    for (const row of rows) {
      let d;
      try {
        d = JSON.parse(row.data);
      } catch {
        continue;
      }
      const st = d && d.state;
      const msid = st && st.metadata && typeof st.metadata.sessionId === 'string' ? st.metadata.sessionId.trim() : '';
      if (msid && msid === childId) return d;
    }
  } catch {
    // erro de leitura — sem part task neste tick (o próximo tenta de novo)
  }
  return null;
}

// §4.3 — descrição da tarefa a partir da part task do pai: state.input.prompt,
// fallback state.input.description (ambos observados no DB real — prompt
// completo + description curta). '' quando nenhum dos dois tem conteúdo.
function taskInputText(taskData) {
  const st = taskData && taskData.state;
  const inp = st && st.input && typeof st.input === 'object' ? st.input : {};
  const prompt = typeof inp.prompt === 'string' && inp.prompt.trim() ? inp.prompt : '';
  if (prompt) return prompt;
  return typeof inp.description === 'string' ? inp.description : '';
}

// §4.3 (2) — fallback da descrição: 1ª mensagem user DA PRÓPRIA sessão de
// exibição (parts text concatenadas). Query extra condicionada: só roda
// quando a part task do pai NÃO resolveu (não observado no DB real — medido
// 40/40 resolvem; puramente defensivo, spec §5). '' sem mensagem/texto.
function firstUserTextOf(db, sessionId) {
  try {
    const m = db
      .prepare(
        `SELECT id FROM message
         WHERE session_id = ? AND json_extract(data, '$.role') = 'user'
         ORDER BY time_created ASC, id ASC LIMIT 1`
      )
      .get(sessionId);
    if (!m) return '';
    const parts = db.prepare('SELECT data FROM part WHERE message_id = ? ORDER BY time_created ASC, id ASC').all(m.id);
    return textPartsOf(parts.map((p) => p.data));
  } catch {
    return '';
  }
}

// Ordem do feed unificado (contrato D2): ASC por ts (comparação de string —
// ts ISO ordena cronologicamente); empate de ts ⇒ evento ANTES do step
// (determinística); empates mesmo tipo preservam a ordem de chegada (sort estável).
function feedOrderCmp(a, b) {
  const c = String(a.entry.ts).localeCompare(String(b.entry.ts));
  if (c !== 0) return c;
  if (a.kind === b.kind) return 0;
  return a.kind === 'event' ? -1 : 1;
}

// Constrói o campo `insights` de uma sessão: totais da linha da sessão + feed
// de conversa (demanda drawer_chat). Steps = mensagens assistant mais recentes
// (shape atual + campo opcional `text`); events (opcional, ASC por ts) =
// entrada `task` (quando a sessão de exibição tem parent_id — gate pela coluna
// já presente no SELECT da sessão, zero queries no gate) + mensagens user
// (SOMENTE fonte global — opts.userEvents; spec §4.5: em cards de subagente a
// única msg user é o próprio prompt de delegação, já representado pela task).
// Janela unificada (contrato D2): merge steps+events ASC por ts, retém
// INSIGHT_WINDOW entradas; task SEMPRE preservada (1 slot + as INSIGHT_WINDOW-1
// mais recentes). Consequência aceita e documentada (D2): no card global a
// janela de steps pode ter <12 blocos quando o usuário tem turns recentes.
// opts.userEvents: true apenas para src.kind === 'global' (chamado em tick()).
// Erros de leitura seguem o padrão do bridge: catch ⇒ campo ausente neste
// tick, o próximo tenta de novo.
function buildInsights(db, sessionId, opts) {
  const userEvents = !!(opts && opts.userEvents);
  // parent_id + time_created entram no SELECT já existente (colunas da própria
  // linha da sessão — zero queries extras; spec §5 / §2b).
  const s = db
    .prepare(
      `SELECT title, agent, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, cost, parent_id, time_created
       FROM session WHERE id = ?`
    )
    .get(sessionId);
  if (!s) return null;

  // Janela unificada (contrato D2): ambos os papéis, LIMIT INSIGHT_MSG_FETCH
  // DESC (margem — msg user sem parts text é omitida da saída e poderia
  // ocupar um slot da janela de 14).
  const msgs = db
    .prepare(
      `SELECT id, time_created, data FROM message
       WHERE session_id = ? AND json_extract(data, '$.role') IN ('assistant', 'user')
       ORDER BY time_created DESC, id DESC LIMIT ?`
    )
    .all(sessionId, INSIGHT_MSG_FETCH);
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
  const events = [];
  for (const m of msgs) {
    let md = null;
    try {
      md = JSON.parse(m.data);
    } catch {
      md = null; // data ilegível — role desconhecido; só tokens zerados abaixo se assistant
    }
    const role = md && typeof md.role === 'string' ? md.role : '';
    if (role === 'user') {
      // kind:'user' — SOMENTE fonte global (userEvents). Msg user sem parts
      // text não-vazias (ex.: só compaction) ⇒ entrada omitida (spec §4.5).
      if (!userEvents) continue;
      const utext = textPartsOf(byMsg.get(m.id)).slice(0, INSIGHT_MAX_TEXT);
      if (!utext) continue;
      events.push({ kind: 'user', id: m.id, ts: isoFromMs(m.time_created), text: utext });
      continue;
    }
    // role === 'assistant' (ou role ausente/ilegível — mantém o comportamento
    // antigo: a mensagem entra como step com tokens zerados).
    let thinking = '';
    let hasFinish = false;
    const toolRaw = [];
    const textRaw = [];
    for (const raw of byMsg.get(m.id) || []) {
      let d;
      try {
        d = JSON.parse(raw);
      } catch {
        continue;
      }
      if (d.type === 'reasoning' && typeof d.text === 'string') thinking += d.text;
      else if (d.type === 'text' && typeof d.text === 'string') textRaw.push(d.text);
      else if (d.type === 'tool') toolRaw.push(d);
      else if (d.type === 'step-finish') hasFinish = true;
    }
    let mt = { input: 0, output: 0, reasoning: 0 };
    if (md) {
      const t = md.tokens || {};
      mt = { input: num(t.input), output: num(t.output), reasoning: num(t.reasoning) };
    }
    // text da resposta (spec §4/§3): concat das parts text com '\n\n', clamp
    // INSIGHT_MAX_TEXT; '' / ausente quando a mensagem não tem part text com
    // conteúdo não-whitespace (contrato: retrocompat — FE omite o bloco).
    const stext = textRaw.join('\n\n').trim();
    const step = {
      id: m.id,
      ts: isoFromMs(m.time_created),
      thinking: thinking.slice(0, INSIGHT_MAX_THINKING),
      tools: toolRaw.map((d) => ({ name: toolNameOf(d), status: toolStatusOf(d, hasFinish) })),
      tokens: mt,
    };
    if (stext) step.text = stext.slice(0, INSIGHT_MAX_TEXT);
    steps.push(step);
  }

  // kind:'task' — gate por session.parent_id (coluna do SELECT da sessão;
  // zero queries no gate). ts = time_created da sessão de exibição (spawn);
  // id = task:<callID> da part task do pai (fallback task:<sessionId>);
  // from/text/origin pela cadeia §4.2/§4.3 (helpers acima).
  // Memoizado por sessão de exibição (taskEventCache — bloco acima): dados
  // imutáveis ⇒ resolve uma única vez; acerto ⇒ zero queries da cadeia
  // (§4.2/§4.3). "Sem task" = gate do parent_id (zero queries, nada a
  // memoizar); o get tolera null defensivo. Queries mutáveis (msgs/steps/
  // tokens/user-event) NÃO passam pelo cache — continuam por tick.
  const parentId = typeof s.parent_id === 'string' ? s.parent_id.trim() : '';
  if (parentId) {
    let ev;
    if (taskEventCache.has(sessionId)) {
      ev = taskEventCache.get(sessionId);
    } else {
      const taskPart = findSpawningTaskPart(db, parentId, sessionId);
      let text = '';
      let origin = '';
      if (taskPart) {
        text = taskInputText(taskPart); // input.prompt, fallback input.description
        if (text.trim()) origin = 'delegacao';
      }
      if (!origin) {
        // Fallback §4.3 (2) — query condicionada: só quando a part task do pai
        // não resolveu (não observado no DB real; 40/40 resolvem).
        text = firstUserTextOf(db, sessionId);
        if (text.trim()) origin = 'inicio';
      }
      const callID = taskPart && typeof taskPart.callID === 'string' ? taskPart.callID.trim() : '';
      ev = {
        kind: 'task',
        id: callID ? 'task:' + callID : 'task:' + sessionId,
        ts: isoFromMs(s.time_created),
        from: resolveTaskFrom(db, parentId),
      };
      // origin só quando há descrição de procedência (delegacao/inicio); sem
      // descrição resolvível text='' e origin omitido (a entrada permanece —
      // rótulo "Tarefa recebida de <from>" sem bloco de texto, spec §4.3/§6).
      if (origin) ev.origin = origin;
      ev.text = text.trim().slice(0, INSIGHT_MAX_TASK_TEXT);
      rememberTaskEvent(sessionId, ev);
    }
    if (ev) events.push(ev);
  }

  // Janela unificada: merge ASC por ts (feedOrderCmp); task sempre preservada
  // — ocupa 1 slot, as demais preenchem as INSIGHT_WINDOW-1 mais recentes
  // (spec §4.4: sem a regra a tarefa sumiria do feed nas sessões ocupadas —
  // medido p90 59 msgs assistant/sessão).
  const merged = [];
  for (const st of steps) merged.push({ kind: 'step', entry: st });
  for (const ev of events) merged.push({ kind: 'event', entry: ev });
  merged.sort(feedOrderCmp);
  let kept = merged;
  if (merged.length > INSIGHT_WINDOW) {
    const taskEntry = merged.find((x) => x.kind === 'event' && x.entry.kind === 'task');
    const rest = taskEntry ? merged.filter((x) => x !== taskEntry) : merged;
    const recent = rest.slice(Math.max(0, rest.length - (taskEntry ? INSIGHT_WINDOW - 1 : INSIGHT_WINDOW)));
    kept = taskEntry ? recent.concat([taskEntry]) : recent;
    kept.sort(feedOrderCmp); // task volta à posição cronológica (#1 estrutural)
  }
  const keptSteps = [];
  const keptEvents = [];
  for (const x of kept) (x.kind === 'step' ? keptSteps : keptEvents).push(x.entry);

  const input = num(s.tokens_input);
  const output = num(s.tokens_output);
  const reasoning = num(s.tokens_reasoning);
  const insights = {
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
    steps: keptSteps,
  };
  // events: campo opcional — presente somente quando há entradas (ASC por
  // ts). Payload antigo (sem events/text) renderiza exatamente como hoje.
  if (keptEvents.length) insights.events = keptEvents;
  return insights;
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

// ---------- dual-read por agente (demanda chat-agentes §1) ----------
// Timestamp mais recente de atividade do agente num DB (sessão OU qualquer
// part das sessões dele). Sem sessão/atividade ou em erro => -1 (perde de
// qualquer fonte real; empate mantém o DB principal — espelho TUI/esteira).
function latestActivity(db, agentId) {
  try {
    const row = db
      .prepare(
        `SELECT MAX(t) AS t FROM (
           SELECT time_updated AS t FROM session WHERE agent = ?
           UNION ALL
           SELECT p.time_updated AS t FROM part p JOIN session s ON s.id = p.session_id WHERE s.agent = ?
         )`
      )
      .get(agentId, agentId);
    const t = row && row.t !== null && row.t !== undefined ? Number(row.t) : NaN;
    return Number.isFinite(t) ? t : -1;
  } catch {
    return -1;
  }
}

// Escolhe a fonte do card byAgent: DB com atividade mais recente vence.
// Sem siteDb => comportamento IDÊNTICO ao anterior (só DB principal).
// Sem mainDb (degradação §5 - máquina nova): só o DB do site; sem nenhum dos
// dois => res null (nenhum card a publicar neste tick - o tick já ter saído).
// statusMap (R-REC): mapa vivo {sid: entry} do serve, threadado para o
// agentState da fonte VENCEDORA — OPCIONAL (undefined ⇒ reconciliação off;
// contrato §5 retrocompat — assinatura legada de 3 args intacta).
function pickByAgent(mainDb, siteDb, agentId, statusMap) {
  if (!mainDb) return siteDb ? { db: siteDb, res: agentState(siteDb, agentId, statusMap) } : { db: null, res: null };
  if (!siteDb) return { db: mainDb, res: agentState(mainDb, agentId, statusMap) };
  const tMain = latestActivity(mainDb, agentId);
  const tSite = latestActivity(siteDb, agentId);
  if (tSite > tMain) return { db: siteDb, res: agentState(siteDb, agentId, statusMap) };
  return { db: mainDb, res: agentState(mainDb, agentId, statusMap) };
}

// União de stats por agente (§1): sessionCount SOMA os dois DBs; peakTokens é
// o MÁXIMO (null quando ambos sem mensagem com tokens). Erro no DB principal
// => null (sem stats no tick — semântica original preservada); site ausente/
// com erro => stats só do principal.
function mergeAgentStats(a, b) {
  if (!a) return null;
  if (!b) return a;
  return {
    sessionCount: (a.sessionCount || 0) + (b.sessionCount || 0),
    peakTokens:
      a.peakTokens === null || a.peakTokens === undefined
        ? b.peakTokens === null || b.peakTokens === undefined
          ? null
          : b.peakTokens
        : b.peakTokens === null || b.peakTokens === undefined
          ? a.peakTokens
          : Math.max(a.peakTokens, b.peakTokens),
    outputCap: a.outputCap,
  };
}

// Retorna { state, sessionId } — state pode ser null (sem nada a publicar);
// sessionId identifica a sessão de origem para extração de insights.
// R1 (demanda status_precisao): os ramos do global (ativo E morto) espelham a
// MESMA tabela unificada (decideLastPart) — incluindo o sinal
// lastMessageFinish='length' (hoje checado só pelo agentState) e a checagem de
// terminal no ramo ativo (post-turno ⇒ done, nunca 'working' falso nos 120 s).
// Montagem global (spec §4/R4): '<detail> — sessão "<título>"'; a string de
// idle do ramo morto ('Sessão ociosa — aguardando comandos') permanece para o
// caso limbo (tool completed além do limiar — precedência 5).
// statusMap (R-REC): mapa vivo {sid: entry} do serve — OPCIONAL (undefined ⇒
// reconciliação morta por construção; contrato §5 retrocompat).
function globalState(db, statusMap) {
  const ph = GLOBAL_ORIGIN_AGENTS.map(() => '?').join(', ');
  const live = db
    .prepare(`SELECT id FROM session WHERE agent IN (${ph}) ORDER BY time_updated DESC LIMIT 1`)
    .get(...GLOBAL_ORIGIN_AGENTS);
  if (!live) return null;
  // Tiebreaker canônico R-REC (handoff §4.1 R-REC1(i) — ORDER BY time_updated
  // DESC, id DESC): empate de time_updated não pode deixar ambíguo qual é o
  // último part da sessão de exibição (p.id qualificado — a query tem JOIN com
  // session, que também tem coluna id). A query da SESSÃO de exibição
  // permanece INTACTA (o contrato congelou apenas a do part).
  const row = db
    .prepare(
      'SELECT p.time_updated AS t, p.data AS d, s.title AS title FROM part p LEFT JOIN session s ON s.id = p.session_id WHERE p.session_id = ? ORDER BY p.time_updated DESC, p.id DESC LIMIT 1'
    )
    .get(live.id);
  if (!row) return { state: null, sessionId: live.id };
  const title = row.title ? ' — sessão "' + row.title + '"' : '';
  const state = decideLastPart(db, {
    sessionId: live.id,
    raw: row.d,
    quiet: Date.now() - row.t,
    info: partInfo(row.d),
    map: statusMap,
    fmt: {
      trunc: 'Sessão truncada — teto de output atingido',
      errR5: (detail) => detail + title,
      errR4: (detail) => detail + title,
      rec: (detail) => detail + title,
      work: (detail) => detail + title,
      done: (detail) => detail + title,
      idle: 'Sessão ociosa — aguardando comandos',
    },
  });
  return { state, sessionId: live.id };
}

// Cards byAgent: mesma tabela unificada (decideLastPart) — as três janelas de
// hoje colapsam numa decisão só (truncated > error R5/R4 > esperando com gate
// do ciclo 3 além do limiar > thinking/working R2 > done/idle). Montagem
// byAgent (spec §4/R4): 'Sessão "<título>" — <detail>'; done/idle mantêm as
// strings atuais ('concluída'/'encerrada'). Divergências assumidas (registro
// no handoff BE): ramo 1 (≤10 s) passa a publicar done para último part
// terminal (espelho da tabela — R1) e o sinal lastMessageFinish='length'
// passa a valer também nessa janela.
// statusMap (R-REC): mapa vivo {sid: entry} do serve — OPCIONAL (undefined ⇒
// reconciliação morta por construção; contrato §5 retrocompat); threadado por
// pickByAgent a partir de tick().
function agentState(db, agentId, statusMap) {
  const s = db
    .prepare('SELECT id, title, time_updated FROM session WHERE agent = ? ORDER BY time_updated DESC LIMIT 1')
    .get(agentId);
  if (!s) return { state: { status: 'idle', task: 'Subagente ainda não executado' }, sessionId: null };
  // Tiebreaker canônico R-REC (handoff §4.1 R-REC1(i) — ORDER BY time_updated
  // DESC, id DESC; coluna id do schema part). Query da SESSÃO INTACTA.
  const p = db
    .prepare('SELECT time_updated AS t, data AS d FROM part WHERE session_id = ? ORDER BY time_updated DESC, id DESC LIMIT 1')
    .get(s.id);
  if (!p) return { state: { status: 'idle', task: 'Sessão "' + (s.title || agentId) + '" registrada, sem atividade' }, sessionId: s.id };
  const title = 'Sessão "' + (s.title || agentId) + '"';
  const state = decideLastPart(db, {
    sessionId: s.id,
    raw: p.d,
    quiet: Date.now() - p.t,
    info: partInfo(p.d),
    map: statusMap,
    fmt: {
      trunc: title + ' truncada — teto de output atingido',
      errR5: (detail) => title + ' — ' + detail,
      errR4: (detail) => title + ' — ' + detail,
      rec: (detail) => title + ' — ' + detail,
      work: (detail) => title + ' — ' + detail,
      done: () => title + ' concluída',
      idle: title + ' encerrada',
    },
  });
  return { state, sessionId: s.id };
}

const cache = new Map();

// Assinatura dos insights: muda quando há atividade real (novo step, tokens
// novos ou evento novo — spec §4.6 / contrato drawer_chat): último step id |
// total de tokens | ids dos events (join ','). Cobre: novo step (id novo),
// novos tokens, entrada de tarefa surgindo (id estável task:<callID>) e nova
// msg do usuário (id = messageId). Conteúdo estável (ids + tokens invariants)
// ⇒ chave igual ⇒ zero PATCH supérfluo. statsSig / waitingFor na chave geral
// do push() ficam INTACTOS (fora desta função).
function insightsSig(insights) {
  if (!insights) return '';
  const last = insights.steps.length ? insights.steps[insights.steps.length - 1].id : '';
  const evIds = Array.isArray(insights.events) ? insights.events.map((e) => e.id).join(',') : '';
  return last + '|' + insights.tokens.total + '|' + evIds;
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
  // A chave de mudança inclui waitingFor (contrato status_esperando / critério
  // 16 do QA): sem isso, esperando Front-end -> esperando QA — com
  // status/task estáveis e iguais — nunca seria enviado (lição da demanda
  // anterior: stats fora da chave causava PATCH supérfluo/faltante).
  const key = state.status + '|' + state.task + '|' + String(state.waitingFor || '') + '|' + insightsSig(insights) + '|' + statsSig(stats);
  if (cache.get(name) === key) return;
  cache.set(name, key);
  try {
    const res = await fetch(API + '/api/agents');
    const agents = await res.json();
    const agent = agents.find((a) => a.name === name);
    // R6 (demanda status_precisao, S4): agente inexistente no GET ⇒ rollback
    // da chave — nunca segurar status sem cartão correspondente; o próximo
    // tick com estado válido volta a publicar (critério 18). O catch abaixo
    // já faz o mesmo em erro de fetch/PATCH — manter.
    if (!agent) {
      cache.delete(name);
      return;
    }
    const body = { status: state.status, task: state.task };
    // waitingFor só existe quando o estado é 'esperando' com nome resolvido
    // (applyWaiting omitiu nos demais casos) — retrocompat garantida.
    if (state.waitingFor) body.waitingFor = state.waitingFor;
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
  // Degradação graciosa (demanda portabilidade-instancia, contrato §5): o DB
  // principal (constante DB - resolvida por OPENCODE_MAIN_DB/homedir, ver topo
  // do arquivo) pode NÃO existir em máquina nova => db=null e o tick roda SÓ
  // com o DB do site (cards byAgent); o card 'global' (R1) degrada para byAgent
  // no DB do site (desacoplamento do opencode global, 2026-12-23). Sem nenhuma
  // das fontes => return silencioso (mesma postura do código anterior em erro
  // de abertura do DB - nunca crash no loop).
  let db = null;
  try {
    db = new DatabaseSync(DB, { readOnly: true });
  } catch {
    db = null;
  }
  // Dual-read (demanda chat-agentes §1): o DB do site só abre quando o arquivo
  // existe; ilegível => degradação silenciosa (só o principal). Abrir/fechar
  // por tick mantém o loop em ~3 s (custo medido no handoff do BE).
  let siteDb = null;
  try {
    if (fs.existsSync(SITE_DB)) siteDb = new DatabaseSync(SITE_DB, { readOnly: true });
  } catch {
    siteDb = null;
  }
  if (!db && !siteDb) return;
  // R-REC (contrato §3): o mapa vivo {sid: entry} é buscado UMA vez por tick
  // (fetchServeStatusMap nunca lança — falha ⇒ null ⇒ reconciliação não roda
  // neste tick, R-REC4/§2.6) e é threadado via pickByAgent/globalState para os
  // dois paths de decisão. O tick() imediato do startup (bloco require.main
  // abaixo) + o ciclo LOOP_MS dão o boot sweep de graça (R-REC9 — convergência
  // em < 1 tick após o serve subir, sem intervenção manual).
  const statusMap = await fetchServeStatusMap();
  try {
    const sources = buildSources();
    for (const src of sources) {
      let dbUse = db;
      let res;
      // Desacoplamento do opencode global (2026-12-23): sem DB principal o
      // card primary (TL) degrada para byAgent no DB do site — espelha SÓ a
      // atividade do drawer (antes ficava congelado no último valor).
      const kind = (!db && src.kind === 'global') ? 'byAgent' : src.kind;
      if (kind === 'byAgent') {
        const picked = pickByAgent(db, siteDb, src.agent, statusMap);
        dbUse = picked.db;
        res = picked.res;
      } else {
        // R1: fonte global espelha o DB principal (GLOBAL_ORIGIN_AGENTS).
        res = globalState(db, statusMap);
      }
      if (!res) continue;
      // userEvents somente para fonte global (spec §4.5 — cards de subagente
      // nunca trazem entradas "Você"; a única msg user da filha é o prompt de
      // delegação, já representado pela entrada task).
      const insights = res.state && res.sessionId ? buildInsights(dbUse, res.sessionId, { userEvents: kind === 'global' }) : null;
      // Stats: união com o DB do site quando ele existe (soma de sessões +
      // pico máximo); sem ele, idêntico ao comportamento anterior. A
      // semântica de mergeAgentStats é INTACTA em todos os caminhos antigos;
      // a degradação §5 (db principal ausente por completo) fica isolada no
      // ramo !db && siteDb: stats só do site.
      let stats;
      if (kind === 'byAgent') {
        if (!db && siteDb) {
          stats = buildAgentStats(siteDb, originAgentsOf(src));
        } else {
          stats = siteDb
            ? mergeAgentStats(buildAgentStats(db, originAgentsOf(src)), buildAgentStats(siteDb, originAgentsOf(src)))
            : buildAgentStats(db, originAgentsOf(src));
        }
      } else {
        stats = db ? buildAgentStats(db, originAgentsOf(src)) : null;
      }
      await push(src.site, res.state, insights, stats);
    }
  } finally {
    if (db) db.close();
    if (siteDb) {
      try {
        siteDb.close();
      } catch {
        /* ignorado */
      }
    }
  }
}

// Só inicia o loop de poll quando executado diretamente (node bridge.js).
// Ao ser importado (ex.: testes/dumps isolados), apenas expõe as funções.
if (require.main === module) {
  console.log('bridge v2 iniciado — mapeando agentes reais:', buildSources().map((s) => s.site + '=' + (s.kind === 'global' ? 'global' : s.agent)).join(', '));
  tick();
  setInterval(tick, LOOP_MS);
}

module.exports = {
  buildInsights,
  globalState,
  agentState,
  tick,
  push,
  buildSources,
  buildAgentStats,
  originAgentsOf,
  statsSig,
  // demanda status_esperando (testáveis isoladamente — ver tests/ da demanda):
  findRunningTask,
  resolveWaitingFor,
  detectEsperando,
  applyWaiting,
  isLastPartInFinalizedMessage,
  // ciclo 3 (limiar x filho vivo):
  findLivingChildSession,
  childLastActivity,
  hasLivingChild,
  // Demanda drawer_chat (testáveis isoladamente — feed de conversa):
  insightsSig,
  feedOrderCmp,
  textPartsOf,
  resolveTaskFrom,
  findSpawningTaskPart,
  taskInputText,
  firstUserTextOf,
  // rework ciclo 1 (memoização do evento task — ver bloco do cache):
  taskEventCache,
  rememberTaskEvent,
  TASK_CACHE_MAX,
  // demanda chat-agentes (dual-read do DB do site — testáveis isoladamente):
  latestActivity,
  pickByAgent,
  mergeAgentStats,
  // demanda reconciliacao-estado-orfao (reconciliação de órfã — testáveis
  // isoladamente; constantes leem env no load do módulo — re-require com env
  // alterado refaz a config, padrão do harness de decisão):
  fetchServeStatusMap,
  isBusyOrRetry,
  isReconcileEligiblePart,
  RECONCILED_DETAIL,
  ZOMBIE_GRACE_MS,
  SERVE_STATUS_URL,
  DB,
  SITE_DB,
};