const http = require('node:http');
const path = require('node:path');
const express = require('express');
const { Server } = require('socket.io');
const db = require('./db');
const createApiRouter = require('./routes/api');

const PORT = Number(process.env.PORT || 3000);

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
});

// Controle de presença em tempo real por sala: Map<roomId, Map<socketId, studentId>>
const roomPresence = new Map();
// Controle de presença global de estudantes conectados: Map<studentId, Set<socketId>>
const onlineStudents = new Map();

function isStudentOnline(studentId) {
  const cleanId = String(studentId || '').trim().toUpperCase();
  const sockets = onlineStudents.get(cleanId);
  return Boolean(sockets && sockets.size > 0);
}

function trackStudentOnline(studentId, socketId) {
  const cleanId = String(studentId || '').trim().toUpperCase();
  if (!cleanId) return;
  if (!onlineStudents.has(cleanId)) {
    onlineStudents.set(cleanId, new Set());
  }
  onlineStudents.get(cleanId).add(socketId);
}

function untrackStudentSocket(socketId) {
  const wentOffline = [];
  for (const [studentId, sockets] of onlineStudents.entries()) {
    if (sockets.has(socketId)) {
      sockets.delete(socketId);
      if (sockets.size === 0) {
        onlineStudents.delete(studentId);
        wentOffline.push(studentId);
      }
    }
  }
  return wentOffline;
}

function getRoomPresence(roomId) {
  const cleanRoomId = String(roomId || '').trim().toUpperCase();
  const map = roomPresence.get(cleanRoomId);
  if (!map) return [];
  return [...new Set(map.values())];
}

function trackJoinRoom(roomId, socketId, studentId) {
  if (!roomPresence.has(roomId)) {
    roomPresence.set(roomId, new Map());
  }
  roomPresence.get(roomId).set(socketId, studentId);
}

function trackLeaveSocket(socketId) {
  const affectedRooms = [];
  for (const [roomId, socketsMap] of roomPresence.entries()) {
    if (socketsMap.has(socketId)) {
      socketsMap.delete(socketId);
      if (socketsMap.size === 0) {
        roomPresence.delete(roomId);
      }
      affectedRooms.push(roomId);
    }
  }
  return affectedRooms;
}

app.use(express.json({ limit: '64kb' }));

// Cabeçalhos adequados para PWA (Service Worker e Manifest)
app.use((req, res, next) => {
  if (req.path === '/sw.js') {
    res.setHeader('Cache-Control', 'no-cache');
  }
  if (req.path.endsWith('.webmanifest')) {
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
  }
  next();
});

app.use('/api', createApiRouter(io, getRoomPresence, isStudentOnline));
app.use(express.static(path.join(__dirname, '..', 'public')));

// Fallback SPA para rotas do cliente
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Endpoint não encontrado.' });
  }
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

