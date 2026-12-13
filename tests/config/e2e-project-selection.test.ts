import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * global-teardown の「admin API 検査を行うか」を、実際の Playwright ランナーで確かめる。
 *
 * 旧実装は process.argv の --project を自前で解釈しており、Playwright 自身が受理する
 * ワイルドカード (--project=admin-*)、複数指定 (--project chromium admin-chromium)、
 * 大文字小文字の違い (--project=ADMIN-CHROMIUM) で admin spec を実行しても検査が
 * 抜けていた。現在は safeReporter が onBegin で記録した「テストを割り当てた
 * プロジェクト」だけを見る。ここでは本物のレポーターと本物の verifyAwsAdminApi を
 * 使い、ログイン部分だけを架空の実装に差し替えた一時プロジェクトで検証する
 * (ブラウザ・ネットワークは使わない)。
 */

const ROOT = resolve(import.meta.dir, '../..');
let dir: string;

beforeAll(() => {
  // Playwright はリポジトリ外のファイルから読み込んだリポジトリの TypeScript を変換しないので、
  // git 管理外の test-results/ 配下に一時プロジェクトを置く (終了時に削除)
  mkdirSync(join(ROOT, 'test-results'), { recursive: true });
  dir = mkdtempSync(join(ROOT, 'test-results', 'e2e-project-selection-'));
  mkdirSync(join(dir, 'specs'));
  writeFileSync(
    join(dir, 'specs', 'home.spec.ts'),
    "import { test } from '@playwright/test';\ntest('public page', () => {});\n"
  );
  writeFileSync(
    join(dir, 'specs', 'admin-auth.spec.ts'),
    "import { test } from '@playwright/test';\ntest('admin login', () => {});\n"
  );
  writeFileSync(
    join(dir, 'pw.config.ts'),
    `import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './specs',
  reporter: [[${JSON.stringify(join(ROOT, 'tests/e2e/utils/safeReporter.ts'))}, { outputFile: 'out/summary.json' }]],
  globalTeardown: './teardown.ts',
  outputDir: 'test-results/aws',
  projects: [
    { name: 'chromium', testMatch: ['**/home.spec.ts'] },
    { name: 'admin-chromium', testMatch: ['**/admin-auth.spec.ts'] },
  ],
});
`
  );
  // 本物の verifyAwsAdminApi に、ログインだけ架空の実装を渡す。
  // ログインが呼ばれたら ADMIN_CHECK_RAN を出し、null を返して認証失敗 (非ゼロ終了) にする。
  writeFileSync(
    join(dir, 'teardown.ts'),
    `import { recordedSelectedProjects, verifyAwsAdminApi } from ${JSON.stringify(join(ROOT, 'tests/e2e/global-teardown.ts'))};
export default async function () {
  await verifyAwsAdminApi({
    env: process.env,
    selectedProjects: recordedSelectedProjects(),
    adminBaseURL: 'https://dev.example.test/admin/',
    obtainSession: async () => { console.log('ADMIN_CHECK_RAN'); return null; },
    createClient: async () => { throw new Error('not reached'); },
    log: (m) => console.log(m),
  });
}
`
  );
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function run(args: string[], extraEnv: Record<string, string> = {}) {
  const r = spawnSync(
    join(ROOT, 'node_modules/.bin/playwright'),
    ['test', '-c', 'pw.config.ts', ...args],
    {
      cwd: dir,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        CI: 'true',
        TEST_ADMIN_EMAIL: 'fake-admin@example.invalid',
        TEST_ADMIN_PASSWORD: 'fake-password-sel',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 60000,
    }
  );
  const out = `${r.stdout}${r.stderr}`;
  return {
    status: r.status,
    ran: out.includes('ADMIN_CHECK_RAN'),
    skipped: out.includes('admin-chromium did not run'),
    unknown: out.includes('Could not determine which Playwright projects ran'),
    out,
  };
}

describe('admin API check follows the projects Playwright actually ran (real runner)', () => {
  const adminRuns: [string, string[]][] = [
    ['no --project (all projects)', []],
    ['--project admin-chromium', ['--project', 'admin-chromium']],
    ['--project=admin-chromium', ['--project=admin-chromium']],
    ['wildcard --project=admin-*', ['--project=admin-*']],
    [
      'multiple values --project chromium admin-chromium',
      ['--project', 'chromium', 'admin-chromium'],
    ],
    [
      'repeated flags --project=chromium --project=admin-chromium',
      ['--project=chromium', '--project=admin-chromium'],
    ],
    ['different case --project=ADMIN-CHROMIUM', ['--project=ADMIN-CHROMIUM']],
  ];
  for (const [name, args] of adminRuns) {
    test(`runs the check: ${name}`, () => {
      const r = run(args);
      expect(r.ran).toBe(true);
      expect(r.status).not.toBe(0);
    }, 70000);
  }

  test('skips the check when only the public project ran', () => {
    const r = run(['--project=chromium']);
    expect(r.ran).toBe(false);
    expect(r.skipped).toBe(true);
    expect(r.status).toBe(0);
  }, 70000);

  test('skips the check when the admin project is selected but a file filter leaves it no tests', () => {
    const r = run([
      '--project=admin-chromium',
      '--project=chromium',
      'home.spec',
    ]);
    expect(r.ran).toBe(false);
    expect(r.skipped).toBe(true);
    expect(r.status).toBe(0);
  }, 70000);

  test('E2E_ADMIN_API_CHECK=required runs the check even for a public-only run', () => {
    const r = run(['--project=chromium'], { E2E_ADMIN_API_CHECK: 'required' });
    expect(r.ran).toBe(true);
    expect(r.status).not.toBe(0);
  }, 70000);

  test('fails instead of skipping when another reporter replaces the safe reporter', () => {
    const r = run(['--project=chromium', '--reporter=line']);
    expect(r.ran).toBe(false);
    expect(r.unknown).toBe(true);
    expect(r.status).not.toBe(0);
  }, 70000);

  test('the summary records the selected projects for the run', () => {
    run(['--project=admin-*']);
    const summary = JSON.parse(
      readFileSync(join(dir, 'out/summary.json'), 'utf8')
    );
    expect(summary.selectedProjects).toEqual(['admin-chromium']);
  }, 70000);
});
