import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { chromium } from '@playwright/test';
import {
  assertApiSharesAdminOrigin,
  createAdminApiClient,
  DEV_SESSION_COOKIE_NAME,
  isWithinAdmin,
  obtainAdminSession,
  selectDevSessionCookies,
  type AdminSession,
  type AdminSessionCookie,
} from '../e2e/utils/adminAuth';
import { verifyAdminPostList } from '../e2e/utils/awsCleanup';
import {
  blockForeignNavigation,
  loginRedirectsStayOnAdmin,
} from '../e2e/utils/devAuth';
import { SafeE2EError } from '../e2e/utils/safeErrors';

/**
 * tests/e2e/utils/adminAuth.ts の admin API クライアントとログイン経路。
 *
 * Deploy 48976949701 の global-teardown は独立した APIRequestContext で Bearer だけを
 * 送り、DEV の CloudFront (viewer-guard.js.tftpl) が Basic/Cookie 無しとして 401 を
 * 返していた。ここではローカルの HTTP サーバーで同じゲートを模し、実際の Playwright
 * (APIRequestContext と Chromium) が何を送るかをリクエスト単位で確かめる。値はすべて架空。
 */

const SESSION_VALUE = 'fake-session-value-q1';
const ID_TOKEN = 'fake-id-token-q1';
const BASIC_USER = 'fake-basic-user-q1';
const BASIC_PASS = 'fake-basic-pass-q1';
const EMAIL = 'fake-admin-q1@example.invalid';
const PASSWORD = 'FakePassword-q1';
const BASIC = `Basic ${Buffer.from(`${BASIC_USER}:${BASIC_PASS}`).toString('base64')}`;

type Seen = {
  server: 'admin' | 'otherHost' | 'otherPort';
  method: string;
  path: string;
  auth: string | null;
  cookie: string | null;
};

const seen: Seen[] = [];
let mode: 'normal' | 'foreignLogin' | 'reset' | 'html' = 'normal';
const servers: http.Server[] = [];
let adminURL: string;
let otherHostURL: string;
let otherPortURL: string;

