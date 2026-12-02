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
  pingInterval: 10000,
  pingTimeout: 8000,
  connectionStateRecovery: {
    maxDisconnectionDuration: 2 * 60 * 1000,
    skipMiddlewares: true,
  },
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

function bindSocketToStudent(socket, studentId) {
  const cleanId = String(studentId || '').trim().toUpperCase();
  if (!cleanId) return '';

  const previousId = socket.data.studentId;
  if (previousId && previousId !== cleanId) {
    socket.leave(`student:${previousId}`);
    const wentOffline = untrackStudentSocket(socket.id);
    for (const offId of wentOffline) {
      io.emit('presence:student', { studentId: offId, isOnline: false });
    }
  }

  const wasOnline = isStudentOnline(cleanId);
  socket.data.studentId = cleanId;
  socket.join(`student:${cleanId}`);
  trackStudentOnline(cleanId, socket.id);

  if (!wasOnline) {
    io.emit('presence:student', { studentId: cleanId, isOnline: true });
  }
  return cleanId;
}

async function resolveSocketStudentId(socket, explicitId, token) {
  if (token) {
    const verified = await db.verifyAuthToken(token);
    if (verified?.studentId) {
      return bindSocketToStudent(socket, verified.studentId);
    }
  }
  if (socket.data.studentId) {
    return socket.data.studentId;
  }
  if (explicitId) {
    return bindSocketToStudent(socket, explicitId);
  }
  return '';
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

// Identificação instantânea já no handshake (evita janela de corrida antes do primeiro evento)
io.use(async (socket, next) => {
  try {
    const authPayload = socket.handshake?.auth || {};
    if (authPayload.token) {
      const verified = await db.verifyAuthToken(authPayload.token);
      if (verified?.studentId) {
        socket.data.handshakeStudentId = verified.studentId;
      }
    } else if (authPayload.studentId) {
      socket.data.handshakeStudentId = String(authPayload.studentId).trim().toUpperCase();
    }
  } catch (_) {
    // segue sem bloquear conexão
  }
  next();
});

io.on('connection', (socket) => {
  if (socket.data.handshakeStudentId) {
    bindSocketToStudent(socket, socket.data.handshakeStudentId);
  }

  socket.on('student:identify', async ({ studentId, token } = {}, ack) => {
    try {
      let resolvedId = '';
      if (token) {
        const verified = await db.verifyAuthToken(token);
        if (verified?.studentId) {
          resolvedId = bindSocketToStudent(socket, verified.studentId);
        }
      } else if (studentId) {
        resolvedId = bindSocketToStudent(socket, studentId);
      }
      if (!resolvedId) {
        if (typeof ack === 'function') ack({ error: 'Identificação inválida.' });
        return;
      }
      if (typeof ack === 'function') {
        ack({ ok: true, studentId: resolvedId, serverTime: Date.now() });
      }
    } catch (err) {
      if (typeof ack === 'function') ack({ error: err.message });
    }
  });

  socket.on('student:logout', () => {
    const prev = socket.data.studentId;
    if (prev) {
      socket.leave(`student:${prev}`);
      socket.data.studentId = null;
      socket.data.handshakeStudentId = null;
    }
    const wentOffline = untrackStudentSocket(socket.id);
    for (const studentId of wentOffline) {
      io.emit('presence:student', { studentId, isOnline: false });
    }
    const affected = trackLeaveSocket(socket.id);
    for (const roomId of affected) {
      socket.leave(`room:${roomId}`);
      io.to(`room:${roomId}`).emit('room:presence', {
        roomId,
        onlineStudentIds: getRoomPresence(roomId),
      });
    }
  });

  // Sala de Estudo 15m: entra na sala imediatamente usando cache e faz delta sync (afterId)
  socket.on('room:join', async ({ roomId, studentId, afterId } = {}, ack) => {
    try {
      const cleanRoomId = String(roomId || '').trim().toUpperCase();
      const cleanStudentId = await resolveSocketStudentId(socket, studentId);
      const membership = await db.getRoomMembership(cleanRoomId, cleanStudentId);

      if (!membership) {
        if (typeof ack === 'function') ack({ error: 'Sala não encontrada.' });
        return;
      }

      // Join imediato na sala do Socket.IO antes de qualquer consulta adicional
      socket.join(`room:${cleanRoomId}`);
      trackJoinRoom(cleanRoomId, socket.id, cleanStudentId);

      const onlineStudentIds = getRoomPresence(cleanRoomId);
      io.to(`room:${cleanRoomId}`).emit('room:presence', {
        roomId: cleanRoomId,
        onlineStudentIds,
      });

      const hasAfterId = afterId !== undefined && afterId !== null && Number.isFinite(Number(afterId));
      if (hasAfterId) {
        const delta = await db.listRoomMessagesAfter({
          roomId: cleanRoomId,
          studentId: cleanStudentId,
          afterId: Number(afterId),
        });
        if (typeof ack === 'function') {
          ack({
            ok: true,
            roomId: cleanRoomId,
            status: delta?.status || membership.status,
            messages: delta?.messages || [],
            onlineStudentIds,
            serverTime: Date.now(),
          });
        }
      } else {
        const room = await db.getRoomDetails(cleanRoomId);
        if (typeof ack === 'function') {
          ack({
            ok: true,
            roomId: cleanRoomId,
            room,
            messages: room?.messages || [],
            onlineStudentIds,
            serverTime: Date.now(),
          });
        }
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

  socket.on('room:typing', async ({ roomId, studentId, studentName, studentUsername, isTyping } = {}) => {
    if (!roomId) return;
    const cleanRoomId = String(roomId).trim().toUpperCase();
    const cleanStudentId = socket.data.studentId || String(studentId || '').trim().toUpperCase();
    if (!cleanStudentId) return;

    const payload = {
      roomId: cleanRoomId,
      studentId: cleanStudentId,
      studentName: String(studentName || '').slice(0, 40),
      studentUsername: String(studentUsername || '').slice(0, 30),
      isTyping: Boolean(isTyping),
    };

    try {
      const membership = await db.getRoomMembership(cleanRoomId, cleanStudentId);
      const peerId =
        membership && membership.aprendizId === cleanStudentId
          ? membership.tutorId
          : membership?.aprendizId;
      if (peerId) {
        socket.to(`room:${cleanRoomId}`).to(`student:${peerId}`).emit('room:typing', payload);
        return;
      }
    } catch (_) {
      // fallback para room padrão
    }
    socket.to(`room:${cleanRoomId}`).emit('room:typing', payload);
  });

  socket.on('room:message', async ({ roomId, studentId, content, clientMsgId } = {}, ack) => {
    try {
      const senderId = await resolveSocketStudentId(socket, studentId);
      const result = await db.addRoomMessage({
        roomId,
        senderId,
        content,
        clientMsgId: clientMsgId || null,
      });

      if (!result.deduplicated) {
        io.to(`room:${result.message.roomId}`)
          .to(`student:${result.aprendizId}`)
          .to(`student:${result.tutorId}`)
          .emit('room:new_message', result.message);
      }

      if (typeof ack === 'function') {
        ack({ ok: true, message: result.message, deduplicated: result.deduplicated });
      }
    } catch (err) {
      if (typeof ack === 'function') ack({ error: err.message });
    }
  });

  // Chat Direto de Estudos (1-para-1): entra imediatamente via cache + delta sync leve
  socket.on('dm:join', async ({ threadId, studentId, afterId } = {}, ack) => {
    try {
      const cleanThreadId = String(threadId || '').trim().toUpperCase();
      const cleanStudentId = await resolveSocketStudentId(socket, studentId);
      const membership = await db.getDirectThreadMembership(cleanThreadId, cleanStudentId);

      if (!membership) {
        if (typeof ack === 'function') ack({ error: 'Conversa direta não encontrada.' });
        return;
      }

      // Join imediato na sala DM antes de consultar mensagens pendentes
      socket.join(`dm:${cleanThreadId}`);

      const cleanAfter = Number.isFinite(Number(afterId)) ? Math.max(0, Number(afterId)) : 0;
      const delta = await db.listDirectMessagesAfter({
        threadId: cleanThreadId,
        studentId: cleanStudentId,
        afterId: cleanAfter,
        markRead: true,
      });

      if (delta?.markedReadAt && membership.peerId) {
        io.to(`dm:${cleanThreadId}`)
          .to(`student:${membership.peerId}`)
          .emit('dm:messages_read', {
            threadId: cleanThreadId,
            readerId: cleanStudentId,
            readAt: delta.markedReadAt,
          });
      }

      if (typeof ack === 'function') {
        ack({
          ok: true,
          threadId: cleanThreadId,
          messages: delta?.messages || [],
          peerReadUpToId: delta?.peerReadUpToId || 0,
          peerOnline: isStudentOnline(membership.peerId),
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

  socket.on('dm:read', async ({ threadId, studentId } = {}, ack) => {
    try {
      const cleanStudentId = await resolveSocketStudentId(socket, studentId);
      const res = await db.markDirectThreadRead({ threadId, studentId: cleanStudentId });
      if (res && res.updatedCount > 0 && res.peerId) {
        io.to(`dm:${res.threadId}`)
          .to(`student:${res.peerId}`)
          .emit('dm:messages_read', {
            threadId: res.threadId,
            readerId: cleanStudentId,
            readAt: res.readAt,
          });
      }
      if (typeof ack === 'function') ack({ ok: true, updatedCount: res?.updatedCount || 0 });
    } catch (err) {
      if (typeof ack === 'function') ack({ error: err.message });
    }
  });

  socket.on('dm:typing', async ({ threadId, studentId, studentName, studentUsername, isTyping } = {}) => {
    if (!threadId) return;
    const cleanThreadId = String(threadId).trim().toUpperCase();
    const cleanStudentId = socket.data.studentId || String(studentId || '').trim().toUpperCase();
    if (!cleanStudentId) return;

    const payload = {
      threadId: cleanThreadId,
      studentId: cleanStudentId,
      studentName: String(studentName || '').slice(0, 40),
      studentUsername: String(studentUsername || '').slice(0, 30),
      isTyping: Boolean(isTyping),
    };

    try {
      const membership = await db.getDirectThreadMembership(cleanThreadId, cleanStudentId);
      if (membership?.peerId) {
        socket.to(`dm:${cleanThreadId}`).to(`student:${membership.peerId}`).emit('dm:typing', payload);
        return;
      }
    } catch (_) {
      // fallback para sala DM padrão
    }
    socket.to(`dm:${cleanThreadId}`).emit('dm:typing', payload);
  });

  socket.on('dm:message', async ({ threadId, studentId, content, clientMsgId } = {}, ack) => {
    try {
      const senderId = await resolveSocketStudentId(socket, studentId);
      const result = await db.addDirectMessage({
        threadId,
        senderId,
        content,
        clientMsgId: clientMsgId || null,
      });

      if (!result.deduplicated) {
        // Entrega deduplicada simultaneamente para a sala DM e os canais pessoais dos 2 usuários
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

      if (typeof ack === 'function') {
        ack({ ok: true, message: result.message, deduplicated: result.deduplicated });
      }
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
