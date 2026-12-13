import { afterEach, describe, expect, test } from 'bun:test';
import {
  adminApiCheckRequired,
  recordedSelectedProjects,
  verifyAwsAdminApi,
  type AwsTeardownDeps,
} from '../e2e/global-teardown';
import type {
  AdminApiClient,
  AdminSession,
  ObtainIdTokenOptions,
} from '../e2e/utils/adminAuth';
import type { CleanupHttpClient } from '../e2e/utils/awsCleanup';
import { SafeE2EError } from '../e2e/utils/safeErrors';

/**
 * global-teardown の AWS 分岐 (verifyAwsAdminApi)。
 *
 * デプロイ後スモークは閲覧・認証だけでデータを作らないので、ここは削除せず
 * 「認証済みの admin 一覧が取れること」を読み取り専用クライアントで検査し、失敗は
 * SafeE2EError で呼び出し側 (Playwright の終了コード → deploy.yml) に伝える。
 * 修正前は 401 を warn で握りつぶしていた (Deploy 48976949701)。値はすべて架空。
 */

const ADMIN = 'https://dev.example.test/admin/';
const API = 'https://dev.example.test/api';
const SESSION: AdminSession = {
  idToken: 'fake-id-token',
  cookies: [
    {
      name: '__Host-dev-access',
      value: 'fake-session-value',
      domain: 'dev.example.test',
      path: '/',
      expires: -1,
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
    },
  ],
};
const CREDS = {
  TEST_ADMIN_EMAIL: 'admin@example.invalid',
  TEST_ADMIN_PASSWORD: 'fake-password',
  DEV_BASIC_AUTH_USERNAME: 'fake-user',
  DEV_BASIC_AUTH_PASSWORD: 'fake-pass',
};
const SECRETS = [
  'fake-id-token',
  'fake-session-value',
  'fake-password',
  'fake-pass',
];

const savedApiBase = process.env.VITE_API_BASE_URL;
afterEach(() => {
  if (savedApiBase === undefined) delete process.env.VITE_API_BASE_URL;
  else process.env.VITE_API_BASE_URL = savedApiBase;
});

function harness(opts: {
  env?: NodeJS.ProcessEnv;
  selectedProjects?: readonly string[] | null;
  session?: AdminSession | null;
  listStatus?: number;
  getThrows?: unknown;
}) {
  const calls: string[] = [];
  const logs: string[] = [];
  const state = {
    loginOptions: undefined as ObtainIdTokenOptions | undefined,
    clientArgs: undefined as unknown[] | undefined,
    disposed: false,
  };
  const status = opts.listStatus ?? 200;
  const http: CleanupHttpClient = {
    get: async (url) => {
      calls.push(`GET ${url}`);
      if (opts.getThrows) throw opts.getThrows;
      return {
        ok: () => status >= 200 && status < 300,
        status: () => status,
        json: async () => ({
          items: [
            {
              id: url.includes('draft') ? 'x-draft' : 'x-published',
              title: '[E2E-TEST] left over',
            },
          ],
        }),
      };
    },
    delete: async (url) => {
      calls.push(`DELETE ${url}`);
      return { ok: () => true, status: () => 204, json: async () => null };
    },
  };
  const deps: AwsTeardownDeps = {
    env: opts.env ?? CREDS,
    selectedProjects:
      opts.selectedProjects === undefined
        ? ['chromium', 'admin-chromium']
        : opts.selectedProjects,
    adminBaseURL: ADMIN,
    obtainSession: async (_url, _email, _password, options) => {
      calls.push('login');
      state.loginOptions = options;
      return opts.session === undefined ? SESSION : opts.session;
    },
    createClient: async (...args) => {
      state.clientArgs = args;
      const client: AdminApiClient = {
        http,
        dispose: async () => {
          state.disposed = true;
        },
      };
      return client;
    },
    log: (m) => logs.push(m),
  };
  return { deps, calls, logs, state };
}

