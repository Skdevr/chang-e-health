# Chang’e Health — Guia de Configuração e Teste na VPS (Staging)

Este guia descreve como compilar, subir e validar o **Chang’e Health** monitorando o ambiente de staging (`https://staging.chang-e.app/api/health`) de forma independente da stack da aplicação.

---

## 1. Preparação do `.env` fora do Git

Na VPS, dentro do diretório do repositório `chang-e-health`, copie o arquivo de exemplo e restrinja as permissões:

```bash
cp .env.example .env
chmod 600 .env
```

Gere um `ADMIN_TOKEN` forte (32 bytes aleatórios em hexadecimal) e salve-o **somente** no `.env` local (já ignorado pelo `.gitignore` e `.dockerignore`):

```bash
openssl rand -hex 32
```

Preencha o `.env` com a configuração de referência para o staging (sem valores reais no Git):

```dotenv
NODE_ENV=production
DEMO_MODE=false
ALLOW_ACTIONS=false
ADMIN_TOKEN=<COLE_AQUI_O_TOKEN_GERADO>
PROBE_URL=https://staging.chang-e.app/api/health
PROBE_ALLOWED_HOSTS=staging.chang-e.app
MONITOR_SYNC_INTERVAL_MS=30000
DOCKER_COMPOSE_PROJECT=chang-staging
DOCKER_HOST=
```

> **SMTP e Telegram (opcionais):** preencha `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, `TELEGRAM_BOT_TOKEN` e `TELEGRAM_CHAT_ID` (ID numérico) no `.env` quando quiser ativar envios reais. Sem credenciais, o monitor registra todos os alertas em modo de auditoria local sem expor segredos.

---

## 2. Subida inicial com apenas 1 container (sem Docker socket)

O arquivo `docker-compose.yml` padrão sobe **apenas o serviço `health`**, sem montar `/var/run/docker.sock`, sem depender da rede externa `change_app_net` e sem credenciais do PostgreSQL ou sessão do Chang’e.

```bash
docker compose build
docker compose up -d
```

Confirme que apenas 1 container foi iniciado e está saudável:

```bash
docker compose ps
```

---

## 3. Verificação na VPS (liveness, snapshot autenticado e ações bloqueadas)

1. **Liveness do processo do monitor** (rota pública `200 OK`):

```bash
curl -fsS http://127.0.0.1:3000/api/health
# Esperado: {"status":"ok"}
```

2. **Confirmação de que o snapshot exige autenticação** (`401` sem token):

```bash
curl -i http://127.0.0.1:3000/api/health/snapshot
# Esperado: HTTP/1.1 401 Unauthorized
```

3. **Leitura autenticada do snapshot** (com `ADMIN_TOKEN` carregado do `.env`):

```bash
ADMIN_TOKEN=$(grep '^ADMIN_TOKEN=' .env | cut -d= -f2-)
curl -fsS -H "Authorization: Bearer ${ADMIN_TOKEN}" http://127.0.0.1:3000/api/health/snapshot | head -c 500
```

Verifique no JSON retornado:
- `probe.targetUrl`: `"https://staging.chang-e.app/api/health"`
- `probe.appStatus`: `"healthy"` (ou `"degraded"` se o PostgreSQL do staging estiver desconectado)
- `capabilities.dockerMode`: `"disabled"`
- `capabilities.actionsEnabled`: `false`

4. **Confirmação de que ações administrativas permanecem bloqueadas** (`403`):

```bash
curl -i -X POST -H "Authorization: Bearer ${ADMIN_TOKEN}" http://127.0.0.1:3000/api/containers/qualquer/restart
# Esperado: HTTP/1.1 403 Forbidden
```

---

## 4. Acesso ao painel via túnel SSH

Como a porta `3000` fica publicada exclusivamente em `127.0.0.1` na VPS, abra um túnel SSH a partir da sua máquina local:

```bash
ssh -N -L 3000:127.0.0.1:3000 <usuario>@<ip-ou-host-da-vps>
```

Acesse `http://localhost:3000` no navegador local e informe o `ADMIN_TOKEN` quando solicitado (o token permanece apenas na memória da aba).

