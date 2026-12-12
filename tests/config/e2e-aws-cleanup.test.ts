import { describe, test, expect } from 'bun:test';
import {
  cleanupE2ETestData,
  cleanupSucceeded,
  verifyAdminPostList,
  type CleanupHttpClient,
} from '../e2e/utils/awsCleanup';
import { SafeE2EError } from '../e2e/utils/safeErrors';

/**
 * Unit tests for tests/e2e/utils/awsCleanup.ts
 * (cleanup:test-data の明示的な削除と、global-teardown の読み取りのみの一覧検査)
 *
 * 旧 teardown は publishStatus 未指定 (= published のみ) の 1 ページしか見ず、
 * 下書きや 101 件目以降の [E2E-TEST] 記事を取りこぼしていた。
 * 削除は一覧の完全な取得・検証後に限り、DELETE の成功は 204 のみ。
 */

const API = 'https://example.cloudfront.net/api';

type Route = { status: number; body?: unknown; throws?: unknown };

function fakeHttp(routes: Record<string, Route>) {
  const calls: { method: string; url: string; auth?: string }[] = [];
  const respond = (method: string, url: string, auth?: string) => {
    calls.push({ method, url, auth });
    const route = routes[`${method} ${url}`] ?? { status: 404 };
    if (route.throws) return Promise.reject(route.throws);
    return Promise.resolve({
      ok: () => route.status >= 200 && route.status < 300,
      status: () => route.status,
      json: () => Promise.resolve(route.body),
    });
  };
  const http: CleanupHttpClient = {
    get: (url, o) => respond('GET', url, o?.headers?.Authorization),
    delete: (url, o) => respond('DELETE', url, o?.headers?.Authorization),
  };
  return { http, calls };
}

const list = (status: string, token?: string) =>
  `GET ${API}/admin/posts?publishStatus=${status}&limit=100` +
  (token ? `&nextToken=${token}` : '');