async function caught(p: Promise<unknown>): Promise<SafeE2EError> {
  const error = await p.then(
    () => null,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(SafeE2EError);
  for (const s of SECRETS) {
    expect(
      `${(error as Error).message}\n${(error as Error).stack}`
    ).not.toContain(s);
  }
  return error as SafeE2EError;
}

describe('verifyAwsAdminApi', () => {
  test('lists drafts and published posts with a read-only client and deletes nothing', async () => {
    const { deps, calls, logs, state } = harness({});

    await verifyAwsAdminApi(deps);

    expect(calls).toEqual([
      'login',
      `GET ${API}/admin/posts?publishStatus=draft&limit=100`,
      `GET ${API}/admin/posts?publishStatus=published&limit=100`,
    ]);
    expect(state.loginOptions).toEqual({
      basicAuth: { username: 'fake-user', password: 'fake-pass' },
    });
    expect(state.clientArgs).toEqual([
      ADMIN,
      API,
      SESSION,
      undefined,
      { readOnly: true },
    ]);
    expect(state.disposed).toBe(true);
    expect(logs.join('\n')).toContain(
      'Authenticated admin post list succeeded'
    );
    expect(logs.join('\n')).toContain('does not delete data');
    for (const s of SECRETS) expect(logs.join('\n')).not.toContain(s);
  });

  test('throws a SafeE2EError on a 401 list, still disposes, and deletes nothing', async () => {
    const { deps, calls, state } = harness({ listStatus: 401 });

    const error = await caught(verifyAwsAdminApi(deps));
    expect(error.message).toContain('returned 401');
    expect(state.disposed).toBe(true);
    expect(calls.some((c) => c.startsWith('DELETE'))).toBe(false);
  });

  test('a dropped connection fails the run without exposing credentials', async () => {
    const { deps, state } = harness({
      getThrows: new SafeE2EError(
        'network',
        'GET /api/admin/posts: request failed or the connection was closed (result unknown)'
      ),
    });

    const error = await caught(verifyAwsAdminApi(deps));
    expect(error.kind).toBe('network');
    expect(state.disposed).toBe(true);
  });

  test('replaces an unexpected error (e.g. one carrying request headers) with a suppressed message', async () => {
    const { deps } = harness({
      getThrows: new Error(
        'apiRequestContext.get: socket hang up\n  - authorization: Bearer fake-id-token\n  - cookie: __Host-dev-access=fake-session-value'
      ),
    });

    const error = await caught(verifyAwsAdminApi(deps));
    expect(error.message).toContain('details suppressed');
    expect(error.cause).toBeUndefined();
  });

  test('throws when login yields no session', async () => {
    const { deps, calls } = harness({ session: null });

    const error = await caught(verifyAwsAdminApi(deps));
    expect(error.message).toContain('Could not authenticate');
    expect(calls).toEqual(['login']);
  });

  test('skips without admin credentials when not required (public-only run) and makes no request', async () => {
    const { deps, calls, logs } = harness({
      env: { DEV_BASIC_AUTH_USERNAME: 'u', DEV_BASIC_AUTH_PASSWORD: 'p' },
    });

    await verifyAwsAdminApi(deps);

    expect(calls).toEqual([]);
    expect(logs.join('\n')).toContain('Skipping');
  });

  test('fails when E2E_ADMIN_API_CHECK=required and any admin credential is missing', async () => {
    for (const env of [
      { E2E_ADMIN_API_CHECK: 'required' },
      {
        E2E_ADMIN_API_CHECK: 'required',
        TEST_ADMIN_EMAIL: 'a@example.invalid',
      },
      { E2E_ADMIN_API_CHECK: 'required', TEST_ADMIN_PASSWORD: 'fake-password' },
    ]) {
      const { deps, calls } = harness({ env, selectedProjects: ['chromium'] });
      const error = await caught(verifyAwsAdminApi(deps));
      expect(error.message).toContain('did not run');
      expect(calls).toEqual([]);
    }
  });

  test('does not touch the admin API when admin-chromium did not run, even with credentials', async () => {
    const { deps, calls, logs } = harness({ selectedProjects: ['chromium'] });

    await verifyAwsAdminApi(deps);

    expect(calls).toEqual([]);
    expect(logs.join('\n')).toContain('admin-chromium did not run');
  });

  test('required runs the check even when only the public project ran, then fails the run', async () => {
    for (const selectedProjects of [['chromium'], [], null]) {
      const { deps, calls } = harness({
        env: { ...CREDS, E2E_ADMIN_API_CHECK: 'required' },
        selectedProjects,
      });

      const error = await caught(verifyAwsAdminApi(deps));

      // 一覧検査そのものは実行し (読み取りのみ)、admin-chromium が動いていないことで失敗する
      expect(calls[0]).toBe('login');
      expect(calls.some((c) => c.startsWith('GET '))).toBe(true);
      expect(calls.some((c) => c.startsWith('DELETE '))).toBe(false);
      expect(error.message).toContain('admin-chromium did not run');
    }
  });

  test('required passes when admin-chromium ran and the list succeeds', async () => {
    const { deps, calls } = harness({
      env: { ...CREDS, E2E_ADMIN_API_CHECK: 'required' },
      selectedProjects: ['admin-chromium'],
    });

    await verifyAwsAdminApi(deps);

    expect(calls[0]).toBe('login');
    expect(calls.some((c) => c.startsWith('DELETE '))).toBe(false);
  });

  test('fails instead of skipping when the selected projects are unknown (safe reporter not running)', async () => {
    const { deps, calls } = harness({ selectedProjects: null });

    const error = await caught(verifyAwsAdminApi(deps));
    expect(error.message).toContain(
      'Could not determine which Playwright projects ran'
    );
    expect(calls).toEqual([]);
  });

  test('refuses a cross-origin API base before logging in', async () => {
    process.env.VITE_API_BASE_URL = 'https://api.example.test/api';
    const { deps, calls } = harness({});

    const error = await caught(verifyAwsAdminApi(deps));
    expect(error.message).toContain('Refusing to send admin credentials');
    expect(calls).toEqual([]);
  });
});

describe('selection helpers', () => {
  test('recordedSelectedProjects reads only the value the safe reporter recorded in this process', () => {
    const key = Symbol.for('serverless-blog.e2e.selectedProjects');
    const g = globalThis as Record<symbol, unknown>;
    const saved = g[key];
    try {
      delete g[key];
      expect(recordedSelectedProjects()).toBeNull();
      g[key] = ['chromium', 'admin-chromium'];
      expect(recordedSelectedProjects()).toEqual([
        'chromium',
        'admin-chromium',
      ]);
      g[key] = 'admin-chromium';
      expect(recordedSelectedProjects()).toBeNull();
      g[key] = [1];
      expect(recordedSelectedProjects()).toBeNull();
      // 環境変数からは読まない (外から値を持ち込めない)
      delete g[key];
      process.env.E2E_SELECTED_PROJECTS = '["admin-chromium"]';
      expect(recordedSelectedProjects()).toBeNull();
    } finally {
      delete process.env.E2E_SELECTED_PROJECTS;
      if (saved === undefined) delete g[key];
      else g[key] = saved;
    }
  });

  test('adminApiCheckRequired only accepts the exact value "required"', () => {
    expect(adminApiCheckRequired({ E2E_ADMIN_API_CHECK: 'required' })).toBe(
      true
    );
    expect(adminApiCheckRequired({ E2E_ADMIN_API_CHECK: 'true' })).toBe(false);
    expect(adminApiCheckRequired({})).toBe(false);
  });
});
