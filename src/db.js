const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const VALID_SUBJECTS = ['PORTUGUES', 'MATEMATICA'];
const WELCOME_BONUS_COINS = 3;
const ROOM_DURATION_SECONDS = 15 * 60; // 15 minutos

const tursoUrl = (process.env.TURSO_DATABASE_URL || '').trim();
const tursoAuthToken = (process.env.TURSO_AUTH_TOKEN || '').trim();
const isTurso = Boolean(tursoUrl && process.env.DB_PATH !== ':memory:');
const DB_DRIVER = isTurso ? 'turso' : 'local-sqlite';

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS students (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    grade TEXT NOT NULL,
    coins INTEGER NOT NULL DEFAULT 3 CHECK (coins >= 0),
    teach_subjects TEXT NOT NULL DEFAULT '[]',
    learn_subjects TEXT NOT NULL DEFAULT '[]',
    rating_sum INTEGER NOT NULL DEFAULT 0,
    rating_count INTEGER NOT NULL DEFAULT 0,
    sessions_taught INTEGER NOT NULL DEFAULT 0,
    sessions_learned INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS doubts (
    id TEXT PRIMARY KEY,
    student_id TEXT NOT NULL,
    subject TEXT NOT NULL CHECK (subject IN ('PORTUGUES', 'MATEMATICA')),
    topic TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'IN_PROGRESS', 'RESOLVED', 'CANCELLED')),
    room_id TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (student_id) REFERENCES students(id)
  );

  CREATE TABLE IF NOT EXISTS study_rooms (
    id TEXT PRIMARY KEY,
    doubt_id TEXT NOT NULL UNIQUE,
    aprendiz_id TEXT NOT NULL,
    tutor_id TEXT NOT NULL,
    subject TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'COMPLETED')),
    coin_rewarded INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    ended_at INTEGER,
    ended_reason TEXT,
    FOREIGN KEY (doubt_id) REFERENCES doubts(id),
    FOREIGN KEY (aprendiz_id) REFERENCES students(id),
    FOREIGN KEY (tutor_id) REFERENCES students(id)
  );

  CREATE TABLE IF NOT EXISTS room_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL,
    sender_id TEXT NOT NULL,
    sender_name TEXT NOT NULL,
    sender_role TEXT NOT NULL CHECK (sender_role IN ('APRENDIZ', 'TUTOR', 'SYSTEM')),
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (room_id) REFERENCES study_rooms(id)
  );

  CREATE TABLE IF NOT EXISTS ratings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL,
    from_student_id TEXT NOT NULL,
    to_student_id TEXT NOT NULL,
    didactics_stars INTEGER NOT NULL CHECK (didactics_stars BETWEEN 1 AND 5),
    connection_stars INTEGER NOT NULL CHECK (connection_stars BETWEEN 1 AND 5),
    comment TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    UNIQUE(room_id, from_student_id),
    FOREIGN KEY (room_id) REFERENCES study_rooms(id)
  );

  CREATE TABLE IF NOT EXISTS coin_transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id TEXT NOT NULL,
    amount INTEGER NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('WELCOME_BONUS', 'DOUBT_POST', 'DOUBT_REFUND', 'TUTORING_REWARD')),
    reference_id TEXT,
    description TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (student_id) REFERENCES students(id)
  );

  CREATE INDEX IF NOT EXISTS idx_doubts_status ON doubts(status, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_rooms_participants ON study_rooms(aprendiz_id, tutor_id, status);
  CREATE INDEX IF NOT EXISTS idx_messages_room ON room_messages(room_id, created_at ASC);
`;

/* ==========================================================================
   Adaptador Unificado: Turso Cloud (@libsql/client/web) ou SQLite Local
   ========================================================================== */
let adapter = null;

if (isTurso) {
  const { createClient } = require('@libsql/client/web');
  const client = createClient({
    url: tursoUrl,
    authToken: tursoAuthToken || undefined,
  });

  const wrapExecutor = (execTarget) => ({
    async all(sql, args = []) {
      const rs = await execTarget.execute({ sql, args });
      return rs.rows;
    },
    async get(sql, args = []) {
      const rs = await execTarget.execute({ sql, args });
      return rs.rows[0] || null;
    },
    async run(sql, args = []) {
      const rs = await execTarget.execute({ sql, args });
      return {
        lastInsertRowid: rs.lastInsertRowid !== undefined ? Number(rs.lastInsertRowid) : 0,
        rowsAffected: rs.rowsAffected || 0,
      };
    },
  });

  const rootExec = wrapExecutor(client);

  adapter = {
    ...rootExec,
    async execMultiple(sql) {
      await client.executeMultiple(sql);
    },
    async transaction(fn) {
      const tx = await client.transaction('write');
      try {
        const txExec = wrapExecutor(tx);
        const result = await fn(txExec);
        await tx.commit();
        return result;
      } catch (err) {
        if (!tx.closed) {
          try {
            await tx.rollback();
          } catch (_) {
            // ignora falha de rollback secundária
          }
        }
        throw err;
      } finally {
        tx.close();
      }
    },
  };
} else {
  const { DatabaseSync } = require('node:sqlite');
  let dbPath =
    process.env.DB_PATH ||
    path.join(process.env.DB_DIR || path.join(__dirname, '..', 'data'), 'aprendejunto.db');

  if (dbPath !== ':memory:') {
    try {
      const dir = path.dirname(dbPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.accessSync(dir, fs.constants.W_OK);
    } catch (_) {
      const fallbackDir = path.join(__dirname, '..', 'data');
      if (!fs.existsSync(fallbackDir)) {
        fs.mkdirSync(fallbackDir, { recursive: true });
      }
      dbPath = path.join(fallbackDir, 'aprendejunto.db');
    }
  }

  const localDb = new DatabaseSync(dbPath);
  localDb.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA synchronous = NORMAL;
  `);

  const rootExec = {
    async all(sql, args = []) {
      return localDb.prepare(sql).all(...args);
    },
    async get(sql, args = []) {
      return localDb.prepare(sql).get(...args) || null;
    },
    async run(sql, args = []) {
      const info = localDb.prepare(sql).run(...args);
      return {
        lastInsertRowid: Number(info.lastInsertRowid || 0),
        rowsAffected: Number(info.changes || 0),
      };
    },
  };

  adapter = {
    ...rootExec,
    async execMultiple(sql) {
      localDb.exec(sql);
    },
    async transaction(fn) {
      localDb.exec('BEGIN IMMEDIATE');
      try {
        const res = await fn(rootExec);
        localDb.exec('COMMIT');
        return res;
      } catch (err) {
        try {
          localDb.exec('ROLLBACK');
        } catch (_) {
          // já revertido
        }
        throw err;
      }
    },
  };
}

