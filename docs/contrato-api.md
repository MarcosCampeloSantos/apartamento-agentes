# Contrato de API — Apartamento de Agentes

Contrato de integração BE/FE. Fonte: arbitragem do Tech Lead congelada em
`contrato.md` da demanda (2026-12-21). Arquivos reais da branch são a fonte
última de verdade; exceções reais são arbitradas pelo TL e registradas aqui.

## Demanda ux-status-agentes (2026-12-21)

Três melhorias: tooltips de status (FE only, sem mudança de API), ordem +
origem no drawer de raciocínio e stats por agente no card.

### 1. `agent.stats` (opcional) — stats por agente no card

Campo novo e opcional no payload de agente (POST/PATCH `​/api/agents[/:id]`,
GET e SSE `agent:update`/`agent:create` preservam quando presentes):

```json
{
  "stats": {
    "sessionCount": 12,      // inteiro >= 0 — sessões acumuladas do conjunto de origem
    "peakTokens": 8192,      // inteiro >= 0 | null — máx de tokens.output+tokens.reasoning de UMA mensagem (NULL conta 0), acumulado em todas as sessões do conjunto
    "outputCap": 8192        // inteiro — teto de saída (espelha limit.output do opencode.jsonc)
  }
}
```

- Quem calcula: bridge, a cada tick, SQL read-only. Conjunto de origem = mesmo
  mapeamento do status do card: `mode: primary` (global) →
  `session.agent IN ('build','plan','tech-lead')`; demais →
  `session.agent = defId`. Contam TODAS as sessões do conjunto, inclusive
  sub-sessões (`parent_id NOT NULL`).
- Quem envia: card auto-agente (via `PATCH /api/agents/:id` do bridge).
  Cards manuais (POST) e simulador: campo ausente.
- Detecção de mudança do bridge: a chave de cache do `push()` passa a incluir
  os 3 campos de `stats` (serialização estável) — sem isso, mudança de stats
  com status/task estáveis nunca seria enviada.
- Validação do server (`sanitizeStats`): validação leve all-or-nothing —
  inteiros >= 0; `peakTokens` inteiro >= 0 ou `null`; campo ausente ou
  malformado → o campo `stats` é descartado (campo ausente na resposta),
  sem erro 500. PATCH sem `stats` preserva o último valor válido.
- Render (FE): linha `.card-stats` abaixo do chip de status; formato pt-BR
  `4 sessões · pico 7.936/8.192`; singular/plural/0/`peakTokens: null`/
  stats ausente conforme contrato congelado §3.

### 2. `insights.originAgent` (opcional) — origem dos steps no drawer

Campo novo e opcional na raiz de `insights` (preservado por
`server.sanitizeInsights`, que antes descartava extras):

```json
{ "insights": { "originAgent": "Front-end", "...": "..." } }
```

- Bridge preenche com o mapeamento de exibição já existente
  (`nameFor(session.agent)` — ex. `build` → `Build`, `front-end` → `Front-end`).
  No card global (Tech Lead) revela a origem real da sessão exibida.
- Ausente/vazio (payload antigo, simulação): FE degrada o prefixo do bloco
  para `#N · <hh:mm:ss>`, sem erro de console.
- Ordenação/numeração (`#N`): responsabilidade do FE (ordem cronológica
  ASC, mais antigo no topo = `#1`; empate de timestamp mantém ordem da API).
  Bridge continua entregando `steps` oldest-first; nenhum campo novo.

### 3. Tooltips de status

Sem mudança de API/bridge/server (seção 1 do contrato congelado): mapa
estático `STATUS_MEANING` e `title` nativo ficam só no FE.

### Critérios de QA relevantos ao BE

- Stats batem com o DB real (medido pelo Produto): qa 12 sessões/pico 8.192,
  front-end 10/8.192, build 7/8.192, produto 6/8.192, back-end 7/7.125,
  devops 19/6.468; Tech Lead (global) = soma build+plan+tech-lead.
- Mudança só de `stats` gera PATCH (assinatura inclui os 3 campos); stats
  inalterado não gera PATCH supérfluo.
- `originAgent` preservado no sanitize (ida e volta via POST/PATCH/GET/SSE).
- `stats` malformado (tipos errados, negativo, não-inteiro, objeto não-objeto)
  → campo descartado, resposta 2xx, sem 500.

## Demanda status_esperando (2026-12-21)

Sétimo status `esperando`: o agente chamou a ferramenta Task (delegação a um
subagente) e o subagente ainda não concluiu. Fonte: arbitragem do Tech Lead
congelada em `contrato.md` da demanda (§0/§1).

### 1. `agent.waitingFor` (opcional) — nome de exibição do filho aguardado

Campo novo e opcional na raiz do agente (POST/PATCH `​/api/agents[/:id]`,
GET e SSE `agent:update`/`agent:create` preservam quando presentes):

```json
{
  "status": "esperando",
  "task": "Sessão \"Verificação de tokens por sessão\" — Executando ferramenta: task",
  "waitingFor": "Front-end"
}
```

- **Shape:** `string` — nome de exibição do filho (mapeamento `nameFor`, ex.
  `front-end` → `"Front-end"`). Nunca é id bruto nem `input.description`
  (6/24 descrições não casam o padrão "Nome: " — fonte não confiável).
- **Quando presente:** somente quando o bridge detecta `status === 'esperando'`
  E resolve o nome do filho. Sem resolução → campo **omitido** (chip só
  "esperando"); payload antigo/manual/simulador nunca o envia (retrocompat).
- **Quem calcula:** bridge, a cada tick (3 s), SQL read-only no DB do
  opencode — na sessão de exibição do card (a mesma de `globalState`/
  `agentState`).
- **Detecção (trigger):** tool part `$.type='tool'` com
  (`$.tool='task'` OU `$.tool.name='task'`) e `$.state.status='running'`,
  mais recente (`ORDER BY time_updated DESC, id DESC LIMIT 1` — D1: múltiplas
  tasks simultâneas exibem só a mais recente; 0 casos observados). Trigger é
  **somente `running`**: `pending` nunca foi observado no DB real e, se um
  dia surgir, não dispara `esperando` (limitação aceita na spec).
- **Resolução do nome do filho** (ordem do contrato §1.2):
  1. `state.metadata.sessionId` → `SELECT agent FROM session WHERE id=?` →
     `nameFor` (link canônico — a filha nasce no spawn);
  2. fallback: filha mais recente `SELECT agent FROM session WHERE
     parent_id=? ORDER BY time_created DESC LIMIT 1` → `nameFor`;
  3. fallback: `state.input.subagent_type` → `nameFor`;
  4. nada resolvido → `waitingFor` omitido.
- **Precedência** (tabela obrigatória do contrato §1):
  | Situação (sessão de exibição) | Resultado |
  |---|---|
  | `quiet > IDLE_MS` (sessão morta) | regras atuais intactas; task `running` ignorada — **exceção (ciclo 3):** se a task `running` tem **filho vivo** (atividade da filha ≤ `IDLE_MS`), `esperando` vence mesmo com o pai quiet (delegações longas); `truncated` continua ganhando |
  | task `running` + truncamento (`finish:'length'`/`reason:'length'`) na janela ativa | `truncated` (sinal terminal pré-existente ganha) |
  | task `running` + último part terminal (`text`/`step-finish`) na janela ativa, pertencente a mensagem **finalizada** no DB (`finish` registrado ou `time.completed` presente) | `done`/`idle` atuais (task residual de sessão interrompida — não ressuscita espera) |
  | task `running` + último part terminal (`text`/`step-finish`) na janela ativa, pertencente a mensagem **em andamento** (`finish` ausente/null E sem `time.completed`) | **`esperando`** — sobrepõe `working`/`thinking`/`done` (caso vivo do C6: text gravado durante o streaming após a part task; refinamento da linha 3 pelo TL, ciclo 2) |
  | task `running` (caso normal: é o último part) | **`esperando`** — sobrepõe `working`/`thinking` |
  | task `completed`/`error` | regras atuais |
  | card manual/simulador (sem defId) | nunca `esperando` (bridge só publica auto-agentes) |
- **Sinalizador de mensagem finalizada (refinamento linha 3, ciclo 2 / C6):**
  `isLastPartInFinalizedMessage` (bridge, exportada para teste) segue o
  `message_id` do último part → linha da `message`; finalizada = `finish`
  string não-vazia OU `time.completed` presente. Evidência do DB real
  (2026-12-21, read-only): mensagens assistant em andamento têm `finish`
  ausente + `time` sem `completed` (9 no DB); todas as finalizadas têm
  `time.completed` — inclusive 32 com `finish=null` (12 normais + 20 com
  `error`), por isso o sinal é um OR (finish sozinho classificaria as 32 como
  em andamento). Sem vínculo recuperável (`message_id` null/ausente, mensagem
  não encontrada) ou erro de leitura → assume finalizada (conservador =
  comportamento antigo: suprime a espera). A regra vale para as duas janelas
  ativas (janela 1 via `detectEsperando`; ramo terminal da janela 2 passa a
  consultar `applyWaiting` — mensagem finalizada mantém `done`).
- **Limiar × filho vivo (refinamento linha 1, ciclo 3):** o limiar
  `IDLE_MS` não suprime `esperando` quando a task `running` tem **filho
  vivo**: sessão filha resolvida pela mesma cadeia do §1.2
  (`metadata.sessionId` → fallback filha mais recente `parent_id`;
  `subagent_type` não identifica sessão) com atividade recente — último
  `time_updated` de partes **ou** mensagens da filha ≤ `BRIDGE_IDLE_SECONDS`
  (mesmo limiar configurável; `childLastActivity` faz um `UNION ALL` +
  `MAX` read-only; consulta extra só quando há task `running` no tick).
  Filho morto/ausente/sem atividade → linha 1 aplicada como hoje (órfãs
  voltam a `idle`; espera permanente fica limitada à janela do limiar).
  Vale para os dois ramos de limiar (`agentState` ramo 3 e `globalState`
  ramo morto); task string = montagem do último part (detail + título),
  como nos ramos ativos. Decisão TL registrada em `contrato.md` §2b.
- **Task do estado:** montagem atual mantida (a decisão de espera vem da
  detecção, não do último part); `insights`/`stats` inalterados.
- **Chave de mudança do `push()`:** inclui `String(agentState.waitingFor ||
  '')` — sem isso, esperando Front-end → esperando QA (status/task estáveis)
  nunca seria enviado (critério 16 do QA).
- **Latência aceita:** transições para/de `esperando` podem levar ~3 s
  (LOOP_MS do poll) + ~1 s SSE; QA não reprova atraso ≤ ~7 s. Fim da espera:
  part vira `completed`/`error` → tick seguinte publica o status normal.
- **Validação do server (`normalizeAgent`):** preserva `waitingFor` quando
  string não-vazia após trim; malformado (número/objeto/null/vazio) → campo
  **descartado**, resposta **2xx**, sem 500 (mesmo padrão all-or-nothing de
  `sanitizeStats`). PATCH sem o campo preserva o valor anterior (merge
  `{...agent, ...body}` existente) — o FE usa a guarda `status==='esperando'`
  contra "nome zumbi".
- **Whitelist:** `'esperando'` entra em `VALID_STATUS` do server (antes,
  PATCH com o status novo responderia 400). Status fora da whitelist continua
  400.

## Demanda status_precisao (2026-12-21)

Nota: o bridge passa a emitir `status: "error"` — último part não-terminal além do teto de atividade (R4 "Travado — …") ou tool com `state.status='error'` (R5 "Erro na ferramenta: <nome>"); shape do payload inalterado e `'error'` já consta em `VALID_STATUS` do server.

## Demanda drawer_chat (2026-12-21)

Feed de conversa no drawer: campos novos e **opcionais** dentro de `insights`
(payload do PATCH `/api/agents/:id` feito pelo bridge; atravessa POST/PATCH/GET/SSE
via `server.sanitizeInsights`). Retrocompat: payloads antigos (sem `text`/`events`)
renderizam exatamente como hoje; nenhum campo existente muda de tipo.

### 1. `insights.steps[].text` (opcional) — resposta da passo a passo

- String ≤ **800** chars: concat das parts `type='text'` da mensagem assistant
  (join `'\n\n'`, trim). Campo **ausente** quando a mensagem não tem part text
  com conteúdo não-whitespace (FE omite o bloco — retrocompat).
- `thinking/tools/tokens/id/ts` inalterados (shape do drawer-desc intacto).

### 2. `insights.events[]` (opcional) — entradas de conversa, ASC por ts

Presente somente quando há ao menos uma entrada. Cada entrada:

```json
{ "kind": "task",  "id": "task:<callID>", "ts": "<ISO>", "from": "Tech Lead",
  "origin": "delegacao", "text": "<descrição ≤1200>" }
{ "kind": "user",  "id": "<messageId>",   "ts": "<ISO>", "text": "<msg ≤800>" }
```

- **`kind:'task'`** (sessões com `parent_id` — gate pela coluna da própria
  sessão, zero queries no gate): `id` estável `task:<callID>` da part task do
  pai (fallback `task:<sessionId>`); `ts` = `time_created` da sessão filha
  (spawn); `from` (§4.2) = agente da sessão pai → `build/plan/tech-lead` ⇒
  `"Tech Lead"`, senão `nameFor(agenteDoPai)`, irresolvível ⇒
  `"origem desconhecida"` (string ≤ **120**, nunca vazia); `origin` (§4.3) =
  `"delegacao"` quando a descrição vem da part task do pai
  (`state.input.prompt`, fallback `description`), `"inicio"` quando vem da
  1ª msg user da filha; **omitido** quando não há descrição resolvível
  (`text: ""` — entrada permanece com o rótulo "Tarefa recebida de <from>").
  `text` ≤ **1200** (`""` permitido).
- **`kind:'user'`** — **somente fonte global** (card Tech Lead); cards de
  subagente nunca trazem (a única msg user da filha é o prompt de delegação,
  já representado pela `task`). `id` = messageId; `text` = parts text da msg
  (≤ **800**); msg user sem text não-vazio é **omitida** (não ocupa slot).
- Sem `origin` em `kind:'user'`.

### 3. Janela unificada de 14 (decisão D2 do Tech Lead)

`steps + events` merges ASC por ts; retém no máx. **14** entradas. A entrada
`task` é **sempre preservada** (ocupa 1 slot; as demais preenchem as 13 mais
recentes). Consequência aceita: no card global os steps podem ser <12 quando o
usuário tem turns recentes (margem do SELECT = 16 mensagens DESC por tick).

### 4. Sanitização no server (`sanitizeInsights`)

- `steps`: teto 14 (mantém as mais recentes); `text` clamp 800, ausente/vazio ⇒
  campo omitido (payload antigo não ganha o campo).
- `events[]`: validação **por evento** — `kind` ∈ {task,user}; `id` string
  não-vazia; `ts` string; `from` string ≤120 (task); `origin` opcional ∈
  {delegacao,inicio} (task); `text` string ≤1200 (task, `""` ok) / ≤800 (user,
  vazio ⇒ descarta). Evento malformado ⇒ **descarta só ele**; array malformado
  (não-array) ou vazio após filtragem ⇒ **omite `events`** — o feed segue com
  steps e a resposta permanece **2xx** (nunca 500 por events malformado).
- Guard ~64 KB sobre a entrada: excedeu ⇒ campo inteiro `undefined` (intacto).
- `insightsSig` (bridge): dedupe do push agora inclui os ids dos events
  (`<lastStepId>|<tokens.total>|<eventIds join ','>`) — evento novo (task
  surgindo, nova msg do usuário) gera PATCH; conteúdo estável não gera.

## Demanda model_toggle (2026-12-22)

> [2026-12-25 — config-provedores] A UI deste toggle saiu do chip `#chip-model`
> (HUD) e migrou para o card `basalt` em Configurações → Provedores; as rotas
> `/api/model*` desta seção permanecem INTACTAS. Ver seção config-provedores.

Toggle do modelo Qwen4 no site (chip `#chip-model` + popover no FE; BE =
`server.js`): API de controle do processo do modelo. Polling puro — bridge/SSE
**não** mudam (arbitragens D1–D5 do TL, opção (a): popover inline; `iniciando`
só p/ spawn próprio; clique durante `iniciando` ignorado — botão disabled;
confirmação sempre ao desligar). Fonte: arbitragem do Tech Lead congelada em
`contrato.md` da demanda (2026-12-21).

### 1. `GET /api/model` → 200

```json
{ "state": "offline|online|iniciando|parando|erro", "message": "<PT-BR, opcional>" }
```

- **Probe:** `GET {MODEL_API_BASE}/v1/models` com timeout **1500 ms**
  (AbortController); HTTP 200 + `data[].id` contendo `qwen4`
  (case-insensitive) ⇒ `online`; qualquer falha (recusa de conexão, timeout,
  não-200, JSON malformado) ⇒ `offline`. Probe **nunca** produz `erro` —
  `erro` só por falha real de start/stop (§4 lastOp).
- **Precedência:** operação em curso (`iniciando`/`parando`) > `erro`
  (lastOp falho ainda não limpo) > probe (`online`/`offline`). Resposta sempre
  **≤ 2 s** — nunca espera carregamento do modelo.
- `message` presente apenas em `erro`. `iniciando`: start próprio em curso
  (child vivo + probe ainda não-online); `parando`: stop em curso (espera de
  liberação da porta roda em background, ≤ 5 s).

> **AJUSTE DE CONTRATO (demanda agent-model-config, 2026-12-22 — arbitragem
> D2a do TL):** o §1 acima é REVISADO nesta parte — (1) `online` passa a ser
> **RIGOROSO**: a entrada do modelo (`qwen4`) em `/v1/models` precisa ter
> `status.value === 'loaded'` (antes bastava o id existir na resposta);
> (2) fase de carga detectada (`status.value === 'loading'` ou `/health
> loading===true`) ⇒ `iniciando` **+ campo novo `progress`**
> (`{ percent: int 0-100|null, gib?: num }`, best-effort via `GET
> {MODEL_API_BASE}/health` ≤ 500 ms, corpo lido mesmo em 503) — **também em
> start externo** (fase `idle`), não só em spawn próprio; (3) orçamento total
> da resposta permanece ≤ 2 s (deadline race; `progress` é omitido se o
> deadline estourar). Demais regras do §1 (precedência, probe nunca `erro`,
> no-ops, lock 409, lastOp) **inalteradas**. Shape e detalhes completos na
> seção "Demanda agent-model-config" abaixo.

### 2. `POST /api/model/start` — ≤ 3 s, `200 { "ok": true }`

- Probe já `online` ⇒ **no-op de sucesso** (não reinicia; limpa lastOp pendente).
- Lock (fase ≠ idle) ⇒ `409 { "error": "Operação em andamento no Qwen4 — aguarde." }`
  (mesma mensagem exata para start e stop).
- **Spawn default** (contrato §2): cwd `MODEL_DIR`, exec `MODEL_PYTHON`, args
  `-m serve.server --engine-bin <MODEL_DIR>\bin\basalt.exe --config
  <MODEL_DIR>\basalt_config.json`; `detached:true` + `windowsHide:true` +
  `stdio:'ignore'` + `unref()` (child sobrevive à saída do server); PID
  trackado em memória.
