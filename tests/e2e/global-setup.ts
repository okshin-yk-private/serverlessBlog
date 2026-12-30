/**
 * Playwright Global Setup
 *
 * E2Eテスト実行前のグローバルセットアップ
 * - MSW環境: MSWワーカーの初期化とモックAPIの準備
 * - AWS環境: 実環境への接続確認
 *
 * Requirements:
 * - R43: Playwright E2Eテスト
 * - R44: テストデータ管理
 */

import {
  chromium,
  request,
  type APIRequestContext,
  type FullConfig,
} from '@playwright/test';
import { resetMockPosts } from './mocks/mockData';

/**
 * 実環境の接続確認。旧実装はブラウザを開き、extraHTTPHeaders で Basic を全リクエスト
 * (ページが読み込む別ホスト・同じホストの別ポートのサブリソースやリダイレクト先を含む)
 * に付けていた。ここではブラウザを使わず、次の条件で GET を 1 回だけ送る:
 * - 送信先は baseURL のオリジン直下だけ。リダイレクトは追わない (3xx は結果として報告)
 * - Basic はそのオリジンに限定した httpCredentials で、401 チャレンジにだけ応答する
 * - 出力は HTTP 状態と段階だけ (URL・ヘッダー・Playwright の元の例外は出さない)
 * 接続確認は従来どおり失敗してもテストを止めない (各テストが失敗として検出する)。
 */
export async function checkRealEnvironmentConnection(
  baseURL: string,
  env: NodeJS.ProcessEnv = process.env,
  newContext: (
    options: Parameters<typeof request.newContext>[0]
  ) => Promise<APIRequestContext> = (options) => request.newContext(options)
): Promise<{ ok: boolean; detail: string }> {
  let origin: string;
  try {
    origin = new URL(baseURL).origin;
  } catch {
    return {
      ok: false,
      detail: 'the base URL is not a valid URL (value not shown)',
    };
  }
  const username = env.DEV_BASIC_AUTH_USERNAME;
  const password = env.DEV_BASIC_AUTH_PASSWORD;
  let context: APIRequestContext | undefined;
  try {
    context = await newContext({
      httpCredentials:
        username && password ? { username, password, origin } : undefined,
      maxRedirects: 0,
    });
    const res = await context.get(`${origin}/`, {
      maxRedirects: 0,
      timeout: 30000,
    });
    const status = res.status();
    if (status >= 200 && status < 300)
      return { ok: true, detail: `HTTP ${status}` };
    if (status >= 300 && status < 400) {
      return { ok: false, detail: `HTTP ${status} redirect (not followed)` };
    }
    return { ok: false, detail: `unexpected HTTP ${status}` };
  } catch {
    return {
      ok: false,
      detail:
        'could not connect (details suppressed to avoid leaking credentials)',
    };
  } finally {
    await context?.dispose().catch(() => {});
  }
}

// MSWモックが有効かどうかを判定
const isMSWEnabled = process.env.VITE_ENABLE_MSW_MOCK !== 'false';

async function globalSetup(config: FullConfig) {
  console.log('🚀 E2E Test Global Setup Starting...');
  console.log(`📋 Mode: ${isMSWEnabled ? 'MSW Mock' : 'AWS Real Environment'}`);

  if (isMSWEnabled) {
    // MSW環境: モックデータをリセットしてMSWワーカーを初期化
    resetMockPosts();
    console.log('✅ Mock data reset complete');

    const baseURL = config.projects[0].use.baseURL || 'http://localhost:3000';
    // パス・クエリは出さない (オリジンだけ。解析できなければ値を出さない)
    let shownOrigin = '(invalid URL, value not shown)';
    try {
      shownOrigin = new URL(baseURL).origin;
    } catch {
      // 値は出さない
    }
    console.log(`📍 Base URL origin: ${shownOrigin}`);

    console.log('🌐 Initializing MSW worker...');
    const browser = await chromium.launch();
    const context = await browser.newContext();
    const page = await context.newPage();

    try {
      await page.goto(baseURL, { waitUntil: 'networkidle', timeout: 30000 });
      console.log('✅ MSW worker initialization complete');
    } catch (error) {
      console.warn(
        '⚠️  Could not initialize MSW worker:',
        error instanceof Error ? error.message.split('\n')[0] : 'unknown error'
      );
      console.log('   Tests will proceed without MSW mock (may use real API)');
    } finally {
      await context.close();
      await browser.close();
    }
  } else {
    // AWS環境: 接続確認 (公開側 baseURL のオリジンへ GET 1 回だけ)
    console.log(
      '🔑 Basic Auth:',
      process.env.DEV_BASIC_AUTH_USERNAME && process.env.DEV_BASIC_AUTH_PASSWORD
        ? 'configured'
        : 'not configured'
    );
    console.log('🌐 Testing connection to real environment...');
    const outcome = await checkRealEnvironmentConnection(
      config.projects[0]?.use.baseURL || 'http://localhost:5173'
    );
    if (outcome.ok) {
      console.log(
        `✅ Real environment connection successful (${outcome.detail})`
      );
    } else {
      console.warn(`⚠️  Real environment check: ${outcome.detail}`);
      console.log('   Tests may fail if the environment is not accessible');
    }
  }

  console.log('✅ E2E Test Global Setup Complete\n');
}

export default globalSetup;
