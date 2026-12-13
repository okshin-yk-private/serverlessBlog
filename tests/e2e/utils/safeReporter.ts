/**
 * 実環境 (playwright.aws.config.ts) 用のレポーター。
 *
 * 標準の html / json / junit レポーターは、ステップ名 (fill の入力値 = 管理者の
 * メール・パスワード)、設定 (extraHTTPHeaders 等)、例外の呼び出しログ (送信
 * ヘッダーの Bearer・Cookie) をそのまま保存する。実環境では資格情報が使われるため、
 * ここでは合否に必要な情報 (テスト名・状態・所要時間・伏せたエラーメッセージ) だけを
 * 端末とサマリー JSON に出す。ステップ・添付・stdout の内容は保存しない。
 *
 * 伏せ方は utils/safeErrors.ts の redactSecrets (既知の秘密値 + Bearer/Basic/Cookie 等の形)。
 */

import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, sep } from 'node:path';
import type {
  FullConfig,
  FullResult,
  Reporter,
  Suite,
  TestCase,
  TestError,
  TestResult,
} from '@playwright/test/reporter';
import { redactSecrets, secretValuesFromEnv } from './safeErrors';

/**
 * onBegin で、Playwright が実際にテストを割り当てたプロジェクト名をここに記録する。
 * global-teardown.ts が admin API 検査を行うかの判定に使う。
 */
export const SELECTED_PROJECTS_KEY = Symbol.for(
  'serverless-blog.e2e.selectedProjects'
);

/**
 * サマリーの出力先を実行ごとに分けるための環境変数 (deploy.yml が Public / Admin の
 * ステップごとに別ファイルを指定する)。設定時は outputFile オプションより優先する。
 */
export const SUMMARY_FILE_ENV = 'E2E_SAFE_SUMMARY_FILE';
/** サマリーに記録する実行の種別 (public / admin)。値はラベルとしてだけ使う。 */
export const SUMMARY_LABEL_ENV = 'E2E_SUMMARY_LABEL';

interface SafeReporterOptions {
  /**
   * サマリー JSON の出力先。開始時に既存ファイルを消し、onBegin で
   * status: "running" を書き、onEnd で最終結果に置き換える。開始前に失敗した実行は
   * ファイルを残さず、中断した実行は "running" のまま残る (以前の結果を再掲しない)。
   */
  outputFile?: string;
  /**
   * true なら実行後に各プロジェクトの outputDir を削除する。失敗時に Playwright が
   * 書く error-context.md (エラー文・ページ情報) を残さないため。誤削除を避けるため
   * `test-results/aws` 配下の outputDir だけを対象にする。
   */
  purgeOutputDir?: boolean;
}

export function isPurgeableOutputDir(dir: string): boolean {
  return dir.endsWith(`${sep}test-results${sep}aws`);
}

interface SummaryTest {
  project: string;
  title: string;
  location: string;
  status: TestResult['status'];
  retry: number;
  durationMs: number;
  errors: string[];
  /** この試行が正常ログイン後の画面からの管理 API 一覧検査まで通ったか (印の有無)。 */
  adminCheck: boolean;
}

const MAX_ERROR_CHARS = 2000;

/** global-teardown.ts と同じ名前 (循環 import を避けて定義を分ける)。 */
const ADMIN_PROJECT = 'admin-chromium';

/**
 * admin-auth.spec.ts の成功テストが、実環境で正常ログイン → ログインした画面からの
 * 管理 API 一覧 (HTTP 200 + items) まで通ったときだけ付ける印 (testInfo.annotations)。
 * テスト名や選択された件数ではなく、この印で必須の検査が実行されたことを確かめる。
 */
export const ADMIN_LOGIN_LIST_ANNOTATION = {
  type: 'e2e-admin-check',
  description: 'login-and-list',
} as const;