function listen(
  name: Seen['server'],
  host: string,
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<string> {
  const server = http.createServer((req, res) => {
    seen.push({
      server: name,
      method: req.method ?? '',
      path: new URL(req.url ?? '/', 'http://x').pathname,
      auth: req.headers.authorization ?? null,
      cookie: req.headers.cookie ?? null,
    });
    handler(req, res);
  });
  servers.push(server);
  return new Promise((resolve) =>
    server.listen(0, host, () =>
      resolve(`http://${host}:${(server.address() as AddressInfo).port}`)
    )
  );
}

const loginHtml = `<!doctype html><html><body>
<input data-testid="email-input"><input data-testid="password-input" type="password">
<button data-testid="login-button" onclick="
  var e=document.querySelector('[data-testid=email-input]').value;
  var p=document.querySelector('[data-testid=password-input]').value;
  if(e==='${EMAIL}'&&p==='${PASSWORD}'){sessionStorage.setItem('auth_session_token','${ID_TOKEN}');location.href='dashboard'}
  else{document.getElementById('err').style.display='block'}">login</button>
<div id="err" data-testid="error-message" style="display:none">invalid</div></body></html>`;

function page(res: http.ServerResponse, body: string, extra = {}) {
  res.writeHead(200, { 'content-type': 'text/html', ...extra });
  res.end(body);
}

beforeAll(async () => {
  // 別ホスト (Cookie はホスト単位) と、同じホストの別ポート (Cookie はポートで分離されない)
  otherHostURL = await listen('otherHost', 'localhost', (_req, res) =>
    page(res, '<h1>other host</h1>')
  );
  otherPortURL = await listen('otherPort', '127.0.0.1', (req, res) => {
    if (req.url?.endsWith('/login')) return page(res, loginHtml);
    page(res, '<h1>foreign dashboard</h1>');
  });
  adminURL = await listen('admin', '127.0.0.1', (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const basic = req.headers.authorization === BASIC;
    const gate = (req.headers.cookie ?? '')
      .split(/;\s*/)
      .includes(`${DEV_SESSION_COOKIE_NAME}=${SESSION_VALUE}`);
    if (!basic && !gate) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="DEV"' });
      return res.end();
    }
    if (url.pathname.startsWith('/admin')) {
      const cookie = basic
        ? {
            'set-cookie': `${DEV_SESSION_COOKIE_NAME}=${SESSION_VALUE}; Path=/; Secure; HttpOnly; SameSite=Strict`,
          }
        : {};
      if (mode === 'foreignLogin' && url.pathname.endsWith('/login')) {
        res.writeHead(302, {
          ...cookie,
          location: `${otherPortURL}/admin/login`,
        });
        return res.end();
      }
      return page(
        res,
        url.pathname.endsWith('/dashboard') ? '<h1>dashboard</h1>' : loginHtml,
        cookie
      );
    }
    if (url.pathname === '/api/redirect-out') {
      res.writeHead(302, { location: `${otherHostURL}/api/admin/posts` });
      return res.end();
    }
    const apiAuth = basic ? null : req.headers.authorization;
    if (apiAuth !== `Bearer ${ID_TOKEN}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end('{"message":"Unauthorized"}');
    }
    if (mode === 'reset') return req.socket.destroy();
    if (mode === 'html') return page(res, '<html>login</html>');
    const status = url.searchParams.get('publishStatus');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        items: [{ id: `e-${status}`, title: `[E2E-TEST] ${status}` }],
      })
    );
  });
});

afterAll(() => {
  for (const s of servers) s.close();
});

function cookie(over: Partial<AdminSessionCookie> = {}): AdminSessionCookie {
  return {
    name: DEV_SESSION_COOKIE_NAME,
    value: SESSION_VALUE,
    domain: '127.0.0.1',
    path: '/',
    expires: -1,
    httpOnly: true,
    secure: false,
    sameSite: 'Strict',
    ...over,
  };
}

function session(over: Partial<AdminSession> = {}): AdminSession {
  return { idToken: ID_TOKEN, cookies: [cookie()], ...over };
}

async function withClient<T>(
  fn: (c: Awaited<ReturnType<typeof createAdminApiClient>>) => Promise<T>,
  s: AdminSession = session(),
  options: { readOnly?: boolean } = {}
): Promise<T> {
  const client = await createAdminApiClient(
    `${adminURL}/admin/`,
    `${adminURL}/api`,
    s,
    undefined,
    options
  );
  try {
    return await fn(client);
  } finally {
    await client.dispose();
  }
}

function expectNoSecrets(text: string) {
  for (const secret of [ID_TOKEN, SESSION_VALUE, BASIC, EMAIL, PASSWORD]) {
    expect(text).not.toContain(secret);
  }
}

describe('selectDevSessionCookies', () => {
  test('keeps only the host-only DEV gate cookie for the admin host', () => {
    const picked = selectDevSessionCookies(
      [
        cookie({ domain: 'dev.example.test' }),
        cookie({ domain: '.dev.example.test' }), // domain 属性付き (サブドメインにも送られる)
        cookie({ domain: 'other.example.test' }),
        cookie({ domain: 'dev.example.test', name: 'unrelated' }),
        cookie({ domain: 'dev.example.test', path: '/admin' }),
      ],
      'https://dev.example.test/admin/'
    );
    expect(picked.map((c) => [c.name, c.domain, c.path])).toEqual([
      [DEV_SESSION_COOKIE_NAME, 'dev.example.test', '/'],
    ]);
  });
});

describe('origin checks', () => {
  test('assertApiSharesAdminOrigin accepts same-origin and rejects another origin or port', () => {
    const admin = 'https://dev.example.test/admin/';
    expect(() =>
      assertApiSharesAdminOrigin(admin, 'https://dev.example.test/api')
    ).not.toThrow();
    expect(() =>
      assertApiSharesAdminOrigin(admin, 'https://api.example.test/api')
    ).toThrow('Refusing to send admin credentials');
    expect(() =>
      assertApiSharesAdminOrigin(admin, 'https://dev.example.test:8443/api')
    ).toThrow('Refusing to send admin credentials');
  });

  test('isWithinAdmin requires the same scheme, host, port and admin path', () => {
    const admin = 'https://dev.example.test/admin/';
    expect(isWithinAdmin('https://dev.example.test/admin/login', admin)).toBe(
      true
    );
    expect(
      isWithinAdmin('https://dev.example.test:444/admin/login', admin)
    ).toBe(false);
    expect(isWithinAdmin('http://dev.example.test/admin/login', admin)).toBe(
      false
    );
    expect(isWithinAdmin('https://evil.example.test/admin/login', admin)).toBe(
      false
    );
    expect(isWithinAdmin('https://dev.example.test/login', admin)).toBe(false);
    expect(isWithinAdmin('not a url', admin)).toBe(false);
  });
});

describe('createAdminApiClient (local HTTP, Playwright request context)', () => {
  test('pre-fix shape: Bearer alone is rejected by the DEV gate (401)', async () => {
    mode = 'normal';
    seen.length = 0;
    await withClient(
      async (c) => {
        await expect(
          verifyAdminPostList(c.http, `${adminURL}/api`, ID_TOKEN)
        ).rejects.toThrow('returned 401');
      },
      session({ cookies: [] })
    );
    expect(seen[0]).toMatchObject({ auth: `Bearer ${ID_TOKEN}`, cookie: null });
  });

  test('sends Bearer and the DEV gate cookie to the admin origin and the list succeeds', async () => {
    mode = 'normal';
    seen.length = 0;
    const result = await withClient((c) =>
      verifyAdminPostList(c.http, `${adminURL}/api`, ID_TOKEN)
    );
    expect(result.leftoverTestPosts).toBe(2);
    expect(seen.map((s) => [s.method, s.path])).toEqual([
      ['GET', '/api/admin/posts'],
      ['GET', '/api/admin/posts'],
    ]);
    for (const s of seen) {
      expect(s.auth).toBe(`Bearer ${ID_TOKEN}`);
      expect(s.cookie).toBe(`${DEV_SESSION_COOKIE_NAME}=${SESSION_VALUE}`);
    }
  });

  test('does not follow a redirect to another origin (no Bearer or cookie forwarded)', async () => {
    mode = 'normal';
    seen.length = 0;
    await withClient(async (c) => {
      const resp = await c.http.get(`${adminURL}/api/redirect-out`, {
        headers: { Authorization: `Bearer ${ID_TOKEN}` },
      });
      expect(resp.status()).toBe(302);
      expect(resp.ok()).toBe(false);
    });
    expect(seen.filter((s) => s.server !== 'admin')).toEqual([]);
  });

  test('refuses requests to another host, another port or outside the API path before sending', async () => {
    mode = 'normal';
    seen.length = 0;
    await withClient(async (c) => {
      for (const url of [
        `${otherHostURL}/api/admin/posts`,
        `${otherPortURL}/api/admin/posts`,
        `${adminURL}/admin/login`,
        `${adminURL}/apix/admin/posts`,
      ]) {
        const error = await c.http
          .get(url, { headers: { Authorization: `Bearer ${ID_TOKEN}` } })
          .then(
            () => null,
            (e: unknown) => e
          );
        expect(error).toBeInstanceOf(SafeE2EError);
        expect((error as SafeE2EError).kind).toBe('refused');
      }
    });
    expect(seen).toEqual([]);
  });

  test('a read-only client refuses DELETE without sending it', async () => {
    mode = 'normal';
    seen.length = 0;
    await withClient(
      async (c) => {
        await expect(
          c.http.delete(`${adminURL}/api/admin/posts/e-draft`, {
            headers: { Authorization: `Bearer ${ID_TOKEN}` },
          })
        ).rejects.toThrow('read-only');
      },
      session(),
      { readOnly: true }
    );
    expect(seen).toEqual([]);
  });

  test('a dropped connection becomes a SafeE2EError without the Bearer or cookie', async () => {
    mode = 'reset';
    const error = await withClient((c) =>
      verifyAdminPostList(c.http, `${adminURL}/api`, ID_TOKEN).then(
        () => null,
        (e: unknown) => e
      )
    );
    mode = 'normal';
    expect(error).toBeInstanceOf(SafeE2EError);
    expect((error as SafeE2EError).kind).toBe('network');
    expect(JSON.stringify(error)).not.toContain(ID_TOKEN);
    expectNoSecrets(`${(error as Error).message}\n${(error as Error).stack}`);
    expect((error as Error).cause).toBeUndefined();
  });

  test('a 200 HTML body is an invalid response, not an empty list', async () => {
    mode = 'html';
    const error = await withClient((c) =>
      verifyAdminPostList(c.http, `${adminURL}/api`, ID_TOKEN).then(
        () => null,
        (e: unknown) => e
      )
    );
    mode = 'normal';
    expect((error as SafeE2EError).kind).toBe('invalid-response');
    expectNoSecrets((error as Error).message);
  });

  test('refuses a cross-origin API base without creating a request context', async () => {
    let created = false;
    await expect(
      createAdminApiClient(
        `${adminURL}/admin/`,
        `${otherHostURL}/api`,
        session(),
        async () => {
          created = true;
          throw new Error('must not be called');
        }
      )
    ).rejects.toThrow('Refusing to send admin credentials');
    expect(created).toBe(false);
  });

  test('passes cookies in memory and disables redirects on the context', async () => {
    let options: unknown;
    await createAdminApiClient(
      `${adminURL}/admin/`,
      `${adminURL}/api`,
      session(),
      async (o) => {
        options = o;
        return { dispose: async () => {} } as never;
      }
    );
    expect(options).toEqual({
      storageState: { cookies: [cookie()], origins: [] },
      maxRedirects: 0,
    });
  });
});

describe('obtainAdminSession (local HTTP, Chromium)', () => {
  const basicAuth = { username: BASIC_USER, password: BASIC_PASS };

  test('returns the ID token and the host-only DEV cookie after a normal login', async () => {
    mode = 'normal';
    seen.length = 0;
    const result = await obtainAdminSession(
      `${adminURL}/admin/`,
      EMAIL,
      PASSWORD,
      { basicAuth }
    );
    expect(result?.idToken).toBe(ID_TOKEN);
    expect(result?.cookies.map((c) => [c.name, c.domain])).toEqual([
      [DEV_SESSION_COOKIE_NAME, '127.0.0.1'],
    ]);
    expect(seen.filter((s) => s.server !== 'admin')).toEqual([]);
  }, 30000);

  test('stops before typing credentials when the login page redirects to another port', async () => {
    mode = 'foreignLogin';
    seen.length = 0;
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (m: string) => warnings.push(m);
    try {
      const result = await obtainAdminSession(
        `${adminURL}/admin/`,
        EMAIL,
        PASSWORD,
        { basicAuth }
      );
      expect(result).toBeNull();
    } finally {
      console.warn = warn;
      mode = 'normal';
    }
    // ブラウザも転送先へ行かない (同じホストの別ポートにも Cookie・Basic を送らない)
    expect(seen.filter((s) => s.server !== 'admin')).toEqual([]);
    expect(warnings.join('\n')).toContain('outside the admin origin');
    expectNoSecrets(warnings.join('\n'));
  }, 30000);
});

describe('devAuth helpers shared with the spec login (local HTTP, Chromium)', () => {
  test('loginRedirectsStayOnAdmin checks each redirect hop without following it', async () => {
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({
        httpCredentials: {
          username: BASIC_USER,
          password: BASIC_PASS,
          origin: adminURL,
        },
      });
      const admin = `${adminURL}/admin/`;
      seen.length = 0;
      mode = 'normal';
      expect(
        await loginRedirectsStayOnAdmin(context, `${admin}login`, admin)
      ).toBe(true);
      mode = 'foreignLogin';
      expect(
        await loginRedirectsStayOnAdmin(context, `${admin}login`, admin)
      ).toBe(false);
      // 開始 URL が admin 外なら送信しない
      expect(
        await loginRedirectsStayOnAdmin(
          context,
          `${otherPortURL}/admin/login`,
          admin
        )
      ).toBe(false);
      expect(seen.filter((x) => x.server !== 'admin')).toEqual([]);
    } finally {
      mode = 'normal';
      await browser.close();
    }
  }, 30000);

  test('blockForeignNavigation aborts a top-level navigation to another port before it is sent', async () => {
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext();
      const nav = await blockForeignNavigation(context, `${adminURL}/admin/`);
      const pg = await context.newPage();
      seen.length = 0;
      await pg.goto(`${otherPortURL}/admin/login`).catch(() => undefined);
      expect(nav.blocked()).toBe(true);
      expect(seen.filter((x) => x.server !== 'admin')).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30000);

  test('AdminLoginPage checks the origin before navigating, typing and submitting (real environment only)', () => {
    // spec のログインは Playwright のテストランナー (test.info()) 上でだけ動くので、
    // 実ブラウザでの確認は README の手順 (架空サーバー) で行い、ここでは配線を固定する
    const src = readFileSync(
      resolve(import.meta.dir, '../e2e/pages/AdminLoginPage.ts'),
      'utf8'
    );
    expect(src).toContain("process.env.VITE_ENABLE_MSW_MOCK !== 'false'");
    expect(src).toMatch(/loginRedirectsStayOnAdmin\(/);
    expect(src).toMatch(/blockForeignNavigation\(context, base\)/);
    for (const stage of [
      'filling the form',
      'entering the email',
      'entering the password',
      'submitting the form',
    ]) {
      expect(src).toContain(`this.assertOnAdmin('${stage}')`);
    }
    // 入力・送信の直前に確認している
    expect(src).toMatch(
      /assertOnAdmin\('entering the email'\);\s*await this\.fill\(this\.selectors\.emailInput/
    );
    expect(src).toMatch(
      /assertOnAdmin\('entering the password'\);\s*await this\.fill\(this\.selectors\.passwordInput/
    );
    expect(src).toMatch(
      /assertOnAdmin\('submitting the form'\);\s*await this\.click\(this\.selectors\.loginButton/
    );
  });
});
