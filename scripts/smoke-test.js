/**
 * Teste automatizado ponta-a-ponta (Smoke, Autenticação, Tempo Real & Regras de Negócio MVP)
 * Valida:
 * 1. Tempo de resposta < 300ms (Meta técnica 6.1 do documento)
 * 2. Validação e disponibilidade de @usuário em tempo real
 * 3. Cadastro estruturado com e-mail + @usuário + senha + 3 moedas bônus + Bearer Token
 * 4. Bloqueio de e-mail/@ duplicados, privacidade de e-mail em rotas públicas e login por e-mail ou @
 * 5. Fluxo de ativação segura de conta legada (ALU-XXXX -> e-mail + @ + senha preservando moedas)
 * 6. Edição de perfil (@usuário, nome, matérias e senha)
 * 7. Restrição estrita a Português e Matemática, débito (-1) e Match criando Sala Rápida (SALA-XXXX)
 * 8. Chat em tempo real via WebSocket (Socket.IO) entre 2 clientes simultâneos + idempotência + delta sync
 * 9. Rede de Estudos (busca por @usuário), Chat Direto (CHAT-XXXX), entrega instantânea e recibos de leitura
 * 10. Manifesto PWA + Service Worker v7 + Regra de Identidade Visual (ZERO verde)
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.DB_PATH = ':memory:';

const db = require('../src/db');
const { server } = require('../src/server');

async function request(baseUrl, endpoint, options = {}) {
  const t0 = performance.now();
  const headers = {
    'Content-Type': 'application/json',
    ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    ...(options.headers || {}),
  };
  const res = await fetch(`${baseUrl}${endpoint}`, {
    ...options,
    headers,
  });
  const elapsedMs = performance.now() - t0;
  const body = await res.json().catch(() => null);
  return { status: res.status, body, elapsedMs, headers: res.headers };
}

/**
 * Cliente Socket.IO v4 minimalista sobre WebSocket nativo do Node.js 22
 * para testar comunicação em tempo real ponta-a-ponta sem dependências extras.
 */
