# 🏠 Apartamento de Agentes

Apartamento 3D no navegador (Three.js) onde cada agente tem sua mesa, um robozinho e um cartão flutuante com tarefa, status e progresso em tempo real.

## Requisitos

- Node.js **22+** (o bridge usa `node:sqlite` e `fetch` nativos) — servidor e bridge com **zero dependências** (não precisa de `npm install`)
- Frontend usa **Three.js r160 vendorizado** em `public/vendor/` (funciona offline, sem CDN)

## Como rodar

```
node server.js
```

- Porta padrão: `3000` (customize com variável de ambiente `PORT`)
- Variáveis dos agentes: `OPENCODE_AGENTS_DIR` (pasta de defs), `AGENTS_DATA_FILE` (caminho do agents.json) e `AGENT_SYNC_MS` (intervalo do sync, default 30000)
- Abrir: http://localhost:3000
- Sem dados salvos, o servidor sobe com os **7 agentes canônicos** (roster fixo no código — `agent-defs.js`/`CANONICAL_DEFS`); o simulador de demonstração só inicia se a lista de agentes vier vazia
- Desligar o simulador: `node server.js --no-sim`

O estado é persistido em `data/agents.json` (criado automaticamente).

## Instalação do zero (passo a passo)

Caminho completo para qualquer máquina: stack do site + serve isolado do opencode. Premissas: **Windows** (scripts PowerShell 5.1), **Git**, **Node.js 22+** no PATH (npm só no 1º install do runtime); **Python 3** apenas para buildar o launcher (opcional).

1. **Clonar**

   ```
   git clone https://github.com/MarcosCampeloSantos/apartamento-agentes.git
   cd apartamento-agentes
   ```

2. **Runtime vendorizado** — instala o `opencode-ai` pinado em `version.lock.json` em `.instance\runtime` (gitignored, ~340 MB):

   ```
   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-runtime.ps1
   ```

   Idempotente (re-executar é no-op se o pin já bate). Também roda sozinho no 1º start do serve.

3. **Subir a stack** (server :3000 + bridge; o serve isolado na porta `OPENCODE_SITE_PORT`, default 4096, é iniciado/reiniciado automaticamente pelo `server.js` via `scripts\start-serve.ps1`):

   ```
   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\deploy-site.ps1 -Action Start
   ```

   Abrir http://localhost:3000 — os 7 agentes canônicos sobem do código, sem precisar de `data/`.

4. **Status e parada**

   ```
   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\deploy-site.ps1 -Action Status
   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\deploy-site.ps1 -Action Stop
   ```

   Logs e PIDs ficam em `%TEMP%\opencode` (`site-*.log`, `site-services.pids.txt`); o PID do serve em `.instance\serve.pid`.

5. **(Opcional) Launcher GUI/CLI** — precisa de Python 3; gera o exe onefile (artefato, nunca commitar):

   ```
   launcher\build.cmd
   launcher\dist\ApartamentoLauncher.exe
   ```

   Na 1ª execução o launcher configura vault/pasta do projeto e passa a subir/derrubar a stack delegando ao `deploy-site.ps1` (janela de status com Iniciar/Parar/Reiniciar).

Notas:

- **Segredos fora do repo**: `.instance/` (runtime + XDG + logs do serve) e `data/` são gitignored; o `auth.json` de provedores, ausente na instância, é copiado do perfil global (`~\.local\share\opencode`) com warning — fallback transitório; a config sem segredo vive versionada em `config-site\`.
- **Portas / instâncias extras**: site customiza com `PORT`/`SITE_PORT`, serve com `OPENCODE_SITE_PORT`; uma 2ª instância isolada (QA) usa `start-site.ps1` (nomes de PID/log por porta, shutdown escopado) + `SERVE_SITE_DIR`/`SITE_DIR`. O bridge só sobe na porta 3000 (a API dele é hardcoded) — em porta diferente ele é pulado de propósito.
- **Contrato e detalhes**: `docs/contrato-api.md` e os headers dos scripts em `scripts\` documentam cada passo (readiness, cadeia de pin de versão, sync de config).

## API REST

| Método | Rota                | Descrição                                  |
| ------ | ------------------- | ------------------------------------------ |
| GET    | `/api/agents`       | Lista todos os agentes                     |
| POST   | `/api/agents`       | Cria um agente                             |
| GET    | `/api/agents/:id`   | Um agente                                  |
| PATCH  | `/api/agents/:id`   | Atualização parcial                        |
| PUT    | `/api/agents/:id`   | Substituição completa                      |
| DELETE | `/api/agents/:id`   | Remove o agente                            |
| GET    | `/stream`           | Stream SSE de atualizações em tempo real   |

### Payload do agente

```json
{
  "name": "Ana",
  "role": "Pesquisa",
  "emoji": "🔍",
  "status": "working",
  "task": "Buscando referências na web",
  "progress": 42
}
```

- `status`: `working` | `thinking` | `idle` | `done` | `error` | `truncated`
- `progress`: 0–100
- `id` é gerado pelo servidor na criação

### Eventos SSE (`/stream`)

| Evento          | `data`                          | Quando                  |
| --------------- | ------------------------------- | ----------------------- |
| `init`          | array de todos os agentes       | conexão estabelecida    |
| `agent:create`  | o agente criado                 | POST / sync automático  |
| `agent:update`  | o agente atualizado             | PATCH/PUT/simulador     |
| `agent:delete`  | `{ "id": "..." }`               | DELETE / sync automático |

## Plugando um agente real

```bash
curl -X POST http://localhost:3000/api/agents \
  -H "Content-Type: application/json" \
  -d "{\"name\":\"Bot\",\"role\":\"Automação\",\"emoji\":\"🤖\",\"status\":\"working\",\"task\":\"Deploy\",\"progress\":10}"