---

## 5. Ativação opcional da observação Docker (`chang-staging`)

Existem duas formas de habilitar a leitura dos containers do projeto `chang-staging` (mantendo `ALLOW_ACTIONS=false` e ignorando containers de outros projetos como `app`):

### Opção A — Apontar para um proxy de leitura já existente (continua com 1 container)

Defina no `.env` o endereço do proxy de leitura existente (e conecte o serviço à rede do proxy, se necessário):

```dotenv
DOCKER_COMPOSE_PROJECT=chang-staging
DOCKER_HOST=tcp://<host-do-proxy-existente>:2375
```

E recrie o serviço:

```bash
docker compose up -d
```

### Opção B — Subir o sidecar de proxy incluso (adiciona um 2º container)

> **Atenção:** esta opção acrescenta um **segundo container** (`change-health-docker-proxy`, imagem `tecnativa/docker-socket-proxy:0.3`, somente leitura com `CONTAINERS=1`, `EVENTS=1`, `POST=0`).

```bash
docker compose -f docker-compose.yml -f docker-compose.docker-proxy.yml up -d
```

Com `DOCKER_COMPOSE_PROJECT=chang-staging`, somente containers com a etiqueta `com.docker.compose.project=chang-staging` entram no inventário, eventos, métricas, logs e alertas. Containers de outros projetos (ex.: `app`) são ignorados.

---

## 6. Atualização independente do staging

O **Chang’e Health** tem seu próprio repositório, `Dockerfile`, volume (`change_health_data`) e ciclo de vida. Para atualizar o monitor sem tocar nos containers do staging:

```bash
git pull
docker compose up -d --build --no-deps health
```

Confirme com `docker ps` que apenas o container `change-health` foi recriado enquanto os containers do projeto `chang-staging` mantiveram o mesmo uptime.

## Sondas internas do staging

Inclua `docker-compose.internal-probes.yml` no conjunto de arquivos Compose do monitor. A rede externa padrão é `chang_staging_network`. Se a instalação do staging usar outro nome, ajuste `DOCKER_INTERNAL_PROBE_NETWORK` no `.env` do monitor. Confirme o nome com `docker inspect chang_backend_staging --format '{{range $name, $net := .NetworkSettings.Networks}}{{println $name}}{{end}}'`.

Exemplo para o monitor com os overrides já existentes de túnel e socket rootless:

```bash
docker compose -p chang-e-health \
  -f docker-compose.yml \
  -f docker-compose.tunnel.yml \
  -f docker-compose.docker-proxy.yml \
  -f docker-compose.rootless.yml \
  -f docker-compose.internal-probes.yml \
  up -d --build --wait health
```

O monitor usa os registros Docker do projeto selecionado em `DOCKER_COMPOSE_PROJECT`. Os serviços Compose `frontend`, `backend` e `caddy` são consultados pelos endereços IPv4 privados anunciados na rede selecionada. A sonda pública continua usando `PROBE_URL`.

| Serviço | Sonda interna |
| --- | --- |
| Frontend | `80/healthz` |
| Backend | `8000/health` e `8000/api/health` |
| Caddy | `80/api/health`, incluindo o caminho até o FastAPI e o PostgreSQL |
| PostgreSQL | Estado do healthcheck no Docker. O cartão aparece como **Sem medição** para latência própria |

A coleta segue o intervalo do monitor. As sondas HTTP internas rodam em paralelo, com até três segundos por chamada. O cartão mostra a última checagem e a mediana e o p95 das respostas saudáveis na janela de até 120 amostras do container em execução. Duas falhas seguidas ou duas checagens saudáveis acima do limiar geram incidente. O envio respeita os canais habilitados e o cooldown do monitor.