/**
 * `E2E_ADMIN_API_CHECK=required` (deploy.yml の Admin ステップ・手元の required 実行)
 * で、admin-chromium の検査が実際に通ったかを判定する。問題があれば固定文言を返す。
 * 試行ごとに判定する: 1 件も実行されない (filter・grep・設定漏れ)、skip を含む、
 * どれかの試行が失敗した (初回の 401 やログイン失敗を retry の成功で隠さない)、
 * 正常ログイン後の画面一覧の印を持つ成功試行が無い (負のテストだけ・絞り込み) 場合は、
 * 検査が成功したとは言えないので失敗にする。global-teardown の一覧検査は別セッション
 * なので、この印の代わりにはならない。
 */
export function requiredAdminRunProblem(
  tests: readonly (Pick<SummaryTest, 'project' | 'status'> & {
    adminCheck?: boolean;
  })[]
): string | null {
  const admin = tests.filter((t) => t.project === ADMIN_PROJECT);
  if (admin.length === 0) {
    return 'E2E_ADMIN_API_CHECK=required but no admin-chromium test ran';
  }
  if (admin.some((t) => t.status === 'skipped')) {
    return 'E2E_ADMIN_API_CHECK=required but an admin-chromium test was skipped';
  }
  if (admin.some((t) => t.status !== 'passed')) {
    return 'E2E_ADMIN_API_CHECK=required but an admin-chromium test attempt failed (a passing retry does not count)';
  }
  if (!admin.some((t) => t.status === 'passed' && t.adminCheck === true)) {
    return 'E2E_ADMIN_API_CHECK=required but the logged-in admin list check (login-and-list) did not pass';
  }
  return null;
}

function hasAdminCheck(
  annotations: readonly { type: string; description?: string }[]
): boolean {
  return annotations.some(
    (a) =>
      a.type === ADMIN_LOGIN_LIST_ANNOTATION.type &&
      a.description === ADMIN_LOGIN_LIST_ANNOTATION.description
  );
}

export function safeErrorText(
  error: TestError | undefined,
  secrets: string[]
): string {
  if (!error) return '';
  // stack・snippet・value は使わない (呼び出しログや変数値を含みうる)。
  // 先に伏せてから切り詰める (切り詰め位置をまたぐ秘密値の一部を残さない)。
  return redactSecrets(error.message ?? 'error without message', secrets).slice(
    0,
    MAX_ERROR_CHARS
  );
}

export default class SafeReporter implements Reporter {
  private readonly outputFile: string | undefined;
  private readonly label: string | undefined;
  private readonly run: { id: string; attempt: string } | undefined;
  private selectedProjects: string[] = [];
  private readonly purgeOutputDir: boolean;
  private outputDirs: string[] = [];
  private readonly secrets = secretValuesFromEnv();
  private readonly tests: SummaryTest[] = [];
  private readonly globalErrors: string[] = [];
  private rootDir = '';

  constructor(options: SafeReporterOptions = {}) {
    this.outputFile = process.env[SUMMARY_FILE_ENV] || options.outputFile;
    const label = process.env[SUMMARY_LABEL_ENV];
    this.label = label && /^[a-z0-9-]{1,32}$/.test(label) ? label : undefined;
    const { GITHUB_RUN_ID: id, GITHUB_RUN_ATTEMPT: attempt } = process.env;
    this.run =
      id && attempt && /^\d+$/.test(id) && /^\d+$/.test(attempt)
        ? { id, attempt }
        : undefined;
    this.purgeOutputDir = options.purgeOutputDir ?? false;
    // 以前の実行のサマリーを今回の結果として扱わない
    if (this.outputFile) rmSync(this.outputFile, { force: true });
  }

  private writeSummary(summary: Record<string, unknown>): void {
    if (!this.outputFile) return;
    mkdirSync(dirname(this.outputFile), { recursive: true });
    const tmp = `${this.outputFile}.tmp-${process.pid}`;
    writeFileSync(
      tmp,
      `${JSON.stringify(
        {
          label: this.label ?? null,
          run: this.run ?? null,
          selectedProjects: this.selectedProjects,
          ...summary,
        },
        null,
        2
      )}\n`
    );
    renameSync(tmp, this.outputFile);
  }

