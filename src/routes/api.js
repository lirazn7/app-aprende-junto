const express = require('express');
const db = require('../db');

function createApiRouter(io, getRoomPresence, isStudentOnline = () => false) {
  const router = express.Router();

  // Middleware leve: extrai e valida Bearer Token (sem ida ao banco!)
  router.use(async (req, _res, next) => {
    try {
      const header = req.headers.authorization || '';
      if (header.startsWith('Bearer ')) {
        const token = header.slice(7).trim();
        const verified = await db.verifyAuthToken(token);
        if (verified && verified.studentId) {
          req.authStudentId = verified.studentId;
        }
      }
    } catch (_) {
      // ignora token malformado
    }
    next();
  });

  function resolveActorId(req, explicitId) {
    const cleanExplicit = String(explicitId || '').trim().toUpperCase();
    if (req.authStudentId) {
      if (cleanExplicit && cleanExplicit !== req.authStudentId) {
        const err = new Error('Sessão autenticada não corresponde ao usuário informado.');
        err.statusCode = 403;
        throw err;
      }
      return req.authStudentId;
    }
    return cleanExplicit;
  }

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

  /* ========================================================================
     AUTENTICAÇÃO ESTRUTURADA (E-MAIL + @USUÁRIO + SENHA + CONTAS LEGADAS)
     ======================================================================== */
  router.get('/auth/check-username', async (req, res) => {
    try {
      const result = await db.checkUsernameAvailability(
        req.query.username || '',
        req.query.excludeStudentId || req.authStudentId || ''
      );
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/auth/register', async (req, res) => {
    try {
      const result = await db.registerStudent(req.body || {});
      io.emit('stats:updated', await db.getPlatformStats());
      res.status(201).json(result);
    } catch (err) {
      res.status(err.statusCode || 400).json({
        error: err.message,
        ...(err.suggestion ? { suggestion: err.suggestion } : {}),
      });
    }
  });

  router.post('/auth/login', async (req, res) => {
    try {
      const result = await db.authenticateStudent(req.body || {});
      res.json(result);
    } catch (err) {
      res.status(err.statusCode || 401).json({
        error: err.message,
        ...(err.code ? { code: err.code } : {}),
        ...(err.legacyStudent ? { legacyStudent: err.legacyStudent } : {}),
      });
    }
  });

  router.post('/auth/claim-legacy', async (req, res) => {
    try {
      const result = await db.claimLegacyAccount(req.body || {});
      res.json(result);
    } catch (err) {
      res.status(err.statusCode || 400).json({
        error: err.message,
        ...(err.suggestion ? { suggestion: err.suggestion } : {}),
      });
    }
  });

  router.get('/auth/me', async (req, res) => {
    try {
      if (!req.authStudentId) {
        return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      }
      const student = await db.getStudentById(req.authStudentId, { includePrivate: true });
      if (!student) {
        return res.status(404).json({ error: 'Conta não encontrada.' });
      }
      res.json({ student, serverTime: Date.now() });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  /* ========================================================================
     ESTUDANTES & REDE DE ESTUDOS
     ======================================================================== */
  router.get('/students', async (req, res) => {
    try {
      const savedOnly = req.query.savedOnly === '1' || req.query.savedOnly === 'true';
      const students = await db.searchDirectoryStudents({
        viewerId: req.query.viewerId || req.authStudentId || '',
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

  // Cadastro de novo aluno (compatível com /api/auth/register, +3 moedas bônus)
  router.post('/students', async (req, res) => {
    try {
      const result = await db.registerStudent(req.body || {});
      io.emit('stats:updated', await db.getPlatformStats());
      res.status(201).json(result);
    } catch (err) {
      res.status(err.statusCode || 400).json({
        error: err.message,
        ...(err.suggestion ? { suggestion: err.suggestion } : {}),
      });
    }
  });

  // Consulta de perfil por ID (inclui email somente se o próprio aluno autenticado consultar)
  router.get('/students/:id', async (req, res) => {
    try {
      const cleanId = String(req.params.id || '').trim().toUpperCase();
      const isSelf = Boolean(req.authStudentId && req.authStudentId === cleanId);
      const student = await db.getStudentById(cleanId, { includePrivate: isSelf });
      if (!student) {
        return res.status(404).json({ error: 'Usuário não encontrado.' });
      }
      res.json({ student, serverTime: Date.now() });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Atualização de perfil (@usuário, nome, série, matérias e senha)
  router.patch('/students/:id', async (req, res) => {
    try {
      const targetId = resolveActorId(req, req.params.id);
      const student = await db.updateStudentProfile(targetId, req.body || {});
      const token = await db.issueSessionToken(student);
      res.json({ student, token });
    } catch (err) {
      res.status(err.statusCode || 400).json({
        error: err.message,
        ...(err.suggestion ? { suggestion: err.suggestion } : {}),
      });
    }
  });

  // Extrato transparente de moedas virtuais
  router.get('/students/:id/transactions', async (req, res) => {
    try {
      const cleanId = String(req.params.id || '').trim().toUpperCase();
      const isSelf = Boolean(req.authStudentId && req.authStudentId === cleanId);
      const student = await db.getStudentById(cleanId, { includePrivate: isSelf });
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
      const followerId = resolveActorId(req, req.params.id);
      const result = await db.saveStudentConnection({
        followerId,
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
      res.status(err.statusCode || 400).json({ error: err.message });
    }
  });

  // Remover aluno ou tutor dos salvos
  router.delete('/students/:id/connections/:targetId', async (req, res) => {
    try {
      const followerId = resolveActorId(req, req.params.id);
      const result = await db.removeStudentConnection({
        followerId,
        targetId: req.params.targetId,
      });
      res.json(result);
    } catch (err) {
      res.status(err.statusCode || 400).json({ error: err.message });
    }
  });

  /* ========================================================================
     CHAT DIRETO DE ESTUDOS (1-PARA-1 + SINCRONIZAÇÃO INCREMENTAL)
     ======================================================================== */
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

  router.post('/chats/direct', async (req, res) => {
    try {
      const studentId = resolveActorId(req, req.body?.studentId);
      const thread = await db.getOrCreateDirectThread({
        studentId,
        targetId: req.body?.targetId,
      });
      if (thread.markedReadAt && thread.peer) {
        io.to(`dm:${thread.id}`)
          .to(`student:${thread.peer.id}`)
          .emit('dm:messages_read', {
            threadId: thread.id,
            readerId: studentId,
            readAt: thread.markedReadAt,
          });
      }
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

  router.get('/chats/:threadId', async (req, res) => {
    try {
      const studentId = resolveActorId(req, req.query.studentId);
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
      if (thread.markedReadAt && thread.peer) {
        io.to(`dm:${thread.id}`)
          .to(`student:${thread.peer.id}`)
          .emit('dm:messages_read', {
            threadId: thread.id,
            readerId: studentId,
            readAt: thread.markedReadAt,
          });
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

  // Delta sync ultraleve: retorna somente mensagens com id > afterId
  router.get('/chats/:threadId/messages', async (req, res) => {
    try {
      const studentId = resolveActorId(req, req.query.studentId);
      if (!studentId) {
        return res.status(400).json({ error: 'Informe o studentId para sincronizar mensagens.' });
      }
      const afterId = Number(req.query.afterId || 0);
      const markRead = req.query.markRead !== '0' && req.query.markRead !== 'false';
      const delta = await db.listDirectMessagesAfter({
        threadId: req.params.threadId,
        studentId,
        afterId,
        markRead,
      });
      if (!delta) {
        return res.status(404).json({ error: 'Conversa direta não encontrada.' });
      }
      if (delta.markedReadAt && delta.peerId) {
        io.to(`dm:${delta.threadId}`)
          .to(`student:${delta.peerId}`)
          .emit('dm:messages_read', {
            threadId: delta.threadId,
            readerId: studentId,
            readAt: delta.markedReadAt,
          });
      }
      res.json({
        threadId: delta.threadId,
        messages: delta.messages,
        peerReadUpToId: delta.peerReadUpToId,
        peerOnline: Boolean(isStudentOnline(delta.peerId)),
        serverTime: Date.now(),
      });
    } catch (err) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  // Enviar mensagem no Chat Direto via HTTP (com idempotência clientMsgId e broadcast multi-canal)
  router.post('/chats/:threadId/messages', async (req, res) => {
    try {
      const senderId = resolveActorId(req, req.body?.senderId);
      const result = await db.addDirectMessage({
        threadId: req.params.threadId,
        senderId,
        content: req.body?.content,
        clientMsgId: req.body?.clientMsgId || null,
      });

      if (!result.deduplicated) {
        io.to(`dm:${result.threadId}`)
          .to(`student:${result.senderId}`)
          .to(`student:${result.recipientId}`)
          .emit('dm:new_message', result.message);

        io.to(`student:${result.senderId}`)
          .to(`student:${result.recipientId}`)
          .emit('dm:inbox_updated', {
            threadId: result.threadId,
            message: result.message,
          });
      }

      res.status(201).json({ message: result.message, deduplicated: result.deduplicated });
    } catch (err) {
      res.status(err.statusCode || 400).json({ error: err.message });
    }
  });

  /* ========================================================================
     MURAL DE DÚVIDAS & SALAS DE ESTUDO (15 MINUTOS)
     ======================================================================== */
  router.get('/doubts', async (req, res) => {
    try {
      const subject = req.query.subject ? String(req.query.subject) : null;
      const doubts = await db.listOpenDoubts(subject);
      res.json({ doubts, serverTime: Date.now() });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/doubts', async (req, res) => {
    try {
      const studentId = resolveActorId(req, req.body?.studentId);
      const result = await db.createDoubt({ ...(req.body || {}), studentId });
      io.emit('doubt:created', result.doubt);
      io.to(`student:${result.student.id}`).emit('coin:updated', {
        coins: result.student.coins,
      });
      io.emit('stats:updated', await db.getPlatformStats());
      res.status(201).json(result);
    } catch (err) {
      res.status(err.statusCode || 400).json({ error: err.message });
    }
  });

  router.post('/doubts/:id/cancel', async (req, res) => {
    try {
      const studentId = resolveActorId(req, req.body?.studentId);
      const result = await db.cancelDoubt({
        doubtId: req.params.id,
        studentId,
      });
      io.emit('doubt:removed', { doubtId: result.doubtId });
      io.to(`student:${result.student.id}`).emit('coin:updated', {
        coins: result.student.coins,
      });
      io.emit('stats:updated', await db.getPlatformStats());
      res.json(result);
    } catch (err) {
      res.status(err.statusCode || 400).json({ error: err.message });
    }
  });

  router.post('/doubts/:id/accept', async (req, res) => {
    try {
      const tutorId = resolveActorId(req, req.body?.tutorId);
      const room = await db.acceptDoubtAndCreateRoom({
        doubtId: req.params.id,
        tutorId,
      });

      io.emit('doubt:removed', { doubtId: room.doubtId });
      io.to(`student:${room.aprendiz.id}`).emit('room:matched', { room });
      io.to(`student:${room.tutor.id}`).emit('room:matched', { room });
      io.emit('stats:updated', await db.getPlatformStats());

      res.status(201).json({ room, serverTime: Date.now() });
    } catch (err) {
      res.status(err.statusCode || 400).json({ error: err.message });
    }
  });

  router.get('/rooms/:roomId', async (req, res) => {
    try {
      const studentId = resolveActorId(req, req.query.studentId);
      const room = await db.getRoomDetails(req.params.roomId);
      if (!room) {
        return res
          .status(404)
          .json({ error: 'Sala de estudo não encontrada. Confira o ID da Sala (ex: SALA-1234).' });
      }
      if (room.aprendiz.id !== studentId && room.tutor.id !== studentId) {
        return res.status(403).json({
          error: 'Acesso restrito: esta sala pertence apenas aos dois integrantes do atendimento.',
        });
      }
      res.json({
        room,
        onlineStudentIds: getRoomPresence(room.id),
        serverTime: Date.now(),
      });
    } catch (err) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  // Delta sync incremental para Sala de 15 minutos
  router.get('/rooms/:roomId/messages', async (req, res) => {
    try {
      const studentId = resolveActorId(req, req.query.studentId);
      const afterId = Number(req.query.afterId || 0);
      const delta = await db.listRoomMessagesAfter({
        roomId: req.params.roomId,
        studentId,
        afterId,
      });
      if (!delta) {
        return res.status(404).json({ error: 'Sala de estudo não encontrada.' });
      }
      res.json({
        ...delta,
        onlineStudentIds: getRoomPresence(delta.roomId),
        serverTime: Date.now(),
      });
    } catch (err) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  // Enviar mensagem no chat ao vivo via HTTP fallback (com idempotência e broadcast multi-canal)
  router.post('/rooms/:roomId/messages', async (req, res) => {
    try {
      const senderId = resolveActorId(req, req.body?.senderId);
      const result = await db.addRoomMessage({
        roomId: req.params.roomId,
        senderId,
        content: req.body?.content,
        clientMsgId: req.body?.clientMsgId || null,
      });
      if (!result.deduplicated) {
        io.to(`room:${result.message.roomId}`)
          .to(`student:${result.aprendizId}`)
          .to(`student:${result.tutorId}`)
          .emit('room:new_message', result.message);
      }
      res.status(201).json({ message: result.message, deduplicated: result.deduplicated });
    } catch (err) {
      res.status(err.statusCode || 400).json({ error: err.message });
    }
  });

  router.post('/rooms/:roomId/complete', async (req, res) => {
    try {
      const studentId = resolveActorId(req, req.body?.studentId);
      const room = await db.completeRoom({
        roomId: req.params.roomId,
        endedByStudentId: studentId,
        reason: 'COMPLETED_BY_USER',
      });
      const tutor = await db.getStudentById(room.tutor.id);

      io.to(`room:${room.id}`)
        .to(`student:${room.aprendiz.id}`)
        .to(`student:${room.tutor.id}`)
        .emit('room:completed', { room });
      io.to(`student:${room.aprendiz.id}`).emit('room:completed_notify', { room });
      io.to(`student:${room.tutor.id}`).emit('room:completed_notify', { room });
      if (tutor) {
        io.to(`student:${tutor.id}`).emit('coin:updated', { coins: tutor.coins });
      }
      io.emit('stats:updated', await db.getPlatformStats());

      res.json({ room });
    } catch (err) {
      res.status(err.statusCode || 400).json({ error: err.message });
    }
  });

  router.post('/rooms/:roomId/rate', async (req, res) => {
    try {
      const fromStudentId = resolveActorId(req, req.body?.fromStudentId);
      const result = await db.submitRating({
        roomId: req.params.roomId,
        fromStudentId,
        didacticsStars: req.body?.didacticsStars,
        connectionStars: req.body?.connectionStars,
        comment: req.body?.comment,
      });
      io.to(`room:${String(req.params.roomId).trim().toUpperCase()}`).emit('room:rated', {
        fromStudentId,
        ratedStudent: result.ratedStudent,
      });
      res.status(201).json(result);
    } catch (err) {
      res.status(err.statusCode || 400).json({ error: err.message });
    }
  });

  return router;
}

module.exports = createApiRouter;
