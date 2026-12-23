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
  const lines = text.split(/\r?\n/);
  if (lines[0].trim() !== '---') return null;
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) return null;
  const fm = {};
  for (let i = 1; i < end; i++) {
    const m = lines[i].match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (m) fm[m[1]] = m[2];
  }
  return fm;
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

module.exports = { scanDefs, nameFor, emojiFor };