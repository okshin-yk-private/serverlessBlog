import { describe, expect, test } from 'bun:test';
import { runCleanup } from '../e2e/utils/cleanupRunner';
import type { CleanupHttpClient } from '../e2e/utils/awsCleanup';

// Issue #737: cleanup-test-data.ts の --dry-run は「何を消すか表示するだけで
// DELETE を発行しない」ことが要件。ログイン (実ブラウザ) を挟まずに済むよう、
// ID トークン取得後の処理 (runCleanup) を injected fetch 相当の
// CleanupHttpClient で直接テストする。

const API = 'https://example.cloudfront.net/api';

type Route = { status: number; body?: unknown };

function fakeHttp(routes: Record<string, Route>) {
  const calls: { method: string; url: string }[] = [];
  const respond = (method: string, url: string) => {
    calls.push({ method, url });
    const route = routes[`${method} ${url}`] ?? { status: 404 };
    return Promise.resolve({
      ok: () => route.status >= 200 && route.status < 300,
      status: () => route.status,
      json: () => Promise.resolve(route.body),
    });
  };
  const http: CleanupHttpClient = {
    get: (url) => respond('GET', url),
    delete: (url) => respond('DELETE', url),
  };
  return { http, calls };
}

const list = (status: string) =>
  `GET ${API}/admin/posts?publishStatus=${status}&limit=100`;

function routes(overrides: Record<string, Route> = {}) {
  return {
    [list('draft')]: {
      status: 200,
      body: { items: [{ id: 'd1', title: '[E2E-TEST] draft' }] },
    },
    [list('published')]: {
      status: 200,
      body: { items: [{ id: 'p1', title: '[E2E-TEST] published' }] },
    },
    [`GET ${API}/categories`]: {
      status: 200,
      body: [{ id: 'c1', name: '[E2E-TEST] cat' }],
    },
    [`DELETE ${API}/admin/posts/d1`]: { status: 204 },
    [`DELETE ${API}/admin/posts/p1`]: { status: 204 },
    [`DELETE ${API}/admin/categories/c1`]: { status: 204 },
    ...overrides,
  };
}

describe('runCleanup', () => {
  test('dry-run reports targets without issuing any DELETE', async () => {
    const { http, calls } = fakeHttp(routes());

    const report = await runCleanup({
      http,
      apiBase: API,
      idToken: 't',
      dryRun: true,
    });

    expect(report.dryRun).toBe(true);
    expect(report.posts).toEqual(['[E2E-TEST] draft', '[E2E-TEST] published']);
    expect(report.categories).toEqual(['[E2E-TEST] cat']);
    expect(report.failures).toEqual([]);
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  test('live run delegates to cleanupE2ETestData and does delete', async () => {
    const { http, calls } = fakeHttp(routes());

    const report = await runCleanup({
      http,
      apiBase: API,
      idToken: 't',
      dryRun: false,
    });

    expect(report.dryRun).toBe(false);
    expect(report.posts).toEqual(['[E2E-TEST] draft', '[E2E-TEST] published']);
    expect(report.categories).toEqual(['[E2E-TEST] cat']);
    expect(calls.filter((c) => c.method === 'DELETE').length).toBe(3);
  });

  test('live run reports partial delete failures to the caller', async () => {
    const { http } = fakeHttp(
      routes({ [`DELETE ${API}/admin/posts/p1`]: { status: 500 } })
    );

    const report = await runCleanup({
      http,
      apiBase: API,
      idToken: 't',
      dryRun: false,
    });

    expect(report.posts).toEqual(['[E2E-TEST] draft']);
    expect(report.failures).toEqual(['post p1: 500']);
  });

  for (const dryRun of [true, false]) {
    test(`${dryRun ? 'dry-run' : 'live run'} rejects on a 401 list and issues no DELETE`, async () => {
      const { http, calls } = fakeHttp(
        routes({ [list('published')]: { status: 401 } })
      );

      await expect(
        runCleanup({ http, apiBase: API, idToken: 't', dryRun })
      ).rejects.toThrow('returned 401');
      expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    });
  }

  test('reports the number of targets in both modes', async () => {
    for (const dryRun of [true, false]) {
      const { http } = fakeHttp(routes());
      const report = await runCleanup({
        http,
        apiBase: API,
        idToken: 't',
        dryRun,
      });
      expect(report.targets).toBe(3);
      expect(report.unknown).toEqual([]);
      expect(report.notAttempted).toEqual([]);
    }
  });

  test('live run reports a 200 DELETE as a failure and an empty target list as zero targets', async () => {
    const { http } = fakeHttp(
      routes({ [`DELETE ${API}/admin/posts/d1`]: { status: 200 } })
    );
    const report = await runCleanup({
      http,
      apiBase: API,
      idToken: 't',
      dryRun: false,
    });
    expect(report.failures).toEqual(['post d1: 200']);
    expect(report.posts).toEqual(['[E2E-TEST] published']);

    const empty = fakeHttp(
      routes({
        [list('draft')]: { status: 200, body: { items: [] } },
        [list('published')]: { status: 200, body: { items: [] } },
        [`GET ${API}/categories`]: { status: 200, body: [] },
      })
    );
    const none = await runCleanup({
      http: empty.http,
      apiBase: API,
      idToken: 't',
      dryRun: false,
    });
    expect(none.targets).toBe(0);
  });

  for (const dryRun of [true, false]) {
    test(`${dryRun ? 'dry-run' : 'live run'} rejects invalid list data and issues no DELETE`, async () => {
      const { http, calls } = fakeHttp(
        routes({
          [list('draft')]: {
            status: 200,
            body: { items: [{ title: '[E2E-TEST] no id' }] },
          },
        })
      );
      await expect(
        runCleanup({ http, apiBase: API, idToken: 't', dryRun })
      ).rejects.toThrow('missing or invalid id');
      expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    });
  }
});
