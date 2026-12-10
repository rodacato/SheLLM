'use strict';

const { timingSafeEqual } = require('node:crypto');
const { sendError, rateLimited } = require('../errors');
const { verify, needsRenewal, setSession, readCookie, isCrossSiteWrite, wantsHtml, isBrowserRequest } = require('./admin-session');
const logger = require('../lib/logger');
const config = require('../config');

function getAdminMaxAttempts() {
  return config.get('SHELLM_ADMIN_MAX_ATTEMPTS');
}
const ADMIN_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
const MAX_TRACKED_IPS = 1000;

// Per-IP failed attempt timestamps
const failedAttempts = new Map();

const WEAK_PASSWORDS = new Set([
  'admin', 'password', 'password1', '123456', '12345678',
  '123456789', '1234567890', 'qwerty', 'letmein', 'welcome',
  'monkey', 'dragon', 'master', 'abc123', 'login',
  'admin123', 'root', 'changeme', 'secret', 'test',
]);

function validatePasswordStrength(password) {
  const warnings = [];
  if (password.length < 12) {
    warnings.push(`SHELLM_ADMIN_PASSWORD is only ${password.length} chars (recommend >= 12)`);
  }
  if (WEAK_PASSWORDS.has(password.toLowerCase())) {
    warnings.push('SHELLM_ADMIN_PASSWORD is a commonly-used weak password');
  }
  return warnings;
}

// A full table fails closed: evicting a tracked IP would reset the lockout of whoever filled it.
function tableFullFor(ip) {
  if (failedAttempts.has(ip) || failedAttempts.size < MAX_TRACKED_IPS) return false;
  pruneFailedAttempts();
  return failedAttempts.size >= MAX_TRACKED_IPS;
}

function isRateLimited(ip) {
  if (tableFullFor(ip)) return Math.ceil(ADMIN_WINDOW_MS / 1000);
  const timestamps = failedAttempts.get(ip);
  if (!timestamps) return 0;

  const now = Date.now();
  const cutoff = now - ADMIN_WINDOW_MS;

  while (timestamps.length > 0 && timestamps[0] <= cutoff) {
    timestamps.shift();
  }

  if (timestamps.length === 0) {
    failedAttempts.delete(ip);
    return 0;
  }

  if (timestamps.length >= getAdminMaxAttempts()) {
    const oldestInWindow = timestamps[0];
    return Math.ceil((oldestInWindow + ADMIN_WINDOW_MS - now) / 1000);
  }

  return 0;
}

function pruneFailedAttempts(now = Date.now()) {
  const cutoff = now - ADMIN_WINDOW_MS;
  for (const [trackedIp, timestamps] of failedAttempts) {
    while (timestamps.length > 0 && timestamps[0] <= cutoff) {
      timestamps.shift();
    }
    if (timestamps.length === 0) {
      failedAttempts.delete(trackedIp);
    }
  }
}

function recordFailedAttempt(ip, now = Date.now()) {
  if (failedAttempts.size >= MAX_TRACKED_IPS && !failedAttempts.has(ip)) {
    pruneFailedAttempts(now);
    if (failedAttempts.size >= MAX_TRACKED_IPS) return;
  }
  if (!failedAttempts.has(ip)) {
    failedAttempts.set(ip, []);
  }
  failedAttempts.get(ip).push(now);
}

let credentials = { password: undefined, expectedUser: null };

// Read from the environment and drop the password from it, so a subprocess cannot inherit it.
// Called once at boot; the login route reuses what it captured.
function loadCredentials() {
  config.markConsumedSecret('SHELLM_ADMIN_PASSWORD');
  credentials = {
    password: process.env.SHELLM_ADMIN_PASSWORD,
    expectedUser: config.get('SHELLM_ADMIN_USER'),
  };
  delete process.env.SHELLM_ADMIN_PASSWORD;
  return credentials;
}

function matches(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const providedBuf = Buffer.from(provided);
  const expectedBuf = Buffer.from(expected);
  return providedBuf.length === expectedBuf.length && timingSafeEqual(providedBuf, expectedBuf);
}

function verifyCredentials(username, password, expectedCreds = credentials) {
  const { password: expected, expectedUser } = expectedCreds;
  if (!expected || !matches(password, expected)) return { ok: false, reason: 'wrong_password' };
  if (expectedUser && !matches(username, expectedUser)) return { ok: false, reason: 'wrong_username' };
  return { ok: true, reason: null };
}

