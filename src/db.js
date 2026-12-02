const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const auth = require('./auth');

const VALID_SUBJECTS = ['PORTUGUES', 'MATEMATICA'];
const WELCOME_BONUS_COINS = 3;
const ROOM_DURATION_SECONDS = 15 * 60; // 15 minutos
const SUMMARY_CACHE_TTL_MS = 60 * 1000;

const tursoUrl = (process.env.TURSO_DATABASE_URL || '').trim();
const tursoAuthToken = (process.env.TURSO_AUTH_TOKEN || '').trim();
const isTurso = Boolean(tursoUrl && process.env.DB_PATH !== ':memory:');
const DB_DRIVER = isTurso ? 'turso' : 'local-sqlite';

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS app_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS students (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    username TEXT,
    email TEXT,
    password_hash TEXT,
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
    client_msg_id TEXT,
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

  CREATE TABLE IF NOT EXISTS student_connections (
    follower_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (follower_id, target_id),
    CHECK (follower_id <> target_id),
    FOREIGN KEY (follower_id) REFERENCES students(id),
    FOREIGN KEY (target_id) REFERENCES students(id)
  );

  CREATE TABLE IF NOT EXISTS direct_threads (
    id TEXT PRIMARY KEY,
    student_a_id TEXT NOT NULL,
    student_b_id TEXT NOT NULL,
    last_message_text TEXT DEFAULT '',
    last_sender_id TEXT,
    last_message_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    CHECK (student_a_id < student_b_id),
    UNIQUE (student_a_id, student_b_id),
    FOREIGN KEY (student_a_id) REFERENCES students(id),
    FOREIGN KEY (student_b_id) REFERENCES students(id)
  );

  CREATE TABLE IF NOT EXISTS direct_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL,
    sender_id TEXT NOT NULL,
    sender_name TEXT NOT NULL,
    content TEXT NOT NULL,
    client_msg_id TEXT,
    read_at INTEGER,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (thread_id) REFERENCES direct_threads(id),
    FOREIGN KEY (sender_id) REFERENCES students(id)
  );

  CREATE INDEX IF NOT EXISTS idx_connections_follower ON student_connections(follower_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_connections_target ON student_connections(target_id);
  CREATE INDEX IF NOT EXISTS idx_dm_threads_a ON direct_threads(student_a_id, last_message_at DESC);
  CREATE INDEX IF NOT EXISTS idx_dm_threads_b ON direct_threads(student_b_id, last_message_at DESC);
  CREATE INDEX IF NOT EXISTS idx_dm_messages_thread ON direct_messages(thread_id, created_at ASC);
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
    async batchWrite(statements) {
      const results = await client.batch(statements, 'write');
      return results.map((rs) => ({
        lastInsertRowid: rs.lastInsertRowid !== undefined ? Number(rs.lastInsertRowid) : 0,
        rowsAffected: rs.rowsAffected || 0,
        rows: rs.rows || [],
      }));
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
    async batchWrite(statements) {
      localDb.exec('BEGIN IMMEDIATE');
      try {
        const results = [];
        for (const stmt of statements) {
          const sql = typeof stmt === 'string' ? stmt : stmt.sql;
          const args = typeof stmt === 'string' ? [] : stmt.args || [];
          const info = localDb.prepare(sql).run(...args);
          results.push({
            lastInsertRowid: Number(info.lastInsertRowid || 0),
            rowsAffected: Number(info.changes || 0),
            rows: [],
          });
        }
        localDb.exec('COMMIT');
        return results;
      } catch (err) {
        try {
          localDb.exec('ROLLBACK');
        } catch (_) {
          // já revertido
        }
        throw err;
      }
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

/* ==========================================================================
   Caches em Memória para Comunicação de Baixa Latência (Zero Waterfall Turso)
   ========================================================================== */
const studentSummaryCache = new Map();
const threadParticipantsCache = new Map();
const roomParticipantsCache = new Map();

function cacheStudentSummary(row) {
  if (!row || !row.id) return;
  const cleanId = String(row.id).trim().toUpperCase();
  studentSummaryCache.set(cleanId, {
    id: cleanId,
    name: row.name,
    username: row.username || '',
    ts: Date.now(),
  });
}

async function getStudentSummaryFast(studentId) {
  const cleanId = String(studentId || '').trim().toUpperCase();
  if (!cleanId) return null;
  const cached = studentSummaryCache.get(cleanId);
  if (cached && Date.now() - cached.ts < SUMMARY_CACHE_TTL_MS) {
    return cached;
  }
  const row = await adapter.get('SELECT id, name, username FROM students WHERE id = ?', [cleanId]);
  if (!row) return null;
  cacheStudentSummary(row);
  return studentSummaryCache.get(cleanId);
}

function cacheThreadParticipants(threadId, studentA, studentB) {
  if (!threadId) return;
  threadParticipantsCache.set(String(threadId).trim().toUpperCase(), {
    studentA: String(studentA).trim().toUpperCase(),
    studentB: String(studentB).trim().toUpperCase(),
  });
}

function cacheRoomParticipants(roomId, data) {
  if (!roomId || !data) return;
  roomParticipantsCache.set(String(roomId).trim().toUpperCase(), {
    aprendizId: String(data.aprendizId).trim().toUpperCase(),
    tutorId: String(data.tutorId).trim().toUpperCase(),
    status: data.status,
    expiresAt: Number(data.expiresAt),
  });
}

/* ==========================================================================
   Segredo de Assinatura de Sessão e Migrações Não Destrutivas
   ========================================================================== */
let authSecretValue = (process.env.AUTH_SECRET || '').trim() || null;
let initPromise = null;

async function ensureColumn(table, column, definition) {
  const cols = await adapter.all(`PRAGMA table_info(${table})`);
  const exists = cols.some((c) => String(c.name).toLowerCase() === column.toLowerCase());
  if (!exists) {
    await adapter.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

async function generateAvailableUsername(exec, baseRaw, excludeStudentId = '') {
  const base = auth.suggestUsernameBase(baseRaw);
  const cleanExclude = String(excludeStudentId || '').trim().toUpperCase();

  const isTaken = async (candidate) => {
    const row = cleanExclude
      ? await exec.get('SELECT 1 AS ok FROM students WHERE username = ? AND id <> ?', [
          candidate,
          cleanExclude,
        ])
      : await exec.get('SELECT 1 AS ok FROM students WHERE username = ?', [candidate]);
    return Boolean(row);
  };

  if (auth.validateUsername(base).valid && !(await isTaken(base))) {
    return base;
  }

  for (let i = 0; i < 25; i++) {
    const suffix = i < 9 ? `${i + 2}` : `${crypto.randomInt(10, 999)}`;
    const trimmedBase = base.slice(0, Math.max(3, 24 - suffix.length - 1)).replace(/[._]+$/, '');
    const candidate = `${trimmedBase}${suffix}`;
    if (auth.validateUsername(candidate).valid && !(await isTaken(candidate))) {
      return candidate;
    }
  }

  return `aluno${crypto.randomInt(10000, 99999)}`;
}

async function runSchemaMigrations() {
  await ensureColumn('students', 'username', 'TEXT');
  await ensureColumn('students', 'email', 'TEXT');
  await ensureColumn('students', 'password_hash', 'TEXT');
  await ensureColumn('room_messages', 'client_msg_id', 'TEXT');
  await ensureColumn('direct_messages', 'client_msg_id', 'TEXT');

  await adapter.run(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_students_username_unique ON students(username) WHERE username IS NOT NULL'
  );
  await adapter.run(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_students_email_unique ON students(email) WHERE email IS NOT NULL'
  );
  await adapter.run(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_room_msg_client_id ON room_messages(room_id, client_msg_id) WHERE client_msg_id IS NOT NULL'
  );
  await adapter.run(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_dm_msg_client_id ON direct_messages(thread_id, client_msg_id) WHERE client_msg_id IS NOT NULL'
  );

  // Preenche @usuário único para contas legadas criadas antes desta atualização
  const legacyRows = await adapter.all(
    "SELECT id, name FROM students WHERE username IS NULL OR TRIM(username) = ''"
  );
  for (const row of legacyRows) {
    const digits = String(row.id || '').replace(/\D/g, '').slice(-4);
    const seed = digits ? `${row.name} ${digits}` : row.name;
    const generated = await generateAvailableUsername(adapter, seed, row.id);
    await adapter.run('UPDATE students SET username = ? WHERE id = ?', [generated, row.id]);
  }
}

async function ensureAuthSecret() {
  if (authSecretValue) return authSecretValue;
  const existing = await adapter.get("SELECT value FROM app_meta WHERE key = 'auth_secret'");
  if (existing && existing.value) {
    authSecretValue = String(existing.value);
    return authSecretValue;
  }
  const fresh = crypto.randomBytes(32).toString('hex');
  await adapter.run(
    "INSERT OR IGNORE INTO app_meta (key, value) VALUES ('auth_secret', ?)",
    [fresh]
  );
  const confirmed = await adapter.get("SELECT value FROM app_meta WHERE key = 'auth_secret'");
  authSecretValue = String(confirmed?.value || fresh);
  return authSecretValue;
}

function ensureInitialized() {
  if (!initPromise) {
    initPromise = (async () => {
      await adapter.execMultiple(SCHEMA_SQL);
      await runSchemaMigrations();
      await removeLegacyDemoData();
      await ensureAuthSecret();
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

async function issueSessionToken(student) {
  await ensureInitialized();
  const secret = await ensureAuthSecret();
  return auth.signSessionToken(student, secret);
}

async function verifyAuthToken(token) {
  if (!token) return null;
  await ensureInitialized();
  const secret = await ensureAuthSecret();
  return auth.verifySessionToken(token, secret);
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

function formatHandle(username) {
  const clean = String(username || '').trim().toLowerCase();
  return clean ? `@${clean}` : '';
}

function formatStudent(row, { includePrivate = false } = {}) {
  if (!row) return null;
  const ratingCount = Number(row.rating_count || 0);
  const ratingSum = Number(row.rating_sum || 0);
  const avgRating = ratingCount > 0 ? Number((ratingSum / ratingCount).toFixed(1)) : null;
  const username = row.username ? String(row.username).trim().toLowerCase() : '';

  const formatted = {
    id: row.id,
    name: row.name,
    username,
    handle: formatHandle(username),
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

  if (includePrivate) {
    formatted.email = row.email ? String(row.email).trim().toLowerCase() : null;
    formatted.needsAccountSetup = Boolean(!row.email || !row.password_hash);
  }

  return formatted;
}

function sanitizeSubjects(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map((s) => String(s).toUpperCase().trim()))].filter((s) =>
    VALID_SUBJECTS.includes(s)
  );
}

function makeHttpError(message, statusCode = 400, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  Object.assign(err, extra);
  return err;
}

async function fetchStudentFromExec(exec, id, { includePrivate = false } = {}) {
  if (!id) return null;
  const cleanId = String(id).trim().toUpperCase();
  const row = await exec.get('SELECT * FROM students WHERE id = ?', [cleanId]);
  if (row) cacheStudentSummary(row);
  return formatStudent(row, { includePrivate });
}

async function checkUsernameAvailability(rawUsername, excludeStudentId = '') {
  await ensureInitialized();
  const validation = auth.validateUsername(rawUsername);
  if (!validation.valid) {
    return {
      available: false,
      normalized: validation.normalized,
      handle: validation.normalized ? `@${validation.normalized}` : '',
      suggestion: null,
      reason: validation.reason,
    };
  }

  const cleanExclude = String(excludeStudentId || '').trim().toUpperCase();
  const existing = cleanExclude
    ? await adapter.get('SELECT id FROM students WHERE username = ? AND id <> ?', [
        validation.normalized,
        cleanExclude,
      ])
    : await adapter.get('SELECT id FROM students WHERE username = ?', [validation.normalized]);

  if (existing) {
    const suggestion = await generateAvailableUsername(adapter, validation.normalized, cleanExclude);
    return {
      available: false,
      normalized: validation.normalized,
      handle: validation.handle,
      suggestion,
      reason: `O usuário @${validation.normalized} já está em uso.`,
    };
  }

  return {
    available: true,
    normalized: validation.normalized,
    handle: validation.handle,
    suggestion: null,
    reason: null,
  };
}

async function createStudent({
  name,
  username,
  email,
  password,
  grade,
  teachSubjects,
  learnSubjects,
}) {
  await ensureInitialized();
  const cleanName = String(name || '').trim().slice(0, 60);
  const cleanGrade = String(grade || 'Ensino Médio').trim().slice(0, 40);
  if (cleanName.length < 2) {
    throw makeHttpError('Informe um nome válido (mínimo 2 caracteres).', 400);
  }

  const cleanEmail = auth.normalizeEmail(email);
  if (!auth.isValidEmail(cleanEmail)) {
    throw makeHttpError('Informe um endereço de e-mail válido.', 400);
  }

  const usernameCheck = auth.validateUsername(username);
  if (!usernameCheck.valid) {
    throw makeHttpError(usernameCheck.reason, 400);
  }

  const pwdCheck = auth.validatePassword(password);
  if (!pwdCheck.valid) {
    throw makeHttpError(pwdCheck.reason, 400);
  }

  const teach = sanitizeSubjects(teachSubjects);
  const learn = sanitizeSubjects(learnSubjects);
  if (teach.length === 0 && learn.length === 0) {
    throw makeHttpError('Selecione ao menos uma matéria (Português ou Matemática).', 400);
  }

  const passwordHash = auth.hashPassword(password);

  return adapter.transaction(async (tx) => {
    const emailTaken = await tx.get('SELECT id FROM students WHERE email = ?', [cleanEmail]);
    if (emailTaken) {
      throw makeHttpError('Este e-mail já está vinculado a uma conta. Faça login para entrar.', 409);
    }

    const usernameTaken = await tx.get('SELECT id FROM students WHERE username = ?', [
      usernameCheck.normalized,
    ]);
    if (usernameTaken) {
      const suggestion = await generateAvailableUsername(tx, usernameCheck.normalized);
      throw makeHttpError(
        `O usuário @${usernameCheck.normalized} já está em uso. Sugestão disponível: @${suggestion}`,
        409,
        { suggestion }
      );
    }

    const id = await generateUniqueCode(tx, 'ALU', 'students');
    const now = new Date().toISOString();

    await tx.run(
      `INSERT INTO students (id, name, username, email, password_hash, grade, coins, teach_subjects, learn_subjects, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        cleanName,
        usernameCheck.normalized,
        cleanEmail,
        passwordHash,
        cleanGrade,
        WELCOME_BONUS_COINS,
        JSON.stringify(teach),
        JSON.stringify(learn),
        now,
      ]
    );

    await tx.run(
      `INSERT INTO coin_transactions (student_id, amount, type, reference_id, description, created_at)
       VALUES (?, ?, 'WELCOME_BONUS', ?, ?, ?)`,
      [id, WELCOME_BONUS_COINS, id, 'Bônus de boas-vindas AprendeJunto', now]
    );

    return fetchStudentFromExec(tx, id, { includePrivate: true });
  });
}

async function registerStudent(payload) {
  const student = await createStudent(payload);
  const token = await issueSessionToken(student);
  return { student, token };
}

async function authenticateStudent({ identifier, password }) {
  await ensureInitialized();
  const rawIdentifier = String(identifier || '').trim();
  if (!rawIdentifier) {
    throw makeHttpError('Informe seu e-mail, @usuário ou código ALU-XXXX.', 400);
  }

  let row = null;
  if (rawIdentifier.includes('@') && !rawIdentifier.startsWith('@')) {
    const cleanEmail = auth.normalizeEmail(rawIdentifier);
    row = await adapter.get('SELECT * FROM students WHERE email = ?', [cleanEmail]);
  } else if (/^ALU-/i.test(rawIdentifier)) {
    const cleanId = rawIdentifier.toUpperCase();
    row = await adapter.get('SELECT * FROM students WHERE id = ?', [cleanId]);
  } else {
    const cleanUsername = auth.normalizeUsername(rawIdentifier);
    row = await adapter.get('SELECT * FROM students WHERE username = ?', [cleanUsername]);
    if (!row && /^[A-Z0-9-]+$/i.test(rawIdentifier)) {
      row = await adapter.get('SELECT * FROM students WHERE id = ?', [rawIdentifier.toUpperCase()]);
    }
  }

  if (!row) {
    throw makeHttpError('E-mail, @usuário ou senha inválidos.', 401);
  }

  if (!row.password_hash) {
    throw makeHttpError(
      'Esta conta antiga ainda não possui e-mail e senha vinculados. Complete a ativação abaixo para proteger seu perfil e moedas.',
      409,
      {
        code: 'LEGACY_ACCOUNT_SETUP_REQUIRED',
        legacyStudent: {
          id: row.id,
          name: row.name,
          username: row.username || auth.suggestUsernameBase(row.name),
          grade: row.grade,
        },
      }
    );
  }

  if (!auth.verifyPassword(password, row.password_hash)) {
    throw makeHttpError('E-mail, @usuário ou senha inválidos.', 401);
  }

  cacheStudentSummary(row);
  const student = formatStudent(row, { includePrivate: true });
  const token = await issueSessionToken(student);
  return { student, token };
}

async function claimLegacyAccount({ studentId, email, username, password }) {
  await ensureInitialized();
  const cleanId = String(studentId || '').trim().toUpperCase();
  if (!cleanId) {
    throw makeHttpError('Informe o código ALU-XXXX da conta antiga.', 400);
  }

  const cleanEmail = auth.normalizeEmail(email);
  if (!auth.isValidEmail(cleanEmail)) {
    throw makeHttpError('Informe um endereço de e-mail válido.', 400);
  }

  const usernameCheck = auth.validateUsername(username);
  if (!usernameCheck.valid) {
    throw makeHttpError(usernameCheck.reason, 400);
  }

  const pwdCheck = auth.validatePassword(password);
  if (!pwdCheck.valid) {
    throw makeHttpError(pwdCheck.reason, 400);
  }

  const passwordHash = auth.hashPassword(password);

  const student = await adapter.transaction(async (tx) => {
    const existing = await tx.get('SELECT * FROM students WHERE id = ?', [cleanId]);
    if (!existing) {
      throw makeHttpError('Código de aluno não encontrado.', 404);
    }
    if (existing.password_hash && existing.email) {
      throw makeHttpError(
        'Esta conta já possui e-mail e senha cadastrados. Faça login normalmente.',
        409
      );
    }

    const emailTaken = await tx.get('SELECT id FROM students WHERE email = ? AND id <> ?', [
      cleanEmail,
      cleanId,
    ]);
    if (emailTaken) {
      throw makeHttpError('Este e-mail já está em uso por outra conta.', 409);
    }

    const usernameTaken = await tx.get('SELECT id FROM students WHERE username = ? AND id <> ?', [
      usernameCheck.normalized,
      cleanId,
    ]);
    if (usernameTaken) {
      const suggestion = await generateAvailableUsername(tx, usernameCheck.normalized, cleanId);
      throw makeHttpError(
        `O usuário @${usernameCheck.normalized} já está em uso. Sugestão: @${suggestion}`,
        409,
        { suggestion }
      );
    }

    await tx.run(
      'UPDATE students SET email = ?, username = ?, password_hash = ? WHERE id = ?',
      [cleanEmail, usernameCheck.normalized, passwordHash, cleanId]
    );

    return fetchStudentFromExec(tx, cleanId, { includePrivate: true });
  });

  const token = await issueSessionToken(student);
  return { student, token };
}

async function getStudentById(id, { includePrivate = false } = {}) {
  await ensureInitialized();
  return fetchStudentFromExec(adapter, id, { includePrivate });
}

async function updateStudentProfile(
  id,
  { name, username, email, grade, teachSubjects, learnSubjects, currentPassword, newPassword }
) {
  await ensureInitialized();
  const cleanId = String(id || '').trim().toUpperCase();

  return adapter.transaction(async (tx) => {
    const row = await tx.get('SELECT * FROM students WHERE id = ?', [cleanId]);
    if (!row) throw makeHttpError('Aluno não encontrado.', 404);

    let nextName = row.name;
    if (name !== undefined) {
      const trimmedName = String(name || '').trim().slice(0, 60);
      if (trimmedName.length < 2) {
        throw makeHttpError('Informe um nome válido (mínimo 2 caracteres).', 400);
      }
      nextName = trimmedName;
    }

    let nextUsername = row.username;
    if (username !== undefined) {
      const check = auth.validateUsername(username);
      if (!check.valid) {
        throw makeHttpError(check.reason, 400);
      }
      const conflict = await tx.get('SELECT id FROM students WHERE username = ? AND id <> ?', [
        check.normalized,
        cleanId,
      ]);
      if (conflict) {
        const suggestion = await generateAvailableUsername(tx, check.normalized, cleanId);
        throw makeHttpError(
          `O usuário @${check.normalized} já está em uso. Sugestão: @${suggestion}`,
          409,
          { suggestion }
        );
      }
      nextUsername = check.normalized;
    }

    let nextEmail = row.email;
    if (email !== undefined && String(email).trim() !== '') {
      const cleanEmail = auth.normalizeEmail(email);
      if (!auth.isValidEmail(cleanEmail)) {
        throw makeHttpError('Informe um endereço de e-mail válido.', 400);
      }
      const conflict = await tx.get('SELECT id FROM students WHERE email = ? AND id <> ?', [
        cleanEmail,
        cleanId,
      ]);
      if (conflict) {
        throw makeHttpError('Este e-mail já está vinculado a outra conta.', 409);
      }
      nextEmail = cleanEmail;
    }

    let nextPasswordHash = row.password_hash;
    if (newPassword !== undefined && String(newPassword).length > 0) {
      if (row.password_hash && !auth.verifyPassword(currentPassword, row.password_hash)) {
        throw makeHttpError('Senha atual incorreta.', 400);
      }
      nextPasswordHash = auth.hashPassword(newPassword);
    }

    const currentTeach = JSON.parse(row.teach_subjects || '[]');
    const currentLearn = JSON.parse(row.learn_subjects || '[]');
    const teach = teachSubjects ? sanitizeSubjects(teachSubjects) : currentTeach;
    const learn = learnSubjects ? sanitizeSubjects(learnSubjects) : currentLearn;
    if (teach.length === 0 && learn.length === 0) {
      throw makeHttpError('Selecione ao menos uma matéria (Português ou Matemática).', 400);
    }
    const cleanGrade = grade ? String(grade).trim().slice(0, 40) : row.grade;

    await tx.run(
      `UPDATE students
       SET name = ?, username = ?, email = ?, password_hash = ?, teach_subjects = ?, learn_subjects = ?, grade = ?
       WHERE id = ?`,
      [
        nextName,
        nextUsername,
        nextEmail,
        nextPasswordHash,
        JSON.stringify(teach),
        JSON.stringify(learn),
        cleanGrade,
        cleanId,
      ]
    );

    return fetchStudentFromExec(tx, cleanId, { includePrivate: true });
  });
}

async function listOpenDoubts(subjectFilter) {
  await ensureInitialized();
  let sql = `
    SELECT d.*, s.name AS student_name, s.username AS student_username, s.grade AS student_grade,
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
    const studentUsername = r.student_username || '';
    return {
      id: r.id,
      studentId: r.student_id,
      studentName: r.student_name,
      studentUsername,
      studentHandle: formatHandle(studentUsername),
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
      `SELECT d.*, s.name AS student_name, s.username AS student_username, s.grade AS student_grade, s.rating_sum, s.rating_count
       FROM doubts d JOIN students s ON s.id = d.student_id
       WHERE d.id = ?`,
      [doubtId]
    );

    const rCount = Number(created.rating_count || 0);
    const rSum = Number(created.rating_sum || 0);
    const studentUsername = created.student_username || '';

    return {
      doubt: {
        id: created.id,
        studentId: created.student_id,
        studentName: created.student_name,
        studentUsername,
        studentHandle: formatHandle(studentUsername),
        studentGrade: created.student_grade,
        studentRating: rCount > 0 ? Number((rSum / rCount).toFixed(1)) : null,
        subject: created.subject,
        topic: created.topic,
        title: created.title,
        description: created.description,
        status: created.status,
        createdAt: created.created_at,
      },
      student: await fetchStudentFromExec(tx, cleanStudentId, { includePrivate: true }),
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
      student: await fetchStudentFromExec(tx, cleanStudentId, { includePrivate: true }),
    };
  });
}

async function fetchRoomDetailsFromExec(exec, roomId) {
  const cleanRoomId = String(roomId || '').trim().toUpperCase();
  const room = await exec.get(
    `SELECT r.*,
            d.topic AS doubt_topic, d.description AS doubt_description,
            sa.name AS aprendiz_name, sa.username AS aprendiz_username, sa.grade AS aprendiz_grade,
            st.name AS tutor_name, st.username AS tutor_username, st.grade AS tutor_grade
     FROM study_rooms r
     JOIN doubts d ON d.id = r.doubt_id
     JOIN students sa ON sa.id = r.aprendiz_id
     JOIN students st ON st.id = r.tutor_id
     WHERE r.id = ?`,
    [cleanRoomId]
  );

  if (!room) return null;

  cacheRoomParticipants(room.id, {
    aprendizId: room.aprendiz_id,
    tutorId: room.tutor_id,
    status: room.status,
    expiresAt: room.expires_at,
  });

  const messages = await exec.all(
    `SELECT m.id, m.room_id AS roomId, m.sender_id AS senderId, m.sender_name AS senderName,
            COALESCE(s.username, '') AS senderUsername,
            m.sender_role AS senderRole, m.content, m.client_msg_id AS clientMsgId, m.created_at AS createdAt
     FROM room_messages m
     LEFT JOIN students s ON s.id = m.sender_id
     WHERE m.room_id = ?
     ORDER BY m.id ASC`,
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
      username: room.aprendiz_username || '',
      handle: formatHandle(room.aprendiz_username),
      grade: room.aprendiz_grade,
    },
    tutor: {
      id: room.tutor_id,
      name: room.tutor_name,
      username: room.tutor_username || '',
      handle: formatHandle(room.tutor_username),
      grade: room.tutor_grade,
    },
    messages: messages.map((m) => ({
      id: Number(m.id),
      roomId: m.roomId,
      senderId: m.senderId,
      senderName: m.senderName,
      senderUsername: m.senderUsername || '',
      senderHandle: formatHandle(m.senderUsername),
      senderRole: m.senderRole,
      content: m.content,
      clientMsgId: m.clientMsgId || null,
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

    const aprendiz = await tx.get('SELECT id, name, username FROM students WHERE id = ?', [
      doubt.student_id,
    ]);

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

    const aprendizTag = aprendiz?.username ? `@${aprendiz.username}` : doubt.student_id;
    const tutorTag = tutor?.username ? `@${tutor.username}` : cleanTutorId;

    await tx.run(
      `INSERT INTO room_messages (room_id, sender_id, sender_name, sender_role, content, created_at)
       VALUES (?, 'SYSTEM', 'AprendeJunto', 'SYSTEM', ?, ?)`,
      [
        roomId,
        `Sala ${roomId} iniciada (15 min)! Aprendiz ${aprendizTag} conectado com Tutor ${tutorTag}. Foco na dúvida: "${doubt.title}".`,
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

async function getRoomMembership(roomId, studentId) {
  await ensureInitialized();
  const cleanRoomId = String(roomId || '').trim().toUpperCase();
  const cleanStudentId = String(studentId || '').trim().toUpperCase();
  let meta = roomParticipantsCache.get(cleanRoomId);

  if (!meta) {
    const row = await adapter.get(
      'SELECT id, aprendiz_id, tutor_id, status, expires_at FROM study_rooms WHERE id = ?',
      [cleanRoomId]
    );
    if (!row) return null;
    meta = {
      aprendizId: row.aprendiz_id,
      tutorId: row.tutor_id,
      status: row.status,
      expiresAt: Number(row.expires_at),
    };
    cacheRoomParticipants(cleanRoomId, meta);
  }

  if (meta.aprendizId !== cleanStudentId && meta.tutorId !== cleanStudentId) {
    throw makeHttpError('Seu usuário não faz parte desta sala.', 403);
  }

  return { roomId: cleanRoomId, ...meta };
}

async function listRoomMessagesAfter({ roomId, studentId, afterId = 0 }) {
  const membership = await getRoomMembership(roomId, studentId);
  if (!membership) return null;
  const cleanAfter = Math.max(0, Number(afterId) || 0);

  const [roomRow, rows] = await Promise.all([
    adapter.get('SELECT status, ended_at, expires_at FROM study_rooms WHERE id = ?', [
      membership.roomId,
    ]),
    adapter.all(
      `SELECT m.id, m.room_id AS roomId, m.sender_id AS senderId, m.sender_name AS senderName,
              COALESCE(s.username, '') AS senderUsername,
              m.sender_role AS senderRole, m.content, m.client_msg_id AS clientMsgId, m.created_at AS createdAt
       FROM room_messages m
       LEFT JOIN students s ON s.id = m.sender_id
       WHERE m.room_id = ? AND m.id > ?
       ORDER BY m.id ASC
       LIMIT 200`,
      [membership.roomId, cleanAfter]
    ),
  ]);

  if (roomRow) {
    cacheRoomParticipants(membership.roomId, {
      aprendizId: membership.aprendizId,
      tutorId: membership.tutorId,
      status: roomRow.status,
      expiresAt: Number(roomRow.expires_at),
    });
  }

  return {
    roomId: membership.roomId,
    status: roomRow?.status || membership.status,
    endedAt: roomRow?.ended_at ? Number(roomRow.ended_at) : null,
    expiresAt: roomRow ? Number(roomRow.expires_at) : membership.expiresAt,
    messages: rows.map((m) => ({
      id: Number(m.id),
      roomId: m.roomId,
      senderId: m.senderId,
      senderName: m.senderName,
      senderUsername: m.senderUsername || '',
      senderHandle: formatHandle(m.senderUsername),
      senderRole: m.senderRole,
      content: m.content,
      clientMsgId: m.clientMsgId || null,
      createdAt: Number(m.createdAt),
    })),
  };
}

async function listStudentRooms(studentId) {
  await ensureInitialized();
  const cleanId = String(studentId || '').trim().toUpperCase();
  const rows = await adapter.all(
    `SELECT r.id, r.subject, r.title, r.status, r.started_at, r.expires_at, r.ended_at,
            r.aprendiz_id, sa.name AS aprendiz_name, sa.username AS aprendiz_username,
            r.tutor_id, st.name AS tutor_name, st.username AS tutor_username,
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
    aprendiz: {
      id: r.aprendiz_id,
      name: r.aprendiz_name,
      username: r.aprendiz_username || '',
      handle: formatHandle(r.aprendiz_username),
    },
    tutor: {
      id: r.tutor_id,
      name: r.tutor_name,
      username: r.tutor_username || '',
      handle: formatHandle(r.tutor_username),
    },
    alreadyRated: Boolean(Number(r.already_rated)),
  }));
}

async function addRoomMessage({ roomId, senderId, content, clientMsgId = null }) {
  await ensureInitialized();
  const cleanRoomId = String(roomId || '').trim().toUpperCase();
  const cleanSenderId = String(senderId || '').trim().toUpperCase();
  const cleanContent = String(content || '').trim().slice(0, 1000);
  const cleanClientMsgId = clientMsgId ? String(clientMsgId).trim().slice(0, 80) : null;

  if (!cleanContent) {
    throw makeHttpError('Mensagem vazia.', 400);
  }

  let roomMeta = roomParticipantsCache.get(cleanRoomId);
  if (!roomMeta) {
    const row = await adapter.get(
      'SELECT id, aprendiz_id, tutor_id, status, expires_at FROM study_rooms WHERE id = ?',
      [cleanRoomId]
    );
    if (!row) throw makeHttpError('Sala não encontrada.', 404);
    roomMeta = {
      aprendizId: row.aprendiz_id,
      tutorId: row.tutor_id,
      status: row.status,
      expiresAt: Number(row.expires_at),
    };
    cacheRoomParticipants(cleanRoomId, roomMeta);
  }

  if (roomMeta.status !== 'ACTIVE') {
    throw makeHttpError('Esta sala de estudo já foi encerrada.', 400);
  }
  if (Date.now() > Number(roomMeta.expiresAt)) {
    throw makeHttpError('O tempo de 15 minutos desta sala expirou.', 400);
  }

  let senderRole = null;
  if (roomMeta.aprendizId === cleanSenderId) senderRole = 'APRENDIZ';
  else if (roomMeta.tutorId === cleanSenderId) senderRole = 'TUTOR';
  else throw makeHttpError('Acesso negado: seu usuário não pertence a esta sala.', 403);

  const sender = await getStudentSummaryFast(cleanSenderId);
  if (!sender) {
    throw makeHttpError('Remetente não encontrado.', 404);
  }

  const createdAt = Date.now();

  try {
    const info = await adapter.run(
      `INSERT INTO room_messages (room_id, sender_id, sender_name, sender_role, content, client_msg_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [cleanRoomId, cleanSenderId, sender.name, senderRole, cleanContent, cleanClientMsgId, createdAt]
    );

    return {
      message: {
        id: Number(info.lastInsertRowid),
        roomId: cleanRoomId,
        senderId: cleanSenderId,
        senderName: sender.name,
        senderUsername: sender.username || '',
        senderHandle: formatHandle(sender.username),
        senderRole,
        content: cleanContent,
        clientMsgId: cleanClientMsgId,
        createdAt,
      },
      aprendizId: roomMeta.aprendizId,
      tutorId: roomMeta.tutorId,
      deduplicated: false,
    };
  } catch (err) {
    if (cleanClientMsgId && /UNIQUE/i.test(String(err.message || ''))) {
      const existing = await adapter.get(
        `SELECT m.id, m.room_id AS roomId, m.sender_id AS senderId, m.sender_name AS senderName,
                COALESCE(s.username, '') AS senderUsername,
                m.sender_role AS senderRole, m.content, m.client_msg_id AS clientMsgId, m.created_at AS createdAt
         FROM room_messages m
         LEFT JOIN students s ON s.id = m.sender_id
         WHERE m.room_id = ? AND m.client_msg_id = ?`,
        [cleanRoomId, cleanClientMsgId]
      );
      if (existing) {
        return {
          message: {
            id: Number(existing.id),
            roomId: existing.roomId,
            senderId: existing.senderId,
            senderName: existing.senderName,
            senderUsername: existing.senderUsername || '',
            senderHandle: formatHandle(existing.senderUsername),
            senderRole: existing.senderRole,
            content: existing.content,
            clientMsgId: existing.clientMsgId || null,
            createdAt: Number(existing.createdAt),
          },
          aprendizId: roomMeta.aprendizId,
          tutorId: roomMeta.tutorId,
          deduplicated: true,
        };
      }
    }
    throw err;
  }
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

    cacheRoomParticipants(cleanRoomId, {
      aprendizId: room.aprendiz_id,
      tutorId: room.tutor_id,
      status: 'COMPLETED',
      expiresAt: room.expires_at,
    });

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

/* ==========================================================================
   Rede de Estudos (Pesquisa de Alunos/Tutores & Conexões Salvas)
   ========================================================================== */
async function searchDirectoryStudents({
  viewerId = '',
  queryText = '',
  subject = '',
  roleFilter = '',
  savedOnly = false,
} = {}) {
  await ensureInitialized();
  const cleanViewer = String(viewerId || '').trim().toUpperCase();
  const rawQuery = String(queryText || '').trim().toLowerCase();
  const cleanQuery = rawQuery.replace(/^@+/, '');
  const cleanSubject = String(subject || '').trim().toUpperCase();
  const cleanRole = String(roleFilter || '').trim().toUpperCase();

  const viewer = cleanViewer ? await fetchStudentFromExec(adapter, cleanViewer) : null;

  let sql = `
    SELECT s.*,
           EXISTS(
             SELECT 1 FROM student_connections sc
             WHERE sc.follower_id = ? AND sc.target_id = s.id
           ) AS is_saved,
           (
             SELECT COUNT(*) FROM student_connections sc2
             WHERE sc2.target_id = s.id
           ) AS saved_by_count,
           (
             SELECT dt.id FROM direct_threads dt
             WHERE (dt.student_a_id = ? AND dt.student_b_id = s.id)
                OR (dt.student_a_id = s.id AND dt.student_b_id = ?)
             LIMIT 1
           ) AS existing_thread_id
    FROM students s
    WHERE 1 = 1
  `;
  const params = [cleanViewer, cleanViewer, cleanViewer];

  if (cleanViewer) {
    sql += ' AND s.id <> ?';
    params.push(cleanViewer);
  }

  if (savedOnly && cleanViewer) {
    sql += ` AND EXISTS(
      SELECT 1 FROM student_connections scf
      WHERE scf.follower_id = ? AND scf.target_id = s.id
    )`;
    params.push(cleanViewer);
  }

  if (cleanQuery) {
    const pattern = `%${cleanQuery}%`;
    sql +=
      ' AND (LOWER(s.name) LIKE ? OR LOWER(COALESCE(s.username, \'\')) LIKE ? OR LOWER(s.id) LIKE ? OR LOWER(s.grade) LIKE ?)';
    params.push(pattern, pattern, pattern, pattern);
  }

  sql += ' ORDER BY s.sessions_taught DESC, s.rating_sum DESC, s.created_at DESC LIMIT 80';

  const rows = await adapter.all(sql, params);
  let results = rows.map((row) => {
    const base = formatStudent(row);
    const studyMatch = viewer
      ? base.teachSubjects.some((subj) => viewer.learnSubjects.includes(subj))
      : false;
    return {
      ...base,
      isSaved: Boolean(Number(row.is_saved)),
      savedByCount: Number(row.saved_by_count || 0),
      studyMatch,
      threadId: row.existing_thread_id || null,
    };
  });

  if (cleanSubject && VALID_SUBJECTS.includes(cleanSubject)) {
    if (cleanRole === 'APRENDIZ') {
      results = results.filter((st) => st.learnSubjects.includes(cleanSubject));
    } else {
      results = results.filter((st) => st.teachSubjects.includes(cleanSubject));
    }
  } else if (cleanRole === 'TUTOR') {
    results = results.filter((st) => st.teachSubjects.length > 0);
  } else if (cleanRole === 'APRENDIZ') {
    results = results.filter((st) => st.learnSubjects.length > 0);
  } else if (cleanRole === 'MATCH' && viewer) {
    results = results.filter((st) => st.studyMatch);
  }

  results.sort((a, b) => {
    if (a.isSaved !== b.isSaved) return a.isSaved ? -1 : 1;
    if (a.studyMatch !== b.studyMatch) return a.studyMatch ? -1 : 1;
    const ratingDiff = (b.avgRating || 0) - (a.avgRating || 0);
    if (ratingDiff !== 0) return ratingDiff;
    return b.sessionsTaught - a.sessionsTaught;
  });

  return results;
}

async function saveStudentConnection({ followerId, targetId }) {
  await ensureInitialized();
  const cleanFollower = String(followerId || '').trim().toUpperCase();
  const cleanTarget = String(targetId || '').trim().toUpperCase();

  if (!cleanFollower || !cleanTarget) {
    throw new Error('Informe os IDs do aluno e do colega/tutor.');
  }
  if (cleanFollower === cleanTarget) {
    throw new Error('Você não pode salvar o próprio perfil na sua rede.');
  }

  return adapter.transaction(async (tx) => {
    const follower = await fetchStudentFromExec(tx, cleanFollower);
    if (!follower) throw new Error('Seu perfil de aluno não foi encontrado.');

    const target = await fetchStudentFromExec(tx, cleanTarget);
    if (!target) throw new Error('Colega ou tutor não encontrado.');

    const now = new Date().toISOString();
    await tx.run(
      `INSERT OR IGNORE INTO student_connections (follower_id, target_id, created_at)
       VALUES (?, ?, ?)`,
      [cleanFollower, cleanTarget, now]
    );

    const countRow = await tx.get(
      'SELECT COUNT(*) AS cnt FROM student_connections WHERE target_id = ?',
      [cleanTarget]
    );

    return {
      saved: true,
      target: {
        ...target,
        isSaved: true,
        savedByCount: Number(countRow?.cnt || 0),
      },
    };
  });
}

async function removeStudentConnection({ followerId, targetId }) {
  await ensureInitialized();
  const cleanFollower = String(followerId || '').trim().toUpperCase();
  const cleanTarget = String(targetId || '').trim().toUpperCase();

  if (!cleanFollower || !cleanTarget) {
    throw new Error('Informe os IDs da conexão.');
  }

  await adapter.run(
    'DELETE FROM student_connections WHERE follower_id = ? AND target_id = ?',
    [cleanFollower, cleanTarget]
  );

  return { saved: false, targetId: cleanTarget };
}

async function listSavedConnections(followerId) {
  await ensureInitialized();
  const cleanFollower = String(followerId || '').trim().toUpperCase();
  if (!cleanFollower) return [];

  return searchDirectoryStudents({ viewerId: cleanFollower, savedOnly: true });
}

/* ==========================================================================
   Chat Direto de Estudos (Conversas 1-para-1, Leitura e Delta Sync Rápido)
   ========================================================================== */
async function getDirectThreadMembership(threadId, studentId) {
  await ensureInitialized();
  const cleanThreadId = String(threadId || '').trim().toUpperCase();
  const cleanStudentId = String(studentId || '').trim().toUpperCase();
  let meta = threadParticipantsCache.get(cleanThreadId);

  if (!meta) {
    const row = await adapter.get(
      'SELECT id, student_a_id, student_b_id FROM direct_threads WHERE id = ?',
      [cleanThreadId]
    );
    if (!row) return null;
    meta = { studentA: row.student_a_id, studentB: row.student_b_id };
    cacheThreadParticipants(cleanThreadId, meta.studentA, meta.studentB);
  }

  if (meta.studentA !== cleanStudentId && meta.studentB !== cleanStudentId) {
    throw makeHttpError('Acesso restrito: você não faz parte desta conversa direta.', 403);
  }

  const peerId = meta.studentA === cleanStudentId ? meta.studentB : meta.studentA;
  return { threadId: cleanThreadId, studentA: meta.studentA, studentB: meta.studentB, peerId };
}

async function fetchDirectThreadDetailsFromExec(exec, threadId, viewerId, markRead = false) {
  const cleanThreadId = String(threadId || '').trim().toUpperCase();
  const cleanViewer = String(viewerId || '').trim().toUpperCase();

  const thread = await exec.get('SELECT * FROM direct_threads WHERE id = ?', [cleanThreadId]);
  if (!thread) return null;

  cacheThreadParticipants(thread.id, thread.student_a_id, thread.student_b_id);

  if (thread.student_a_id !== cleanViewer && thread.student_b_id !== cleanViewer) {
    throw makeHttpError('Acesso restrito: você não faz parte desta conversa direta.', 403);
  }

  let markedReadAt = null;
  if (markRead) {
    const now = Date.now();
    const res = await exec.run(
      `UPDATE direct_messages
       SET read_at = ?
       WHERE thread_id = ? AND sender_id <> ? AND read_at IS NULL`,
      [now, cleanThreadId, cleanViewer]
    );
    if (res.rowsAffected > 0) {
      markedReadAt = now;
    }
  }

  const peerId = thread.student_a_id === cleanViewer ? thread.student_b_id : thread.student_a_id;
  const peerRow = await exec.get(
    `SELECT s.*,
            EXISTS(
              SELECT 1 FROM student_connections sc
              WHERE sc.follower_id = ? AND sc.target_id = s.id
            ) AS is_saved
     FROM students s
     WHERE s.id = ?`,
    [cleanViewer, peerId]
  );

  const me = await fetchStudentFromExec(exec, cleanViewer);
  const peerBase = formatStudent(peerRow);

  const messages = await exec.all(
    `SELECT dm.id, dm.thread_id AS threadId, dm.sender_id AS senderId, dm.sender_name AS senderName,
            COALESCE(s.username, '') AS senderUsername,
            dm.content, dm.client_msg_id AS clientMsgId, dm.read_at AS readAt, dm.created_at AS createdAt
     FROM direct_messages dm
     LEFT JOIN students s ON s.id = dm.sender_id
     WHERE dm.thread_id = ?
     ORDER BY dm.id ASC
     LIMIT 200`,
    [cleanThreadId]
  );

  return {
    id: thread.id,
    createdAt: Number(thread.created_at),
    lastMessageAt: Number(thread.last_message_at),
    lastMessageText: thread.last_message_text || '',
    lastSenderId: thread.last_sender_id || null,
    markedReadAt,
    me: me ? { id: me.id, name: me.name, username: me.username, handle: me.handle, grade: me.grade } : null,
    peer: peerBase
      ? {
          ...peerBase,
          isSaved: Boolean(Number(peerRow?.is_saved)),
        }
      : null,
    messages: messages.map((m) => ({
      id: Number(m.id),
      threadId: m.threadId,
      senderId: m.senderId,
      senderName: m.senderName,
      senderUsername: m.senderUsername || '',
      senderHandle: formatHandle(m.senderUsername),
      content: m.content,
      clientMsgId: m.clientMsgId || null,
      readAt: m.readAt ? Number(m.readAt) : null,
      createdAt: Number(m.createdAt),
    })),
  };
}

async function getOrCreateDirectThread({ studentId, targetId }) {
  await ensureInitialized();
  const cleanStudent = String(studentId || '').trim().toUpperCase();
  const cleanTarget = String(targetId || '').trim().toUpperCase();

  if (!cleanStudent || !cleanTarget) {
    throw new Error('Informe os dois estudantes para abrir o chat direto.');
  }
  if (cleanStudent === cleanTarget) {
    throw new Error('Você não pode iniciar um chat direto consigo mesmo.');
  }

  const [studentA, studentB] = [cleanStudent, cleanTarget].sort();

  return adapter.transaction(async (tx) => {
    const sA = await tx.get('SELECT id FROM students WHERE id = ?', [studentA]);
    const sB = await tx.get('SELECT id FROM students WHERE id = ?', [studentB]);
    if (!sA || !sB) {
      throw new Error('Estudante não encontrado para iniciar a conversa.');
    }

    let existing = await tx.get(
      'SELECT id FROM direct_threads WHERE student_a_id = ? AND student_b_id = ?',
      [studentA, studentB]
    );

    if (!existing) {
      const threadId = await generateUniqueCode(tx, 'CHAT', 'direct_threads');
      const now = Date.now();
      await tx.run(
        `INSERT INTO direct_threads (id, student_a_id, student_b_id, last_message_text, last_sender_id, last_message_at, created_at)
         VALUES (?, ?, ?, '', NULL, ?, ?)`,
        [threadId, studentA, studentB, now, now]
      );
      cacheThreadParticipants(threadId, studentA, studentB);
      existing = { id: threadId };
    }

    return fetchDirectThreadDetailsFromExec(tx, existing.id, cleanStudent, true);
  });
}

async function getDirectThreadDetails({ threadId, studentId, markRead = true }) {
  await ensureInitialized();
  return adapter.transaction((tx) =>
    fetchDirectThreadDetailsFromExec(tx, threadId, studentId, markRead)
  );
}

async function markDirectThreadRead({ threadId, studentId }) {
  const membership = await getDirectThreadMembership(threadId, studentId);
  if (!membership) return null;
  const cleanReader = String(studentId || '').trim().toUpperCase();
  const readAt = Date.now();

  const res = await adapter.run(
    `UPDATE direct_messages
     SET read_at = ?
     WHERE thread_id = ? AND sender_id <> ? AND read_at IS NULL`,
    [readAt, membership.threadId, cleanReader]
  );

  return {
    threadId: membership.threadId,
    readerId: cleanReader,
    peerId: membership.peerId,
    readAt,
    updatedCount: Number(res.rowsAffected || 0),
  };
}

async function listDirectMessagesAfter({ threadId, studentId, afterId = 0, markRead = true }) {
  const membership = await getDirectThreadMembership(threadId, studentId);
  if (!membership) return null;
  const cleanViewer = String(studentId || '').trim().toUpperCase();
  const cleanAfter = Math.max(0, Number(afterId) || 0);

  let markedReadAt = null;
  if (markRead) {
    const readRes = await markDirectThreadRead({ threadId: membership.threadId, studentId: cleanViewer });
    if (readRes && readRes.updatedCount > 0) {
      markedReadAt = readRes.readAt;
    }
  }

  const [rows, peerReadRow] = await Promise.all([
    adapter.all(
      `SELECT dm.id, dm.thread_id AS threadId, dm.sender_id AS senderId, dm.sender_name AS senderName,
              COALESCE(s.username, '') AS senderUsername,
              dm.content, dm.client_msg_id AS clientMsgId, dm.read_at AS readAt, dm.created_at AS createdAt
       FROM direct_messages dm
       LEFT JOIN students s ON s.id = dm.sender_id
       WHERE dm.thread_id = ? AND dm.id > ?
       ORDER BY dm.id ASC
       LIMIT 200`,
      [membership.threadId, cleanAfter]
    ),
    adapter.get(
      `SELECT MAX(id) AS maxReadId
       FROM direct_messages
       WHERE thread_id = ? AND sender_id = ? AND read_at IS NOT NULL`,
      [membership.threadId, cleanViewer]
    ),
  ]);

  return {
    threadId: membership.threadId,
    peerId: membership.peerId,
    markedReadAt,
    peerReadUpToId: Number(peerReadRow?.maxReadId || 0),
    messages: rows.map((m) => ({
      id: Number(m.id),
      threadId: m.threadId,
      senderId: m.senderId,
      senderName: m.senderName,
      senderUsername: m.senderUsername || '',
      senderHandle: formatHandle(m.senderUsername),
      content: m.content,
      clientMsgId: m.clientMsgId || null,
      readAt: m.readAt ? Number(m.readAt) : null,
      createdAt: Number(m.createdAt),
    })),
  };
}

async function listStudentDirectThreads(studentId) {
  await ensureInitialized();
  const cleanStudent = String(studentId || '').trim().toUpperCase();
  if (!cleanStudent) return { threads: [], unreadTotal: 0 };

  const rows = await adapter.all(
    `SELECT t.id AS thread_id,
            t.last_message_text,
            t.last_sender_id,
            t.last_message_at,
            t.created_at AS thread_created_at,
            s.*,
            EXISTS(
              SELECT 1 FROM student_connections sc
              WHERE sc.follower_id = ? AND sc.target_id = s.id
            ) AS is_saved,
            (
              SELECT COUNT(*) FROM direct_messages dm
              WHERE dm.thread_id = t.id AND dm.sender_id <> ? AND dm.read_at IS NULL
            ) AS unread_count
     FROM direct_threads t
     JOIN students s
       ON s.id = CASE WHEN t.student_a_id = ? THEN t.student_b_id ELSE t.student_a_id END
     WHERE t.student_a_id = ? OR t.student_b_id = ?
     ORDER BY t.last_message_at DESC
     LIMIT 60`,
    [cleanStudent, cleanStudent, cleanStudent, cleanStudent, cleanStudent]
  );

  let unreadTotal = 0;
  const threads = rows.map((row) => {
    const unreadCount = Number(row.unread_count || 0);
    unreadTotal += unreadCount;
    const peer = formatStudent(row);
    return {
      id: row.thread_id,
      lastMessageText: row.last_message_text || '',
      lastSenderId: row.last_sender_id || null,
      lastMessageAt: Number(row.last_message_at),
      createdAt: Number(row.thread_created_at),
      unreadCount,
      peer: {
        ...peer,
        isSaved: Boolean(Number(row.is_saved)),
      },
    };
  });

  return { threads, unreadTotal };
}

async function addDirectMessage({ threadId, senderId, content, clientMsgId = null }) {
  await ensureInitialized();
  const cleanThreadId = String(threadId || '').trim().toUpperCase();
  const cleanSenderId = String(senderId || '').trim().toUpperCase();
  const cleanContent = String(content || '').trim().slice(0, 1000);
  const cleanClientMsgId = clientMsgId ? String(clientMsgId).trim().slice(0, 80) : null;

  if (!cleanContent) {
    throw makeHttpError('Escreva uma mensagem antes de enviar.', 400);
  }

  const membership = await getDirectThreadMembership(cleanThreadId, cleanSenderId);
  if (!membership) {
    throw makeHttpError('Conversa direta não encontrada.', 404);
  }

  const sender = await getStudentSummaryFast(cleanSenderId);
  if (!sender) {
    throw makeHttpError('Remetente não encontrado.', 404);
  }

  const createdAt = Date.now();
  const preview = cleanContent.slice(0, 140);

  try {
    // 1 único round-trip atômico no Turso (client.batch) e transação imediata no SQLite local
    const [insertRes] = await adapter.batchWrite([
      {
        sql: `INSERT INTO direct_messages (thread_id, sender_id, sender_name, content, client_msg_id, read_at, created_at)
              VALUES (?, ?, ?, ?, ?, NULL, ?)`,
        args: [cleanThreadId, cleanSenderId, sender.name, cleanContent, cleanClientMsgId, createdAt],
      },
      {
        sql: `UPDATE direct_threads
              SET last_message_text = ?, last_sender_id = ?, last_message_at = ?
              WHERE id = ?`,
        args: [preview, cleanSenderId, createdAt, cleanThreadId],
      },
    ]);

    return {
      message: {
        id: Number(insertRes.lastInsertRowid),
        threadId: cleanThreadId,
        senderId: cleanSenderId,
        senderName: sender.name,
        senderUsername: sender.username || '',
        senderHandle: formatHandle(sender.username),
        content: cleanContent,
        clientMsgId: cleanClientMsgId,
        readAt: null,
        createdAt,
      },
      recipientId: membership.peerId,
      senderId: cleanSenderId,
      threadId: cleanThreadId,
      deduplicated: false,
    };
  } catch (err) {
    if (cleanClientMsgId && /UNIQUE/i.test(String(err.message || ''))) {
      const existing = await adapter.get(
        `SELECT dm.id, dm.thread_id AS threadId, dm.sender_id AS senderId, dm.sender_name AS senderName,
                COALESCE(s.username, '') AS senderUsername,
                dm.content, dm.client_msg_id AS clientMsgId, dm.read_at AS readAt, dm.created_at AS createdAt
         FROM direct_messages dm
         LEFT JOIN students s ON s.id = dm.sender_id
         WHERE dm.thread_id = ? AND dm.client_msg_id = ?`,
        [cleanThreadId, cleanClientMsgId]
      );
      if (existing) {
        return {
          message: {
            id: Number(existing.id),
            threadId: existing.threadId,
            senderId: existing.senderId,
            senderName: existing.senderName,
            senderUsername: existing.senderUsername || '',
            senderHandle: formatHandle(existing.senderUsername),
            content: existing.content,
            clientMsgId: existing.clientMsgId || null,
            readAt: existing.readAt ? Number(existing.readAt) : null,
            createdAt: Number(existing.createdAt),
          },
          recipientId: membership.peerId,
          senderId: cleanSenderId,
          threadId: cleanThreadId,
          deduplicated: true,
        };
      }
    }
    throw err;
  }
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

async function removeLegacyDemoData() {
  const hasDemo = await adapter.get(
    `SELECT 1 AS ok FROM doubts WHERE id IN ('DUV-2001', 'DUV-2002', 'DUV-2003')
     UNION ALL
     SELECT 1 AS ok FROM students WHERE id IN ('ALU-1001', 'ALU-1002', 'ALU-1003')
     LIMIT 1`
  );
  if (!hasDemo) return;

  await adapter.transaction(async (tx) => {
    await tx.run(
      `DELETE FROM ratings WHERE room_id IN (
         SELECT id FROM study_rooms
         WHERE doubt_id IN ('DUV-2001', 'DUV-2002', 'DUV-2003')
            OR aprendiz_id IN ('ALU-1001', 'ALU-1002', 'ALU-1003')
            OR tutor_id IN ('ALU-1001', 'ALU-1002', 'ALU-1003')
       ) OR from_student_id IN ('ALU-1001', 'ALU-1002', 'ALU-1003')
         OR to_student_id IN ('ALU-1001', 'ALU-1002', 'ALU-1003')`
    );

    await tx.run(
      `DELETE FROM room_messages WHERE room_id IN (
         SELECT id FROM study_rooms
         WHERE doubt_id IN ('DUV-2001', 'DUV-2002', 'DUV-2003')
            OR aprendiz_id IN ('ALU-1001', 'ALU-1002', 'ALU-1003')
            OR tutor_id IN ('ALU-1001', 'ALU-1002', 'ALU-1003')
       )`
    );

    await tx.run(
      `DELETE FROM study_rooms
       WHERE doubt_id IN ('DUV-2001', 'DUV-2002', 'DUV-2003')
          OR aprendiz_id IN ('ALU-1001', 'ALU-1002', 'ALU-1003')
          OR tutor_id IN ('ALU-1001', 'ALU-1002', 'ALU-1003')`
    );

    await tx.run(
      `DELETE FROM doubts
       WHERE id IN ('DUV-2001', 'DUV-2002', 'DUV-2003')
          OR student_id IN ('ALU-1001', 'ALU-1002', 'ALU-1003')`
    );

    await tx.run(
      `DELETE FROM coin_transactions
       WHERE student_id IN ('ALU-1001', 'ALU-1002', 'ALU-1003')
          OR reference_id IN ('DUV-2001', 'DUV-2002', 'DUV-2003')`
    );

    await tx.run(`DELETE FROM students WHERE id IN ('ALU-1001', 'ALU-1002', 'ALU-1003')`);
  });
}

module.exports = {
  DB_DRIVER,
  VALID_SUBJECTS,
  ROOM_DURATION_SECONDS,
  ensureInitialized,
  issueSessionToken,
  verifyAuthToken,
  checkUsernameAvailability,
  createStudent,
  registerStudent,
  authenticateStudent,
  claimLegacyAccount,
  getStudentById,
  updateStudentProfile,
  listOpenDoubts,
  createDoubt,
  cancelDoubt,
  acceptDoubtAndCreateRoom,
  getRoomDetails,
  getRoomMembership,
  listRoomMessagesAfter,
  listStudentRooms,
  addRoomMessage,
  completeRoom,
  findExpiredActiveRooms,
  submitRating,
  listTransactions,
  searchDirectoryStudents,
  saveStudentConnection,
  removeStudentConnection,
  listSavedConnections,
  getDirectThreadMembership,
  getOrCreateDirectThread,
  getDirectThreadDetails,
  markDirectThreadRead,
  listDirectMessagesAfter,
  listStudentDirectThreads,
  addDirectMessage,
  getPlatformStats,
  // Helper interno apenas para testes automatizados de migração de contas legadas
  _rawAdapter: adapter,
};