curl -X PATCH http://localhost:3000/api/agents/<id> \
  -H "Content-Type: application/json" \
  -d "{\"progress\":55,\"task\":\"Subindo container\"}"
```

O cartão no apartamento reflete a mudança instantaneamente (SSE).

## Equipe e fluxo de orquestração

Todos os agentes do site são **reais** (subagentes/custom agents do opencode em `~/.config/opencode/agents/`):

```
Usuário ➔ Tech Lead (analisa, define contrato e divide) ➔ [DevOps se precisar preparar branch/ambiente] ➔ Front-end ⇄ Back-end (executam e alinham integração)
        ➔ QA (valida) ➔ [reprovado: retorna ao responsável — máx. 3 ciclos] ➔ DevOps (Git, configs e entrega) ➔ Tech Lead (consolida) ➔ Usuário
```

| Agente       | ID opencode   | Modo       | Papel                                                          |
| ------------ | ------------- | ---------- | -------------------------------------------------------------- |
| `Tech Lead`  | `tech-lead`   | `primary`  | Orquestrador: ponto único de contato, divide, roteia, consolida; só entrega após "OK" do QA. O card do site espelha a **sessão primária ao vivo** (quem fala com o usuário); `tech-lead.md` também codifica o papel para runs assíncronos (`opencode run --agent tech-lead`) |
| `Produto`    | `produto`     | `all`      | Especificação de telas/UX: layout, hierarquia visual, estados da tela, fluxos de interação e critérios objetivamente testáveis para o QA; acionado pelo Tech Lead em demandas de tela/UX (somente leitura, sem esperar branch) antes de congelar o contrato |
| `Front-end`  | `front-end`   | `all`      | Interface/usabilidade/responsividade; alinha contratos com Back-end |
| `Back-end`   | `back-end`    | `all`      | Regras de negócio, APIs, banco, segurança, performance; alinha contratos com Front-end |
| `QA`         | `qa`          | `all`      | Valida 100% das premissas; devolve retrabalho **direto** ao responsável; aprova ao **DevOps**, que handoffa ao Tech Lead |
| `DevOps`     | `devops`      | `all`      | Git/branches (`feat/...`, `fix/...`), configs e ambiente sem segredos versionados; após aprovação do QA: diff final, Conventional Commits, PR/merge; ações destrutivas/produção só com autorização do usuário via TL |
| `Analista`   | `analista`    | `all`      | Via rápida da equipe: respostas diretas e curtas, localizar arquivos/URLs/logs, inspeções sem efeito colateral e causas prováveis de erros; somente leitura — demandas que exigem edição param no diagnóstico e seguem para o Tech Lead |

Regras de roteamento embutidas nas defs:

- **Tech Lead** não edita código (deny `edit`) e só pode lançar `front-end`, `back-end`, `qa`
- **Front-end ⇄ Back-end** alinham contratos diretamente: cada um pode consultar o outro como subagente aninhado e/ou registrar o acordo em `docs/contrato-api.md`
- **QA** não corrige (deny `edit`); devolve retrabalho lançando o agente responsável diretamente (sem passar pelo Tech Lead)
- **QA** só aprova ao Tech Lead com tudo validado
- **DevOps** é acionado pelo Tech Lead para preparar branch/ambiente **antes** das pontas e, **após** aprovação do QA, organiza Git/configs e entrega ao Tech Lead no formato: (1) branch/commits preparados, (2) configs alterados ou variáveis necessárias, (3) comandos pendentes para o usuário
- **DevOps** não executa ações destrutivas/irreversíveis (`push --force`, excluir branch principal, produção) sem autorização explícita do usuário via Tech Lead

### Governança e autonomia (regras dos 4 agentes)

- **Contrato de integração:** Tech Lead ou Back-end fixam o contrato (rotas, métodos, payloads, respostas, erros) em `docs/contrato-api.md` antes da implementação paralela; alterar o contrato em andamento exige notificação imediata entre Front-end e Back-end
- **Autonomia vs. escalação:** decisões técnicas (nomenclatura interna, refatoração local, padrões visuais existentes) resolvidas no agente e registradas só no resumo final; ambiguidade de regra de negócio não se inventa — Tech Lead consolida as dúvidas em lista única para o usuário
- **Circuit breaker:** ciclo QA ⇄ FE/BE máximo de **3 iterações**; após a 3ª falha o QA escala o bloqueio ao Tech Lead (decisão técnica ou consulta ao usuário)
- **Handoff padrão:** FE/BE→QA traz arquivos alterados, o que foi implementado e cenários de teste; QA→responsável traz requisito não atendido, esperado vs. atual e ação corretiva

Execução avulsa de um elo do fluxo:

```
opencode run --agent tech-lead --dir <projeto> "<escopo do usuário>"
```

## Status reais via bridge (`bridge.js`)

**Todo agente exibido no site espelha um agente real do opencode.** Um processo separado lê o banco de sessões (`~/.local/share/opencode/opencode.db`, tabelas `session`/`part`) e atualiza os cards sozinho (a cada 3s):

| Agente                    | Fonte no opencode                                                        | Mapeamento                                                                 |
| ------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `Tech Lead`               | sessão global mais ativa (`build`/`plan`/`tech-lead`)                       | `reasoning` → `thinking`; `tool` → `working` (ferramenta em andamento mantém o agente ativo mesmo sem part novo); saída no teto (`finish`/`reason: length`) → `truncated`; concluída → `done`; quieta além do limiar `BRIDGE_IDLE_SECONDS` (default 120s) → `idle` |
| `Front-end`, `Back-end`, `QA` | sessão mais recente com `session.agent = <id opencode>`                 | idem, por sessão                                                            |

```
node bridge.js   # rode em paralelo ao server.js
```

- `BRIDGE_IDLE_SECONDS` (default 120): limiar de inatividade para o card cair para `idle`; ferramenta em andamento mantém o agente `working` dentro dessa janela.

## Criando um agente real (regra do site)

Para qualquer agente novo exibido no apartamento:

1. **Agente real**: crie `~/.config/opencode/agents/<id>.md` (frontmatter com `description`, `mode`, `permissions`; corpo = system prompt)
2. **Registro no site (automático)**: o server escaneia a pasta de defs a cada `AGENT_SYNC_MS` (default 30s) e cria um card para cada def; remover o def remove o card automático. **Exceção (demanda orquestracao-fixa)**: os 7 agentes canônicos (`tech-lead`, `produto`, `front-end`, `back-end`, `qa`, `devops`, `analista`) são fixos no código (`CANONICAL_DEFS`/`withCanonical` em `agent-defs.js`) — seus cards nunca são removidos pelo sync (apagá-los via API é self-healing no ciclo seguinte); defs extras seguem dinâmicas. Cards manuais (`POST /api/agents`) nunca são tocados, renomeados ou removidos pelo sync
3. **Bridge (automático)**: as fontes de espelhamento são derivadas das mesmas defs — `mode: primary` espelha a sessão global; os demais espelham as sessões com `session.agent = <id>`. Sem edição manual de `SOURCES` no `bridge.js`
4. **Execução**: `opencode run --agent <id> --dir <projeto> "<tarefa>"` — o card passa a mostrar a sessão real (título, ferramenta, raciocínio) ao vivo

## Estrutura

```
server.js            # servidor HTTP, REST, SSE, persistência, auto-sync e simulador
bridge.js            # observador: lê atividade real e atualiza status via API
agent-defs.js        # leitura das defs (~/.config/opencode/agents/*.md), compartilhada por server e bridge
public/index.html    # canvas 3D + overlay de cartões + importmap
public/scene3d.js    # cena Three.js: sala, mesas, robozinhos, iluminação, sombras
public/app.js        # consome a API/SSE, projeta os cartões na tela via câmera
public/style.css     # HUD, legendas e cartões
public/vendor/       # three.module.min.js + addons/OrbitControls.js (r160)
data/agents.json     # estado persistido
scripts/             # helpers PowerShell: deploy-site, start-site, start-serve, install-runtime, migrate-instance
config-site/         # config versionada sem segredos (sincronizada para a instância no start do serve)
launcher/            # launcher GUI/CLI do site (build.cmd → dist\ApartamentoLauncher.exe)
version.lock.json    # pin canônico do runtime opencode-ai
.instance/           # instância em runtime (runtime vendorizado, XDG, logs do serve) — gitignored
```

## Layout

9 mesas em 3 fileiras (2 de trabalho + 1 reserva); agentes preenchem os slots em ordem de criação. Lounge ao sul: sofá voltado para a área de trabalho, tapete e abajur; paredes com duas janelas (norte e oeste) e quadros; plantas nos cantos. Arraste com o mouse para orbitar a câmera (scroll = zoom); os cartões acompanham cada mesa via projeção da câmera.

## Recursos do frontend

- Indicador de conexão no HUD (bolinha + "conectado" / "reconectando…"); a cada (re)conexão do SSE o frontend **ressincroniza** o estado completo via `GET /api/agents`
- **Histórico de tarefas por agente**: botão 🕘 no cartão expande um painel com as últimas 8 transições de tarefa (com hora local); persistido em `localStorage` (`apartamento-historico`)