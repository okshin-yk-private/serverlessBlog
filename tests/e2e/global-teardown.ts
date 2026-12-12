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
 *
 * Requirements:
 * - R43: Playwright E2Eテスト
 * - R44: テストデータ管理
 */

import type { FullConfig } from '@playwright/test';
import { E2E_TEST_PREFIX, verifyAdminPostList } from './utils/awsCleanup';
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
  adminBaseURL: string;
  obtainSession: typeof obtainAdminSession;
  createClient: typeof createAdminApiClient;
  log: (message: string) => void;
}

/**
 * 認証済みの admin 一覧取得を検査する。認証情報が無い実行 (公開側だけの実行) は
 * 検査対象外として skip し、それ以外の失敗はすべて throw する。
 */
export async function verifyAwsAdminApi(deps: AwsTeardownDeps): Promise<void> {
  // 実 Cognito に admin@example.com 等の MSW 用デフォルトは存在しないので使わない
  const email = deps.env.TEST_ADMIN_EMAIL;
  const password = deps.env.TEST_ADMIN_PASSWORD;
  if (!email || !password) {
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
    throw new Error(
      'Could not authenticate for the admin API check (see the warning above).'
    );
  }

  const client = await deps.createClient(deps.adminBaseURL, apiBase, session);
  try {
    const { leftoverTestPosts } = await verifyAdminPostList(
      client.http,
      apiBase,
      session.idToken
    );
    deps.log('✅ Authenticated admin post list succeeded (draft, published)');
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
      adminBaseURL: resolveAdminBaseURL(config),
      obtainSession: obtainAdminSession,
      createClient: createAdminApiClient,
      log: (message) => console.log(message),
    });
  }

  console.log('✅ E2E Test Global Teardown Complete');
}

export default globalTeardown;
