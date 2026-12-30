import { test, type BrowserContext, type Page } from '@playwright/test';
import {
  DEV_SESSION_COOKIE_NAME,
  guardAdminBrowserContext,
  isWithinAdmin,
  type AdminBrowserGuard,
} from '../utils/devAuth';
import { BasePage } from './BasePage';

/** コンテキストごとに 1 回だけ境界を設定する (同じテスト内で navigate を繰り返しても重ねない) */
const guards = new WeakMap<BrowserContext, Promise<AdminBrowserGuard>>();
function guardFor(
  context: BrowserContext,
  base: string
): Promise<AdminBrowserGuard> {
  let guard = guards.get(context);
  if (!guard) {
    guard = guardAdminBrowserContext(context, base);
    guards.set(context, guard);
  }
  return guard;
}

/**
 * 実環境 (VITE_ENABLE_MSW_MOCK=false) の spec 実行中なら、project の admin baseURL
 * (末尾スラッシュ付き) を返す。MSW のローカル実行や test 外 (global-teardown は
 * utils/adminAuth.ts で同じ確認を自前で行う) では undefined を返し、確認しない。
 */
function realAdminBaseURL(): string | undefined {
  if (process.env.VITE_ENABLE_MSW_MOCK !== 'false') return undefined;
  try {
    const base = test.info().project.use.baseURL;
    return base ? base.replace(/\/*$/, '/') : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 管理画面ログインページオブジェクト
 * 管理画面のログイン機能の操作を提供
 *
 * Requirements:
 * - R43: E2Eテスト（管理者認証フロー）
 */
export class AdminLoginPage extends BasePage {
  // ページ要素のセレクター
  private readonly selectors = {
    emailInput: '[data-testid="email-input"]',
    passwordInput: '[data-testid="password-input"]',
    loginButton: '[data-testid="login-button"]',
    errorMessage: '[data-testid="error-message"]',
    successMessage: '[data-testid="success-message"]',
    forgotPasswordLink: '[data-testid="forgot-password"]',
    rememberMeCheckbox: '[data-testid="remember-me"]',
  };

  constructor(page: Page) {
    super(page);
  }

  /**
   * 実環境では、資格情報を入力・送信する前に、ページが admin オリジン
   * (scheme + host + port) の admin パス配下にあることを確認する。外れていれば
   * 入力せずに失敗させる (メッセージに URL は含めない)。
   */
  private async assertOnAdmin(stage: string): Promise<void> {
    const base = realAdminBaseURL();
    if (!base) return;
    const guard = await guardFor(this.page.context(), base);
    if (guard.violated()) {
      throw new Error(
        `admin login stopped before ${stage}: a request outside the admin origin was blocked`
      );
    }
    if (!isWithinAdmin(this.page.url(), base)) {
      throw new Error(
        `admin login stopped before ${stage}: the page is outside the admin origin`
      );
    }
  }

  /**
   * 実環境で、送信先の境界 (utils/devAuth.ts) が 1 件でもリクエストを中止していれば失敗させる
   * (admin オリジン外への送信、admin API の転送など。メッセージに URL は含めない)。
   */
  async assertNoBlockedRequests(stage: string): Promise<void> {
    const base = realAdminBaseURL();
    if (!base) return;
    const guard = await guardFor(this.page.context(), base);
    const counts = guard.violations();
    if (guard.violated()) {
      throw new Error(
        `blocked requests after ${stage}: navigation=${counts.navigation}, ` +
          `subresource=${counts.subresource}, apiRedirect=${counts.apiRedirect}`
      );
    }
  }

  /**
   * ログインページに移動
   *
   * 実環境では、最初の遷移より前にコンテキストへ送信先の境界 (utils/devAuth.ts) を
   * 設定する: admin オリジンへの転送は実際の応答で 1 段ずつ確かめ、同じホストの別ポート
   * など admin オリジン外 (Cognito 等の amazonaws.com を除く) へは送信前に中止する
   * (ブラウザはホスト限定の DEV ゲート Cookie を同一ホストの別ポートにも送るため)。
   */
  async navigate(): Promise<void> {
    const base = realAdminBaseURL();
    if (base) await guardFor(this.page.context(), base);
    // BaseURLからの相対パスでログインページに移動
    await this.goto('/login');
    await this.waitForPageLoad();
    await this.assertOnAdmin('filling the form');
  }

  /**
   * メールアドレスを入力
   */
  async enterEmail(email: string): Promise<void> {
    await this.assertOnAdmin('entering the email');
    await this.fill(this.selectors.emailInput, email);
  }

  /**
   * パスワードを入力
   */
  async enterPassword(password: string): Promise<void> {
    const passwordMode = this.page.getByRole('button', {
      name: 'パスワードでログインする',
    });
    if (await passwordMode.isVisible()) await passwordMode.click();
    await this.assertOnAdmin('entering the password');
    await this.fill(this.selectors.passwordInput, password);
  }

  /**
   * ログインボタンをクリック
   *
   * ログインの結果 (成功時はダッシュボードへの遷移完了、失敗時はエラー表示) まで
   * ブロックする。失敗時は /login に留まったまま return する。
   *
   * 背景: 旧実装は networkidle のみを待っていたため、`saveAuthToken` (sessionStorage 書込)
   * と navigate('/dashboard') を含む onSuccess コールバックの完了前に return することがあり、
   * 後続の `goto('/posts')` 等のフルページナビゲーションで AuthContext 再初期化時に
   * トークンが見つからず /login にリダイレクトされる flaky を引き起こしていた
   * (admin-crud.spec.ts のローカル失敗の真因)。
   */
  async clickLogin(): Promise<void> {
    await this.assertOnAdmin('submitting the form');
    await this.click(this.selectors.loginButton);

    // ネットワークレスポンスではなく UI の結果 (成功 = /dashboard への遷移完了、
    // 失敗 = エラーメッセージ表示) を待つ。レスポンス判定は環境非依存にできない:
    // - MSW モック環境は /api/auth/login への単一 POST の status で成否が分かるが、
    // - 実 AWS 環境は Amplify (SRP) 経由のため、認証失敗でも初回 InitiateAuth が
    //   200 を返し、失敗が確定するのは後続の RespondToAuthChallenge。
    // waitForURL の完了まで待つことで、成功時は saveAuthToken →
    // navigate('/dashboard') の完了後に return する従来の保証は維持される。
    const dashboardPromise = this.page
      .waitForURL('**/dashboard', { timeout: 15000 })
      .then(() => 'dashboard' as const);
    const errorPromise = this.page
      .locator(this.selectors.errorMessage)
      .waitFor({ state: 'visible', timeout: 15000 })
      .then(() => 'error' as const);
    // 勝敗決定後に敗者側が timeout で reject しても unhandled rejection に
    // ならないよう、あらかじめ握りつぶしておく
    dashboardPromise.catch(() => {});
    errorPromise.catch(() => {});

    // 失敗時は /login に留まる。エラーメッセージ内容の確認は呼び出し側に任せる。
    await Promise.race([dashboardPromise, errorPromise]);
  }

  /**
   * ログイン操作を実行（メールアドレスとパスワードを入力してログイン）
   */
  async login(email: string, password: string): Promise<void> {
    await this.enterEmail(email);
    await this.enterPassword(password);
    await this.clickLogin();
  }

  /**
   * エラーメッセージが表示されているか確認
   */
  async isErrorMessageVisible(): Promise<boolean> {
    try {
      // エラーメッセージが表示されるまで最大5秒待機
      await this.page.locator(this.selectors.errorMessage).waitFor({
        state: 'visible',
        timeout: 5000,
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * エラーメッセージを取得
   */
  async getErrorMessage(): Promise<string> {
    return (
      (await this.page.locator(this.selectors.errorMessage).textContent()) || ''
    );
  }

  /**
   * 成功メッセージが表示されているか確認
   */
  async isSuccessMessageVisible(): Promise<boolean> {
    return await this.isElementVisible(this.selectors.successMessage);
  }

  /**
   * 「パスワードを忘れた」リンクをクリック
   */
  async clickForgotPassword(): Promise<void> {
    await this.click(this.selectors.forgotPasswordLink);
    await this.waitForPageLoad();
  }

  /**
   * 「ログイン状態を保持」チェックボックスをチェック
   */
  async checkRememberMe(): Promise<void> {
    await this.page.locator(this.selectors.rememberMeCheckbox).check();
  }

  /**
   * ログインフォームが表示されているか確認
   */
  async isLoginFormVisible(): Promise<boolean> {
    const emailVisible = await this.isElementVisible(this.selectors.emailInput);
    const passwordVisible = await this.isElementVisible(
      this.selectors.passwordInput
    );
    const buttonVisible = await this.isElementVisible(
      this.selectors.loginButton
    );

    return emailVisible && passwordVisible && buttonVisible;
  }

  /**
   * ログインボタンが有効か確認
   */
  async isLoginButtonEnabled(): Promise<boolean> {
    return await this.page.locator(this.selectors.loginButton).isEnabled();
  }

  /**
   * 認証情報をクリア（テスト用）
   */
  async clearCredentials(): Promise<void> {
    // DEV の環境ゲート Cookie は残す: 消すと、画面からの /api/* 呼び出しが
    // CloudFront で 401 になる (Basic は 401 チャレンジ時にしか再送されず、Bearer と
    // 同じ Authorization ヘッダーを使う API リクエストでは使えない)。
    await this.clearLocalStorage();
    await this.clearSessionStorage();
    const context = this.page.context();
    const keep = (await context.cookies()).filter(
      (c) => c.name === DEV_SESSION_COOKIE_NAME
    );
    await context.clearCookies();
    if (keep.length > 0) await context.addCookies(keep);
  }
}