describe('cleanupE2ETestData', () => {
  test('deletes [E2E-TEST] drafts and published posts across pages, then categories', async () => {
    const { http, calls } = fakeHttp({
      [list('draft')]: {
        status: 200,
        body: {
          items: [
            { id: 'd1', title: '[E2E-TEST] draft' },
            { id: 'keep', title: 'Real draft' },
          ],
          nextToken: 'abc',
        },
      },
      [list('draft', 'abc')]: {
        status: 200,
        body: { items: [{ id: 'd2', title: '[E2E-TEST] draft 2' }] },
      },
      [list('published')]: {
        status: 200,
        body: { items: [{ id: 'p1', title: '[E2E-TEST] published' }] },
      },
      [`DELETE ${API}/admin/posts/d1`]: { status: 204 },
      [`DELETE ${API}/admin/posts/d2`]: { status: 204 },
      [`DELETE ${API}/admin/posts/p1`]: { status: 204 },
      [`GET ${API}/categories`]: {
        status: 200,
        body: [
          { id: 'c1', name: '[E2E-TEST] cat' },
          { id: 'c2', name: 'Tech' },
        ],
      },
      [`DELETE ${API}/admin/categories/c1`]: { status: 204 },
    });

    const result = await cleanupE2ETestData(http, API, 'id-token');

    expect(result.deletedPosts).toEqual([
      '[E2E-TEST] draft',
      '[E2E-TEST] draft 2',
      '[E2E-TEST] published',
    ]);
    expect(result.deletedCategories).toEqual(['[E2E-TEST] cat']);
    expect(result.failures).toEqual([]);

    const deletes = calls.filter((c) => c.method === 'DELETE');
    expect(deletes.map((c) => c.url)).not.toContain(`${API}/admin/posts/keep`);
    expect(deletes.every((c) => c.auth === 'Bearer id-token')).toBe(true);
    // 記事を消してからカテゴリを消す
    expect(deletes.at(-1)?.url).toBe(`${API}/admin/categories/c1`);
  });

  test('collects individual delete failures and keeps going', async () => {
    const { http } = fakeHttp({
      [list('draft')]: {
        status: 200,
        body: {
          items: [
            { id: 'x', title: '[E2E-TEST] a' },
            { id: 'y', title: '[E2E-TEST] b' },
          ],
        },
      },
      [list('published')]: { status: 200, body: { items: [] } },
      [`DELETE ${API}/admin/posts/x`]: { status: 403 },
      [`DELETE ${API}/admin/posts/y`]: { status: 204 },
      [`GET ${API}/categories`]: { status: 200, body: [] },
    });

    const result = await cleanupE2ETestData(http, API, 't');

    expect(result.deletedPosts).toEqual(['[E2E-TEST] b']);
    expect(result.failures).toEqual(['post x: 403']);
  });

  test('deletes nothing when the category list fails after the post list succeeded', async () => {
    const { http, calls } = fakeHttp({
      [list('draft')]: {
        status: 200,
        body: { items: [{ id: 'd1', title: '[E2E-TEST] a' }] },
      },
      [list('published')]: { status: 200, body: { items: [] } },
      [`GET ${API}/categories`]: { status: 401 },
      [`DELETE ${API}/admin/posts/d1`]: { status: 204 },
    });

    await expect(cleanupE2ETestData(http, API, 't')).rejects.toThrow(
      'GET /categories returned 401'
    );
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  test('treats a 2xx list without items as a failure, not as nothing to clean', async () => {
    const { http, calls } = fakeHttp({
      [list('draft')]: { status: 200, body: '<html>fallback</html>' },
    });

    await expect(cleanupE2ETestData(http, API, 't')).rejects.toThrow(
      'unexpected body'
    );
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  test('throws when the post list is rejected instead of reporting nothing to clean', async () => {
    const { http } = fakeHttp({ [list('draft')]: { status: 401 } });

    await expect(cleanupE2ETestData(http, API, 'expired')).rejects.toThrow(
      'returned 401'
    );
  });
});

describe('verifyAdminPostList (post-deploy smoke, read-only)', () => {
  test('checks the authenticated draft and published lists and deletes nothing', async () => {
    const { http, calls } = fakeHttp({
      [list('draft')]: {
        status: 200,
        body: {
          items: [
            { id: 'd1', title: '[E2E-TEST] left over' },
            { id: 'keep', title: 'Real draft' },
          ],
        },
      },
      [list('published')]: { status: 200, body: { items: [] } },
    });

    const result = await verifyAdminPostList(http, API, 'id-token');

    expect(result).toEqual({ leftoverTestPosts: 1 });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      list('draft'),
      list('published'),
    ]);
    expect(calls.every((c) => c.auth === 'Bearer id-token')).toBe(true);
  });

  test('throws on 401 so the caller can detect it', async () => {
    const { http, calls } = fakeHttp({ [list('draft')]: { status: 401 } });

    await expect(verifyAdminPostList(http, API, 't')).rejects.toThrow(
      'GET /admin/posts (publishStatus=draft) returned 401'
    );
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  test('throws on an unfollowed redirect instead of treating it as success', async () => {
    const { http } = fakeHttp({ [list('draft')]: { status: 302 } });

    await expect(verifyAdminPostList(http, API, 't')).rejects.toThrow(
      'returned 302'
    );
  });
});

const POSTS_OK = {
  [list('draft')]: {
    status: 200,
    body: {
      items: [
        { id: 'a', title: '[E2E-TEST] a' },
        { id: 'b', title: '[E2E-TEST] b' },
        { id: 'keep', title: 'Real draft' },
      ],
    },
  },
  [list('published')]: { status: 200, body: { items: [] } },
  [`GET ${API}/categories`]: {
    status: 200,
    body: [{ id: 'c1', name: '[E2E-TEST] cat' }],
  },
};

const deletes = (calls: { method: string }[]) =>
  calls.filter((c) => c.method === 'DELETE').length;

describe('cleanupE2ETestData: list integrity (no DELETE unless every page validates)', () => {
  const cases: [string, Record<string, Route>, string][] = [
    [
      'an item without id',
      {
        [list('draft')]: {
          status: 200,
          body: { items: [{ title: '[E2E-TEST] x' }] },
        },
      },
      'missing or invalid id',
    ],
    [
      'an id with path characters',
      {
        [list('draft')]: {
          status: 200,
          body: { items: [{ id: '../categories/c1', title: '[E2E-TEST] x' }] },
        },
      },
      'missing or invalid id',
    ],
    [
      'an item without title (even if not prefixed)',
      { [list('draft')]: { status: 200, body: { items: [{ id: 'z' }] } } },
      'missing title',
    ],
    [
      'a non-object item',
      { [list('draft')]: { status: 200, body: { items: ['oops'] } } },
      'not an object',
    ],
    [
      'a non-string nextToken',
      {
        [list('draft')]: {
          status: 200,
          body: { items: [{ id: 'a', title: '[E2E-TEST] a' }], nextToken: 7 },
        },
      },
      'nextToken is not a string',
    ],
    [
      'a repeated nextToken (pagination loop)',
      {
        [list('draft')]: {
          status: 200,
          body: {
            items: [{ id: 'a', title: '[E2E-TEST] a' }],
            nextToken: 'loop',
          },
        },
        [list('draft', 'loop')]: {
          status: 200,
          body: {
            items: [{ id: 'b', title: '[E2E-TEST] b' }],
            nextToken: 'loop',
          },
        },
      },
      'pagination loop',
    ],
    [
      'a duplicate id across pages',
      {
        [list('draft')]: {
          status: 200,
          body: { items: [{ id: 'a', title: '[E2E-TEST] a' }], nextToken: 't' },
        },
        [list('draft', 't')]: {
          status: 200,
          body: { items: [{ id: 'a', title: '[E2E-TEST] a' }] },
        },
      },
      'duplicate id',
    ],
    [
      'a category without name',
      {
        [list('draft')]: POSTS_OK[list('draft')],
        [list('published')]: POSTS_OK[list('published')],
        [`GET ${API}/categories`]: { status: 200, body: [{ id: 'c1' }] },
      },
      'missing name',
    ],
    [
      'a 2xx list status other than 200',
      { [list('draft')]: { status: 204 } },
      'returned 204',
    ],
  ];
  for (const [name, routes, message] of cases) {
    test(`fails before any DELETE on ${name}`, async () => {
      const { http, calls } = fakeHttp(routes);
      await expect(cleanupE2ETestData(http, API, 't')).rejects.toThrow(message);
      expect(deletes(calls)).toBe(0);
    });
  }

  test('fails when pagination does not finish within the page limit', async () => {
    const routes: Record<string, Route> = {};
    let token: string | undefined;
    for (let i = 0; i < 50; i++) {
      routes[list('draft', token)] = {
        status: 200,
        body: {
          items: [{ id: `p${i}`, title: `[E2E-TEST] ${i}` }],
          nextToken: `t${i}`,
        },
      };
      token = `t${i}`;
    }
    const { http, calls } = fakeHttp(routes);
    await expect(cleanupE2ETestData(http, API, 't')).rejects.toThrow(
      'more than 50 pages'
    );
    expect(deletes(calls)).toBe(0);
  });

  test('a network failure while listing deletes nothing', async () => {
    const { http, calls } = fakeHttp({
      ...POSTS_OK,
      [list('published')]: {
        status: 0,
        throws: new SafeE2EError(
          'network',
          'GET /api/admin/posts: connection closed'
        ),
      },
    });
    await expect(cleanupE2ETestData(http, API, 't')).rejects.toThrow(
      'connection closed'
    );
    expect(deletes(calls)).toBe(0);
  });
});

describe('cleanupE2ETestData: DELETE contract (204 only, no retry)', () => {
  test('a 200 response (e.g. an HTML fallback) is a failure, not a deletion', async () => {
    const { http } = fakeHttp({
      ...POSTS_OK,
      [`DELETE ${API}/admin/posts/a`]: { status: 200, body: '<html>' },
      [`DELETE ${API}/admin/posts/b`]: { status: 204 },
      [`DELETE ${API}/admin/categories/c1`]: { status: 204 },
    });
    const result = await cleanupE2ETestData(http, API, 't');
    expect(result.deletedPosts).toEqual(['[E2E-TEST] b']);
    expect(result.failures).toEqual(['post a: 200']);
    expect(cleanupSucceeded(result)).toBe(false);
  });

  test('every DELETE rejected is reported as a full failure', async () => {
    const { http, calls } = fakeHttp({
      ...POSTS_OK,
      [`DELETE ${API}/admin/posts/a`]: { status: 403 },
      [`DELETE ${API}/admin/posts/b`]: { status: 401 },
      [`DELETE ${API}/admin/categories/c1`]: { status: 307 },
    });
    const result = await cleanupE2ETestData(http, API, 't');
    expect(result.deletedPosts).toEqual([]);
    expect(result.deletedCategories).toEqual([]);
    expect(result.failures).toEqual([
      'post a: 403',
      'post b: 401',
      'category c1: 307',
    ]);
    expect(deletes(calls)).toBe(3); // 再試行しない
    expect(cleanupSucceeded(result)).toBe(false);
  });

  test('a dropped connection is an unknown result; the rest is not attempted and nothing is retried', async () => {
    const { http, calls } = fakeHttp({
      ...POSTS_OK,
      [`DELETE ${API}/admin/posts/a`]: { status: 204 },
      [`DELETE ${API}/admin/posts/b`]: {
        status: 0,
        throws: new SafeE2EError('network', 'DELETE: connection closed'),
      },
      [`DELETE ${API}/admin/categories/c1`]: { status: 204 },
    });
    const result = await cleanupE2ETestData(http, API, 't');
    expect(result.deletedPosts).toEqual(['[E2E-TEST] a']);
    expect(result.unknown).toEqual([
      'post b: result unknown (connection failed)',
    ]);
    expect(result.notAttempted).toEqual(['category c1']);
    expect(result.failures).toEqual([]);
    expect(
      calls.filter((c) => c.method === 'DELETE').map((c) => c.url)
    ).toEqual([`${API}/admin/posts/a`, `${API}/admin/posts/b`]);
    expect(cleanupSucceeded(result)).toBe(false);
  });

  test('a DELETE refused before sending is a definite failure', async () => {
    const { http } = fakeHttp({
      ...POSTS_OK,
      [`DELETE ${API}/admin/posts/a`]: {
        status: 0,
        throws: new SafeE2EError('refused', 'refused, not sent'),
      },
      [`DELETE ${API}/admin/posts/b`]: { status: 204 },
      [`DELETE ${API}/admin/categories/c1`]: { status: 204 },
    });
    const result = await cleanupE2ETestData(http, API, 't');
    expect(result.failures).toEqual(['post a: refused before sending']);
    expect(result.unknown).toEqual([]);
  });

  test('all 204 is a complete success', async () => {
    const { http } = fakeHttp({
      ...POSTS_OK,
      [`DELETE ${API}/admin/posts/a`]: { status: 204 },
      [`DELETE ${API}/admin/posts/b`]: { status: 204 },
      [`DELETE ${API}/admin/categories/c1`]: { status: 204 },
    });
    const result = await cleanupE2ETestData(http, API, 't');
    expect(cleanupSucceeded(result)).toBe(true);
    expect(result.deletedPosts).toEqual(['[E2E-TEST] a', '[E2E-TEST] b']);
  });
});
