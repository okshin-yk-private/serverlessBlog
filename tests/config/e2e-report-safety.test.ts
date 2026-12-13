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
  ADMIN_LOGIN_LIST_ANNOTATION,
  isPurgeableOutputDir,
  requiredAdminRunProblem,
  safeErrorText,
  SELECTED_PROJECTS_KEY,
  SUMMARY_FILE_ENV,
  SUMMARY_LABEL_ENV,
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

  test('terminal output and summary.json contain pass/fail but no credentials', async () => {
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
      await reporter.onEnd({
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

  test('purgeOutputDir removes only test-results/aws output dirs (error-context.md)', async () => {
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
      await reporter.onEnd({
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

  test('the admin project blocks service workers (they would bypass the request guard)', () => {
    const admin = config.projects?.find((p) => p.name === 'admin-chromium');
    expect(admin?.use?.serviceWorkers).toBe('block');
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

describe('SafeReporter summary file lifecycle (per run, no stale content)', () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  const keys = [
    SUMMARY_FILE_ENV,
    SUMMARY_LABEL_ENV,
    'GITHUB_RUN_ID',
    'GITHUB_RUN_ATTEMPT',
    ...Object.keys(ENV),
  ];
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'safe-summary-'));
    for (const k of keys) saved[k] = process.env[k];
    Object.assign(process.env, ENV);
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  function quiet<T>(fn: () => T): T {
    const log = console.log;
    const err = console.error;
    console.log = () => {};
    console.error = () => {};
    try {
      return fn();
    } finally {
      console.log = log;
      console.error = err;
    }
  }

  // onEnd は Reporter の契約どおり Promise を返す。結果を待ってから出力を戻す。
  async function quietAsync<T>(fn: () => Promise<T>): Promise<T> {
    const log = console.log;
    const err = console.error;
    console.log = () => {};
    console.error = () => {};
    try {
      return await fn();
    } finally {
      console.log = log;
      console.error = err;
    }
  }

  const fakeTest = (project: string) => ({
    parent: { project: () => ({ name: project }) },
    titlePath: () => ['', project, 'x.spec.ts', 'case'],
    location: { file: join(ROOT, 'x.spec.ts'), line: 1 },
  });

  test('the env path wins, a stale file is removed at start, running is written at onBegin', async () => {
    const file = join(dir, 'step', 'admin.json');
    mkdirSync(join(dir, 'step'), { recursive: true });
    writeFileSync(file, 'STALE-MARKER-r5');
    process.env[SUMMARY_FILE_ENV] = file;
    process.env[SUMMARY_LABEL_ENV] = 'admin';
    process.env.GITHUB_RUN_ID = '123';
    process.env.GITHUB_RUN_ATTEMPT = '2';
    const reporter = new SafeReporter({
      outputFile: join(dir, 'ignored.json'),
    });
    // 開始前 (onBegin 前) に失敗した実行は、以前の内容を残さない
    expect(existsSync(file)).toBe(false);
    quiet(() =>
      reporter.onBegin(
        { rootDir: ROOT, projects: [] } as never,
        { allTests: () => [fakeTest('admin-chromium')] } as never
      )
    );
    // 中断した実行は running のまま残る
    const running = JSON.parse(readFileSync(file, 'utf8'));
    expect(running).toMatchObject({
      status: 'running',
      label: 'admin',
      run: { id: '123', attempt: '2' },
      selectedProjects: ['admin-chromium'],
    });
    expect(
      (globalThis as Record<symbol, unknown>)[SELECTED_PROJECTS_KEY]
    ).toEqual(['admin-chromium']);
    await quietAsync(() =>
      reporter.onEnd({
        status: 'passed',
        startTime: new Date(0),
        duration: 1,
      } as never)
    );
    const done = readFileSync(file, 'utf8');
    expect(done).not.toContain('STALE-MARKER-r5');
    expect(JSON.parse(done).status).toBe('passed');
    expect(existsSync(join(dir, 'ignored.json'))).toBe(false);
  });

  test('labels and run ids are only accepted in a safe shape', async () => {
    const file = join(dir, 'label.json');
    process.env[SUMMARY_FILE_ENV] = file;
    process.env[SUMMARY_LABEL_ENV] = `admin ${ENV.TEST_ADMIN_PASSWORD}`;
    process.env.GITHUB_RUN_ID = 'not-a-number';
    const reporter = new SafeReporter();
    await quietAsync(() =>
      reporter.onEnd({
        status: 'failed',
        startTime: new Date(0),
        duration: 1,
      } as never)
    );
    const text = readFileSync(file, 'utf8');
    expectClean(text);
    expect(JSON.parse(text)).toMatchObject({ label: null, run: null });
  });

  test('secrets crossing the truncation boundary are redacted before truncating', () => {
    const secrets = secretValuesFromEnv(ENV);
    for (const offset of [1, 4, 10, ENV.TEST_ADMIN_PASSWORD.length - 1]) {
      const message = `${'x'.repeat(2000 - offset)}${ENV.TEST_ADMIN_PASSWORD}`;
      const text = safeErrorText({ message }, secrets);
      expect(text.length).toBeLessThanOrEqual(2000);
      expect(text).not.toContain(ENV.TEST_ADMIN_PASSWORD.slice(0, offset));
    }
  });
});

describe('deploy.yml uploads only the summary each step wrote', () => {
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

  for (const [kind, label] of [
    ['Public', 'public'],
    ['Admin', 'admin'],
  ] as const) {
    test(`${kind}: a dedicated summary file is cleared, written and uploaded alone`, () => {
      const file = `\${{ runner.temp }}/e2e-safe-summary/${label}.json`;
      const run = step(`Run Post-Deploy E2E Tests (${kind})`);
      expect(run).toContain(`E2E_SAFE_SUMMARY_FILE: ${file}`);
      expect(run).toContain(`E2E_SUMMARY_LABEL: ${label}`);
      expect(run).toMatch(/rm -f "\$E2E_SAFE_SUMMARY_FILE"\s*\n\s*bun run /);
      const upload = step(`Upload ${kind} E2E Test Summary`);
      expect(upload).toContain(`path: ${file}`);
      expect(upload).toContain(
        `name: e2e-summary-${label}-attempt-\${{ github.run_attempt }}`
      );
      expect(upload).toContain('if-no-files-found: warn');
      expect(upload).toContain('if: always()');
      // 共有ディレクトリ (以前の HTML や他ステップの結果) はアップロードしない
      expect(upload).not.toContain('playwright-report-aws');
    });
  }

  test('no step uploads the shared playwright-report-aws directory', () => {
    expect(yml).not.toMatch(/path:\s*playwright-report-aws/);
  });
});

describe('E2E_ADMIN_API_CHECK=required: the admin project must actually run and pass', () => {
  const t = (
    project: string,
    status: 'passed' | 'failed' | 'skipped' | 'timedOut' | 'interrupted',
    adminCheck = false
  ) => ({ project, status, adminCheck });
  const LIST = t('admin-chromium', 'passed', true);

  test('no run, a skip, any failed attempt or a missing login-and-list mark is a problem', () => {
    expect(requiredAdminRunProblem([])).toContain('no admin-chromium test ran');
    expect(requiredAdminRunProblem([t('chromium', 'passed', true)])).toContain(
      'no admin-chromium test ran'
    );
    expect(
      requiredAdminRunProblem([LIST, t('admin-chromium', 'skipped')])
    ).toContain('skipped');
    // 初回の 401・ログイン失敗を retry の成功で隠さない
    for (const failed of ['failed', 'timedOut', 'interrupted'] as const) {
      expect(
        requiredAdminRunProblem([t('admin-chromium', failed), LIST])
      ).toContain('attempt failed');
    }
    // 負のテストだけ (grep・絞り込み) や印の無い成功では、画面一覧が未実施
    expect(requiredAdminRunProblem([t('admin-chromium', 'passed')])).toContain(
      'login-and-list'
    );
    expect(
      requiredAdminRunProblem([
        t('admin-chromium', 'passed'),
        t('admin-chromium', 'passed'),
      ])
    ).toContain('login-and-list');
    // 印は成功した試行にだけ意味がある
    expect(
      requiredAdminRunProblem([
        t('admin-chromium', 'passed', false),
        t('chromium', 'passed', true),
      ])
    ).toContain('login-and-list');
    expect(requiredAdminRunProblem([LIST])).toBeNull();
    expect(
      requiredAdminRunProblem([LIST, t('admin-chromium', 'passed')])
    ).toBeNull();
  });

  test('onTestEnd records the mark only from a passed attempt that carries it', () => {
    const reporter = new SafeReporter();
    const tests = (reporter as unknown as { tests: { adminCheck: boolean }[] })
      .tests;
    // 要素はリテラル型のまま (ADMIN_LOGIN_LIST_ANNOTATION の as const と比較できる)
    const mark = [
      { type: 'e2e-admin-check', description: 'login-and-list' } as const,
    ];
    const testCase = (annotations: unknown[]) =>
      ({
        parent: { project: () => ({ name: 'admin-chromium' }) },
        titlePath: () => ['', 'admin-chromium', 'admin-auth.spec.ts', 'login'],
        location: { file: join(ROOT, 'admin-auth.spec.ts'), line: 1 },
        annotations,
      }) as never;
    const log = console.log;
    console.log = () => {};
    try {
      for (const [status, resultMarks, testMarks] of [
        ['passed', mark, []],
        ['passed', [], mark],
        ['failed', mark, mark],
        ['passed', [{ type: 'e2e-admin-check', description: 'other' }], []],
        ['passed', [], []],
      ] as const) {
        reporter.onTestEnd(testCase([...testMarks]), {
          status,
          errors: [],
          retry: 0,
          duration: 1,
          annotations: [...resultMarks],
        } as never);
      }
    } finally {
      console.log = log;
    }
    expect(tests.map((x) => x.adminCheck)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
    expect(ADMIN_LOGIN_LIST_ANNOTATION).toEqual(mark[0]);
  });

  test('the spec marks only the logged-in browser list check, after it passed', () => {
    const spec = readFileSync(
      resolve(ROOT, 'tests/e2e/specs/admin-auth.spec.ts'),
      'utf8'
    );
    const marks = spec.match(/\.\.\.ADMIN_LOGIN_LIST_ANNOTATION/g) ?? [];
    expect(marks).toHaveLength(1);
    const check = spec.indexOf(
      "expect(problem, 'admin API list from the logged-in browser').toBeNull();"
    );
    const mark = spec.indexOf(
      'test.info().annotations.push({ ...ADMIN_LOGIN_LIST_ANNOTATION });'
    );
    expect(check).toBeGreaterThan(0);
    expect(mark).toBeGreaterThan(check);
    // 成功テストの中 (invalid credentials テストより前) にだけある
    expect(mark).toBeLessThan(
      spec.indexOf("test('should show error message with invalid credentials'")
    );
  });

  test('required runs fail on flaky tests in the config, not only in the workflow', () => {
    const config = readFileSync(
      resolve(ROOT, 'playwright.aws.config.ts'),
      'utf8'
    );
    expect(config).toMatch(
      /^\s*failOnFlakyTests: process\.env\.E2E_ADMIN_API_CHECK === 'required',$/m
    );
  });

  test('onEnd overrides a passed result, records why, and keeps credentials out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'safe-required-'));
    const saved = {
      check: process.env.E2E_ADMIN_API_CHECK,
      file: process.env[SUMMARY_FILE_ENV],
    };
    const log = console.log;
    const err = console.error;
    const printed: string[] = [];
    console.log = (m: string) => printed.push(String(m));
    console.error = (m: string) => printed.push(String(m));
    try {
      const file = join(dir, 'admin.json');
      process.env[SUMMARY_FILE_ENV] = file;
      const mark = [{ type: 'e2e-admin-check', description: 'login-and-list' }];
      const end = async (
        required: boolean,
        tests: [string, string, boolean?][]
      ) => {
        if (required) process.env.E2E_ADMIN_API_CHECK = 'required';
        else delete process.env.E2E_ADMIN_API_CHECK;
        const reporter = new SafeReporter();
        for (const [index, [project, status, marked]] of tests.entries()) {
          reporter.onTestEnd(
            {
              parent: { project: () => ({ name: project }) },
              titlePath: () => ['', project, 'admin-auth.spec.ts', 'login'],
              location: { file: join(ROOT, 'admin-auth.spec.ts'), line: 1 },
              annotations: [],
            } as never,
            {
              status,
              errors: [],
              retry: index,
              duration: 1,
              annotations: marked ? mark : [],
            } as never
          );
        }
        const override = await reporter.onEnd({
          status: 'passed',
          startTime: new Date(0),
          duration: 1,
        } as never);
        return { override, summary: JSON.parse(readFileSync(file, 'utf8')) };
      };
      const skipped = await end(true, [['admin-chromium', 'skipped']]);
      expect(skipped.override).toEqual({ status: 'failed' });
      expect(skipped.summary.status).toBe('failed');
      expect(skipped.summary.globalErrors.join('\n')).toContain('skipped');
      const none = await end(true, [['chromium', 'passed', true]]);
      expect(none.override).toEqual({ status: 'failed' });
      // 初回 401 → retry 成功 (失敗試行数 1) は失敗
      const flaky = await end(true, [
        ['admin-chromium', 'failed'],
        ['admin-chromium', 'passed', true],
      ]);
      expect(flaky.override).toEqual({ status: 'failed' });
      expect(flaky.summary.status).toBe('failed');
      expect(flaky.summary.counts).toMatchObject({ passed: 1, failed: 1 });
      // 負のテストだけ通った (印なし) 実行は失敗
      const negativeOnly = await end(true, [['admin-chromium', 'passed']]);
      expect(negativeOnly.override).toEqual({ status: 'failed' });
      expect(negativeOnly.summary.globalErrors.join('\n')).toContain(
        'login-and-list'
      );
      const ok = await end(true, [
        ['admin-chromium', 'passed', true],
        ['admin-chromium', 'passed'],
      ]);
      expect(ok.override).toBeUndefined();
      expect(ok.summary.status).toBe('passed');
      expect(
        ok.summary.tests.map((x: { adminCheck: boolean }) => x.adminCheck)
      ).toEqual([true, false]);
      // required でない実行 (公開側・手元) は従来どおり
      const notRequired = await end(false, [['chromium', 'passed']]);
      expect(notRequired.override).toBeUndefined();
      expectClean(printed.join('\n'));
    } finally {
      console.log = log;
      console.error = err;
      for (const [k, v] of [
        ['E2E_ADMIN_API_CHECK', saved.check],
        [SUMMARY_FILE_ENV, saved.file],
      ] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('deploy.yml never uploads a summary from a step that did not run', () => {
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

  test('each upload is tied to its run step id and the summary dir is reset first', () => {
    for (const [kind, id] of [
      ['Public', 'e2e_public'],
      ['Admin', 'e2e_admin'],
    ] as const) {
      expect(step(`Run Post-Deploy E2E Tests (${kind})`)).toContain(
        `id: ${id}`
      );
      expect(step(`Upload ${kind} E2E Test Summary`)).toContain(
        `steps.${id}.outcome != 'skipped'`
      );
    }
    expect(yml.indexOf('- name: Reset E2E safe summaries')).toBeLessThan(
      yml.indexOf('- name: Run Post-Deploy E2E Tests (Public)')
    );
  });
});
