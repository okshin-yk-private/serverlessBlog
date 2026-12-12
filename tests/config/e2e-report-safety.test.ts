import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  redactSecrets,
  SafeE2EError,
  secretValuesFromEnv,
  toSafeMessage,
} from '../e2e/utils/safeErrors';
import SafeReporter, {
  isPurgeableOutputDir,
  safeErrorText,
} from '../e2e/utils/safeReporter';

/**
 * 実環境 E2E の出力・保存物に資格情報が残らないこと。値はすべて架空。
 *
 * レビューで、標準の html / json レポーターが fill のステップ名 (管理者のメール・
 * パスワード) と設定 (Basic の符号化値) を保存し、通信例外の呼び出しログが送信
 * ヘッダー (Bearer・Cookie) を端末・HTML・JSON に出すことを確認した。
 */

const ROOT = resolve(import.meta.dir, '../..');
const ENV = {
  TEST_ADMIN_EMAIL: 'fake-admin-r5@example.invalid',
  TEST_ADMIN_PASSWORD: 'FakePassword-r5',
  DEV_BASIC_AUTH_USERNAME: 'fake-basic-user-r5',
  DEV_BASIC_AUTH_PASSWORD: 'fake-basic-pass-r5',
};
const BASIC_B64 = Buffer.from(
  `${ENV.DEV_BASIC_AUTH_USERNAME}:${ENV.DEV_BASIC_AUTH_PASSWORD}`
).toString('base64');
const TOKEN = 'eyJfake.r5payload.r5sig';
const COOKIE = 'fake-session-r5';
const ALL = [...Object.values(ENV), BASIC_B64, TOKEN, COOKIE];

// Playwright 1.65 の APIRequestContext 例外に近い形 (送信ヘッダーを含む呼び出しログ)
const PLAYWRIGHT_LIKE_ERROR = [
  'apiRequestContext.get: socket hang up',
  'Call log:',
  '  - → GET http://127.0.0.1:1/api/admin/posts?publishStatus=draft',
  `  -   authorization: Bearer ${TOKEN}`,
  `  -   cookie: __Host-dev-access=${COOKIE}`,
  `  - fill("${ENV.TEST_ADMIN_EMAIL}") / fill("${ENV.TEST_ADMIN_PASSWORD}")`,
  `  - extraHTTPHeaders: {"Authorization":"Basic ${BASIC_B64}"}`,
].join('\n');

function expectClean(text: string) {
  for (const s of ALL) expect(text).not.toContain(s);
}

describe('redactSecrets / toSafeMessage', () => {
  test('removes known values and Bearer/Basic/Cookie shapes', () => {
    const out = redactSecrets(PLAYWRIGHT_LIKE_ERROR, secretValuesFromEnv(ENV));
    expectClean(out);
    expect(out).toContain('socket hang up'); // 有用な情報は残す
    expect(out).toContain('/api/admin/posts');
  });

  test('shape-based redaction works without knowing the values', () => {
    const out = redactSecrets(
      `Authorization: Bearer ${TOKEN}\nset-cookie: __Host-dev-access=${COOKIE}; Path=/`
    );
    expect(out).not.toContain(TOKEN);
    expect(out).not.toContain(COOKIE);
  });

  test('secretValuesFromEnv includes the encoded Basic credential and skips short values', () => {
    expect(secretValuesFromEnv(ENV)).toContain(BASIC_B64);
    expect(secretValuesFromEnv({ TEST_ADMIN_PASSWORD: 'abc' })).toEqual([]);
  });

  test('toSafeMessage keeps SafeE2EError text and suppresses anything else', () => {
    expect(toSafeMessage(new SafeE2EError('http', 'GET /x returned 401'))).toBe(
      'GET /x returned 401'
    );
    const suppressed = toSafeMessage(new Error(PLAYWRIGHT_LIKE_ERROR));
    expectClean(suppressed);
    expect(suppressed).toContain('details suppressed');
    expect(toSafeMessage('string thrown')).toContain('details suppressed');
  });
});