- **Override `MODEL_START_CMD`:** linha de comando completa executada via
  `cmd.exe /d /s /c "<cmd>"` com `windowsVerbatimArguments` (caminhos entre
  aspas com espaços funcionam). Processo que morre na janela de spawn
  (**500 ms**) conta como falha de spawn (ex.: `.exe` inexistente — o cmd sai
  com code ≠ 0 na hora).
- Falha de spawn ⇒ `500 { "error": "não foi possível iniciar o Qwen4: <motivo
  curto PT-BR>." }` + lastOp falho (§4).

### 3. `POST /api/model/stop` — ≤ 3 s, `200 { "ok": true }`

`200` = **kill despachado**; confirmação via GET.

- Alvo: PID próprio vivo (start pelo site), senão o listener da porta do probe
  (enumeração `netstat -ano`) — mata a **árvore** (`taskkill /pid <pid> /T /F`).
- Nada escutando na porta e nenhum child vivo ⇒ **no-op de sucesso**
  `200 {ok:true}` (limpa lastOp pendente).
- Lock ⇒ 409 (mesma mensagem). Falha de kill conhecida na resposta ⇒ `500
  { "error": "não foi possível encerrar o Qwen4: <motivo>." }` + lastOp.
- Porta não liberada em 5 s (verificação em background) ⇒ lastOp `"o processo
  do Qwen4 não foi encerrado — a porta continua ocupada."`; se o modelo ainda
  estiver `online`, o probe limpa o lastOp e o GET devolve `online` (FE mantém
  overlay sticky — spec §2.4.5).

### 4. lastOp / estado `erro`

Após falha de start/stop, o GET devolve `state:'erro'` + `message` PT-BR
enquanto o probe indicar `offline`, o usuário não tiver iniciado nova operação
e o probe não tiver voltado a `online`. Limpeza: **nova operação aceita** OU
**probe `online`**. Processo spawnado que morre antes de `online` (fora da
janela de spawn) ⇒ `offline` **sem** lastOp (contrato §2).

### 5. Erros e roteamento

- Não-2xx sempre `{ "error": "<mensagem PT-BR>" }`; FE exibe como veio
  (spec §5.4).
- `/api/model/<outro>` ⇒ `404 { "error": "rota não encontrada" }`; método
  errado em rota existente ⇒ `405 { "error": "método não permitido" }`.
- Rotas **sem parâmetros de request**, sem corpo e sem shell com input externo
  (segurança, contrato §2); respostas são shapes estáticos.

### 6. Overrides de env (testabilidade — OBRIGATÓRIO, contrato §3)

| Env | Default | Uso |
|---|---|---|
| `MODEL_API_BASE` | `http://127.0.0.1:8080` | alvo do probe/stop (porta derivada dela) |
| `MODEL_DIR` | `C:\IAs\basalt` | cwd do start default |
| `MODEL_PYTHON` | `<MODEL_DIR>\.venv\Scripts\python.exe` | exec do start default |
| `MODEL_START_CMD` | (ausente ⇒ default §2) | override completo da linha de comando do start (QA aponta p/ stub) |

O boot loga `[model] probe=… porta=… start=…`.

### 7. `scripts/start-site.ps1` (novo, no repo)

Starter self-contained do site (PS 5.1, **ASCII puro** — convenção do helper
de deploy): porta 3000 — shutdown da execução anterior (arquivo de PIDs salvos
+ listeners da porta; `taskkill /T /F` só desses PIDs), spawn **oculto** de
server+bridge via WMI `Win32_Process.Create` embrulhado em `wscript.exe //B`
(`WScript.Shell.Run(cmd, 0, True)`), readiness ≤ 10 s (HTTP `/api/agents` +
log "mapeando" ≤ 8 s), status final; logs em `Temp\opencode\site-*.log`.
Idempotente (reinicia se já rodando). Bridge só é spawnado na porta 3000 (API
hardcoded no bridge — nunca spawnar em porta de teste). O `.lnk` da área de
trabalho é artefato OS do DevOps pós-merge (fora do repo, fora do QA).

### 8. QA (stub — contrato §5)

Smoke BE automatizado: `Temp\opencode\model_toggle\smoke-be.js` — stub node em
porta 3124 (modos `ok`/`malformed`/`status500`/`noqwen`/`hang`) + duas
instâncias de site (3125/3126) com `AGENTS_DATA_FILE` temporário e
`MODEL_API_BASE`/`MODEL_START_CMD`/`MODEL_DIR` apontando p/ stub. Resultado
atual: **59/59 checagens (S0–S10)** — guardas de porta e baseline de produção
(8080/3000 intocados), no-ops de start/stop, spawn próprio com load ~3 s ⇒
`online` ≤ 10 s, kill da árvore cmd→node, lock 409 com mensagem exata durante
`starting`, spawn falho ⇒ 500 + `erro` + limpeza via probe, degradação do
probe ⇒ `offline` em ≤ 2 s, 404/405 e guardas (`/api/agents`, SSE `/stream`
intactos). **O "load" simulado é atraso do LISTEN do stub** (porta fechada ⇒
probe recusa ⇒ `iniciando`; porta aberta ⇒ resposta imediata ⇒ `online`) —
atraso na *resposta* não pode exceder o timeout do probe (1500 ms). NUNCA
tocar o qwen4 real (porta 8080, pid 10184, `C:\IAs\basalt`); toggle do
modelo real só pós-merge, pelo usuário (contrato §5).

## Demanda agent-model-config (2026-12-22)

Modo de configuração dos modelos por agente: painel no site (FE) que lê e
grava overrides `agent.<id>.model` no config do opencode (jsonc) + lista os
modelos disponíveis; extensão do `GET /api/model` com progresso de carga do
Qwen4 (AJUSTE DE CONTRATO D2a registrado na seção model_toggle §1 acima).
Fonte: arbitragem do Tech Lead congelada em `contrato.md` da demanda
(2026-12-21). BE = `server.js`. **PROIBIDO reiniciar/matar opencode ou
engine** nessas rotas (mataria a sessão viva; config não tem hot-reload).

