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