# AprendeJunto — MVP em PWA (Português e Matemática)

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
| **Banco Relacional** | MySQL (servidor externo) | **SQLite nativo (`node:sqlite`) em modo WAL** | Zero servidor externo para configurar; transações ACID (`BEGIN IMMEDIATE`) garantem integridade absoluta no saldo de moedas. |
| **Sala de 15 min** | Vídeo WebRTC puro | **Chat ao Vivo via Socket.IO (`ID do Aluno` + `ID da Sala`)** | Elimina quedas em redes móveis 3G/4G por bloqueio de NAT/TURN, economiza pacote de dados dos estudantes e mantém histórico da explicação. |
| **Frontend Mobile** | Web Responsivo | **PWA Instalável (HTML5 + CSS Variables + Vanilla JS)** | Instalável na tela inicial do Android/iOS (`manifest.webmanifest` + `Service Worker`), leve e com suporte a **Dark Mode** nativo. |

---

## 3. Funcionalidades Implementadas no MVP

1. **Cadastro e Acesso por ID Único do Aluno (`ALU-XXXX`):**
   - Registro rápido informando série, matérias que pode ensinar (**Tutor**) e matérias em que busca apoio (**Aprendiz**).
   - Concessão automática de **+3 moedas bônus de boas-vindas**.
   - Login rápido em qualquer aba/celular usando o código `ALU-XXXX`.
2. **Mural de Dúvidas em Tempo Real:**
   - Feed atualizado ao vivo via WebSocket sem precisar recarregar a página.
   - Filtros por **Todas**, **Matemática**, **Português** e **Posso ensinar**.
3. **Economia Circular e Transparente de Moedas:**
   - **Pedir ajuda:** debita `-1 moeda` no ato da publicação (com estorno automático de `+1 moeda` caso o aluno cancele antes do *match*).
   - **Ensinar um colega:** credita `+1 moeda` ao Tutor na conclusão da sessão.
   - **Extrato completo** auditável na aba *Perfil & Moedas*.
4. **Salas Rápidas de Estudo (15 Minutos — Chat ao Vivo):**
   - Ao clicar em **Ajudar**, o sistema gera uma sala privada com código único **`SALA-XXXX`**, vinculando exclusivamente o **ID do Aprendiz** e o **ID do Tutor** (terceiros recebem `403 Forbidden`).
   - Entrada automática no *match* ou acesso direto digitando o **ID da Sala** (`SALA-XXXX`) na aba *Salas (ID)*.
   - **Cronômetro regressivo sincronizado de 15:00** controlado pelo servidor, indicador de presença online, indicador de digitação e barra de atalhos rápidos de Matemática (`x²`, `√`, `Δ = b² - 4ac`) e Português (`à (com crase)`, `Sujeito → Verbo`).
5. **Sistema de Avaliação Pós-Sessão (1 a 5 Estrelas):**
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

## 7. Estrutura de Pastas

```text
app-aprende-junto/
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
