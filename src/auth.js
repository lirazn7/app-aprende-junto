const crypto = require('node:crypto');

const RESERVED_USERNAMES = new Set([
  'admin',
  'administrator',
  'administrador',
  'aprendejunto',
  'educatech',
  'system',
  'sistema',
  'suporte',
  'support',
  'ajuda',
  'help',
  'root',
  'moderador',
  'moderator',
  'api',
  'auth',
  'login',
  'register',
  'cadastro',
  'mural',
  'perfil',
  'profile',
  'rede',
  'salas',
  'chats',
  'null',
  'undefined',
]);

const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 dias

function normalizeEmail(raw) {
  return String(raw || '').trim().toLowerCase().slice(0, 120);
}

function isValidEmail(email) {
  if (!email || email.length > 120) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

function stripAtPrefix(raw) {
  return String(raw || '').trim().replace(/^@+/, '');
}

function normalizeUsername(raw) {
  return stripAtPrefix(raw)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, '')
    .slice(0, 24);
}

function validateUsername(raw) {
  const clean = normalizeUsername(raw);
  if (!clean) {
    return { valid: false, normalized: '', reason: 'Escolha um @usuário para seu perfil.' };
  }
  if (clean.length < 3) {
    return {
      valid: false,
      normalized: clean,
      reason: 'O @usuário precisa ter pelo menos 3 caracteres.',
    };
  }
  if (clean.length > 24) {
    return {
      valid: false,
      normalized: clean.slice(0, 24),
      reason: 'O @usuário pode ter no máximo 24 caracteres.',
    };
  }
  if (!/^[a-z0-9._]+$/.test(clean)) {
    return {
      valid: false,
      normalized: clean,
      reason: 'Use apenas letras sem acento, números, ponto (.) ou underline (_).',
    };
  }
  if (!/^[a-z0-9]/.test(clean) || !/[a-z0-9]$/.test(clean)) {
    return {
      valid: false,
      normalized: clean,
      reason: 'O @usuário deve começar e terminar com letra ou número.',
    };
  }
  if (clean.includes('..') || clean.includes('__') || clean.includes('._') || clean.includes('_.')) {
    return {
      valid: false,
      normalized: clean,
      reason: 'Evite pontuação repetida ou seguida no @usuário.',
    };
  }
  if (RESERVED_USERNAMES.has(clean)) {
    return {
      valid: false,
      normalized: clean,
      reason: 'Este @usuário é reservado pela plataforma.',
    };
  }
  return { valid: true, normalized: clean, handle: `@${clean}`, reason: null };
}

function suggestUsernameBase(name, fallbackSuffix = '') {
  const ascii = String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s._]/g, ' ')
    .trim();

  const parts = ascii.split(/\s+/).filter(Boolean);
  let base = '';
  if (parts.length >= 2) {
    base = `${parts[0]}.${parts[parts.length - 1]}`;
  } else if (parts.length === 1) {
    base = parts[0];
  } else {
    base = 'estudante';
  }

  base = base
    .replace(/[._]{2,}/g, '.')
    .replace(/^[._]+|[._]+$/g, '')
    .slice(0, 18);

  if (base.length < 3 || RESERVED_USERNAMES.has(base)) {
    base = `aluno${fallbackSuffix || crypto.randomInt(100, 999)}`;
  }

  return base.replace(/^[._]+|[._]+$/g, '');
}

function validatePassword(password) {
  const pwd = String(password || '');
  if (pwd.length < 6) {
    return { valid: false, reason: 'A senha deve ter no mínimo 6 caracteres.' };
  }
  if (pwd.length > 128) {
    return { valid: false, reason: 'A senha excede o limite máximo de caracteres.' };
  }
  return { valid: true, reason: null };
}

function hashPassword(password) {
  const check = validatePassword(password);
  if (!check.valid) {
    throw new Error(check.reason);
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const derived = crypto.scryptSync(String(password || ''), salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch (_) {
    return false;
  }
}

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function base64UrlDecode(input) {
  const normalized = String(input || '')
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + pad, 'base64').toString('utf8');
}

function signSessionToken(student, secret) {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'AJT' }));
  const now = Date.now();
  const payload = base64UrlEncode(
    JSON.stringify({
      sub: student.id,
      u: student.username || '',
      iat: now,
      exp: now + TOKEN_TTL_MS,
    })
  );
  const data = `${header}.${payload}`;
  const sig = crypto
    .createHmac('sha256', secret)
    .update(data)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
  return `${data}.${sig}`;
}

function verifySessionToken(token, secret) {
  if (!token || typeof token !== 'string' || !secret) return null;
  const parts = token.trim().split('.');
  if (parts.length !== 3) return null;
  const [header, payload, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`${header}.${payload}`)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(base64UrlDecode(payload));
    if (!parsed || !parsed.sub || !parsed.exp || Date.now() > Number(parsed.exp)) {
      return null;
    }
    return {
      studentId: String(parsed.sub).trim().toUpperCase(),
      username: parsed.u || '',
      exp: Number(parsed.exp),
    };
  } catch (_) {
    return null;
  }
}

module.exports = {
  normalizeEmail,
  isValidEmail,
  normalizeUsername,
  validateUsername,
  suggestUsernameBase,
  validatePassword,
  hashPassword,
  verifyPassword,
  signSessionToken,
  verifySessionToken,
};
