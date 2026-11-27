const express = require('express');
const db = require('../db');

function createApiRouter(io, getRoomPresence) {
  const router = express.Router();

  router.get('/health', (_req, res) => {
    res.json({
      ok: true,
      serverTime: Date.now(),
      subjects: db.VALID_SUBJECTS,
      roomDurationSeconds: db.ROOM_DURATION_SECONDS,
      stats: db.getPlatformStats(),
    });
  });

  // Cadastro de novo aluno (+3 moedas de boas-vindas)
  router.post('/students', (req, res) => {
    try {
      const student = db.createStudent(req.body || {});
      io.emit('stats:updated', db.getPlatformStats());
      res.status(201).json({ student });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Login / consulta por ID do Aluno (ex: ALU-1001)
  router.get('/students/:id', (req, res) => {
    const student = db.getStudentById(req.params.id);
    if (!student) {
      return res.status(404).json({ error: 'ID de aluno não encontrado. Verifique o código (ex: ALU-1001).' });
    }
    res.json({ student });
  });

  // Atualização de matérias de facilidade (Tutor) e dificuldade (Aprendiz)
  router.patch('/students/:id', (req, res) => {
    try {
      const student = db.updateStudentProfile(req.params.id, req.body || {});
      res.json({ student });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Extrato transparente de moedas virtuais
  router.get('/students/:id/transactions', (req, res) => {
    const student = db.getStudentById(req.params.id);
    if (!student) {
      return res.status(404).json({ error: 'Aluno não encontrado.' });
    }
    const transactions = db.listTransactions(student.id);
    res.json({ student, transactions });
  });

  // Salas ativas e histórico de tutorias do aluno
  router.get('/students/:id/rooms', (req, res) => {
    const student = db.getStudentById(req.params.id);
    if (!student) {
      return res.status(404).json({ error: 'Aluno não encontrado.' });
    }
    const rooms = db.listStudentRooms(student.id);
    res.json({ rooms });
  });

  // Mural de Dúvidas (Português e Matemática)
  router.get('/doubts', (req, res) => {
    const subject = req.query.subject ? String(req.query.subject) : null;
    const doubts = db.listOpenDoubts(subject);
    res.json({ doubts, serverTime: Date.now() });
  });

  // Publicar dúvida no mural (-1 moeda)
  router.post('/doubts', (req, res) => {
    try {
      const result = db.createDoubt(req.body || {});
      io.emit('doubt:created', result.doubt);
      io.to(`student:${result.student.id}`).emit('coin:updated', {
        coins: result.student.coins,
      });
      io.emit('stats:updated', db.getPlatformStats());
      res.status(201).json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Cancelar dúvida em aberto (+1 moeda estornada)
  router.post('/doubts/:id/cancel', (req, res) => {
    try {
      const result = db.cancelDoubt({
        doubtId: req.params.id,
        studentId: req.body?.studentId,
      });
      io.emit('doubt:removed', { doubtId: result.doubtId });
      io.to(`student:${result.student.id}`).emit('coin:updated', {
        coins: result.student.coins,
      });
      io.emit('stats:updated', db.getPlatformStats());
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Aceitar dúvida (Match!) -> cria Sala Rápida de 15 min com ID próprio
  router.post('/doubts/:id/accept', (req, res) => {
    try {
      const room = db.acceptDoubtAndCreateRoom({
        doubtId: req.params.id,
        tutorId: req.body?.tutorId,
      });

      io.emit('doubt:removed', { doubtId: room.doubtId });
      io.to(`student:${room.aprendiz.id}`).emit('room:matched', { room });
      io.to(`student:${room.tutor.id}`).emit('room:matched', { room });
      io.emit('stats:updated', db.getPlatformStats());

      res.status(201).json({ room, serverTime: Date.now() });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Consultar dados da sala (restrito ao ID do Aprendiz e ID do Tutor daquela sala)
  router.get('/rooms/:roomId', (req, res) => {
    const studentId = String(req.query.studentId || '').trim().toUpperCase();
    const room = db.getRoomDetails(req.params.roomId);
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
  });

  // Enviar mensagem no chat ao vivo via HTTP fallback
  router.post('/rooms/:roomId/messages', (req, res) => {
    try {
      const message = db.addRoomMessage({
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
  router.post('/rooms/:roomId/complete', (req, res) => {
    try {
      const room = db.completeRoom({
        roomId: req.params.roomId,
        endedByStudentId: req.body?.studentId,
        reason: 'COMPLETED_BY_USER',
      });
      const tutor = db.getStudentById(room.tutor.id);

      io.to(`room:${room.id}`).emit('room:completed', { room });
      io.to(`student:${room.aprendiz.id}`).emit('room:completed_notify', { room });
      io.to(`student:${room.tutor.id}`).emit('room:completed_notify', { room });
      if (tutor) {
        io.to(`student:${tutor.id}`).emit('coin:updated', { coins: tutor.coins });
      }
      io.emit('stats:updated', db.getPlatformStats());

      res.json({ room });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Avaliar sessão de 1 a 5 estrelas (Didática + Qualidade da Sessão)
  router.post('/rooms/:roomId/rate', (req, res) => {
    try {
      const result = db.submitRating({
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