io.on('connection', (socket) => {
  socket.on('student:identify', ({ studentId } = {}) => {
    if (!studentId) return;
    const cleanId = String(studentId).trim().toUpperCase();
    const wasOnline = isStudentOnline(cleanId);
    socket.data.studentId = cleanId;
    socket.join(`student:${cleanId}`);
    trackStudentOnline(cleanId, socket.id);
    if (!wasOnline) {
      io.emit('presence:student', { studentId: cleanId, isOnline: true });
    }
  });

  socket.on('room:join', async ({ roomId, studentId } = {}, ack) => {
    try {
      const cleanRoomId = String(roomId || '').trim().toUpperCase();
      const cleanStudentId = String(studentId || '').trim().toUpperCase();
      const room = await db.getRoomDetails(cleanRoomId);

      if (!room) {
        if (typeof ack === 'function') ack({ error: 'Sala não encontrada.' });
        return;
      }
      if (room.aprendiz.id !== cleanStudentId && room.tutor.id !== cleanStudentId) {
        if (typeof ack === 'function') {
          ack({ error: 'Seu ID de aluno não faz parte desta sala.' });
        }
        return;
      }

      socket.data.studentId = cleanStudentId;
      socket.join(`room:${cleanRoomId}`);
      trackJoinRoom(cleanRoomId, socket.id, cleanStudentId);

      const onlineStudentIds = getRoomPresence(cleanRoomId);
      io.to(`room:${cleanRoomId}`).emit('room:presence', {
        roomId: cleanRoomId,
        onlineStudentIds,
      });

      if (typeof ack === 'function') {
        ack({ ok: true, room, onlineStudentIds, serverTime: Date.now() });
      }
    } catch (err) {
      if (typeof ack === 'function') ack({ error: err.message });
    }
  });

  socket.on('room:leave', ({ roomId } = {}) => {
    if (!roomId) return;
    const cleanRoomId = String(roomId).trim().toUpperCase();
    socket.leave(`room:${cleanRoomId}`);
    const map = roomPresence.get(cleanRoomId);
    if (map) {
      map.delete(socket.id);
      io.to(`room:${cleanRoomId}`).emit('room:presence', {
        roomId: cleanRoomId,
        onlineStudentIds: getRoomPresence(cleanRoomId),
      });
    }
  });

  socket.on('room:typing', ({ roomId, studentId, studentName, isTyping } = {}) => {
    if (!roomId || !studentId) return;
    const cleanRoomId = String(roomId).trim().toUpperCase();
    socket.to(`room:${cleanRoomId}`).emit('room:typing', {
      roomId: cleanRoomId,
      studentId: String(studentId).trim().toUpperCase(),
      studentName: String(studentName || '').slice(0, 40),
      isTyping: Boolean(isTyping),
    });
  });

  socket.on('room:message', async ({ roomId, studentId, content } = {}, ack) => {
    try {
      const message = await db.addRoomMessage({
        roomId,
        senderId: studentId,
        content,
      });
      io.to(`room:${message.roomId}`).emit('room:new_message', message);
      if (typeof ack === 'function') ack({ ok: true, message });
    } catch (err) {
      if (typeof ack === 'function') ack({ error: err.message });
    }
  });

  // Chat Direto de Estudos (1-para-1 assíncrono / tempo real)
  socket.on('dm:join', async ({ threadId, studentId } = {}, ack) => {
    try {
      const cleanThreadId = String(threadId || '').trim().toUpperCase();
      const cleanStudentId = String(studentId || '').trim().toUpperCase();
      const thread = await db.getDirectThreadDetails({
        threadId: cleanThreadId,
        studentId: cleanStudentId,
        markRead: true,
      });

      if (!thread) {
        if (typeof ack === 'function') ack({ error: 'Conversa direta não encontrada.' });
        return;
      }

      socket.data.studentId = cleanStudentId;
      trackStudentOnline(cleanStudentId, socket.id);
      socket.join(`dm:${cleanThreadId}`);

      if (typeof ack === 'function') {
        ack({
          ok: true,
          thread: {
            ...thread,
            peer: thread.peer
              ? { ...thread.peer, isOnline: isStudentOnline(thread.peer.id) }
              : null,
          },
          serverTime: Date.now(),
        });
      }
    } catch (err) {
      if (typeof ack === 'function') ack({ error: err.message });
    }
  });

  socket.on('dm:leave', ({ threadId } = {}) => {
    if (!threadId) return;
    socket.leave(`dm:${String(threadId).trim().toUpperCase()}`);
  });

  socket.on('dm:typing', ({ threadId, studentId, studentName, isTyping } = {}) => {
    if (!threadId || !studentId) return;
    const cleanThreadId = String(threadId).trim().toUpperCase();
    socket.to(`dm:${cleanThreadId}`).emit('dm:typing', {
      threadId: cleanThreadId,
      studentId: String(studentId).trim().toUpperCase(),
      studentName: String(studentName || '').slice(0, 40),
      isTyping: Boolean(isTyping),
    });
  });

  socket.on('dm:message', async ({ threadId, studentId, content } = {}, ack) => {
    try {
      const result = await db.addDirectMessage({
        threadId,
        senderId: studentId,
        content,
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

      if (typeof ack === 'function') ack({ ok: true, message: result.message });
    } catch (err) {
      if (typeof ack === 'function') ack({ error: err.message });
    }
  });

  socket.on('disconnect', () => {
    const wentOffline = untrackStudentSocket(socket.id);
    for (const studentId of wentOffline) {
      io.emit('presence:student', { studentId, isOnline: false });
    }
    const affected = trackLeaveSocket(socket.id);
    for (const roomId of affected) {
      io.to(`room:${roomId}`).emit('room:presence', {
        roomId,
        onlineStudentIds: getRoomPresence(roomId),
      });
    }
  });
});

// Verificador automático do limite de 15 minutos das Salas Rápidas de Estudo
let checkingExpiredRooms = false;
const expirationTimer = setInterval(async () => {
  if (checkingExpiredRooms) return;
  checkingExpiredRooms = true;
  try {
    const expiredIds = await db.findExpiredActiveRooms();
    for (const roomId of expiredIds) {
      const room = await db.completeRoom({
        roomId,
        endedByStudentId: null,
        reason: 'TIME_LIMIT_15M',
      });
      const tutor = await db.getStudentById(room.tutor.id);

      io.to(`room:${room.id}`).emit('room:completed', { room });
      io.to(`student:${room.aprendiz.id}`).emit('room:completed_notify', { room });
      io.to(`student:${room.tutor.id}`).emit('room:completed_notify', { room });
      if (tutor) {
        io.to(`student:${tutor.id}`).emit('coin:updated', { coins: tutor.coins });
      }
      io.emit('stats:updated', await db.getPlatformStats());
    }
  } catch (err) {
    console.error('[Timer 15m] Erro ao verificar salas expiradas:', err.message);
  } finally {
    checkingExpiredRooms = false;
  }
}, 4000);
expirationTimer.unref();

if (require.main === module) {
  db.ensureInitialized()
    .then(() => {
      server.listen(PORT, () => {
        console.log(`\n[AprendeJunto PWA] Servidor rodando em http://localhost:${PORT}`);
        console.log(`[AprendeJunto PWA] Driver de Banco: ${db.DB_DRIVER}`);
        console.log('[AprendeJunto PWA] Matérias ativas no MVP: Português e Matemática\n');
      });
    })
    .catch((err) => {
      console.error('[AprendeJunto PWA] Falha crítica ao inicializar banco:', err);
      process.exit(1);
    });
}

module.exports = { app, server, io };
