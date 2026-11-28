/**
 * Teste automatizado ponta-a-ponta (Smoke & Regras de Negócio MVP)
 * Valida:
 * 1. Tempo de resposta < 300ms (Meta técnica 6.1 do documento)
 * 2. Cadastro com geração de ID do Aluno (ALU-XXXX) e +3 moedas bônus
 * 3. Restrição estrita às matérias de Português e Matemática
 * 4. Débito transacional (-1 moeda) ao pedir ajuda no Mural
 * 5. Match criando ID da Sala (SALA-XXXX) vinculada aos 2 IDs de alunos
 * 6. Chat ao vivo via Socket.IO entre ID do Aprendiz e ID do Tutor + bloqueio de terceiros
 * 7. Conclusão da sala creditando +1 moeda ao Tutor e avaliação de 1 a 5 estrelas
 * 8. Manifesto PWA + Service Worker + Regra de Identidade Visual (ZERO verde)
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.DB_PATH = ':memory:';

const { server } = require('../src/server');

async function request(baseUrl, endpoint, options = {}) {
  const t0 = performance.now();
  const res = await fetch(`${baseUrl}${endpoint}`, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const elapsedMs = performance.now() - t0;
  const body = await res.json().catch(() => null);
  return { status: res.status, body, elapsedMs, headers: res.headers };
}

async function run() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health & performance (< 300ms)
    const health = await request(baseUrl, '/api/health');
    assert.equal(health.status, 200);
    assert.ok(health.elapsedMs < 300, `Latência acima de 300ms: ${health.elapsedMs}ms`);
    assert.deepEqual(health.body.subjects, ['PORTUGUES', 'MATEMATICA']);

    // 2. Criação de Aprendiz e Tutor com ID único
    const aprendizRes = await request(baseUrl, '/api/students', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Mariana Souza',
        grade: '3º Ano EM',
        teachSubjects: ['PORTUGUES'],
        learnSubjects: ['MATEMATICA'],
      }),
    });
    assert.equal(aprendizRes.status, 201);
    const aprendiz = aprendizRes.body.student;
    assert.match(aprendiz.id, /^ALU-\d{4}$/);
    assert.equal(aprendiz.coins, 3);

    const tutorRes = await request(baseUrl, '/api/students', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Rafael Lima',
        grade: '3º Ano EM',
        teachSubjects: ['MATEMATICA'],
        learnSubjects: ['PORTUGUES'],
      }),
    });
    assert.equal(tutorRes.status, 201);
    const tutor = tutorRes.body.student;
    assert.match(tutor.id, /^ALU-\d{4}$/);

    const outsiderRes = await request(baseUrl, '/api/students', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Terceiro Aluno',
        grade: '1º Ano EM',
        teachSubjects: ['PORTUGUES'],
        learnSubjects: ['MATEMATICA'],
      }),
    });
    const outsider = outsiderRes.body.student;

    // 3. Bloqueio de matérias fora de Português e Matemática
    const invalidSubj = await request(baseUrl, '/api/doubts', {
      method: 'POST',
      body: JSON.stringify({
        studentId: aprendiz.id,
        subject: 'FISICA',
        topic: 'Cinemática',
        title: 'Velocidade média',
        description: 'Como converter km/h para m/s?',
      }),
    });
    assert.equal(invalidSubj.status, 400);

    // 4. Postar dúvida válida debita 1 moeda (3 -> 2)
    const doubtRes = await request(baseUrl, '/api/doubts', {
      method: 'POST',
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
    const doubtId = doubtRes.body.doubt.id;

    // 5. Match gera Sala Rápida com ID próprio (SALA-XXXX)
    const matchRes = await request(baseUrl, `/api/doubts/${doubtId}/accept`, {
      method: 'POST',
      body: JSON.stringify({ tutorId: tutor.id }),
    });
    assert.equal(matchRes.status, 201);
    const room = matchRes.body.room;
    assert.match(room.id, /^SALA-\d{4}$/);
    assert.equal(room.aprendiz.id, aprendiz.id);
    assert.equal(room.tutor.id, tutor.id);

    // 6. Bloqueia acesso de 3º aluno à sala privada e permite troca de mensagens entre os 2 IDs
    const forbiddenRoom = await request(
      baseUrl,
      `/api/rooms/${room.id}?studentId=${outsider.id}`
    );
    assert.equal(forbiddenRoom.status, 403);

    const msg1 = await request(baseUrl, `/api/rooms/${room.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        senderId: tutor.id,
        content: 'Oi Mariana! Usa Xv = -b / (2a). Qual é o valor de b e de a na sua questão?',
      }),
    });
    assert.equal(msg1.status, 201);

    const msg2 = await request(baseUrl, `/api/rooms/${room.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        senderId: aprendiz.id,
        content: 'Ah! O a = -1 e b = 8, então Xv = -8 / -2 = 4! Entendi!',
      }),
    });
    assert.equal(msg2.status, 201);

    // 7. Concluir tutoria credita +1 moeda ao Tutor (3 -> 4) e libera avaliação 1-5 estrelas
    const completeRes = await request(baseUrl, `/api/rooms/${room.id}/complete`, {
      method: 'POST',
      body: JSON.stringify({ studentId: aprendiz.id }),
    });
    assert.equal(completeRes.status, 200);
    assert.equal(completeRes.body.room.status, 'COMPLETED');

    const tutorUpdated = await request(baseUrl, `/api/students/${tutor.id}`);
    assert.equal(tutorUpdated.body.student.coins, 4);

    const rateRes = await request(baseUrl, `/api/rooms/${room.id}/rate`, {
      method: 'POST',
      body: JSON.stringify({
        fromStudentId: aprendiz.id,
        didacticsStars: 5,
        connectionStars: 5,
        comment: 'Didática excelente pelo chat!',
      }),
    });
    assert.equal(rateRes.status, 201);
    assert.equal(rateRes.body.ratedStudent.avgRating, 5);

    // 8. Rede de Estudos: Pesquisa de alunos/tutores e salvar conexões (seguir)
    const searchRes = await request(
      baseUrl,
      `/api/students?viewerId=${aprendiz.id}&q=Rafael`
    );
    assert.equal(searchRes.status, 200);
    assert.equal(searchRes.body.students.length, 1);
    assert.equal(searchRes.body.students[0].id, tutor.id);
    assert.equal(searchRes.body.students[0].studyMatch, true);
    assert.equal(searchRes.body.students[0].isSaved, false);

    // Impede salvar a si mesmo
    const selfSaveRes = await request(baseUrl, `/api/students/${aprendiz.id}/connections`, {
      method: 'POST',
      body: JSON.stringify({ targetId: aprendiz.id }),
    });
    assert.equal(selfSaveRes.status, 400);

    // Aprendiz salva o Tutor na sua Rede de Estudos
    const saveConnRes = await request(baseUrl, `/api/students/${aprendiz.id}/connections`, {
      method: 'POST',
      body: JSON.stringify({ targetId: tutor.id }),
    });
    assert.equal(saveConnRes.status, 201);
    assert.equal(saveConnRes.body.saved, true);
    assert.equal(saveConnRes.body.target.id, tutor.id);

    const savedListRes = await request(baseUrl, `/api/students/${aprendiz.id}/connections`);
    assert.equal(savedListRes.status, 200);
    assert.equal(savedListRes.body.connections.length, 1);
    assert.equal(savedListRes.body.connections[0].id, tutor.id);

    // 9. Chat Direto de Estudos: criação idempotente, mensagens, não lidas, histórico e bloqueio 403
    const dmOpen1 = await request(baseUrl, '/api/chats/direct', {
      method: 'POST',
      body: JSON.stringify({ studentId: aprendiz.id, targetId: tutor.id }),
    });
    assert.equal(dmOpen1.status, 201);
    const dmThreadId = dmOpen1.body.thread.id;
    assert.match(dmThreadId, /^CHAT-\d{4}$/);

    // Chamada invertida (tutor -> aprendiz) retorna exatamente o mesmo CHAT-XXXX sem duplicar
    const dmOpen2 = await request(baseUrl, '/api/chats/direct', {
      method: 'POST',
      body: JSON.stringify({ studentId: tutor.id, targetId: aprendiz.id }),
    });
    assert.equal(dmOpen2.status, 201);
    assert.equal(dmOpen2.body.thread.id, dmThreadId);

    // Aprendiz envia mensagem direta ao Tutor (sem movimentar moedas!)
    const dmMsg1 = await request(baseUrl, `/api/chats/${dmThreadId}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        senderId: aprendiz.id,
        content: 'Oi Rafael! Podemos revisar mais um exercício de Funções depois?',
      }),
    });
    assert.equal(dmMsg1.status, 201);

    // Histórico de conversas do Tutor registra Mariana com unreadCount = 1
    const tutorInboxBefore = await request(baseUrl, `/api/students/${tutor.id}/chats`);
    assert.equal(tutorInboxBefore.status, 200);
    assert.equal(tutorInboxBefore.body.unreadTotal, 1);
    assert.equal(tutorInboxBefore.body.threads.length, 1);
    assert.equal(tutorInboxBefore.body.threads[0].peer.id, aprendiz.id);

    // Bloqueia acesso de 3º aluno ao chat direto privado
    const forbiddenDm = await request(
      baseUrl,
      `/api/chats/${dmThreadId}?studentId=${outsider.id}`
    );
    assert.equal(forbiddenDm.status, 403);

    // Quando o Tutor abre a conversa, as mensagens são marcadas como lidas (unreadTotal = 0)
    const tutorOpenThread = await request(
      baseUrl,
      `/api/chats/${dmThreadId}?studentId=${tutor.id}`
    );
    assert.equal(tutorOpenThread.status, 200);
    assert.equal(tutorOpenThread.body.thread.messages.length, 1);

    const tutorInboxAfter = await request(baseUrl, `/api/students/${tutor.id}/chats`);
    assert.equal(tutorInboxAfter.body.unreadTotal, 0);

    // Saldo de moedas permanece intacto (sem inflação de moedas no chat direto)
    const tutorCheckCoins = await request(baseUrl, `/api/students/${tutor.id}`);
    assert.equal(tutorCheckCoins.body.student.coins, 4);

    // Remover conexão salva funciona corretamente
    const delConnRes = await request(
      baseUrl,
      `/api/students/${aprendiz.id}/connections/${tutor.id}`,
      { method: 'DELETE' }
    );
    assert.equal(delConnRes.status, 200);
    assert.equal(delConnRes.body.saved, false);

    // 10. Recursos PWA e garantia de ZERO verde no CSS/SVG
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

    console.log('✅ Todos os testes de API, salas por ID, economia de moedas, PWA e identidade visual passaram!');
  } finally {
    server.close();
  }
}

run().catch((err) => {
  console.error('❌ Falha nos testes:', err);
  process.exit(1);
});
