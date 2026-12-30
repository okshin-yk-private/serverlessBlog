import { defineConfig, devices } from '@playwright/test';

// 失敗したテストごとに Playwright が書く error-context.md のページスナップショット
// (入力欄の値 = 管理者のメール・パスワードを含む) を作らせない。設定はワーカーでも
// 読み込まれるので、ここで設定すれば全プロセスに効く。
process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1';

/**
 * 設定の読み込み時に URL を検査する。ここで投げた例外は safeReporter の生成前に
 * Playwright が端末へ出すので、入力値・元の例外 (cause、ERR_INVALID_URL の input 欄) を
 * 含めない固定文言にする (値のクエリ等に資格情報が混入していても出さない)。
 */
function originOf(value: string, name: string): string {
  let origin: string | undefined;
  try {
    const url = new URL(value);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      origin = url.origin;
    }
  } catch {
    origin = undefined;
  }
  if (!origin) {
    // catch の外で投げる (元の例外を cause に持たせない)
    throw new Error(
      `${name} is not a valid http(s) URL (value not shown). Refusing to load the AWS E2E config.`
    );
  }
  return origin;
}

const publicBaseURL = process.env.BASE_URL || 'http://localhost:5173';
const publicOrigin = originOf(publicBaseURL, 'BASE_URL');
// 相対パス解決で /admin プレフィックスが保持されるよう、末尾スラッシュを必ず付ける
// (BasePage.goto と対になる仕様)。
const adminBaseURL = (
  process.env.ADMIN_BASE_URL || `${publicBaseURL}/admin`
).replace(/\/*$/, '/');
const adminOrigin = originOf(
  adminBaseURL,
  process.env.ADMIN_BASE_URL ? 'ADMIN_BASE_URL' : 'BASE_URL'
);

/**
 * DEV の CloudFront Basic 認証。extraHTTPHeaders は全リクエスト (Cognito 等の
 * 別オリジンやリダイレクト先を含む) に Authorization を付けるので使わない。
 * httpCredentials は指定オリジンの 401 チャレンジにだけ応答する。
 */
function basicCredentials(origin: string) {
  const username = process.env.DEV_BASIC_AUTH_USERNAME;
  const password = process.env.DEV_BASIC_AUTH_PASSWORD;
  if (!username || !password) return undefined;
  return { username, password, origin };
}

/**
 * Playwright Configuration for AWS Environment E2E Tests
 *
 * このファイルは、実際のAWS環境（dev/prd）に対してE2Eテストを実行するための設定です。
 * MSWモックは無効化され、実際のバックエンドAPIに対してテストを実行します。
 *
 * 使用方法:
 * - ローカル: BASE_URL=https://your-dev-site.com bun run test:e2e:aws
 * - GitHub Actions: 自動的に環境変数が設定されます
 *
 * 資格情報の扱い:
 * - Basic 認証は対象オリジンに限定した httpCredentials で渡す。
 * - 標準の html / json / junit レポーター、trace・video・screenshot は、入力値
 *   (管理者のメール・パスワード)・設定・送信ヘッダーを保存するため使わない。
 *   合否と伏せたエラーだけを utils/safeReporter.ts が端末と
 *   playwright-report-aws/summary.json (E2E_SAFE_SUMMARY_FILE で実行ごとに変更可) に出す。失敗時に Playwright が書く
 *   error-context.md はページスナップショットを止め、出力先ごと実行後に削除する。
 *
 * テストデータ:
 * - ここで流す spec (閲覧と admin-auth) はデータを作らない
 * - global-teardown は認証済みの admin 一覧取得を検査するだけで削除しない
 *   ([E2E-TEST] データの削除は `bun run cleanup:test-data`、DEV 限定)
 */

export default defineConfig({
  testIgnore: ['**/csp-local/**'],
  testDir: './tests/e2e',

  // グローバルセットアップ・ティアダウン（テストデータ管理）
  globalSetup: './tests/e2e/global-setup.ts',
  globalTeardown: './tests/e2e/global-teardown.ts',

  // テストタイムアウト（実AWS環境ではネットワーク遅延を考慮）
  timeout: 60 * 1000,
  expect: {
    timeout: 10 * 1000,
  },

  // 並列実行設定
  fullyParallel: true,

  // リトライ設定（実AWS環境では1回リトライ）
  retries: process.env.CI ? 1 : 0,
  // 管理 E2E の required 実行 (deploy.yml の Admin ステップ・手元の required) では、
  // 初回の 401 やログイン失敗を retry の成功で隠さない。retry は診断のために残し、
  // 失敗した試行が 1 回でもあれば実行全体を失敗にする (safeReporter も同じ判定)。
  failOnFlakyTests: process.env.E2E_ADMIN_API_CHECK === 'required',

  // ワーカー数（CI環境では1、ローカルでは並列実行）
  workers: process.env.CI ? 1 : undefined,

  // レポーター設定
  // 実環境では資格情報を使うため、内容を保存する標準レポーターを使わない (上記参照)
  reporter: [
    [
      './tests/e2e/utils/safeReporter.ts',
      // purgeOutputDir: 実行後に下記 outputDir (エラー文脈などの一時出力) を削除する
      {
        outputFile: 'playwright-report-aws/summary.json',
        purgeOutputDir: true,
      },
    ],
  ],

  // Playwright の一時出力 (error-context.md 等)。safeReporter が実行後に削除する
  outputDir: 'test-results/aws',

  // テスト失敗時の動作
  use: {
    // ベースURL（環境変数から取得）
    baseURL: publicBaseURL,

    // trace は送信ヘッダー・入力値、video / screenshot は入力中の画面を保存するため無効
    trace: 'off',
    screenshot: 'off',
    video: 'off',

    // ネットワーク遅延考慮
    navigationTimeout: 30 * 1000,
    actionTimeout: 15 * 1000,

    // DEV環境Basic認証 (公開側のオリジンに限定)
    httpCredentials: basicCredentials(publicOrigin),
  },

  // プロジェクト設定（Public / Admin を分離 - AWS環境のパス構造に対応）
  // AWS環境: Public は BASE_URL、Admin は BASE_URL/admin（CloudFront配信）
  projects: [
    {
      // Public サイト用プロジェクト（home.spec.ts, article.spec.ts）
      name: 'chromium',
      testMatch: ['**/home.spec.ts', '**/article.spec.ts'],
      use: {
        ...devices['Desktop Chrome'],
        // Service Worker 経由のリクエストは route を通らず、公開 spec が設定する
        // 送信先の境界 (tests/e2e/utils/devAuth.ts の publicBoundaryFixtures) を迂回できる
        serviceWorkers: 'block',
        contextOptions: {
          storageState: process.env.STORAGE_STATE,
        },
      },
    },
    {
      // Admin サイト用プロジェクト（admin-*.spec.ts）
      // AWS環境ではCloudFrontの /admin/ パス配下で配信される
      name: 'admin-chromium',
      // 実環境に対して流すのは admin-auth のみ (意図的な設計。Issue #520)。
      //
      // ここで確かめたいのは「デプロイされたものが動くか」— admin SPA が
      // /admin 配下で配信され、実 Cognito で認証でき、API に到達できること。
      // admin-auth がそのすべてを通る。
      //
      // エディタ・画像・autosave といった UI の振る舞いは、データが決定的で
      // 速い MSW 環境の方が適した層であり、playwright.admin.config.ts 側で
      // 全 spec が PR ごとにゲートされている。同じ検証を実環境で二重に持つと
      // 実データの作成/後始末と結果整合性の待ちが必要になり、得られるものに
      // 対して遅く不安定になる。
      testMatch: ['**/admin-auth.spec.ts'],
      use: {
        ...devices['Desktop Chrome'],
        // ADMIN_BASE_URL が設定されている場合はそれを使用、
        // 未設定の場合は BASE_URL/admin にフォールバック (末尾スラッシュ付き)。
        baseURL: adminBaseURL,
        // DEV環境Basic認証 (admin のオリジンに限定)
        httpCredentials: basicCredentials(adminOrigin),
        // Service Worker 経由のリクエストは route を通らず、AdminLoginPage が設定する
        // 送信先の境界 (tests/e2e/utils/devAuth.ts) を迂回できるので使わせない
        serviceWorkers: 'block',
        contextOptions: {
          storageState: process.env.STORAGE_STATE,
        },
      },
    },
  ],

  // Webサーバー設定（AWS環境テストでは不要 - 実際のデプロイ済みサイトにアクセス）
  // webServer: undefined,
});
