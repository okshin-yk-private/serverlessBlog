/**
 * admin SPA への実ログイン (Amplify SRP → Cognito) で ID トークンと
 * DEV ゲート Cookie を取得し、admin API クライアントを組み立てる。
 *
 * `global-teardown.ts` (自動掃除) と `cleanup-test-data.ts` (手動 CLI) の両方が
 * 同じ経路を使う。実環境に REST ログインは存在しない (#678 で auth Lambda ごと
 * 撤去、App Client は USER_PASSWORD_AUTH を許可しない) ため、実 UI でログインし
 * SPA が sessionStorage に置いた ID トークンを読む以外の手段はない。
 *
 * DEV の CloudFront は /api/* でも Basic か `__Host-dev-access` Cookie を要求する
 * (Deploy 48976949701 の teardown 401 の原因)。Basic と Bearer は同じ Authorization
 * ヘッダーを使うため、API 呼び出しにはログイン時に発行された Cookie を載せる。
 */

import {
  chromium,
  request,
  type APIRequestContext,
  type FullConfig,
} from '@playwright/test';
import { AdminLoginPage } from '../pages/AdminLoginPage';
import type { CleanupHttpClient } from './awsCleanup';

/** admin SPA が ID トークンを置く sessionStorage キー (frontend/admin/src/utils/auth.ts) */
export const ADMIN_SESSION_TOKEN_KEY = 'auth_session_token';

/**
 * DEV の CloudFront が Basic 認証成功時に発行する環境ゲート Cookie
 * (terraform/modules/cdn/main.tf の dev_session、検査は functions/viewer-guard.js.tftpl)。
 * Basic と Cognito の Bearer はどちらも Authorization ヘッダーを使うため、
 * Bearer を送る /api/* リクエストはこの Cookie で DEV ゲートを通る必要がある。
 */
export const DEV_SESSION_COOKIE_NAME = '__Host-dev-access';

export interface ObtainIdTokenOptions {
  /** DEV の CloudFront Basic 認証 (未設定なら付与しない) */
  basicAuth?: { username: string; password: string };
}

/** Playwright の storageState と同じ形の Cookie (メモリ内でのみ受け渡す) */
export interface AdminSessionCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'Strict' | 'Lax' | 'None';
}

/** admin API を呼ぶのに必要な認証状態。ファイルにもログにも書かない。 */
export interface AdminSession {
  idToken: string;
  /** admin オリジンのホスト限定 DEV ゲート Cookie。Basic 認証が無い環境では空。 */
  cookies: AdminSessionCookie[];
}

/**
 * ログインしたブラウザの Cookie から、admin オリジンのホストにだけ送られる
 * DEV ゲート Cookie を選ぶ。ドメイン属性付き (サブドメインにも送られる) の
 * Cookie や別ホストの Cookie は API context に持ち込まない。
 */
export function selectDevSessionCookies(
  cookies: readonly AdminSessionCookie[],
  adminBaseURL: string
): AdminSessionCookie[] {
  const host = new URL(adminBaseURL).hostname;
  return cookies
    .filter(
      (c) =>
        c.name === DEV_SESSION_COOKIE_NAME &&
        c.domain === host &&
        c.path === '/'
    )
    .map((c) => ({ ...c }));
}

/**
 * admin SPA に実ログインし、ID トークンと DEV ゲート Cookie を取得する。
 * 取得できなければ理由を warn ログに出して null を返す
 * (credential・トークン・Cookie 値は返り値以外でログに出さない)。
 * TOTP が必須のユーザー (prd の MFA ON 等) はここでダッシュボードに到達しない。
 */
export async function obtainAdminSession(
  adminBaseURL: string,
  email: string,
  password: string,
  options: ObtainIdTokenOptions = {}
): Promise<AdminSession | null> {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({
      baseURL: adminBaseURL,
      // extraHTTPHeaders と違いオリジンを限定でき、Cognito へのリクエストに
      // Basic 認証情報を載せない。
      httpCredentials: options.basicAuth
        ? {
            username: options.basicAuth.username,
            password: options.basicAuth.password,
            origin: new URL(adminBaseURL).origin,
          }
        : undefined,
    });
    const page = await context.newPage();
    const loginPage = new AdminLoginPage(page);
    await loginPage.navigate();
    try {
      await loginPage.login(email, password);
    } catch {
      // clickLogin はダッシュボード到達・エラー表示のどちらも起きないと reject する
    }
    if (!new URL(page.url()).pathname.endsWith('/dashboard')) {
      console.warn(
        `⚠️  Admin login did not reach the dashboard (at ${new URL(page.url()).pathname}).` +
          ' Wrong credentials or an MFA (TOTP) challenge is likely.'
      );
      return null;
    }
    const idToken = await page.evaluate(
      (key) => sessionStorage.getItem(key),
      ADMIN_SESSION_TOKEN_KEY
    );
    if (!idToken) {
      console.warn(
        '⚠️  Admin login reached the dashboard without an ID token.'
      );
      return null;
    }
    const cookies = selectDevSessionCookies(
      await context.cookies(new URL(adminBaseURL).origin),
      adminBaseURL
    );
    if (options.basicAuth && cookies.length === 0) {
      // Basic 認証付きの環境 (DEV) では、Cookie 無しの API 呼び出しは CloudFront で
      // 401 になる。ここで止めて「認証済み一覧が 0 件」と誤認させない。
      console.warn(
        `⚠️  The DEV session cookie (${DEV_SESSION_COOKIE_NAME}) was not issued for the admin origin.`
      );
      return null;
    }
    return { idToken, cookies };
  } finally {
    await browser.close();
  }
}

