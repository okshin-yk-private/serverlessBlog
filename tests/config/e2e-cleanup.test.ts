import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { printReport, reportSucceeded } from '../e2e/cleanup-test-data';
import type { RunCleanupReport } from '../e2e/utils/cleanupRunner';

/**
 * cleanup-test-data CLI と global-teardown の認証経路・報告。
 * サブプロセスの CLI は実 Chromium でローカルの模擬 DEV (架空の値) にだけ接続する。
 */

const ROOT = resolve(import.meta.dir, '../..');
const CLI = resolve(ROOT, 'tests/e2e/cleanup-test-data.ts');
const read = (p: string) => readFileSync(resolve(ROOT, p), 'utf8');

const F = {
  user: 'fake-basic-user-c3',
  pass: 'fake-basic-pass-c3',
  email: 'fake-admin-c3@example.invalid',
  password: 'FakePassword-c3',
  session: 'fake-session-c3',
  idToken: 'fake-id-token-c3',
};
const BASIC = `Basic ${Buffer.from(`${F.user}:${F.pass}`).toString('base64')}`;
const SECRETS = [
  F.pass,
  F.password,
  F.session,
  F.idToken,
  BASIC.slice(6),
  F.email,
];

type Mode = 'ok' | 'listReset' | 'deleteReset' | 'delete200';
let mode: Mode = 'ok';
const requests: { method: string; path: string }[] = [];
let server: http.Server;
let baseURL: string;

const loginHtml = `<!doctype html><html><body>
<input data-testid="email-input"><input data-testid="password-input" type="password">
<button data-testid="login-button" onclick="
  var e=document.querySelector('[data-testid=email-input]').value;
  var p=document.querySelector('[data-testid=password-input]').value;
  if(e==='${F.email}'&&p==='${F.password}'){sessionStorage.setItem('auth_session_token','${F.idToken}');location.href='dashboard'}
  else{document.getElementById('err').style.display='block'}">login</button>
<div id="err" data-testid="error-message" style="display:none">invalid</div></body></html>`;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    requests.push({ method: req.method ?? '', path: url.pathname });
    const basic = req.headers.authorization === BASIC;
    const gate = (req.headers.cookie ?? '').includes(
      `__Host-dev-access=${F.session}`
    );
    if (!basic && !gate) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="DEV"' });
      return res.end();
    }
    if (url.pathname.startsWith('/admin')) {
      res.writeHead(200, {
        'content-type': 'text/html',
        ...(basic
          ? {
              'set-cookie': `__Host-dev-access=${F.session}; Path=/; Secure; HttpOnly; SameSite=Strict`,
            }
          : {}),
      });
      return res.end(
        url.pathname.endsWith('/dashboard') ? '<h1>dashboard</h1>' : loginHtml
      );
    }
    const bearer =
      !basic && req.headers.authorization === `Bearer ${F.idToken}`;
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/api/categories') return json(200, []);
    if (!bearer) return json(401, { message: 'Unauthorized' });
    if (url.pathname === '/api/admin/posts' && req.method === 'GET') {
      const status = url.searchParams.get('publishStatus');
      if (mode === 'listReset' && status === 'published') {
        return req.socket.destroy();
      }
      return json(200, {
        items: [{ id: `id-${status}`, title: `[E2E-TEST] ${status}` }],
      });
    }
    if (req.method === 'DELETE') {
      if (mode === 'deleteReset') return req.socket.destroy();
      if (mode === 'delete200') {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<html>login</html>');
      }
      res.writeHead(204);
      return res.end();
    }
    json(404, {});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => server.close());

async function runCli(
  args: string[],
  env: Record<string, string | undefined>
): Promise<{ exitCode: number; output: string }> {
  const proc = Bun.spawn(['bun', CLI, ...args], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      ...env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, output: `${stdout}\n${stderr}` };
}

const fakeEnv = () => ({
  CLEANUP_TARGET_ENV: 'dev',
  BASE_URL: baseURL,
  TEST_ADMIN_EMAIL: F.email,
  TEST_ADMIN_PASSWORD: F.password,
  DEV_BASIC_AUTH_USERNAME: F.user,
  DEV_BASIC_AUTH_PASSWORD: F.pass,
});

function expectNoSecrets(output: string) {
  for (const s of SECRETS) expect(output).not.toContain(s);
}

