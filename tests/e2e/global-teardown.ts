/**
 * Playwright Global Teardown
 *
 * E2Eテスト実行後のグローバル後処理
 * - MSW環境: 特になし（インメモリデータは自動破棄）
 * - AWS環境: 認証済みの admin 記事一覧が取得できることを確かめる (削除はしない)
 *
 * playwright.aws.config.ts が実環境で流すのは閲覧 (home/article) と認証
 * (admin-auth) の spec だけで、どれもデータを作らない。ここで `[E2E-TEST]` を
 * 一括削除すると、手動検証などで作成中の既存データまで消してしまう。削除は
 * dev ガード付きの `bun run cleanup:test-data` で明示的に行う。
 *
 * AWS 環境の認証は admin SPA と同じ経路を通す: 実 UI でログインし
 * (Amplify SRP → Cognito)、SPA が sessionStorage に置いた ID トークンと、
 * DEV の CloudFront がログイン時に発行する環境ゲート Cookie で admin API を呼ぶ
 * (utils/adminAuth.ts)。Cookie が無いと /api/* は CloudFront で 401 になる。
 *
 * 認証情報が渡された実行で一覧取得・認証に失敗した場合は throw し、Playwright の
 * 終了コードで呼び出し側 (deploy.yml の E2E ステップ) に検知させる。
 * `E2E_ADMIN_API_CHECK=required` では認証情報の欠落も失敗にする (検査未実施の誤成功を防ぐ)。
 * 例外は SafeE2EError だけを投げ、Bearer・Cookie を含みうる元の例外は出さない。
 *
 * Requirements:
 * - R43: Playwright E2Eテスト
 * - R44: テストデータ管理
 */

import type { FullConfig } from '@playwright/test';
import { E2E_TEST_PREFIX, verifyAdminPostList } from './utils/awsCleanup';
import { SafeE2EError, toSafeMessage } from './utils/safeErrors';
import { SELECTED_PROJECTS_KEY } from './utils/safeReporter';
import {
  assertApiSharesAdminOrigin,
  basicAuthFromEnv,
  createAdminApiClient,
  obtainAdminSession,
  resolveAdminBaseURL,
  resolveApiBase,
} from './utils/adminAuth';

export interface AwsTeardownDeps {
  env: NodeJS.ProcessEnv;
  /**
   * 今回の実行で Playwright が実際にテストを割り当てたプロジェクト名
   * (utils/safeReporter.ts が onBegin で記録)。記録が無ければ null。
   */
  selectedProjects: readonly string[] | null;
  adminBaseURL: string;
  obtainSession: typeof obtainAdminSession;
  createClient: typeof createAdminApiClient;
  log: (message: string) => void;
}

/**
 * `E2E_ADMIN_API_CHECK=required` (deploy.yml の Admin ステップが設定) のときは
 * 管理者の認証情報が無いことを失敗にする。未設定なら認証情報がある場合だけ検査し、
 * 無ければ skip する (公開側だけの実行)。
 */
export function adminApiCheckRequired(env: NodeJS.ProcessEnv): boolean {
  return env.E2E_ADMIN_API_CHECK === 'required';
}

export const ADMIN_PROJECT_NAME = 'admin-chromium';

/**
 * safeReporter が onBegin で記録した「実際にテストを割り当てたプロジェクト」を読む
 * (globalThis 経由。レポーターとグローバル teardown はランナーの同じプロセスで動き、
 * onBegin は teardown より前に呼ばれる)。--project の複数指定・ワイルドカード・
 * 大文字小文字の違い、ファイル指定による絞り込みは Playwright 自身が解決した結果
 * なので、ここで argv を解釈し直さない。環境変数と違い、外から値を持ち込めない。
 * 記録が無い・壊れている場合は null (判定不能)。
 */
export function recordedSelectedProjects(): string[] | null {
  const value: unknown = (globalThis as Record<symbol, unknown>)[
    SELECTED_PROJECTS_KEY
  ];
  return Array.isArray(value) && value.every((p) => typeof p === 'string')
    ? [...value]
    : null;
}

/**
 * 認証済みの admin 一覧取得を読み取りのみで検査する。失敗はすべて
 * SafeE2EError (段階・パス・HTTP 状態のみ) として throw し、元の例外
 * (送信ヘッダーを含みうる) はランナーに渡さない。
 */
