const express = require('express');
const db = require('../db');

function createApiRouter(io, getRoomPresence, isStudentOnline = () => false) {
  const router = express.Router();

  router.get('/health', async (_req, res) => {
    try {
      const stats = await db.getPlatformStats();
      res.json({
        ok: true,
        database: db.DB_DRIVER,
        serverTime: Date.now(),
        subjects: db.VALID_SUBJECTS,
        roomDurationSeconds: db.ROOM_DURATION_SECONDS,
        stats,
      });
    } catch (err) {
      res.status(500).json({ ok: false, database: db.DB_DRIVER, error: err.message });
    }
  });

  // Pesquisa de alunos e tutores da Rede de Estudos
  router.get('/students', async (req, res) => {
    try {
      const savedOnly = req.query.savedOnly === '1' || req.query.savedOnly === 'true';
      const students = await db.searchDirectoryStudents({
        viewerId: req.query.viewerId || '',
        queryText: req.query.q || '',
        subject: req.query.subject || '',
        roleFilter: req.query.role || '',
        savedOnly,
      });
      res.json({
        students: students.map((st) => ({
          ...st,
          isOnline: Boolean(isStudentOnline(st.id)),
        })),
        serverTime: Date.now(),
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Cadastro de novo aluno (+3 moedas de boas-vindas)
  router.post('/students', async (req, res) => {
    try {
      const student = await db.createStudent(req.body || {});
      io.emit('stats:updated', await db.getPlatformStats());
      res.status(201).json({ student });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Login / consulta por ID do Aluno (ex: ALU-1001)
  router.get('/students/:id', async (req, res) => {
    try {
      const student = await db.getStudentById(req.params.id);
      if (!student) {
        return res.status(404).json({ error: 'ID de aluno não encontrado. Verifique o código (ex: ALU-1001).' });
      }
      res.json({ student });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Atualização de matérias de facilidade (Tutor) e dificuldade (Aprendiz)
  router.patch('/students/:id', async (req, res) => {
    try {
      const student = await db.updateStudentProfile(req.params.id, req.body || {});
      res.json({ student });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Extrato transparente de moedas virtuais
  router.get('/students/:id/transactions', async (req, res) => {
    try {
      const student = await db.getStudentById(req.params.id);
      if (!student) {
        return res.status(404).json({ error: 'Aluno não encontrado.' });
      }
      const transactions = await db.listTransactions(student.id);
      res.json({ student, transactions });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Salas ativas e histórico de tutorias do aluno
  router.get('/students/:id/rooms', async (req, res) => {
    try {
      const student = await db.getStudentById(req.params.id);
      if (!student) {
        return res.status(404).json({ error: 'Aluno não encontrado.' });
      }
      const rooms = await db.listStudentRooms(student.id);
      res.json({ rooms });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Listar alunos e tutores salvos (seguindo) pelo estudante
  router.get('/students/:id/connections', async (req, res) => {
    try {
      const student = await db.getStudentById(req.params.id);
      if (!student) {
        return res.status(404).json({ error: 'Aluno não encontrado.' });
      }
      const connections = await db.listSavedConnections(student.id);
      res.json({
        connections: connections.map((st) => ({
          ...st,
          isOnline: Boolean(isStudentOnline(st.id)),
        })),
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Salvar (seguir) outro aluno ou tutor
  router.post('/students/:id/connections', async (req, res) => {
    try {
      const result = await db.saveStudentConnection({
        followerId: req.params.id,
        targetId: req.body?.targetId,
      });
      res.status(201).json({
        ...result,
        target: {
          ...result.target,
          isOnline: Boolean(isStudentOnline(result.target.id)),
        },
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Remover aluno ou tutor dos salvos
  router.delete('/students/:id/connections/:targetId', async (req, res) => {
    try {
      const result = await db.removeStudentConnection({
        followerId: req.params.id,
        targetId: req.params.targetId,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Histórico de pessoas conversadas no Chat Direto de Estudos
  router.get('/students/:id/chats', async (req, res) => {
    try {
      const student = await db.getStudentById(req.params.id);
      if (!student) {
        return res.status(404).json({ error: 'Aluno não encontrado.' });
      }
      const { threads, unreadTotal } = await db.listStudentDirectThreads(student.id);
      res.json({
        threads: threads.map((t) => ({
          ...t,
          peer: {
            ...t.peer,
            isOnline: Boolean(isStudentOnline(t.peer.id)),
          },
        })),
        unreadTotal,
        serverTime: Date.now(),
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Iniciar ou retomar Chat Direto 1-para-1 entre dois estudantes
  router.post('/chats/direct', async (req, res) => {
    try {
      const thread = await db.getOrCreateDirectThread({
        studentId: req.body?.studentId,
        targetId: req.body?.targetId,
      });
      res.status(201).json({
        thread: {
          ...thread,
          peer: thread.peer
            ? { ...thread.peer, isOnline: Boolean(isStudentOnline(thread.peer.id)) }
            : null,
        },
        serverTime: Date.now(),
      });
    } catch (err) {
      res.status(err.statusCode || 400).json({ error: err.message });
    }
  });

  // Consultar conversa direta e marcar mensagens recebidas como lidas
  router.get('/chats/:threadId', async (req, res) => {
    try {
      const studentId = String(req.query.studentId || '').trim().toUpperCase();
      if (!studentId) {
        return res.status(400).json({ error: 'Informe o studentId para consultar a conversa.' });
      }
      const thread = await db.getDirectThreadDetails({
        threadId: req.params.threadId,
        studentId,
        markRead: true,
      });
      if (!thread) {
        return res.status(404).json({ error: 'Conversa direta não encontrada.' });
      }
      res.json({
        thread: {
          ...thread,
          peer: thread.peer
            ? { ...thread.peer, isOnline: Boolean(isStudentOnline(thread.peer.id)) }
            : null,
        },
        serverTime: Date.now(),
      });
    } catch (err) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  // Enviar mensagem no Chat Direto via HTTP fallback
  router.post('/chats/:threadId/messages', async (req, res) => {
    try {
      const result = await db.addDirectMessage({
        threadId: req.params.threadId,
        senderId: req.body?.senderId,
        content: req.body?.content,
      });

      io.to(`dm:${result.threadId}`).emit('dm:new_message', result.message);
      io.to(`student:${result.senderId}`).emit('dm:inbox_updated', {
        threadId: result.threadId,
        message: result.message,
      });
      io.to(`student:${result.recipientId}`).emit('dm:inbox_updated', {
        threadId: result.threadId,
        message: result.message,
      });

      res.status(201).json({ message: result.message });
    } catch (err) {
      res.status(err.statusCode || 400).json({ error: err.message });
    }
  });

  // Mural de Dúvidas (Português e Matemática)
  router.get('/doubts', async (req, res) => {
    try {
      const subject = req.query.subject ? String(req.query.subject) : null;
      const doubts = await db.listOpenDoubts(subject);
      res.json({ doubts, serverTime: Date.now() });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Publicar dúvida no mural (-1 moeda)
  router.post('/doubts', async (req, res) => {
    try {
      const result = await db.createDoubt(req.body || {});
      io.emit('doubt:created', result.doubt);
      io.to(`student:${result.student.id}`).emit('coin:updated', {
        coins: result.student.coins,
      });
      io.emit('stats:updated', await db.getPlatformStats());
      res.status(201).json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Cancelar dúvida em aberto (+1 moeda estornada)
  router.post('/doubts/:id/cancel', async (req, res) => {
    try {
      const result = await db.cancelDoubt({
        doubtId: req.params.id,
        studentId: req.body?.studentId,
      });
      io.emit('doubt:removed', { doubtId: result.doubtId });
      io.to(`student:${result.student.id}`).emit('coin:updated', {
        coins: result.student.coins,
      });
      io.emit('stats:updated', await db.getPlatformStats());
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Aceitar dúvida (Match!) -> cria Sala Rápida de 15 min com ID próprio
  router.post('/doubts/:id/accept', async (req, res) => {
    try {
      const room = await db.acceptDoubtAndCreateRoom({
        doubtId: req.params.id,
        tutorId: req.body?.tutorId,
      });

      io.emit('doubt:removed', { doubtId: room.doubtId });
      io.to(`student:${room.aprendiz.id}`).emit('room:matched', { room });
      io.to(`student:${room.tutor.id}`).emit('room:matched', { room });
      io.emit('stats:updated', await db.getPlatformStats());

      res.status(201).json({ room, serverTime: Date.now() });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Consultar dados da sala (restrito ao ID do Aprendiz e ID do Tutor daquela sala)
  router.get('/rooms/:roomId', async (req, res) => {
    try {
      const studentId = String(req.query.studentId || '').trim().toUpperCase();
      const room = await db.getRoomDetails(req.params.roomId);
      if (!room) {
        return res.status(404).json({ error: 'Sala de estudo não encontrada. Confira o ID da Sala (ex: SALA-1234).' });
      }
      if (room.aprendiz.id !== studentId && room.tutor.id !== studentId) {
        return res.status(403).json({
          error: `Acesso restrito: esta sala pertence apenas aos alunos ${room.aprendiz.id} e ${room.tutor.id}.`,
        });
      }
      res.json({
        room,
        onlineStudentIds: getRoomPresence(room.id),
        serverTime: Date.now(),
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Enviar mensagem no chat ao vivo via HTTP fallback
  router.post('/rooms/:roomId/messages', async (req, res) => {
    try {
      const message = await db.addRoomMessage({
        roomId: req.params.roomId,
        senderId: req.body?.senderId,
        content: req.body?.content,
      });
      io.to(`room:${message.roomId}`).emit('room:new_message', message);
      res.status(201).json({ message });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Concluir tutoria -> credita +1 moeda ao Tutor e abre avaliação
  router.post('/rooms/:roomId/complete', async (req, res) => {
    try {
      const room = await db.completeRoom({
        roomId: req.params.roomId,
        endedByStudentId: req.body?.studentId,
        reason: 'COMPLETED_BY_USER',
      });
      const tutor = await db.getStudentById(room.tutor.id);

      io.to(`room:${room.id}`).emit('room:completed', { room });
      io.to(`student:${room.aprendiz.id}`).emit('room:completed_notify', { room });
      io.to(`student:${room.tutor.id}`).emit('room:completed_notify', { room });
      if (tutor) {
        io.to(`student:${tutor.id}`).emit('coin:updated', { coins: tutor.coins });
      }
      io.emit('stats:updated', await db.getPlatformStats());

      res.json({ room });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Avaliar sessão de 1 a 5 estrelas (Didática + Qualidade da Sessão)
  router.post('/rooms/:roomId/rate', async (req, res) => {
    try {
      const result = await db.submitRating({
        roomId: req.params.roomId,
        fromStudentId: req.body?.fromStudentId,
        didacticsStars: req.body?.didacticsStars,
        connectionStars: req.body?.connectionStars,
        comment: req.body?.comment,
      });
      io.to(`room:${String(req.params.roomId).trim().toUpperCase()}`).emit('room:rated', {
        fromStudentId: String(req.body?.fromStudentId || '').trim().toUpperCase(),
        ratedStudent: result.ratedStudent,
      });
      res.status(201).json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  return router;
}

module.exports = createApiRouter;