function checkCredentials(username, password) {
  return verifyCredentials(username, password).ok;
}

function adminEnabled() {
  return !!credentials.password;
}

// A browser answers this header with its native credential prompt, which is not the admin login
// page and cannot renew a session cookie.
function challenge(req, res) {
  if (!isBrowserRequest(req)) res.set('WWW-Authenticate', 'Basic realm="shellm-admin"');
}

function createAdminAuth() {
  const expectedCreds = loadCredentials();
  const { password } = expectedCreds;

  // Password strength check at startup
  if (password) {
    const warnings = validatePasswordStrength(password);
    for (const msg of warnings) {
      logger.warn({ event: 'admin_password_weak', message: msg });
    }
    // F-04: Refuse to start with weak password in production
    if (config.get('NODE_ENV') === 'production' && warnings.length > 0) {
      throw new Error(`Refusing to start: admin password is too weak. ${warnings.join('; ')}`);
    }
  }

  if (!password) {
    return (req, res, _next) => {
      sendError(res, { status: 501, code: 'admin_disabled', message: 'SHELLM_ADMIN_PASSWORD not configured' }, req.requestId);
    };
  }

  return (req, res, next) => {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';

    const cookie = readCookie(req);
    if (verify(cookie)) {
      if (isCrossSiteWrite(req)) {
        logger.warn({ event: 'admin_auth_failure', ip, username: null, reason: 'cross_site' });
        return sendError(res, { status: 403, code: 'forbidden', message: 'Cross-site request refused' }, req.requestId);
      }
      if (needsRenewal(cookie)) setSession(req, res);
      return next();
    }

    // Brute-force protection: check rate limit before credential validation
    const retryAfter = isRateLimited(ip);
    if (retryAfter > 0) {
      logger.warn({ event: 'admin_auth_blocked', ip, reason: 'rate_limited' });
      return sendError(res, rateLimited('Too many failed admin login attempts', retryAfter), req.requestId);
    }

    const header = req.headers.authorization || '';
    const match = header.match(/^Basic\s+(\S.*)$/i);

    if (!match) {
      if (wantsHtml(req)) return res.redirect(302, `/admin/login?next=${encodeURIComponent(req.originalUrl)}`);
      // No credentials were offered, so there is nothing to guess and nothing to rate limit.
      // Counting it would let the dashboard's own polling lock the maintainer out once its
      // session cookie expires.
      const expired = !!readCookie(req);
      logger.warn({ event: 'admin_auth_failure', ip, username: null, reason: expired ? 'session_expired' : 'missing_header' });
      challenge(req, res);
      const message = expired ? 'Admin session expired' : 'Missing or invalid Authorization header';
      return sendError(res, { status: 401, code: 'auth_required', message }, req.requestId);
    }

    let decoded;
    try {
      decoded = Buffer.from(match[1], 'base64').toString('utf8');
    } catch {
      recordFailedAttempt(ip);
      logger.warn({ event: 'admin_auth_failure', ip, username: null, reason: 'invalid_encoding' });
      challenge(req, res);
      return sendError(res, { status: 401, code: 'auth_required', message: 'Invalid Basic auth encoding' }, req.requestId);
    }

    const colonIdx = decoded.indexOf(':');
    if (colonIdx === -1) {
      recordFailedAttempt(ip);
      logger.warn({ event: 'admin_auth_failure', ip, username: null, reason: 'invalid_format' });
      challenge(req, res);
      return sendError(res, { status: 401, code: 'auth_required', message: 'Invalid Basic auth format' }, req.requestId);
    }

    const username = decoded.slice(0, colonIdx);
    const providedPassword = decoded.slice(colonIdx + 1);
    const result = verifyCredentials(username, providedPassword, expectedCreds);
    if (!result.ok) {
      recordFailedAttempt(ip);
      logger.warn({ event: 'admin_auth_failure', ip, username, reason: result.reason });
      challenge(req, res);
      return sendError(res, { status: 401, code: 'auth_required', message: 'Invalid credentials' }, req.requestId);
    }

    logger.info({ event: 'admin_auth_success', ip, username });
    next();
  };
}

module.exports = {
  createAdminAuth, failedAttempts, validatePasswordStrength,
  isRateLimited, recordFailedAttempt, pruneFailedAttempts, MAX_TRACKED_IPS,
  checkCredentials, adminEnabled,
};
