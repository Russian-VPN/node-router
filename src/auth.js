import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import { config, passkeys, sessions } from './store.js';
import { ApiError } from './providers.js';

const domain = (process.env.PANEL_DOMAIN || '').toLowerCase();
const dnsLabel = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const publicDomain = new RegExp(`^(?:${dnsLabel}\\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$`);
if (domain && (domain.length > 253 || !publicDomain.test(domain))) {
  throw new Error('Set PANEL_DOMAIN to a DNS hostname, for example panel.example.com (no scheme, port, or path)');
}
export const origin = new URL(domain ? `https://${domain}` : process.env.PANEL_ORIGIN || 'http://localhost:3001');
if (origin.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(origin.hostname)) {
  throw new Error('Use HTTPS for PANEL_ORIGIN outside localhost');
}
const login = process.env.ADMIN_LOGIN || 'admin';
const lifetime = 12 * 3600000;
const cookie = origin.protocol === 'https:' ? '__Host-panel' : 'panel';
const cookieOptions = { sameSite: 'strict', httpOnly: true, secure: origin.protocol === 'https:', path: '/' };
const digest = token => createHash('sha256').update(token).digest('hex');
export function equal(a, b) { return timingSafeEqual(Buffer.from(digest(a), 'hex'), Buffer.from(digest(b), 'hex')); }

let admin = config.get('admin');
if (!admin) {
  const password = process.env.ADMIN_PASSWORD || '';
  if (password.length < 12 || password.length > 256) throw new Error('Set ADMIN_PASSWORD (12–256 characters) for first startup');
  const salt = randomBytes(16).toString('hex');
  admin = { login, salt, hash: scryptSync(password, salt, 64).toString('hex'), userId: randomBytes(32).toString('base64url') };
  config.set('admin', admin);
}

const attempts = new Map();
let globalFailures = [];
const challenges = new Map();
const clean = setInterval(() => {
  const now = Date.now();
  for (const [id, attempt] of attempts) if (attempt.until < now) attempts.delete(id);
  for (const [id, challenge] of challenges) if (challenge.until < now) challenges.delete(id);
  for (const session of sessions.all()) if (session.until < now) sessions.delete(session.id);
}, 60000);
clean.unref();

function rateLimit(req) {
  const now = Date.now();
  globalFailures = globalFailures.filter(time => time > now - 600000);
  const previous = attempts.get(req.ip);
  if (globalFailures.length >= 60 || (previous?.until > now && previous.count >= 10)) {
    throw new ApiError(429, 'Слишком много попыток. Попробуйте позже.');
  }
  return () => {
    globalFailures.push(now);
    attempts.set(req.ip, { count: (previous?.until > now ? previous.count : 0) + 1, until: now + 600000 });
  };
}

export function session(req) {
  const value = req.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(`${cookie}=`))?.slice(cookie.length + 1);
  if (!value || !/^[\w-]{43}$/.test(value)) return null;
  const saved = sessions.get(digest(value));
  return saved?.until > Date.now() ? saved : null;
}

export function auth(req, _res, next) {
  req.panelSession = session(req);
  if (!req.panelSession) throw new ApiError(401, 'Войдите в панель');
  next();
}

function signIn(req, res) {
  const previous = session(req);
  if (previous) sessions.delete(previous.id);
  const token = randomBytes(32).toString('base64url');
  const id = digest(token);
  sessions.set(id, { id, until: Date.now() + lifetime });
  res.cookie(cookie, token, { ...cookieOptions, maxAge: lifetime }).json({ login: admin.login });
}

function issue(type, challenge, sessionId) {
  if (challenges.size >= 1000) throw new ApiError(429, 'Слишком много запросов passkey');
  const id = randomBytes(24).toString('base64url');
  challenges.set(id, { type, challenge, sessionId, until: Date.now() + 120000 });
  return id;
}

function consume(id, type, sessionId) {
  const saved = challenges.get(id);
  if (!saved || saved.type !== type || saved.sessionId !== sessionId || saved.until < Date.now()) {
    throw new ApiError(400, 'Срок действия запроса passkey истёк');
  }
  challenges.delete(id);
  return saved.challenge;
}

export function authenticationRoutes(app) {
  app.post('/api/auth/login', (req, res) => {
    const failure = rateLimit(req);
    const { login, password } = req.body || {};
    const provided = typeof password === 'string' && password.length <= 256 ? password : '';
    const hash = scryptSync(provided, admin.salt, 64);
    if (!timingSafeEqual(hash, Buffer.from(admin.hash, 'hex')) || login !== admin.login) {
      failure();
      throw new ApiError(401, 'Неверный логин или пароль');
    }
    signIn(req, res);
  });
  app.get('/api/auth/session', auth, (_req, res) => res.json({ login: admin.login }));
  app.post('/api/auth/logout', auth, (req, res) => {
    sessions.delete(req.panelSession.id);
    res.clearCookie(cookie, cookieOptions).json({ ok: true });
  });
  app.post('/api/auth/passkey/options', async (req, res) => {
    rateLimit(req);
    const options = await generateAuthenticationOptions({ rpID: origin.hostname, userVerification: 'required' });
    res.json({ options, id: issue('login', options.challenge) });
  });
  app.post('/api/auth/passkey/verify', async (req, res) => {
    const failure = rateLimit(req);
    const { id, response } = req.body || {};
    const expectedChallenge = consume(id, 'login');
    const credential = typeof response?.id === 'string' ? passkeys.get(response.id) : null;
    try {
      if (!credential) throw new Error('Unknown credential');
      const result = await verifyAuthenticationResponse({ response, expectedChallenge, expectedOrigin: origin.origin,
        expectedRPID: origin.hostname, requireUserVerification: true,
        credential: { ...credential, publicKey: Buffer.from(credential.publicKey, 'base64url') } });
      if (!result.verified) throw new Error('Unverified');
      passkeys.set(credential.id, { ...credential, counter: result.authenticationInfo.newCounter });
    } catch {
      failure();
      throw new ApiError(401, 'Не удалось подтвердить passkey');
    }
    signIn(req, res);
  });
  app.get('/api/passkeys', auth, (_req, res) => res.json(passkeys.all().map(({ id, name, createdAt }) => ({ id, name, createdAt }))));
  app.post('/api/passkeys/options', auth, async (req, res) => {
    const options = await generateRegistrationOptions({ rpName: 'Node Router', rpID: origin.hostname,
      userName: admin.login, userID: Buffer.from(admin.userId, 'base64url'),
      attestationType: 'none', authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      excludeCredentials: passkeys.all().map(({ id, transports }) => ({ id, transports })) });
    res.json({ options, id: issue('register', options.challenge, req.panelSession.id) });
  });
  app.post('/api/passkeys', auth, async (req, res) => {
    const { id, response, name } = req.body || {};
    const expectedChallenge = consume(id, 'register', req.panelSession.id);
    try {
      const result = await verifyRegistrationResponse({ response, expectedChallenge, expectedOrigin: origin.origin,
        expectedRPID: origin.hostname, requireUserVerification: true });
      if (!result.verified) throw new Error('Unverified');
      const credential = result.registrationInfo.credential;
      passkeys.set(credential.id, { ...credential, publicKey: Buffer.from(credential.publicKey).toString('base64url'),
        name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 100) : 'Passkey', createdAt: Date.now() });
    } catch { throw new ApiError(400, 'Не удалось зарегистрировать passkey'); }
    res.status(201).json({ ok: true });
  });
  app.delete('/api/passkeys/:id', auth, (req, res) => {
    passkeys.delete(req.params.id);
    res.json({ ok: true });
  });
}