  printsToStdio(): boolean {
    return true;
  }

  onBegin(config: FullConfig, suite: Suite): void {
    this.rootDir = config.rootDir;
    this.outputDirs = [
      ...new Set((config.projects ?? []).map((p) => p.outputDir)),
    ];
    const tests = suite.allTests();
    this.selectedProjects = [
      ...new Set(tests.map((t) => t.parent.project()?.name ?? '')),
    ].filter((name) => name !== '');
    (globalThis as Record<symbol, unknown>)[SELECTED_PROJECTS_KEY] = [
      ...this.selectedProjects,
    ];
    console.log(`Running ${tests.length} test(s) (safe reporter)`);
    this.writeSummary({ status: 'running', tests: [], globalErrors: [] });
  }

  // テスト中の stdout/stderr は入力値等を含みうるので転記しない
  onStdOut(): void {}
  onStdErr(): void {}

  onTestEnd(test: TestCase, result: TestResult): void {
    const project = test.parent.project()?.name ?? '';
    const title = redactSecrets(
      test.titlePath().slice(3).join(' › '),
      this.secrets
    );
    const file = test.location.file.startsWith(this.rootDir)
      ? test.location.file.slice(this.rootDir.length + 1)
      : test.location.file;
    const errors = result.errors.map((e) => safeErrorText(e, this.secrets));
    this.tests.push({
      project,
      title,
      location: `${file}:${test.location.line}`,
      status: result.status,
      retry: result.retry,
      durationMs: result.duration,
      errors,
      // 試行ごとの印 (result.annotations) を優先し、無い場合だけテストの印を見る
      adminCheck:
        result.status === 'passed' &&
        hasAdminCheck(
          (result.annotations ?? []).length
            ? result.annotations
            : (test.annotations ?? [])
        ),
    });
    const mark =
      result.status === 'passed'
        ? '✓'
        : result.status === 'skipped'
          ? '-'
          : '✘';
    console.log(
      `  ${mark} [${project}] ${title} (${result.duration}ms)${result.retry ? ` retry #${result.retry}` : ''}`
    );
    for (const e of errors) console.log(indent(e));
  }

  onError(error: TestError): void {
    const text = safeErrorText(error, this.secrets);
    this.globalErrors.push(text);
    console.error(`Error: ${text}`);
  }

  // Reporter の契約 (Promise を返す) に合わせて async。上書きした status は
  // Playwright が終了コードに反映する。
  async onEnd(
    result: FullResult
  ): Promise<{ status?: FullResult['status'] } | undefined> {
    const count = (s: TestResult['status']) =>
      this.tests.filter((t) => t.status === s).length;
    // Admin ステップ (required) で admin のテストが通っていなければ、全体を失敗にする
    let status = result.status;
    if (process.env.E2E_ADMIN_API_CHECK === 'required') {
      const problem = requiredAdminRunProblem(this.tests);
      if (problem) {
        this.globalErrors.push(problem);
        console.error(`Error: ${problem}`);
        if (status === 'passed') status = 'failed';
      }
    }
    const summary = {
      status,
      startTime: result.startTime.toISOString(),
      durationMs: result.duration,
      counts: {
        passed: count('passed'),
        failed: count('failed'),
        timedOut: count('timedOut'),
        skipped: count('skipped'),
        interrupted: count('interrupted'),
      },
      tests: this.tests,
      globalErrors: this.globalErrors,
    };
    console.log(
      `${summary.counts.passed} passed, ${summary.counts.failed + summary.counts.timedOut} failed, ${summary.counts.skipped} skipped; ${this.globalErrors.length} global error(s); status: ${status}`
    );
    this.writeSummary(summary);
    if (this.purgeOutputDir) {
      for (const dir of this.outputDirs.filter(isPurgeableOutputDir)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    return status === result.status ? undefined : { status };
  }
}

function indent(text: string): string {
  return text
    .split('\n')
    .map((line) => `      ${line}`)
    .join('\n');
}
