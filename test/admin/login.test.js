const { describe, it, before, beforeEach, after, mock } = require('node:test');
const assert = require('node:assert/strict');

const PASSWORD = 'correct-horse-battery-staple';

describe('admin login', () => {
  let request;
  let app;
  let session;

  before(() => {
    mock.module('dotenv', { namedExports: { config: () => {} }, defaultExport: { config: () => {} } });
    for (const key of Object.keys(require.cache)) {
      if (key.includes('/src/') || key.includes('dotenv')) delete require.cache[key];
    }

    process.env.SHELLM_ADMIN_PASSWORD = PASSWORD;
    process.env.SHELLM_ADMIN_USER = 'admin';

    const { initDb, closeDb } = require('../../src/db');
    try { closeDb(); } catch { /* not open */ }
    initDb(':memory:');

    request = require('supertest');
    app = require('../../src/app');
    session = require('../../src/middleware/admin-session');
  });

  beforeEach(() => {
    require('../../src/middleware/admin-auth').failedAttempts.clear();
  });

  after(() => {
    delete process.env.SHELLM_ADMIN_USER;
    require('../../src/db').closeDb();
  });

  function cookieFrom(res) {
    const header = res.headers['set-cookie'] || [];
    return header.find((c) => c.startsWith(`${session.COOKIE_NAME}=`));
  }

  async function login() {
    const res = await request(app).post('/admin/login').type('form')
      .send({ username: 'admin', password: PASSWORD, next: '/admin/dashboard/' });
    return { res, cookie: cookieFrom(res) };
  }

  it('serves a login page instead of a browser dialog', async () => {
    const res = await request(app).get('/admin/login');
    assert.strictEqual(res.status, 200);
    assert.match(res.headers['content-type'], /text\/html/);
    assert.match(res.text, /<form method="post" action="\/admin\/login">/);
  });

  it('rejects a wrong password without setting a cookie', async () => {
    const res = await request(app).post('/admin/login').type('form')
      .send({ username: 'admin', password: 'wrong-password' });
    assert.strictEqual(res.status, 401);
    assert.strictEqual(cookieFrom(res), undefined);
    assert.match(res.text, /Invalid credentials/);

    const wrongUser = await request(app).post('/admin/login').type('form')
      .send({ username: 'someone-else', password: PASSWORD });
    assert.strictEqual(wrongUser.status, 401);
    assert.strictEqual(cookieFrom(wrongUser), undefined);
  });

  it('logs in and reaches the dashboard and the admin API', async () => {
    const { res, cookie } = await login();
    assert.strictEqual(res.status, 302);
    assert.strictEqual(res.headers.location, '/admin/dashboard/');
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Lax/i);
    assert.match(cookie, /Max-Age=604800/i, 'the session lasts seven days');
    assert.match(cookie, /Path=\/admin/i);

    const dashboard = await request(app).get('/admin/dashboard/').set('Cookie', cookie);
    assert.strictEqual(dashboard.status, 200);

    const keys = await request(app).get('/admin/keys').set('Cookie', cookie);
    assert.strictEqual(keys.status, 200);
  });

  it('refuses a tampered or expired session', async () => {
    const { cookie } = await login();
    const value = cookie.split(';')[0].split('=')[1];
    const [payload, signature] = value.split('.');

    const tampered = `${session.COOKIE_NAME}=${payload}.${signature.slice(0, -2)}xx`;
    const forged = `${session.COOKIE_NAME}=${Buffer.from(JSON.stringify({ exp: Date.now() + 1e9 })).toString('base64url')}.${signature}`;
    const expired = `${session.COOKIE_NAME}=${session.issue(Date.now() - session.TTL_MS - 1000)}`;

    for (const bad of [tampered, forged, expired]) {
      const res = await request(app).get('/admin/keys').set('Cookie', bad);
      assert.strictEqual(res.status, 401, bad.slice(0, 40));
    }
  });

  it('treats an undecodable session cookie as no session, not a server error', async () => {
    const malformed = `${session.COOKIE_NAME}=%E0%A4%A`;

    const api = await request(app).get('/admin/keys').set('Cookie', malformed);
    assert.strictEqual(api.status, 401);

    const page = await request(app).get('/admin/login').set('Cookie', malformed);
    assert.strictEqual(page.status, 200, 'the operator can still sign in again');
  });

  it('renews a session that is in use, and leaves a fresh one alone', async () => {
    const issuedTwoHoursAgo = session.issue(Date.now() - 2 * 60 * 60 * 1000);
    const used = await request(app).get('/admin/keys').set('Cookie', `${session.COOKIE_NAME}=${issuedTwoHoursAgo}`);
    assert.strictEqual(used.status, 200);
    const renewed = cookieFrom(used);
    assert.ok(renewed, 'a session in use was not extended');
    assert.match(renewed, /Max-Age=604800/i);

    const { cookie } = await login();
    const fresh = await request(app).get('/admin/keys').set('Cookie', cookie.split(';')[0]);
    assert.strictEqual(cookieFrom(fresh), undefined, 'every poll rewrote the cookie');
  });

  it('does not renew a session that has already expired', async () => {
    const expired = session.issue(Date.now() - session.TTL_MS - 1000);
    const res = await request(app).get('/admin/keys').set('Cookie', `${session.COOKIE_NAME}=${expired}`);
    assert.strictEqual(res.status, 401);
    assert.strictEqual(cookieFrom(res), undefined);
  });

  it('still accepts Basic auth for scripts', async () => {
    const res = await request(app).get('/admin/keys').auth('admin', PASSWORD);
    assert.strictEqual(res.status, 200);

    const wrong = await request(app).get('/admin/keys').auth('admin', 'wrong-password');
    assert.strictEqual(wrong.status, 401);
    assert.match(wrong.headers['www-authenticate'], /Basic/);
  });

  it('refuses a cross-site state-changing request', async () => {
    const { cookie } = await login();

    const crossSite = await request(app).post('/admin/keys')
      .set('Cookie', cookie).set('Sec-Fetch-Site', 'cross-site')
      .send({ name: 'from-another-site' });
    assert.strictEqual(crossSite.status, 403);

    const sameOrigin = await request(app).post('/admin/keys')
      .set('Cookie', cookie).set('Sec-Fetch-Site', 'same-origin')
      .send({ name: 'from-the-dashboard' });
    assert.strictEqual(sameOrigin.status, 201);
  });

  it('sends browsers to the login page and API clients a 401', async () => {
    const browser = await request(app).get('/admin/dashboard/').set('Accept', 'text/html');
    assert.strictEqual(browser.status, 302);
    assert.strictEqual(browser.headers.location, '/admin/login?next=%2Fadmin%2Fdashboard%2F');

    const api = await request(app).get('/admin/keys');
    assert.strictEqual(api.status, 401);
    assert.strictEqual(api.body.error, 'auth_required');
  });

  // A locked-out operator is who most needs a page. The rate-limited POST answered with raw JSON,
  // so the browser rendered an error object at the one moment there was nothing else to look at.
  it('shows a locked-out browser the page, and still answers a script with JSON', async () => {
    const attempt = (accept) => request(app).post('/admin/login').type('form').set('Accept', accept)
      .send({ username: 'admin', password: 'wrong-password' });

    for (let i = 0; i < 5; i++) await attempt('application/json');

    const browser = await attempt('text/html');
    assert.strictEqual(browser.status, 429);
    assert.match(browser.headers['content-type'], /text\/html/);
    assert.match(browser.headers['retry-after'] || '', /^\d+$/, 'the page lost the Retry-After header');
    assert.match(browser.text, /<form method="post" action="\/admin\/login">/);
    assert.match(browser.text, /Try again in \d+s/);

    const script = await attempt('application/json');
    assert.strictEqual(script.status, 429);
    assert.strictEqual(script.body.error, 'rate_limited');
    assert.ok(script.headers['retry-after'], 'a script lost the Retry-After header');
  });

  // An empty username spent one of the five attempts before the rate limit: the browser sent it.
  it('asks the browser to refuse an empty username before it costs an attempt', async () => {
    const page = (await request(app).get('/admin/login')).text;
    assert.match(/<input id="username"[^>]*>/.exec(page)[0], /\brequired\b/);
    assert.match(/<input id="username"[^>]*>/.exec(page)[0], /\bautofocus\b/, 'a fresh page starts at the username');
  });

  it('returns JSON 401 on wrong credentials for non-HTML clients and HTML 401 for browsers', async () => {
    const jsonRes = await request(app).post('/admin/login').type('form')
      .set('Accept', 'application/json')
      .send({ username: 'admin', password: 'wrong-password' });
    assert.strictEqual(jsonRes.status, 401);
    assert.match(jsonRes.headers['content-type'], /application\/json/);
    assert.strictEqual(jsonRes.body.error, 'auth_required');
    assert.strictEqual(jsonRes.body.message, 'Invalid credentials');
    assert.strictEqual(cookieFrom(jsonRes), undefined);

    const htmlRes = await request(app).post('/admin/login').type('form')
      .set('Accept', 'text/html')
      .send({ username: 'admin', password: 'wrong-password' });
    assert.strictEqual(htmlRes.status, 401);
    assert.match(htmlRes.headers['content-type'], /text\/html/);
    assert.match(htmlRes.text, /<p class="error" role="alert">Invalid credentials<\/p>/);
  });

  it('rejects non-string credentials with 401 and counts them toward rate limiting', async () => {
    const nullPass = await request(app).post('/admin/login')
      .set('Accept', 'application/json')
      .send({ username: 'admin', password: null });
    assert.strictEqual(nullPass.status, 401);
    assert.strictEqual(nullPass.body.error, 'auth_required');
    assert.strictEqual(cookieFrom(nullPass), undefined);

    const arrayUser = await request(app).post('/admin/login')
      .set('Accept', 'application/json')
      .send({ username: ['a', 'b'], password: 123 });
    assert.strictEqual(arrayUser.status, 401);
    assert.strictEqual(arrayUser.body.error, 'auth_required');

    // Duplicate urlencoded fields arrive as arrays and must still render 401 HTML cleanly
    const dupForm = await request(app).post('/admin/login')
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .set('Accept', 'text/html')
      .send('username=a&username=b&password=x&password=y');
    assert.strictEqual(dupForm.status, 401);
    assert.match(dupForm.text, /Invalid credentials/);

    // 3 non-string failures above + 2 more = 5, so the 6th hits 429 rate_limited
    for (let i = 0; i < 2; i++) {
      const res = await request(app).post('/admin/login')
        .set('Accept', 'application/json')
        .send({ username: 'admin', password: null });
      assert.strictEqual(res.status, 401);
    }
    const blocked = await request(app).post('/admin/login')
      .set('Accept', 'application/json')
      .send({ username: 'admin', password: null });
    assert.strictEqual(blocked.status, 429);
    assert.strictEqual(blocked.body.error, 'rate_limited');
  });

  it('keeps the username after a refusal and puts the cursor on the password', async () => {
    const res = await request(app).post('/admin/login').type('form')
      .set('Accept', 'text/html')
      .send({ username: 'ad"min<x>', password: 'wrong-password' });
    assert.strictEqual(res.status, 401);

    const user = /<input id="username"[^>]*>/.exec(res.text)[0];
    const pass = /<input id="password"[^>]*>/.exec(res.text)[0];
    assert.match(user, /value="ad&quot;min&lt;x&gt;"/, 'the username came back unescaped, or not at all');
    assert.doesNotMatch(user, /autofocus/);
    assert.match(pass, /autofocus/, 'the operator has to click back into the one field that was wrong');
  });

  it('announces the refusal to a screen reader', async () => {
    const res = await request(app).post('/admin/login').type('form')
      .set('Accept', 'text/html')
      .send({ username: 'admin', password: 'wrong-password' });
    assert.match(res.text, /<p class="error" role="alert">Invalid credentials<\/p>/);
  });

  it('logs out and invalidates the browser session', async () => {
    const { cookie } = await login();
    const res = await request(app).post('/admin/logout').set('Cookie', cookie).set('Accept', 'text/html');
    assert.strictEqual(res.status, 302);
    assert.match(cookieFrom(res), /shellm_admin=;/);
  });

  it('sets admin security headers on /admin/login and /admin/logout', async () => {
    const assertHeaders = (res, label) => {
      assert.strictEqual(res.headers['x-frame-options'], 'DENY', `${label}: X-Frame-Options`);
      assert.strictEqual(res.headers['x-content-type-options'], 'nosniff', `${label}: X-Content-Type-Options`);
      assert.strictEqual(res.headers['referrer-policy'], 'no-referrer', `${label}: Referrer-Policy`);
      assert.strictEqual(res.headers['cache-control'], 'no-store', `${label}: Cache-Control`);
      assert.match(res.headers['content-security-policy'] || '', /frame-ancestors 'none'/, `${label}: CSP frame-ancestors`);
    };

    const getLogin = await request(app).get('/admin/login');
    assert.strictEqual(getLogin.status, 200);
    assertHeaders(getLogin, 'GET /admin/login');

    const postLogin = await request(app).post('/admin/login').type('form')
      .send({ username: 'admin', password: 'wrong-password' });
    assert.strictEqual(postLogin.status, 401);
    assertHeaders(postLogin, 'POST /admin/login');

    const postLogout = await request(app).post('/admin/logout').set('Sec-Fetch-Site', 'same-origin');
    assert.strictEqual(postLogout.status, 200);
    assertHeaders(postLogout, 'POST /admin/logout');
  });

  it('refuses a cross-site logout without clearing the session cookie', async () => {
    const { cookie } = await login();

    const crossSite = await request(app).post('/admin/logout')
      .set('Cookie', cookie).set('Sec-Fetch-Site', 'cross-site');
    assert.strictEqual(crossSite.status, 403);
    assert.strictEqual(crossSite.body.error, 'forbidden');
    assert.strictEqual(cookieFrom(crossSite), undefined, 'cross-site logout must not clear the session');

    const stillLoggedIn = await request(app).get('/admin/keys').set('Cookie', cookie);
    assert.strictEqual(stillLoggedIn.status, 200);

    const sameOrigin = await request(app).post('/admin/logout')
      .set('Cookie', cookie).set('Sec-Fetch-Site', 'same-origin');
    assert.strictEqual(sameOrigin.status, 200);
    assert.deepStrictEqual(sameOrigin.body, { logged_out: true });
    assert.match(cookieFrom(sameOrigin), /shellm_admin=;/);
  });
});