> **NOTA (demanda config-obsidian, 2026-12-23):** a resolução de config de
> `GET/PUT /api/model-config` foi alinhada (`opencodeConfigFile()`: env →
> instância → global fallback documentado — ver seção "Demanda
> config-obsidian" no fim deste arquivo). Limitações ACEITAS dessa demanda:
> (a) mudanças valem só após restart do serve (padrão `MC_RESTART_NOTE`);
> (b) overrides gravados na instância são resetados pelo `Sync-Config` a cada
> start do serve — persistência em `config-site\` é demanda futura
> ("Provedores"). Rotas e shapes desta seção INALTERADOS.

### 1. `GET /api/model` — extensão (progresso de carga)

Shape 200 (vocabulário de `state` INALTERADO —
`verificando|offline|online|iniciando|parando|erro`; na prática o BE emite
`offline|online|iniciando|parando|erro`):

```json
{
  "state": "iniciando",
  "message": "<PT-BR, só em erro>",
  "progress": { "percent": 42, "gib": 13.5 }
}
```

- **Probe rigoroso (D2a):** `online` ⇔ entrada do modelo (id contendo
  `qwen4`, case-insensitive) em `/v1/models` com `status.value === 'loaded'`.
  `status.value === 'loading'` (ou `/health loading===true`) ⇒ `iniciando`
  **+ `progress`** — inclusive **sem spawn do site** (fase `idle`, start
  externo). `unloaded|failed`/entrada ausente ⇒ `offline`. `status`
  ausente/desconhecido ⇒ fallback `/health` (`loaded===true &&
  loading===false` ⇒ online; `loading` ⇒ loading; resto/inacessível ⇒
  offline — nunca afirma online sem prova).
- **`progress`** (só significativo em `iniciando`; FE ignora em outros
  estados): best-effort via `GET {MODEL_API_BASE}/health`, timeout ≤ 500 ms,
  disparado só quando carga é detectada. **Lê o corpo mesmo em 503** (flag
  `--health-loading 503` do basalt responde 503 durante o load com os mesmos
  campos — `handler.py:508-516`). `percent` inteiro 0-100; malformado
  (não-inteiro/fora de faixa) ⇒ `percent: null`; `gib` opcional (numérico).
  `/health` inacessível/malformado ⇒ `progress` **omitido** — nunca conta
  como falha de consulta (probe falho segue `offline`, jamais `erro`).
- **Orçamento ≤ 2 s** total (deadline race): probe ≤ 1500 ms + health
  best-effort ≤ 500 ms dentro do teto `MODEL_STATE_BUDGET_MS`; deadline
  atingido ⇒ responde sem `progress` (FE degrada).
- Precedência: `parando` > probe `online` > probe `loading` (`iniciando` +
  `progress`, com precedência sobre `erro`) > `erro` (lastOp) > `offline`.
  Probe `online` limpa lastOp (§3 do model_toggle). `POST /api/model/start|
  stop` e lock 409 `Operação em andamento no Qwen4 — aguarde.` **INALTERADOS**
  (start com engine em `loading` externo é no-op de sucesso — não spawnna
  processo duplicado; lastOp só limpa com `online`).

### 2. `GET /api/model-config` (nova; aceita `?refresh=1`)

200:

```json
{
  "globalModel": "basalt/qwen4",
  "agents": [ { "id": "analista", "model": null } ],
  "models": { "items": ["basalt/qwen4", "opencode/..."], "error": null, "cachedAt": 1735000000000 }
}
```

- **`agents`** (7 itens, ordem alfabética): MESMA fonte do `agent-defs.js`
  (`scanDefs()` — scan de `~/.config/opencode/agents/*.md`, basename = id;
  **sem hardcode**). `model` por agente = `agent.<id>.model` do jsonc ou
  `null` (herda o global).
- **`globalModel`**: chave `model` do jsonc (string) ou `null`.
- **Config fresco do disco a cada request** (sem cache): `OPENCODE_CONFIG_FILE`
  ou default `~/.config/opencode/opencode.jsonc` (fallback `opencode.json`
  se `.jsonc` não existir). jsonc atual é JSON puro.
- **`models.items`**: lista via `OPENCODE_MODELS_CMD` (default
  `cmd /c opencode models`; **timeout 8 s**; comando de env fixo — sem
  interpolação de input externo). Parse: linhas trimadas casando
  `^[a-z0-9-]+\/[a-z0-9._-]+$`. **Sucesso ⇒ cache TTL 10 min** (`cachedAt`);
  `?refresh=1` ignora o cache. **Falha (exit≠0, timeout, vazia/malformada)
  ⇒ NÃO cacheia** e responde `items: null` + `error` PT-BR (timeout ⇒
  literal `a lista de modelos do opencode não respondeu a tempo`). Cache
  vencido + CLI falhou ⇒ falha (não serve cache vencido).
- **Falha parcial é requisito**: config OK + lista falhou ⇒ **200** com
  `models.items: null` + `models.error`. **Falha total** (jsonc
  ilegível/malformado/inacessível) ⇒ **5xx** `{ "error": "<PT-BR>" }`.
- `cachedAt`/`error` são metadado interno — FE não exibe. Orçamento: < 1 s
  cache quente; ~8 s pior caso (CLI fria). Nunca espera/bloqueia o opencode.

### 3. `PUT /api/model-config` (nova)

Corpo: `{ "agents": { "<id>": "<provider/model>" | null } }` — FE envia
SOMENTE os staged; BE aceita subconjunto dos ids conhecidos. `null` ⇒ limpar
override (apaga `agent.<id>.model`; se o objeto `agent.<id>` ficar vazio,
remove-o — e o container `agent` se ficar vazio).

- **Validação TUDO-OU-NADA antes de escrever** (entradas em ordem alfabética
  de id; qualquer inválida ⇒ NADA gravado):
  - chave ∉ ids conhecidos ⇒ `400 { "error": "agente desconhecido: <id>" }`;
  - valor não-null fora da whitelist (lista fresca/cacheada do momento) ou
    fora da regex `^[a-z0-9-]+\/[a-z0-9._-]+$` ⇒ `400 { "error": "modelo indisponível: <modelo>" }` (C18/§5.3 — o MODELO recebido no corpo, não o id do agente);
  - whitelist TOTALMENTE indisponível (sem cache válido e CLI falhou) com
    valor não-null ⇒ `503 { "error": "lista de modelos indisponível — tente novamente." }`
    (limpar override — `null` — não depende da lista);
  - corpo malformado (sem `agents` objeto) ⇒ `400 { "error": "corpo inválido — envie { \"agents\": { \"<id>\": \"<modelo>\" | null } }" }`.
- **Lock de escrita única** (operação inteira: validação + escrita) ⇒
  concorrente: `409 { "error": "operação de configuração em andamento — aguarde" }`.
- **Escrita defensiva (B3):** (1) backup do arquivo atual em `<file>.bak`
  (**sobrescreve a cada escrita**) ANTES de qualquer mudança; (2) merge
  cirúrgico — toca SOMENTE `agent.<id>.model` (set/delete) + remoção de
  objeto vazio; nunca reescreve `$schema`/`provider`/`mcp`/`model` global/
  outras chaves/campos extras do agente; re-serializa como JSON válido
  (indent 2 + `\n` final — jsonc é JSON puro, sem comentários); (3) VALIDA o
  resultado (re-parse + asserções do merge) antes de gravar; inválido ⇒
  aborta e preserva o original; (4) falha de backup/leitura/parse/validação/
  gravação ⇒ `500 { "error": "não foi possível gravar a configuração: <motivo curto>" }`
  com original preservado (gravação via `<file>.tmp` + rename — troca
  atômica no mesmo volume).
- Sucesso: `200 { "ok": true }` — **SEM echo do estado** (FE refaz o
  `GET /api/model-config`; fonte única = disco).
- **PROIBIDO reiniciar/matar opencode ou engine.** PUT não roda a CLI de
  lista quando há cache válido (caminho local); cache frio roda a CLI uma
  vez (≤ 8 s — dentro do teto de ~15 s do FE).

### 4. Envs (novas; vigentes do model_toggle mantidas)

| Env | Default | Uso |
|---|---|---|
| `OPENCODE_CONFIG_FILE` | `~/.config/opencode/opencode.jsonc` (fallback `.json`) | caminho do jsonc a ler/gravar (QA ⇒ cópia temp OBRIGATÓRIA) |
| `OPENCODE_MODELS_CMD` | `cmd /c opencode models` | comando completo de listagem (QA ⇒ stub) |
| `MODEL_API_BASE` | `http://127.0.0.1:8080` | alvo do probe/health/stop (model_toggle) |
| `OPENCODE_AGENTS_DIR` | `~/.config/opencode/agents` | override do dir de defs (agent-defs — usado nos testes) |

Mantidas: `MODEL_DIR`, `MODEL_PYTHON`, `MODEL_START_CMD`, `PORT`, `SITE_DIR`,
`AGENTS_DATA_FILE`. O boot loga `[model-config] arquivo=… listagem="…"`.

### 5. QA (stub — contrato §7)

Smoke BE automatizado: `Temp\opencode\agent_model_config\smoke-be.js` — stub
do engine (`/v1/models` com `status.value` loading→loaded; `/health` com
`loading`/`percent` variando por resposta + variante 503-com-corpo), stub da
CLI de lista (96 `opencode/*` + `basalt/qwen4`; variantes exit≠0/vazia/lenta
p/ timeout), config fake via `OPENCODE_CONFIG_FILE` (cópia temp de fixture)
e instância de site isolada (`PORT` ≥ 3123, `AGENTS_DATA_FILE` temp,
`OPENCODE_AGENTS_DIR` temp). Guardas: config real (`opencode.jsonc`,
`agents/*.md`) com hash verificado antes/depois; produção (3000) e engine
(8080) intocados; portas de teste livres ao fim.

## Demanda chat-agentes (2026-12-22)

Chat com os agentes do site via runtime dedicado (`opencode serve` 1.18.18 em
`http://127.0.0.1:4096`, instância autocontida por XDG em `<repo>\.instance\` —
default atualizado em 2026-12-23 pela demanda portabilidade-instancia; ver a
seção "Demanda portabilidade-instancia" no fim deste documento).
Contrato de implementação congelado pelo TL em 2026-12-22 (cópia:
`Temp\opencode\chat-agentes\contrato-chat-agentes.md`). Prefixo `/api/chat/`,
JSON; erros: `503 {error:'serve_down'}` (todas as rotas menos `health`) ·
`404` sessão/permissão/pergunta desconhecida · `409 {error:'busy'}` · `400`
validação (PT-BR) · `502 {error:'falha no runtime do serve'}` para falha
inesperada do upstream (loga só status/`_tag`, nunca corpo com conteúdo).

### 1. Runtime e script (`scripts/start-serve.ps1`)

- **DESVIO de nomenclatura registrado**: o contrato de implementação citava
  `scripts/start-site.ps1` "(novOS)", mas esse arquivo já existe desde a demanda
  model_toggle (starter do site). O script do runtime de chat foi criado como
  **`scripts/start-serve.ps1`** (mesmos padrões da casa: PS 5.1, ASCII, spawn
  WMI `Win32_Process.Create` + `wscript.exe //B`, logs + PID).
- `param -Action Start|Stop|Status` + env **`OPENCODE_SITE_PORT`** (default
  4096). Start é idempotente: shutdown escopado à porta (PID salvo + listeners
  vivos) → sync de defs/config → spawn → readiness `/global/health` ≤ 15 s.
- Sync repo-first (atualizado pela portabilidade-instancia 2026-12-23; ver a
  seção nova no fim): `<repo>\config-site\agents\*.md` + `opencode.jsonc` +
  `package*.json` → `<site>\config\opencode\`; se `config-site\` faltar,
  fallback transitório ao perfil global (`~\.config\opencode`) com warning G3.
  `auth.json` na ordem §6: (1) mantém o do site → (2) migra de
  `.opencode-site\data\opencode\auth.json` → (3) copia do perfil global
  (warning) → (4) ausente ⇒ warning. `<site>` = `SERVE_SITE_DIR` (default
  `<repo>\.instance`). Layout validado empiricamente nos probes da demanda
  (impl-probe3/4/5) + spike da portabilidade.
- PID: `<site>\serve.pid` (porta default) ou `serve-<porta>.pid`.
  Segredos (`auth.json`, apiKey inline no jsonc) só naquela pasta, que está no
  `.gitignore` (AC-23) — nada de segredo em log/resposta.
- **server.js**: probe `/global/health` a cada 15 s (+ probe no boot, sem
  bloquear o listen); 3 falhas consecutivas ⇒ `serveDown` e laço de restart
  single-flight com backoff `[5s, 10s, 20s, 30s, 30s]` (máx. 5 tentativas)
  reacionando o script; esgotado ⇒ logs warn e estado `serveDown` até
  intervenção manual. `POST /api/chat/message` via `node:http` **sem timeout**
  (turno de modelo pode levar minutos); demais chamadas de controle com 10 s.

### 2. Endpoints (§2 do contrato de implementação — shapes congelados)

- `GET /api/chat/health` → `200 {serveUp:boolean, port:number}` — **nunca 503**
  (é o endpoint que o FE usa para detectar serve down).
- `GET /api/chat/sessions?agent=<id>` → `200 {sessions:[Session]}` — top-level
  (`parentID` vazio), mais recentes primeiro (o `/session` já vem por
  `time.updated desc`). `agent` opcional (default: todos os agentes do site);
  aceita defId **ou uuid do card** (resolvido pelo BE — ver AJUSTE ao fim da
  §2); com `agent` desconhecido (nem defId nem uuid de card com def) ⇒ `400`.
- `GET /api/chat/history?sessionId=&limit=50&before=` → `200
  {messages:[{info,parts}], pending:{permissions:[],questions:[]}, hasMore}`.
  `messages` em ordem ASC (shape nativo do serve). `pending` = estado ATUAL via
  v1 `GET /permission|/question` (array cru; BE filtra por `sessionID`), nunca
  replay de eventos (D2). 2026-12-23 medido no 1.18.18: os asks do runtime
  vivem na v1; `/api/session/{sid}/permission|question` são família **v2**
  (store separado — lista vazia para asks do runtime). `hasMore` heurístico
  (`messages.length >= limit`).
  `before` é **pass-through**: formato do cursor não documentado no spec 1.18.18
  (id de mensagem, epoch ms e ISO todos → 400 medido); FE v1 não pagina
  retroativo — sem impacto.
- `POST /api/chat/message` `{agentId, sessionId?, text, messageID?}` → `200
  {sessionId, messageId}`. Valida `agentId` ∈ defs do site **ou uuid do card**
  (resolvido pelo BE — ver AJUSTE ao fim da §2) e `text` não vazio
  (400 PT-BR). Sem `sessionId`: resolve a última sessão top-level do agente e a
  cria (`POST /session?directory=<repo>` `{agent, title:'Chat <agentId>'}` —
  R3.1/Q3). `messageID` do cliente (D4) ou gerado `msg_<uuid>`. **Detalhe
  interno (registrado)**: o BE envia `agent:<agentId>` no corpo do
  `POST /session/{sid}/message` do serve — sem isso o runtime processa o turno
  com `'build'` e SOBRESCREVE `session.agent` (medido nos probes repro3/4/5).
  Shape do FE inalterado. Ocupada ⇒ fila nativa do runtime (medido); o `409
  busy` só aparece com `SessionBusyError`.
- `POST /api/chat/cancel` `{sessionId}` → `200 {ok:true}` — via
  `POST /session/{sid}/abort` (200 `true` mesmo ocioso, medido). Ointerrupt
  legado do contrato **não foi necessário** e não é chamado.
- `POST /api/chat/permission` `{sessionId, requestID, reply, message?}` →
  `200 {ok:true}` — proxy v1 `POST /permission/{rid}/reply` (body `{reply,
  message?}`; a rota v1 não usa o sessionID no path — requestID é global).
  2026-12-23 medido no 1.18.18: a rota v2 `POST /api/session/{sid}/permission/
  {rid}/reply` devolve **404** para asks do runtime (store separado).
  Enum validado contra serve vivo (§5.1): **`once|always|reject`** (fora ⇒ 400;
  rid inexistente ⇒ 404 `permissão não encontrada`).
- `POST /api/chat/question` `{requestID, answers?, reject?}` → `200 {ok:true}`
  — `reject:true` ⇒ `POST /question/{rid}/reject`; senão `answers` obrigatório,
  validado como matriz não-vazia de strings (`string[][]`, schema do serve;
  fora ⇒ 400). 404 ⇒ `pergunta não encontrada`.
- `GET /api/chat/status?sessionId=` → `200 {status:'idle'|'busy'|'retry',
  attempt?, message?}` — derivado do mapa GLOBAL `GET /session/status`
  (`{sid:{type:...}}`; sid ausente no mapa ⇒ `idle`; retry traz `attempt` e
  `message` quando o serve os preenche).

> **AJUSTE DE CONTRATO (demanda chat-agentes — retrabalho ciclo 1, QA bug #1,
> 2026-12-22; decisão roteada pelo Tech Lead: shim no BE):** o FE abre o drawer
> com o `id` do card (`app.js openDrawer` → `chat.js agentIn.id`) — uuid nos
> auto-agentes — e o envia em `?agent=` (sessions) e `agentId` (message), mas o
> runtime isolado trabalha com o `defId` da def (`session.agent`). O BE passa a
> aceitar as DUAS formas nesses dois endpoints: `resolveSiteAgentId` (server.js)
> resolve uuid→defId pelo registro de agentes (auto-cards têm `defId` +
> `auto=true`); defId direto permanece válido (retrocompat). Card manual (sem
> `defId`) não tem def a executar ⇒ continua `400 {error:'agente desconhecido:
> <recebido>'}` (mesma mensagem/status de antes). Shapes de RESPOSTA inalterados
> (`Session.agent` devolvido continua sendo o defId nativo do runtime — o FE
> casa sessões por `id`). Demais endpoints (history/cancel/permission/question/
> status/health) não recebem identidade de agente — inalterados.

### 3. Evento `chat` no `/stream` (§3 — envelope congelado)

`{type:'chat', sessionID, agentId, data}` — `data` é o evento COMPLETO do serve
(`{id, type, properties}`); o `type` SSE **não leva sufixo de versão** (o DB
versiona, o fio de eventos não — medido nos probes). BE mantém UM único
assinante do `GET /event` do serve (reconexão com backoff 1 s→10 s; pausa com
serve down, religa no health cycle) e **filtra pelos agentes do site** (cache
`sid→agentId` TTL 30 s + Set de sessões conhecidas): sessões internas do
runtime (title/summary/compaction) e de fora não vazam. `agentId` pode ser
`null` para sessão do site ainda não atribuída no cache. Priming do cache:
listagens, criação via `message`, `session.created` e 1ª mensagem do
`history`. Dedupe/ordenação no FE por `(messageID, partID)` e `data.id` (D4);
hidratação via `history` + `pending` (F5) — sem fila de eventos no BE.

### 4. bridge.js — dual-read (§1)

Além do DB principal (`~\.local\share\opencode\opencode.db`), abre
`DatabaseSync` readOnly de `<SITE_DB>` — caminho derivado de `SERVE_SITE_DIR`
(fonte única §5 da portabilidade-instancia; default hoje em dia
`<repo>\.instance\data\opencode\opencode.db`) **quando o arquivo existir**. União por agente (`byAgent`):
vence o card da fonte com a atividade mais recente (MAX de `time_updated`
entre sessões e parts do agente; empate/ambas-vazias ⇒ principal). fonte
`global` (tech-lead) permanece SÓ no DB principal (R1). Stats: `sessionCount`
soma os dois DBs; `peakTokens` máximo. Sem o DB do site, comportamento idêntico
ao anterior. **Degradação graciosa (portabilidade-instancia §5)**: sem o DB
principal (máquina nova), o tick roda só com o DB do site — cards `byAgent`
vêm do site, o card `global` é pulado e não há crash; sem nenhuma das fontes,
return silencioso. Abre/fecha por tick (custo medido — loop ~3 s preservado).
Exportados p/ teste isolado: `SITE_DB`, `latestActivity`, `pickByAgent`,
`mergeAgentStats`.

### 5. Envs e QA

| Env | Default | Uso |
|---|---|---|
| `OPENCODE_SITE_PORT` | `4096` | porta do serve isolado (server.js + start-serve.ps1) |
| `SERVE_SITE_DIR` | `<repo>\.instance` (antes `.opencode-site`; 2026-12-23) | override do dir XDG do runtime (QA ⇒ temp isolado) |

Mantidas: `PORT`, `AGENTS_DATA_FILE`, `SITE_DIR`, `MODEL_*`, `OPENCODE_*`.
QA: instância de site com `PORT` ≥ 3123 + `AGENTS_DATA_FILE` temp +
`SERVE_SITE_DIR` temp + `OPENCODE_SITE_PORT` ≥ 3124 — produção (3000/4096),
engine (8080) e dir default do runtime intocados; limpeza obrigatória
(`start-serve.ps1 -Action Stop` +taskkill + portas livres) ao final.

## Demanda chat-sqlite-historico (2026-12-22)

Histórico de sessões do chat persistido em SQLite próprio do site (`node:sqlite`
`DatabaseSync` — projeto zero-dep, precedente bridge.js): a rotação ("Nova
sessão") ARQUIVA a sessão ativa em vez de descartá-la, a seleção inicial do FE
passa a vir do ponteiro no DB do site (nunca mais `list[0]` do serve) e o
histórico arquivado fica navegável em modo read-only pelo `history` existente.
Contrato de implementação congelado pelo TL em 2026-12-22 (cópia:
`Temp\opencode\demandas\chat-sqlite-historico\contrato-congelado.md`). Prefixo
`/api/chat/`; catálogo de erros herdado do chat-agentes (seção acima): `400`
validação (PT-BR) · `409 {error:'busy'}` · `503 {error:'serve_down'}` (guard
do dispatcher — exceções: `health`, `active` e `archive`) · `502
{error:'falha no runtime do serve'}` · `404` rota desconhecida.

### 1. SQLite do site — schema e caminho

- Caminho: env **`CHAT_DB_FILE`** || `<repo>\data\apartamento.db`;
  `mkdirSync(recursive)` do diretório no boot (clone fresco não tem `data/`).
  Journal default (processo único síncrono — sem WAL); `*.db`/`*.db-wal`/
  `*.db-shm` gitignored (§4 do contrato). Init falho não derruba o site: log
  `[chat-db]`, `chatDb` fica nulo e as rotas que tocam o DB caem em `500`
  (padrão graceful do repo, cf. `loadAgents`).
- Schema (boot, `CREATE ... IF NOT EXISTS`):
  - `chat_session`: `session_id` PK · `agent_id` (defId — D1) · `status`
    `active|archived` (CHECK) · `summary` (trunc(120)+'…' da 1ª msg user;
    `''` legado até backfill — F2) · `created_at`/`archived_at` ISO-8601 UTC ·
    `last_status` `done|truncated|error` (CHECK; NULL sem assistente final).
  - Índices: `(agent_id, status)` para listagens e UNIQUE **parcial**
    `ux_chat_session_active (agent_id) WHERE status='active'` — ≤1 sessão
    ativa por agente por construção.
  - `chat_active`: ponteiro da sessão ativa (D2/R6) — PK `agent_id` (≤1 por
    agente), `session_id`, `updated_at` ISO-8601 UTC.
- **Rows NUNCA removidas de `chat_session`** (R1). Rotação é a única escrita
  de `status` (R3/R7): transação única `UPDATE ... 'archived'` + `DELETE` do
  ponteiro; bridge/SSE/reabertura não arquiam.

### 2. Endpoints novos (+ ajuste em `message`)

- `POST /api/chat/rotate` `{agentId}` (uuid do card OU defId — mesmo
  resolvedor do AJUSTE chat-agentes) — "Nova sessão". Com serve UP, ordem do
  contrato: `400` agente desconhecido > `200 {ok:true, archived:false}` NO-OP
  quando o ponteiro é NULL (R10 — rotação dupla é idempotente) > `409
  {error:'busy'}` se o sid está `busy|retry` no mapa global `GET
  /session/status` (mesma fonte do `status`; R8) > `last_status` best-effort
  (R14/F3): `GET /session/{sid}/message` — última msg assistant
  `finish==='length'` ⇒ `truncated` (**vence** — precedência bridge.js),
  senão `error` presente ⇒ `error`, senão ⇒ `done`; sem assistente/falha ⇒
  `null` > backfill do `summary` se `''` (F2): 1ª msg user (parts de texto)
  trunc(120) com whitespace colapsado; sem msg user/falha ⇒ `Sessão sem
  mensagens` (A.11) > transação archive+delete (R7) ⇒ `200 {ok:true,
  archived:true, sessionId}`. Serve DOWN ⇒ `503 {error:'serve_down'}` pelo
  guard do dispatcher (antes do dispatch — mesmo padrão das demais rotas).
- `GET /api/chat/active?agent=<id>` → `200 {sessionId:<sid>|null}` — seleção
  inicial do FE (R6). **Site-DB-first: NUNCA 503** (o ponteiro lido do SQLite
  do site funciona com serve down). Ponteiro presente ⇒ leitura pura.
  Ponteiro NULL: serveDown ⇒ `{sessionId:null}` (graceful — adoção tenta no
  próximo GET); serveUp ⇒ `GET /session` (top-level `!parentID && !parent_id`,
  `s.agent === defId`, mais recente primeiro — mesmo filtro do `sessions`) e
  **F4** sobre o sid mais recente S: ausente em `chat_session` ⇒ adotar
  (INSERT row active com `created_at` = `S.time?.created` epoch→ISO ?? agora e
  `summary=''` + ponteiro) ⇒ `{sessionId:S}`; `active` (deriva: row ativa +
  ponteiro NULL) ⇒ repara o ponteiro ⇒ `{sessionId:S}`; `archived` ⇒ NÃO adota
   ⇒ `{sessionId:null}` (R4 — rotação é soberana). Nenhum top-level ⇒
   **fallback subagente** (demanda chat-subagente-visivel): filho (Task) do
   defId na mesma listagem (`parentID`/`parent_id`, `time.updated` desc — mais
   recente primeiro) com `busy|retry` no mapa global `GET /session/status` ⇒
   `{sessionId:<filho>, source:'filha', running:true, title, endedAt:null}` +
   priming do cache SSE do filho; sem filho ocupada ou status indisponível ⇒
   `{sessionId:null}`. Falha do serve na adoção ⇒ `502` (padrão existente).
  Idempotente — adoção só na 1ª vez (efeito colateral documentado: migração
  preguiçosa retrocompat D3).
- `GET /api/chat/archive?agent=<id>` → `200 {sessions:[{sessionId, summary,
  createdAt, lastStatus}]}` — SOMENTE `archived` do agente, `ORDER BY
  created_at DESC`. SQLite do site PURO (D-prod-3): nunca toca o serve, serve
  down não muda a resposta (o CONTEÚDO é que exige serve — endpoint `history`
  existente, D4). `createdAt` = epoch ms (**Number**, mesmo tipo de
  `time.created` do runtime); `lastStatus` ∈ `done|truncated|error|null`
  (F3 — FE renderiza via `STATUS_PT`). Array vazio OK (FE oculta o seletor —
  R18).

> **AJUSTE DE CONTRATO (demanda chat-sqlite-historico — R4-ii/F4 congelado
> pelo TL):** em `POST /api/chat/message`, a regra R3.1 (reutilizar a última
> sessão top-level do serve) **MORRE** — era o vetor de ressurreição de
> sessão arquivada. Com `body.sessionId` presente, o fluxo está inalterado (o
> FE nunca manda sid arquivado — F5). Sem `sessionId`: usa o **ponteiro** (D2);
> NULL ⇒ cria sessão **NOVA** no serve (`POST /session?directory=<repo>`
> `{agent, title:'Chat <agentId>'}` inalterado) + transação única: INSERT row
> active (`summary` = trunc(120) colapsando whitespace do `text` da 1ª msg —
> capturado na CRIAÇÃO, F2; `created_at` = agora) + ponteiro. A adoção
> retrocompat (F4/D3) vive exclusivamente no `GET /api/chat/active`. Response
> `{sessionId, messageId}` inalterada. `GET /api/chat/sessions` permanece no
> contrato com shape/behavior inalterados (o FE deixa de usá-lo para seleção
> inicial).

### 3. Intactos (D5) e limitação aceita (F5)

- **Intactos**: `bridge.js`, `scripts\start-serve.ps1`, `/api/model*`,
  `/api/model-config`, SSE `/stream`, `history`, `status`, `cancel`,
  `permission`, `question`, `health`, `sessions` — nada tocado (Apêndice B do
  contrato). `history` continua servindo conteúdo de sessão arquivada e
  `pending` continua retornado (o FE ignora `pending` em arquivada — R17).
- **F5 (limitação conhecida v1 — documentada, sem código de guarda)**: 2 abas
  do mesmo agente — a aba com sid stale pode enviar mensagem para sessão já
  arquivada (BE não bloqueia; o ponteiro não é tocado). O FE nunca envia sid
  arquivado (read-only não tem input; rotação reseta o estado local). Aceito
  para v1.

### 4. Envs e QA

| Env | Default | Uso |
|---|---|---|
| `CHAT_DB_FILE` | `<repo>\data\apartamento.db` | SQLite do chat do site (D6; QA ⇒ temp isolado) |

Mantidas: `PORT`, `AGENTS_DATA_FILE`, `SITE_DIR`, `OPENCODE_SITE_PORT`,
`SERVE_SITE_DIR`, `MODEL_*`, `OPENCODE_*`. QA (§6 do contrato — instância
isolada, precedente chat-agentes §5 acima): `PORT` ≥ 3123 ·
`AGENTS_DATA_FILE` temp · `SERVE_SITE_DIR` temp · `OPENCODE_SITE_PORT` ≥ 3124 ·
`CHAT_DB_FILE` temp (**mesmo arquivo** entre restarts para o teste de
persistência C5) · engine local 8080 APENAS consumido (NÃO matar/reiniciar) ·
produção (site 3000 / serve 4096) intocada · hash dos DBs do OpenCode
(principal `~\.local\share\opencode\opencode.db` e
`<SERVE_SITE_DIR>\data\opencode\opencode.db`) capturado ANTES/depois (C7) ·
checks diretos no `CHAT_DB_FILE` (sqlite read-only) para C2/C4 · limpeza
final (C9): portas livres, `start-serve.ps1 -Action Stop`/taskkill,
temporários removidos.

## Demanda chat-sessao-real (2026-12-22)

Clicar no card abre a **última sessão real** do agente (DB principal), com
histórico paginado de **todas** as sessões antigas em **feed contínuo**
dividido por `Sessão antiga — <dd/mm/yyyy hh:mm>` (Decisão 1 = A do usuário;
sem seletor/dropdown), envio de mensagem na sessão real via **plug** no
serve da instância principal (Decisão 2 = A2; env opcional), e **fix R7**:
`syncAutoAgents` adota `defId` em card manual casado por nome (só `defId`).
Contrato congelado pelo TL: `Temp\opencode\demandas\chat-sessao-real\contrato.md`.
Desvios da spec do Produto registrados na §7 do congelado (rota
`real-sessions` → `old-sessions` unificada com `source`; AC-10/12/20
reinterpretados pelo feed A). Prefixo `/api/chat/`; catálogo de erros
herdado; rotas reais **isentas** de `503 serve_down`.

### 1. [AJUSTE] `GET /api/chat/active?agent=` — shape expandido

```json
200 { "sessionId": "sid|null", "source": "real|chat|filha|null",
      "running": false, "title": "", "endedAt": null }
```

- Resolve defId (400 `agente desconhecido` vigente). Sessão top-level mais
  recente do defId no DB principal (`time_updated DESC`, mesmo critério do
  bridge) ⇒ `source:'real'`; senão ponteiro chat (F4 intacta) ⇒
  `'chat'`; sem top-level no runtime ⇒ filho (Task) ocupado mais recente ⇒
  `'filha'` (FE acompanha SOMENTE-LEITURA — input oculto, faixa
  `.chat-banner-filha`, chip derivado de `running`/eventos; conteúdo via
  `history`/SSE inalterados); nada ⇒ tudo null/false/`''`. **Nunca 503.**
- `running` (D9): real ⇒ `now - time_updated <= 300000` (5 min); chat ⇒
  status `busy|retry` no mapa global OU mesma regra de 5 min.
- `title` = `session.title ?? ''`; `endedAt` = epoch ms da última
  atividade se `running:false`, senão `null`.

### 2. [NOVO] `GET /api/chat/real-history?sessionId=&limit=50&before=`

```json
200 { "messages": [ { "info": {}, "parts": [] } ],
      "hasMore": false, "nextBefore": null }
```

- Read-only no DB principal (`DatabaseSync` readOnly — precedente
  `bridge.js`; AC-22 hash inalterado). Shape de `messages` = `history`
  vigente (ASC; parts internas filtradas). **Sem `pending`.**
- `limit` default 50 teto 500; `before` cursor epoch ms opaco
  (`nextBefore`); `hasMore` = página anterior existe. Isenta de 503.
- Erros: `400` parâmetro · `404 {error:'sessão desconhecida'}` · `502`
  DB principal ilegível.

### 3. [NOVO] `GET /api/chat/old-sessions?agent=&limit=20&before=`

**D2 arbitrado pelo TL** (desvio da spec — §7 do congelado): unifica
`real-sessions` + chat num só feed. `archive` permanece intacto (AC-20).

```json
200 { "sessions": [ { "sessionId": "", "source": "real|chat",
        "title": "", "createdAt": 0, "endedAt": null, "running": false,
        "lastStatus": null } ],
      "hasMore": false, "nextBefore": null }
```

- Fontes: (a) todas as top-level do defId no DB principal (`parent_id`
  nulo); (b) todas as rows `chat_session` do agente (active+archived —
  nada inalcançável). `title` = title||summary||`''`; `lastStatus` só
  chat (`done|truncated|error|null`; real ⇒ null).
- `createdAt DESC`; `before` epoch ms estrito (`<`); paginação: busca
  `limit+1` por fonte (default 20 teto 100), merge, devolve `limit`;
  `hasMore = totalBuscado > limit`. Colisão de ms exata no limite do
  cursor pode pular item (aceito, documentado).
- FE pula o item = `active.sessionId` (BE não exclui). Nunca 503;
  `200 {sessions:[]}` válido; DB principal ilegível/ausente ⇒ fonte (a)
  vazia e feed só com `chat` (degradação §5 — site desacoplado do opencode
  global; mesmo precedente do fallback de `active`).

### 4. [AJUSTE] `POST /api/chat/message` — ramo real

- Sid existe no DB principal ⇒ ramo **real**: mesmo
  `POST /session/{sid}/message` do fluxo chat (com `agent:<defId>` no
  corpo), base URL = env **`OPENCODE_MAIN_SERVE_URL`**.
- Env ausente/inacessível ⇒ `503 {error:'escrita_em_sessao_real_indisponivel'}`
  (**AC-19** — distinto de `serve_down`; FE mostra aviso no input, nunca
  banner offline, nunca input morto). `SessionBusyError` ⇒ `409` (AC-18).
- Sid inexistente em ambos DBs ⇒ `404`; validações 400 vigentes. Ramo
  chat **inalterado** (AC-21). Site **nunca** sobe/mata opencode/serve.

### 5. [NOVO] Fix R7 — `syncAutoAgents` adota `defId`

Def casa com card por nome (case-insensitive/trim) e card sem `defId` ⇒
grava **só** `card.defId = d.id`. Proibido: renomear/apagar/setar
`auto:true`/mexer em role/emoji/status. Cards com `defId` ou sem casa por
nome: intocados (AC-1..AC-4, B10).

### 6. Envs novas + QA

| Env | Default | Uso |
|---|---|---|
| `OPENCODE_MAIN_DB` | `~\.local\share\opencode\opencode.db` | leitura read-only das rotas reais (QA ⇒ cópia temp) |
| `OPENCODE_MAIN_SERVE_URL` | (ausente) | escrita na sessão real via serve da instância principal (QA ⇒ serve de teste dedicado) |

QA: precedente chat-agentes §5 + `OPENCODE_MAIN_DB` em cópia temp +
serve de teste p/ AC-17/18; produção 3000/4096/8080 intocada; hash dos DBs
reais antes/depois; limpeza final. **Spike (passo 0 do BE)**: serve em cópia
do DB principal + prompt — falha ⇒ entrega com §4 no estado 503 (AC-19) e
escala ao TL.

## Demanda portabilidade-instancia (2026-12-23)

Instância do runtime autocontida no repo + bootstrap vendorizado + migração
oficial de `data\` + config repo-first. Contrato de implementação congelado
pelo TL em 2026-12-23 (cópia:
`Temp\opencode\demandas\portabilidade-instancia\contrato.md` v1.0). Branch
`feat/portabilidade-instancia` (base `a152194`); commits de fase: F1 `b875a26`,
F2 `43dab03`, F3 = este commit (docs + hardening).

### 1. Runtime vendorizado e bootstrap (F1)

- **`version.lock.json`** (raiz do repo, commitado): pin canônico
  `{"opencode-ai": "1.18.18"}`. A spec do `package.json` vem com CARET e NÃO
  é authoritative (achado (i) do spike).
- **`scripts\install-runtime.ps1`**: instalador/realinhador idempotente
  (`npm install opencode-ai@<pin> --prefix <site>\runtime`); XDG contido antes
  de npm/exe; repair cirúrgico quando o npm mantém árvore divergente; veredito
  = validação da cadeia, não exit code do npm.
- **`scripts\start-serve.ps1`** (cadeia §3/§4 do contrato): pin →
  `OPENCODE_EXE_OVERRIDE` (só testes/QA, validado contra o pin) → vendor →
  `exe --version` → `/global/health.version`. Divergência em qualquer elo ⇒
  **ERRO claro e serve NÃO sobe (AC2)**; sem fallback silencioso para o
  global de PATH (lição R1). `OPENCODE_NO_BOOTSTRAP=1` pula o auto-bootstrap
  (modo diagnóstico). Bootstrap em dir limpo ≤ 15 s (AC3; ~6 s medido com
  cache quente).

### 2. Instância autocontida `.instance\` (F2) — gitignored

Layout: `runtime\` (npm vendorizado) + `config\opencode\` (XDG_CONFIG) +
`data\opencode\` (XDG_DATA: db+wal+shm, `auth.json`, `log\`, `repos\`,
`snapshot\`) + `state\opencode\` (XDG_STATE). **`SERVE_SITE_DIR` default mudou
de `.opencode-site` para `.instance`** (D5; AC7 — o override continua funcionando;
QA usa dir temp isolado). `bridge.js`: `SITE_DB` derivado da MESMA fonte (seção
"bridge.js — dual-read" acima). `.opencode-site\` permanece **INTATO** como
rollback pós-migração (§7/6 — nunca apagar; limpeza é decisão do usuário).

### 3. Migração `data\` — `scripts\migrate-instance.ps1` (F2, one-shot)

Procedimento congelado (§7): (1) para a instância do site (serve 4096 parado,
porta livre — cópia ao vivo sofre share violation, achado (a)); (2) copia a
**árvore completa** `.opencode-site\data\` → `.instance\data\` — o trio
**db+wal+shm é indispensável** (db-only perde 2 mensagens, S4) + `auth.json` +
`snapshot\` INCLUÍDO (decisão TL — preserva checkpoints de revert) + `repos\`/
`log\` inofensivo; (3) **zero-write na origem** (SHA256+mtime idênticos
antes/depois, comprovado); (4) verificação `node:sqlite` readOnly — contagens
origem==destino (DB atual: session 1 · message 17 · part 69) + schema íntegro;
(5) idempotente (pula se o destino já tem `opencode.db`; `-Force` apaga APENAS
o destino e refaz); (6) `.opencode-site` intacto. Modo QA/cópias:
`-SourceDir`/`-DestDir` (devem vir JUNTOS — xor ⇒ erro) migra sem parar a
instância. **Nota**: o DB atual tem **20 tabelas** (§7/4 do contrato citava 21)
— o critério de verificação é **origem==destino**, não valor absoluto.
**Sequência de cutover pós-merge (janela AC4 do QA)**: merge na `main` ⇒ parar
site+serve ⇒ `migrate-instance.ps1` (defaults) ⇒ `start-serve.ps1 -Action
Start` + site ⇒ smoke AC6. Entre o merge e a migração, um serve sem
`SERVE_SITE_DIR` aponta para `.instance` vazio (histórico invisível) — é o
esperado do one-shot; a migração resolve.

### 4. Config repo-first `config-site\` (F2) — commitada, sem segredos

`agents\*.md` (7 defs do site) + `opencode.jsonc` (provider basalt local
`http://127.0.0.1:8080/v1`, model `basalt/qwen4`, placeholder NÃO-secreto
`"apiKey": "local"`, MCP sem chaves; provider remoto `ollama-colab` EXCLUÍDO)
+ `package.json`/`package-lock.json` (`@opencode-ai/plugin`, somente
`registry.npmjs.org`). Sync-Config v2: `config-site\` →
`<site>\config\opencode\` no startup; **G3/AC8**: se `config-site\` faltar ⇒
fallback transitório ao perfil global (`~\.config\opencode`) com warning alto.
`auth.json` segue a ordem §6 (itens 1–4 da seção "Runtime e script" acima) —
**nunca commitado** (AC5; só nomes/hashes/tamanhos em logs e handoffs).

### 5. Pré-requisitos de bootstrap e comportamentos conhecidos (contrato §10)

- **Rede uma única vez** em máquina nova: npm install (cache cobre as próximas
  execuções, inclusive `--offline`) + **ripgrep baixado na 1ª mensagem**
  (GitHub → `%USERPROFILE%\.cache\opencode\bin\rg.exe`, profile-level —
  achado (d)).
- **MCP exige `npx`/node no PATH** (achado (e)); `install-runtime.ps1` verifica
  a presença de node e avisa com clareza.
- Agentes internos (`title`; provavelmente `summary`/`compaction`) usam
  `opencode/gpt-5.4-nano` ⇒ exigem auth opencode para title generation; sem
  ela, title default (não-fatal — achado (f)). `auth.json` migrado cobre.
- Footprint real do runtime ~341 MB (exe 170 MB hardlink + npm instala as duas
  plataformas win-x64; variante baseline ociosa em AVX2 — aceito, S1).
- Máquina nova sem `auth.json`: provisionamento manual pela ordem §6 (4) —
  basalt local não requer segredo (S2b); providers remotos falham com erro
  claro.

### 6. Contrato de erro do modelo (contrato §8 — F3)

**HTTP 200 ≠ sucesso do modelo**: erro interno volta DENTRO do 200 do POST de
mensagem como `info.error` (+ `finish:null` no body; evidência S2b: 401 dentro
de 200). O shape de resposta `{sessionId, messageId}` permanece **congelado** —
`server.js` passou a fazer a checagem estrutural best-effort nos dois ramos do
`POST /api/chat/message` (`noteModelErrorIn200`: loga `error.name`/
`finish=length` SEM conteúdo nem segredos, AC-23). O sinal ao FE segue pelos
eventos `/stream` (bridge: chips `truncated`/erro) e pelo `last_status` do
history (`chatRotateProbe`). QA cobre no AC6.

### 7. Hooks de QA (§15/AC7 — portas e overrides de teste)

- Portas de teste ≥ 3100 (produção 3000/4096/8080 intocada; a 4096 só é
  parada na janela de migração do QA — AC4).
- `SERVE_SITE_DIR` ⇒ dir temp isolado + `OPENCODE_SITE_PORT` ⇒ porta de teste
  (precedente: chat-agentes §5 / chat-sqlite-historico §4 acima).
- `migrate-instance.ps1 -SourceDir <cópia> -DestDir <cópia>`: migração sem
  parar a instância (dois parâmetros JUNTOS).
- `OPENCODE_EXE_OVERRIDE` (exe de teste, validado contra o pin) e
  `OPENCODE_NO_BOOTSTRAP=1` (diagnóstico).
- Limpeza final obrigatória: `start-serve.ps1 -Action Stop` + porta confirmada
  livre + removal dos temporários.

---

## Demanda config-obsidian (2026-12-23) — seção vigente

Configuração de Obsidian/Memória durável da instância do site (Entrega 1):
painel "Configurações" no FE + rotas `/api/settings*` + bloco delimitado
`apart-obsidian` no `AGENTS.md` da instância + alinhamento de
`opencodeConfigFile()`. Fonte: arbitragem do Tech Lead congelada em
`contrato.md` da demanda (v1.0, 2026-12-23) e `handoff-produto.md` (§2
payloads/status/literais; §3 regras; §4 E1-E18; §5 ACs). BE = `server.js`.
**SEM guard 503 serve_down** (settings é file-based — funciona com serve
:4096 fora do ar).

### 0. Alinhamento de `opencodeConfigFile()` (BE — sem endpoint novo)

Ordem de resolução (resolvida a cada chamada — env pode variar entre
requests):

1. `OPENCODE_CONFIG_FILE` não-vazio após trim ⇒ retorna (semântica QA
   intacta — precedente);
2. **instância**: `instanceDir = SERVE_SITE_DIR ? path.resolve(SERVE_SITE_DIR)
   : path.join(ROOT, '.instance')` (MESMA regra de `agent-defs.js`/`bridge.js`;
   `.opencode-site\` NUNCA entra); em `<instanceDir>\config\opencode\` procura
   `opencode.jsonc` e depois `opencode.json` (existence check; `.jsonc`
   vence); encontrou ⇒ retorna;
3. **global DOCUMENTADO (fallback)**: `~\.config\opencode\opencode.jsonc`
   (fallback `opencode.json`) — comportamento histórico; ausente ⇒ leitura
   falha ⇒ 5xx.

Consumidores: `readOpenCodeConfig()` (`GET/PUT /api/model-config`) + boot log.
Os endpoints de settings NUNCA usam `opencodeConfigFile()` para escrever:
usam o resolvedor irmão `instanceConfigDir()` (mesma lógica do item 2, SEM
fallback global; PUT cria o dir via `mkdirSync recursive`).

**Normalização D1-A**: `config-site\opencode.jsonc` virou JSON puro nesta
branch (removidos apenas 15 comentários `//` do cabeçalho; restante
byte-idêntico, INCLUINDO a linha apiKey — jamais logar/ecoar segredo). Remove
a causa da regressão de parse do jsonc da instância (Sync-Config propaga no
próximo start do serve).

**Limitações aceitas (model-config)**: mudanças valem só após restart do
serve (padrão `MC_RESTART_NOTE`); overrides gravados na instância são
resetados pelo `Sync-Config` a cada start — MAS desde a demanda
config-agentes-modelos (2026-12-23) são **reaplicados logo após o Sync por
`Apply-Agent-Overrides` (`scripts\start-serve.ps1`)** a partir de
`data\agent-overrides.json` (seção "Demanda config-agentes-modelos" no fim
deste documento). Persistência em `config-site\` continua fora de escopo
(futuro "Provedores"). Rotas/shapes de `/api/model*` e `/api/model-config`
INALTERADOS (D2-A); única convergência: `PUT /api/model-config` passa a
gravar os mesmos overrides em `data\agent-overrides.json` (helper
compartilhado com as rotas novas — fluxo único de escrita; mesmo lock
`configWriteLock`).

### 1. `GET /api/settings` (nova)

200:

```json
{
  "scope": "site_instance",
  "instanceDir": "<dir-da-instância>",
  "configDir": "<instanceDir>\\config\\opencode",
  "agentsMdFile": "<configDir>\\AGENTS.md",
  "agentsMdExists": false,
  "blockPresent": false,
  "settingsFile": "<repo>\\data\\settings.json",
  "opencodeConfigFile": "<caminho resolvido — SOMENTE o caminho>",
  "obsidian": {
    "vaultPath": "",
    "indexFile": "indice.md",
    "decisionsFile": "decisoes.md",
    "projectDir": "projetos/apartamento-agentes"
  },
  "defaults": {
    "vaultPath": "",
    "indexFile": "indice.md",
    "decisionsFile": "decisoes.md",
    "projectDir": "projetos/apartamento-agentes"
  }
}
```

- **fonte única dos valores efetivos** = servidor (FE não cacheia; F5/reabrir
  ⇒ GET restaura). `obsidian` = merge do `settings.json` com defaults
  (precedente `loadAgents` — campo a campo, em silêncio).
- `vaultPath` efetivo: valor válido do settings.json (string não-vazia após
  trim + caminho absoluto) vence; senão env `OBSIDIAN_VAULT_PATH` (trim);
  senão `""` (default D3 — NUNCA hardcode de caminho de usuário no código).
- `blockPresent` = par exato `apart-obsidian:start`→`end` presente no
  `AGENTS.md` da instância (informativo p/ FE; NUNCA dispara escrita).
  `agentsMdExists` = arquivo existe.
- **NUNCA lê/conteúdo do opencode.jsonc da instância** (tem apiKey inline —
  segredo): `opencodeConfigFile` traz SOMENTE o caminho resolvido.
- `settings.json` ausente/corrompo/campo inválido ⇒ defaults campo a campo em
  silêncio (nunca 5xx); 500 só p/ falha inesperada de filesystem (rede de
  segurança).

### 2. `POST /api/settings/obsidian/test` (nova)

Diagnóstico por item dos valores PROPOSTOS do form (não exige save).
Corpo flat — 4 strings obrigatórias:

```json
{ "vaultPath": "...", "indexFile": "...", "decisionsFile": "...", "projectDir": "..." }
```

- 400 corpo malformado/não-objeto/campo ausente ou não-string ⇒
  `{error: "corpo inválido — envie { \"vaultPath\", \"indexFile\", \"decisionsFile\", \"projectDir\" } como strings"}`.
- 200 `{ "ok": <bool>, "results": { "vault", "indexFile", "decisionsFile",
  "projectDir": { "status": "ok|aviso|erro|n/a", "reason": <string|null> } } }`
  — caminho ruim é **RESULTADO**, não erro HTTP. `ok` ⇔ `results.vault.status
  === 'ok'`. `n/a` = não avaliado porque o vault falhou (FE exibe discreto).
- **vault** — ordem determinística, reporta a PRIMEIRA falha:
  1. vazio após trim ⇒ `erro` `caminho vazio — informe o caminho do vault`;
  2. não absoluto (Windows: sem letra+`:` nem UNC `\\`) ⇒ `erro`
     `caminho inválido — informe um caminho absoluto`;
  3. não existe ⇒ `erro` `não encontrado`;
  4. existe mas não é diretório ⇒ `erro` `não é um diretório`;
  5. sem leitura ⇒ `erro` `sem permissão de leitura`;
  6. sem escrita ⇒ `erro` `sem permissão de escrita`; ok ⇒ tudo passa.
- **indexFile/decisionsFile** (só com vault `ok`; senão `n/a`): estrutural
  inválido (contém `/`, `\`, `..`, absoluto/com letra, vazio, >200 chars) ⇒
  `erro` `nome de arquivo inválido — use apenas o nome (sem pastas)`;
  existe e legível ⇒ `ok`; ilegível ⇒ `erro` `sem permissão de leitura`;
  **não existe ⇒ `aviso` `arquivo não encontrado no vault`** (não bloqueia
  save). Existe mas não é arquivo ⇒ `erro` `não é um arquivo`.
- **projectDir** (mesma regra de gate): estrutural inválido (vazio,
  absoluto, segmento `..`) ⇒ `erro` `caminho do projeto inválido — use
  caminho relativo dentro do vault, sem ".."`; com vault ok: diretório ⇒
  `ok`; arquivo ⇒ `erro` `não é uma pasta`; não existe ⇒ `aviso` `pasta não
  encontrada no vault`.
- **Read-only estrito**: apenas `stat`/`access` — NUNCA criar/modificar/
  apagar no vault (QA verifica hash/mtime antes/depois). Sem lock (operação
  imutável; concorrentes inofensivos — E8).

### 3. `PUT /api/settings/obsidian` (nova)

Corpo: **flat, 4 campos OBRIGATÓRIOS** (tudo-ou-nada — sem atualização
parcial):

```json
{ "vaultPath": "...", "indexFile": "...", "decisionsFile": "...", "projectDir": "..." }
```

Estados/respostas:

| Situação | Status | Body |
|---|---|---|
| Corpo malformado / não-objeto / campo ausente ou não-string | 400 | `corpo inválido — envie { "vaultPath", "indexFile", "decisionsFile", "projectDir" } como strings` |
| Campos de DADOS estruturalmente inválidos (`indexFile`/`decisionsFile`/`projectDir`; precedência sobre o gate do vault) | 400 | `campo "<campo>" inválido: <literal do §2 acima>` |
| `vaultPath` reprovado na gate (mesma ordem/literais do §2: vazio → absoluto → existe → diretório → leitura → escrita) | 400 | `caminho do vault inválido: <literal do §2>` — NADA é gravado |
| PUT concorrente (lock ocupado) | 409 | `operação de configurações em andamento — aguarde` (precedente `configWriteLock`) |
| Marcadores do `AGENTS.md` malformados (pré-validação) | 500 | `bloco delimitado do AGENTS.md da instância está malformado — corrija manualmente em <caminho>` — NENHUM arquivo tocado |
| Falha ao mkdir/gravar `data/settings.json` | 500 | `não foi possível gravar as configurações: <motivo curto>` |
| Falha ao gravar o bloco no `AGENTS.md` (após settings salvo) | 500 | `não foi possível gravar o AGENTS.md da instância: <motivo curto>` — settings.json permanece salvo; repetir o PUT é idêntico; sem rollback automático |
| Sucesso | 200 | `{ "ok": true, "note": "<literal D2 — abaixo>" }` — SEM echo dos valores (FE refaz GET) |

Literal do `note` do 200 (D2, aprovado pelo usuário; reload do serve :4096 =
hint na resposta, SEM auto-restart; constante `OBS_SAVE_NOTE` em
`server.js`):

> `Configuração salva na instância do site. Os agentes passam a usar esses
> caminhos a partir das próximas sessões — se não tiverem efeito, reinicie o
> serve do site (start-serve.ps1).`

Ordem de escrita (lock único cobre validação + escrita inteira, adquirido
antes do primeiro `await`; literais de precedência idênticos ao §2.3 do
handoff do Produto):

1. Validar corpo + campos (literais acima);
2. Gate do vault (§2, itens 1-6);
3. **Pré-validar estado do `AGENTS.md`** (ausente ⇒ modo criação; marcadores
   normais ⇒ anexar/substituir; malformado ⇒ 500 imediatamente, nada gravado);
4. `mkdirSync` recursive dos dirs de escrita (precedente `initChatDb`/
   `saveAgents`); falha ⇒ 500 antes de salvar;
5. Gravar `data/settings.json` (arquivo inteiro, JSON indent 2 — sobrescrita
   total; sem debounce — save explícito);
6. Gravar/atualizar o bloco no `<configDir>\AGENTS.md` (§4 abaixo).

Observação: os 4 campos são **dados** — nenhum campo do corpo entra em
caminho de escrita. O único alvo de escrita Markdown é a constante
`<configDir>\AGENTS.md`; a trava é estrutural, não dependente de sanitização.

### 4. Bloco delimitado no `AGENTS.md` da instância

Marcadores EXATOS, uma linha cada:
`<!-- apart-obsidian:start -->` / `<!-- apart-obsidian:end -->`.

Modos (decididos pela pré-validação, §3 passo 3):

- arquivo **ausente** ⇒ criar só o bloco (realidade atual da instância);
- existe **sem marcadores** ⇒ ANEXAR ao fim, precedido de linha em branco
  (conteúdo anterior byte-idêntico);
- **par exato start→end** ⇒ SUBSTITUIR somente o interior (marcadores
  preservados, resto byte-idêntico);
- **malformado** (fim antes de start, marcador órfão ou duplicado >1×) ⇒ 500
  na pré-validação, arquivo NUNCA tocado (correção manual pelo usuário).

EOL segue o arquivo (existente CRLF ⇒ `\r\n`; novo ⇒ `\n`). Conteúdo do
bloco (template D2 aprovado — valores vêm do settings):

```
<!-- apart-obsidian:start -->
## Obsidian — memória durável do site
- Vault: <vaultPath>
- Arquivo de índice: <vaultPath>\<indexFile>
- Arquivo de decisões: <vaultPath>\<decisionsFile>
- pasta do projeto: <vaultPath>\<projectDir>
Regras: antes de assumir fatos do projeto, abrir o <indexFile> e ler apenas a
nota da frente atual; fatos duráveis (decisões/arquitetura) são gravados
SOMENTE em <decisionsFile>, estilo telegráfico, 1 linha por fato; histórico
de chat NÃO vai para o Obsidian; nunca gravar segredos (senhas, tokens, API
keys, .env).
<!-- apart-obsidian:end -->
```

Preservação a restarts: o `Sync-Config` (`scripts\start-serve.ps1` l311-384)
copia SOMENTE `agents\*.md`, `opencode.jsonc`, `package*` e `auth.json` —
**NÃO toca `AGENTS.md`** ⇒ o bloco sobrevive a restarts do serve; reconfirme
no passo 0 da implementação (feito: ver handoff da branch).

### 5. Trava de escrita (estrutural — critérios 1 e 3)

Alvos permitidos e NADA MAIS (implementação `server.js`):

- `<repo>\data\settings.json` (+ env override `SETTINGS_DATA_FILE` p/ QA);
- `<configDir>\AGENTS.md` — `configDir = <instanceDir>\config\opencode`
  (constante; PUT cria dir via mkdir recursive).

`instanceDir = SERVE_SITE_DIR (path.resolve) | <repo>\.instance` — MESMA
regra de `agent-defs.js`/`bridge.js`; `.opencode-site\` NUNCA entra.
Proibido por construção nesta seção: `~\.config\opencode\**` (global),
`config-site\` (exceto a normalização D1-A já aplicada), `.opencode-site\`,
vault real, DB global, `bridge.js`, chat existente, `deploy-site.ps1`.
`git status`/`git ls-files` sem vazamento de `data/` ou `.instance/`
(gitignore já cobre).

> Update 2026-12-23 (demanda **orquestracao-fixa** — ver seção "Demanda
> orquestracao-fixa" no fim deste documento): a trava deste §5 foi AJUSTADA —
> o PUT passa a criar a estrutura padrão de orquestração NO VAULT (somente o
> AUSENTE: dir `<projectDir>`, `indexFile`, `decisionsFile`,
> `orquestracao.md`, `equipe-e-fluxo.md`); conteúdo existente do vault NUNCA é
> sobrescrito/modificado/apagado (a proibição acima vale para escrita fora
> dessa criação; GET e `/test` seguem read-only estritos). Além disso o
> roster de 7 agentes virou FIXO no código (auto-registro: cards canônicos
> nunca são removidos pelo sync).

### 6. Padrões repo (herdados — SEM mudanças)

405 `método não permitido`; 404 `rota não encontrada`; 400 `JSON inválido`/
`payload muito grande` (readBody 1MB); erros PT-BR; dispatch dedicado em
`handleApi` para `parts[0]==='api' && parts[1]==='settings'` (não colide
com `/api/chat*`, `/api/model*`, `/api/model-config`, `/api/agents/:id`);
boot log com `caminhos` nunca segredos.

### 7. Envs novas (QA isolamento — D5)

- `SETTINGS_DATA_FILE` — override do caminho do `settings.json` p/ QA 100%
  isolado (precedente `AGENTS_DATA_FILE`/`CHAT_DB_FILE`/`OPENCODE_CONFIG_FILE`).
- `OBSIDIAN_VAULT_PATH` — alimenta o default de `vaultPath` (trim; valor
  válido do settings.json vence o env; env vazio/ausente ⇒ `""`).
- Convenção de teste isolado (contrato §42): `PORT≥3123`, `SERVE_SITE_DIR`
  =temp, `SETTINGS_DATA_FILE`=temp, `AGENTS_DATA_FILE`=temp,
  `OPENCODE_CONFIG_FILE`=fixture temp, `OPENCODE_AGENTS_DIR`=temp; guards
  hash+mtime de `~\.config\opencode\**` e do vault de teste; produção
  3000/4096/8080 intacta antes/depois; portas de teste livres ao fim.

### 8. fora de escopo (não reabrir)

Entregas 2/3 (funcionalidade Agentes/Provedores); auto-restart do serve
4096; OpenCode principal/DB global; `bridge.js`; chat existente;
`deploy-site.ps1`; `git push` (demanda de higiene apiKey é pré-requisito
antes); escrita em `config-site\` além da normalização D1-A; persistência de
overrides de modelo em `config-site\` (futuro "Provedores").

> Update 2026-12-23: a funcionalidade "Agentes" (modelo + prompt por
> agente) foi entregue como demanda própria **config-agentes-modelos** —
> ver a seção "Demanda config-agentes-modelos" no fim deste documento.
> "Provedores" (persistência em `config-site\`) segue fora de escopo.

## Demanda config-agentes-modelos (2026-12-23) — seção vigente

Configuração de MODELO e de PROMPT por agente na tela "Configurações" do
site (**Entrega 2** — a Entrega 1 é a config-obsidian acima, INTACTA:
`GET /api/settings`, `POST /api/settings/obsidian/test` e
`PUT /api/settings/obsidian` sem mudanças). Rotas novas dentro do
dispatcher dedicado `/api/settings*` existente (`handleSettingsApi`) —
**SEM guard 503 serve_down** (file-based; funciona com serve :4096 fora
do ar). Fonte: arbitragem do Tech Lead congelada no `contrato.md` da
demanda (v2.0, 2026-12-23) e `handoff-produto.md` (EB1-EB17, ACs).
BE = `server.js` + `agent-defs.js` (novo export `frontmatterRaw`;
`scanDefs`/`nameFor`/`readAgentFile` inalterados) +
`scripts\start-serve.ps1`.

### 1. `data\agent-overrides.json` — fonte de sobrevivência

Shape CONGELADO: `{ "globalModel": "<modelo>"|null, "agents": { "<id>": { "model": "<modelo>", "prompt": "<texto>" } } }`
— campos `model`/`prompt` Só existem quando há override (ausente = não
tocado; `null` no input limpa; `prompt: ""` é válido — corpo vazio);
`globalModel` é sempre string ou null no arquivo. Auto-limpeza: arquivo
REMOVIDO quando o estado fica no-op. Leitura ausente/corrompida/ilegível
⇒ degrada campo a campo p/ "sem override" **em silêncio** (EB14). Escrita
via `mkdirSync recursive` + `.tmp` + rename. env `AGENTS_OVERRIDES_FILE`
(trim; mesmo padrão de `SETTINGS_DATA_FILE`) ⇒ QA 100% isolado; default
`<repo>\data\agent-overrides.json` (gitignored via `data/`). **Nunca
gravar segredos; jsonc (apiKey) jamais é ecoado.**

### 2. `GET /api/settings/agents` (nova; read-only, SEM lock)

200 `{ "agents": [ { id, name, model, overridden, description, mode, color,
permissions, prompt, modelInFrontmatter } ] }` — 7 itens ALFABÉTICOS
(fonte `scanDefs()`, sem hardcode; `.md` malformado/ilegível ⇒ agente
AUSENTE — silêncio consolidado). `model` efetivo = `agent.<id>.model` do
config resolvido via `opencodeConfigFile()` (string|null — MESMA resolução
do `GET /api/model-config`); `overridden` = boolean (qualquer override em
`data\` — model e/ou prompt); `permissions` linhas VERBATIM do bloco
(ausente ⇒ `[]`); `prompt` corpo EFETIVO verbatim (override de `data\` tem
precedência sobre o md da instância — EB6); `modelInFrontmatter` = chave
top-level `model:` no cabeçalho (D1-A — aviso explícito na UI). Erro:
config ilegível ⇒ 500 com MESMO literal do `GET /api/model-config`
atual (`cfg.error`). Lista de modelos e `globalModel` NÃO duplicados
(fonte única: `GET /api/model-config`).

### 3. `PUT /api/settings/agents` (nova)

Corpo TUDO-OU-NADA: `{ "globalModel": "<modelo>"|null, "agents": { "<id>":
{ "model": "<modelo>"|null, "prompt": "<texto>"|null } } }` — campos
opcionais; ao menos um presente; `null` limpa; ausente não toca; chaves
desconhecidas IGNORADAS (leniente). Sem ação efetiva ⇒ `200 { ok: true }`
SEM note e SEM tocar arquivo (precedente modelConfigPut).

Ordem CONGELADA: lock (antes do primeiro await) ⇒ `readBody` (yield
`setImmediate` — alcanza o 409 de concorrente) ⇒ FASE A estrutural
(tipos; teto de prompt) ⇒ FASE B semântica por id ALFABÉTICO (`agente
desconhecido`; whitelist preguiçosa — limpar/nular NÃO depende da lista)
⇒ (3) `data\` (persistence-first) ⇒ (4a) jsonc da instância (merge
cirúrgico estendido; `globalModel` só quando o patch tocou) ⇒ (4b) md do
agente (SOMENTE corpo — frontmatter VERBATIM byte a byte, D4; prompt
`null` restaura o estado versionado; alvo ausente ⇒ nada a limpar) ⇒
`200 { ok: true, note }` SEM echo (FE refaz GET). Prompt NORMALIZADO na
origem (CRLF→LF + `\n` único final — EB17): `data\` e md recebem o MESMO
corpo ⇒ round-trip byte-idêntico.

Literais CONGELADOS (não parameterizar):

| Situação | Status | Literal |
|---|---|---|
| corpo/tipos inválidos | 400 | `corpo inválido — envie { "globalModel": "<modelo>"\|null, "agents": { "<id>": { "model": "<modelo>"\|null, "prompt": "<texto>"\|null } } }` |
| prompt > 200000 chars | 400 | `prompt inválido — envie uma string de até 200000 caracteres` |
| id fora da whitelist | 400 | `agente desconhecido: <id>` |
| modelo fora de `MODEL_ID_RE`/whitelist | 400 | `modelo indisponível: <modelo>` (o erro leva o MODELO) |
| lista de modelos indisponível | 503 | `lista de modelos indisponível — tente novamente.` |
| lock ocupado (compartilhado) | 409 | `operação de configuração em andamento — aguarde` |
| falha data\ / jsonc | 500 | `não foi possível gravar a configuração: <motivo ≤120>` |
| falha md (e só md) | 500 | `não foi possível aplicar o prompt do agente: <motivo ≤120>` (override em `data\` PERMANECE — retry idempotente, sem rollback automático) |
| JSON inválido/payload grande | 400 | via `readBody` (`JSON inválido` / `payload muito grande`) |

`note` de sucesso (CONGELADO): `Configuração salva. As mudanças de modelo
e de prompt valem após reiniciar o serve do site
(scripts\start-serve.ps1) — o site não reinicia o opencode automaticamente.`

### 4. `DELETE /api/settings/agents/<agent_id>` (nova)

POR agente; MESMO lock; ordem CONGELADA: whitelist `scanDefs()` (inválido
⇒ 400 `agente desconhecido: <id>` — o segmento é CRU, nunca compõe
caminho; só ids da whitelist chegam ao `path.join`) ⇒ (1) remove a entrada
de `data\` (+ auto-limpeza/arquivo removido se no-op) ⇒ (2) restaura o md
da instância a partir da cópia limpa `config-site\agents\<id>.md`
(frontmatter+corpo BYTE-A-BYTE ao estado versionado; alvo ausente ⇒ skip)
⇒ (3) merge cirúrgico remove `agent.<id>.model` do jsonc SOMENTE se
existir (objeto/container vazios removidos; `globalModel` NÃO tocado) ⇒
`200 { ok: true }` SEM echo e SEM note. Sem override ⇒ 200 idempotente (as
3 etapas rodam sempre; cada uma é no-op quando não há o que fazer).
Falhas de escrita ⇒ 500 `não foi possível gravar a configuração: <motivo>`
(data\ pode já ter gravado — retry idempotente).

Dispatcher (partes ≥ 5 com travessias `/` literais, métodos errados etc.):
405 `método não permitido`; 404 `rota não encontrada`.

### 5. `scripts\start-serve.ps1` — reaplicação no start (irmão do Sync-Config)

Após `Sync-Config` (que RESETA a instância) e ANTES do spawn do serve, a
função nova `Apply-Agent-Overrides` reaplica os overrides de
`data\agent-overrides.json` (env `AGENTS_OVERRIDES_FILE` ou default —
mesma resolução do BE):

- Arquivo AUSENTE ⇒ silêncio total (no-op, zero escrita); CORROMPIDO ⇒
  warning ALTO + **start SEGUE** (nunca lança; conteúdo jamais impresso);
- `globalModel` string ⇒ `model` top-level do jsonc da instância;
  `globalModel` null ⇒ **NÃO toca o jsonc** (null é ambíguo — "nunca
  definido" vs "limpo no PUT"; apagar destruiria o model versionado);
- `agents.<id>.model` string ⇒ `agent.<id>.model` do jsonc (container
  criado se faltar); id fora de `^[a-z0-9-]+$` ⇒ warning + skip (guard
  de path-safety);
- `agents.<id>.prompt` string (inclusive `""`) ⇒ substitui o CORPO do md
  da instância preservando o frontmatter VERBATIM byte a byte (espelho
  do `frontmatterRaw` do `agent-defs.js`; cadeia de fonte [md da
  instância, `config-site\agents\<id>.md`] — seeding quando ausente);
- escrita jsonc: `ConvertTo-Json -Depth 32` + `\n` final, UTF8 SEM BOM,
  `.tmp` + `Move-Item -Force`; nunca altera `SyncOk`;
- **Paridade comprovada** por harness local
  (`demandas\config-agentes-modelos\ps-paridade\`): `Get-AgentFmRaw` ==
  `frontmatterRaw` em 8 fixtures (LF/CRLF/BOM/malformado/sem EOL/FM
  vazio) e md com acentos BYTE-IDÊNTICO ao esperado do BE (sha256).

### 6. Convergência com a rota antiga (D2-A)

`GET|PUT /api/model-config` e `/api/model*`: rotas/shapes/literais
**INALTERADOS** (consumidor congelado `chat.js:780-797`). Únicas
mudanças: (1) `PUT /api/model-config` passa a gravar os mesmos overrides
em `data\agent-overrides.json` (helper compartilhado — fluxo ÚNICO de
escrita; estado imediatamente visível em `GET /api/settings/agents` e no
próprio `GET /api/model-config`); (2) as três rotas de escrita novas + a
antiga compartilham o lock `configWriteLock` (concorrente ⇒ 409
`operação de configuração em andamento — aguarde`).

### 7. Envs novas + QA

- `AGENTS_OVERRIDES_FILE` — arquivo de overrides em `data\` (trim; env
  vazia/ausente ⇒ `<repo>\data\agent-overrides.json`).
- Convenção de teste isolado (contrato §42): `PORT≥3123`,
  `SERVE_SITE_DIR`=temp, `AGENTS_OVERRIDES_FILE`=temp,
  `OPENCODE_CONFIG_FILE`=fixture temp, `OPENCODE_AGENTS_DIR`=temp;
  produção 3000/4096/8080 intacta antes/depois; portas de teste livres
  ao fim.
- Smoke isolado (porta 3199): **86/86 checks PASS**, incluindo 409 de
  lock determinístico — artefatos em `demandas\config-agentes-modelos\smoke\`.

### 8. Decisões locais de BE (sem mudança de contrato)

- Serialização PS 5.1 (`ConvertTo-Json`) difere FORMATAÇÃO do
  `JSON.stringify` do BE no jsonc (cosmética; sem impacto semântico — o BE
  reformatará no próximo PUT e o Sync recopia no start seguinte).
- Leituras no PS via `ReadAllBytes` + `UTF8.GetString` (NÃO remove BOM —
  byte-fidelity mesmo com arquivo BOM-prefixed) e escritas UTF8 sem BOM.
- `scanDefs()` sombra parcialmente quando o dir de agents da instância
  existe com só alguns `.md` (em operação normal o Sync preenche todos os
  7 antes do spawn — listagem completa).

## Demanda orquestracao-fixa (2026-12-23) — seção vigente

Duas entregas pedidas pelo usuário: (1) a orquestração padrão dos 7 agentes
fica FIXA no código; (2) ao configurar o vault no `PUT
/api/settings/obsidian`, o site cria automaticamente a estrutura padrão de
orquestração no vault. Ajusta a seção "Demanda config-obsidian" (trava do §5
+ sequência/note do §3) e o auto-registro de agentes (README "Criando um
agente real"). BE = `server.js` + `agent-defs.js`; FE sem mudança (o 200 do
PUT já exibe o `note` retornado).

### 1. Roster fixo de 7 agentes (código)

- `agent-defs.js` ganha `CANONICAL_DEFS` (Object.freeze, 7 entradas
  `{id, description, mode, color}` espelhando o frontmatter de
  `config-site/agents/*.md`) e `withCanonical(defs)` — merge em que a def
  escaneada VENCE por id (o arquivo é a fonte mais rica) e ids canônicos
  ausentes do scan entram com o fallback hardcoded; resultado ordenado por id
  (mesma ordem do `scanDefs`). `module.exports` aditivo (bridge.js não usa).
- `server.js syncAutoAgents` passa a usar `withCanonical(scanDefs())`:
  - **CRIAÇÃO**: os 7 cards canônicos existem sempre — mesmo com o diretório
    de defs vazio/ausente/mudou (role = descrição canônica truncated;
    emoji/nome via `nameFor`/`emojiFor`; demais campos idênticos à criação
    atual);
  - **REMOÇÃO**: auto-cards canônicos NUNCA são removidos (`defIds` resultante
    sempre os contém); def removido só remove o card automático NÃO canônico
    (comportamento anterior preservado para defs extras);
  - Cards manuais (`POST /api/agents`) e fix R7 (adoção de defId por nome)
    INALTERADOS; `DELETE /api/agents/<id>` de card canônico continua 200, mas
    o próximo sync o recria (self-healing = "fixo"); rotas `/api/agents` sem
    mudança de shape/status.
- `bridge.js` INALTERADO (segue com `scanDefs` puro — o espelhamento deriva
  dos defs reais do runtime).

### 2. Estrutura padrão de orquestração no vault (PUT obsidian)

Alvos — criados SOMENTE se AUSENTES; existentes são byte-idênticos após o
PUT (nunca sobrescritos/modificados/apagados):

1. `<vault>\<projectDir>\` (dir, `mkdir recursive`);
2. `<vault>\<indexFile>` — template mínimo: `# Índice` + wikilinks para as 2
   notas de orquestração (em `<projectDir>/`) e para `<decisionsFile>`;
3. `<vault>\<decisionsFile>` — template mínimo: `# Decisões` + convenção de
   log `AAAA-MM-DD | tópico: decisão seca`;
4. `<vault>\<projectDir>\orquestracao.md` — template canônico: visão geral +
   tabela dos 7 fixos + pipeline hub-and-spoke + handoffs;
5. `<vault>\<projectDir>\equipe-e-fluxo.md` — template canônico: equipe +
   fluxo de delegação + handoffs.

- Conteúdo = constantes no código (orquestração FIXA); wikilinks derivam dos
  campos do settings (basenames sem `.md`; caminho do projeto normalizado
  com `/`).
- Sequência do PUT (D2 v2): validar corpo -> gate vault -> validação dos
  campos -> pré-validar marcadores do AGENTS.md -> mkdir dirs ->
  **estrutura no vault** -> gravar settings.json -> gravar bloco. Falha de fs
  na estrutura => `500` `não foi possível criar a estrutura de orquestração
  no vault: <motivo>` SEM nenhum estado persistido (settings/AGENTS.md
  intactos); repetir o PUT é idempotente.
- `OBS_SAVE_NOTE` (literal do `note` do 200): texto anterior + "A estrutura
  padrão de orquestração é criada no vault quando ausente — conteúdo
  existente nunca é sobrescrito."
- GET `/api/settings/obsidian` e `POST /api/settings/obsidian/test`:
  INALTERADOS (read-only estrito).

### 3. QA

- Smoke isolado (porta 3199, `--no-sim`, envs isoladas `AGENTS_DATA_FILE`/
  `SETTINGS_DATA_FILE`/`CHAT_DB_FILE`/`OPENCODE_AGENTS_DIR`=temp vazio/
  `SERVE_SITE_DIR`=temp/`OPENCODE_SITE_PORT`=4097/`AGENT_SYNC_MS`=2000):
  (a) 7 cards canônicos criados com defs vazio; (b) DELETE de card canônico +
  sync ⇒ recriado; DELETE de def NÃO canônico remove o card (legado
  preservado); (c) PUT obsidian cria a estrutura no vault temp; re-PUT após
  edição do usuário preserva o conteúdo existente byte a byte; (d) produção
  3000/4096 intacta antes/depois; portas de teste livres ao fim.

## Demanda reconciliacao-estado-orfao (2026-12-24) — seção vigente

Nota: o bridge passa a emitir `status: "error"` com detail de reconciliação — núcleo EXATO `Interrompida por restart do servidor — re-delegação necessária` (montagem byAgent `Sessão "<título>" — <núcleo>`; global `<núcleo> — sessão "<título>"`) — quando a sessão do card está AUSENTE do mapa vivo do serve (ocioso), o último part é não-terminal e `quiet` (último part) excede a franquia (R-REC); shape do payload inalterado (`{status, task, waitingFor?, insights?, stats?}`), `'error'` já consta em `VALID_STATUS`, e o estado reconciliado NUNCA carrega `waitingFor` (omissão no push — o FE guarda com `status==='esperando' && waitingFor`, `public/app.js:3048-3052`; o merge do server preserva valor antigo por design, `server.js:248-258` — campo zumbi invisível, AC6).

### 1. Envs novas (bridge)

| Env | Default | Uso |
|---|---|---|
| `BRIDGE_SITE_API` | `http://localhost:3000` (invariante) | base da API do site consumida pelo bridge; override SOMENTE para instâncias isoladas de teste (precedente QA: porta ≥ 3123) — Q1 (handoff Produto §5.2) |
| `BRIDGE_ZOMBIE_GRACE_SECONDS` | resolvida de `BRIDGE_IDLE_SECONDS` (default 120), mín. 1s | franquia R-REC em segundos; ausente/NaN/≤0 ⇒ fallback (AC8, padrão T19) |

Consome (read-only) `GET http://127.0.0.1:{OPENCODE_SITE_PORT||4096}/session/status` — mapa vivo do serve (shape congelado no contrato chat §2: ocioso ⇒ chave ausente; `busy`/`retry` ⇒ entrada); timeout interno 4000 ms; qualquer falha (≠200, formato inválido, rede, timeout) ⇒ reconciliação OFF (R-REC4 — sem causa verificável, sem falso-positivo).

### 2. Comportamento (R-REC) e QA

- Precedência unificada em `decideLastPart`: 1 `truncated` > 2 R-REC > 3 (R5 ∨ R4) > 4 `esperando` > 5 R2 > 6 `done`/`idle`. `busy`/`retry` nunca reconcilia (AC5b); terminal não é sticky — recuperação natural no tick seguinte, sem marcador persistido (R-REC5/AC7); determinismo (R-REC12).
- Gate busy no R4 (demanda fix-travado-busy-gate, 2026-12-24): com o mapa vivo disponível, sessão `busy`/`retry` NÃO dispara `Travado — ...` em R4 (cai em `esperando`/R2); entry ausente/idle/outro tipo ou mapa indisponível (falha/timeout ⇒ null) ⇒ R4 legacy idêntico a 3de4a9e. Strings normativas, tetos e precedência inalterados; R5 intocado.
- Tiebreaker canônico "último part": `ORDER BY time_updated DESC, id DESC` APENAS nas queries de part (`isLastPartInFinalizedMessage`, `globalState`, `agentState`); queries de sessão inalteradas.
- `server.js`, rotas e endpoints: NENHUMA mudança (contrato.md v1.0 — bridge-only). Diff da demanda: `bridge.js` + esta seção.
- QA: instância isolada portas 3125 (site) / 3128 (stub serve+mapa); bridge SEMPRE via cópia com API reescrita (`make-bridge-copy.js` ⇒ `bridge-harness.js`) ou `BRIDGE_SITE_API` setada — NUNCA o `bridge.js` do repo direto (default `:3000` = produção; incidente de contaminação 2026-12-24 registrado no handoff da demanda). Gates: `verify-string` (núcleo byte a byte), `decision-rrec` (26 casos), `run-legacy` (regressão ≡ baseline), `run-live` (P0–P7/AC1–AC8).

## Demanda fallback-provedor-cota (2026-12-24) — seção vigente

Nota: fallback de provedor/cota POR agente. O site detecta erro de provedor/quota em turnos de chat (fast-path no `POST /api/chat/message` + scan read-only dos DOIS DBs opencode), deriva `from`→`to` do config vivo, consulta o guard (`modelGetState`) e decide o estado do agente: `active` (retentiva única com injeção `model:{providerID,modelID}`), `failed` (sem alvo: `from==to`/sem `to` — borda 13; retentiva falhou; ou filha órfã — borda 9/AC-10: pai já seguiu, sem probe/retentiva) ou `blocked` (guard não-`online`). Estado em memória (`Map<defId,state>` — zerado em restart de processo). Rotas novas `GET /api/fallback` e `POST /api/fallback/dismiss`; evento SSE `fallback`. Diff da demanda: `server.js` + esta seção (contrato FE congelado no handoff front-end da demanda).

### 1. Estado e máquina de episódios (§1)

- Shape por defId: `{state, from, to, reason:'quota'|'provider', episodeId:'fb_'+uuid, at:ISO8601, dismissedEpisodeId, sessionId?, retryOfMessageId?}` — `state∈{active,failed,blocked}`; `from`/`to` `string|null`.
- Classificação (§4 decisão 4 — NUNCA depende de string exata de cota): `MessageAbortedError`/`AbortError` ⇒ NUNCA dispara (abort manual — decisão 2); `reason='quota'` quando o haystack (`error.name` + `data.message` + `status:<code>`, lowercased) casa `/quota|rate.?limit|too many requests|\b429\b/`; senão `'provider'`. `finish=length` NÃO é erro.
- Derivação (`fallbackResolveModels` — config vivo, nunca hardcode): `to` = `json.model` global (precedência `OPENCODE_CONFIG_FILE` > instância > global); `from` = `observed.model ?? observed.providerID+'/'+observed.modelID ?? agent.<defId>.model ?? global`. Sem `to`, `from==to` ou shape inválido (reprovado em `MODEL_ID_RE`) ⇒ episódio `failed` (borda 13 — troca às cegas proibida). Config ilegível/malformado ⇒ mesma borda 13.
- Single-flight por agente (`fallbackRetryInFlight`): erro DURANTE retentiva é suprimido (AC-07); ids das mensagens geradas pela retentiva entram em `fallbackSeen`/`fallbackRetryGenerated` (FIFO cap 2000 — AC-08: erro da retentiva nunca re-dispara; o scan os pula).
- Borda 7 (erro novo do usuário durante `active`): renova `episodeId`+`at`+`reason`; `from`/`to`/`retryOfMessageId` CONGELADOS; `dismissedEpisodeId` antigo ≠ novo `episodeId` ⇒ bolha do FE reaparece; sem novo probe/retentiva.
- Borda 1: probe do guard NOVO por episódio (sem cache). Borda 5 (usuário parou a retentiva): episódio TERMINA; estado prévio permanece intacto; sem notificação; nunca re-dispara.

### 2. Rotas (§2)

- `GET /api/fallback` — SEMPRE 200 `{agents:{<uuidDoCard>:state}}` (chave = uuid do card — o FE casa por `agent.id`); poda preguiçosa de defIds sem card vivo (AC-28).
- `POST /api/fallback/dismiss` — corpo `{agentId}` (uuid do card OU defId — `resolveSiteAgentId`): 200 `{ok:true}` IDEMPOTENTE; sem estado ⇒ 200 no-op; dismiss marca o episódio CORRENTE em `dismissedEpisodeId`; repeat do mesmo episódio ⇒ no-op SEM novo emit. Desconhecido ⇒ 404 `FALLBACK_AGENT_NOT_FOUND`; corpo ausente/malformado ou `agentId` não-string ⇒ 400 `FALLBACK_BODY_INVALID`.
- `POST /api/fallback/__test` — SOMENTE com a env `FALLBACK_TEST_HOOK` setada (gate POR requisição; sem env ⇒ 404 `rota não encontrada` — indistinguível de rota inexistente). Modos (§9): `notify` (sem `sessionId`) — pipeline SEM cleanup/retentiva (guard+derivação+estado; guard online ∧ from≠to simula `active`), ESPERA e responde `{ok:true,mode:'notify',state}`; `cycle` (com `sessionId`) — pipeline completo (cleanup+retentiva) em background, responde imediata `{ok:true,mode:'cycle',started:true}`. Opcionais: `messageId`, `error{name,data}` (erro sintetizado — default quota). Conteúdo do erro do hook NUNCA é logado (AC-23).
- `POST /api/fallback` ⇒ 405 `{error:'método não permitido'}`; demais não casadas ⇒ 404 `{error:'rota não encontrada'}`.

### 3. SSE `fallback` (§3)

- Evento `fallback` no `/stream`: payload mínimo `{type:'fallback', agentId}` — uuid do card quando resolvível, senão o defId. O FE NÃO consome o payload (re-consulta `GET /api/fallback`). Emitido em QUALQUER mudança (set/update/clear/dismiss/reset/restart).

### 4. Detecção — fast-path + scan dual-read (§4)

- Fast-path: `noteModelErrorIn200` (ponto de checagem estrutural já existente — portabilidade-instancia §6) passa a disparar `fallbackHandleEpisode` fire-and-forget no `info.error` nos DOIS ramos do `POST /api/chat/message` (ramo-real: DB principal/`httpCall`; ramo-chat isolado: DB do site/`serveHttp`). ctx = `{agentId, messageID, text, dbFile, viaMain}`; `observed` = info da mensagem assistant; `assistantMsgId` = `info.id`.
- Scan (`fallbackScanTick`, timer unref a cada `FALLBACK_SCAN_MS=3000`): lê os DOIS DBs read-only (site `<SERVE_SITE_DIR>/data/opencode/opencode.db` + `OPENCODE_MAIN_DB`), só agentes do site (`JOIN session` — `session.agent IN defs`), `time_updated` > cursor, teto `FALLBACK_SCAN_LIMIT=500` por DB/tick. Cursores MONOTÔNICOS (máximo do `time_*` visto), nascem em `Date.now()` no boot — mensagens antigas NÃO disparam episódio retroativo.
- Resets (§1) no scan: assistant de SUCESSO (`data.role='assistant'` ∧ `data.finish` presente ∧ `finish!=='length'`, sem erro, NÃO em `fallbackRetryGenerated`) limpa o estado do defId; sessão NOVA top-level criada após o boot (`parent_id` vazio; cursor próprio `fallbackScanSessionCursor`) limpa o estado do agente.
- DB ilegível/ausente ⇒ tick degradado (o seguinte tenta de novo) — nunca derruba o site; handle NOVO readOnly por chamada (AC-22: arquivo NUNCA aberto p/ escrita).

### 5. Guard + retentiva única (§5/§7)

- Guard (AC-06): `modelGetState()` NOVO por episódio; SOMENTE `online` retenta — `offline`/`parando`/`iniciando`/`erro`/falha ⇒ `blocked` (nunca troca às cegas).
- Retentiva (§7): cleanup do turno falhado — (1) `revert` da mensagem (best-effort, cobre patchings de arquivo; falha/indisponibilidade NÃO bloqueia o passo seguinte), (2) DUPLO `DELETE` assistant+user via serve, 404=OK (semântica real do 1.18.18 MEDIDA pelo QA — o 2xx do `revert` NÃO remove mensagens; achado F1), (3) verificação empírica da remoção via releitura read-only do DB (Franquia p/ race de escrita; mensagem ainda presente ⇒ `failed` — nunca reenviar por cima de turno sujo); `viaMain` seleciona o endpoint. Depois: reenvio do ÚLTIMO turno do usuário com `model:{providerID,modelID}` injetado; o desfecho decide `active`/`failed` (cleanup falho ⇒ `failed` + notificação). `providerID`/`modelID` = split de `to` no PRIMEIRO `/` (revalidado em `MODEL_ID_RE` na injeção).
- Injeção (§8/AC-21): POST de mensagem com estado `active` ganha `model` no body nos DOIS ramos; fora do fallback o body segue INALTERADO. A precedência do runtime faz o override vencer SEM tocar config (AC-20 — o site NUNCA escreve no config do opencode).

### 6. Hooks de ciclo de vida (AC-27/AC-28)

- `PUT /api/settings/agents`: entradas com `model` DEFINIDO (`e.model!==undefined`) limpam o estado do defId (troca de modelo derruba o episódio — prompt-only/globalModel-only NÃO limpam).
- `DELETE /api/settings/agents/<agent_id>` + remoção no loop do `syncAutoAgents`: purge do estado + emit (AC-28).
- Restart do serve (`runServeRestartLoop` e `settingsOpencodeRestart`, ramo up): `fallbackResetRuntime()` — mantém `active`, deleta `failed`/`blocked` + emit. Restart de PROCESSO zera o Map naturalmente.

### 7. Envs e constantes

- NOVA: `FALLBACK_TEST_HOOK` (liga o `__test` por requisição). Consumidas (existentes): `OPENCODE_MAIN_DB`, `OPENCODE_CONFIG_FILE`, `SERVE_SITE_DIR`, `OPENCODE_SITE_PORT`. Constantes internas: `FALLBACK_SCAN_MS=3000`, `FALLBACK_SCAN_LIMIT=500`, `FALLBACK_DEDUP_CAP=2000`.

### 8. QA — pontos de verificação

- Smoke BE executado (2026-12-24, isolado: porta 3199, envs temp — `AGENTS_DATA_FILE`/`SETTINGS_DATA_FILE`/`CHAT_DB_FILE`/`SERVE_SITE_DIR`/`OPENCODE_CONFIG_FILE` SEM BOM/`OPENCODE_MAIN_DB` inexistente — `--no-sim`, `FALLBACK_TEST_HOOK=1`): (a) GET vazio ⇒ 200 `{agents:{}}`; (b) `dismiss {}` ⇒ 400 `FALLBACK_BODY_INVALID`; desconhecido ⇒ 404 `FALLBACK_AGENT_NOT_FOUND`; `POST /api/fallback` ⇒ 405; (c) `__test notify` (guard online; global `acme/model-a` ≠ agent `acme/model-b`) ⇒ `active` com shape completo (§1); dismiss por uuid ⇒ 200; 2º notify ⇒ renovação borda 7 (`from/to` congelados, novo `episodeId`, `dismissedEpisodeId` antigo ⇒ bolha reaparece); (d) config COM BOM (parse falha) ⇒ `failed` borda 13 (`from/to:null`) — degradação correta; (e) logs `[fallback]` sem conteúdo de erro (AC-23); (f) sem processos órfãos nas portas ao fim.
- Pendente QA (requer serve+sessão reais — ciclo completo): cleanup/revert (body do revert + `DELETE`), nomes de campo REAIS da mensagem falha (`data.model`/`providerID`/`modelID` consumidos via `observed`), forma dos parts (`tool`/`tool.name`), sinal de sucesso do scan (`finish` vs `time.completed`), modo `cycle` com `sessionId` real, injeção real nos dois ramos do POST 200, SSE+FE end-to-end, purge com card real removido.
- Limitações conhecidas (registros p/ QA): (1) erros ANTERIORES ao boot não disparam (cursor nasce em `Date.now()`) — por design; (2) reset de sessão nova cobre apenas sessões top-level (filhas não resetam — borda 9); (3) `__test cycle` com `sessionId` inexistente ⇒ `failed` no pré-voo (sem crash).

## Demanda config-provedores (2026-12-25) — seção vigente

Entrega 3 — Configurações → Provedores: CRUD de provedores + gestão segura de
chaves em 3 camadas (base versionada / overrides / segredos `.env`) + migração do
controle do Qwen4 do chip do HUD (`#chip-model`) para o card `basalt`. Contrato
congelado pelo Tech Lead com base na spec do Produto (44 ACs) e nas decisões do
usuário de 2026-12-25: gate **P1 — opção A** (+ 3 ajustes obrigatórios:
`DisableDelayedExpansion`, saneamento de valores no BE, gerador do `.cmd`
respeitando `PROVIDER_SECRETS_FILE`), **P2** (+ invalidação do cache de modelos
em PUT/DELETE de provedor), **P3** (manter `#chip-model-live` intacto) e
**D1–D9 aprovados** (+ detalhe D2: npm pré-preenchido no form do FE; detalhe D5:
chave curta no jsonc ↔ id completo na API). **Fora de escopo:**
`E:\Obsidian\Cofre-opencode\`, `AGENTS.md` global, `git push`, edição direta na
`main`, produção (`:3000`/`:4096`/`:8080` — QA jamais aciona o Basalt real).

### 0. Convenções transversais (literais congelados — precedentes do repo)

- Rotas novas vivem DENTRO de `handleSettingsApi` (`parts[1] === 'settings'`); SEM
  guard 503 de serve (settings é file-based — funciona com serve `:4096` fora do
  ar). Literais do dispatcher: método errado ⇒ 405 `método não permitido`; rota
  inexistente / partes ≥ 5 com travessias ⇒ 404 `rota não encontrada`.
- Corpo via `readBody`: JSON malformado ⇒ 400 `JSON inválido`; > 1 MB ⇒ 400
  `payload muito grande`.
- **Lock de escrita ÚNICO compartilhado** `configWriteLock` (settings/agents/
  providers): ocupado ⇒ 409 `operação de configuração em andamento — aguarde`
  (adquirido ANTES do primeiro await). GETs e `POST .../test` são read-only, SEM
  lock. O lock do engine (`modelState.phase`, rotas `/api/model*`) é
  INDEPENDENTE — nenhum 409 cruzado entre engine e settings.
- **Segredo**: o valor de chave NUNCA aparece em resposta de API, log, erro ou
  Obsidian — apenas nomes de variável de ambiente e booleanos (`hasKey`).
- Config ilegível ⇒ 500 `não foi possível ler a configuração do opencode:
  <motivo ≤120>` (mesmo literal do `GET /api/model-config`; variantes existentes:
  `JSON malformado`, `formato inesperado`). Falha de ESCRITA ⇒ 500 `não foi
  possível gravar a configuração: <motivo ≤120>` (precedente `modelConfigWriteErr`).
- **Id de provedor**: `^[a-z0-9][a-z0-9-]{0,63}$` (minúsculo; sem
  underscore/ponto/barra/`..`); segmento CRU da URL, jamais compõe caminho;
  inválido ⇒ 400 `provedor desconhecido: <id>` (não diferencia "inválido" de
  "inexistente" — não vaza informação).
- **Id de modelo**: `MODEL_ID_RE = /^[a-z0-9-]+\/[a-z0-9._-]+$/` — forma COMPLETA
  `provider/model` (mesma forma dos `items` de `/api/model-config`).

### 1. `GET /api/settings/providers` (nova — read-only, SEM lock)

**200**:

```json
{
  "providers": [
    {
      "id": "basalt",
      "name": "Basalt (local)",
      "npm": "@ai-sdk/openai-compatible",
      "baseURL": "http://127.0.0.1:8080/v1",
      "models": ["basalt/qwen4"],
      "hasKey": false,
      "isLocalManaged": true,
      "custom": false,
      "overridden": false
    }
  ]
}
```

- Campos por item: `id` (string); `name` (string — display; default do config ou do
  override); `npm` (string|null — null quando o provedor base não declara);
  `baseURL` (string|null); `models` (array de strings na forma COMPLETA
  `provider/model` — D5); `hasKey` (bool — D8: `true` somente quando há variável
  NÃO-VAZIA `APART_PROV_<ID>_KEY` no `.env` resolvido; `basalt` local ⇒ `false`);
  `isLocalManaged` (bool — `true` apenas para o provedor casado com o engine local
  gerenciado pelo site, hoje `basalt`); `custom` (bool — `true` para provedores
  criados via UI/override); `overridden` (bool — `true` para provider da base
  patcheado por `provider-overrides.json`).
- **Composição da lista (determinística)**: (a) providers resolvidos via
  `opencodeConfigFile()` (resolução de 3 níveis existente — em operação normal, a
  instância ⇒ `basalt`), na ordem do config; depois (b) customs de
  `data\provider-overrides.json` em ordem ALFABÉTICA por id.
- O GET NUNCA expõe `apiKey`, valor de chave ou referência `{env:...}` resolvida
  (expor a forma `{env:APART_PROV_<ID>_KEY}` — nome de variável — é aceitável; o
  valor, jamais).
- **Erros / degradação**: config ilegível ⇒ 500 literal do §0;
  `provider-overrides.json` ausente/corrompido/ilegível ⇒ degradação silenciosa
  para "sem overrides" (precedente EB14 de `agent-overrides.json` — NUNCA 500, o
  site continua respondendo com a base); `.env` ausente/ilegível ⇒ `hasKey:false`
  para todos (silencioso — ausência é estado legítimo).

### 2. `PUT /api/settings/providers/:id` (nova — upsert: patch de conhecido, criação de custom)

**Corpo** (todos os campos opcionais; ao menos UM presente — caso contrário 400
estrutural):

```json
{
  "name": "string (display, ≤ 120 chars)",
  "npm": "string (pacote, ≤ 200 chars)",
  "baseURL": "string (URL http/https, ≤ 2048 chars)",
  "models": ["provider/model", "..."],
  "apiKey": "string (segredo, ≤ 4096 chars) — opcional",
  "clearKey": true — opcional
}
```

**Regras de campo**:
- `:id` fora da regex do §0 ⇒ 400 `provedor desconhecido: <id>` (segmento cru).
- `:id` conhecido (base ou custom) ⇒ PATCH (gravado em `data\provider-overrides.json`);
  id novo ⇒ **criação** — D2: exige `baseURL` E `npm` não-vazios (`models`
  opcional). PUT com id válido inexistente CRIA (não há 404 nesta rota).
- `apiKey` omitida OU string vazia/de espaços ⇒ **PRESERVA** o segredo existente
  (não grava, não apaga). Válida não-vazia ⇒ grava var `.env` + referência jsonc.
- `clearKey:true` + `apiKey` no mesmo corpo ⇒ 400 `clearKey não pode ser combinado
  com apiKey` (D4) — NENHUM arquivo tocado (validação estrutural antes de escrita).
- `clearKey:true` sozinho, sem var no `.env` ⇒ etapa no-op; se nada mais mudou ⇒
  200 SEM `note` e SEM tocar arquivo (precedente `modelConfigPut`).
- Patch de `baseURL` em `isLocalManaged` ⇒ 400 `baseURL do provedor local
  gerenciado não pode ser alterada` (D1 estendido — engine é infra do site).
  `name`/`models` de basalt: patch permitido (vai para override).
- `baseURL`: http/https obrigatório, parseável, ≤ 2048, path permitido (ex. `/v1`);
  **credencial embutida (`userinfo@`) REJEITADA** (D3). `npm`: chars
  `[A-Za-z0-9@._/-]` (suporta `@scope/name`), ≤ 200, não-vazio. `name`: ≤ 120,
  sem exigência de charset (display); ausente não toca.
- `models`: cada item casa com `MODEL_ID_RE` E o segmento provedor DEVE igualar
  `:id` (senão 400 `modelo indisponível: <modelo>` — precedente C18: o erro leva o
  MODELO); dedup preservando primeira ocorrência/ordem; array vazio válido (limpa
  os models — assignment órfão visível na UI, EB7, sem cascata silenciosa).

**D5 execução (usuário 2026-12-25) — chave curta no jsonc ⇄ id completo na API**:
`opencode.jsonc` e `provider-overrides.json` guardam as **chaves curtas** em
`provider.<id>.models` (ex.: default `qwen4`); a API (GET `providers.models`,
merge de `/api/model-config`, seletor da seção Agentes) emite sempre o **completo**
`<id>/<chave>`. Escrita (BE): item recebido que já começa com `<id>/` tem o
prefixo REMOVIDO uma única vez antes de gravar. Leitura (BE): prefixo `<id>/`
ACRESCENTADO uma única vez. **Proibida duplicação de prefixo**
(`provider/provider/model` — validar nos dois sentidos).

**Saneamento de valores do `.env` (ajuste obrigatório do usuário — gate P1)**: ao
gravar `apiKey` em `.instance\secrets\.env`, o BE **rejeita com 400**
`apiKey inválida — informe uma string até 4096 caracteres` valor contendo aspas
duplas (`"` — quebraria o parsing `set "%%K=%%V"` do `.cmd`), CR (`\r`), LF
(`\n`) ou qualquer caractere de controle (< 0x20 ou 0x7F); estourar 4096 cai no
mesmo literal. Chave da linha casa com a regex estrita `^APART_PROV_[A-Z0-9_]+_KEY$`.

**Literais 400 congelados (PT-BR, padrão do repo)**:

| Situação | Status | Literal |
|---|---|---|
| corpo/tipos inválidos ou nenhum campo | 400 | `corpo inválido — envie ao menos um de: name, npm, baseURL, models, apiKey, clearKey` |
| id fora da regex/allowlist | 400 | `provedor desconhecido: <id>` |
| criação sem `baseURL` ou `npm` | 400 | `criação de provedor exige baseURL e npm` |
| `baseURL` não http/https ou inválida | 400 | `baseURL inválida — use http:// ou https:// com endereço válido` |
| `baseURL` com credencial embutida | 400 | `baseURL inválida — não é permitido credencial na URL` |
| `npm` vazio/inválido (chars fora de `[A-Za-z0-9@._/-]`) | 400 | `npm inválido — informe o pacote do provedor` |
| item de `models` fora de `MODEL_ID_RE` ou segmento ≠ `:id` | 400 | `modelo indisponível: <modelo>` |
| `apiKey` com `"`/CR/LF/controle ou > 4096 | 400 | `apiKey inválida — informe uma string até 4096 caracteres` |
| `clearKey` + `apiKey` combinados | 400 | `clearKey não pode ser combinado com apiKey` |
| `baseURL` patch em `isLocalManaged` | 400 | `baseURL do provedor local gerenciado não pode ser alterada` |
| JSON inválido / payload grande | 400 | via `readBody` (`JSON inválido` / `payload muito grande`) |

**Ordem de execução CONGELADA** (precedente `modelConfigPut`/`agentsSettingsPut`):
lock (antes do primeiro await) ⇒ `readBody` ⇒ FASE A estrutural (tipos/limites) ⇒
FASE B semântica (id, baseURL, npm, models, saneamento de apiKey) ⇒ (1) escrita em
`data\provider-overrides.json` (persistence-first; `mkdirSync recursive` + `.tmp` +
rename; auto-limpeza quando o estado fica no-op) ⇒ (2) escrita da key no `.env`
quando `apiKey` não-vazia fornecida (var `APART_PROV_<ID>_KEY`; diretório criado
com `mkdirSync recursive`) ⇒ (3) merge cirúrgico no jsonc DA INSTÂNCIA
(`.instance\config\opencode\opencode.jsonc`): entrada do provider com
`"apiKey": "{env:APART_PROV_<ID>_KEY}"` quando `hasKey`, valor base caso
contrário; `clearKey` REMOVE a referência (volta ao estado sem-chave) ⇒ (4)
**invalidação do cache de sucesso de `listOpenCodeModels`** (`modelsCache = null`
— P2/usuário 2026-12-25: modelo recém-cadastrado aparece IMEDIATAMENTE em
Configurações → Agentes, sem depender de `?refresh=1`) ⇒ `200`.

**Respostas de sucesso**: `200 { "ok": true, "note": "Provedores salvos. As mudanças valem após reiniciar o opencode do site — use o botão do bloco \"Runtime opencode\" ou reinicie o serve do site (scripts\\start-serve.ps1)." }` SEM
echo (o FE refaz o GET). Sem ação efetiva ⇒ `200 { "ok": true }` SEM `note` e SEM
tocar arquivo. **NUNCA há auto-restart** (o site não reinicia opencode/serve após
escrita de provedor).

**Erros de escrita**: falha em qualquer etapa ⇒ 500 `não foi possível gravar a
configuração: <motivo ≤120>`; etapas já gravadas PERMANECEM (retry idempotente —
mesmo padrão da Entrega 2). Concorrente ⇒ 409 lock compartilhado.

**O que NUNCA é tocado**: `config-site\opencode.jsonc` (base versionada — camada 1
só muda via fluxo git humano), `~\.config\opencode\**` (global — bloqueio
explícito; escrita SEMPRE na instância sob lock), `AGENTS.md` da instância (bloco
`apart-obsidian`), `auth.json`. O deny `**\.env` / `**\.env.*` em
`permission.external_directory` (presente na base versionada) DEVE ser preservado
pelo `Sync-Config`/merge — nunca removido.

### 3. `DELETE /api/settings/providers/:id` (nova)

- `:id` fora da regex/allowlist ⇒ 400 `provedor desconhecido: <id>`.
- Provider `isLocalManaged` (basalt) ⇒ 400 `provedor local gerenciado — não pode
  ser removido` (D1).
- **Em uso** (modelo padrão global OU qualquer um dos 7 agents com modelo efetivo
  `<id>/...` — enumeração pela MESMA cadeia de resolução do `GET /api/model-config`:
  `agent-overrides.json` > `agent.<id>.model` do config resolvido > padrão global;
  sem hardcode novo) ⇒ **409-em-uso** com enumeração (D9 — literais congelados):
  - com agentes: `409 { "error": "provedor em uso por: <id1>, <id2> — remova o uso antes de excluir." }` (ids ALFABÉTICOS);
  - só o padrão global: `409 { "error": "provedor em uso pelo modelo padrão global — remova o uso antes de excluir." }`;
  - agentes TÊM precedência sobre a menção ao global (lista de agentes quando ≥ 1).
- Lock compartilhado ocupado ⇒ 409 `operação de configuração em andamento — aguarde` (distinto do 409-em-uso pelo literal).
- **Etapas de remoção (ordem)**: lock ⇒ whitelist ⇒ trava isLocalManaged ⇒ trava
  em-uso ⇒ (1) remove entrada de `data\provider-overrides.json` (+ auto-limpeza:
  arquivo removido quando fica no-op — precedente EB14) ⇒ (2) remove a var
  `APART_PROV_<ID>_KEY` do `.env` ⇒ (3) merge cirúrgico remove a entrada do
  provider no jsonc da instância SOMENTE se existir ⇒ (4) **invalida o cache de
  `listOpenCodeModels`** (P2) ⇒ `200 { "ok": true, "note": "<mesmo hint do PUT>" }`
  SEM echo.
- Regra dura de remoção: DELETE só remove o que a UI criou ou patcheou. Provider
  da base NÃO patcheado (não-local) ⇒ tratado como inexistente na lista de
  remoção ⇒ 400 `provedor desconhecido: <id>` (a base versionada NUNCA é apagada
  por API — camada 1 só muda via git). Id conhecido sem nada a remover (custom já
  ausente do override) ⇒ mesmo 400. NÃO há caso 200-idempotente nesta rota.
- Falhas de escrita ⇒ 500 `não foi possível gravar a configuração: <motivo ≤120>`
  (etapas anteriores podem já ter gravado — retry idempotente).

### 4. `POST /api/settings/providers/:id/test` (nova — read-only, SEM lock; probe com timeout)

- Corpo: NÃO exigido (testa o estado SALVO — escopo mínimo; diferente do
  `/obsidian/test`, que testa valores do form).
- `:id` desconhecido ⇒ 400 `provedor desconhecido: <id>`.
- Probe: `GET <baseURL>/models` com normalização de barra final (`http://x/v1` e
  `http://x/v1/` ⇒ `http://x/v1/models`), timeout **4000 ms**. SEM lock (operação
  imutável — precedente `settingsObsidianTest`). `baseURL` com query string:
  validação aceita; probe usa a URL como informada + `/models` (comportamento
  honesto do serviço — sem regra adicional).
- **SEMPRE 200** para request bem-formado: falha de conexão é RESULTADO, não erro
  HTTP (precedente obsidian/test). Shape:
  `{ "ok": <bool>, "status": <int|null>, "latencyMs": <int|null>, "message": "<literal>" }`.
- **Literais por cenário (congelados — PT-BR; sem corpo de erro do upstream; sem
  qualquer traço de chave)**:
  - Sucesso (2xx/3xx): `ok:true`, `status` e `latencyMs` preenchidos —
    `Conexão OK (<status> em <latencyMs> ms).`
  - Conexão recusada/DNS/ilegível: `ok:false, status:null` —
    `Não foi possível conectar — verifique o endereço e se o serviço está no ar.`
  - Timeout (> 4 s): `ok:false, status:null` —
    `Tempo esgotado (> 4 s) — o serviço não respondeu.` (probe abortado — nada pendurado)
  - HTTP 4xx/5xx (inclui 401/403 por chave errada/ausente): `ok:false,
    status:<código>` — `O serviço respondeu <status> — verifique a URL e a chave.`
- Autenticação do probe: quando o provider tem chave resolvida, o probe PODE usá-la
  para validar auth real; a resposta NUNCA ecoa a chave (apenas status/latency/
  message) e o probe nunca loga a chave.
- `basalt` com engine desligado ⇒ cenário "conexão recusada" (mensagem honesta — o
  card mostra o estado do engine via `GET /api/model`, não via teste).

### 5. Rotas PRESERVADAS INTACTAS (única mudança: merge/invalidação indicados)

- `GET /api/model`, `POST /api/model/start|stop` — shapes/literais/locks da seção
  model_toggle + extensão `progress` do agent-model-config PERMANECEM: start com
  probe já online ⇒ no-op de sucesso (NÃO reinicia); 409 `Operação em andamento no
  Qwen4 — aguarde.` (`MODEL_LOCK_MSG`); 500 `não foi possível iniciar o Qwen4:
  <motivo>.` / `não foi possível encerrar o Qwen4: <motivo>.`; stop com nada vivo
  ⇒ no-op. Lock do engine INDEPENDENTE do `configWriteLock`.
- `GET /api/model-config(?refresh=1)` — shape inalterado
  `{ globalModel, agents: [{id, model}|null ... ordem alfabética], models: { items, error, cachedAt } }`. **ÚNICA mudança desta entrega (F6/D5 + P2/usuário)**:
  (i) `models.items` passa à união DETERMINÍSTICA — saída da CLI primeiro (ordem
  existente), depois os modelos dos providers resolvidos na instância
  (`provider-overrides.json` + jsonc da instância) que NÃO estejam na CLI, dedup
  por string exata, lado instância em ordem alfabética por `provider/model`
  (chave curta → id completo conforme D5-execução); (ii) o cache de SUCESSO (TTL
  10 min, single-flight, `?refresh=1` ignora; falha nunca cacheia — `items:null` +
  `error` PT-BR) é **invalidado** em PUT/DELETE de provedor com sucesso (§2/§3
  etapa final) — modelo recém-cadastrado aparece imediatamente em Configurações →
  Agentes sem `?refresh=1`. Itens continuam filtrados por `MODEL_ID_RE`;
  consumidor congelado `chat.js` (D2-A) não sabe da mudança.
- `POST /api/settings/opencode/restart` (409 `Reinício do opencode já em
  andamento — aguarde.`; backoff `[5000, 10000, 20000, 30000, 30000]`;
  single-flight com o laço de health), `GET /api/fallback`, `POST /api/fallback/dismiss`, SSE `fallback` (payload mínimo `{type:'fallback',agentId}` — FE
  re-consulta), `GET|PUT /api/settings/agents`, `DELETE /api/settings/agents/<id>`,
  `GET /api/settings`, `POST /api/settings/obsidian/test`, `PUT /api/settings/obsidian` — INTACTAS (Entregas 1/2). Compartilham o `configWriteLock`
  com as rotas novas de providers (409 cruzado é ESPERADO e correto).

### 6. Persistência — 3 camadas (regra central)

| Camada | Arquivo | Env de QA | Conteúdo | Regra |
|---|---|---|---|---|
| 1. Base versionada | `config-site\opencode.jsonc` | — (via `Sync-Config`) | Providers SEM segredo (dummy não-secreto, ex. basalt `"local"`); deny `**\.env` / `**\.env.*` em `permission.external_directory` | A UI JAMAIS escreve aqui. Template clonado para a instância a cada boot (`Sync-Config` — clobber intencional). Mudanças só via fluxo git humano. |
| 2. Overrides/metadados | `data\provider-overrides.json` | `PROVIDERS_OVERRIDES_FILE` (trim; vazia/ausente ⇒ `<repo>\data\provider-overrides.json`) | Patches de providers da base (name/models — chaves CURTAS, D5-exec) + entries completas de customs (id, name, npm, baseURL, models) — SEM segredo | `mkdirSync recursive` + `.tmp` + rename (precedente `agent-overrides.json`). Auto-limpeza quando no-op. Ausente/corrompido ⇒ degrada em silêncio ("sem overrides", EB14 — NUNCA 500). Gitignored via `data/`. |
| 3. Segredos | `.instance\secrets\.env` | `PROVIDER_SECRETS_FILE` (trim; vazia/ausente ⇒ `<repo>\.instance\secrets\.env`) | Linhas dotenv `APART_PROV_<ID>_KEY=<valor>` (`#` comentário, linha em branco ignorada) | `mkdirSync recursive` no primeiro `apiKey`. Gitignored (`.instance/` já coberto pelo `.gitignore` do repo — confirmado). Valores saneados conforme §2 (sem `"`/CR/LF/controle). Valor JAMAIS logado/ecoado/errado/Obsidian. |

- **Nome da variável**: `APART_PROV_` + id em UPPER com `-`→`_` + `_KEY`
  (regex `^APART_PROV_[A-Z0-9_]+_KEY$`). Mapeamento INJETIVO — ids não contêm `_`,
  logo não há colisão entre ids distintos (ex. `my-prov` vs `my-prov-x` ⇒ vars
  próprias).
- **Referência no jsonc da instância** (`.instance\config\opencode\opencode.jsonc`)
  para provider com chave (`hasKey:true`): `"apiKey": "{env:APART_PROV_<ID>_KEY}"`
  — NUNCA plaintext. `{env:VAR}` é SUPORTADO no binário vendorizado 1.18.18
  (regex `/\{env:([^}]+)\}/g`, ordem `o.env?.[n] ?? process.env[n]`, alcança
  `options.apiKey` de `@ai-sdk/openai-compatible`; `${VAR}` estilo shell NÃO é
  substituído — irrelevante). Sem chave: valor base (ex. dummy `"local"`) ou
  ausente.
- **Degradação honesta**: `.env` (ou a var) faltando no boot ⇒ opencode resolve
  `{env:VAR}` como string vazia ⇒ provider inutilizável até a chave ser definida — o
  site NÃO quebra; `/test` reporta honestamente (401/403 ou conexão). `start-serve.ps1` emite WARNING com nome de var apenas (nunca valor).
- **Proibido expressamente**: gravar segredo em camada 1/2; escrever em
  `~\.config\opencode\**` (global); ecoar/chavear valor em GET, PUT, DELETE, test,
  logs ou Obsidian; tocar `AGENTS.md` (bloco `apart-obsidian`) e `auth.json`.

### 7. Pipeline `scripts\start-serve.ps1` (ordem congelada — **P1 opção A aprovada pelo usuário**)

`Invoke-Start`: shutdown escopado → `Ensure-Runtime` (pin `version.lock.json` =
opencode-ai@1.18.18) → `Sync-Config` (reseta a instância a partir de
`config-site\` — clobber intencional) → **`Apply-Provider-Overrides` (NOVA)** →
`Apply-Agent-Overrides` (existente) → geração do `.cmd` (com o loader de segredos
— abaixo) → spawn do serve `:4096` → `Wait-ServeReady` (≤ 15 s).

**Por que o loader vive DENTRO do `.cmd` (achado do gate P1)**: a cadeia de spawn é
`.cmd`+`.vbs` → `Invoke-CimMethod Win32_Process.Create` (WMI) → `wscript.exe //B`
→ `WScript.Shell.Run "cmd /c"` — o env do PowerShell chamador NÃO propaga pela
cadeia WMI (evidência: o próprio script repõe as XDG dentro do `.cmd`
— `start-serve.ps1` L679-681 — porque os `$env:` de L654-656 não alcançam o
processo detached). O restart in-app (`spawnServeScript`, que passa
`env:{...process.env}`) é cortado pelo mesmo salto WMI. ⇒ "carregar `.env` no
ambiente antes do spawn" NÃO funciona literalmente; a opção A carrega o arquivo em
runtime no `.cmd` gerado (cobre os DOIS caminhos de start — o `.cmd` é regenerado
em todo Start, inclusive no restart via UI).

**`.cmd` gerado (congelado)** — linhas na ordem:
1. `@echo off` (impede vazamento em stdio/logs — `spawnServeScript` captura o tail
   para log; "o script nunca imprime segredos");
2. `setlocal DisableDelayedExpansion` (**ajuste obrigatório do usuário** —
   delayed expansion DESLIGADA protege `!` em valores de chave: `for /f` + `set`
   com `!` intacto);
3. `cd /d "<repo>"`;
4. `set "XDG_CONFIG_HOME=..."` / `XDG_DATA_HOME` / `XDG_STATE_HOME` (existentes ×3);
5. **Loader de segredos** (caminho resolvido em TEMPO DE GERAÇÃO: env
   `PROVIDER_SECRETS_FILE` com trim — QA — senão default `<repo>\.instance\secrets\.env`):
   `if exist "<caminho>" for /f "usebackq eol=# tokens=1,* delims==" %%K in ("<caminho>") do set "%%K=%%V"`
   — o `.cmd` leva APENAS O CAMINHO do arquivo, nunca os valores; ausente ⇒ no-op
   limpo (zero warnings — estado legítimo);
6. linha serve (existente, `> "<out.log>" 2> "<err.log>"`).

- **Cross-check de referências (WARNING por NOME apenas)**: para cada referência
  `{env:VAR}` presente no jsonc da instância cuja VAR não exista como chave no
  `.env` ⇒ WARNING `chave <VAR> ausente para o provedor <id>` e segue (opencode
  resolve como vazio — §6). Linha inválida no `.env` (chave fora de
  `^[A-Z][A-Z0-9_]*$`) ⇒ WARNING (só o nome) + skip. **Valor jamais impresso.**
- **`Apply-Provider-Overrides`** (espelha `Apply-Agent-Overrides`): lê
  `data\provider-overrides.json` (MESMA resolução de env do BE); AUSENTE ⇒
  silêncio total (no-op, zero escrita); CORROMPIDO ⇒ WARNING alto + start SEGUE
  com a base versionada (nunca lança; conteúdo jamais impresso); ids fora de
  `^[a-z0-9-]+$` ⇒ WARNING + skip (guard de path-safety, precedente
  agent-overrides); entries custom ⇒ cria/injeta o bloco provider no jsonc da
  instância (`npm`, `options.baseURL`, `models` — chaves CURTAS, `apiKey:
  "{env:APART_PROV_<ID>_KEY}"` quando houver key esperada); patches de base ⇒
  aplicados por cima do que o Sync acabou de clonar; escrita jsonc:
  `ConvertTo-Json -Depth 32` + `\n` final, UTF8 SEM BOM, `.tmp` + `Move-Item -Force`;
  NUNCA altera `SyncOk`; NUNCA toca `AGENTS.md`/`auth.json`; preserva o deny
  `**\.env`/`**\.env.*` do `permission.external_directory`.
- **`scripts\start-site.ps1`**: acrescentar pass-through de `PROVIDERS_OVERRIDES_FILE`
  e `PROVIDER_SECRETS_FILE` ao `.cmd` do server (precedente L157 `AGENTS_DATA_FILE`:
  `if ($env:PROVIDER_SECRETS_FILE) { $lines += ('set "PROVIDER_SECRETS_FILE=...') }`)
  — isolam o harness QA (as envs são lidas direto do environment do processo node;
  harness que sobe o site via `start-site.ps1` depende do pass-through).
- Restart do serve via UI (`/api/settings/opencode/restart`) reexecuta Stop+Start ⇒
  pipeline completo roda de novo (estado convergente via `Sync-Config` +
  reaplicação — padrão validado na Entrega 2).

### 8. Front-end — migração do controle Qwen4 + painel Provedores (regras de negócio; UI/UX é do Front-end)

- **Remoção do HUD**: botão `#chip-model` (`public\index.html` L43), popover e
  `hudModelLine` (`public\app.js` L498-501, inserida em `#hud-metrics`) MIGRAM para
  o card `basalt`. **`#chip-model-live` (`index.html` L63) PERMANECE INTACTO**
  (P3/usuário) — é compartilhado por `modelAnnounce` (`app.js` L526-528) e
  `fallbackAnnounce` (L3029-3032, AC-26 da demanda fallback-provedor-cota);
  removê-lo silenciaria os announcements de a11y do fallback.
- **`chat.js`/fallback/SSE NÃO afetados**: o chip não tem referências no `chat.js`;
  o fallback chega por push do app.js (`chat.syncFallback` L3060-3063; SSE
  `fallback` L3408 → `fetchFallback()`). Bloco de fallback (app.js L2980+) e rotas
  `/api/fallback*` preservados.
- **Card `basalt`** (seção Provedores do painel de Configurações): estado do motor
  em tempo real via `GET /api/model` (mesma máquina de estados
  offline/online/iniciando/parando/erro + `message` + `progress.percent`);
  Iniciar/Parar reaproveitam `POST /api/model/start|stop` (NENHUMA rota nova;
  restart = stop→start, ou start se offline).
- **D7 — confirmação explícita nos DOIS botões** antes do POST: Iniciar ⇒ aviso de
  carregamento do modelo local na GPU (~25–60 s, consumo de GPU); Parar ⇒ aviso de
  encerramento do processo local e de que turnos em andamento podem ser
  interrompidos — no site E em outros consumidores do engine local (TUI). Redação
  exata é do FE; a semântica é regra de negócio. Cancelar ⇒ nenhum POST.
- **409 do engine**: ao receber `409 { error: 'Operação em andamento no Qwen4 — aguarde.' }` o card exibe a literal do BE (sem mensagem própria) e NÃO dispara segunda operação.
- **D6 — polling**: `GET /api/model` é polled SOMENTE com a seção Provedores
  ABERTA (abrir ⇒ consulta imediata + ritmo 5 s estável / 2 s transitório —
  precedentes do chip: 5000/2000 ms; fechar ⇒ para). Zero polling em background
  com seção fechada.
- **Timeouts de segurança preservados** (constantes FE existentes): start 120 s,
  stop 10 s, tolerância de falha de consulta 3 GETs — mesma semântica do chip
  anterior, relocada para o card.
- **Hint de reinício**: PUT/DELETE retornam `note` (§2/§3) — o card/hint informa
  que as mudanças valem após reinício (botão do bloco "Runtime opencode" já existe
  na seção Agentes — reaproveitado); o site NUNCA reinicia opencode/serve
  automaticamente após escrita de provedor.
- **D2 execução (usuário 2026-12-25)**: o formulário de criação de provedor
  PRÉ-PREENCHE o pacote `npm` com `@ai-sdk/openai-compatible` (editável).
- **A11y/console**: announcements do drawer/fallback inalterados; zero erros de
  console desktop/mobile; hierarquia/espaçamento/contraste/seguem os padrões reais
  do repo (critério binário C1/C6 do §11).

### 9. Envs novas + QA (isolamento obrigatório)

- `PROVIDERS_OVERRIDES_FILE` — caminho do override (BE + `Apply-Provider-Overrides`);
  `PROVIDER_SECRETS_FILE` — caminho do `.env` (BE + gerador do `.cmd` + cross-check
  do PS1). Trim; vazia/ausente ⇒ defaults da tabela do §6. Pass-through no
  `.cmd` do `start-site.ps1` para o harness (§7).
- **QA 100%% isolado**: harness sobe site/serve em portas e arquivos temporários
  (precedentes Entrega 1/2: `AGENTS_DATA_FILE`, `SETTINGS_DATA_FILE`, `CHAT_DB_FILE`,
  `SERVE_SITE_DIR`, `OPENCODE_CONFIG_FILE`, `OPENCODE_MAIN_DB`, stubs de models);
  rotas `/api/settings/providers*` testadas com stubs/probes locais.
- **PRODUÇÃO INTOCADA**: QA JAMIS aciona o Basalt real (`:8080`), o serve de
  produção (`:4096`) nem o site de produção (`:3000`); reinício de stack de
  produção só com autorização explícita do usuário. `git push` VEDADO nesta
  demanda; merge na `main` somente via DevOps após aprovação do QA.

### 10. Ajustes de Contrato (registro do congelamento — 2026-12-25)

- [AJUSTE] Seção **model_toggle** (2026-12-22): UI do toggle migrada do chip
  `#chip-model` (HUD) para o card `basalt` (Configurações → Provedores); anotado no
  topo da seção histórica. Rotas `/api/model*` INTACTAS.
- [AJUSTE] Seção **agent-model-config** (2026-12-22) §2 `GET /api/model-config`:
  `models.items` ganha merge determinístico F6/D5 + invalidação de cache em
  PUT/DELETE de provedor (P2/usuário). Shape/status/literais inalterados.
- [NOVO] Seções 1–4: rotas `/api/settings/providers` (GET/PUT/DELETE/test).
- [NOVO] Seção 6: persistência 3 camadas + convenção `{env:APART_PROV_<ID>_KEY}`.
- [NOVO] Seção 7: pipeline `start-serve.ps1` com `Apply-Provider-Overrides` +
  loader de segredos no `.cmd` (opção A — decisão de gate do usuário; mecanismo
  "carregar env antes do spawn" descartado por incompatibilidade com a cadeia WMI —
  evidência em `diagnostico.md` da demanda).
- D1–D9: todos os defaults do Produto APROVADOS pelo usuário (2026-12-25), com os
  detalhes de execução D2 (npm pré-preenchido, §8) e D5 (chave curta ⇄ id completo,
  §2) congelados acima.

### 11. QA — critérios de aceite (resumo binário; detalhe completo no handoff do Produto)

- **C1** — Chip removido do HUD; card basalt com start/stop, confirmação D7 nos dois
  botões, 409 exibindo literal do BE, polling D6 (só seção aberta) — tudo SEM
  acionar o `:8080` real; `#chip-model-live` intacto (announcements de fallback/
  drawer inalterados); zero erros de console.
- **C2** — Criação/edição gravando nas 3 camadas (§6) com `.env` saneado (§2), sem
  ecoar segredo em resposta/log/erro/Obsidian, sem tocar `config-site\`, global
  (`~\.config\opencode\**`), `AGENTS.md` ou `auth.json`; `git status` sem segredo.
- **C3** — Modelo novo visível IMEDIATAMENTE em Configurações → Agentes (cache
  invalidado — P2) sem quebrar `/api/model-config` (shape/literais), `chat.js` nem
  fallback; merge F6 determinístico (CLI → instância alfabética, dedup, D5-exec).
- **C4** — DELETE 409-em-uso com enumeração D9 (agentes > global; alfabético) e
  400 `provedor local gerenciado` para basalt; `/test` ok/erro/timeout/401 sem
  vazar chave; probe normaliza barra final; timeout 4 s aborta.
- **C5** — Harness isolado: `start-serve.ps1` com `.cmd` `DisableDelayedExpansion` +
  loader de `.env` (caminho via `PROVIDER_SECRETS_FILE`), `Apply-Provider-Overrides`
  reaplicando estado pós-`Sync-Config`, AGENTS.md/auth.json byte-intactos, warnings
  por nome apenas, override corrompido ⇒ WARNING + start segue.
- **C6** — Higiene: console limpo desktop/mobile, produção (`:3000`/`:4096`/`:8080`)
  intocada, sem processos órfãos nas portas ao fim, `git push` não executado.