describe('cleanup-test-data CLI against a local fake DEV (fictional values)', () => {
  test('live: all 204 deletes exit 0', async () => {
    mode = 'ok';
    requests.length = 0;
    const { exitCode, output } = await runCli([], fakeEnv());
    expect(exitCode).toBe(0);
    expect(output).toContain('2/2 deleted');
    expect(requests.filter((r) => r.method === 'DELETE').length).toBe(2);
    expectNoSecrets(output);
  }, 60000);

  test('dry-run: a dropped connection while listing exits 1, deletes nothing, leaks nothing', async () => {
    mode = 'listReset';
    requests.length = 0;
    const { exitCode, output } = await runCli(['--dry-run'], fakeEnv());
    expect(exitCode).toBe(1);
    expect(output).toContain('connection was closed');
    expect(requests.filter((r) => r.method === 'DELETE')).toEqual([]);
    expectNoSecrets(output);
  }, 60000);

  test('live: a dropped connection while listing deletes nothing', async () => {
    mode = 'listReset';
    requests.length = 0;
    const { exitCode, output } = await runCli([], fakeEnv());
    expect(exitCode).toBe(1);
    expect(requests.filter((r) => r.method === 'DELETE')).toEqual([]);
    expectNoSecrets(output);
  }, 60000);

  test('live: a dropped DELETE is reported as unknown, not retried, and exits 1', async () => {
    mode = 'deleteReset';
    requests.length = 0;
    const { exitCode, output } = await runCli([], fakeEnv());
    expect(exitCode).toBe(1);
    expect(output).toContain('unknown result');
    expect(output).toContain('not attempted');
    expect(requests.filter((r) => r.method === 'DELETE').length).toBe(1);
    expectNoSecrets(output);
  }, 60000);

  test('live: DELETE answered with 200 HTML is a failure (exit 1), not "Deleted"', async () => {
    mode = 'delete200';
    requests.length = 0;
    const { exitCode, output } = await runCli([], fakeEnv());
    expect(exitCode).toBe(1);
    expect(output).toContain('0/2 deleted');
    expect(output).not.toContain('✅ Deleted');
    expect(output).not.toContain('No test data found');
    expectNoSecrets(output);
  }, 60000);

  test('refuses a cross-origin VITE_API_BASE_URL before logging in', async () => {
    requests.length = 0;
    const { exitCode, output } = await runCli(['--dry-run'], {
      ...fakeEnv(),
      VITE_API_BASE_URL: 'https://api.example.invalid/api',
    });
    expect(exitCode).not.toBe(0);
    expect(output).toContain('Refusing to send admin credentials');
    expect(requests).toEqual([]);
    expectNoSecrets(output);
  }, 15000);

  test('configuration mistakes are refused without echoing the raw input', async () => {
    // 設定ミスの生入力 (クエリ等に何が入るか分からない) を端末に出さない
    const marker = 'fake-marker-in-config-c9';
    const cases: Record<string, string>[] = [
      { BASE_URL: `http://[invalid-${marker}` },
      { CLEANUP_TARGET_ENV: `prod-${marker}` },
      { BASE_URL: `https://boneofmyfallacy.net/?token=${marker}` },
      { VITE_API_BASE_URL: `http://[invalid-${marker}` },
    ];
    for (const over of cases) {
      requests.length = 0;
      const { exitCode, output } = await runCli(['--dry-run'], {
        ...fakeEnv(),
        ...over,
      });
      expect(exitCode).not.toBe(0);
      expect(output).not.toContain(marker);
      expect(requests).toEqual([]);
      expectNoSecrets(output);
    }
  }, 30000);
});

function report(over: Partial<RunCleanupReport> = {}): RunCleanupReport {
  return {
    dryRun: false,
    targets: 2,
    posts: [],
    categories: [],
    failures: [],
    unknown: [],
    notAttempted: [],
    ...over,
  };
}

function printed(r: RunCleanupReport): string {
  const lines: string[] = [];
  printReport(r, (line) => lines.push(line));
  return lines.join('\n');
}

describe('printReport / reportSucceeded', () => {
  test('all deletions failing never prints "No test data found"', () => {
    const r = report({ failures: ['post a: 403', 'category c: 307'] });
    expect(printed(r)).not.toContain('No test data found');
    expect(printed(r)).toContain('0/2 deleted');
    expect(reportSucceeded(r)).toBe(false);
  });

  test('"No test data found" only when the list had no targets', () => {
    expect(printed(report({ targets: 0 }))).toContain('No test data found');
    expect(reportSucceeded(report({ targets: 0 }))).toBe(true);
  });

  test('unknown and not-attempted results are failures and are listed separately', () => {
    const r = report({
      targets: 3,
      posts: ['[E2E-TEST] a'],
      unknown: ['post b: result unknown (connection failed)'],
      notAttempted: ['category c'],
    });
    const out = printed(r);
    expect(out).toContain('1/3 deleted');
    expect(out).toContain('unknown result (not retried');
    expect(out).toContain('not attempted');
    expect(reportSucceeded(r)).toBe(false);
  });

  test('dry-run lists targets with "Would delete"', () => {
    const out = printed(
      report({
        dryRun: true,
        posts: ['[E2E-TEST] a'],
        categories: ['[E2E-TEST] c'],
      })
    );
    expect(out).toContain('Would delete: [E2E-TEST] a');
    expect(out).toContain('Would delete category: [E2E-TEST] c');
  });
});

describe('static wiring', () => {
  test('the CLI uses the session-scoped client and never prints raw errors', () => {
    const src = read('tests/e2e/cleanup-test-data.ts');
    expect(src).toContain('obtainAdminSession(');
    expect(src).toContain('createAdminApiClient(');
    expect(src).not.toContain('request.newContext(');
    expect(src).toContain('toSafeMessage(error)');
    expect(src).not.toMatch(/console\.error\([^)]*,\s*error\)/);
  });

  test('global-teardown does not delete data and only rethrows safe errors', () => {
    const src = read('tests/e2e/global-teardown.ts');
    expect(src).toContain('verifyAdminPostList');
    expect(src).toContain('readOnly: true');
    expect(src).not.toContain('cleanupE2ETestData');
    expect(src).not.toContain('request.newContext(');
    expect(src).toContain('if (error instanceof SafeE2EError) throw error;');
  });
});
