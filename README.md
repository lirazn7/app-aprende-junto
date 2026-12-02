# AprendeJunto — MVP em PWA (Português e Matemática)

[![Architecture diagram](https://gitdiagram.com/diagram-badge.svg)](https://gitdiagram.com/lirazn7/app-aprende-junto?utm_source=readme&utm_medium=badge)

> **EducaTech** · Projeto Empreendedor (Leapy)  
> **Autores:** Rafael, Igor, Nicoly e Heloá  
> *Democratizando o reforço escolar peer-to-peer com economia colaborativa de moedas virtuais.*

---

## 1. Sobre o Produto

O **AprendeJunto** conecta estudantes da educação básica (Ensino Fundamental II, Ensino Médio / ENEM e Jovens Aprendizes) em uma rede colaborativa gratuita. Quando o estudo "trava" em um exercício, o aluno publica sua dúvida e entra em uma **Sala Rápida de Estudo de 15 minutos** via chat ao vivo com outro estudante que domina aquele assunto.

Neste **MVP inicial**, o escopo curricular está focado estrategicamente nas duas disciplinas com maior demanda de base:
- **Matemática** *(Equação de 2º Grau, Frações, Porcentagem, Regra de Três, Funções, Geometria)*
- **Português** *(Interpretação de Texto, Crase e Regência, Concordância, Redação ENEM, Figuras de Linguagem)*

---

## 2. Revisão da Stack Técnica para o MVP em PWA

Para viabilizar a **Entrega 3** e os testes com o **Grupo Beta (15 a 30 alunos via smartphone)** com rapidez, baixo custo e zero atrito de infraestrutura, a stack original foi simplificada mantendo 100% das metas técnicas (`< 300ms` de latência e transações ACID):

| Camada | Stack Original (Doc) | Nova Stack MVP (Implementada) | Ganho Prático no MVP |
| :--- | :--- | :--- | :--- |
| **Backend** | Java + Spring Boot | **Node.js 22 + Express** | Mesma linguagem no front e no back; inicialização instantânea e baixíssimo consumo de RAM em hospedagens gratuitas. |
| **Banco Relacional** | MySQL (servidor externo) | **Turso Cloud (`@libsql/client`) + SQLite Local (`node:sqlite` WAL)** | Persistência distribuída gratuita na nuvem (AWS `sa-east-1` São Paulo) em produção e zero configuração local em desenvolvimento, com transações ACID protegendo o saldo de moedas. |
| **Sala de 15 min & Chat Direto** | Vídeo WebRTC puro | **Chat ao Vivo via Socket.IO (`SALA-XXXX` de 15m + `CHAT-XXXX` Direto)** | Elimina quedas em redes móveis 3G/4G por bloqueio de NAT/TURN, economiza pacote de dados dos estudantes e separa microtutorias valendo moedas do chat contínuo de estudos. |
| **Frontend Mobile** | Web Responsivo | **PWA Instalável (HTML5 + CSS Variables + Vanilla JS)** | Instalável na tela inicial do Android/iOS (`manifest.webmanifest` + `Service Worker v6`), leve e com suporte a **Dark Mode** nativo. |

### Diagramas da Arquitetura Completa e Jornada do Usuário (BPMN 2.0 & PNG)

#### Fluxo da Arquitetura Completa
![Fluxo da Arquitetura Completa](./docs/diagramas/arquitetura-completa.png)
- Modelagem BPMN 2.0 editável: [`arquitetura-completa.bpm`](./docs/diagramas/arquitetura-completa.bpm) · [`arquitetura-completa.bpmn`](./docs/diagramas/arquitetura-completa.bpmn) · [`arquitetura-completa.png`](./docs/diagramas/arquitetura-completa.png)

#### Fluxo da Jornada do Usuário Dentro da Arquitetura
![Fluxo da Jornada do Usuário Dentro da Arquitetura](./docs/diagramas/jornada-usuario-arquitetura.png)
- Modelagem BPMN 2.0 editável (Swimlanes): [`jornada-usuario-arquitetura.bpm`](./docs/diagramas/jornada-usuario-arquitetura.bpm) · [`jornada-usuario-arquitetura.bpmn`](./docs/diagramas/jornada-usuario-arquitetura.bpmn) · [`jornada-usuario-arquitetura.png`](./docs/diagramas/jornada-usuario-arquitetura.png)

---

## 3. Funcionalidades Implementadas no MVP

1. **Cadastro e Login Estruturado com E-mail, `@usuário` Único e Senha:**
   - Registro rápido vinculando **e-mail privado**, criação de **`@usuário` único** (com verificação de disponibilidade em tempo real e sugestão automática) e **senha protegida com `scrypt`**, além de série e matérias (**Tutor** / **Aprendiz**).
   - Concessão automática de **+3 moedas bônus de boas-vindas** e sessão autenticada via token assinado (`HMAC-SHA256`).
   - Login flexível usando **e-mail** ou **`@usuário`** + senha (com fluxo automático de ativação para contas antigas `ALU-XXXX` preservando moedas e histórico).
2. **Mural de Dúvidas em Tempo Real:**
   - Feed atualizado ao vivo via WebSocket sem precisar recarregar a página.
   - Filtros por **Todas**, **Matemática**, **Português** e **Para mim** (match de afinidade).
3. **Rede de Estudos (Pesquisa de Alunos/Tutores & Pessoas Salvas):**
   - Diretório educacional (`GET /api/students`) para pesquisar colegas e tutores por nome, código `ALU-XXXX`, série ou disciplina que ensinam/estudam.
   - Possibilidade de **salvar (seguir)** parceiros de estudo e bons tutores (`POST/GET/DELETE /api/students/:id/connections`), mantendo o foco 100% em aprendizagem (reputação didática `★`, tutorias dadas e matérias de domínio, sem feed de vaidade).
4. **Conversas Diretas de Estudo (`CHAT-XXXX` — 1-para-1 e Histórico):**
   - Aba dedicada **Conversas** (`GET /api/students/:id/chats`) que registra todas as pessoas com quem o aluno já conversou, exibindo contatos salvos no topo, status online em tempo real, prévia da última mensagem e contador de não lidas.
   - Chat direto contínuo (`POST /api/chats/direct`, `GET/POST /api/chats/:threadId` e eventos Socket.IO `dm:*`) restrito exclusivamente à dupla (`403 Forbidden` para terceiros) e **isento de movimentação de moedas**, preservando o ciclo econômico das Salas de 15 minutos.
5. **Economia Circular e Transparente de Moedas:**
   - **Pedir ajuda:** debita `-1 moeda` no ato da publicação (com estorno automático de `+1 moeda` caso o aluno cancele antes do *match*).
   - **Ensinar um colega:** credita `+1 moeda` ao Tutor na conclusão da sessão de 15 minutos.
   - **Extrato completo** auditável na aba *Perfil & Carteira*.
6. **Salas Rápidas de Estudo (15 Minutos — Chat ao Vivo):**
   - Ao clicar em **Ajudar**, o sistema gera uma sala privada com código único **`SALA-XXXX`**, vinculando exclusivamente o **ID do Aprendiz** e o **ID do Tutor** (terceiros recebem `403 Forbidden`).
   - Entrada automática no *match* ou acesso direto digitando o **ID da Sala** (`SALA-XXXX`) na aba *Salas 15m*.
   - **Cronômetro regressivo sincronizado de 15:00** controlado pelo servidor, indicador de presença online, indicador de digitação e barra de atalhos rápidos de Matemática (`x²`, `√`, `Δ = b² - 4ac`) e Português (`à (com crase)`, `Sujeito → Verbo`).
7. **Sistema de Avaliação Pós-Sessão (1 a 5 Estrelas):**
   - Ao concluir a tutoria (manualmente ou ao atingir os 15 minutos), abre-se a avaliação de **1 a 5 estrelas** de didática e interação, compondo a nota pública do estudante.

---

## 4. Identidade Visual (Manual v1.0 · EducaTech)

Toda a interface segue rigorosamente as diretrizes definidas pela equipe de Negócios e Design:
- **Paleta oficial sem nenhum tom de verde:**
  - **Azul Saber** (`#3D4FD6` / dark `#8C9BFF`) — Cor primária, logo e botões principais
  - **Azul Céu** (`#5CC8FF` / dark `#7FD3FF`) — Apoio, logo e indicador de presença online
  - **Coral Dúvida** (`#FF6B5B` / dark `#FF8A7D`) — Moeda central do logo e botões de ação (*Ajudar* / *Concluir*)
  - **Sol** (`#FFC53D` / dark `#FFD166`) — Saldo de moedas e estrelas de avaliação
  - **Tinta & Névoa** (`#1B2340` / `#F7F8FF` no claro; `#EEF0FF` / `#10142A` e superfície `#1A2040` no escuro)
- **Tipografia:** `Nunito` (Bold para títulos/botões pílula `999px` e Regular para textos corridos, cards com raio de `16px`).

---

## 5. Como Executar Localmente

### Pré-requisitos
- **Node.js 22.5+** (utiliza o módulo nativo `node:sqlite`, sem necessidade de instalar MySQL ou compiladores C++).

### Passo a passo

```bash
# 1. Instalar dependências (apenas Express e Socket.IO)
npm install

# 2. (Opcional) Regerar ícones PNG do PWA
npm run icons

# 3. Rodar os testes automatizados ponta-a-ponta
npm test

# 4. Iniciar o servidor
npm start
```

Acesse em **http://localhost:3000**.

### Como testar o Chat ao Vivo entre 2 alunos no mesmo computador
1. Abra `http://localhost:3000` em uma aba normal e entre com a conta demo **`ALU-1001` (Lucas)** (ou crie seu perfil).
2. Abra uma **janela anônima** em `http://localhost:3000` e entre com **`ALU-1002` (Beatriz)**.
3. Na aba da Beatriz, clique em **Ajudar** na dúvida de Matemática do Lucas — os dois entrarão instantaneamente na mesma **`SALA-XXXX`** com cronômetro de 15 minutos e chat em tempo real!

---

## 6. Banco de Dados e Deploy do MVP em Nuvem

Consulte o guia completo em **[DEPLOY.md](DEPLOY.md)** para:
- Entender como o SQLite (`data/aprendejunto.db` em modo `WAL`) funciona localmente com zero configuração;
- Onde hospedar o MVP com **HTTPS + WebSocket (`Socket.IO`) + Volume Persistente (`/data`)** para testes reais no celular com o Grupo Beta (**Railway**, **Fly.io em São Paulo** ou **Render** usando os arquivos `Dockerfile` e `render.yaml` já prontos);
- Como evoluir para **Turso (LibSQL)** ou **PostgreSQL (Supabase / Neon)** após a validação do MVP.

---

### Endpoints Principais da API REST

| Método & Rota | Descrição |
| :--- | :--- |
| `GET /api/health` | Status do servidor, driver de banco (`turso` ou `local-sqlite`), relógio autoritativo e métricas da comunidade. |
| `GET /api/auth/check-username` | Verifica formato e disponibilidade de `@usuário` em tempo real com sugestão alternativa. |
| `POST /api/auth/register` | Cadastro estruturado com e-mail, `@usuário`, senha (`scrypt`), token de sessão e `+3 moedas`. |
| `POST /api/auth/login` | Autenticação por e-mail ou `@usuário` + senha (detecta contas legadas `ALU-XXXX`). |
| `POST /api/auth/claim-legacy` | Vincula e-mail, `@usuário` e senha a uma conta antiga `ALU-XXXX` preservando moedas e chats. |
| `GET /api/auth/me` | Valida a sessão autenticada (`Bearer Token`) e retorna o perfil privado do estudante. |
| `GET /api/students` | Pesquisa de alunos e tutores da **Rede de Estudos** (por `@usuário`, nome, série ou matéria). |
| `GET / PATCH /api/students/:id` | Consulta pública e edição de perfil (`@usuário`, nome, e-mail, série, matérias e senha). |
| `GET / POST / DELETE /api/students/:id/connections` | Listar, salvar (`seguir`) e remover colegas/tutores salvos na Rede de Estudos. |
| `GET /api/students/:id/chats` | Histórico de todas as pessoas com quem o aluno conversou no Chat Direto + total de mensagens não lidas. |
| `POST /api/chats/direct` | Abre ou recupera de forma idempotente o canal direto `CHAT-XXXX` entre dois estudantes. |
| `GET / POST /api/chats/:threadId(/messages)` | Consulta histórico, sincronização incremental (`afterId`), leitura ao vivo (`✓✓`) e envio idempotente (`clientMsgId`). |
| `GET / POST /api/doubts` | Lista dúvidas abertas no Mural e publica nova dúvida (`-1 moeda`). |
| `POST /api/doubts/:id/accept` | Realiza o *match* e cria a Sala Rápida de 15 min (`SALA-XXXX`). |
| `GET / POST /api/rooms/:roomId(/messages|/complete|/rate)` | Chat ao vivo de 15 min com delta sync (`afterId`), conclusão (`+1 moeda` ao Tutor) e avaliação 1–5 estrelas. |

---

## 7. Estrutura de Pastas

```text
app-aprende-junto/
├── docs/
│   └── diagramas/              # Fluxos em PNG e BPMN 2.0 (.bpm / .bpmn)
├── public/
│   ├── css/styles.css          # Variáveis CSS oficiais (Light & Dark Mode, zero verde)
│   ├── icons/                  # Logo oficial em SVG + ícones PWA 192x192 e 512x512
│   ├── js/app.js               # Cliente SPA Vanilla JS + Socket.IO + instalação PWA
│   ├── index.html              # Shell semântico mobile-first
│   ├── manifest.webmanifest    # Manifesto Web App instalável
│   └── sw.js                   # Service Worker (cache App Shell + fallback offline)
├── scripts/
│   ├── generate-icons.js       # Gerador puro Node.js dos ícones PNG da marca
│   └── smoke-test.js           # Suíte de testes de integração, segurança de sala e latência
├── src/
│   ├── routes/api.js           # Endpoints REST (alunos, mural, salas, avaliações)
│   ├── db.js                   # Schema SQLite, transações ACID de moedas e dados iniciais
│   └── server.js               # Servidor HTTP + Socket.IO + expiração automática de 15 min
└── package.json
```
