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

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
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

interface SafeReporterOptions {
  /** サマリー JSON の出力先 */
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
}

const MAX_ERROR_CHARS = 2000;

export function safeErrorText(
  error: TestError | undefined,
  secrets: string[]
): string {
  if (!error) return '';
  // stack・snippet・value は使わない (呼び出しログや変数値を含みうる)
  const text = (error.message ?? 'error without message').slice(
    0,
    MAX_ERROR_CHARS
  );
  return redactSecrets(text, secrets);
}

export default class SafeReporter implements Reporter {
  private readonly outputFile: string | undefined;
  private readonly purgeOutputDir: boolean;
  private outputDirs: string[] = [];
  private readonly secrets = secretValuesFromEnv();
  private readonly tests: SummaryTest[] = [];
  private readonly globalErrors: string[] = [];
  private rootDir = '';

  constructor(options: SafeReporterOptions = {}) {
    this.outputFile = options.outputFile;
    this.purgeOutputDir = options.purgeOutputDir ?? false;
  }

  printsToStdio(): boolean {
    return true;
  }

  onBegin(config: FullConfig, suite: Suite): void {
    this.rootDir = config.rootDir;
    this.outputDirs = [
      ...new Set((config.projects ?? []).map((p) => p.outputDir)),
    ];
    console.log(`Running ${suite.allTests().length} test(s) (safe reporter)`);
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

  onEnd(result: FullResult): void {
    const count = (s: TestResult['status']) =>
      this.tests.filter((t) => t.status === s).length;
    const summary = {
      status: result.status,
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
      `${summary.counts.passed} passed, ${summary.counts.failed + summary.counts.timedOut} failed, ${summary.counts.skipped} skipped; ${this.globalErrors.length} global error(s); status: ${result.status}`
    );
    if (this.outputFile) {
      mkdirSync(dirname(this.outputFile), { recursive: true });
      writeFileSync(this.outputFile, `${JSON.stringify(summary, null, 2)}\n`);
    }
    if (this.purgeOutputDir) {
      for (const dir of this.outputDirs.filter(isPurgeableOutputDir)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
}

function indent(text: string): string {
  return text
    .split('\n')
    .map((line) => `      ${line}`)
    .join('\n');
}
