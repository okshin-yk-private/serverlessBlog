import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  assertApiSharesAdminOrigin,
  createAdminApiClient,
  DEV_SESSION_COOKIE_NAME,
  selectDevSessionCookies,
  type AdminSession,
  type AdminSessionCookie,
} from '../e2e/utils/adminAuth';
import { verifyAdminPostList } from '../e2e/utils/awsCleanup';

/**
 * tests/e2e/utils/adminAuth.ts の admin API クライアント。
 *
 * Deploy 48976949701 の global-teardown は独立した APIRequestContext で Bearer だけを
 * 送り、DEV の CloudFront (viewer-guard.js.tftpl) が Basic/Cookie 無しとして 401 を
 * 返していた。ここではローカルの Bun サーバーで同じゲートを模し、実際の Playwright
 * APIRequestContext が何を送るかをリクエスト単位で確かめる。値はすべて架空。
 */

const SESSION_VALUE = 'fake-session-value';
const ID_TOKEN = 'fake-id-token';

type Seen = {
  server: 'admin' | 'other';
  method: string;
  path: string;
  auth: string | null;
  cookie: string | null;
};

const seen: Seen[] = [];
let admin: ReturnType<typeof Bun.serve>;
let other: ReturnType<typeof Bun.serve>;
let adminURL: string;
let otherURL: string;

beforeAll(() => {
  // 別オリジンは別ホスト名にする (Cookie はポートでは分離されない)
  other = Bun.serve({
    hostname: 'localhost',
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      seen.push({
        server: 'other',
        method: req.method,
        path: u.pathname,
        auth: req.headers.get('authorization'),
        cookie: req.headers.get('cookie'),
      });
      return Response.json({ items: [] });
    },
  });
  otherURL = `http://localhost:${other.port}`;
  admin = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      const cookie = req.headers.get('cookie');
      const auth = req.headers.get('authorization');
      seen.push({
        server: 'admin',
        method: req.method,
        path: u.pathname,
        auth,
        cookie,
      });
      const gate = (cookie ?? '')
        .split(/;\s*/)
        .includes(`${DEV_SESSION_COOKIE_NAME}=${SESSION_VALUE}`);
      if (!gate) return new Response('', { status: 401 });
      if (u.pathname === '/api/redirect-out') {
        return new Response('', {
          status: 302,
          headers: { location: `${otherURL}/api/admin/posts` },
        });
      }
      if (auth !== `Bearer ${ID_TOKEN}`) {
        return Response.json({ message: 'Unauthorized' }, { status: 401 });
      }
      return Response.json({ items: [{ id: 'e1', title: '[E2E-TEST] x' }] });
    },
  });
  adminURL = `http://127.0.0.1:${admin.port}`;
});

afterAll(() => {
  admin.stop(true);
  other.stop(true);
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

describe('assertApiSharesAdminOrigin', () => {
  test('accepts the same-origin /api base', () => {
    expect(() =>
      assertApiSharesAdminOrigin(
        'https://dev.example.test/admin/',
        'https://dev.example.test/api'
      )
    ).not.toThrow();
  });

  test('rejects another origin before any credential is sent', () => {
    expect(() =>
      assertApiSharesAdminOrigin(
        'https://dev.example.test/admin/',
        'https://api.example.test/api'
      )
    ).toThrow('Refusing to send admin credentials');
  });
});

describe('createAdminApiClient (local HTTP, Playwright request context)', () => {
  test('pre-fix shape: Bearer alone is rejected by the DEV gate (401)', async () => {
    seen.length = 0;
    const client = await createAdminApiClient(
      `${adminURL}/admin/`,
      `${adminURL}/api`,
      session({ cookies: [] })
    );
    try {
      await expect(
        verifyAdminPostList(client.http, `${adminURL}/api`, ID_TOKEN)
      ).rejects.toThrow('returned 401');
    } finally {
      await client.dispose();
    }
    expect(seen[0]).toMatchObject({ auth: `Bearer ${ID_TOKEN}`, cookie: null });
  });

  test('sends Bearer and the DEV gate cookie to the admin origin and the list succeeds', async () => {
    seen.length = 0;
    const client = await createAdminApiClient(
      `${adminURL}/admin/`,
      `${adminURL}/api`,
      session()
    );
    try {
      const result = await verifyAdminPostList(
        client.http,
        `${adminURL}/api`,
        ID_TOKEN
      );
      expect(result.leftoverTestPosts).toBe(2); // draft + published (同じ応答)
    } finally {
      await client.dispose();
    }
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
    seen.length = 0;
    const client = await createAdminApiClient(
      `${adminURL}/admin/`,
      `${adminURL}/api`,
      session()
    );
    try {
      const resp = await client.http.get(`${adminURL}/api/redirect-out`, {
        headers: { Authorization: `Bearer ${ID_TOKEN}` },
      });
      expect(resp.status()).toBe(302);
      expect(resp.ok()).toBe(false);
      // Cookie jar はホスト一致でしか付与しない
      await client.http.get(`${otherURL}/probe`);
    } finally {
      await client.dispose();
    }
    const toOther = seen.filter((s) => s.server === 'other');
    expect(toOther.map((s) => s.path)).toEqual(['/probe']);
    expect(toOther[0]).toMatchObject({ auth: null, cookie: null });
  });

  test('refuses a cross-origin API base without creating a request context', async () => {
    let created = false;
    await expect(
      createAdminApiClient(
        `${adminURL}/admin/`,
        `${otherURL}/api`,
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
