import { afterEach, describe, expect, test } from 'bun:test';
import {
  verifyAwsAdminApi,
  type AwsTeardownDeps,
} from '../e2e/global-teardown';
import type {
  AdminApiClient,
  AdminSession,
  ObtainIdTokenOptions,
} from '../e2e/utils/adminAuth';
import type { CleanupHttpClient } from '../e2e/utils/awsCleanup';

/**
 * global-teardown の AWS 分岐 (verifyAwsAdminApi)。
 *
 * デプロイ後スモークは閲覧・認証だけでデータを作らないので、ここは削除せず
 * 「認証済みの admin 一覧が取れること」を検査し、失敗は throw で呼び出し側
 * (Playwright の終了コード → deploy.yml) に伝える。修正前は 401 を warn で
 * 握りつぶしていた (Deploy 48976949701)。値はすべて架空。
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

const savedApiBase = process.env.VITE_API_BASE_URL;
afterEach(() => {
  if (savedApiBase === undefined) delete process.env.VITE_API_BASE_URL;
  else process.env.VITE_API_BASE_URL = savedApiBase;
});

function harness(opts: {
  env?: NodeJS.ProcessEnv;
  session?: AdminSession | null;
  listStatus?: number;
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
      return {
        ok: () => status >= 200 && status < 300,
        status: () => status,
        json: async () => ({
          items: [{ id: 'x', title: '[E2E-TEST] left over' }],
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

describe('verifyAwsAdminApi', () => {
  test('lists drafts and published posts with the session and deletes nothing', async () => {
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
    expect(state.clientArgs).toEqual([ADMIN, API, SESSION]);
    expect(state.disposed).toBe(true);
    expect(logs.join('\n')).toContain(
      'Authenticated admin post list succeeded'
    );
    expect(logs.join('\n')).toContain('does not delete data');
    // 秘密値をログに出さない
    for (const secret of [
      'fake-id-token',
      'fake-session-value',
      'fake-password',
      'fake-pass',
    ]) {
      expect(logs.join('\n')).not.toContain(secret);
    }
  });

  test('throws on a 401 list (not a warning), still disposes, and deletes nothing', async () => {
    const { deps, calls, state } = harness({ listStatus: 401 });

    await expect(verifyAwsAdminApi(deps)).rejects.toThrow('returned 401');
    expect(state.disposed).toBe(true);
    expect(calls.some((c) => c.startsWith('DELETE'))).toBe(false);
  });

  test('throws when login yields no session', async () => {
    const { deps, calls } = harness({ session: null });

    await expect(verifyAwsAdminApi(deps)).rejects.toThrow(
      'Could not authenticate'
    );
    expect(calls).toEqual(['login']);
  });

  test('skips without admin credentials (public-only run) and makes no request', async () => {
    const { deps, calls, logs } = harness({
      env: { DEV_BASIC_AUTH_USERNAME: 'u', DEV_BASIC_AUTH_PASSWORD: 'p' },
    });

    await verifyAwsAdminApi(deps);

    expect(calls).toEqual([]);
    expect(logs.join('\n')).toContain('Skipping');
  });

  test('refuses a cross-origin API base before logging in', async () => {
    process.env.VITE_API_BASE_URL = 'https://api.example.test/api';
    const { deps, calls } = harness({});

    await expect(verifyAwsAdminApi(deps)).rejects.toThrow(
      'Refusing to send admin credentials'
    );
    expect(calls).toEqual([]);
  });
});