/**
 * apiBase が admin と同一オリジンでなければ throw する。Bearer と DEV ゲート Cookie を
 * 別オリジンへ送らないため。ログインより前に呼べるよう単独で公開している。
 */
export function assertApiSharesAdminOrigin(
  adminBaseURL: string,
  apiBase: string
): void {
  const adminOrigin = new URL(adminBaseURL).origin;
  const apiOrigin = new URL(apiBase).origin;
  if (apiOrigin !== adminOrigin) {
    throw new Error(
      `Refusing to send admin credentials to ${apiOrigin}: the API base must share the admin origin (${adminOrigin}).`
    );
  }
}

/** admin API 用 HTTP クライアント。使い終わったら dispose する。 */
export interface AdminApiClient {
  http: CleanupHttpClient;
  dispose(): Promise<void>;
}

/**
 * Bearer と DEV ゲート Cookie を admin オリジンにだけ送る API クライアントを作る。
 *
 * - apiBase が admin と別オリジンなら作らない (Bearer を別オリジンに渡さない)。
 * - Cookie は storageState をオブジェクトで渡し、ファイルに書かない。Cookie jar が
 *   ホスト一致でだけ付与する。
 * - リダイレクトは追わない (maxRedirects: 0)。3xx は失敗として呼び出し側に返り、
 *   Bearer/Cookie がリダイレクト先へ転送されることはない。
 * - context 全体の extraHTTPHeaders / httpCredentials は使わない。Basic の
 *   Authorization が Bearer を上書きするのを避けるため。
 */
export async function createAdminApiClient(
  adminBaseURL: string,
  apiBase: string,
  session: AdminSession,
  newContext: (
    options: Parameters<typeof request.newContext>[0]
  ) => Promise<APIRequestContext> = (options) => request.newContext(options)
): Promise<AdminApiClient> {
  assertApiSharesAdminOrigin(adminBaseURL, apiBase);
  const context = await newContext({
    storageState: { cookies: session.cookies, origins: [] },
    maxRedirects: 0,
  });
  const http: CleanupHttpClient = {
    get: (url, options) =>
      context.get(url, { headers: options?.headers, maxRedirects: 0 }),
    delete: (url, options) =>
      context.delete(url, { headers: options?.headers, maxRedirects: 0 }),
  };
  return { http, dispose: () => context.dispose() };
}

/** DEV の CloudFront Basic 認証を環境変数から組み立てる。両方揃っていなければ undefined。 */
export function basicAuthFromEnv(
  env: NodeJS.ProcessEnv = process.env
): ObtainIdTokenOptions['basicAuth'] {
  const { DEV_BASIC_AUTH_USERNAME, DEV_BASIC_AUTH_PASSWORD } = env;
  if (!DEV_BASIC_AUTH_USERNAME || !DEV_BASIC_AUTH_PASSWORD) return undefined;
  return {
    username: DEV_BASIC_AUTH_USERNAME,
    password: DEV_BASIC_AUTH_PASSWORD,
  };
}

/**
 * admin SPA のベース URL。playwright.aws.config.ts の admin-chromium と同じ解決規則
 * (--project で絞った実行でも同じ値になるよう、見つからなければ env から組み立てる)。
 * Playwright の FullConfig を持たない CLI からは `config` を省略して呼ぶ。
 */
export function resolveAdminBaseURL(config?: FullConfig): string {
  const fromProject = config?.projects.find((p) => p.name === 'admin-chromium')
    ?.use.baseURL;
  const url =
    fromProject ||
    process.env.ADMIN_BASE_URL ||
    `${process.env.BASE_URL || 'http://localhost:5173'}/admin`;
  return url.replace(/\/*$/, '/');
}

/**
 * admin SPA は VITE_API_URL=/api (同一オリジンの CloudFront /api/* behavior) 前提。
 * DEV では /api/* にも Basic/Cookie の環境ゲートが掛かる (viewer-guard.js.tftpl)。
 */
export function resolveApiBase(adminBaseURL: string): string {
  return new URL(
    process.env.VITE_API_BASE_URL || '/api',
    adminBaseURL
  ).href.replace(/\/+$/, '');
}
