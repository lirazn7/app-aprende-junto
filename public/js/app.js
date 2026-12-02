/* global io */
(() => {
  'use strict';

  const STORAGE_TOKEN_KEY = 'aj_auth_token';
  const STORAGE_STUDENT_KEY = 'aj_student_id';
  const STORAGE_THEME_KEY = 'aj_theme';
  const ROOM_TOTAL_MS = 15 * 60 * 1000;

  const TOPIC_SUGGESTIONS = {
    MATEMATICA: [
      'Equação de 2º Grau',
      'Frações e Porcentagem',
      'Regra de Três',
      'Funções (1º e 2º grau)',
      'Geometria Plana',
    ],
    PORTUGUES: [
      'Interpretação de Texto',
      'Crase e Regência',
      'Concordância Verbal',
      'Redação ENEM',
      'Figuras de Linguagem',
    ],
  };

  const CHAT_HELPERS = {
    MATEMATICA: ['Passo 1: ', 'x²', '√(', 'Δ = b² - 4ac', '÷', '⇒', 'Conseguiu acompanhar até aqui?'],
    PORTUGUES: ['Regra prática: ', 'Exemplo: ', 'à (com crase)', 'Sujeito → Verbo', 'Dica ENEM: ', 'Faz sentido assim?'],
  };

  const DM_STUDY_HELPERS = [
    'Oi! Vi seu perfil na Rede de Estudos!',
    'Pode me tirar uma dúvida rápida?',
    'Obrigado pela explicação na sala!',
    'Qual assunto você está revisando?',
    'Vamos estudar juntos para o ENEM?',
  ];

  const state = {
    student: null,
    authToken: localStorage.getItem(STORAGE_TOKEN_KEY) || '',
    doubts: [],
    myRooms: [],
    directoryStudents: [],
    savedConnections: [],
    directThreads: [],
    unreadDmTotal: 0,
    activeDirectThread: null,
    networkFilter: 'ALL',
    networkQuery: '',
    networkSearchTimer: null,
    dmTypingTimeout: null,
    dmPeerTypingClearTimer: null,
    roomPeerTypingClearTimer: null,
    stats: { openDoubts: 0, activeRooms: 0, completedSessions: 0 },
    currentFilter: 'ALL',
    searchQuery: '',
    currentView: 'mural',
    activeRoom: null,
    onlineRoomPeers: [],
    serverClockOffsetMs: 0,
    countdownInterval: null,
    typingTimeout: null,
    completeArmedTimeout: null,
    completeArmed: false,
    contextCollapsed: false,
    didacticsStars: 5,
    connectionStars: 5,
    deferredInstallPrompt: null,
    regUsernameTouched: false,
    usernameCheckTimers: {},
    activeSyncTimer: null,
    activeSyncInFlight: false,
    socketStatus: 'reconnecting', // 'connected' | 'reconnecting' | 'offline'
  };

  const el = (id) => document.getElementById(id);

  function getHandle(studentOrPeer) {
    if (!studentOrPeer) return '';
    if (studentOrPeer.handle) return studentOrPeer.handle;
    if (studentOrPeer.username) return `@${studentOrPeer.username}`;
    return studentOrPeer.id || '';
  }

  function formatSenderHandle(msg) {
    if (!msg) return '';
    if (msg.senderHandle) return msg.senderHandle;
    if (msg.senderUsername) return `@${msg.senderUsername}`;
    return msg.senderId || '';
  }

  function makeClientMsgId() {
    return `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }

  function getInitials(name) {
    const parts = String(name || 'AJ')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (parts.length === 0) return 'AJ';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
  }

  function showToast(message, options = {}) {
    const container = el('toast-container');
    const item = document.createElement('div');
    item.className = options.onClick ? 'toast clickable' : 'toast';
    item.textContent = message;
    if (options.onClick) {
      item.addEventListener('click', () => {
        item.remove();
        options.onClick();
      });
    }
    container.appendChild(item);
    setTimeout(() => {
      item.remove();
    }, options.durationMs || 3800);
  }

  function copyToClipboard(text, label) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(() => {});
    }
    showToast(`${label} copiado: ${text}`);
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function subjectLabel(code) {
    return code === 'PORTUGUES' ? 'Português' : 'Matemática';
  }

  function formatRelativeTime(iso) {
    const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
    if (diffSec < 60) return 'agora mesmo';
    const min = Math.floor(diffSec / 60);
    if (min < 60) return `há ${min} min`;
    const hrs = Math.floor(min / 60);
    if (hrs < 24) return `há ${hrs}h`;
    return `há ${Math.floor(hrs / 24)}d`;
  }

  function formatClockTime(ms) {
    const d = new Date(ms);
    return d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  }

  function suggestHandleClient(name) {
    const ascii = String(name || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9\s._]/g, ' ')
      .trim();
    const parts = ascii.split(/\s+/).filter(Boolean);
    let base = parts.length >= 2 ? `${parts[0]}.${parts[parts.length - 1]}` : parts[0] || '';
    return base
      .replace(/[._]{2,}/g, '.')
      .replace(/^[._]+|[._]+$/g, '')
      .slice(0, 20);
  }

  function sanitizeHandleTyping(raw) {
    return String(raw || '')
      .replace(/^@+/, '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9._]/g, '')
      .slice(0, 24);
  }

  async function api(path, options = {}) {
    const headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    };
    if (state.authToken) {
      headers.Authorization = `Bearer ${state.authToken}`;
    }
    const res = await fetch(`/api${path}`, {
      ...options,
      headers,
    });
    const data = await res.json().catch(() => ({}));
    if (data.serverTime) {
      state.serverClockOffsetMs = data.serverTime - Date.now();
    }
    if (!res.ok) {
      const err = new Error(data.error || 'Falha na comunicação com o servidor.');
      err.status = res.status;
      err.code = data.code;
      err.legacyStudent = data.legacyStudent;
      err.suggestion = data.suggestion;
      throw err;
    }
    return data;
  }

  /* ========================================================================
     TEMA CLARO / ESCURO
     ======================================================================== */
  function applyTheme(theme) {
    const chosen = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', chosen);
    localStorage.setItem(STORAGE_THEME_KEY, chosen);

    el('icon-moon').classList.toggle('hidden', chosen === 'dark');
    el('icon-sun').classList.toggle('hidden', chosen !== 'dark');
    el('meta-theme-color').setAttribute('content', chosen === 'dark' ? '#10142A' : '#3D4FD6');
  }

  function initTheme() {
    const saved = localStorage.getItem(STORAGE_THEME_KEY);
    if (saved) {
      applyTheme(saved);
    } else if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
      applyTheme('dark');
    } else {
      applyTheme('light');
    }

    el('btn-theme-toggle').addEventListener('click', () => {
      const curr = document.documentElement.getAttribute('data-theme');
      applyTheme(curr === 'dark' ? 'light' : 'dark');
    });
  }

  /* ========================================================================
     VERIFICAÇÃO EM TEMPO REAL DE DISPONIBILIDADE DO @USUÁRIO
     ======================================================================== */
  function attachUsernameAvailabilityCheck(inputId, statusId, { excludeSelf = false } = {}) {
    const input = el(inputId);
    const statusEl = el(statusId);
    if (!input || !statusEl) return;

    const runCheck = () => {
      const cleaned = sanitizeHandleTyping(input.value);
      if (input.value !== cleaned) {
        input.value = cleaned;
      }

      clearTimeout(state.usernameCheckTimers[inputId]);

      if (!cleaned) {
        statusEl.className = 'field-status';
        statusEl.textContent = 'Use letras sem acento, números, ponto (.) ou underline (_).';
        return;
      }

      if (cleaned.length < 3) {
        statusEl.className = 'field-status unavailable';
        statusEl.textContent = 'Mínimo de 3 caracteres para o @usuário.';
        return;
      }

      if (excludeSelf && state.student && cleaned === state.student.username) {
        statusEl.className = 'field-status available';
        statusEl.textContent = `Seu @usuário atual: @${cleaned}`;
        return;
      }

      statusEl.className = 'field-status';
      statusEl.textContent = `Verificando @${cleaned}...`;

      state.usernameCheckTimers[inputId] = setTimeout(async () => {
        try {
          const excludeParam =
            excludeSelf && state.student
              ? `&excludeStudentId=${encodeURIComponent(state.student.id)}`
              : '';
          const res = await api(
            `/auth/check-username?username=${encodeURIComponent(cleaned)}${excludeParam}`
          );
          if (sanitizeHandleTyping(input.value) !== cleaned) return;

          if (res.available) {
            statusEl.className = 'field-status available';
            statusEl.textContent = `Disponível: ${res.handle}`;
          } else {
            statusEl.className = 'field-status unavailable';
            statusEl.innerHTML = escapeHtml(res.reason || 'Indisponível');
            if (res.suggestion) {
              const btn = document.createElement('button');
              btn.type = 'button';
              btn.className = 'suggestion-chip-btn';
              btn.textContent = `Usar @${res.suggestion}`;
              btn.addEventListener('click', () => {
                input.value = res.suggestion;
                if (inputId === 'reg-username') state.regUsernameTouched = true;
                runCheck();
              });
              statusEl.appendChild(btn);
            }
          }
        } catch (_) {
          // silencioso
        }
      }, 260);
    };

    input.addEventListener('input', () => {
      if (inputId === 'reg-username') {
        state.regUsernameTouched = Boolean(input.value.trim());
      }
      runCheck();
    });

    return runCheck;
  }

  /* ========================================================================
     SOCKET.IO EM TEMPO REAL COM RECONEXÃO AGRESSIVA & DELTA SYNC
     ======================================================================== */
  const socket = io({
    autoConnect: true,
    transports: ['websocket', 'polling'],
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 500,
    reconnectionDelayMax: 3000,
    timeout: 10000,
    auth: (cb) => {
      cb({
        token: state.authToken || localStorage.getItem(STORAGE_TOKEN_KEY) || undefined,
        studentId: state.student?.id || localStorage.getItem(STORAGE_STUDENT_KEY) || undefined,
      });
    },
  });

  function updateConnectionStatusUI() {
    const status = !navigator.onLine
      ? 'offline'
      : socket.connected
        ? 'connected'
        : 'reconnecting';
    state.socketStatus = status;

    const labelMap = {
      connected: 'Ao vivo',
      reconnecting: 'Sincronizando...',
      offline: 'Offline',
    };

    ['dm-conn-status', 'room-conn-status'].forEach((id) => {
      const pill = el(id);
      if (!pill) return;
      pill.className = `conn-pill ${status}`;
      const lbl = pill.querySelector('.conn-label');
      if (lbl) lbl.textContent = labelMap[status];
    });

    scheduleActiveChatSync();
  }

  function getMaxConfirmedMessageId(messages) {
    let maxId = 0;
    for (const m of messages || []) {
      const num = Number(m?.id || 0);
      if (Number.isFinite(num) && num > maxId) maxId = num;
    }
    return maxId;
  }

  function isNearBottom(container, threshold = 140) {
    if (!container) return true;
    return container.scrollHeight - container.scrollTop - container.clientHeight <= threshold;
  }

  function scheduleActiveChatSync() {
    if (state.activeSyncTimer) {
      clearInterval(state.activeSyncTimer);
      state.activeSyncTimer = null;
    }
    if (!state.student) return;
    if (state.currentView !== 'direct-chat' && state.currentView !== 'chat') return;

    // Quando o WebSocket está fora, faz polling delta rápido (2.5s); quando conectado, checagem leve de segurança (12s)
    const intervalMs = socket.connected ? 12000 : 2500;
    state.activeSyncTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        syncActiveConversationDelta();
      }
    }, intervalMs);
  }

  async function syncActiveConversationDelta() {
    if (!state.student || !navigator.onLine || state.activeSyncInFlight) return;

    if (state.currentView === 'direct-chat' && state.activeDirectThread) {
      state.activeSyncInFlight = true;
      try {
        const threadId = state.activeDirectThread.id;
        const afterId = getMaxConfirmedMessageId(state.activeDirectThread.messages);
        const delta = await api(
          `/chats/${encodeURIComponent(threadId)}/messages?studentId=${encodeURIComponent(state.student.id)}&afterId=${afterId}&markRead=1`
        );
        if (!state.activeDirectThread || state.activeDirectThread.id !== threadId) return;

        if (delta.messages && delta.messages.length > 0) {
          for (const m of delta.messages) {
            reconcileDirectMessage(m);
          }
        }
        if (delta.peerReadUpToId) {
          applyDmReadReceiptUpTo(threadId, delta.peerReadUpToId);
        }
        if (typeof delta.peerOnline === 'boolean' && state.activeDirectThread.peer) {
          state.activeDirectThread.peer.isOnline = delta.peerOnline;
          el('dm-peer-dot').classList.toggle('online', delta.peerOnline);
        }
      } catch (_) {
        // silencioso
      } finally {
        state.activeSyncInFlight = false;
      }
      return;
    }

    if (state.currentView === 'chat' && state.activeRoom) {
      state.activeSyncInFlight = true;
      try {
        const roomId = state.activeRoom.id;
        const afterId = getMaxConfirmedMessageId(state.activeRoom.messages);
        const delta = await api(
          `/rooms/${encodeURIComponent(roomId)}/messages?studentId=${encodeURIComponent(state.student.id)}&afterId=${afterId}`
        );
        if (!state.activeRoom || state.activeRoom.id !== roomId) return;

        if (delta.messages && delta.messages.length > 0) {
          for (const m of delta.messages) {
            reconcileRoomMessage(m);
          }
        }
        if (Array.isArray(delta.onlineStudentIds)) {
          state.onlineRoomPeers = delta.onlineStudentIds;
          updateRoomPresenceDots();
        }
        if (delta.status && delta.status !== state.activeRoom.status) {
          const { room } = await api(
            `/rooms/${encodeURIComponent(roomId)}?studentId=${encodeURIComponent(state.student.id)}`
          );
          state.activeRoom = room;
          renderChatRoomState();
          if (room.status === 'COMPLETED') openRatingModal(room);
        }
      } catch (_) {
        // silencioso
      } finally {
        state.activeSyncInFlight = false;
      }
    }
  }

  socket.on('connect', () => {
    updateConnectionStatusUI();
    if (state.student) {
      socket.emit('student:identify', {
        studentId: state.student.id,
        token: state.authToken || undefined,
      });
    }
    if (state.activeRoom && state.currentView === 'chat') {
      joinRoomSocket(state.activeRoom.id);
    }
    if (state.activeDirectThread && state.currentView === 'direct-chat') {
      joinDirectThreadSocket(state.activeDirectThread.id);
    }
  });

  socket.on('disconnect', () => {
    updateConnectionStatusUI();
  });

  socket.on('connect_error', () => {
    updateConnectionStatusUI();
  });

  socket.io.on('reconnect_attempt', () => {
    updateConnectionStatusUI();
  });

  socket.on('stats:updated', (stats) => {
    if (!stats) return;
    state.stats = stats;
    renderCommunityStats();
  });

  socket.on('coin:updated', ({ coins }) => {
    if (!state.student) return;
    state.student.coins = coins;
    updateStudentShellUI();
  });

  socket.on('doubt:created', (doubt) => {
    const exists = state.doubts.some((d) => d.id === doubt.id);
    if (!exists) {
      state.doubts.unshift(doubt);
      renderDoubts();
    }
  });

  socket.on('doubt:removed', ({ doubtId }) => {
    state.doubts = state.doubts.filter((d) => d.id !== doubtId);
    renderDoubts();
  });

  socket.on('room:matched', ({ room }) => {
    if (!state.student) return;
    refreshMyRooms();
    const isAprendiz = room.aprendiz.id === state.student.id;
    if (isAprendiz) {
      const handle = getHandle(room.tutor);
      showToast(`Match! ${room.tutor.name} (${handle}) entrou na sala ${room.id}!`);
    }
    openChatRoom(room.id);
  });

  socket.on('room:presence', ({ roomId, onlineStudentIds }) => {
    if (!state.activeRoom || state.activeRoom.id !== roomId) return;
    state.onlineRoomPeers = onlineStudentIds || [];
    updateRoomPresenceDots();
  });

  socket.on('room:new_message', (msg) => {
    if (!state.student || !msg) return;
    const isActiveThisRoom =
      state.currentView === 'chat' && state.activeRoom && state.activeRoom.id === msg.roomId;

    if (state.activeRoom && state.activeRoom.id === msg.roomId) {
      reconcileRoomMessage(msg);
    }

    if (!isActiveThisRoom && msg.senderId !== state.student.id && msg.senderRole !== 'SYSTEM') {
      const handle = formatSenderHandle(msg);
      showToast(`Sala ${msg.roomId} · ${msg.senderName} (${handle}): "${msg.content.slice(0, 44)}"`, {
        onClick: () => openChatRoom(msg.roomId),
      });
    }
  });

  socket.on('room:typing', ({ roomId, studentId, studentName, studentUsername, isTyping }) => {
    if (!state.activeRoom || state.activeRoom.id !== roomId) return;
    if (!state.student || studentId === state.student.id) return;
    const tag = studentUsername ? `@${studentUsername}` : studentId;
    el('chat-typing').textContent = isTyping ? `${studentName} (${tag}) está escrevendo...` : '';
    clearTimeout(state.roomPeerTypingClearTimer);
    if (isTyping) {
      state.roomPeerTypingClearTimer = setTimeout(() => {
        el('chat-typing').textContent = '';
      }, 3800);
    }
  });

  socket.on('room:completed', ({ room }) => {
    if (state.activeRoom && state.activeRoom.id === room.id) {
      state.activeRoom = room;
      renderChatRoomState();
      openRatingModal(room);
    }
    refreshStudentProfile();
    refreshMyRooms();
  });

  socket.on('room:completed_notify', ({ room }) => {
    refreshStudentProfile();
    refreshMyRooms();
    if (!state.activeRoom || state.activeRoom.id !== room.id || state.currentView !== 'chat') {
      showToast(`Tutoria na sala ${room.id} finalizada! Avalie seu colega.`);
      openRatingModal(room);
    }
  });

  socket.on('presence:student', ({ studentId, isOnline }) => {
    if (!state.student) return;
    let changedNet = false;
    state.directoryStudents = state.directoryStudents.map((s) => {
      if (s.id === studentId) {
        changedNet = true;
        return { ...s, isOnline };
      }
      return s;
    });
    state.savedConnections = state.savedConnections.map((s) =>
      s.id === studentId ? { ...s, isOnline } : s
    );
    state.directThreads = state.directThreads.map((t) =>
      t.peer && t.peer.id === studentId ? { ...t, peer: { ...t.peer, isOnline } } : t
    );
    if (state.activeDirectThread?.peer?.id === studentId) {
      state.activeDirectThread.peer.isOnline = isOnline;
      el('dm-peer-dot').classList.toggle('online', Boolean(isOnline));
    }
    if (changedNet && state.currentView === 'network') renderNetworkStudents();
    if (state.currentView === 'chats') {
      renderSavedContactsStrip();
      renderDirectThreads();
    }
  });

  function updateDirectThreadPreviewInMemory(threadId, msg, { incrementUnread = false } = {}) {
    if (!threadId || !msg) return false;
    const idx = state.directThreads.findIndex((t) => t.id === threadId);
    if (idx === -1) return false;

    const current = state.directThreads[idx];
    const updated = {
      ...current,
      lastMessageText: String(msg.content || '').slice(0, 140),
      lastSenderId: msg.senderId,
      lastMessageAt: Number(msg.createdAt || Date.now()),
      unreadCount: incrementUnread ? Number(current.unreadCount || 0) + 1 : 0,
    };

    const next = [updated, ...state.directThreads.filter((_, i) => i !== idx)];
    state.directThreads = next;
    state.unreadDmTotal = next.reduce((acc, t) => acc + Number(t.unreadCount || 0), 0);
    updateDmAndSavedBadges();
    if (state.currentView === 'chats') {
      renderDirectThreads();
    }
    return true;
  }

  socket.on('dm:new_message', (msg) => {
    if (!state.student || !msg) return;
    const isIncoming = msg.senderId !== state.student.id;
    const isViewingSameThread =
      state.currentView === 'direct-chat' &&
      state.activeDirectThread &&
      state.activeDirectThread.id === msg.threadId;

    if (state.activeDirectThread && state.activeDirectThread.id === msg.threadId) {
      const inserted = reconcileDirectMessage(msg);
      if (isViewingSameThread && isIncoming) {
        if (document.visibilityState === 'visible') {
          socket.emit('dm:read', { threadId: msg.threadId, studentId: state.student.id });
        }
        updateDirectThreadPreviewInMemory(msg.threadId, msg, { incrementUnread: false });
      } else if (inserted && !isIncoming) {
        updateDirectThreadPreviewInMemory(msg.threadId, msg, { incrementUnread: false });
      }
      if (isViewingSameThread) return;
    }

    const foundInInbox = updateDirectThreadPreviewInMemory(msg.threadId, msg, {
      incrementUnread: isIncoming,
    });
    if (!foundInInbox) {
      refreshDirectThreads();
    }

    if (isIncoming && !isViewingSameThread) {
      const handle = formatSenderHandle(msg);
      showToast(`${msg.senderName} (${handle}): "${msg.content.slice(0, 48)}"`, {
        onClick: () => openDirectThreadById(msg.threadId),
      });
    }
  });

  socket.on('dm:messages_read', ({ threadId, readerId, readAt }) => {
    if (!state.student || !threadId || readerId === state.student.id) return;
    if (!state.activeDirectThread || state.activeDirectThread.id !== threadId) return;
    for (const m of state.activeDirectThread.messages) {
      if (m.senderId === state.student.id && !m.readAt) {
        m.readAt = readAt || Date.now();
        updateDirectBubbleStatusUI(m);
      }
    }
  });

  socket.on('dm:typing', ({ threadId, studentId, studentName, studentUsername, isTyping }) => {
    if (!state.activeDirectThread || state.activeDirectThread.id !== threadId) return;
    if (!state.student || studentId === state.student.id) return;
    const tag = studentUsername ? `@${studentUsername}` : studentId;
    el('dm-typing').textContent = isTyping ? `${studentName} (${tag}) está escrevendo...` : '';
    clearTimeout(state.dmPeerTypingClearTimer);
    if (isTyping) {
      state.dmPeerTypingClearTimer = setTimeout(() => {
        el('dm-typing').textContent = '';
      }, 3800);
    }
  });

  socket.on('dm:inbox_updated', ({ threadId, message }) => {
    if (!state.student || !message) return;
    const isViewingSameThread =
      state.currentView === 'direct-chat' &&
      state.activeDirectThread &&
      state.activeDirectThread.id === threadId;

    // Rede de segurança dupla: se dm:new_message não entregou por corrida de join, aplica aqui!
    if (isViewingSameThread) {
      const inserted = reconcileDirectMessage(message);
      if (inserted && message.senderId !== state.student.id) {
        socket.emit('dm:read', { threadId, studentId: state.student.id });
      }
      updateDirectThreadPreviewInMemory(threadId, message, { incrementUnread: false });
      return;
    }

    const known = state.directThreads.some((t) => t.id === threadId);
    if (!known) {
      refreshDirectThreads();
    }
  });

  /* ========================================================================
     SHELL ADAPTATIVO E NAVEGAÇÃO
     ======================================================================== */
  function renderCommunityStats() {
    el('side-stat-open').textContent = state.stats.openDoubts ?? state.doubts.length;
    el('side-stat-active').textContent = state.stats.activeRooms ?? 0;
    el('side-stat-done').textContent = state.stats.completedSessions ?? 0;
    const openCount = state.stats.openDoubts ?? state.doubts.length;
    el('mural-live-counter').textContent =
      openCount === 1 ? '1 dúvida aberta' : `${openCount} dúvidas abertas`;
  }

  function updateStudentShellUI() {
    const loggedIn = Boolean(state.student);
    el('workspace-layout').classList.toggle('logged-in', loggedIn);
    el('btn-coins-header').classList.toggle('hidden', !loggedIn);
    el('btn-header-id').classList.toggle('hidden', !loggedIn);
    el('bottom-nav').classList.toggle('hidden', !loggedIn);

    if (!loggedIn) {
      el('floating-ask-cta').classList.add('hidden');
      el('active-room-banner').classList.add('hidden');
      return;
    }

    const myHandle = getHandle(state.student);
    el('header-coin-count').textContent = state.student.coins;
    el('header-student-id').textContent = myHandle;
    el('rooms-my-id').textContent = myHandle;

    // Sidebar Desktop
    el('side-avatar').textContent = getInitials(state.student.name);
    el('side-name').textContent = state.student.name;
    el('side-grade').textContent = state.student.grade;
    el('side-student-id').textContent = myHandle;
    el('side-coins').textContent = state.student.coins;

    updateActiveRoomIndicators();
  }

  function updateActiveRoomIndicators() {
    const running = state.myRooms.find((r) => r.status === 'ACTIVE');
    const hasLive = Boolean(running);

    el('mobile-nav-live-dot').classList.toggle('hidden', !hasLive);
    el('side-live-badge').classList.toggle('hidden', !hasLive);

    const showBanner = Boolean(running && state.currentView !== 'chat');
    el('active-room-banner').classList.toggle('hidden', !showBanner);
    if (running) {
      el('banner-room-label').textContent = `${running.id} ao vivo · ${subjectLabel(running.subject)}`;
      el('banner-room-sub').textContent = `Aprendiz ${getHandle(running.aprendiz)} ↔ Tutor ${getHandle(running.tutor)}`;
      el('active-room-banner').dataset.roomId = running.id;
    }
  }

  function updateDmAndSavedBadges() {
    const unread = Number(state.unreadDmTotal || 0);
    const savedCount = state.savedConnections.length;

    const sideDm = el('side-dm-badge');
    const mobDm = el('mobile-nav-dm-badge');
    if (sideDm) {
      sideDm.textContent = unread > 99 ? '99+' : String(unread);
      sideDm.classList.toggle('hidden', unread <= 0);
    }
    if (mobDm) {
      mobDm.textContent = unread > 99 ? '99+' : String(unread);
      mobDm.classList.toggle('hidden', unread <= 0);
    }

    const sideSaved = el('side-saved-badge');
    if (sideSaved) {
      sideSaved.textContent = String(savedCount);
      sideSaved.classList.toggle('hidden', savedCount <= 0);
    }
  }

  function switchView(viewName) {
    if (state.currentView === 'direct-chat' && viewName !== 'direct-chat' && state.activeDirectThread) {
      socket.emit('dm:leave', { threadId: state.activeDirectThread.id });
    }
    state.currentView = viewName;

    el('view-auth').classList.toggle('hidden', Boolean(state.student));
    if (!state.student) {
      scheduleActiveChatSync();
      return;
    }

    el('view-mural').classList.toggle('hidden', viewName !== 'mural');
    el('view-network').classList.toggle('hidden', viewName !== 'network');
    el('view-chats').classList.toggle('hidden', viewName !== 'chats');
    el('view-direct-chat').classList.toggle('hidden', viewName !== 'direct-chat');
    el('view-rooms').classList.toggle('hidden', viewName !== 'rooms');
    el('view-chat-room').classList.toggle('hidden', viewName !== 'chat');
    el('view-profile').classList.toggle('hidden', viewName !== 'profile');

    el('floating-ask-cta').classList.toggle('hidden', viewName !== 'mural');

    document.querySelectorAll('[data-nav]').forEach((btn) => {
      const target = btn.dataset.nav;
      const isActive =
        target === viewName ||
        (viewName === 'chat' && target === 'rooms') ||
        (viewName === 'direct-chat' && target === 'chats');
      btn.classList.toggle('active', isActive);
    });

    updateActiveRoomIndicators();
    updateDmAndSavedBadges();
    updateConnectionStatusUI();
    scheduleActiveChatSync();

    if (viewName === 'mural') loadDoubts();
    if (viewName === 'network') loadDirectoryStudents();
    if (viewName === 'chats') {
      refreshSavedConnections();
      refreshDirectThreads();
    }
    if (viewName === 'rooms') refreshMyRooms();
    if (viewName === 'profile') loadProfileTab();
  }

  async function refreshPlatformHealth() {
    try {
      const data = await api('/health');
      if (data.stats) {
        state.stats = data.stats;
        renderCommunityStats();
      }
    } catch (_) {
      // silencioso
    }
  }

  async function refreshStudentProfile() {
    if (!state.student) return;
    try {
      const { student } = await api(`/students/${encodeURIComponent(state.student.id)}`);
      state.student = { ...state.student, ...student };
      updateStudentShellUI();
    } catch (_) {
      // silencioso
    }
  }

  async function loginWithStudent(student, token) {
    state.student = student;
    if (token) {
      state.authToken = token;
      localStorage.setItem(STORAGE_TOKEN_KEY, token);
    }
    localStorage.setItem(STORAGE_STUDENT_KEY, student.id);

    if (socket.connected) {
      socket.emit('student:identify', {
        studentId: student.id,
        token: state.authToken || undefined,
      });
    } else {
      socket.connect();
    }

    updateStudentShellUI();
    await Promise.all([
      loadDoubts(),
      refreshMyRooms(),
      refreshPlatformHealth(),
      refreshSavedConnections(),
      refreshDirectThreads(),
    ]);
    switchView('mural');
  }

  function showAuthSubForm(mode) {
    document.querySelectorAll('[data-auth-tab]').forEach((t) =>
      t.classList.toggle('active', t.dataset.authTab === (mode === 'claim' ? 'login' : mode))
    );
    el('form-register').classList.toggle('hidden', mode !== 'register');
    el('form-login').classList.toggle('hidden', mode !== 'login');
    el('form-claim-legacy').classList.toggle('hidden', mode !== 'claim');
  }

  function openClaimLegacyForm(legacyStudent = null) {
    showAuthSubForm('claim');
    if (legacyStudent) {
      el('claim-student-id').value = legacyStudent.id || '';
      el('claim-username').value = sanitizeHandleTyping(legacyStudent.username || suggestHandleClient(legacyStudent.name || ''));
      el('claim-legacy-desc').textContent = `Olá, ${legacyStudent.name}! Vincule seu e-mail, escolha seu @usuário e defina uma senha para proteger a conta ${legacyStudent.id} e manter todas as suas moedas e conversas.`;
      el('claim-username').dispatchEvent(new Event('input'));
    } else {
      el('claim-legacy-desc').textContent =
        'Vincule seu e-mail, escolha seu @usuário e crie uma senha mantendo todas as suas moedas, salas e conversas!';
    }
    setTimeout(() => {
      if (!el('claim-student-id').value) el('claim-student-id').focus();
      else el('claim-email').focus();
    }, 60);
  }

  /* ========================================================================
     MURAL DE DÚVIDAS COM BUSCA E DESTAQUE DE AFINIDADE
     ======================================================================== */
  async function loadDoubts() {
    try {
      const { doubts } = await api('/doubts');
      state.doubts = doubts;
      state.stats.openDoubts = doubts.length;
      renderCommunityStats();
      renderDoubts();
    } catch (err) {
      showToast(err.message);
    }
  }

  function updateFilterCounters() {
    if (!state.student) return;
    const allCount = state.doubts.length;
    const matCount = state.doubts.filter((d) => d.subject === 'MATEMATICA').length;
    const portCount = state.doubts.filter((d) => d.subject === 'PORTUGUES').length;
    const recCount = state.doubts.filter(
      (d) => state.student.teachSubjects.includes(d.subject) && d.studentId !== state.student.id
    ).length;

    el('count-all').textContent = allCount;
    el('count-mat').textContent = matCount;
    el('count-port').textContent = portCount;
    el('count-rec').textContent = recCount;
  }

  function renderDoubts() {
    const container = el('doubts-list');
    if (!container || !state.student) return;

    updateFilterCounters();

    let filtered = state.doubts;
    if (state.currentFilter === 'MATEMATICA' || state.currentFilter === 'PORTUGUES') {
      filtered = filtered.filter((d) => d.subject === state.currentFilter);
    } else if (state.currentFilter === 'RECOMMENDED') {
      filtered = filtered.filter(
        (d) => state.student.teachSubjects.includes(d.subject) && d.studentId !== state.student.id
      );
    }

    const q = state.searchQuery.trim().toLowerCase().replace(/^@+/, '');
    if (q) {
      filtered = filtered.filter(
        (d) =>
          d.title.toLowerCase().includes(q) ||
          d.topic.toLowerCase().includes(q) ||
          d.description.toLowerCase().includes(q) ||
          d.studentName.toLowerCase().includes(q) ||
          String(d.studentUsername || '').toLowerCase().includes(q) ||
          d.studentId.toLowerCase().includes(q)
      );
    }

    if (filtered.length === 0) {
      container.innerHTML = `
        <div class="empty-state-card">
          <strong style="font-size: 1.02rem;">Nenhuma dúvida encontrada aqui</strong>
          <span class="section-subtitle">
            ${q ? 'Tente buscar por outro termo ou limpe o campo de pesquisa.' : 'Publique uma dúvida de Português ou Matemática ou alterne os filtros acima.'}
          </span>
        </div>
      `;
      return;
    }

    container.innerHTML = filtered
      .map((d) => {
        const isMine = d.studentId === state.student.id;
        const isRecommended = !isMine && state.student.teachSubjects.includes(d.subject);
        const pillClass = d.subject === 'PORTUGUES' ? 'subject-pill portugues' : 'subject-pill';
        const ratingBadge = d.studentRating ? ` · ★ ${d.studentRating}` : '';
        const initials = getInitials(d.studentName);
        const authorHandle = d.studentHandle || (d.studentUsername ? `@${d.studentUsername}` : d.studentId);

        const fitBadge = isRecommended
          ? `<span class="match-fit-tag">Combina com você</span>`
          : isMine
            ? `<span class="waiting-tutor-chip"><span class="pulse-dot"></span>Aguardando colega</span>`
            : '';

        const actionBtn = isMine
          ? `<button type="button" class="btn btn-secondary btn-sm" data-cancel-doubt="${escapeHtml(d.id)}">Cancelar (+1 moeda)</button>`
          : `<div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
               <button type="button" class="btn btn-secondary btn-sm" data-start-dm="${escapeHtml(d.studentId)}" title="Conversar no chat direto">Conversar</button>
               <button type="button" class="btn btn-action btn-sm" data-accept-doubt="${escapeHtml(d.id)}">Ajudar · +1 moeda</button>
             </div>`;

        return `
          <article class="doubt-card ${isRecommended ? 'recommended-match' : ''}">
            <div class="doubt-card-badges">
              <div class="doubt-badges-left">
                <span class="${pillClass}">${subjectLabel(d.subject)}</span>
                <span class="id-tag">${escapeHtml(d.topic)}</span>
                <span class="form-hint">· ${formatRelativeTime(d.createdAt)}</span>
              </div>
              ${fitBadge}
            </div>

            <h3 class="doubt-title">${escapeHtml(d.title)}</h3>
            <p class="doubt-desc">${escapeHtml(d.description)}</p>

            <div class="doubt-footer">
              <div class="doubt-author">
                <span class="avatar avatar-sm">${escapeHtml(initials)}</span>
                <div class="doubt-author-info">
                  <div class="doubt-author-name-row">
                    <strong>${escapeHtml(d.studentName)}</strong>
                    <span class="handle-pill">${escapeHtml(authorHandle)}</span>
                  </div>
                  <span class="doubt-author-sub">${escapeHtml(d.studentGrade)}${ratingBadge}</span>
                </div>
              </div>
              ${actionBtn}
            </div>
          </article>
        `;
      })
      .join('');
  }

  /* ========================================================================
     SALAS DE ESTUDO (ABA SALAS + SALA DE CHAT AO VIVO 15 MIN)
     ======================================================================== */
  async function refreshMyRooms() {
    if (!state.student) return;
    try {
      const { rooms } = await api(`/students/${encodeURIComponent(state.student.id)}/rooms`);
      state.myRooms = rooms;
      updateActiveRoomIndicators();
      renderMyRooms();
    } catch (_) {
      // silencioso
    }
  }

  function renderMyRooms() {
    const list = el('my-rooms-list');
    if (!list) return;

    if (state.myRooms.length === 0) {
      list.innerHTML = `
        <div class="empty-state-card">
          <strong>Sua lista de salas está vazia</strong>
          <span class="section-subtitle">Aceite ajudar alguém no Mural ou publique sua dúvida para abrir uma sala de 15 minutos!</span>
        </div>
      `;
      return;
    }

    list.innerHTML = state.myRooms
      .map((r) => {
        const isLive = r.status === 'ACTIVE';
        const statusBadge = isLive
          ? `<span class="live-pulse-badge"><span class="pulse-dot"></span>Ao vivo · 15 min</span>`
          : `<span class="id-tag">Concluída</span>`;

        const roleBadge =
          r.myRole === 'TUTOR'
            ? `<span class="id-tag">Você ensinou (+1 moeda)</span>`
            : `<span class="id-tag">Você pediu ajuda</span>`;

        const rateBtn =
          !isLive && !r.alreadyRated
            ? `<button type="button" class="btn btn-secondary btn-sm" data-rate-room="${escapeHtml(r.id)}">Avaliar ★</button>`
            : '';

        return `
          <article class="doubt-card room-card">
            <div class="room-card-badges">
              <strong class="id-tag">${escapeHtml(r.id)}</strong>
              ${statusBadge}
              <span class="subject-pill ${r.subject === 'PORTUGUES' ? 'portugues' : ''}">${subjectLabel(r.subject)}</span>
              ${roleBadge}
            </div>

            <h3 class="doubt-title">${escapeHtml(r.title)}</h3>

            <div class="room-card-footer">
              <div class="doubt-meta room-participants-meta">
                <span>Aprendiz: <strong>${escapeHtml(r.aprendiz.name)}</strong> (${escapeHtml(getHandle(r.aprendiz))})</span>
                <span>Tutor: <strong>${escapeHtml(r.tutor.name)}</strong> (${escapeHtml(getHandle(r.tutor))})</span>
              </div>

              <div class="room-card-actions">
                ${rateBtn}
                <button type="button" class="btn btn-secondary btn-sm" data-start-dm="${escapeHtml(r.myRole === 'TUTOR' ? r.aprendiz.id : r.tutor.id)}">
                  Chat direto
                </button>
                <button type="button" class="btn ${isLive ? 'btn-primary' : 'btn-secondary'} btn-sm" data-open-room="${escapeHtml(r.id)}">
                  ${isLive ? 'Abrir Sala' : 'Ver sala'}
                </button>
              </div>
            </div>
          </article>
        `;
      })
      .join('');
  }

  function joinRoomSocket(roomId) {
    if (!state.student || !roomId) return;
    const afterId =
      state.activeRoom && state.activeRoom.id === roomId
        ? getMaxConfirmedMessageId(state.activeRoom.messages)
        : 0;

    socket.emit('room:join', { roomId, studentId: state.student.id, afterId }, (resp) => {
      if (!resp || !resp.ok) return;
      if (!state.activeRoom || state.activeRoom.id !== roomId) return;

      state.onlineRoomPeers = resp.onlineStudentIds || [];
      if (resp.serverTime) {
        state.serverClockOffsetMs = resp.serverTime - Date.now();
      }
      updateRoomPresenceDots();

      if (Array.isArray(resp.messages) && resp.messages.length > 0) {
        for (const msg of resp.messages) {
          reconcileRoomMessage(msg);
        }
      }
      if (resp.status && resp.status !== state.activeRoom.status) {
        state.activeRoom.status = resp.status;
        renderChatRoomState();
      }
    });
  }

  async function openChatRoom(roomId) {
    if (!state.student) return;
    try {
      const cleanId = String(roomId || '').trim().toUpperCase();
      const data = await api(
        `/rooms/${encodeURIComponent(cleanId)}?studentId=${encodeURIComponent(state.student.id)}`
      );
      state.activeRoom = data.room;
      state.onlineRoomPeers = data.onlineStudentIds || [];
      state.contextCollapsed = false;
      resetCompleteConfirmation();

      switchView('chat');
      renderChatRoomState();
      joinRoomSocket(state.activeRoom.id);
    } catch (err) {
      showToast(err.message);
    }
  }

  function updateRoomPresenceDots() {
    if (!state.activeRoom) return;
    const apOnline = state.onlineRoomPeers.includes(state.activeRoom.aprendiz.id);
    const tuOnline = state.onlineRoomPeers.includes(state.activeRoom.tutor.id);
    el('dot-aprendiz').classList.toggle('online', apOnline);
    el('dot-tutor').classList.toggle('online', tuOnline);
  }

  function startRoomCountdown() {
    if (state.countdownInterval) {
      clearInterval(state.countdownInterval);
      state.countdownInterval = null;
    }

    const timerEl = el('chat-timer');
    const barEl = el('chat-timer-bar');

    const tick = () => {
      if (!state.activeRoom) return;
      if (state.activeRoom.status !== 'ACTIVE') {
        timerEl.textContent = 'Encerrada';
        timerEl.classList.remove('urgent');
        barEl.style.width = '0%';
        barEl.classList.remove('urgent');
        clearInterval(state.countdownInterval);
        return;
      }

      const nowServer = Date.now() + state.serverClockOffsetMs;
      const remainingMs = Math.max(0, state.activeRoom.expiresAt - nowServer);
      const remainingSec = Math.ceil(remainingMs / 1000);
      const mm = String(Math.floor(remainingSec / 60)).padStart(2, '0');
      const ss = String(remainingSec % 60).padStart(2, '0');
      const pct = Math.min(100, Math.max(0, (remainingMs / ROOM_TOTAL_MS) * 100));
      const isUrgent = remainingSec <= 120;

      timerEl.textContent = `${mm}:${ss}`;
      timerEl.classList.toggle('urgent', isUrgent);
      barEl.style.width = `${pct.toFixed(1)}%`;
      barEl.classList.toggle('urgent', isUrgent);
    };

    tick();
    state.countdownInterval = setInterval(tick, 1000);
  }

  function resetCompleteConfirmation() {
    state.completeArmed = false;
    clearTimeout(state.completeArmedTimeout);
    const btn = el('btn-complete-room');
    if (btn) btn.textContent = 'Concluir';
  }

  function renderChatRoomState() {
    const room = state.activeRoom;
    if (!room) return;

    el('chat-room-id-badge').textContent = room.id;
    el('chat-room-subject').textContent = subjectLabel(room.subject);
    el('chat-room-subject').className =
      room.subject === 'PORTUGUES' ? 'subject-pill portugues' : 'subject-pill';

    el('chat-aprendiz-name').textContent = room.aprendiz.name;
    el('chat-aprendiz-id').textContent = getHandle(room.aprendiz);
    el('chat-tutor-name').textContent = room.tutor.name;
    el('chat-tutor-id').textContent = getHandle(room.tutor);

    el('chat-doubt-title').textContent = `${room.topic} — ${room.title}`;
    el('chat-doubt-desc').textContent = room.description;
    el('chat-doubt-desc').classList.toggle('hidden', state.contextCollapsed);
    el('label-toggle-context').textContent = state.contextCollapsed
      ? 'Ver detalhes'
      : 'Ocultar detalhes';
    el('chat-typing').textContent = '';

    const isCompleted = room.status !== 'ACTIVE';
    el('btn-complete-room').classList.toggle('hidden', isCompleted);
    el('input-chat-msg').disabled = isCompleted;
    el('btn-send-msg').disabled = isCompleted;
    el('input-chat-msg').placeholder = isCompleted
      ? 'Tutoria finalizada.'
      : `Escreva como ${state.student.name} (${getHandle(state.student)})...`;

    const helpers = CHAT_HELPERS[room.subject] || [];
    const helpersWrap = el('chat-quick-helpers');
    helpersWrap.classList.toggle('hidden', isCompleted);
    helpersWrap.innerHTML = helpers
      .map(
        (h) => `<button type="button" class="helper-chip" data-insert-helper="${escapeHtml(h)}">${escapeHtml(h)}</button>`
      )
      .join('');

    const msgContainer = el('chat-messages');
    msgContainer.innerHTML = '';
    el('btn-room-scroll-bottom').classList.add('hidden');
    for (const msg of room.messages) {
      appendMessageBubble(msg);
    }
    scrollChatToBottom(true);
    updateRoomPresenceDots();
    startRoomCountdown();
  }

  function buildRoomMetaHtml(msg) {
    const roleLabel = msg.senderRole === 'TUTOR' ? 'Tutor' : 'Aprendiz';
    const handle = formatSenderHandle(msg);
    const isMine = state.student && msg.senderId === state.student.id;
    let statusHtml = '';
    if (isMine) {
      if (msg._status === 'sending') {
        statusHtml = '<span class="msg-status">enviando...</span>';
      } else if (msg._status === 'failed') {
        statusHtml = `<button type="button" class="msg-retry-btn" data-retry-room-msg="${escapeHtml(msg.clientMsgId)}">Falhou · Tentar novamente</button>`;
      } else {
        statusHtml = '<span class="msg-status" title="Enviada">✓</span>';
      }
    }
    return `${escapeHtml(msg.senderName)} (${escapeHtml(handle)} · ${roleLabel}) · ${formatClockTime(msg.createdAt)} ${statusHtml}`;
  }

  function appendMessageBubble(msg) {
    const container = el('chat-messages');
    const row = document.createElement('div');
    if (msg.id) row.dataset.msgId = String(msg.id);
    if (msg.clientMsgId) row.dataset.clientMsgId = String(msg.clientMsgId);

    if (msg.senderRole === 'SYSTEM') {
      row.className = 'msg-row system';
      row.innerHTML = `<div class="msg-bubble">${escapeHtml(msg.content)}</div>`;
    } else {
      const isMine = state.student && msg.senderId === state.student.id;
      const statusCls = msg._status === 'sending' ? ' pending' : msg._status === 'failed' ? ' failed' : '';
      row.className = `msg-row ${isMine ? 'mine' : 'theirs'}${statusCls}`;
      row.innerHTML = `
        <div class="msg-bubble">${escapeHtml(msg.content)}</div>
        <span class="msg-meta">${buildRoomMetaHtml(msg)}</span>
      `;
    }
    container.appendChild(row);
    return row;
  }

  function updateRoomBubbleElement(row, msg) {
    if (!row) return;
    if (msg.id) row.dataset.msgId = String(msg.id);
    const isMine = state.student && msg.senderId === state.student.id;
    const statusCls = msg._status === 'sending' ? ' pending' : msg._status === 'failed' ? ' failed' : '';
    row.className = `msg-row ${isMine ? 'mine' : 'theirs'}${statusCls}`;
    const meta = row.querySelector('.msg-meta');
    if (meta) meta.innerHTML = buildRoomMetaHtml(msg);
  }

  function reconcileRoomMessage(incomingMsg) {
    if (!state.activeRoom || !incomingMsg) return false;
    const container = el('chat-messages');
    const list = state.activeRoom.messages;

    // 1. Já existe pelo ID confirmado?
    if (incomingMsg.id && list.some((m) => m.id === incomingMsg.id)) {
      return false;
    }

    // 2. Corresponde a uma mensagem otimista enviada pelo próprio usuário?
    if (incomingMsg.clientMsgId) {
      const existingIdx = list.findIndex((m) => m.clientMsgId === incomingMsg.clientMsgId);
      if (existingIdx !== -1) {
        const merged = { ...incomingMsg, _status: 'sent' };
        list[existingIdx] = merged;
        const row = container.querySelector(
          `[data-client-msg-id="${CSS.escape(incomingMsg.clientMsgId)}"]`
        );
        if (row) {
          updateRoomBubbleElement(row, merged);
        }
        return false;
      }
    }

    // 3. Mensagem nova recebida!
    const wasNearBottom = isNearBottom(container);
    const cleanMsg = { ...incomingMsg, _status: 'sent' };
    list.push(cleanMsg);
    appendMessageBubble(cleanMsg);

    const isMine = state.student && cleanMsg.senderId === state.student.id;
    if (isMine || wasNearBottom) {
      scrollChatToBottom(false);
    } else {
      el('btn-room-scroll-bottom').classList.remove('hidden');
    }
    return true;
  }

  async function dispatchRoomMessage(roomId, content, clientMsgId) {
    const payload = {
      roomId,
      studentId: state.student.id,
      content,
      clientMsgId,
    };

    const sendViaHttp = async () => {
      const res = await api(`/rooms/${encodeURIComponent(roomId)}/messages`, {
        method: 'POST',
        body: JSON.stringify({
          senderId: state.student.id,
          content,
          clientMsgId,
        }),
      });
      if (res && res.message) {
        reconcileRoomMessage(res.message);
      }
    };

    if (!socket.connected) {
      await sendViaHttp();
      return;
    }

    return new Promise((resolve, reject) => {
      socket.timeout(3500).emit('room:message', payload, async (timeoutErr, ack) => {
        if (timeoutErr) {
          // Fallback automático para HTTP com o mesmo clientMsgId (sem duplicar!)
          try {
            await sendViaHttp();
            resolve();
          } catch (httpErr) {
            reject(httpErr);
          }
          return;
        }
        if (ack && ack.error) {
          reject(new Error(ack.error));
          return;
        }
        if (ack && ack.message) {
          reconcileRoomMessage(ack.message);
        }
        resolve();
      });
    });
  }

  async function sendRoomMessageFlow(content, existingClientMsgId = null) {
    if (!state.activeRoom || !state.student) return;
    const roomId = state.activeRoom.id;
    const clientMsgId = existingClientMsgId || makeClientMsgId();
    const myRole = state.activeRoom.aprendiz.id === state.student.id ? 'APRENDIZ' : 'TUTOR';

    if (!existingClientMsgId) {
      const optimisticMsg = {
        id: null,
        clientMsgId,
        roomId,
        senderId: state.student.id,
        senderName: state.student.name,
        senderUsername: state.student.username || '',
        senderHandle: getHandle(state.student),
        senderRole: myRole,
        content,
        createdAt: Date.now(),
        _status: 'sending',
      };
      state.activeRoom.messages.push(optimisticMsg);
      appendMessageBubble(optimisticMsg);
      scrollChatToBottom(false);
    } else {
      const target = state.activeRoom.messages.find((m) => m.clientMsgId === clientMsgId);
      if (target) {
        target._status = 'sending';
        const row = el('chat-messages').querySelector(
          `[data-client-msg-id="${CSS.escape(clientMsgId)}"]`
        );
        updateRoomBubbleElement(row, target);
      }
    }

    try {
      await dispatchRoomMessage(roomId, content, clientMsgId);
    } catch (err) {
      const target = state.activeRoom?.messages?.find((m) => m.clientMsgId === clientMsgId);
      if (target) {
        target._status = 'failed';
        const row = el('chat-messages').querySelector(
          `[data-client-msg-id="${CSS.escape(clientMsgId)}"]`
        );
        updateRoomBubbleElement(row, target);
      }
      showToast(err.message || 'Não foi possível enviar. Toque para tentar novamente.');
    }
  }

  function scrollChatToBottom(instant = false) {
    const container = el('chat-messages');
    if (!container) return;
    if (instant) {
      container.scrollTop = container.scrollHeight;
    } else {
      container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
    }
    el('btn-room-scroll-bottom')?.classList.add('hidden');
  }

  /* ========================================================================
     REDE DE ESTUDOS (BUSCA DE ALUNOS/TUTORES & SALVAR CONEXÕES)
     ======================================================================== */
  async function loadDirectoryStudents() {
    if (!state.student) return;
    try {
      const qParam = state.networkQuery.trim()
        ? `&q=${encodeURIComponent(state.networkQuery.trim())}`
        : '';
      const { students } = await api(
        `/students?viewerId=${encodeURIComponent(state.student.id)}${qParam}`
      );
      state.directoryStudents = students || [];
      renderNetworkStudents();
    } catch (err) {
      showToast(err.message);
    }
  }

  async function refreshSavedConnections() {
    if (!state.student) return;
    try {
      const { connections } = await api(
        `/students/${encodeURIComponent(state.student.id)}/connections`
      );
      state.savedConnections = connections || [];
      updateDmAndSavedBadges();
      if (state.currentView === 'chats') renderSavedContactsStrip();
    } catch (_) {
      // silencioso
    }
  }

  async function toggleSaveStudent(targetId) {
    if (!state.student || !targetId) return;
    const cleanTarget = String(targetId).trim().toUpperCase();
    const currentlySaved =
      state.savedConnections.some((s) => s.id === cleanTarget) ||
      state.directoryStudents.some((s) => s.id === cleanTarget && s.isSaved) ||
      (state.activeDirectThread?.peer?.id === cleanTarget && state.activeDirectThread.peer.isSaved);

    try {
      if (currentlySaved) {
        await api(
          `/students/${encodeURIComponent(state.student.id)}/connections/${encodeURIComponent(cleanTarget)}`,
          { method: 'DELETE' }
        );
        state.savedConnections = state.savedConnections.filter((s) => s.id !== cleanTarget);
        state.directoryStudents = state.directoryStudents.map((s) =>
          s.id === cleanTarget
            ? { ...s, isSaved: false, savedByCount: Math.max(0, (s.savedByCount || 1) - 1) }
            : s
        );
        state.directThreads = state.directThreads.map((t) =>
          t.peer?.id === cleanTarget ? { ...t, peer: { ...t.peer, isSaved: false } } : t
        );
        if (state.activeDirectThread?.peer?.id === cleanTarget) {
          state.activeDirectThread.peer.isSaved = false;
          syncDmHeaderSaveBtn();
        }
        showToast('Removido dos seus contatos de estudo salvos.');
      } else {
        const { target } = await api(
          `/students/${encodeURIComponent(state.student.id)}/connections`,
          {
            method: 'POST',
            body: JSON.stringify({ targetId: cleanTarget }),
          }
        );
        const existsInSaved = state.savedConnections.some((s) => s.id === cleanTarget);
        if (!existsInSaved && target) {
          state.savedConnections.unshift(target);
        }
        state.directoryStudents = state.directoryStudents.map((s) =>
          s.id === cleanTarget
            ? { ...s, isSaved: true, savedByCount: target?.savedByCount ?? (s.savedByCount || 0) + 1 }
            : s
        );
        state.directThreads = state.directThreads.map((t) =>
          t.peer?.id === cleanTarget ? { ...t, peer: { ...t.peer, isSaved: true } } : t
        );
        if (state.activeDirectThread?.peer?.id === cleanTarget) {
          state.activeDirectThread.peer.isSaved = true;
          syncDmHeaderSaveBtn();
        }
        showToast(`${target?.name || cleanTarget} (${getHandle(target)}) salvo na sua Rede!`);
      }

      updateDmAndSavedBadges();
      if (state.currentView === 'network') renderNetworkStudents();
      if (state.currentView === 'chats') {
        renderSavedContactsStrip();
        renderDirectThreads();
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  function renderSubjectPillsList(subjects, emptyText) {
    if (!subjects || subjects.length === 0) {
      return `<span class="form-hint">${escapeHtml(emptyText)}</span>`;
    }
    return subjects
      .map(
        (s) =>
          `<span class="subject-pill ${s === 'PORTUGUES' ? 'portugues' : ''}">${subjectLabel(s)}</span>`
      )
      .join('');
  }

  function renderNetworkStudents() {
    const container = el('students-network-list');
    if (!container || !state.student) return;

    const allList = state.directoryStudents;
    const matchCount = allList.filter((s) => s.studyMatch).length;
    const matCount = allList.filter((s) => s.teachSubjects.includes('MATEMATICA')).length;
    const portCount = allList.filter((s) => s.teachSubjects.includes('PORTUGUES')).length;
    const savedCount = allList.filter((s) => s.isSaved).length;

    el('net-count-all').textContent = allList.length;
    el('net-count-match').textContent = matchCount;
    el('net-count-mat').textContent = matCount;
    el('net-count-port').textContent = portCount;
    el('net-count-saved').textContent = savedCount;
    el('network-total-counter').textContent =
      allList.length === 1 ? '1 colega encontrado' : `${allList.length} colegas na rede`;

    let filtered = allList;
    if (state.networkFilter === 'MATCH') {
      filtered = allList.filter((s) => s.studyMatch);
    } else if (state.networkFilter === 'MATEMATICA') {
      filtered = allList.filter((s) => s.teachSubjects.includes('MATEMATICA'));
    } else if (state.networkFilter === 'PORTUGUES') {
      filtered = allList.filter((s) => s.teachSubjects.includes('PORTUGUES'));
    } else if (state.networkFilter === 'SAVED') {
      filtered = allList.filter((s) => s.isSaved);
    }

    if (filtered.length === 0) {
      container.innerHTML = `
        <div class="empty-state-card">
          <strong style="font-size: 1.02rem;">Nenhum estudante encontrado neste filtro</strong>
          <span class="section-subtitle">
            ${
              state.networkFilter === 'SAVED'
                ? 'Salve alunos ou tutores clicando em "Salvar" para acompanhá-los por aqui.'
                : 'Tente buscar por outro @usuário, nome ou alterne os filtros de matéria acima.'
            }
          </span>
        </div>
      `;
      return;
    }

    container.innerHTML = filtered
      .map((st) => {
        const initials = getInitials(st.name);
        const handle = getHandle(st);
        const ratingLabel = st.avgRating ? `★ ${st.avgRating}` : 'Novo na rede';
        const taughtLabel =
          st.sessionsTaught === 1 ? '1 tutoria dada' : `${st.sessionsTaught} tutorias dadas`;
        const fitTag = st.studyMatch
          ? `<span class="match-fit-tag">Ensina o que você estuda</span>`
          : '';
        const saveBtnClass = st.isSaved ? 'btn btn-secondary btn-saved-active btn-sm' : 'btn btn-secondary btn-sm';
        const saveBtnLabel = st.isSaved ? 'Salvo ✓' : 'Salvar';

        return `
          <article class="doubt-card student-net-card ${st.studyMatch ? 'recommended-match' : ''}">
            <div class="student-net-header">
              <div class="student-net-identity">
                <div class="avatar-presence-wrap">
                  <div class="avatar">${escapeHtml(initials)}</div>
                  <span class="presence-dot ${st.isOnline ? 'online' : ''}" title="${st.isOnline ? 'Online agora' : 'Offline'}"></span>
                </div>
                <div style="min-width: 0; flex: 1;">
                  <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                    <strong style="font-size: 1rem;">${escapeHtml(st.name)}</strong>
                    <span class="handle-pill" data-copy-handle="${escapeHtml(handle)}" style="cursor: pointer;" title="Copiar @usuário">${escapeHtml(handle)}</span>
                  </div>
                  <div style="font-size: 0.8rem; color: var(--aj-muted); margin-top: 2px;">
                    ${escapeHtml(st.grade)} · <strong>${escapeHtml(ratingLabel)}</strong> · ${escapeHtml(taughtLabel)}
                  </div>
                </div>
              </div>
              ${fitTag}
            </div>

            <div class="student-net-subjects">
              <div class="subject-role-row">
                <span class="subject-role-label">Ensina:</span>
                ${renderSubjectPillsList(st.teachSubjects, 'Focado em aprender')}
              </div>
              <div class="subject-role-row">
                <span class="subject-role-label">Estuda:</span>
                ${renderSubjectPillsList(st.learnSubjects, 'Revisão geral')}
              </div>
            </div>

            <div class="student-net-actions">
              <span class="form-hint">
                ${st.isOnline ? 'Disponível online agora' : 'Parceiro de estudo'}
              </span>
              <div class="student-net-btns">
                <button type="button" class="${saveBtnClass}" data-toggle-save="${escapeHtml(st.id)}">
                  ${saveBtnLabel}
                </button>
                <button type="button" class="btn btn-primary btn-sm" data-start-dm="${escapeHtml(st.id)}">
                  Conversar
                </button>
              </div>
            </div>
          </article>
        `;
      })
      .join('');
  }

  /* ========================================================================
     CONVERSAS DIRETAS (HISTÓRICO DE PESSOAS + CHAT DIRETO 1-A-1 FLUIDO)
     ======================================================================== */
  async function refreshDirectThreads() {
    if (!state.student) return;
    try {
      const { threads, unreadTotal } = await api(
        `/students/${encodeURIComponent(state.student.id)}/chats`
      );
      state.directThreads = threads || [];
      state.unreadDmTotal = Number(unreadTotal || 0);
      updateDmAndSavedBadges();
      if (state.currentView === 'chats') {
        renderDirectThreads();
      }
    } catch (_) {
      // silencioso
    }
  }

  function renderSavedContactsStrip() {
    const strip = el('saved-contacts-strip');
    if (!strip) return;

    if (state.savedConnections.length === 0) {
      strip.innerHTML = `
        <span class="form-hint">
          Você ainda não salvou colegas ou tutores. Visite a aba <strong>Rede</strong> para salvar parceiros de estudo!
        </span>
      `;
      return;
    }

    strip.innerHTML = state.savedConnections
      .map((st) => {
        const initials = getInitials(st.name);
        const handle = getHandle(st);
        return `
          <button type="button" class="saved-contact-pill" data-start-dm="${escapeHtml(st.id)}">
            <span class="avatar-presence-wrap">
              <span class="avatar avatar-sm">${escapeHtml(initials)}</span>
              <span class="presence-dot ${st.isOnline ? 'online' : ''}"></span>
            </span>
            <span style="min-width: 0;">
              <strong style="display: block; font-size: 0.84rem; line-height: 1.2;">${escapeHtml(st.name)}</strong>
              <span style="display: block; font-size: 0.72rem; color: var(--aj-primary); font-weight: 700;">${escapeHtml(handle)}</span>
            </span>
          </button>
        `;
      })
      .join('');
  }

  function renderDirectThreads() {
    const container = el('direct-threads-list');
    if (!container) return;

    if (state.directThreads.length === 0) {
      container.innerHTML = `
        <div class="empty-state-card">
          <strong style="font-size: 1.02rem;">Você ainda não iniciou conversas diretas</strong>
          <span class="section-subtitle">
            Pesquise alunos e tutores na <strong>Rede de Estudos</strong> pelo @usuário para salvar contatos e conversar!
          </span>
          <button type="button" class="btn btn-primary btn-sm" data-open-network-cta="1" style="margin-top: 6px;">
            Explorar Rede de Estudos
          </button>
        </div>
      `;
      return;
    }

    container.innerHTML = state.directThreads
      .map((t) => {
        const peer = t.peer || { id: 'ALU-0000', name: 'Estudante', username: '', grade: '', teachSubjects: [] };
        const initials = getInitials(peer.name);
        const handle = getHandle(peer);
        const hasUnread = t.unreadCount > 0;
        const timeStr = t.lastMessageAt
          ? formatRelativeTime(new Date(t.lastMessageAt).toISOString())
          : '';
        const prefix =
          t.lastSenderId && state.student && t.lastSenderId === state.student.id ? 'Você: ' : '';
        const previewText = t.lastMessageText
          ? `${prefix}${t.lastMessageText}`
          : 'Conversa aberta — envie a primeira mensagem de estudo!';
        const savedPill = peer.isSaved ? `<span class="id-tag">Salvo ✓</span>` : '';
        const teachBadges = (peer.teachSubjects || [])
          .map(
            (s) =>
              `<span class="subject-pill ${s === 'PORTUGUES' ? 'portugues' : ''}">${subjectLabel(s)}</span>`
          )
          .join('');

        return `
          <article class="doubt-card dm-thread-card ${hasUnread ? 'has-unread' : ''}" data-open-dm-thread="${escapeHtml(t.id)}">
            <div class="dm-thread-top">
              <div class="student-net-identity">
                <div class="avatar-presence-wrap">
                  <div class="avatar">${escapeHtml(initials)}</div>
                  <span class="presence-dot ${peer.isOnline ? 'online' : ''}"></span>
                </div>
                <div style="min-width: 0; flex: 1;">
                  <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                    <strong style="font-size: 0.98rem;">${escapeHtml(peer.name)}</strong>
                    <span class="handle-pill">${escapeHtml(handle)}</span>
                    ${savedPill}
                  </div>
                  <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 4px;">
                    <span style="font-size: 0.76rem; color: var(--aj-muted);">${escapeHtml(peer.grade)}</span>
                    ${teachBadges}
                  </div>
                </div>
              </div>
              <span class="form-hint" style="white-space: nowrap;">${escapeHtml(timeStr)}</span>
            </div>

            <div class="dm-thread-preview-row">
              <span class="dm-thread-preview">${escapeHtml(previewText)}</span>
              ${hasUnread ? `<span class="unread-badge">${t.unreadCount}</span>` : ''}
            </div>
          </article>
        `;
      })
      .join('');
  }

  function applyDmReadReceiptUpTo(threadId, maxReadId) {
    if (!state.student || !state.activeDirectThread || state.activeDirectThread.id !== threadId) return;
    const limit = Number(maxReadId || 0);
    if (limit <= 0) return;
    for (const m of state.activeDirectThread.messages) {
      if (m.senderId === state.student.id && m.id && m.id <= limit && !m.readAt) {
        m.readAt = Date.now();
        updateDirectBubbleStatusUI(m);
      }
    }
  }

  function joinDirectThreadSocket(threadId) {
    if (!state.student || !threadId) return;
    const afterId =
      state.activeDirectThread && state.activeDirectThread.id === threadId
        ? getMaxConfirmedMessageId(state.activeDirectThread.messages)
        : 0;

    socket.emit('dm:join', { threadId, studentId: state.student.id, afterId }, (resp) => {
      if (!resp || !resp.ok) return;
      if (!state.activeDirectThread || state.activeDirectThread.id !== threadId) return;

      if (typeof resp.peerOnline === 'boolean' && state.activeDirectThread.peer) {
        state.activeDirectThread.peer.isOnline = resp.peerOnline;
        el('dm-peer-dot').classList.toggle('online', resp.peerOnline);
      }
      if (Array.isArray(resp.messages) && resp.messages.length > 0) {
        for (const msg of resp.messages) {
          reconcileDirectMessage(msg);
        }
      }
      if (resp.peerReadUpToId) {
        applyDmReadReceiptUpTo(threadId, resp.peerReadUpToId);
      }
    });
  }

  async function startDirectChatWithStudent(targetId) {
    if (!state.student || !targetId) return;
    const cleanTarget = String(targetId).trim().toUpperCase();
    if (cleanTarget === state.student.id) {
      showToast('Esse é o seu próprio perfil.');
      return;
    }
    try {
      const { thread } = await api('/chats/direct', {
        method: 'POST',
        body: JSON.stringify({
          studentId: state.student.id,
          targetId: cleanTarget,
        }),
      });
      state.activeDirectThread = thread;
      switchView('direct-chat');
      renderDirectChatState();
      joinDirectThreadSocket(thread.id);
      refreshDirectThreads();
    } catch (err) {
      showToast(err.message);
    }
  }

  async function openDirectThreadById(threadId) {
    if (!state.student || !threadId) return;
    try {
      const { thread } = await api(
        `/chats/${encodeURIComponent(threadId)}?studentId=${encodeURIComponent(state.student.id)}`
      );
      state.activeDirectThread = thread;
      switchView('direct-chat');
      renderDirectChatState();
      joinDirectThreadSocket(thread.id);
      refreshDirectThreads();
    } catch (err) {
      showToast(err.message);
    }
  }

  function syncDmHeaderSaveBtn() {
    const btn = el('btn-dm-toggle-save');
    const peer = state.activeDirectThread?.peer;
    if (!btn || !peer) return;
    btn.textContent = peer.isSaved ? 'Salvo ✓' : 'Salvar';
    btn.className = peer.isSaved
      ? 'btn btn-secondary btn-saved-active btn-sm'
      : 'btn btn-secondary btn-sm';
  }

  function renderDirectChatState() {
    const thread = state.activeDirectThread;
    if (!thread || !thread.peer) return;

    const peer = thread.peer;
    const peerHandle = getHandle(peer);
    el('dm-peer-avatar').textContent = getInitials(peer.name);
    el('dm-peer-name').textContent = peer.name;
    el('dm-peer-id').textContent = peerHandle;
    el('dm-peer-dot').classList.toggle('online', Boolean(peer.isOnline));

    const teachInfo =
      peer.teachSubjects && peer.teachSubjects.length > 0
        ? ` · Ensina ${peer.teachSubjects.map(subjectLabel).join(' e ')}`
        : '';
    el('dm-peer-meta').textContent = `${peer.grade}${teachInfo}`;
    el('dm-thread-code').textContent = thread.id;
    el('dm-typing').textContent = '';
    syncDmHeaderSaveBtn();

    el('dm-quick-helpers').innerHTML = DM_STUDY_HELPERS.map(
      (h) =>
        `<button type="button" class="helper-chip" data-dm-helper="${escapeHtml(h)}">${escapeHtml(h)}</button>`
    ).join('');

    const msgContainer = el('dm-messages');
    msgContainer.innerHTML = '';
    el('btn-dm-scroll-bottom').classList.add('hidden');
    if (!thread.messages || thread.messages.length === 0) {
      const emptyRow = document.createElement('div');
      emptyRow.className = 'msg-row system';
      emptyRow.innerHTML = `<div class="msg-bubble">Inicie sua conversa de estudos com ${escapeHtml(peer.name)} (${escapeHtml(peerHandle)}).</div>`;
      msgContainer.appendChild(emptyRow);
    } else {
      for (const m of thread.messages) {
        appendDirectMessageBubble(m);
      }
    }
    scrollDmToBottom(true);
  }

  function buildDmMetaHtml(msg) {
    const isMine = state.student && msg.senderId === state.student.id;
    const handle = formatSenderHandle(msg);
    let statusHtml = '';
    if (isMine) {
      if (msg._status === 'sending') {
        statusHtml = '<span class="msg-status">enviando...</span>';
      } else if (msg._status === 'failed') {
        statusHtml = `<button type="button" class="msg-retry-btn" data-retry-dm-msg="${escapeHtml(msg.clientMsgId)}">Falhou · Tentar novamente</button>`;
      } else if (msg.readAt) {
        statusHtml = '<span class="msg-status read" title="Lida">✓✓</span>';
      } else {
        statusHtml = '<span class="msg-status" title="Entregue">✓</span>';
      }
    }
    return `${escapeHtml(msg.senderName)} (${escapeHtml(handle)}) · ${formatClockTime(msg.createdAt)} ${statusHtml}`;
  }

  function appendDirectMessageBubble(msg) {
    const container = el('dm-messages');
    const systemHint = container.querySelector('.msg-row.system');
    if (systemHint) systemHint.remove();

    const isMine = state.student && msg.senderId === state.student.id;
    const statusCls = msg._status === 'sending' ? ' pending' : msg._status === 'failed' ? ' failed' : '';
    const row = document.createElement('div');
    row.className = `msg-row ${isMine ? 'mine' : 'theirs'}${statusCls}`;
    if (msg.id) row.dataset.msgId = String(msg.id);
    if (msg.clientMsgId) row.dataset.clientMsgId = String(msg.clientMsgId);
    row.innerHTML = `
      <div class="msg-bubble">${escapeHtml(msg.content)}</div>
      <span class="msg-meta">${buildDmMetaHtml(msg)}</span>
    `;
    container.appendChild(row);
    return row;
  }

  function updateDirectBubbleElement(row, msg) {
    if (!row) return;
    if (msg.id) row.dataset.msgId = String(msg.id);
    const isMine = state.student && msg.senderId === state.student.id;
    const statusCls = msg._status === 'sending' ? ' pending' : msg._status === 'failed' ? ' failed' : '';
    row.className = `msg-row ${isMine ? 'mine' : 'theirs'}${statusCls}`;
    const meta = row.querySelector('.msg-meta');
    if (meta) meta.innerHTML = buildDmMetaHtml(msg);
  }

  function updateDirectBubbleStatusUI(msg) {
    const container = el('dm-messages');
    if (!container) return;
    const row =
      (msg.id && container.querySelector(`[data-msg-id="${msg.id}"]`)) ||
      (msg.clientMsgId &&
        container.querySelector(`[data-client-msg-id="${CSS.escape(msg.clientMsgId)}"]`));
    if (row) updateDirectBubbleElement(row, msg);
  }

  function reconcileDirectMessage(incomingMsg) {
    if (!state.activeDirectThread || !incomingMsg) return false;
    const container = el('dm-messages');
    const list = state.activeDirectThread.messages;

    if (incomingMsg.id && list.some((m) => m.id === incomingMsg.id)) {
      return false;
    }

    if (incomingMsg.clientMsgId) {
      const idx = list.findIndex((m) => m.clientMsgId === incomingMsg.clientMsgId);
      if (idx !== -1) {
        const merged = { ...incomingMsg, _status: 'sent' };
        list[idx] = merged;
        const row = container.querySelector(
          `[data-client-msg-id="${CSS.escape(incomingMsg.clientMsgId)}"]`
        );
        if (row) updateDirectBubbleElement(row, merged);
        return false;
      }
    }

    const wasNearBottom = isNearBottom(container);
    const cleanMsg = { ...incomingMsg, _status: 'sent' };
    list.push(cleanMsg);
    appendDirectMessageBubble(cleanMsg);

    const isMine = state.student && cleanMsg.senderId === state.student.id;
    if (isMine || wasNearBottom) {
      scrollDmToBottom(false);
    } else {
      el('btn-dm-scroll-bottom').classList.remove('hidden');
    }
    return true;
  }

  async function dispatchDirectMessage(threadId, content, clientMsgId) {
    const payload = {
      threadId,
      studentId: state.student.id,
      content,
      clientMsgId,
    };

    const sendViaHttp = async () => {
      const res = await api(`/chats/${encodeURIComponent(threadId)}/messages`, {
        method: 'POST',
        body: JSON.stringify({
          senderId: state.student.id,
          content,
          clientMsgId,
        }),
      });
      if (res && res.message) {
        reconcileDirectMessage(res.message);
      }
    };

    if (!socket.connected) {
      await sendViaHttp();
      return;
    }

    return new Promise((resolve, reject) => {
      socket.timeout(3500).emit('dm:message', payload, async (timeoutErr, ack) => {
        if (timeoutErr) {
          try {
            await sendViaHttp();
            resolve();
          } catch (httpErr) {
            reject(httpErr);
          }
          return;
        }
        if (ack && ack.error) {
          reject(new Error(ack.error));
          return;
        }
        if (ack && ack.message) {
          reconcileDirectMessage(ack.message);
        }
        resolve();
      });
    });
  }

  async function sendDirectMessageFlow(content, existingClientMsgId = null) {
    if (!state.activeDirectThread || !state.student) return;
    const threadId = state.activeDirectThread.id;
    const clientMsgId = existingClientMsgId || makeClientMsgId();

    if (!existingClientMsgId) {
      const optimisticMsg = {
        id: null,
        clientMsgId,
        threadId,
        senderId: state.student.id,
        senderName: state.student.name,
        senderUsername: state.student.username || '',
        senderHandle: getHandle(state.student),
        content,
        readAt: null,
        createdAt: Date.now(),
        _status: 'sending',
      };
      state.activeDirectThread.messages.push(optimisticMsg);
      appendDirectMessageBubble(optimisticMsg);
      scrollDmToBottom(false);
      updateDirectThreadPreviewInMemory(threadId, optimisticMsg, { incrementUnread: false });
    } else {
      const target = state.activeDirectThread.messages.find((m) => m.clientMsgId === clientMsgId);
      if (target) {
        target._status = 'sending';
        updateDirectBubbleStatusUI(target);
      }
    }

    try {
      await dispatchDirectMessage(threadId, content, clientMsgId);
    } catch (err) {
      const target = state.activeDirectThread?.messages?.find((m) => m.clientMsgId === clientMsgId);
      if (target) {
        target._status = 'failed';
        updateDirectBubbleStatusUI(target);
      }
      showToast(err.message || 'Não foi possível enviar. Toque para tentar novamente.');
    }
  }

  function scrollDmToBottom(instant = false) {
    const container = el('dm-messages');
    if (!container) return;
    if (instant) {
      container.scrollTop = container.scrollHeight;
    } else {
      container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
    }
    el('btn-dm-scroll-bottom')?.classList.add('hidden');
  }

  /* ========================================================================
     PERFIL DO ESTUDANTE & CARTEIRA DE MOEDAS
     ======================================================================== */
  async function loadProfileTab() {
    if (!state.student) return;
    try {
      const { student, transactions } = await api(
        `/students/${encodeURIComponent(state.student.id)}/transactions`
      );
      state.student = { ...state.student, ...student };
      updateStudentShellUI();

      const myHandle = getHandle(state.student);
      el('prof-avatar').textContent = getInitials(state.student.name);
      el('prof-name').textContent = state.student.name;
      el('btn-copy-my-id').textContent = `${myHandle} · copiar`;
      el('prof-internal-id').textContent = state.student.id;
      el('prof-email-grade').textContent = state.student.email
        ? `${state.student.email} · ${state.student.grade}`
        : state.student.grade;
      el('prof-coins').textContent = state.student.coins;
      el('prof-taught').textContent = state.student.sessionsTaught;
      el('prof-rating').textContent = state.student.avgRating ? `${state.student.avgRating} ★` : 'Novo';

      el('prof-edit-name').value = state.student.name || '';
      el('prof-edit-username').value = state.student.username || '';
      el('prof-edit-email').value = state.student.email || '';
      el('prof-edit-grade').value = state.student.grade || '3º Ano EM · ENEM';
      el('prof-current-pwd').value = '';
      el('prof-new-pwd').value = '';
      el('prof-username-status').className = 'field-status available';
      el('prof-username-status').textContent = `Seu @usuário atual: ${myHandle}`;

      syncSubjectButtons('#prof-teach-grid', state.student.teachSubjects);
      syncSubjectButtons('#prof-learn-grid', state.student.learnSubjects);

      const txWrap = el('transactions-list');
      txWrap.innerHTML = transactions
        .map((tx) => {
          const sign = tx.amount > 0 ? `+${tx.amount}` : `${tx.amount}`;
          const cls = tx.amount > 0 ? 'positive' : 'negative';
          return `
            <div class="tx-item">
              <div>
                <div style="font-weight: 700;">${escapeHtml(tx.description)}</div>
                <div style="font-size: 0.75rem; color: var(--aj-muted);">${formatRelativeTime(tx.createdAt)}</div>
              </div>
              <span class="tx-amount ${cls}">${sign} moeda</span>
            </div>
          `;
        })
        .join('');
    } catch (err) {
      showToast(err.message);
    }
  }

  /* ========================================================================
     AVALIAÇÃO PÓS-SESSÃO (1 A 5 ESTRELAS)
     ======================================================================== */
  function setupStarsPicker(containerId, onSelect) {
    const container = el(containerId);
    container.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-star]');
      if (!btn) return;
      const val = Number(btn.dataset.star);
      onSelect(val);
      container.querySelectorAll('[data-star]').forEach((b) => {
        b.classList.toggle('filled', Number(b.dataset.star) <= val);
      });
    });
  }

  function openRatingModal(room) {
    if (!state.student || !room) return;
    const alreadyRated = (room.ratings || []).some((r) => r.fromStudentId === state.student.id);
    if (alreadyRated) return;

    const peer = room.aprendiz.id === state.student.id ? room.tutor : room.aprendiz;
    el('rating-room-id').value = room.id;
    el('rating-subtitle').textContent = `Sala ${room.id} · Avalie ${peer.name} (${getHandle(peer)})`;
    el('rating-comment').value = '';
    state.didacticsStars = 5;
    state.connectionStars = 5;

    document
      .querySelectorAll('#stars-didactics [data-star], #stars-connection [data-star]')
      .forEach((b) => b.classList.add('filled'));

    el('modal-rating').classList.remove('hidden');
  }

  function openAskModal() {
    if (!state.student) return;
    if (state.student.coins < 1) {
      showToast('Saldo zerado! Ensine um colega no Mural para ganhar +1 moeda.');
      return;
    }
    el('modal-ask').classList.remove('hidden');
    const selectedSubj =
      document.querySelector('#ask-subject-grid .selected')?.dataset.askSubject || 'MATEMATICA';
    renderAskTopicSuggestions(selectedSubj);
    setTimeout(() => el('ask-topic').focus(), 60);
  }

  function getSelectedSubjects(gridSelector) {
    return [...document.querySelectorAll(`${gridSelector} .subject-toggle.selected`)].map(
      (b) => b.dataset.subject
    );
  }

  function syncSubjectButtons(gridSelector, activeList) {
    document.querySelectorAll(`${gridSelector} .subject-toggle`).forEach((btn) => {
      btn.classList.toggle('selected', activeList.includes(btn.dataset.subject));
    });
  }

  function renderAskTopicSuggestions(subject) {
    const list = TOPIC_SUGGESTIONS[subject] || [];
    el('ask-topic-suggestions').innerHTML = list
      .map(
        (t) => `<button type="button" class="helper-chip" data-pick-topic="${escapeHtml(t)}">${escapeHtml(t)}</button>`
      )
      .join('');
  }

  /* ========================================================================
     EVENTOS E INTERAÇÕES
     ======================================================================== */
  function bindEvents() {
    // Abas Cadastro / Login
    document.querySelectorAll('[data-auth-tab]').forEach((tab) => {
      tab.addEventListener('click', () => {
        showAuthSubForm(tab.dataset.authTab);
      });
    });

    // Mostrar / ocultar senhas
    document.querySelectorAll('[data-toggle-pwd]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = el(btn.dataset.togglePwd);
        if (!input) return;
        const showing = input.type === 'text';
        input.type = showing ? 'password' : 'text';
        btn.textContent = showing ? 'Mostrar' : 'Ocultar';
      });
    });

    // Validação em tempo real dos campos de @usuário
    const triggerRegUsernameCheck = attachUsernameAvailabilityCheck(
      'reg-username',
      'reg-username-status'
    );
    attachUsernameAvailabilityCheck('claim-username', 'claim-username-status');
    attachUsernameAvailabilityCheck('prof-edit-username', 'prof-username-status', {
      excludeSelf: true,
    });

    // Sugestão automática do @ a partir do nome durante o cadastro
    el('reg-name').addEventListener('input', (e) => {
      if (state.regUsernameTouched) return;
      const suggested = suggestHandleClient(e.target.value);
      el('reg-username').value = suggested;
      if (triggerRegUsernameCheck) triggerRegUsernameCheck();
    });

    // Seleção de disciplinas
    ['#reg-teach-grid', '#reg-learn-grid', '#prof-teach-grid', '#prof-learn-grid'].forEach((sel) => {
      document.querySelector(sel).addEventListener('click', (e) => {
        const btn = e.target.closest('.subject-toggle');
        if (btn) btn.classList.toggle('selected');
      });
    });

    // Cadastro com E-mail + @usuário + Senha
    el('form-register').addEventListener('submit', async (e) => {
      e.preventDefault();
      const submitBtn = el('btn-submit-register');
      submitBtn.disabled = true;
      try {
        const name = el('reg-name').value;
        const username = el('reg-username').value;
        const email = el('reg-email').value;
        const password = el('reg-password').value;
        const grade = el('reg-grade').value;
        const teachSubjects = getSelectedSubjects('#reg-teach-grid');
        const learnSubjects = getSelectedSubjects('#reg-learn-grid');

        const { student, token } = await api('/auth/register', {
          method: 'POST',
          body: JSON.stringify({ name, username, email, password, grade, teachSubjects, learnSubjects }),
        });

        showToast(`Bem-vindo(a), ${getHandle(student)}! +3 moedas de boas-vindas creditadas.`);
        await loginWithStudent(student, token);
      } catch (err) {
        showToast(err.message);
      } finally {
        submitBtn.disabled = false;
      }
    });

    // Login com E-mail ou @usuário + Senha
    el('form-login').addEventListener('submit', async (e) => {
      e.preventDefault();
      const submitBtn = el('btn-submit-login');
      submitBtn.disabled = true;
      try {
        const identifier = el('login-identifier').value.trim();
        const password = el('login-password').value;

        const { student, token } = await api('/auth/login', {
          method: 'POST',
          body: JSON.stringify({ identifier, password }),
        });

        showToast(`Bem-vindo(a) de volta, ${student.name} (${getHandle(student)})!`);
        await loginWithStudent(student, token);
      } catch (err) {
        if (err.code === 'LEGACY_ACCOUNT_SETUP_REQUIRED') {
          showToast('Conta antiga encontrada! Vincule seu e-mail, @usuário e senha para continuar.');
          openClaimLegacyForm(err.legacyStudent);
        } else {
          showToast(err.message);
        }
      } finally {
        submitBtn.disabled = false;
      }
    });

    // Fluxo de ativação de conta legada (ALU-XXXX)
    el('btn-show-claim-legacy').addEventListener('click', () => {
      openClaimLegacyForm(null);
    });

    el('btn-back-to-login').addEventListener('click', () => {
      showAuthSubForm('login');
    });

    el('form-claim-legacy').addEventListener('submit', async (e) => {
      e.preventDefault();
      const submitBtn = el('btn-submit-claim');
      submitBtn.disabled = true;
      try {
        const studentId = el('claim-student-id').value.trim().toUpperCase();
        const username = el('claim-username').value;
        const email = el('claim-email').value;
        const password = el('claim-password').value;

        const { student, token } = await api('/auth/claim-legacy', {
          method: 'POST',
          body: JSON.stringify({ studentId, username, email, password }),
        });

        showToast(`Conta ativada! Agora você entra com seu e-mail ou ${getHandle(student)}.`);
        await loginWithStudent(student, token);
      } catch (err) {
        showToast(err.message);
      } finally {
        submitBtn.disabled = false;
      }
    });

    // Navegação (Mobile Bottom + Desktop Sidebar)
    document.querySelectorAll('[data-nav]').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.nav));
    });

    el('brand-home').addEventListener('click', (e) => {
      e.preventDefault();
      if (state.student) switchView('mural');
    });

    el('btn-coins-header').addEventListener('click', () => {
      if (state.student) switchView('profile');
    });

    el('btn-header-id').addEventListener('click', () => {
      if (state.student) copyToClipboard(getHandle(state.student), 'Seu @usuário');
    });

    el('side-student-id').addEventListener('click', () => {
      if (state.student) copyToClipboard(getHandle(state.student), 'Seu @usuário');
    });

    el('btn-return-room').addEventListener('click', () => {
      const roomId = el('active-room-banner').dataset.roomId;
      if (roomId) openChatRoom(roomId);
    });

    // Busca em tempo real e Filtros do Mural
    el('input-search-doubts').addEventListener('input', (e) => {
      state.searchQuery = e.target.value || '';
      renderDoubts();
    });

    el('mural-filters').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-filter]');
      if (!chip) return;
      state.currentFilter = chip.dataset.filter;
      document
        .querySelectorAll('#mural-filters .filter-chip')
        .forEach((c) => c.classList.toggle('active', c === chip));
      renderDoubts();
    });

    // Cards do Mural: Ajudar / Cancelar / Conversar
    el('doubts-list').addEventListener('click', async (e) => {
      const acceptBtn = e.target.closest('[data-accept-doubt]');
      if (acceptBtn) {
        acceptBtn.disabled = true;
        try {
          const doubtId = acceptBtn.dataset.acceptDoubt;
          const { room } = await api(`/doubts/${encodeURIComponent(doubtId)}/accept`, {
            method: 'POST',
            body: JSON.stringify({ tutorId: state.student.id }),
          });
          showToast(`Sala ${room.id} iniciada! Conectado com ${room.aprendiz.name} (${getHandle(room.aprendiz)}).`);
          await openChatRoom(room.id);
        } catch (err) {
          showToast(err.message);
          acceptBtn.disabled = false;
        }
        return;
      }

      const cancelBtn = e.target.closest('[data-cancel-doubt]');
      if (cancelBtn) {
        try {
          const doubtId = cancelBtn.dataset.cancelDoubt;
          const res = await api(`/doubts/${encodeURIComponent(doubtId)}/cancel`, {
            method: 'POST',
            body: JSON.stringify({ studentId: state.student.id }),
          });
          state.student = { ...state.student, ...res.student };
          updateStudentShellUI();
          showToast('Dúvida cancelada e +1 moeda devolvida à sua carteira.');
        } catch (err) {
          showToast(err.message);
        }
        return;
      }

      const startDmBtn = e.target.closest('[data-start-dm]');
      if (startDmBtn) {
        await startDirectChatWithStudent(startDmBtn.dataset.startDm);
      }
    });

    // Rede de Estudos: Pesquisa, Filtros, Salvar e Conversar
    el('input-search-students').addEventListener('input', (e) => {
      state.networkQuery = e.target.value || '';
      clearTimeout(state.networkSearchTimer);
      state.networkSearchTimer = setTimeout(() => {
        loadDirectoryStudents();
      }, 220);
    });

    el('network-filters').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-net-filter]');
      if (!chip) return;
      state.networkFilter = chip.dataset.netFilter;
      document
        .querySelectorAll('#network-filters .filter-chip')
        .forEach((c) => c.classList.toggle('active', c === chip));
      renderNetworkStudents();
    });

    el('students-network-list').addEventListener('click', async (e) => {
      const saveBtn = e.target.closest('[data-toggle-save]');
      if (saveBtn) {
        await toggleSaveStudent(saveBtn.dataset.toggleSave);
        return;
      }
      const dmBtn = e.target.closest('[data-start-dm]');
      if (dmBtn) {
        await startDirectChatWithStudent(dmBtn.dataset.startDm);
        return;
      }
      const copyTag = e.target.closest('[data-copy-handle]');
      if (copyTag) {
        copyToClipboard(copyTag.dataset.copyHandle, '@usuário do Colega');
      }
    });

    // Conversas Diretas (Inbox, Faixa de Salvos e Janela 1-a-1)
    el('btn-chats-find-people').addEventListener('click', () => {
      switchView('network');
    });

    el('saved-contacts-strip').addEventListener('click', async (e) => {
      const pill = e.target.closest('[data-start-dm]');
      if (pill) {
        await startDirectChatWithStudent(pill.dataset.startDm);
      }
    });

    el('direct-threads-list').addEventListener('click', async (e) => {
      const goNet = e.target.closest('[data-open-network-cta]');
      if (goNet) {
        switchView('network');
        return;
      }
      const card = e.target.closest('[data-open-dm-thread]');
      if (card) {
        await openDirectThreadById(card.dataset.openDmThread);
      }
    });

    el('btn-leave-dm-view').addEventListener('click', () => {
      if (state.activeDirectThread) {
        socket.emit('dm:leave', { threadId: state.activeDirectThread.id });
      }
      switchView('chats');
    });

    el('dm-peer-id').addEventListener('click', () => {
      if (state.activeDirectThread?.peer) {
        copyToClipboard(getHandle(state.activeDirectThread.peer), '@usuário do Colega');
      }
    });

    el('btn-dm-toggle-save').addEventListener('click', async () => {
      if (state.activeDirectThread?.peer?.id) {
        await toggleSaveStudent(state.activeDirectThread.peer.id);
      }
    });

    el('btn-dm-scroll-bottom').addEventListener('click', () => scrollDmToBottom(false));
    el('dm-messages').addEventListener('scroll', () => {
      if (isNearBottom(el('dm-messages'))) {
        el('btn-dm-scroll-bottom').classList.add('hidden');
      }
    });

    el('dm-messages').addEventListener('click', (e) => {
      const retryBtn = e.target.closest('[data-retry-dm-msg]');
      if (!retryBtn || !state.activeDirectThread) return;
      const clientMsgId = retryBtn.dataset.retryDmMsg;
      const msg = state.activeDirectThread.messages.find((m) => m.clientMsgId === clientMsgId);
      if (msg) sendDirectMessageFlow(msg.content, clientMsgId);
    });

    el('dm-quick-helpers').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-dm-helper]');
      if (!chip) return;
      const input = el('input-dm-msg');
      input.value = chip.dataset.dmHelper;
      input.focus();
    });

    el('input-dm-msg').addEventListener('input', () => {
      if (!state.activeDirectThread || !state.student) return;
      socket.emit('dm:typing', {
        threadId: state.activeDirectThread.id,
        studentId: state.student.id,
        studentName: state.student.name,
        studentUsername: state.student.username || '',
        isTyping: true,
      });
      clearTimeout(state.dmTypingTimeout);
      state.dmTypingTimeout = setTimeout(() => {
        if (state.activeDirectThread && state.student) {
          socket.emit('dm:typing', {
            threadId: state.activeDirectThread.id,
            studentId: state.student.id,
            studentName: state.student.name,
            studentUsername: state.student.username || '',
            isTyping: false,
          });
        }
      }, 1400);
    });

    el('form-dm-send').addEventListener('submit', (e) => {
      e.preventDefault();
      if (!state.activeDirectThread || !state.student) return;
      const input = el('input-dm-msg');
      const content = input.value.trim();
      if (!content) return;

      input.value = '';
      input.focus();

      socket.emit('dm:typing', {
        threadId: state.activeDirectThread.id,
        studentId: state.student.id,
        studentName: state.student.name,
        studentUsername: state.student.username || '',
        isTyping: false,
      });

      sendDirectMessageFlow(content);
    });

    // Modal Pedir Ajuda
    el('btn-open-ask-modal').addEventListener('click', openAskModal);
    el('btn-sidebar-ask').addEventListener('click', openAskModal);

    el('btn-close-ask-modal').addEventListener('click', () => {
      el('modal-ask').classList.add('hidden');
    });

    el('ask-desc').addEventListener('input', (e) => {
      el('ask-desc-counter').textContent = `${e.target.value.length}/500`;
    });

    el('ask-subject-grid').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ask-subject]');
      if (!btn) return;
      document
        .querySelectorAll('#ask-subject-grid .subject-toggle')
        .forEach((b) => b.classList.toggle('selected', b === btn));
      renderAskTopicSuggestions(btn.dataset.askSubject);
    });

    el('ask-topic-suggestions').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-pick-topic]');
      if (chip) el('ask-topic').value = chip.dataset.pickTopic;
    });

    el('form-ask-doubt').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const subject =
          document.querySelector('#ask-subject-grid .selected')?.dataset.askSubject || 'MATEMATICA';
        const topic = el('ask-topic').value;
        const title = el('ask-title').value;
        const description = el('ask-desc').value;

        const res = await api('/doubts', {
          method: 'POST',
          body: JSON.stringify({
            studentId: state.student.id,
            subject,
            topic,
            title,
            description,
          }),
        });

        state.student = { ...state.student, ...res.student };
        updateStudentShellUI();
        el('form-ask-doubt').reset();
        el('ask-desc-counter').textContent = '0/500';
        el('modal-ask').classList.add('hidden');
        showToast('Dúvida publicada (-1 moeda)! Aguarde um colega aceitar.');
      } catch (err) {
        showToast(err.message);
      }
    });

    ['modal-ask', 'modal-rating'].forEach((modalId) => {
      el(modalId).addEventListener('click', (e) => {
        if (e.target === el(modalId)) {
          el(modalId).classList.add('hidden');
        }
      });
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        el('modal-ask').classList.add('hidden');
        el('modal-rating').classList.add('hidden');
      }
    });

    // Entrar por ID da Sala
    el('form-join-by-id').addEventListener('submit', async (e) => {
      e.preventDefault();
      const roomCode = el('input-room-code').value.trim().toUpperCase();
      if (!roomCode) return;
      await openChatRoom(roomCode);
    });

    el('my-rooms-list').addEventListener('click', async (e) => {
      const dmBtn = e.target.closest('[data-start-dm]');
      if (dmBtn) {
        await startDirectChatWithStudent(dmBtn.dataset.startDm);
        return;
      }
      const openBtn = e.target.closest('[data-open-room]');
      if (openBtn) {
        await openChatRoom(openBtn.dataset.openRoom);
        return;
      }
      const rateBtn = e.target.closest('[data-rate-room]');
      if (rateBtn) {
        const { room } = await api(
          `/rooms/${encodeURIComponent(rateBtn.dataset.rateRoom)}?studentId=${encodeURIComponent(state.student.id)}`
        );
        openRatingModal(room);
      }
    });

    // Sala de 15 Minutos — Controles
    el('btn-leave-room-view').addEventListener('click', () => {
      if (state.activeRoom) {
        socket.emit('room:leave', { roomId: state.activeRoom.id });
      }
      switchView('mural');
    });

    el('chat-room-id-badge').addEventListener('click', () => {
      if (state.activeRoom) {
        copyToClipboard(state.activeRoom.id, 'ID da Sala');
      }
    });

    el('btn-toggle-context').addEventListener('click', () => {
      state.contextCollapsed = !state.contextCollapsed;
      el('chat-doubt-desc').classList.toggle('hidden', state.contextCollapsed);
      el('label-toggle-context').textContent = state.contextCollapsed
        ? 'Ver detalhes'
        : 'Ocultar detalhes';
    });

    el('btn-room-scroll-bottom').addEventListener('click', () => scrollChatToBottom(false));
    el('chat-messages').addEventListener('scroll', () => {
      if (isNearBottom(el('chat-messages'))) {
        el('btn-room-scroll-bottom').classList.add('hidden');
      }
    });

    el('chat-messages').addEventListener('click', (e) => {
      const retryBtn = e.target.closest('[data-retry-room-msg]');
      if (!retryBtn || !state.activeRoom) return;
      const clientMsgId = retryBtn.dataset.retryRoomMsg;
      const msg = state.activeRoom.messages.find((m) => m.clientMsgId === clientMsgId);
      if (msg) sendRoomMessageFlow(msg.content, clientMsgId);
    });

    el('chat-quick-helpers').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-insert-helper]');
      if (!chip) return;
      const input = el('input-chat-msg');
      input.value = `${input.value}${chip.dataset.insertHelper}`;
      input.focus();
    });

    el('input-chat-msg').addEventListener('input', () => {
      if (!state.activeRoom || !state.student) return;
      socket.emit('room:typing', {
        roomId: state.activeRoom.id,
        studentId: state.student.id,
        studentName: state.student.name,
        studentUsername: state.student.username || '',
        isTyping: true,
      });
      clearTimeout(state.typingTimeout);
      state.typingTimeout = setTimeout(() => {
        if (state.activeRoom && state.student) {
          socket.emit('room:typing', {
            roomId: state.activeRoom.id,
            studentId: state.student.id,
            studentName: state.student.name,
            studentUsername: state.student.username || '',
            isTyping: false,
          });
        }
      }, 1400);
    });

    el('form-chat-send').addEventListener('submit', (e) => {
      e.preventDefault();
      if (!state.activeRoom || !state.student) return;
      const input = el('input-chat-msg');
      const content = input.value.trim();
      if (!content) return;

      input.value = '';
      input.focus();

      socket.emit('room:typing', {
        roomId: state.activeRoom.id,
        studentId: state.student.id,
        studentName: state.student.name,
        studentUsername: state.student.username || '',
        isTyping: false,
      });

      sendRoomMessageFlow(content);
    });

    // Confirmação em 2 toques para encerrar a sala
    el('btn-complete-room').addEventListener('click', async () => {
      if (!state.activeRoom || !state.student) return;

      if (!state.completeArmed) {
        state.completeArmed = true;
        el('btn-complete-room').textContent = 'Confirmar?';
        state.completeArmedTimeout = setTimeout(resetCompleteConfirmation, 3500);
        return;
      }

      resetCompleteConfirmation();
      try {
        const { room } = await api(`/rooms/${encodeURIComponent(state.activeRoom.id)}/complete`, {
          method: 'POST',
          body: JSON.stringify({ studentId: state.student.id }),
        });
        state.activeRoom = room;
        renderChatRoomState();
        await refreshStudentProfile();
        openRatingModal(room);
      } catch (err) {
        showToast(err.message);
      }
    });

    // Avaliação 1 a 5 estrelas
    setupStarsPicker('stars-didactics', (v) => {
      state.didacticsStars = v;
    });
    setupStarsPicker('stars-connection', (v) => {
      state.connectionStars = v;
    });

    el('btn-skip-rating').addEventListener('click', () => {
      el('modal-rating').classList.add('hidden');
    });

    el('form-rating').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const roomId = el('rating-room-id').value;
        await api(`/rooms/${encodeURIComponent(roomId)}/rate`, {
          method: 'POST',
          body: JSON.stringify({
            fromStudentId: state.student.id,
            didacticsStars: state.didacticsStars,
            connectionStars: state.connectionStars,
            comment: el('rating-comment').value,
          }),
        });
        el('modal-rating').classList.add('hidden');
        showToast('Avaliação registrada! Obrigado por fortalecer a comunidade.');
        refreshMyRooms();
      } catch (err) {
        showToast(err.message);
      }
    });

    // Perfil & Edição de Conta (@usuário, e-mail, nome, série, matérias e senha)
    el('btn-copy-my-id').addEventListener('click', () => {
      if (state.student) copyToClipboard(getHandle(state.student), 'Seu @usuário');
    });

    el('btn-save-profile').addEventListener('click', async () => {
      const btn = el('btn-save-profile');
      btn.disabled = true;
      try {
        const name = el('prof-edit-name').value;
        const username = el('prof-edit-username').value;
        const email = el('prof-edit-email').value;
        const grade = el('prof-edit-grade').value;
        const teachSubjects = getSelectedSubjects('#prof-teach-grid');
        const learnSubjects = getSelectedSubjects('#prof-learn-grid');
        const currentPassword = el('prof-current-pwd').value;
        const newPassword = el('prof-new-pwd').value;

        const payload = { name, username, email, grade, teachSubjects, learnSubjects };
        if (newPassword) {
          payload.currentPassword = currentPassword;
          payload.newPassword = newPassword;
        }

        const { student, token } = await api(`/students/${encodeURIComponent(state.student.id)}`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
        state.student = student;
        if (token) {
          state.authToken = token;
          localStorage.setItem(STORAGE_TOKEN_KEY, token);
        }
        el('prof-current-pwd').value = '';
        el('prof-new-pwd').value = '';
        updateStudentShellUI();
        await loadProfileTab();
        showToast('Dados do perfil salvos com sucesso!');
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
      }
    });

    el('btn-logout').addEventListener('click', () => {
      socket.emit('student:logout');
      localStorage.removeItem(STORAGE_TOKEN_KEY);
      localStorage.removeItem(STORAGE_STUDENT_KEY);
      state.authToken = '';
      state.student = null;
      state.activeRoom = null;
      state.activeDirectThread = null;
      state.savedConnections = [];
      state.directThreads = [];
      state.unreadDmTotal = 0;
      scheduleActiveChatSync();
      updateStudentShellUI();
      updateDmAndSavedBadges();
      showAuthSubForm('login');
      el('view-auth').classList.remove('hidden');
      el('view-mural').classList.add('hidden');
      el('view-network').classList.add('hidden');
      el('view-chats').classList.add('hidden');
      el('view-direct-chat').classList.add('hidden');
      el('view-rooms').classList.add('hidden');
      el('view-chat-room').classList.add('hidden');
      el('view-profile').classList.add('hidden');
    });

    // Sincronização automática ao retomar o app / aba / reconectar internet
    const handleResumeSync = () => {
      updateConnectionStatusUI();
      if (!state.student || !navigator.onLine) return;
      if (!socket.connected) {
        socket.connect();
      } else {
        socket.emit('student:identify', {
          studentId: state.student.id,
          token: state.authToken || undefined,
        });
        if (state.currentView === 'direct-chat' && state.activeDirectThread) {
          joinDirectThreadSocket(state.activeDirectThread.id);
        } else if (state.currentView === 'chat' && state.activeRoom) {
          joinRoomSocket(state.activeRoom.id);
        }
      }
      syncActiveConversationDelta();
      if (state.currentView === 'chats') refreshDirectThreads();
      if (state.currentView === 'mural') loadDoubts();
    };

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        handleResumeSync();
      }
    });

    window.addEventListener('focus', () => {
      if (state.student && (state.currentView === 'direct-chat' || state.currentView === 'chat')) {
        syncActiveConversationDelta();
      }
    });

    const syncNetworkBanner = () => {
      el('offline-banner').classList.toggle('hidden', navigator.onLine);
      updateConnectionStatusUI();
      if (navigator.onLine) handleResumeSync();
    };
    window.addEventListener('online', syncNetworkBanner);
    window.addEventListener('offline', syncNetworkBanner);
    syncNetworkBanner();

    // Instalação PWA
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
      el('btn-install-pwa').classList.remove('hidden');
    });

    el('btn-install-pwa').addEventListener('click', async () => {
      if (!state.deferredInstallPrompt) return;
      state.deferredInstallPrompt.prompt();
      await state.deferredInstallPrompt.userChoice;
      state.deferredInstallPrompt = null;
      el('btn-install-pwa').classList.add('hidden');
    });
  }

  async function bootstrap() {
    initTheme();
    bindEvents();

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }

    // 1. Retoma sessão autenticada por token assinado
    if (state.authToken) {
      try {
        const { student } = await api('/auth/me');
        await loginWithStudent(student, state.authToken);
        return;
      } catch (_) {
        state.authToken = '';
        localStorage.removeItem(STORAGE_TOKEN_KEY);
      }
    }

    // 2. Se existir uma sessão antiga só com ALU-XXXX, oferece ativação segura com e-mail e @
    const legacySavedId = localStorage.getItem(STORAGE_STUDENT_KEY);
    if (legacySavedId) {
      try {
        const { student } = await api(`/students/${encodeURIComponent(legacySavedId)}`);
        if (student) {
          showAuthSubForm('login');
          el('login-identifier').value = student.handle || student.id;
          showToast('Novo login com e-mail e @usuário! Entre com sua senha ou ative sua conta antiga.');
        }
      } catch (_) {
        localStorage.removeItem(STORAGE_STUDENT_KEY);
      }
    }

    updateStudentShellUI();
  }

  bootstrap();
})();