describe('SafeReporter', () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'safe-reporter-'));
    for (const [k, v] of Object.entries(ENV)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    for (const k of Object.keys(ENV)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  test('error text uses only the redacted message (no stack, snippet or value)', () => {
    const text = safeErrorText(
      {
        message: PLAYWRIGHT_LIKE_ERROR,
        stack: `Error\n at x (Bearer ${TOKEN})`,
        snippet: `fill('${ENV.TEST_ADMIN_PASSWORD}')`,
        value: TOKEN,
      },
      secretValuesFromEnv(ENV)
    );
    expectClean(text);
  });

  test('terminal output and summary.json contain pass/fail but no credentials', () => {
    const outputFile = join(dir, 'playwright-report-aws', 'summary.json');
    const reporter = new SafeReporter({ outputFile });
    const lines: string[] = [];
    const log = console.log;
    const err = console.error;
    console.log = (...a: unknown[]) => lines.push(a.join(' '));
    console.error = (...a: unknown[]) => lines.push(a.join(' '));
    try {
      const fakeTest = {
        parent: { project: () => ({ name: 'admin-chromium' }) },
        titlePath: () => [
          '',
          'admin-chromium',
          'specs/admin-auth.spec.ts',
          'Admin',
          'login',
        ],
        location: {
          file: join(ROOT, 'tests/e2e/specs/admin-auth.spec.ts'),
          line: 30,
        },
      };
      reporter.onBegin(
        { rootDir: ROOT } as never,
        { allTests: () => [fakeTest] } as never
      );
      reporter.onStdOut();
      reporter.onTestEnd(
        fakeTest as never,
        {
          status: 'failed',
          retry: 0,
          duration: 12,
          errors: [{ message: PLAYWRIGHT_LIKE_ERROR }],
          steps: [{ title: `Fill "${ENV.TEST_ADMIN_PASSWORD}"` }],
          attachments: [{ name: 'trace', body: Buffer.from(TOKEN) }],
        } as never
      );
      reporter.onError({ message: PLAYWRIGHT_LIKE_ERROR });
      reporter.onEnd({
        status: 'failed',
        startTime: new Date(0),
        duration: 20,
      } as never);
    } finally {
      console.log = log;
      console.error = err;
    }
    const summary = readFileSync(outputFile, 'utf8');
    expectClean(lines.join('\n'));
    expectClean(summary);
    const parsed = JSON.parse(summary);
    expect(parsed.status).toBe('failed');
    expect(parsed.counts.failed).toBe(1);
    expect(parsed.tests[0]).toMatchObject({
      project: 'admin-chromium',
      title: 'Admin › login',
      location: 'tests/e2e/specs/admin-auth.spec.ts:30',
      status: 'failed',
    });
    expect(parsed.globalErrors).toHaveLength(1);
    expect(reporter.printsToStdio()).toBe(true);
  });

  test('purgeOutputDir removes only test-results/aws output dirs (error-context.md)', () => {
    const awsDir = join(dir, 'test-results', 'aws');
    const otherDir = join(dir, 'test-results', 'local');
    for (const d of [awsDir, otherDir]) {
      mkdirSync(join(d, 'admin-login'), { recursive: true });
      writeFileSync(
        join(d, 'admin-login', 'error-context.md'),
        `textbox: ${ENV.TEST_ADMIN_PASSWORD}`
      );
    }
    const reporter = new SafeReporter({ purgeOutputDir: true });
    const log = console.log;
    console.log = () => {};
    try {
      reporter.onBegin(
        {
          rootDir: ROOT,
          projects: [
            { outputDir: awsDir },
            { outputDir: awsDir },
            { outputDir: otherDir },
          ],
        } as never,
        { allTests: () => [] } as never
      );
      reporter.onEnd({
        status: 'failed',
        startTime: new Date(0),
        duration: 1,
      } as never);
    } finally {
      console.log = log;
    }
    expect(existsSync(awsDir)).toBe(false);
    expect(existsSync(join(otherDir, 'admin-login', 'error-context.md'))).toBe(
      true
    );
    expect(isPurgeableOutputDir(join(ROOT, 'test-results', 'aws'))).toBe(true);
    expect(isPurgeableOutputDir(ROOT)).toBe(false);
    expect(isPurgeableOutputDir(join(ROOT, 'test-results'))).toBe(false);
  });
});

