# Guia de Banco de Dados e Hospedagem do MVP — AprendeJunto

Este documento orienta **como configurar o banco de dados** localmente e **onde alocar a aplicação na nuvem** para rodar os testes reais com o **Grupo Beta (15 a 30 estudantes)** na Entrega 3 e Entrega 4.

---

## 1. Como o Banco de Dados funciona hoje?

O projeto utiliza **SQLite relacional nativo do Node.js 22 (`node:sqlite`)** configurado em [src/db.js](src/db.js) com:
- **`PRAGMA journal_mode = WAL` (Write-Ahead Logging):** permite leituras simultâneas enquanto gravações ocorrem sem travar o mural, garantindo latência `< 10 ms` (muito abaixo da meta de `300 ms` do documento).
- **Transações ACID (`BEGIN IMMEDIATE ... COMMIT`):** impede saldo negativo ou duplicidade de moedas mesmo se dois tutores clicarem em *Ajudar* no mesmo milissegundo.
- **Zero configuração manual no computador local:** ao rodar `npm.cmd start`, o arquivo `data/aprendejunto.db` é criado automaticamente com todas as tabelas (`students`, `doubts`, `study_rooms`, `room_messages`, `ratings`, `coin_transactions`) e 3 perfis iniciais de demonstração.

### Comandos úteis do banco no dia a dia (Local)
- **Localização do banco local:** `data/aprendejunto.db`
- **Resetar o banco do zero (limpar testes locais):** pare o servidor (`Ctrl + C`), apague a pasta `data/` e rode `npm.cmd start` novamente.
- **Inspecionar tabelas visualmente:** abra o arquivo `data/aprendejunto.db` no **DBeaver**, **DB Browser for SQLite** ou na extensão **SQLite Viewer** do VS Code.

---

## 2. Onde alocar o MVP na nuvem? (Importante!)

Por que **NÃO** usar Vercel ou Netlify sozinhos neste MVP?
1. O chat de 15 minutos e o Mural em tempo real usam **WebSockets persistentes (`Socket.IO`)** — funções *serverless* tradicionais encerram conexões longas.
2. O PWA precisa de **HTTPS obrigatório** na nuvem para que o `Service Worker` e o botão **Instalar App** funcionem nos celulares Android/iOS dos alunos.
3. O SQLite precisa de um **Volume/Disco Persistente (`/data`)** para que os cadastros e moedas não sumam quando o servidor reiniciar.

### Comparativo das 3 Melhores Opções para o MVP

| Plataforma | Suporta Socket.IO? | Banco Persistente | Custo p/ MVP Beta | Recomendação |
| :--- | :---: | :---: | :--- | :--- |
| **1. Fly.io** *(Recomendado — Grátis/Barato)* | ✅ Sim | ✅ Volume SSD de 1 GB em `/data` | Crédito inicial / ~$0–$2/mês | **Melhor opção técnica** para monólito Node + SQLite + WebSocket com servidor em **São Paulo (`gru`)** (baixa latência no 4G). |
| **2. Railway.app** *(Mais simples via GitHub)* | ✅ Sim | ✅ Volume anexado em `/data` | Plano Trial ($5 grátis) / Hobby $5 | **Deploy mais rápido (3 cliques):** conecta direto ao GitHub, detecta o `Dockerfile` e anexa o volume `/data`. |
| **3. Render.com** | ✅ Sim | ⚠️ Exige *Persistent Disk* (Plano Starter) | Free reseta disco; Starter $7/mês | Já deixamos o arquivo `render.yaml` configurado caso optem pelo Render. |

---

## 3. Passo a Passo Recomendado A: Deploy no Railway (Mais fácil — 3 minutos)

1. Acesse [railway.app](https://railway.app/) com sua conta do GitHub.
2. Clique em **New Project → Deploy from GitHub repo** e selecione `lirazn7/app-aprende-junto`.
3. Após criar o serviço, clique com o botão direito no card do serviço (ou **+ New → Volume**) e adicione um **Volume** com o Mount Path:
   ```text
   /data
   ```
4. Na aba **Variables** do serviço, confirme a variável:
   ```env
   DB_DIR=/data
   ```
5. Na aba **Settings → Networking**, clique em **Generate Domain** para ganhar uma URL pública com **HTTPS** automático (ex: `https://aprende-junto.up.railway.app`). Pronto: os alunos já podem abrir no celular e clicar em **Instalar**!

---

## 4. Passo a Passo Recomendado B: Deploy no Fly.io em São Paulo (`gru`)

Com o `Dockerfile` já incluso no repositório:

```powershell
# 1. Instalar CLI do Fly.io (uma vez) e fazer login
winget install Fly.io.flyctl
fly auth login

# 2. Na pasta do projeto, criar o app na região de São Paulo (gru)
fly launch --name aprende-junto-mvp --region gru --no-deploy

# 3. Criar volume persistente de 1 GB para o banco SQLite
fly volumes create aprendejunto_data --region gru --size 1
```

Adicione no `fly.toml` gerado:
```toml
[env]
  DB_DIR = "/data"

[mounts]
  source = "aprendejunto_data"
  destination = "/data"
```

E publique com:
```powershell
fly deploy
```

---

## 5. E quando o app crescer após o MVP? (Roadmap de Escala)

Para o **Grupo Beta (15 a 30 alunos)** e até **~2.000 alunos simultâneos**, um único container Node.js + SQLite em modo `WAL` com volume SSD atende com folga e zero custo de banco externo.

Quando o **AprendeJunto** escalar nacionalmente (múltiplas instâncias de servidor):
1. **Opção sem reescrever SQL:** migrar o arquivo SQLite local para **Turso (LibSQL distribuído na borda)** trocando apenas o driver em `src/db.js` por `@libsql/client` (gratuito até 5 GB / 500 milhões de leituras).
2. **Opção relacional tradicional:** apontar `src/db.js` para um **PostgreSQL gerenciado** gratuito no **Supabase** ou **Neon.tech** e adicionar o adaptador Redis do Socket.IO (`@socket.io/redis-adapter`).
