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
module.exports = { scanDefs, nameFor, emojiFor, readAgentFile, readAgentRaw, frontmatterRaw };