describe('playwright.aws.config.ts output and credentials', () => {
  const saved: Record<string, string | undefined> = {};
  let config: Awaited<
    typeof import('../../playwright.aws.config.ts')
  >['default'];
  beforeAll(async () => {
    for (const k of [
      ...Object.keys(ENV),
      'BASE_URL',
      'ADMIN_BASE_URL',
      'PLAYWRIGHT_NO_COPY_PROMPT',
    ]) {
      saved[k] = process.env[k];
    }
    Object.assign(process.env, ENV, { BASE_URL: 'https://dev.example.test' });
    delete process.env.ADMIN_BASE_URL;
    delete process.env.PLAYWRIGHT_NO_COPY_PROMPT;
    // bun はモジュールをキャッシュするので、環境を整えてからクエリ付きで読み込む
    config = (
      await import(`../../playwright.aws.config.ts?safety=${Date.now()}`)
    ).default;
  });
  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test('uses only the safe reporter (no html / json / junit / list)', () => {
    const reporters = (config.reporter as [string, unknown][]).map((r) => r[0]);
    expect(reporters).toEqual(['./tests/e2e/utils/safeReporter.ts']);
  });

  test('disables trace, video and screenshot', () => {
    expect(config.use?.trace).toBe('off');
    expect(config.use?.video).toBe('off');
    expect(config.use?.screenshot).toBe('off');
  });

  test('keeps no per-test files: no page snapshot, purged dedicated outputDir', () => {
    // error-context.md のページスナップショットには入力欄の値が入る
    expect(process.env.PLAYWRIGHT_NO_COPY_PROMPT).toBe('1');
    expect(config.outputDir).toBe('test-results/aws');
    const [, options] = (config.reporter as [string, unknown][])[0];
    expect(options).toMatchObject({
      outputFile: 'playwright-report-aws/summary.json',
      purgeOutputDir: true,
    });
    expect(isPurgeableOutputDir(resolve(ROOT, config.outputDir!))).toBe(true);
  });

  test('passes Basic auth as origin-scoped httpCredentials, never as extraHTTPHeaders', () => {
    expect(config.use?.extraHTTPHeaders).toBeUndefined();
    expect(config.use?.httpCredentials).toEqual({
      username: ENV.DEV_BASIC_AUTH_USERNAME,
      password: ENV.DEV_BASIC_AUTH_PASSWORD,
      origin: 'https://dev.example.test',
    });
    const admin = config.projects?.find((p) => p.name === 'admin-chromium');
    expect(admin?.use?.baseURL).toBe('https://dev.example.test/admin/');
    expect(admin?.use?.httpCredentials).toMatchObject({
      origin: 'https://dev.example.test',
    });
    for (const p of config.projects ?? []) {
      expect(p.use?.extraHTTPHeaders).toBeUndefined();
    }
  });
});

describe('deploy.yml post-deploy E2E wiring', () => {
  const yml = readFileSync(
    resolve(ROOT, '.github/workflows/deploy.yml'),
    'utf8'
  );
  const step = (name: string) => {
    const start = yml.indexOf(`- name: ${name}`);
    expect(start).toBeGreaterThan(-1);
    const next = yml.indexOf('\n      - name:', start + 1);
    return yml.slice(start, next === -1 ? undefined : next);
  };

  test('the admin step requires the admin API check and is not allowed to fail silently', () => {
    const admin = step('Run Post-Deploy E2E Tests (Admin)');
    expect(admin).toContain('E2E_ADMIN_API_CHECK: required');
    expect(admin).not.toContain('continue-on-error');
  });

  test('the public step does not require admin credentials', () => {
    const pub = step('Run Post-Deploy E2E Tests (Public)');
    expect(pub).not.toContain('E2E_ADMIN_API_CHECK');
    expect(pub).not.toContain('TEST_ADMIN_');
  });

  test('the encoded Basic credential is masked as well as the raw values', () => {
    const config = step('Get DEV environment config from SSM');
    expect(config).toContain('echo "::add-mask::$BASIC_USER"');
    expect(config).toContain('echo "::add-mask::$BASIC_PASS"');
    expect(config).toMatch(
      /add-mask::\$\(printf '%s:%s' "\$BASIC_USER" "\$BASIC_PASS" \| base64/
    );
  });
});
