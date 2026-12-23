'use strict';

// Definições de agentes do opencode (arquivos *.md no diretório de agents
// resolvido — instância do site, config-site do repo ou perfil global do
// usuário) como fonte única de verdade para o site e o bridge. Zero
// dependências npm — só Node puro. Contract congelado pelo TL em 2026-12-20
// (spec-agentes-dinamicos.md); ordem de resolução atualizada pela demanda
// hardening-instancia (contrato §2): instância/config-site antes do global.

const fs = require('fs');
const os = require('os');
const path = require('path');

// Ordem de resolução do diretório de defs (demanda hardening-instancia):
// 1. OPENCODE_AGENTS_DIR (override — usado nos testes isolados do QA);
// 2. <SERVE_SITE_DIR | <repo>/.instance>/config/opencode/agents — dir da
//    instância criada pelo start-serve.ps1 (MESMA env do bridge.js e do
//    start-serve.ps1; resolução idêntica à do bridge.js);
// 3. <repo>/config-site/agents — fonte repo-first versionada (sem segredos);
// 4. ~/.config/opencode/agents e ~/.config/opencode/agent (singular) —
//    fallback DOCUMENTADO (perfil global do usuário): deixa de ser
//    dependência primária, usado só se 2 e 3 não existirem.
function defsDir() {
  // Dir da instância: espelha exatamente o SERVE_SITE_DIR do bridge.js.
  const instanceDir = process.env.SERVE_SITE_DIR
    ? path.resolve(process.env.SERVE_SITE_DIR)
    : path.join(__dirname, '.instance');
  const candidates = [
    process.env.OPENCODE_AGENTS_DIR,
    path.join(instanceDir, 'config', 'opencode', 'agents'),
    path.join(__dirname, 'config-site', 'agents'),
    path.join(os.homedir(), '.config', 'opencode', 'agents'),
    path.join(os.homedir(), '.config', 'opencode', 'agent'),
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isDirectory()) return c;
    } catch {
      // não existe / ilegível — tenta o próximo candidato
    }
  }
  return null;
}

// Frontmatter YAML simples entre as duas primeiras linhas `---` (regex, sem lib).
// Retorna null quando o bloco não existe (arquivo malformado — sem frontmatter).
function parseFrontmatter(text) {
  const raw = frontmatterRaw(text);
  if (!raw) return null;
  // Reusa as MESMAS linhas/limites do frontmatterRaw (regra idêntica à do
  // parser histórico: 1ª linha `---`, 2º `---` fecha; chaves single-line
  // não-indentadas `chave: valor`). Indentadas são ignoradas em silêncio.
  const fm = {};
  for (let i = 1; i < raw.end; i++) {
    const m = raw.lines[i].match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (m) fm[m[1]] = m[2];
  }
  return fm;
}

// Divisão RAW do arquivo: { fmRaw, lines, end, body } ou null se malformado.
// - fmRaw: substring do início até o FIM DA LINHA do `---` fechador (byte a
//   byte — inclui o `\r` de CRLF; NÃO re-serializa nada — TRAVA D4 da escrita
//   de md: o server.js copia este trecho VERBATIM por cima do dado novo).
// - lines/end: divisão por linha (end = índice da linha do fechador) — usado
//   pelo parseFrontmatter e pela extração VERBATIM do bloco `permissions:`.
// - body: texto após o `---` fechador (prompt efetivo; verbatim).
// Malformado (1ª linha ≠ `---` ou sem par) => null — MESMA regra do scanDefs
// (agente ausente em silêncio; nunca lança).
function frontmatterRaw(text) {
  const lines = String(text == null ? '' : text).split(/\r?\n/);
  if (!lines.length || lines[0].trim() !== '---') return null;
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) return null;
  // Offset do fim da linha do fechador no texto original: soma dos
  // comprimentos das linhas anteriores + seus EOLs reais (\r\n ou \n).
  let off = 0;
  const src = String(text == null ? '' : text);
  for (let i = 0; i < end; i++) {
    off += lines[i].length;
    const nl = src.indexOf('\n', off);
    off = nl === -1 ? src.length : nl + 1;
  }
  const lineEnd = src.indexOf('\n', off) === -1 ? src.length : src.indexOf('\n', off);
  const fmRaw = src.slice(0, lineEnd); // inclui '---' + eventual \r de CRLF
  const body = lineEnd === src.length ? '' : src.slice(src.indexOf('\n', lineEnd) + 1);
  return { fmRaw, lines, end, body };
}