let initPromise = null;

function ensureInitialized() {
  if (!initPromise) {
    initPromise = (async () => {
      await adapter.execMultiple(SCHEMA_SQL);
      await seedDemoDataIfEmpty();
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

async function generateUniqueCode(tx, prefix, table) {
  for (let i = 0; i < 30; i++) {
    const digits = crypto.randomInt(1000, 9999);
    const candidate = `${prefix}-${digits}`;
    const exists = await tx.get(`SELECT 1 AS ok FROM ${table} WHERE id = ?`, [candidate]);
    if (!exists) {
      return candidate;
    }
  }
  return `${prefix}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

function formatStudent(row) {
  if (!row) return null;
  const ratingCount = Number(row.rating_count || 0);
  const ratingSum = Number(row.rating_sum || 0);
  const avgRating = ratingCount > 0 ? Number((ratingSum / ratingCount).toFixed(1)) : null;
  return {
    id: row.id,
    name: row.name,
    grade: row.grade,
    coins: Number(row.coins),
    teachSubjects: JSON.parse(row.teach_subjects || '[]'),
    learnSubjects: JSON.parse(row.learn_subjects || '[]'),
    avgRating,
    ratingCount,
    sessionsTaught: Number(row.sessions_taught || 0),
    sessionsLearned: Number(row.sessions_learned || 0),
    createdAt: row.created_at,
  };
}

function sanitizeSubjects(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map((s) => String(s).toUpperCase().trim()))].filter((s) =>
    VALID_SUBJECTS.includes(s)
  );
}

async function fetchStudentFromExec(exec, id) {
  if (!id) return null;
  const cleanId = String(id).trim().toUpperCase();
  const row = await exec.get('SELECT * FROM students WHERE id = ?', [cleanId]);
  return formatStudent(row);
}

async function createStudent({ name, grade, teachSubjects, learnSubjects }) {
  await ensureInitialized();
  const cleanName = String(name || '').trim().slice(0, 60);
  const cleanGrade = String(grade || 'Ensino Médio').trim().slice(0, 40);
  if (cleanName.length < 2) {
    throw new Error('Informe um nome válido (mínimo 2 caracteres).');
  }

  const teach = sanitizeSubjects(teachSubjects);
  const learn = sanitizeSubjects(learnSubjects);
  if (teach.length === 0 && learn.length === 0) {
    throw new Error('Selecione ao menos uma matéria (Português ou Matemática).');
  }

  return adapter.transaction(async (tx) => {
    const id = await generateUniqueCode(tx, 'ALU', 'students');
    const now = new Date().toISOString();

    await tx.run(
      `INSERT INTO students (id, name, grade, coins, teach_subjects, learn_subjects, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, cleanName, cleanGrade, WELCOME_BONUS_COINS, JSON.stringify(teach), JSON.stringify(learn), now]
    );

    await tx.run(
      `INSERT INTO coin_transactions (student_id, amount, type, reference_id, description, created_at)
       VALUES (?, ?, 'WELCOME_BONUS', ?, ?, ?)`,
      [id, WELCOME_BONUS_COINS, id, 'Bônus de boas-vindas AprendeJunto', now]
    );

    return fetchStudentFromExec(tx, id);
  });
}

async function getStudentById(id) {
  await ensureInitialized();
  return fetchStudentFromExec(adapter, id);
}

async function updateStudentProfile(id, { teachSubjects, learnSubjects, grade }) {
  await ensureInitialized();
  const student = await getStudentById(id);
  if (!student) throw new Error('Aluno não encontrado.');

  const teach = teachSubjects ? sanitizeSubjects(teachSubjects) : student.teachSubjects;
  const learn = learnSubjects ? sanitizeSubjects(learnSubjects) : student.learnSubjects;
  const cleanGrade = grade ? String(grade).trim().slice(0, 40) : student.grade;

  await adapter.run(
    `UPDATE students SET teach_subjects = ?, learn_subjects = ?, grade = ? WHERE id = ?`,
    [JSON.stringify(teach), JSON.stringify(learn), cleanGrade, student.id]
  );

  return getStudentById(student.id);
}

async function listOpenDoubts(subjectFilter) {
  await ensureInitialized();
  let sql = `
    SELECT d.*, s.name AS student_name, s.grade AS student_grade,
           s.rating_sum, s.rating_count
    FROM doubts d
    JOIN students s ON s.id = d.student_id
    WHERE d.status = 'OPEN'
  `;
  const params = [];
  if (subjectFilter && VALID_SUBJECTS.includes(subjectFilter.toUpperCase())) {
    sql += ' AND d.subject = ?';
    params.push(subjectFilter.toUpperCase());
  }
  sql += ' ORDER BY d.created_at DESC LIMIT 50';

  const rows = await adapter.all(sql, params);
  return rows.map((r) => {
    const rCount = Number(r.rating_count || 0);
    const rSum = Number(r.rating_sum || 0);
    return {
      id: r.id,
      studentId: r.student_id,
      studentName: r.student_name,
      studentGrade: r.student_grade,
      studentRating: rCount > 0 ? Number((rSum / rCount).toFixed(1)) : null,
      subject: r.subject,
      topic: r.topic,
      title: r.title,
      description: r.description,
      status: r.status,
      createdAt: r.created_at,
    };
  });
}

async function createDoubt({ studentId, subject, topic, title, description }) {
  await ensureInitialized();
  const cleanStudentId = String(studentId || '').trim().toUpperCase();
  const cleanSubject = String(subject || '').trim().toUpperCase();
  const cleanTopic = String(topic || 'Geral').trim().slice(0, 50);
  const cleanTitle = String(title || '').trim().slice(0, 90);
  const cleanDesc = String(description || '').trim().slice(0, 500);

  if (!VALID_SUBJECTS.includes(cleanSubject)) {
    throw new Error('Somente as matérias de Português e Matemática estão habilitadas neste MVP.');
  }
  if (cleanTitle.length < 4) {
    throw new Error('Descreva o título da sua dúvida (mínimo 4 caracteres).');
  }
  if (cleanDesc.length < 6) {
    throw new Error('Explique um pouco melhor onde seu estudo travou.');
  }

  return adapter.transaction(async (tx) => {
    const student = await tx.get('SELECT * FROM students WHERE id = ?', [cleanStudentId]);
    if (!student) {
      throw new Error('ID de aluno inválido.');
    }
    if (Number(student.coins) < 1) {
      throw new Error('Saldo insuficiente! Ensine um colega no mural para ganhar +1 moeda.');
    }

    const doubtId = await generateUniqueCode(tx, 'DUV', 'doubts');
    const now = new Date().toISOString();

    await tx.run('UPDATE students SET coins = coins - 1 WHERE id = ?', [cleanStudentId]);

    await tx.run(
      `INSERT INTO doubts (id, student_id, subject, topic, title, description, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'OPEN', ?)`,
      [doubtId, cleanStudentId, cleanSubject, cleanTopic, cleanTitle, cleanDesc, now]
    );

    await tx.run(
      `INSERT INTO coin_transactions (student_id, amount, type, reference_id, description, created_at)
       VALUES (?, -1, 'DOUBT_POST', ?, ?, ?)`,
      [cleanStudentId, doubtId, `Pedido de ajuda: ${cleanTitle}`, now]
    );

    const created = await tx.get(
      `SELECT d.*, s.name AS student_name, s.grade AS student_grade, s.rating_sum, s.rating_count
       FROM doubts d JOIN students s ON s.id = d.student_id
       WHERE d.id = ?`,
      [doubtId]
    );

    const rCount = Number(created.rating_count || 0);
    const rSum = Number(created.rating_sum || 0);

    return {
      doubt: {
        id: created.id,
        studentId: created.student_id,
        studentName: created.student_name,
        studentGrade: created.student_grade,
        studentRating: rCount > 0 ? Number((rSum / rCount).toFixed(1)) : null,
        subject: created.subject,
        topic: created.topic,
        title: created.title,
        description: created.description,
        status: created.status,
        createdAt: created.created_at,
      },
      student: await fetchStudentFromExec(tx, cleanStudentId),
    };
  });
}

async function cancelDoubt({ doubtId, studentId }) {
  await ensureInitialized();
  const cleanDoubtId = String(doubtId || '').trim().toUpperCase();
  const cleanStudentId = String(studentId || '').trim().toUpperCase();

  return adapter.transaction(async (tx) => {
    const doubt = await tx.get('SELECT * FROM doubts WHERE id = ?', [cleanDoubtId]);
    if (!doubt) throw new Error('Dúvida não encontrada.');
    if (doubt.student_id !== cleanStudentId) throw new Error('Apenas o autor pode cancelar a dúvida.');
    if (doubt.status !== 'OPEN') throw new Error('Esta dúvida já está em atendimento ou foi encerrada.');

    const now = new Date().toISOString();
    await tx.run("UPDATE doubts SET status = 'CANCELLED' WHERE id = ?", [cleanDoubtId]);
    await tx.run('UPDATE students SET coins = coins + 1 WHERE id = ?', [cleanStudentId]);
    await tx.run(
      `INSERT INTO coin_transactions (student_id, amount, type, reference_id, description, created_at)
       VALUES (?, 1, 'DOUBT_REFUND', ?, ?, ?)`,
      [cleanStudentId, cleanDoubtId, `Estorno de dúvida cancelada: ${doubt.title}`, now]
    );

    return {
      doubtId: cleanDoubtId,
      student: await fetchStudentFromExec(tx, cleanStudentId),
    };
  });
}

async function fetchRoomDetailsFromExec(exec, roomId) {
  const cleanRoomId = String(roomId || '').trim().toUpperCase();
  const room = await exec.get(
    `SELECT r.*,
            d.topic AS doubt_topic, d.description AS doubt_description,
            sa.name AS aprendiz_name, sa.grade AS aprendiz_grade,
            st.name AS tutor_name, st.grade AS tutor_grade
     FROM study_rooms r
     JOIN doubts d ON d.id = r.doubt_id
     JOIN students sa ON sa.id = r.aprendiz_id
     JOIN students st ON st.id = r.tutor_id
     WHERE r.id = ?`,
    [cleanRoomId]
  );

  if (!room) return null;

  const messages = await exec.all(
    `SELECT id, room_id AS roomId, sender_id AS senderId, sender_name AS senderName,
            sender_role AS senderRole, content, created_at AS createdAt
     FROM room_messages
     WHERE room_id = ?
     ORDER BY created_at ASC, id ASC`,
    [cleanRoomId]
  );

  const ratings = await exec.all(
    `SELECT from_student_id AS fromStudentId, to_student_id AS toStudentId,
            didactics_stars AS didacticsStars, connection_stars AS connectionStars
     FROM ratings
     WHERE room_id = ?`,
    [cleanRoomId]
  );

  return {
    id: room.id,
    doubtId: room.doubt_id,
    subject: room.subject,
    topic: room.doubt_topic,
    title: room.title,
    description: room.doubt_description,
    status: room.status,
    coinRewarded: Boolean(Number(room.coin_rewarded)),
    startedAt: Number(room.started_at),
    expiresAt: Number(room.expires_at),
    endedAt: room.ended_at ? Number(room.ended_at) : null,
    endedReason: room.ended_reason,
    aprendiz: {
      id: room.aprendiz_id,
      name: room.aprendiz_name,
      grade: room.aprendiz_grade,
    },
    tutor: {
      id: room.tutor_id,
      name: room.tutor_name,
      grade: room.tutor_grade,
    },
    messages: messages.map((m) => ({
      id: Number(m.id),
      roomId: m.roomId,
      senderId: m.senderId,
      senderName: m.senderName,
      senderRole: m.senderRole,
      content: m.content,
      createdAt: Number(m.createdAt),
    })),
    ratings: ratings.map((rt) => ({
      fromStudentId: rt.fromStudentId,
      toStudentId: rt.toStudentId,
      didacticsStars: Number(rt.didacticsStars),
      connectionStars: Number(rt.connectionStars),
    })),
  };
}

async function acceptDoubtAndCreateRoom({ doubtId, tutorId }) {
  await ensureInitialized();
  const cleanDoubtId = String(doubtId || '').trim().toUpperCase();
  const cleanTutorId = String(tutorId || '').trim().toUpperCase();

  return adapter.transaction(async (tx) => {
    const tutor = await tx.get('SELECT * FROM students WHERE id = ?', [cleanTutorId]);
    if (!tutor) throw new Error('Tutor não encontrado.');

    const doubt = await tx.get('SELECT * FROM doubts WHERE id = ?', [cleanDoubtId]);
    if (!doubt) throw new Error('Dúvida não encontrada.');
    if (doubt.status !== 'OPEN') throw new Error('Outro colega já aceitou ajudar nesta dúvida!');
    if (doubt.student_id === cleanTutorId) {
      throw new Error('Você não pode aceitar a própria dúvida.');
    }

    const roomId = await generateUniqueCode(tx, 'SALA', 'study_rooms');
    const startedAt = Date.now();
    const expiresAt = startedAt + ROOM_DURATION_SECONDS * 1000;

    await tx.run(
      `INSERT INTO study_rooms (id, doubt_id, aprendiz_id, tutor_id, subject, title, status, started_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`,
      [roomId, doubt.id, doubt.student_id, cleanTutorId, doubt.subject, doubt.title, startedAt, expiresAt]
    );

    await tx.run("UPDATE doubts SET status = 'IN_PROGRESS', room_id = ? WHERE id = ?", [
      roomId,
      doubt.id,
    ]);

    await tx.run(
      `INSERT INTO room_messages (room_id, sender_id, sender_name, sender_role, content, created_at)
       VALUES (?, 'SYSTEM', 'AprendeJunto', 'SYSTEM', ?, ?)`,
      [
        roomId,
        `Sala ${roomId} iniciada (15 min)! Aprendiz ${doubt.student_id} conectado com Tutor ${cleanTutorId}. Foco na dúvida: "${doubt.title}".`,
        startedAt,
      ]
    );

    return fetchRoomDetailsFromExec(tx, roomId);
  });
}

async function getRoomDetails(roomId) {
  await ensureInitialized();
  return fetchRoomDetailsFromExec(adapter, roomId);
}

async function listStudentRooms(studentId) {
  await ensureInitialized();
  const cleanId = String(studentId || '').trim().toUpperCase();
  const rows = await adapter.all(
    `SELECT r.id, r.subject, r.title, r.status, r.started_at, r.expires_at, r.ended_at,
            r.aprendiz_id, sa.name AS aprendiz_name,
            r.tutor_id, st.name AS tutor_name,
            EXISTS(SELECT 1 FROM ratings rt WHERE rt.room_id = r.id AND rt.from_student_id = ?) AS already_rated
     FROM study_rooms r
     JOIN students sa ON sa.id = r.aprendiz_id
     JOIN students st ON st.id = r.tutor_id
     WHERE r.aprendiz_id = ? OR r.tutor_id = ?
     ORDER BY r.started_at DESC
     LIMIT 20`,
    [cleanId, cleanId, cleanId]
  );

  return rows.map((r) => ({
    id: r.id,
    subject: r.subject,
    title: r.title,
    status: r.status,
    startedAt: Number(r.started_at),
    expiresAt: Number(r.expires_at),
    endedAt: r.ended_at ? Number(r.ended_at) : null,
    myRole: r.aprendiz_id === cleanId ? 'APRENDIZ' : 'TUTOR',
    aprendiz: { id: r.aprendiz_id, name: r.aprendiz_name },
    tutor: { id: r.tutor_id, name: r.tutor_name },
    alreadyRated: Boolean(Number(r.already_rated)),
  }));
}

async function addRoomMessage({ roomId, senderId, content }) {
  await ensureInitialized();
  const cleanRoomId = String(roomId || '').trim().toUpperCase();
  const cleanSenderId = String(senderId || '').trim().toUpperCase();
  const cleanContent = String(content || '').trim().slice(0, 1000);

  if (!cleanContent) {
    throw new Error('Mensagem vazia.');
  }

  return adapter.transaction(async (tx) => {
    const room = await tx.get('SELECT * FROM study_rooms WHERE id = ?', [cleanRoomId]);
    if (!room) throw new Error('Sala não encontrada.');
    if (room.status !== 'ACTIVE') throw new Error('Esta sala de estudo já foi encerrada.');

    if (Date.now() > Number(room.expires_at)) {
      throw new Error('O tempo de 15 minutos desta sala expirou.');
    }

    let senderRole = null;
    if (room.aprendiz_id === cleanSenderId) senderRole = 'APRENDIZ';
    else if (room.tutor_id === cleanSenderId) senderRole = 'TUTOR';
    else throw new Error('Acesso negado: seu ID de aluno não pertence a esta sala.');

    const sender = await tx.get('SELECT name FROM students WHERE id = ?', [cleanSenderId]);
    const createdAt = Date.now();

    const info = await tx.run(
      `INSERT INTO room_messages (room_id, sender_id, sender_name, sender_role, content, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [cleanRoomId, cleanSenderId, sender.name, senderRole, cleanContent, createdAt]
    );

    return {
      id: Number(info.lastInsertRowid),
      roomId: cleanRoomId,
      senderId: cleanSenderId,
      senderName: sender.name,
      senderRole,
      content: cleanContent,
      createdAt,
    };
  });
}

async function completeRoom({ roomId, endedByStudentId, reason = 'COMPLETED_BY_USER' }) {
  await ensureInitialized();
  const cleanRoomId = String(roomId || '').trim().toUpperCase();

  return adapter.transaction(async (tx) => {
    const room = await tx.get('SELECT * FROM study_rooms WHERE id = ?', [cleanRoomId]);
    if (!room) throw new Error('Sala não encontrada.');

    if (endedByStudentId) {
      const cleanActor = String(endedByStudentId).trim().toUpperCase();
      if (room.aprendiz_id !== cleanActor && room.tutor_id !== cleanActor) {
        throw new Error('Apenas integrantes da sala podem encerrá-la.');
      }
    }

    if (room.status === 'COMPLETED') {
      return fetchRoomDetailsFromExec(tx, cleanRoomId);
    }

    const endedAt = Date.now();
    const nowIso = new Date(endedAt).toISOString();

    await tx.run(
      `UPDATE study_rooms
       SET status = 'COMPLETED', coin_rewarded = 1, ended_at = ?, ended_reason = ?
       WHERE id = ?`,
      [endedAt, reason, cleanRoomId]
    );

    await tx.run("UPDATE doubts SET status = 'RESOLVED' WHERE id = ?", [room.doubt_id]);

    await tx.run(
      `UPDATE students SET coins = coins + 1, sessions_taught = sessions_taught + 1 WHERE id = ?`,
      [room.tutor_id]
    );

    await tx.run(
      `UPDATE students SET sessions_learned = sessions_learned + 1 WHERE id = ?`,
      [room.aprendiz_id]
    );

    await tx.run(
      `INSERT INTO coin_transactions (student_id, amount, type, reference_id, description, created_at)
       VALUES (?, 1, 'TUTORING_REWARD', ?, ?, ?)`,
      [room.tutor_id, cleanRoomId, `Tutoria concluída na sala ${cleanRoomId}: ${room.title}`, nowIso]
    );

    const endLabel =
      reason === 'TIME_LIMIT_15M'
        ? 'Tempo limite de 15 minutos atingido! Tutoria concluída (+1 moeda creditada ao Tutor). Avaliem a sessão abaixo.'
        : 'Tutoria marcada como concluída (+1 moeda creditada ao Tutor). Avaliem a didática do colega!';

    await tx.run(
      `INSERT INTO room_messages (room_id, sender_id, sender_name, sender_role, content, created_at)
       VALUES (?, 'SYSTEM', 'AprendeJunto', 'SYSTEM', ?, ?)`,
      [cleanRoomId, endLabel, endedAt]
    );

    return fetchRoomDetailsFromExec(tx, cleanRoomId);
  });
}

async function findExpiredActiveRooms() {
  await ensureInitialized();
  const now = Date.now();
  const rows = await adapter.all(
    "SELECT id FROM study_rooms WHERE status = 'ACTIVE' AND expires_at <= ?",
    [now]
  );
  return rows.map((r) => r.id);
}

async function submitRating({ roomId, fromStudentId, didacticsStars, connectionStars, comment }) {
  await ensureInitialized();
  const cleanRoomId = String(roomId || '').trim().toUpperCase();
  const cleanFrom = String(fromStudentId || '').trim().toUpperCase();
  const dStars = Number(didacticsStars);
  const cStars = Number(connectionStars || didacticsStars);
  const cleanComment = String(comment || '').trim().slice(0, 300);

  if (!Number.isInteger(dStars) || dStars < 1 || dStars > 5) {
    throw new Error('A nota de didática deve ser de 1 a 5 estrelas.');
  }
  if (!Number.isInteger(cStars) || cStars < 1 || cStars > 5) {
    throw new Error('A nota da sessão deve ser de 1 a 5 estrelas.');
  }

  return adapter.transaction(async (tx) => {
    const room = await tx.get('SELECT * FROM study_rooms WHERE id = ?', [cleanRoomId]);
    if (!room) throw new Error('Sala não encontrada.');
    if (room.status !== 'COMPLETED') {
      throw new Error('Encerre a sala antes de enviar a avaliação.');
    }

    let toStudentId = null;
    if (room.aprendiz_id === cleanFrom) toStudentId = room.tutor_id;
    else if (room.tutor_id === cleanFrom) toStudentId = room.aprendiz_id;
    else throw new Error('Você não participou desta sala.');

    const existing = await tx.get(
      'SELECT 1 AS ok FROM ratings WHERE room_id = ? AND from_student_id = ?',
      [cleanRoomId, cleanFrom]
    );
    if (existing) {
      throw new Error('Você já avaliou esta sessão.');
    }

    const now = new Date().toISOString();
    await tx.run(
      `INSERT INTO ratings (room_id, from_student_id, to_student_id, didactics_stars, connection_stars, comment, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [cleanRoomId, cleanFrom, toStudentId, dStars, cStars, cleanComment, now]
    );

    await tx.run(
      `UPDATE students SET rating_sum = rating_sum + ?, rating_count = rating_count + 1 WHERE id = ?`,
      [dStars, toStudentId]
    );

    return {
      ratedStudent: await fetchStudentFromExec(tx, toStudentId),
    };
  });
}

async function listTransactions(studentId) {
  await ensureInitialized();
  const cleanId = String(studentId || '').trim().toUpperCase();
  const rows = await adapter.all(
    `SELECT id, amount, type, reference_id AS referenceId, description, created_at AS createdAt
     FROM coin_transactions
     WHERE student_id = ?
     ORDER BY id DESC
     LIMIT 30`,
    [cleanId]
  );
  return rows.map((r) => ({
    id: Number(r.id),
    amount: Number(r.amount),
    type: r.type,
    referenceId: r.referenceId,
    description: r.description,
    createdAt: r.createdAt,
  }));
}

async function getPlatformStats() {
  await ensureInitialized();
  const row = await adapter.get(`
    SELECT
      (SELECT COUNT(*) FROM students) AS totalStudents,
      (SELECT COUNT(*) FROM doubts WHERE status = 'OPEN') AS openDoubts,
      (SELECT COUNT(*) FROM study_rooms WHERE status = 'COMPLETED') AS completedSessions,
      (SELECT COUNT(*) FROM study_rooms WHERE status = 'ACTIVE') AS activeRooms
  `);
  return {
    totalStudents: Number(row?.totalStudents || 0),
    openDoubts: Number(row?.openDoubts || 0),
    completedSessions: Number(row?.completedSessions || 0),
    activeRooms: Number(row?.activeRooms || 0),
  };
}

async function seedDemoDataIfEmpty() {
  const row = await adapter.get('SELECT COUNT(*) AS c FROM students');
  if (Number(row?.c || 0) > 0) return;

  await adapter.transaction(async (tx) => {
    const checkAgain = await tx.get('SELECT COUNT(*) AS c FROM students');
    if (Number(checkAgain?.c || 0) > 0) return;

    const now = new Date().toISOString();
    const demoStudents = [
      {
        id: 'ALU-1001',
        name: 'Lucas Mendes',
        grade: '3º Ano EM · ENEM',
        coins: 2,
        teach: ['PORTUGUES'],
        learn: ['MATEMATICA'],
        ratingSum: 14,
        ratingCount: 3,
      },
      {
        id: 'ALU-1002',
        name: 'Beatriz Oliveira',
        grade: '2º Ano EM',
        coins: 3,
        teach: ['MATEMATICA'],
        learn: ['PORTUGUES'],
        ratingSum: 20,
        ratingCount: 4,
      },
      {
        id: 'ALU-1003',
        name: 'Gabriel Santos',
        grade: '9º Ano EF',
        coins: 2,
        teach: ['PORTUGUES', 'MATEMATICA'],
        learn: ['MATEMATICA'],
        ratingSum: 9,
        ratingCount: 2,
      },
    ];

    for (const st of demoStudents) {
      await tx.run(
        `INSERT INTO students (id, name, grade, coins, teach_subjects, learn_subjects, rating_sum, rating_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          st.id,
          st.name,
          st.grade,
          st.coins,
          JSON.stringify(st.teach),
          JSON.stringify(st.learn),
          st.ratingSum,
          st.ratingCount,
          now,
        ]
      );
      await tx.run(
        `INSERT INTO coin_transactions (student_id, amount, type, reference_id, description, created_at)
         VALUES (?, 3, 'WELCOME_BONUS', ?, 'Bônus de boas-vindas AprendeJunto', ?)`,
        [st.id, st.id, now]
      );
    }

    const demoDoubts = [
      {
        id: 'DUV-2001',
        studentId: 'ALU-1001',
        subject: 'MATEMATICA',
        topic: 'Equação de 2º Grau',
        title: 'Equação de 2º grau com Bhaskara',
        description:
          'Travei na hora de achar as raízes de x² - 5x + 6 = 0 quando preciso montar a fórmula de Bhaskara passo a passo.',
        offsetMs: -12 * 60 * 1000,
      },
      {
        id: 'DUV-2002',
        studentId: 'ALU-1002',
        subject: 'PORTUGUES',
        topic: 'Crase e Regência',
        title: 'Quando usar crase antes de pronomes e horas?',
        description:
          'Estou fazendo exercícios para o ENEM e sempre confundo crase obrigatória em locuções femininas e indicação de horas.',
        offsetMs: -7 * 60 * 1000,
      },
      {
        id: 'DUV-2003',
        studentId: 'ALU-1003',
        subject: 'MATEMATICA',
        topic: 'Porcentagem e Regra de Três',
        title: 'Desconto sucessivo de 20% + 10% não dá 30%?',
        description:
          'Não entendi por que dois descontos seguidos de 20% e 10% dão 28% no exercício da apostila. Alguém me explica?',
        offsetMs: -3 * 60 * 1000,
      },
    ];

    for (const d of demoDoubts) {
      const createdAt = new Date(Date.now() + d.offsetMs).toISOString();
      await tx.run(
        `INSERT INTO doubts (id, student_id, subject, topic, title, description, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'OPEN', ?)`,
        [d.id, d.studentId, d.subject, d.topic, d.title, d.description, createdAt]
      );
      await tx.run(
        `INSERT INTO coin_transactions (student_id, amount, type, reference_id, description, created_at)
         VALUES (?, -1, 'DOUBT_POST', ?, ?, ?)`,
        [d.studentId, d.id, `Pedido de ajuda: ${d.title}`, createdAt]
      );
    }
  });
}

module.exports = {
  DB_DRIVER,
  VALID_SUBJECTS,
  ROOM_DURATION_SECONDS,
  ensureInitialized,
  createStudent,
  getStudentById,
  updateStudentProfile,
  listOpenDoubts,
  createDoubt,
  cancelDoubt,
  acceptDoubtAndCreateRoom,
  getRoomDetails,
  listStudentRooms,
  addRoomMessage,
  completeRoom,
  findExpiredActiveRooms,
  submitRating,
  listTransactions,
  getPlatformStats,
};