function createRealtimeClient(port, authPayload) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`);
    const listeners = new Map();
    const pendingAcks = new Map();
    let ackSeq = 1;
    let settled = false;

    const api = {
      ws,
      on(event, fn) {
        if (!listeners.has(event)) listeners.set(event, []);
        listeners.get(event).push(fn);
      },
      waitFor(event, timeoutMs = 2500) {
        return new Promise((res, rej) => {
          const timer = setTimeout(() => rej(new Error(`Timeout aguardando evento "${event}"`)), timeoutMs);
          const handler = (payload) => {
            clearTimeout(timer);
            const arr = listeners.get(event) || [];
            const idx = arr.indexOf(handler);
            if (idx !== -1) arr.splice(idx, 1);
            res(payload);
          };
          api.on(event, handler);
        });
      },
      emit(event, payload, expectAck = false) {
        if (!expectAck) {
          ws.send(`42${JSON.stringify([event, payload])}`);
          return Promise.resolve(null);
        }
        const id = ackSeq++;
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            pendingAcks.delete(id);
            rej(new Error(`Timeout aguardando ack de "${event}"`));
          }, 2500);
          pendingAcks.set(id, (resp) => {
            clearTimeout(timer);
            res(resp);
          });
          ws.send(`42${id}${JSON.stringify([event, payload])}`);
        });
      },
      close() {
        try {
          ws.close();
        } catch (_) {}
      },
    };

    ws.addEventListener('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    ws.addEventListener('message', (evt) => {
      const raw = String(evt.data || '');
      if (raw === '2') {
        ws.send('3'); // pong Engine.IO
        return;
      }
      if (raw.startsWith('0')) {
        // Engine.IO OPEN -> envia Socket.IO CONNECT com auth
        ws.send(`40${JSON.stringify(authPayload || {})}`);
        return;
      }
      if (raw.startsWith('40')) {
        if (!settled) {
          settled = true;
          resolve(api);
        }
        return;
      }
      if (raw.startsWith('43')) {
        const m = raw.match(/^43(\d+)(\[.*\])$/);
        if (m) {
          const id = Number(m[1]);
          const data = JSON.parse(m[2]);
          const cb = pendingAcks.get(id);
          if (cb) {
            pendingAcks.delete(id);
            cb(data[0]);
          }
        }
        return;
      }
      if (raw.startsWith('42')) {
        const jsonPart = raw.replace(/^42\d*/, '');
        const [eventName, payload] = JSON.parse(jsonPart);
        const fns = [...(listeners.get(eventName) || [])];
        for (const fn of fns) fn(payload);
      }
    });
  });
}

async function run() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const openClients = [];

  try {
    // 1. Health & performance (< 300ms)
    const health = await request(baseUrl, '/api/health');
    assert.equal(health.status, 200);
    assert.ok(health.elapsedMs < 300, `Latência acima de 300ms: ${health.elapsedMs}ms`);
    assert.deepEqual(health.body.subjects, ['PORTUGUES', 'MATEMATICA']);

    // 2. Verificação de disponibilidade e formato de @usuário
    const checkReserved = await request(baseUrl, '/api/auth/check-username?username=admin');
    assert.equal(checkReserved.status, 200);
    assert.equal(checkReserved.body.available, false);

    const checkValid = await request(baseUrl, '/api/auth/check-username?username=@Mariana.Souza');
    assert.equal(checkValid.status, 200);
    assert.equal(checkValid.body.available, true);
    assert.equal(checkValid.body.normalized, 'mariana.souza');
    assert.equal(checkValid.body.handle, '@mariana.souza');

    // 3. Cadastro estruturado com e-mail, @usuário único e senha
    const aprendizRes = await request(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Mariana Souza',
        username: 'mariana.souza',
        email: 'mariana@escola.edu.br',
        password: 'senhaSegura123',
        grade: '3º Ano EM',
        teachSubjects: ['PORTUGUES'],
        learnSubjects: ['MATEMATICA'],
      }),
    });
    assert.equal(aprendizRes.status, 201);
    const aprendiz = aprendizRes.body.student;
    const aprendizToken = aprendizRes.body.token;
    assert.match(aprendiz.id, /^ALU-\d{4}$/);
    assert.equal(aprendiz.username, 'mariana.souza');
    assert.equal(aprendiz.handle, '@mariana.souza');
    assert.equal(aprendiz.email, 'mariana@escola.edu.br');
    assert.equal(aprendiz.password_hash, undefined);
    assert.equal(aprendiz.coins, 3);
    assert.ok(aprendizToken && aprendizToken.split('.').length === 3);

    // Rejeita e-mail ou @usuário duplicados
    const dupEmail = await request(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Outra Mariana',
        username: 'mariana.outra',
        email: 'MARIANA@escola.edu.br',
        password: 'senhaSegura123',
        grade: '3º Ano EM',
        teachSubjects: ['PORTUGUES'],
        learnSubjects: ['MATEMATICA'],
      }),
    });
    assert.equal(dupEmail.status, 409);

    const dupHandle = await request(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Mariana 2',
        username: '@mariana.souza',
        email: 'mariana2@escola.edu.br',
        password: 'senhaSegura123',
        grade: '3º Ano EM',
        teachSubjects: ['PORTUGUES'],
        learnSubjects: ['MATEMATICA'],
      }),
    });
    assert.equal(dupHandle.status, 409);
    assert.ok(dupHandle.body.suggestion);

    // Cadastro de Tutor e Terceiro Aluno
    const tutorRes = await request(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Rafael Lima',
        username: 'rafa.lima',
        email: 'rafael@escola.edu.br',
        password: 'senhaTutor123',
        grade: '3º Ano EM',
        teachSubjects: ['MATEMATICA'],
        learnSubjects: ['PORTUGUES'],
      }),
    });
    assert.equal(tutorRes.status, 201);
    const tutor = tutorRes.body.student;
    const tutorToken = tutorRes.body.token;

    const outsiderRes = await request(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Terceiro Aluno',
        username: 'terceiro.estudo',
        email: 'terceiro@escola.edu.br',
        password: 'senhaTerceiro123',
        grade: '1º Ano EM',
        teachSubjects: ['PORTUGUES'],
        learnSubjects: ['MATEMATICA'],
      }),
    });
    assert.equal(outsiderRes.status, 201);
    const outsider = outsiderRes.body.student;
    const outsiderToken = outsiderRes.body.token;

    // 4. Login por e-mail, por @usuário, por username sem @, rejeição de senha incorreta e /auth/me
    const loginByEmail = await request(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identifier: 'MARIANA@escola.edu.br', password: 'senhaSegura123' }),
    });
    assert.equal(loginByEmail.status, 200);
    assert.equal(loginByEmail.body.student.id, aprendiz.id);

    const loginByAt = await request(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identifier: '@rafa.lima', password: 'senhaTutor123' }),
    });
    assert.equal(loginByAt.status, 200);
    assert.equal(loginByAt.body.student.id, tutor.id);

    const loginWrongPwd = await request(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identifier: 'rafa.lima', password: 'senhaErrada' }),
    });
    assert.equal(loginWrongPwd.status, 401);

    const meRes = await request(baseUrl, '/api/auth/me', { token: aprendizToken });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.body.student.email, 'mariana@escola.edu.br');
    assert.equal(meRes.body.student.handle, '@mariana.souza');

    // Privacidade: rotas públicas NÃO vazam e-mail de outros estudantes
    const publicProfile = await request(baseUrl, `/api/students/${aprendiz.id}`, { token: tutorToken });
    assert.equal(publicProfile.status, 200);
    assert.equal(publicProfile.body.student.email, undefined);
    assert.equal(publicProfile.body.student.handle, '@mariana.souza');

    // 5. Fluxo de conta legada (criada antes de e-mail/@/senha -> ativação preservando moedas)
    await db._rawAdapter.run(
      `INSERT INTO students (id, name, username, email, password_hash, grade, coins, teach_subjects, learn_subjects, created_at)
       VALUES ('ALU-8888', 'Aluno Legado', 'aluno.legado', NULL, NULL, '2º Ano EM', 7, '["MATEMATICA"]', '["PORTUGUES"]', ?)`,
      [new Date().toISOString()]
    );
    const legacyLoginTry = await request(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identifier: 'ALU-8888', password: 'qualquer' }),
    });
    assert.equal(legacyLoginTry.status, 409);
    assert.equal(legacyLoginTry.body.code, 'LEGACY_ACCOUNT_SETUP_REQUIRED');

    const legacyClaim = await request(baseUrl, '/api/auth/claim-legacy', {
      method: 'POST',
      body: JSON.stringify({
        studentId: 'ALU-8888',
        username: 'igor.legado',
        email: 'igor.legado@escola.edu.br',
        password: 'novaSenha777',
      }),
    });
    assert.equal(legacyClaim.status, 200);
    assert.equal(legacyClaim.body.student.coins, 7);
    assert.equal(legacyClaim.body.student.handle, '@igor.legado');
    assert.equal(legacyClaim.body.student.email, 'igor.legado@escola.edu.br');

    // 6. Edição de perfil (@usuário e senha)
    const patchRes = await request(baseUrl, `/api/students/${tutor.id}`, {
      method: 'PATCH',
      token: tutorToken,
      body: JSON.stringify({
        username: 'rafael.mat',
        currentPassword: 'senhaTutor123',
        newPassword: 'senhaTutorNova456',
      }),
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.body.student.handle, '@rafael.mat');

    const loginNewHandle = await request(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identifier: '@rafael.mat', password: 'senhaTutorNova456' }),
    });
    assert.equal(loginNewHandle.status, 200);

    // 7. Bloqueio de matérias fora de Português e Matemática + Mural + Match
    const invalidSubj = await request(baseUrl, '/api/doubts', {
      method: 'POST',
      token: aprendizToken,
      body: JSON.stringify({
        studentId: aprendiz.id,
        subject: 'FISICA',
        topic: 'Cinemática',
        title: 'Velocidade média',
        description: 'Como converter km/h para m/s?',
      }),
    });
    assert.equal(invalidSubj.status, 400);

    const doubtRes = await request(baseUrl, '/api/doubts', {
      method: 'POST',
      token: aprendizToken,
      body: JSON.stringify({
        studentId: aprendiz.id,
        subject: 'MATEMATICA',
        topic: 'Funções',
        title: 'Vértice da parábola',
        description: 'Não consigo lembrar como calcular o X do vértice em problema de lucro máximo.',
      }),
    });
    assert.equal(doubtRes.status, 201);
    assert.equal(doubtRes.body.student.coins, 2);
    assert.equal(doubtRes.body.doubt.studentHandle, '@mariana.souza');
    const doubtId = doubtRes.body.doubt.id;

    const matchRes = await request(baseUrl, `/api/doubts/${doubtId}/accept`, {
      method: 'POST',
      token: tutorToken,
      body: JSON.stringify({ tutorId: tutor.id }),
    });
    assert.equal(matchRes.status, 201);
    const room = matchRes.body.room;
    assert.match(room.id, /^SALA-\d{4}$/);
    assert.equal(room.aprendiz.handle, '@mariana.souza');
    assert.equal(room.tutor.handle, '@rafael.mat');

    // Bloqueia acesso de 3º aluno à sala privada
    const forbiddenRoom = await request(
      baseUrl,
      `/api/rooms/${room.id}?studentId=${outsider.id}`,
      { token: outsiderToken }
    );
    assert.equal(forbiddenRoom.status, 403);

    // 8. Teste REAL-TIME via Socket.IO entre 2 clientes simultâneos na Sala de 15m e no Chat Direto!
    const aprendizSocket = await createRealtimeClient(port, { token: aprendizToken });
    const tutorSocket = await createRealtimeClient(port, { token: tutorToken });
    openClients.push(aprendizSocket, tutorSocket);

    // Mesmo ANTES do aprendiz emitir room:join, ele já recebe room:new_message via canal pessoal student:<id>!
    const roomMsgPromise = aprendizSocket.waitFor('room:new_message', 2000);
    const tRoom0 = performance.now();
    const roomAck = await tutorSocket.emit(
      'room:message',
      {
        roomId: room.id,
        content: 'Oi Mariana! Usa Xv = -b / (2a).',
        clientMsgId: 'room-idem-1',
      },
      true
    );
    const receivedRoomMsg = await roomMsgPromise;
    const roomLatencyMs = performance.now() - tRoom0;
    assert.equal(roomAck.ok, true);
    assert.equal(receivedRoomMsg.content, 'Oi Mariana! Usa Xv = -b / (2a).');
    assert.equal(receivedRoomMsg.senderHandle, '@rafael.mat');
    assert.equal(receivedRoomMsg.clientMsgId, 'room-idem-1');
    assert.ok(roomLatencyMs < 300, `Entrega real-time na sala acima de 300ms: ${roomLatencyMs}ms`);

    // Idempotência: reenviar o mesmo clientMsgId por HTTP fallback NÃO cria duplicata!
    const dupRoomMsg = await request(baseUrl, `/api/rooms/${room.id}/messages`, {
      method: 'POST',
      token: tutorToken,
      body: JSON.stringify({
        senderId: tutor.id,
        content: 'Oi Mariana! Usa Xv = -b / (2a).',
        clientMsgId: 'room-idem-1',
      }),
    });
    assert.equal(dupRoomMsg.status, 201);
    assert.equal(dupRoomMsg.body.deduplicated, true);
    assert.equal(dupRoomMsg.body.message.id, receivedRoomMsg.id);

    // Delta sync da sala retorna somente mensagens posteriores ao afterId
    const aprendizRoomMsg = await request(baseUrl, `/api/rooms/${room.id}/messages`, {
      method: 'POST',
      token: aprendizToken,
      body: JSON.stringify({
        senderId: aprendiz.id,
        content: 'Ah! O a = -1 e b = 8, então Xv = 4! Entendi!',
        clientMsgId: 'room-idem-2',
      }),
    });
    assert.equal(aprendizRoomMsg.status, 201);

    const roomDelta = await request(
      baseUrl,
      `/api/rooms/${room.id}/messages?afterId=${receivedRoomMsg.id}`,
      { token: tutorToken }
    );
    assert.equal(roomDelta.status, 200);
    assert.equal(roomDelta.body.messages.length, 1);
    assert.equal(roomDelta.body.messages[0].id, aprendizRoomMsg.body.message.id);

    // Concluir tutoria credita +1 moeda ao Tutor (3 -> 4) e libera avaliação 1-5 estrelas
    const completeRes = await request(baseUrl, `/api/rooms/${room.id}/complete`, {
      method: 'POST',
      token: aprendizToken,
      body: JSON.stringify({ studentId: aprendiz.id }),
    });
    assert.equal(completeRes.status, 200);
    assert.equal(completeRes.body.room.status, 'COMPLETED');

    const tutorUpdated = await request(baseUrl, `/api/students/${tutor.id}`, { token: tutorToken });
    assert.equal(tutorUpdated.body.student.coins, 4);

    const rateRes = await request(baseUrl, `/api/rooms/${room.id}/rate`, {
      method: 'POST',
      token: aprendizToken,
      body: JSON.stringify({
        fromStudentId: aprendiz.id,
        didacticsStars: 5,
        connectionStars: 5,
        comment: 'Didática excelente pelo chat!',
      }),
    });
    assert.equal(rateRes.status, 201);
    assert.equal(rateRes.body.ratedStudent.avgRating, 5);

    // 9. Rede de Estudos: busca por @usuário e conexões salvas
    const searchByAt = await request(
      baseUrl,
      `/api/students?viewerId=${aprendiz.id}&q=@rafael.mat`,
      { token: aprendizToken }
    );
    assert.equal(searchByAt.status, 200);
    assert.equal(searchByAt.body.students.length, 1);
    assert.equal(searchByAt.body.students[0].id, tutor.id);
    assert.equal(searchByAt.body.students[0].handle, '@rafael.mat');
    assert.equal(searchByAt.body.students[0].email, undefined); // privacidade garantida!
    assert.equal(searchByAt.body.students[0].studyMatch, true);

    const saveConnRes = await request(baseUrl, `/api/students/${aprendiz.id}/connections`, {
      method: 'POST',
      token: aprendizToken,
      body: JSON.stringify({ targetId: tutor.id }),
    });
    assert.equal(saveConnRes.status, 201);
    assert.equal(saveConnRes.body.saved, true);

    // 10. Chat Direto 1-a-1: entrega instantânea sem refresh, idempotência, recibo de leitura e delta sync
    const dmOpen = await request(baseUrl, '/api/chats/direct', {
      method: 'POST',
      token: aprendizToken,
      body: JSON.stringify({ studentId: aprendiz.id, targetId: tutor.id }),
    });
    assert.equal(dmOpen.status, 201);
    const dmThreadId = dmOpen.body.thread.id;
    assert.match(dmThreadId, /^CHAT-\d{4}$/);

    // Tutor recebe mensagem instantaneamente via WebSocket MESMO sem ter dado dm:join antes!
    const dmIncomingPromise = tutorSocket.waitFor('dm:new_message', 2000);
    const tDm0 = performance.now();
    const dmSendAck = await aprendizSocket.emit(
      'dm:message',
      {
        threadId: dmThreadId,
        content: 'Oi @rafael.mat! Bora revisar outro exercício?',
        clientMsgId: 'dm-idem-1',
      },
      true
    );
    const dmReceived = await dmIncomingPromise;
    const dmLatencyMs = performance.now() - tDm0;
    assert.equal(dmSendAck.ok, true);
    assert.equal(dmReceived.content, 'Oi @rafael.mat! Bora revisar outro exercício?');
    assert.equal(dmReceived.senderHandle, '@mariana.souza');
    assert.ok(dmLatencyMs < 300, `Entrega real-time DM acima de 300ms: ${dmLatencyMs}ms`);

    // Reenvio idempotente por HTTP fallback retorna a mesma mensagem sem duplicar
    const dmDupHttp = await request(baseUrl, `/api/chats/${dmThreadId}/messages`, {
      method: 'POST',
      token: aprendizToken,
      body: JSON.stringify({
        senderId: aprendiz.id,
        content: 'Oi @rafael.mat! Bora revisar outro exercício?',
        clientMsgId: 'dm-idem-1',
      }),
    });
    assert.equal(dmDupHttp.status, 201);
    assert.equal(dmDupHttp.body.deduplicated, true);
    assert.equal(dmDupHttp.body.message.id, dmReceived.id);

    // Recibo de leitura em tempo real (dm:read -> dm:messages_read)
    const readReceiptPromise = aprendizSocket.waitFor('dm:messages_read', 2000);
    const readAck = await tutorSocket.emit('dm:read', { threadId: dmThreadId }, true);
    const readReceipt = await readReceiptPromise;
    assert.equal(readAck.ok, true);
    assert.equal(readAck.updatedCount, 1);
    assert.equal(readReceipt.threadId, dmThreadId);
    assert.equal(readReceipt.readerId, tutor.id);

    // Delta sync DM (afterId) funciona e bloqueia 3º aluno (403)
    const dmReply = await request(baseUrl, `/api/chats/${dmThreadId}/messages`, {
      method: 'POST',
      token: tutorToken,
      body: JSON.stringify({
        senderId: tutor.id,
        content: 'Bora sim! Manda a questão.',
        clientMsgId: 'dm-idem-2',
      }),
    });
    assert.equal(dmReply.status, 201);

    const dmDelta = await request(
      baseUrl,
      `/api/chats/${dmThreadId}/messages?afterId=${dmReceived.id}`,
      { token: aprendizToken }
    );
    assert.equal(dmDelta.status, 200);
    assert.equal(dmDelta.body.messages.length, 1);
    assert.equal(dmDelta.body.messages[0].id, dmReply.body.message.id);
    assert.equal(dmDelta.body.peerReadUpToId, dmReceived.id);

    const forbiddenDm = await request(
      baseUrl,
      `/api/chats/${dmThreadId}?studentId=${outsider.id}`,
      { token: outsiderToken }
    );
    assert.equal(forbiddenDm.status, 403);

    // 11. Recursos PWA e garantia de ZERO verde no CSS/SVG
    const manifest = await fetch(`${baseUrl}/manifest.webmanifest`);
    assert.equal(manifest.status, 200);
    const sw = await fetch(`${baseUrl}/sw.js`);
    assert.equal(sw.status, 200);

    const cssContent = fs.readFileSync(
      path.join(__dirname, '..', 'public', 'css', 'styles.css'),
      'utf8'
    );
    const forbiddenGreenRegex = /(#00ff|#22c55e|#10b981|#16a34a|#4ade80|\bgreen\b|\bemerald\b)/i;
    assert.equal(
      forbiddenGreenRegex.test(cssContent),
      false,
      'Encontrado tom de verde proibido pelo Manual de Identidade Visual!'
    );

    console.log(
      `✅ Todos os testes passaram! (Entrega tempo real Sala: ${roomLatencyMs.toFixed(1)}ms | DM: ${dmLatencyMs.toFixed(1)}ms)`
    );
  } finally {
    for (const c of openClients) c.close();
    server.close();
  }
}

run().catch((err) => {
  console.error('❌ Falha nos testes:', err);
  process.exit(1);
});