function stripQuotes(v) {
  let s = String(v == null ? '' : v).trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    s = s.slice(1, -1);
  }
  return s.trim();
}

// Lista [{ id, description, mode, color }] ordenado por id.
// Arquivo ilegível/malformado é ignorado em silêncio (nunca lança).
function scanDefs() {
  const dir = defsDir();
  if (!dir) return [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const defs = [];
  for (const e of entries) {
    if (!e.isFile() || !e.name.toLowerCase().endsWith('.md')) continue;
    const id = e.name.slice(0, -3).trim();
    if (!id) continue;
    try {
      const fm = parseFrontmatter(fs.readFileSync(path.join(dir, e.name), 'utf8'));
      if (!fm) continue; // malformado (sem frontmatter) — ignora em silêncio
      defs.push({
        id,
        description: stripQuotes(fm.description),
        mode: stripQuotes(fm.mode),
        color: stripQuotes(fm.color),
      });
    } catch {
      // ilegível — ignora em silêncio
    }
  }
  defs.sort((a, b) => a.id.localeCompare(b.id));
  return defs;
}

// Overrides de exibição: casa 1:1 com os nomes dos cards no site.
// bridge.js e server.js usam a MESMA função.
const NAME_OVERRIDES = {
  'tech-lead': 'Tech Lead',
  'front-end': 'Front-end',
  'back-end': 'Back-end',
  qa: 'QA',
  devops: 'DevOps',
  produto: 'Produto',
  analista: 'Analista',
};

function nameFor(id) {
  const key = String(id == null ? '' : id).trim();
  if (NAME_OVERRIDES[key]) return NAME_OVERRIDES[key];
  // Prettify: separa por -/_, capitaliza cada palavra; palavra ≤2 letras
  // só-letters vai para MAIÚSCULA (ex.: qa -> QA).
  return key
    .split(/[-_]/)
    .filter(Boolean)
    .map((w) => (/^[a-zA-Z]{1,2}$/.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ');
}

// Emoji usado SOMENTE na criação automática de card — nunca sobrescreve
// emoji de card existente.
const EMOJIS = {
  'tech-lead': '🧭',
  'front-end': '🎨',
  'back-end': '⚙️',
  qa: '🧪',
  devops: '🚀',
  produto: '📐',
  analista: '🔎',
};

function emojiFor(id) {
  return EMOJIS[String(id == null ? '' : id).trim()] || '🤖';
}

// ---- Roster fixo (demanda orquestracao-fixa — 2026-12-23) ----
// Os 7 agentes padrão da orquestração são default HARDCODED no código: o
// sync do site (server.js syncAutoAgents, via withCanonical) garante os 7
// cards MESMO se o diretório de defs sumir/mudar (instância, config-site e
// global). Os valores espelham o frontmatter de `config-site/agents/*.md`
// (fonte versionada — quando o arquivo existe ele VENCE no merge; esta cópia
// é apenas fallback). Manutenção: ao editar os defs canônicos no config-site,
// reespelhar aqui manualmente.
const CANONICAL_DEFS = Object.freeze([
  Object.freeze({
    id: 'analista',
    description: 'Analista (Assistente Rápido) — via rápida da equipe: respostas diretas e curtas, localizar arquivos/URLs/logs, inspeções sem efeito colateral (git status, git log, git diff, buscas no código) e causas prováveis de erros; somente leitura (edição e git de escrita negados pela plataforma); demandas que exijam edição param no diagnóstico e são encaminhadas ao Tech Lead',
    mode: 'all',
    color: '#22d3ee',
  }),
  Object.freeze({
    id: 'back-end',
    description: 'Back-end integral da equipe — regras de negócio, APIs, banco de dados, segurança e performance no servidor; alinha contratos via Tech Lead',
    mode: 'all',
    color: '#a78bfa',
  }),
  Object.freeze({
    id: 'devops',
    description: 'DevOps — Git e entrega: checagem git somente leitura (sequencial, quando acionado pelo Tech Lead — nunca em paralelo ao Produto), cria a branch dedicada sob demanda do Tech Lead (antes de liberar Front-end/Back-end); após aprovação do QA liberada pelo Tech Lead revisa diff/configs, commita em Conventional Commits, faz git merge --no-ff na main, remove a branch local e limpa a pasta Temp da demanda; qualquer git push (inclusive da branch) só com autorização explícita do usuário',
    mode: 'all',
    color: '#fb923c',
  }),
  Object.freeze({
    id: 'front-end',
    description: 'Front-end integral da equipe — interface, usabilidade, responsividade, estilização e integração cliente; segue a especificação de UX do Produto quando acionado; alinha contratos de dados via Tech Lead',
    mode: 'all',
    color: '#f472b6',
  }),
  Object.freeze({
    id: 'produto',
    description: 'Produto — especificação de telas e UX: layout, hierarquia visual, estados da tela, fluxos de interação e critérios objetivamente testáveis para o QA; acionado imediatamente pelo Tech Lead em demandas relevantes de tela/UX, em modo somente leitura sobre o repositório (sem esperar branch), antes de congelar o contrato de API',
    mode: 'all',
    color: '#facc15',
  }),
  Object.freeze({
    id: 'qa',
    description: 'QA — valida a solução integrada contra 100% das premissas originais e, quando o Produto foi acionado, contra os critérios UX objetivamente testáveis dele; testa exclusivamente na mesma branch usada por Front-end/Back-end (informando o nome da branch no relatório de aprovação); reporta ao Tech Lead, que roteia o retrabalho ao responsável (máx. 3 ciclos) e, na aprovação, libera o DevOps (validação, git merge --no-ff na main e remoção da branch local)',
    mode: 'all',
    color: '#4ade80',
  }),
  Object.freeze({
    id: 'tech-lead',
    description: 'Orquestrador hub-and-spoke da equipe — ponto único de contato com o usuário e de roteamento (executivos não delegam entre si); analisa e inicia o fluxo, é o único gatilho da branch (aciona DevOps uma única vez, antes de liberar Front-end/Back-end), aciona Produto imediatamente em demandas relevantes de tela/UX (somente leitura, sem esperar branch), freezeia o contrato, Divide o trabalho, roteia retrabalho e aprovação do QA, libera o merge e consolida a entrega final; único agente que escreve fatos duráveis no Obsidian',
    mode: 'primary',
    color: '#60a5fa',
  }),
]);

// Merge do scan com o roster fixo: defs escaneadas vencem por id (o arquivo
// é a fonte mais rica — description/mode/color reais); ids canônicos ausentes
// do scan entram com o fallback hardcoded. Ordenado por id (mesma ordem do
// scanDefs). bridge.js NÃO usa (mantém scanDefs puro — o espelhamento deriva
// dos defs reais do runtime; em operação normal o Sync-Config preenche os 7
// na instância antes do spawn).
function withCanonical(defs) {
  const list = Array.isArray(defs) ? defs.filter((d) => d && d.id) : [];
  const seen = new Set(list.map((d) => String(d.id)));
  const merged = list.slice();
  for (const c of CANONICAL_DEFS) {
    if (!seen.has(c.id)) merged.push({ id: c.id, description: c.description, mode: c.mode, color: c.color });
  }
  merged.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return merged;
}

// Leitura RICA de um agente (demanda config-agentes-modelos — tela Gestão de
// Agentes). Complementa scanDefs() (que segue mínimo p/ bridge.js). Regras:
// - id deve ser base name de *.md de defsDir(); fora disto => null (nunca
//   lança — MESMA política de silêncio do scanDefs; o server.js traduz em 404
//   "rota não encontrada" p/ ids fora da whitelist do scanDefs).
// - permissions: bloco top-level `permissions:` + TODAS as linhas indentadas
//   seguintes VERBATIM (trava D4 — nunca re-serializa YAML). Ausente => [].
// - modelInFrontmatter: true se o frontmatter declara `model:` (D1-A: modelo
//   vive só no JSON da instância; se lido no md, o server avisa explicitamente).
// - prompt (corpo após o `---` fechador) e frontmatterRaw (substring byte a
//   byte até o fim da linha do fechador, inclui \r de CRLF) são usados pelo
//   server.js para escrita fiel: copia o frontmatter VERBATIM e troca só o
//   corpo (D4).
function readAgentFile(id) {
  const dir = defsDir();
  if (!dir) return null;
  const key = String(id == null ? '' : id);
  if (!key || /[\/\\\0]/.test(key)) return null; // separador/NUL no id => fora
  let text;
  try {
    text = fs.readFileSync(path.join(dir, key + '.md'), 'utf8');
  } catch {
    return null; // ausente/ilegível — silêncio
  }
  let raw;
  try {
    raw = frontmatterRaw(text);
  } catch {
    raw = null;
  }
  if (!raw) return null; // malformado — agente ausente (mesma regra do scanDefs)
  const fm = parseFrontmatter(text) || {};
  // Bloco permissions VERBATIM: linha `permissions:` + linhas indentadas
  // seguintes (^\s+\S). Linha em branco interrompe o bloco (conservador —
  // os arquivos reais do repo não têm branco dentro do bloco).
  const permissions = [];
  for (let i = 1; i < raw.end; i++) {
    const m = raw.lines[i].match(/^([A-Za-z0-9_-]+)\s*:/);
    if (m && m[1] === 'permissions') {
      permissions.push(raw.lines[i]);
      let j = i + 1;
      while (j < raw.end && /^\s+\S/.test(raw.lines[j])) {
        permissions.push(raw.lines[j]);
        j++;
      }
      break; // só o 1º bloco permissions (YAML válido não repete chave)
    }
  }
  return {
    id: key,
    file: path.join(dir, key + '.md'),
    frontmatter: fm,
    frontmatterRaw: raw.fmRaw,
    permissions,
    modelInFrontmatter: Object.prototype.hasOwnProperty.call(fm, 'model'),
    prompt: raw.body,
    rawText: text,
  };
}

// Texto cru de um agente (frontmatter+corpo, byte a byte) ou null. Usado
// pelo server.js como fonte de seeding de frontmatter quando o arquivo da
// instância ainda não existe (cadeia: alvo > config-site > defsDir).
function readAgentRaw(id) {
  const dir = defsDir();
  if (!dir) return null;
  const key = String(id == null ? '' : id);
  if (!key || /[\/\\\0]/.test(key)) return null;
  try {
    return fs.readFileSync(path.join(dir, key + '.md'), 'utf8');
  } catch {
    return null;
  }
}

// frontmatterRaw exportado p/ o server.js (bloco Configurações -> Agentes):
// escrita de md precisa copiar o frontmatter VERBATIM (TRAVA D4). bridge.js
// consome apenas scanDefs/nameFor — adição aditiva, não quebra ninguém.
// withCanonical/CANONICAL_DEFS (roster fixo — demanda orquestracao-fixa)
// também são aditivos: bridge.js segue com scanDefs puro.
module.exports = { scanDefs, withCanonical, CANONICAL_DEFS, nameFor, emojiFor, readAgentFile, readAgentRaw, frontmatterRaw };