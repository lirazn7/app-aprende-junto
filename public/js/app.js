/* global io */
(() => {
  'use strict';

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
  };

  const el = (id) => document.getElementById(id);

  function getInitials(name) {
    const parts = String(name || 'AJ')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (parts.length === 0) return 'AJ';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
  }

  function showToast(message) {
    const container = el('toast-container');
    const item = document.createElement('div');
    item.className = 'toast';
    item.textContent = message;
    container.appendChild(item);
    setTimeout(() => {
      item.remove();
    }, 3600);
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

  async function api(path, options = {}) {
    const res = await fetch(`/api${path}`, {
      headers: { 'Content-Type': 'application/json' },
      ...options,
    });
    const data = await res.json().catch(() => ({}));
    if (data.serverTime) {
      state.serverClockOffsetMs = data.serverTime - Date.now();
    }
    if (!res.ok) {
      throw new Error(data.error || 'Falha na comunicação com o servidor.');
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
     SOCKET.IO EM TEMPO REAL
     ======================================================================== */
  const socket = io({ autoConnect: true });

  socket.on('connect', () => {
    if (state.student) {
      socket.emit('student:identify', { studentId: state.student.id });
    }
    if (state.activeRoom && state.currentView === 'chat') {
      joinRoomSocket(state.activeRoom.id);
    }
    if (state.activeDirectThread && state.currentView === 'direct-chat') {
      joinDirectThreadSocket(state.activeDirectThread.id);
    }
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
      showToast(`Match! ${room.tutor.name} (${room.tutor.id}) entrou na sala ${room.id}!`);
    }
    openChatRoom(room.id);
  });

  socket.on('room:presence', ({ roomId, onlineStudentIds }) => {
    if (!state.activeRoom || state.activeRoom.id !== roomId) return;
    state.onlineRoomPeers = onlineStudentIds || [];
    updateRoomPresenceDots();
  });

  socket.on('room:new_message', (msg) => {
    if (!state.activeRoom || state.activeRoom.id !== msg.roomId) return;
    const already = state.activeRoom.messages.some((m) => m.id === msg.id);
    if (!already) {
      state.activeRoom.messages.push(msg);
      appendMessageBubble(msg);
      scrollChatToBottom();
    }
  });

  socket.on('room:typing', ({ roomId, studentId, studentName, isTyping }) => {
    if (!state.activeRoom || state.activeRoom.id !== roomId) return;
    if (!state.student || studentId === state.student.id) return;
    el('chat-typing').textContent = isTyping
      ? `${studentName} (${studentId}) está escrevendo...`
      : '';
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

  socket.on('dm:new_message', (msg) => {
    if (!state.activeDirectThread || state.activeDirectThread.id !== msg.threadId) return;
    const exists = state.activeDirectThread.messages.some((m) => m.id === msg.id);
    if (!exists) {
      state.activeDirectThread.messages.push(msg);
      appendDirectMessageBubble(msg);
      scrollDmToBottom();
    }
    // Se a conversa está aberta na tela, marca como lida no servidor silenciosamente
    if (state.currentView === 'direct-chat' && state.student && msg.senderId !== state.student.id) {
      api(
        `/chats/${encodeURIComponent(msg.threadId)}?studentId=${encodeURIComponent(state.student.id)}`
      )
        .then(() => refreshDirectThreads())
        .catch(() => {});
    }
  });

  socket.on('dm:typing', ({ threadId, studentId, studentName, isTyping }) => {
    if (!state.activeDirectThread || state.activeDirectThread.id !== threadId) return;
    if (!state.student || studentId === state.student.id) return;
    el('dm-typing').textContent = isTyping
      ? `${studentName} (${studentId}) está escrevendo...`
      : '';
  });

  socket.on('dm:inbox_updated', ({ threadId, message }) => {
    if (!state.student) return;
    refreshDirectThreads();
    const isIncoming = message && message.senderId !== state.student.id;
    const isViewingSameThread =
      state.currentView === 'direct-chat' &&
      state.activeDirectThread &&
      state.activeDirectThread.id === threadId;
    if (isIncoming && !isViewingSameThread) {
      showToast(`Nova mensagem de ${message.senderName}: "${message.content.slice(0, 48)}"`);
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

    el('header-coin-count').textContent = state.student.coins;
    el('header-student-id').textContent = state.student.id;
    el('rooms-my-id').textContent = state.student.id;

    // Sidebar Desktop
    el('side-avatar').textContent = getInitials(state.student.name);
    el('side-name').textContent = state.student.name;
    el('side-grade').textContent = state.student.grade;
    el('side-student-id').textContent = state.student.id;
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
      el('banner-room-sub').textContent = `Aprendiz ${running.aprendiz.id} ↔ Tutor ${running.tutor.id}`;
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
    if (!state.student) return;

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
      state.student = student;
      updateStudentShellUI();
    } catch (_) {
      // silencioso
    }
  }

  async function loginWithStudent(student) {
    state.student = student;
    localStorage.setItem(STORAGE_STUDENT_KEY, student.id);
    socket.emit('student:identify', { studentId: student.id });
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

    const q = state.searchQuery.trim().toLowerCase();
    if (q) {
      filtered = filtered.filter(
        (d) =>
          d.title.toLowerCase().includes(q) ||
          d.topic.toLowerCase().includes(q) ||
          d.description.toLowerCase().includes(q) ||
          d.studentName.toLowerCase().includes(q) ||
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
        const isRecommended =
          !isMine && state.student.teachSubjects.includes(d.subject);
        const pillClass = d.subject === 'PORTUGUES' ? 'subject-pill portugues' : 'subject-pill';
        const ratingBadge = d.studentRating ? ` · ★ ${d.studentRating}` : '';
        const initials = getInitials(d.studentName);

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
                    <span class="id-tag">${escapeHtml(d.studentId)}</span>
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
                <span>Aprendiz: <strong>${escapeHtml(r.aprendiz.name)}</strong> (${escapeHtml(r.aprendiz.id)})</span>
                <span>Tutor: <strong>${escapeHtml(r.tutor.name)}</strong> (${escapeHtml(r.tutor.id)})</span>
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
    if (!state.student) return;
    socket.emit('room:join', { roomId, studentId: state.student.id }, (resp) => {
      if (resp && resp.ok) {
        state.onlineRoomPeers = resp.onlineStudentIds || [];
        if (resp.serverTime) {
          state.serverClockOffsetMs = resp.serverTime - Date.now();
        }
        updateRoomPresenceDots();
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
    el('chat-aprendiz-id').textContent = room.aprendiz.id;
    el('chat-tutor-name').textContent = room.tutor.name;
    el('chat-tutor-id').textContent = room.tutor.id;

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
      : `Escreva como ${state.student.name} (${state.student.id})...`;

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
    for (const msg of room.messages) {
      appendMessageBubble(msg);
    }
    scrollChatToBottom();
    updateRoomPresenceDots();
    startRoomCountdown();
  }

  function appendMessageBubble(msg) {
    const container = el('chat-messages');
    const row = document.createElement('div');

    if (msg.senderRole === 'SYSTEM') {
      row.className = 'msg-row system';
      row.innerHTML = `<div class="msg-bubble">${escapeHtml(msg.content)}</div>`;
    } else {
      const isMine = state.student && msg.senderId === state.student.id;
      row.className = `msg-row ${isMine ? 'mine' : 'theirs'}`;
      const roleLabel = msg.senderRole === 'TUTOR' ? 'Tutor' : 'Aprendiz';
      row.innerHTML = `
        <div class="msg-bubble">${escapeHtml(msg.content)}</div>
        <span class="msg-meta">${escapeHtml(msg.senderName)} (${escapeHtml(msg.senderId)} · ${roleLabel}) · ${formatClockTime(msg.createdAt)}</span>
      `;
    }
    container.appendChild(row);
  }

  function scrollChatToBottom() {
    const container = el('chat-messages');
    container.scrollTop = container.scrollHeight;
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
        showToast(`${target?.name || cleanTarget} salvo(a) na sua Rede de Estudos!`);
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
                : 'Tente buscar por outro nome, código ALU-XXXX ou alterne os filtros de matéria acima.'
            }
          </span>
        </div>
      `;
      return;
    }

    container.innerHTML = filtered
      .map((st) => {
        const initials = getInitials(st.name);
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
                    <span class="id-tag" data-copy-id="${escapeHtml(st.id)}" style="cursor: pointer;" title="Copiar ID">${escapeHtml(st.id)}</span>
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
     CONVERSAS DIRETAS (HISTÓRICO DE PESSOAS + CHAT DIRETO 1-A-1)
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
        const subjSummary =
          st.teachSubjects && st.teachSubjects.length > 0
            ? `Tutor · ${st.teachSubjects.map(subjectLabel).join(' / ')}`
            : st.grade;
        return `
          <button type="button" class="saved-contact-pill" data-start-dm="${escapeHtml(st.id)}">
            <span class="avatar-presence-wrap">
              <span class="avatar avatar-sm">${escapeHtml(initials)}</span>
              <span class="presence-dot ${st.isOnline ? 'online' : ''}"></span>
            </span>
            <span style="min-width: 0;">
              <strong style="display: block; font-size: 0.84rem; line-height: 1.2;">${escapeHtml(st.name)}</strong>
              <span style="display: block; font-size: 0.71rem; color: var(--aj-muted);">${escapeHtml(subjSummary)}</span>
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
            Pesquise alunos e tutores na <strong>Rede de Estudos</strong> para salvar contatos e conversar sobre as matérias!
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
        const peer = t.peer || { id: 'ALU-0000', name: 'Estudante', grade: '', teachSubjects: [] };
        const initials = getInitials(peer.name);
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
                    <span class="id-tag">${escapeHtml(peer.id)}</span>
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

  function joinDirectThreadSocket(threadId) {
    if (!state.student || !threadId) return;
    socket.emit('dm:join', { threadId, studentId: state.student.id }, (resp) => {
      if (resp && resp.ok && resp.thread?.peer) {
        el('dm-peer-dot').classList.toggle('online', Boolean(resp.thread.peer.isOnline));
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
    el('dm-peer-avatar').textContent = getInitials(peer.name);
    el('dm-peer-name').textContent = peer.name;
    el('dm-peer-id').textContent = peer.id;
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
    if (!thread.messages || thread.messages.length === 0) {
      const emptyRow = document.createElement('div');
      emptyRow.className = 'msg-row system';
      emptyRow.innerHTML = `<div class="msg-bubble">Inicie sua conversa de estudos com ${escapeHtml(peer.name)} (${escapeHtml(peer.id)}).</div>`;
      msgContainer.appendChild(emptyRow);
    } else {
      for (const m of thread.messages) {
        appendDirectMessageBubble(m);
      }
    }
    scrollDmToBottom();
  }

  function appendDirectMessageBubble(msg) {
    const container = el('dm-messages');
    // Remove o aviso inicial vazio se existir
    const systemHint = container.querySelector('.msg-row.system');
    if (systemHint && state.activeDirectThread?.messages?.length === 1) {
      systemHint.remove();
    }

    const isMine = state.student && msg.senderId === state.student.id;
    const row = document.createElement('div');
    row.className = `msg-row ${isMine ? 'mine' : 'theirs'}`;
    row.innerHTML = `
      <div class="msg-bubble">${escapeHtml(msg.content)}</div>
      <span class="msg-meta">${escapeHtml(msg.senderName)} (${escapeHtml(msg.senderId)}) · ${formatClockTime(msg.createdAt)}</span>
    `;
    container.appendChild(row);
  }

  function scrollDmToBottom() {
    const container = el('dm-messages');
    container.scrollTop = container.scrollHeight;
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
      state.student = student;
      updateStudentShellUI();

      el('prof-avatar').textContent = getInitials(student.name);
      el('prof-name').textContent = student.name;
      el('prof-grade').textContent = student.grade;
      el('btn-copy-my-id').textContent = `${student.id} · copiar`;
      el('prof-coins').textContent = student.coins;
      el('prof-taught').textContent = student.sessionsTaught;
      el('prof-rating').textContent = student.avgRating ? `${student.avgRating} ★` : 'Novo';

      syncSubjectButtons('#prof-teach-grid', student.teachSubjects);
      syncSubjectButtons('#prof-learn-grid', student.learnSubjects);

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
    const alreadyRated = (room.ratings || []).some(
      (r) => r.fromStudentId === state.student.id
    );
    if (alreadyRated) return;

    const peer = room.aprendiz.id === state.student.id ? room.tutor : room.aprendiz;
    el('rating-room-id').value = room.id;
    el('rating-subtitle').textContent = `Sala ${room.id} · Avalie ${peer.name} (${peer.id})`;
    el('rating-comment').value = '';
    state.didacticsStars = 5;
    state.connectionStars = 5;

    document.querySelectorAll('#stars-didactics [data-star], #stars-connection [data-star]').forEach((b) => {
      b.classList.add('filled');
    });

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
        const mode = tab.dataset.authTab;
        document.querySelectorAll('[data-auth-tab]').forEach((t) =>
          t.classList.toggle('active', t === tab)
        );
        el('form-register').classList.toggle('hidden', mode !== 'register');
        el('form-login').classList.toggle('hidden', mode !== 'login');
      });
    });

    // Seleção de disciplinas
    ['#reg-teach-grid', '#reg-learn-grid', '#prof-teach-grid', '#prof-learn-grid'].forEach((sel) => {
      document.querySelector(sel).addEventListener('click', (e) => {
        const btn = e.target.closest('.subject-toggle');
        if (btn) btn.classList.toggle('selected');
      });
    });

    // Cadastro
    el('form-register').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const name = el('reg-name').value;
        const grade = el('reg-grade').value;
        const teachSubjects = getSelectedSubjects('#reg-teach-grid');
        const learnSubjects = getSelectedSubjects('#reg-learn-grid');

        const { student } = await api('/students', {
          method: 'POST',
          body: JSON.stringify({ name, grade, teachSubjects, learnSubjects }),
        });

        showToast(`Conta criada! Seu ID é ${student.id} (+3 moedas de boas-vindas).`);
        await loginWithStudent(student);
      } catch (err) {
        showToast(err.message);
      }
    });

    // Login com ID
    el('form-login').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const id = el('login-student-id').value.trim().toUpperCase();
        const { student } = await api(`/students/${encodeURIComponent(id)}`);
        showToast(`Bem-vindo(a) de volta, ${student.name} (${student.id})!`);
        await loginWithStudent(student);
      } catch (err) {
        showToast(err.message);
      }
    });

    // Contas de demonstração
    document.querySelectorAll('[data-demo-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        el('login-student-id').value = btn.dataset.demoId;
        el('form-login').requestSubmit();
      });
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
      if (state.student) copyToClipboard(state.student.id, 'ID de Aluno');
    });

    el('side-student-id').addEventListener('click', () => {
      if (state.student) copyToClipboard(state.student.id, 'ID de Aluno');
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
      document.querySelectorAll('#mural-filters .filter-chip').forEach((c) =>
        c.classList.toggle('active', c === chip)
      );
      renderDoubts();
    });

    // Cards do Mural: Ajudar / Cancelar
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
          showToast(`Sala ${room.id} iniciada! Conectado com ${room.aprendiz.name}.`);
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
          state.student = res.student;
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
      document.querySelectorAll('#network-filters .filter-chip').forEach((c) =>
        c.classList.toggle('active', c === chip)
      );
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
      const copyTag = e.target.closest('[data-copy-id]');
      if (copyTag) {
        copyToClipboard(copyTag.dataset.copyId, 'ID do Colega');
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
      if (state.activeDirectThread?.peer?.id) {
        copyToClipboard(state.activeDirectThread.peer.id, 'ID do Colega');
      }
    });

    el('btn-dm-toggle-save').addEventListener('click', async () => {
      if (state.activeDirectThread?.peer?.id) {
        await toggleSaveStudent(state.activeDirectThread.peer.id);
      }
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
        isTyping: true,
      });
      clearTimeout(state.dmTypingTimeout);
      state.dmTypingTimeout = setTimeout(() => {
        if (state.activeDirectThread && state.student) {
          socket.emit('dm:typing', {
            threadId: state.activeDirectThread.id,
            studentId: state.student.id,
            studentName: state.student.name,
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
      socket.emit('dm:typing', {
        threadId: state.activeDirectThread.id,
        studentId: state.student.id,
        studentName: state.student.name,
        isTyping: false,
      });

      socket.emit(
        'dm:message',
        {
          threadId: state.activeDirectThread.id,
          studentId: state.student.id,
          content,
        },
        (ack) => {
          if (ack && ack.error) showToast(ack.error);
        }
      );
    });

    // Modal Pedir Ajuda (Botão Mobile + Botão Sidebar Desktop)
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
      document.querySelectorAll('#ask-subject-grid .subject-toggle').forEach((b) =>
        b.classList.toggle('selected', b === btn)
      );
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

        state.student = res.student;
        updateStudentShellUI();
        el('form-ask-doubt').reset();
        el('ask-desc-counter').textContent = '0/500';
        el('modal-ask').classList.add('hidden');
        showToast('Dúvida publicada (-1 moeda)! Aguarde um colega aceitar.');
      } catch (err) {
        showToast(err.message);
      }
    });

    // Fechar modais ao clicar no fundo escuro ou pressionar ESC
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
        isTyping: true,
      });
      clearTimeout(state.typingTimeout);
      state.typingTimeout = setTimeout(() => {
        if (state.activeRoom && state.student) {
          socket.emit('room:typing', {
            roomId: state.activeRoom.id,
            studentId: state.student.id,
            studentName: state.student.name,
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
      socket.emit('room:typing', {
        roomId: state.activeRoom.id,
        studentId: state.student.id,
        studentName: state.student.name,
        isTyping: false,
      });

      socket.emit(
        'room:message',
        { roomId: state.activeRoom.id, studentId: state.student.id, content },
        (ack) => {
          if (ack && ack.error) showToast(ack.error);
        }
      );
    });

    // Confirmação em 2 toques para evitar encerrar a sala por acidente no celular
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

    // Perfil
    el('btn-copy-my-id').addEventListener('click', () => {
      if (state.student) copyToClipboard(state.student.id, 'Seu ID de Aluno');
    });

    el('btn-save-profile').addEventListener('click', async () => {
      try {
        const teachSubjects = getSelectedSubjects('#prof-teach-grid');
        const learnSubjects = getSelectedSubjects('#prof-learn-grid');
        const { student } = await api(`/students/${encodeURIComponent(state.student.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ teachSubjects, learnSubjects }),
        });
        state.student = student;
        updateStudentShellUI();
        showToast('Preferências de matérias salvas!');
      } catch (err) {
        showToast(err.message);
      }
    });

    el('btn-logout').addEventListener('click', () => {
      localStorage.removeItem(STORAGE_STUDENT_KEY);
      state.student = null;
      state.activeRoom = null;
      state.activeDirectThread = null;
      state.savedConnections = [];
      state.directThreads = [];
      state.unreadDmTotal = 0;
      updateStudentShellUI();
      updateDmAndSavedBadges();
      el('view-auth').classList.remove('hidden');
      el('view-mural').classList.add('hidden');
      el('view-network').classList.add('hidden');
      el('view-chats').classList.add('hidden');
      el('view-direct-chat').classList.add('hidden');
      el('view-rooms').classList.add('hidden');
      el('view-chat-room').classList.add('hidden');
      el('view-profile').classList.add('hidden');
    });

    // Rede offline / online
    const syncNetworkBanner = () => {
      el('offline-banner').classList.toggle('hidden', navigator.onLine);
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

    const savedId = localStorage.getItem(STORAGE_STUDENT_KEY);
    if (savedId) {
      try {
        const { student } = await api(`/students/${encodeURIComponent(savedId)}`);
        await loginWithStudent(student);
        return;
      } catch (_) {
        localStorage.removeItem(STORAGE_STUDENT_KEY);
      }
    }
    updateStudentShellUI();
  }

  bootstrap();
})();
