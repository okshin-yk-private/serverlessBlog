import { test, expect } from '../fixtures/csp';
import {
  ADMIN_SESSION_TOKEN_KEY,
  assertApiSharesAdminOrigin,
  resolveApiBase,
} from '../utils/adminAuth';

/**
 * 管理画面認証フローの最小限E2Eテスト
 *
 * このテストは重要なユーザーフローのみを検証します：
 * - ログイン成功フロー
 * - ログイン失敗フロー
 *
 * 詳細なバリデーションやエラーハンドリングは統合テスト・ユニットテストで実施済みです。
 *
 * Requirements:
 * - R43: UI E2Eテスト（最小限）（管理者認証フロー）
 */

test.describe('Admin Authentication - Minimal E2E', () => {
  // テスト用の認証情報
  const testCredentials = {
    email: process.env.TEST_ADMIN_EMAIL || 'admin@example.com',
    password: process.env.TEST_ADMIN_PASSWORD || 'testpassword',
  };

  test.beforeEach(async ({ adminLoginPage }) => {
    // 各テスト前にログインページに移動
    await adminLoginPage.navigate();
    // ストレージをクリアして認証状態をリセット
    await adminLoginPage.clearCredentials();
  });

  test('should successfully login with valid credentials', async ({
    adminLoginPage,
    page,
  }) => {
    // 実 AWS 環境 (MSW 無効) では実在する Cognito ユーザーが必要。
    // CI では auth モジュールが作るテストユーザーの認証情報が SSM 経由で
    // 渡る (deploy.yml)。手元での実環境実行など未設定の場合のみスキップする。
    // deploy.yml の Admin ステップは E2E_ADMIN_API_CHECK=required を設定し、
    // 認証情報の欠落を skip (= 検査未実施のまま成功) ではなく失敗にする。
    const missingRealCredentials =
      process.env.VITE_ENABLE_MSW_MOCK === 'false' &&
      !(process.env.TEST_ADMIN_EMAIL && process.env.TEST_ADMIN_PASSWORD);
    if (
      missingRealCredentials &&
      process.env.E2E_ADMIN_API_CHECK === 'required'
    ) {
      throw new Error(
        'E2E_ADMIN_API_CHECK=required but TEST_ADMIN_EMAIL/TEST_ADMIN_PASSWORD are not both set'
      );
    }
    test.skip(
      missingRealCredentials,
      '実環境では TEST_ADMIN_EMAIL/TEST_ADMIN_PASSWORD が必要'
    );

    // Act: 有効な認証情報でログイン
    await adminLoginPage.login(testCredentials.email, testCredentials.password);

    // Assert: ダッシュボードにリダイレクトされることを確認
    await page.waitForURL('**/dashboard', { timeout: 10000 });
    expect(page.url()).toContain('/dashboard');

    // 実環境では、ログインしたブラウザ自身 (DEV ゲート Cookie + Bearer) から admin API が
    // 成功することまで確かめる。画面遷移だけでは、Cookie を失った画面の API 呼び出しが
    // CloudFront で 401 になっていても成功に見える。global-teardown の一覧検査は
    // 別ブラウザでの独立ログインなので、この確認の代わりにはならない。
    if (process.env.VITE_ENABLE_MSW_MOCK === 'false') {
      const adminBase = (test.info().project.use.baseURL ?? '').replace(
        /\/*$/,
        '/'
      );
      const apiBase = resolveApiBase(adminBase);
      assertApiSharesAdminOrigin(adminBase, apiBase);
      const status = await page.evaluate(
        async ({ url, key }) => {
          const token = sessionStorage.getItem(key);
          if (!token) return -1;
          const res = await fetch(url, {
            headers: { Authorization: `Bearer ${token}` },
            credentials: 'same-origin',
            redirect: 'manual',
          });
          return res.status;
        },
        {
          url: `${apiBase}/admin/posts?publishStatus=draft&limit=1`,
          key: ADMIN_SESSION_TOKEN_KEY,
        }
      );
      // -1: トークン無し、0: リダイレクト (追わない)、401: Cookie か Bearer の欠落
      expect(status, 'admin API status from the logged-in browser').toBe(200);
    }
  });

  test('should show error message with invalid credentials', async ({
    adminLoginPage,
  }) => {
    // Arrange: 無効な認証情報
    const invalidCredentials = {
      email: 'invalid@example.com',
      password: 'wrongpassword',
    };

    // Act: 無効な認証情報でログイン
    await adminLoginPage.login(
      invalidCredentials.email,
      invalidCredentials.password
    );

    // Assert: エラーメッセージが表示されることを確認
    const isErrorVisible = await adminLoginPage.isErrorMessageVisible();
    expect(isErrorVisible).toBeTruthy();
  });
});
