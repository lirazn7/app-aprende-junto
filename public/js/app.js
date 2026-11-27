/* global io */
(() => {
  'use strict';

  const STORAGE_STUDENT_KEY = 'aj_student_id';
  const STORAGE_THEME_KEY = 'aj_theme';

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

  const state = {
    student: null,
    doubts: [],
    myRooms: [],
    currentFilter: 'ALL',
    currentView: 'mural',
    activeRoom: null,
    onlineRoomPeers: [],
    serverClockOffsetMs: 0,
    countdownInterval: null,
    typingTimeout: null,
    didacticsStars: 5,
    connectionStars: 5,
    deferredInstallPrompt: null,
  };

  const el = (id) => document.getElementById(id);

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
     TEMA CLARO / ESCURO (VARIÁVEIS CSS OFICIAIS)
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
  });

  socket.on('coin:updated', ({ coins }) => {
    if (!state.student) return;
    state.student.coins = coins;
    updateHeaderStudentUI();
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
      showToast(`Match! ${room.tutor.name} (${room.tutor.id}) aceitou sua dúvida na ${room.id}!`);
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
      ? `${studentName} (${studentId}) está digitando...`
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
      showToast(`Sala ${room.id} encerrada! Avalie seu colega.`);
      openRatingModal(room);
    }
  });

  /* ========================================================================
     NAVEGAÇÃO E ESTADO DO ALUNO
     ======================================================================== */
  function updateHeaderStudentUI() {
    if (!state.student) {
      el('btn-coins-header').classList.add('hidden');
      el('bottom-nav').classList.add('hidden');
      el('floating-ask-cta').classList.add('hidden');
      el('active-room-banner').classList.add('hidden');
      return;
    }

    el('btn-coins-header').classList.remove('hidden');
    el('header-coin-count').textContent = state.student.coins;
    el('mural-my-id').textContent = state.student.id;
    el('rooms-my-id').textContent = state.student.id;
    el('bottom-nav').classList.remove('hidden');
    updateActiveRoomBanner();
  }

  function updateActiveRoomBanner() {
    const running = state.myRooms.find((r) => r.status === 'ACTIVE');
    const showBanner = Boolean(running && state.currentView !== 'chat');
    el('active-room-banner').classList.toggle('hidden', !showBanner);
    if (running) {
      el('banner-room-label').textContent = `${running.id} em andamento · ${subjectLabel(running.subject)}`;
      el('banner-room-sub').textContent = `Aprendiz ${running.aprendiz.id} ↔ Tutor ${running.tutor.id}`;
      el('active-room-banner').dataset.roomId = running.id;
    }
  }

  function switchView(viewName) {
    state.currentView = viewName;

    el('view-auth').classList.toggle('hidden', Boolean(state.student));
    if (!state.student) return;

    el('view-mural').classList.toggle('hidden', viewName !== 'mural');
    el('view-rooms').classList.toggle('hidden', viewName !== 'rooms');
    el('view-chat-room').classList.toggle('hidden', viewName !== 'chat');
    el('view-profile').classList.toggle('hidden', viewName !== 'profile');

    el('floating-ask-cta').classList.toggle('hidden', viewName !== 'mural');

    document.querySelectorAll('.nav-item').forEach((btn) => {
      const target = btn.dataset.nav;
      btn.classList.toggle('active', target === viewName || (viewName === 'chat' && target === 'rooms'));
    });

    updateActiveRoomBanner();

    if (viewName === 'mural') loadDoubts();
    if (viewName === 'rooms') refreshMyRooms();
    if (viewName === 'profile') loadProfileTab();
  }

  async function refreshStudentProfile() {
    if (!state.student) return;
    try {
      const { student } = await api(`/students/${encodeURIComponent(state.student.id)}`);
      state.student = student;
      updateHeaderStudentUI();
    } catch (_) {
      // ignora falha temporária
    }
  }

  async function loginWithStudent(student) {
    state.student = student;
    localStorage.setItem(STORAGE_STUDENT_KEY, student.id);
    socket.emit('student:identify', { studentId: student.id });
    updateHeaderStudentUI();
    await Promise.all([loadDoubts(), refreshMyRooms()]);
    switchView('mural');
  }

  /* ========================================================================
     MURAL DE DÚVIDAS
     ======================================================================== */
  async function loadDoubts() {
    try {
      const { doubts } = await api('/doubts');
      state.doubts = doubts;
      renderDoubts();
    } catch (err) {
      showToast(err.message);
    }
  }

  function renderDoubts() {
    const container = el('doubts-list');
    if (!container || !state.student) return;

    let filtered = state.doubts;
    if (state.currentFilter === 'MATEMATICA' || state.currentFilter === 'PORTUGUES') {
      filtered = state.doubts.filter((d) => d.subject === state.currentFilter);
    } else if (state.currentFilter === 'RECOMMENDED') {
      filtered = state.doubts.filter(
        (d) => state.student.teachSubjects.includes(d.subject) && d.studentId !== state.student.id
      );
    }

    if (filtered.length === 0) {
      container.innerHTML = `
        <div class="card" style="text-align: center; padding: 28px 18px;">
          <strong style="display: block; margin-bottom: 6px;">Nenhuma dúvida aberta neste filtro</strong>
          <span class="section-subtitle">Publique sua dúvida de Português ou Matemática abaixo ou troque o filtro acima.</span>
        </div>
      `;
      return;
    }

    container.innerHTML = filtered
      .map((d) => {
        const isMine = d.studentId === state.student.id;
        const pillClass = d.subject === 'PORTUGUES' ? 'subject-pill portugues' : 'subject-pill';
        const ratingBadge = d.studentRating ? ` · ★ ${d.studentRating}` : '';

        const actionBtn = isMine
          ? `<button type="button" class="btn btn-secondary btn-sm" data-cancel-doubt="${escapeHtml(d.id)}">Cancelar (+1 moeda)</button>`
          : `<button type="button" class="btn btn-action btn-sm" data-accept-doubt="${escapeHtml(d.id)}">Ajudar</button>`;

        return `
          <article class="doubt-card">
            <div class="doubt-card-top">
              <div>
                <h3 class="doubt-title">${escapeHtml(d.title)}</h3>
                <div class="doubt-meta">
                  <span class="${pillClass}">${subjectLabel(d.subject)}</span>
                  <span>· ${escapeHtml(d.topic)}</span>
                  <span>· ${formatRelativeTime(d.createdAt)}</span>
                </div>
              </div>
              ${actionBtn}
            </div>

            <p class="doubt-desc">${escapeHtml(d.description)}</p>

            <div class="doubt-footer">
              <div class="doubt-meta">
                <strong>${escapeHtml(d.studentName)}</strong>
                <span class="id-tag">${escapeHtml(d.studentId)}</span>
                <span>${escapeHtml(d.studentGrade)}${ratingBadge}</span>
              </div>
            </div>
          </article>
        `;
      })
      .join('');
  }

  /* ========================================================================
     SALAS DE ESTUDO (LISTAGEM + ENTRADA POR ID DA SALA + CHAT AO VIVO 15M)
     ======================================================================== */
  async function refreshMyRooms() {
    if (!state.student) return;
    try {
      const { rooms } = await api(`/students/${encodeURIComponent(state.student.id)}/rooms`);
      state.myRooms = rooms;
      updateActiveRoomBanner();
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
        <div class="card" style="text-align: center;">
          <p class="section-subtitle">Você ainda não entrou em nenhuma sala. Clique em <strong>Ajudar</strong> no Mural ou publique uma dúvida!</p>
        </div>
      `;
      return;
    }

    list.innerHTML = state.myRooms
      .map((r) => {
        const isLive = r.status === 'ACTIVE';
        const statusBadge = isLive
          ? `<span class="subject-pill">Ao vivo · 15 min</span>`
          : `<span class="id-tag">Concluída</span>`;

        const rateBtn =
          !isLive && !r.alreadyRated
            ? `<button type="button" class="btn btn-secondary btn-sm" data-rate-room="${escapeHtml(r.id)}">Avaliar ★</button>`
            : '';

        return `
          <article class="doubt-card">
            <div class="doubt-card-top">
              <div>
                <div style="display: flex; align-items: center; gap: 6px; margin-bottom: 4px;">
                  <strong class="id-tag">${escapeHtml(r.id)}</strong>
                  ${statusBadge}
                  <span class="subject-pill ${r.subject === 'PORTUGUES' ? 'portugues' : ''}">${subjectLabel(r.subject)}</span>
                </div>
                <h3 class="doubt-title">${escapeHtml(r.title)}</h3>
              </div>
              <div style="display: flex; gap: 6px;">
                ${rateBtn}
                <button type="button" class="btn ${isLive ? 'btn-primary' : 'btn-secondary'} btn-sm" data-open-room="${escapeHtml(r.id)}">
                  ${isLive ? 'Abrir Chat' : 'Histórico'}
                </button>
              </div>
            </div>
            <div class="doubt-meta">
              <span>Aprendiz: <strong>${escapeHtml(r.aprendiz.name)}</strong> (${escapeHtml(r.aprendiz.id)})</span>
              <span>·</span>
              <span>Tutor: <strong>${escapeHtml(r.tutor.name)}</strong> (${escapeHtml(r.tutor.id)})</span>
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
    const tick = () => {
      if (!state.activeRoom) return;
      if (state.activeRoom.status !== 'ACTIVE') {
        timerEl.textContent = 'Encerrada';
        timerEl.classList.remove('urgent');
        clearInterval(state.countdownInterval);
        return;
      }

      const nowServer = Date.now() + state.serverClockOffsetMs;
      const remainingSec = Math.max(0, Math.ceil((state.activeRoom.expiresAt - nowServer) / 1000));
      const mm = String(Math.floor(remainingSec / 60)).padStart(2, '0');
      const ss = String(remainingSec % 60).padStart(2, '0');
      timerEl.textContent = `${mm}:${ss}`;
      timerEl.classList.toggle('urgent', remainingSec <= 120);
    };

    tick();
    state.countdownInterval = setInterval(tick, 1000);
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
    el('chat-typing').textContent = '';

    const isCompleted = room.status !== 'ACTIVE';
    el('btn-complete-room').classList.toggle('hidden', isCompleted);
    el('input-chat-msg').disabled = isCompleted;
    el('btn-send-msg').disabled = isCompleted;
    el('input-chat-msg').placeholder = isCompleted
      ? 'Sessão de 15 minutos encerrada.'
      : `Mensagem como ${state.student.id}...`;

    // Helpers rápidos da matéria
    const helpers = CHAT_HELPERS[room.subject] || [];
    const helpersWrap = el('chat-quick-helpers');
    helpersWrap.classList.toggle('hidden', isCompleted);
    helpersWrap.innerHTML = helpers
      .map(
        (h) => `<button type="button" class="helper-chip" data-insert-helper="${escapeHtml(h)}">${escapeHtml(h)}</button>`
      )
      .join('');

    // Renderiza histórico de mensagens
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
     PERFIL & EXTRATO DE MOEDAS
     ======================================================================== */
  async function loadProfileTab() {
    if (!state.student) return;
    try {
      const { student, transactions } = await api(
        `/students/${encodeURIComponent(state.student.id)}/transactions`
      );
      state.student = student;
      updateHeaderStudentUI();

      el('prof-name').textContent = student.name;
      el('prof-grade').textContent = student.grade;
      el('btn-copy-my-id').textContent = `${student.id} (copiar)`;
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

  /* ========================================================================
     HELPERS DE INTERAÇÃO E FORMULÁRIOS
     ======================================================================== */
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

  function bindEvents() {
    // Alternância Cadastro / Login por ID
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

    // Seleção de matérias nos grids
    ['#reg-teach-grid', '#reg-learn-grid', '#prof-teach-grid', '#prof-learn-grid'].forEach((sel) => {
      const wrap = document.querySelector(sel);
      wrap.addEventListener('click', (e) => {
        const btn = e.target.closest('.subject-toggle');
        if (btn) btn.classList.toggle('selected');
      });
    });

    // Cadastro de novo aluno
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

        showToast(`Bem-vindo(a)! Seu ID de Aluno é ${student.id} (+3 moedas bônus).`);
        await loginWithStudent(student);
      } catch (err) {
        showToast(err.message);
      }
    });

    // Login por ID de Aluno
    el('form-login').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const id = el('login-student-id').value.trim().toUpperCase();
        const { student } = await api(`/students/${encodeURIComponent(id)}`);
        showToast(`Conectado como ${student.name} (${student.id}).`);
        await loginWithStudent(student);
      } catch (err) {
        showToast(err.message);
      }
    });

    // Botões rápidos de contas demo
    document.querySelectorAll('[data-demo-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        el('login-student-id').value = btn.dataset.demoId;
        el('form-login').requestSubmit();
      });
    });

    // Navegação inferior + topo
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

    el('btn-return-room').addEventListener('click', () => {
      const roomId = el('active-room-banner').dataset.roomId;
      if (roomId) openChatRoom(roomId);
    });

    // Filtros do Mural
    el('mural-filters').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-filter]');
      if (!chip) return;
      state.currentFilter = chip.dataset.filter;
      document.querySelectorAll('#mural-filters .filter-chip').forEach((c) =>
        c.classList.toggle('active', c === chip)
      );
      renderDoubts();
    });

    // Ações nos cards do Mural (Ajudar / Cancelar)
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
          showToast(`Sala ${room.id} criada! Você está conectado com ${room.aprendiz.id}.`);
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
          updateHeaderStudentUI();
          showToast('Dúvida cancelada e +1 moeda estornada ao seu saldo.');
        } catch (err) {
          showToast(err.message);
        }
      }
    });

    // Modal Pedir Ajuda (-1 moeda)
    el('btn-open-ask-modal').addEventListener('click', () => {
      if (state.student.coins < 1) {
        showToast('Você está com 0 moedas! Ajude um colega no Mural para ganhar +1 moeda.');
        return;
      }
      el('modal-ask').classList.remove('hidden');
      const selectedSubj = document.querySelector('#ask-subject-grid .selected')?.dataset.askSubject || 'MATEMATICA';
      renderAskTopicSuggestions(selectedSubj);
    });

    el('btn-close-ask-modal').addEventListener('click', () => {
      el('modal-ask').classList.add('hidden');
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
        const subject = document.querySelector('#ask-subject-grid .selected')?.dataset.askSubject || 'MATEMATICA';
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
        updateHeaderStudentUI();
        el('form-ask-doubt').reset();
        el('modal-ask').classList.add('hidden');
        showToast('Dúvida publicada no Mural (-1 moeda)! Aguarde um colega aceitar.');
      } catch (err) {
        showToast(err.message);
      }
    });

    // Entrar por ID da Sala (SALA-XXXX)
    el('form-join-by-id').addEventListener('submit', async (e) => {
      e.preventDefault();
      const roomCode = el('input-room-code').value.trim().toUpperCase();
      if (!roomCode) return;
      await openChatRoom(roomCode);
    });

    el('my-rooms-list').addEventListener('click', async (e) => {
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

    // Controles dentro da Sala de Chat ao Vivo
    el('btn-leave-room-view').addEventListener('click', () => {
      if (state.activeRoom) {
        socket.emit('room:leave', { roomId: state.activeRoom.id });
      }
      switchView('mural');
    });

    el('chat-room-id-badge').addEventListener('click', () => {
      if (!state.activeRoom) return;
      navigator.clipboard?.writeText(state.activeRoom.id);
      showToast(`ID da Sala copiado: ${state.activeRoom.id}`);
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
          if (ack && ack.error) {
            showToast(ack.error);
          }
        }
      );
    });

    el('btn-complete-room').addEventListener('click', async () => {
      if (!state.activeRoom || !state.student) return;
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

    // Avaliação 1-5 estrelas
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
        showToast('Obrigado pela avaliação! Isso fortalece a comunidade.');
        refreshMyRooms();
      } catch (err) {
        showToast(err.message);
      }
    });

    // Perfil e troca de aluno
    el('btn-copy-my-id').addEventListener('click', () => {
      if (!state.student) return;
      navigator.clipboard?.writeText(state.student.id);
      showToast(`Seu ID de Aluno foi copiado: ${state.student.id}`);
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
        showToast('Matérias atualizadas com sucesso!');
      } catch (err) {
        showToast(err.message);
      }
    });

    el('btn-logout').addEventListener('click', () => {
      localStorage.removeItem(STORAGE_STUDENT_KEY);
      state.student = null;
      state.activeRoom = null;
      updateHeaderStudentUI();
      el('view-auth').classList.remove('hidden');
      el('view-mural').classList.add('hidden');
      el('view-rooms').classList.add('hidden');
      el('view-chat-room').classList.add('hidden');
      el('view-profile').classList.add('hidden');
    });

    // Conectividade de rede (PWA mobile)
    const syncNetworkBanner = () => {
      el('offline-banner').classList.toggle('hidden', navigator.onLine);
    };
    window.addEventListener('online', syncNetworkBanner);
    window.addEventListener('offline', syncNetworkBanner);
    syncNetworkBanner();

    // Prompt nativo de instalação PWA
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
    updateHeaderStudentUI();
  }

  bootstrap();
})();