export async function verifyAwsAdminApi(deps: AwsTeardownDeps): Promise<void> {
  try {
    await runAdminApiCheck(deps);
  } catch (error) {
    if (error instanceof SafeE2EError) throw error;
    throw new SafeE2EError(
      'config',
      `admin API check failed: ${toSafeMessage(error)}`
    );
  }
}

async function runAdminApiCheck(deps: AwsTeardownDeps): Promise<void> {
  // 実 Cognito に admin@example.com 等の MSW 用デフォルトは存在しないので使わない
  const email = deps.env.TEST_ADMIN_EMAIL;
  const password = deps.env.TEST_ADMIN_PASSWORD;
  const required = adminApiCheckRequired(deps.env);
  // 規則:
  // - required (deploy.yml の Admin ステップ) は、選択に関係なく必ず検査する
  //   (公開側だけの実行に required を付けた場合も検査し、認証情報が無ければ失敗)。
  // - required でなければ、admin-chromium に実際にテストが割り当てられたときだけ検査する。
  // - 選択を判定できない (安全なレポーターが動いていない) ときは、検査を飛ばして
  //   成功させないよう失敗にする。
  if (!required) {
    if (deps.selectedProjects === null) {
      throw new SafeE2EError(
        'config',
        'Could not determine which Playwright projects ran (the safe reporter of playwright.aws.config.ts did not record them); refusing to skip the admin API check silently. Set E2E_ADMIN_API_CHECK=required or run with the configured reporter.'
      );
    }
    if (!deps.selectedProjects.includes(ADMIN_PROJECT_NAME)) {
      // 公開側だけの実行。手元で管理者の認証情報を export していても admin API には触れない。
      deps.log('ℹ️  admin-chromium did not run. Skipping the admin API check.');
      return;
    }
  }
  if (!email || !password) {
    if (required) {
      throw new SafeE2EError(
        'config',
        'E2E_ADMIN_API_CHECK=required but TEST_ADMIN_EMAIL/TEST_ADMIN_PASSWORD are not both set; the admin API check did not run.'
      );
    }
    deps.log(
      'ℹ️  TEST_ADMIN_EMAIL/TEST_ADMIN_PASSWORD not set. Skipping the authenticated admin API check.'
    );
    return;
  }

  const apiBase = resolveApiBase(deps.adminBaseURL);
  assertApiSharesAdminOrigin(deps.adminBaseURL, apiBase);
  const session = await deps.obtainSession(deps.adminBaseURL, email, password, {
    basicAuth: basicAuthFromEnv(deps.env),
  });
  if (!session) {
    throw new SafeE2EError(
      'auth',
      'Could not authenticate for the admin API check (see the warning above).'
    );
  }

  // 読み取り専用: DELETE は送信前に拒否される
  const client = await deps.createClient(
    deps.adminBaseURL,
    apiBase,
    session,
    undefined,
    { readOnly: true }
  );
  try {
    const { leftoverTestPosts } = await verifyAdminPostList(
      client.http,
      apiBase,
      session.idToken
    );
    deps.log('✅ Authenticated admin post list succeeded (draft, published)');
    // required (deploy.yml の Admin ステップ) は admin-chromium の実行が前提。一覧検査だけ
    // 通っても、ログイン画面と画面からの管理 API 検査が実行されていなければ失敗にする。
    if (
      required &&
      !(deps.selectedProjects ?? []).includes(ADMIN_PROJECT_NAME)
    ) {
      throw new SafeE2EError(
        'config',
        'E2E_ADMIN_API_CHECK=required but admin-chromium did not run (or the safe reporter did not record it); the admin login and browser API checks did not run.'
      );
    }
    if (leftoverTestPosts > 0) {
      deps.log(
        `ℹ️  ${leftoverTestPosts} ${E2E_TEST_PREFIX} post(s) remain. ` +
          'This smoke run does not delete data; use `bun run cleanup:test-data` (DEV only).'
      );
    }
  } finally {
    await client.dispose();
  }
}

async function globalTeardown(config: FullConfig) {
  console.log('\n🧹 E2E Test Global Teardown Starting...');

  // MSWモックが有効かどうかを判定
  if (process.env.VITE_ENABLE_MSW_MOCK === 'false') {
    await verifyAwsAdminApi({
      env: process.env,
      selectedProjects: recordedSelectedProjects(),
      adminBaseURL: resolveAdminBaseURL(config),
      obtainSession: obtainAdminSession,
      createClient: createAdminApiClient,
      log: (message) => console.log(message),
    });
  }

  console.log('✅ E2E Test Global Teardown Complete');
}

export default globalTeardown;
