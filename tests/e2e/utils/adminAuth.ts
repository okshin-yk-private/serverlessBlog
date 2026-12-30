/**
 * admin SPA への実ログイン (Amplify SRP → Cognito) で ID トークンと
 * DEV ゲート Cookie を取得し、admin API クライアントを組み立てる。
 *
 * `global-teardown.ts` (読み取りのみの検査) と `cleanup-test-data.ts` (明示的な
 * 掃除 CLI) の両方が同じ経路を使う。実環境に REST ログインは存在しない (#678 で
 * auth Lambda ごと撤去、App Client は USER_PASSWORD_AUTH を許可しない) ため、
 * 実 UI でログインし SPA が sessionStorage に置いた ID トークンを読む以外の手段はない。
 *
 * DEV の CloudFront は /api/* でも Basic か `__Host-dev-access` Cookie を要求する
 * (Deploy 48976949701 の teardown 401 の原因)。Basic と Bearer は同じ Authorization
 * ヘッダーを使うため、API 呼び出しにはログイン時に発行された Cookie を載せる。
 *
 * 認証情報の扱い:
 * - 入力・トークン・Cookie は admin オリジン (scheme + host + port) にだけ渡す。
 *   ログイン画面がそれ以外へ遷移したら入力前・トークン取得前に中止する。
 * - API の各リクエストは送信前に admin オリジンと API パスを確認する。
 * - 例外は SafeE2EError (段階・パス・HTTP 状態のみ) に置き換え、Playwright の
 *   元の例外 (送信ヘッダーを含む呼び出しログ) は外に出さない。
 */

import {
  chromium,
  request,
  type APIRequestContext,
  type BrowserContext,
  type FullConfig,
  type Page,
} from '@playwright/test';
import { AdminLoginPage } from '../pages/AdminLoginPage';
import type { CleanupHttpClient, CleanupHttpResponse } from './awsCleanup';
import {
  DEV_SESSION_COOKIE_NAME,
  guardAdminBrowserContext,
  isWithinAdmin,
} from './devAuth';
import { SafeE2EError, safePath } from './safeErrors';

/** admin SPA が ID トークンを置く sessionStorage キー (frontend/admin/src/utils/auth.ts) */
export const ADMIN_SESSION_TOKEN_KEY = 'auth_session_token';

/**
 * DEV の環境ゲート Cookie 名 (utils/devAuth.ts)。Basic と Cognito の Bearer はどちらも
 * Authorization ヘッダーを使うため、Bearer を送る /api/* リクエストはこの Cookie で
 * DEV ゲートを通る必要がある。
 */
export { DEV_SESSION_COOKIE_NAME };

export { isWithinAdmin };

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
 * 取得できなければ理由 (段階だけ) を warn ログに出して null を返す
 * (credential・トークン・Cookie 値・URL のクエリはログに出さない)。
 * TOTP が必須のユーザー (prd の MFA ON 等) はここでダッシュボードに到達しない。
 */
export async function obtainAdminSession(
  adminBaseURL: string,
  email: string,
  password: string,
  options: ObtainIdTokenOptions = {}
): Promise<AdminSession | null> {
  const fail = (reason: string): null => {
    console.warn(`⚠️  Admin login failed: ${reason}`);
    return null;
  };
  let browser;
  try {
    browser = await chromium.launch();
  } catch {
    return fail('could not launch the browser');
  }
  try {
    const context = await browser.newContext({
      baseURL: adminBaseURL,
      // Service Worker 経由のリクエストは route (送信先の境界) を通らない
      serviceWorkers: 'block',
      // extraHTTPHeaders と違いオリジンを限定でき、Cognito や他オリジンへの
      // リクエストに Basic 認証情報を載せない。
      httpCredentials: options.basicAuth
        ? {
            username: options.basicAuth.username,
            password: options.basicAuth.password,
            origin: new URL(adminBaseURL).origin,
          }
        : undefined,
    });
    // 最初の遷移より前に、全リクエストの送信先の境界を設定する (utils/devAuth.ts)。
    // admin オリジンへの転送は実際の応答で 1 段ずつ確かめ、同じホストの別ポートなど
    // admin オリジン外 (Cognito 等の amazonaws.com を除く) へは送信前に中止する。
    const guard = await guardAdminBrowserContext(context, adminBaseURL);
    const page = await context.newPage();
    const loginPage = new AdminLoginPage(page);
    const onAdmin = () =>
      !guard.violated() && isWithinAdmin(page.url(), adminBaseURL);

    try {
      await loginPage.navigate();
    } catch {
      return fail(
        guard.violated()
          ? 'a request outside the admin origin was blocked'
          : 'could not open the login page'
      );
    }
    // 入力前: ログイン画面が admin オリジン上にあり、境界外への送信が無いこと
    if (!onAdmin()) {
      return fail(
        guard.violated()
          ? 'a request outside the admin origin was blocked'
          : 'the login page is not on the admin origin'
      );
    }
    try {
      await loginPage.login(email, password);
    } catch {
      // clickLogin はダッシュボード到達・エラー表示のどちらも起きないと reject する
    }
    // トークン取得前: 遷移が admin オリジン内に留まり、ダッシュボードにいること
    if (!onAdmin()) {
      return fail(
        guard.violated()
          ? 'a request outside the admin origin was blocked'
          : 'the login flow left the admin origin'
      );
    }
    if (!new URL(page.url()).pathname.endsWith('/dashboard')) {
      return fail(
        'did not reach the dashboard (wrong credentials or an MFA/TOTP challenge is likely)'
      );
    }
    let idToken: string | null;
    try {
      idToken = await page.evaluate(
        (key) => sessionStorage.getItem(key),
        ADMIN_SESSION_TOKEN_KEY
      );
    } catch {
      return fail('could not read the ID token');
    }
    if (!idToken) return fail('reached the dashboard without an ID token');
    const cookies = selectDevSessionCookies(
      await context.cookies(new URL(adminBaseURL).origin),
      adminBaseURL
    );
    if (options.basicAuth && cookies.length === 0) {
      // Basic 認証付きの環境 (DEV) では、Cookie 無しの API 呼び出しは CloudFront で
      // 401 になる。ここで止めて「認証済み一覧が 0 件」と誤認させない。
      return fail(
        `the DEV session cookie (${DEV_SESSION_COOKIE_NAME}) was not issued for the admin origin`
      );
    }
    return { idToken, cookies };
  } catch {
    return fail('unexpected error during login (details suppressed)');
  } finally {
    await browser.close().catch(() => {});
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
    throw new SafeE2EError(
      'config',
      `Refusing to send admin credentials to ${apiOrigin}: the API base must share the admin origin (${adminOrigin}).`
    );
  }
}

/**
 * ログインしたブラウザ自身 (DEV ゲート Cookie + sessionStorage の Bearer) から管理 API の
 * 一覧 (`GET {apiBase}/admin/posts?publishStatus=draft&limit=1`) を 1 回呼び、
 * 成功なら null、失敗なら理由 (固定文言と HTTP 状態の数値だけ) を返す。
 *
 * 成功の条件 (global-teardown の一覧検査と同じ契約): 転送なしの HTTP 200、本文が JSON、
 * `items` が配列。判定はページ内で行い、本文・ヘッダー・トークンは Node 側へ返さない。
 * 転送は追わない: ブラウザでは redirect: 'manual'、実環境では送信先の境界
 * (utils/devAuth.ts) が fetch / XHR の 3xx を転送先へ送る前に中止する。
 */
export async function checkAdminListFromBrowser(
  page: Page,
  apiBase: string
): Promise<string | null> {
  return page.evaluate(
    async ({ url, key }) => {
      const token = sessionStorage.getItem(key);
      if (!token) return 'no session token in sessionStorage';
      let res: Response;
      try {
        res = await fetch(url, {
          headers: { Authorization: `Bearer ${token}` },
          credentials: 'same-origin',
          redirect: 'manual',
          cache: 'no-store',
        });
      } catch {
        return 'request failed or was blocked (redirect or network error)';
      }
      if (res.type === 'opaqueredirect' || res.redirected) {
        return 'redirected (not followed)';
      }
      if (res.status !== 200) return `HTTP ${Number(res.status)}`;
      let body: unknown;
      try {
        body = JSON.parse(await res.text());
      } catch {
        return 'HTTP 200 but the body is not JSON';
      }
      if (
        !body ||
        typeof body !== 'object' ||
        !Array.isArray((body as { items?: unknown }).items)
      ) {
        return 'HTTP 200 JSON without an items array';
      }
      return null;
    },
    {
      url: `${apiBase}/admin/posts?publishStatus=draft&limit=1`,
      key: ADMIN_SESSION_TOKEN_KEY,
    }
  );
}

/** admin API 用 HTTP クライアント。使い終わったら dispose する。 */
export interface AdminApiClient {
  http: CleanupHttpClient;
  dispose(): Promise<void>;
}

export interface AdminApiClientOptions {
  /** true なら DELETE を送信せずに拒否する (デプロイ後スモーク用) */
  readOnly?: boolean;
}

/** Playwright の応答から、必要な情報だけを持つ応答を作る (本文はここで読む) */
async function toSafeResponse(
  resp: Awaited<ReturnType<APIRequestContext['get']>>,
  method: string,
  url: string
): Promise<CleanupHttpResponse> {
  const status = resp.status();
  let text: string;
  try {
    text = await resp.text();
  } catch {
    throw new SafeE2EError(
      'network',
      `${method} ${safePath(url)}: response body could not be read`
    );
  }
  return {
    ok: () => status >= 200 && status < 300,
    status: () => status,
    json: async () => {
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new SafeE2EError(
          'invalid-response',
          `${method} ${safePath(url)} returned a body that is not JSON (status ${status})`
        );
      }
    },
  };
}

/**
 * Bearer と DEV ゲート Cookie を admin オリジンにだけ送る API クライアントを作る。
 *
 * - apiBase が admin と別オリジンなら作らない。生成後も各リクエストの URL が
 *   apiBase 配下 (同一オリジン・同一ポート) でなければ送信前に拒否する。
 * - Cookie は storageState をオブジェクトで渡し、ファイルに書かない。
 * - リダイレクトは追わない (maxRedirects: 0)。3xx は失敗として呼び出し側に返る。
 * - context 全体の extraHTTPHeaders / httpCredentials は使わない。Basic の
 *   Authorization が Bearer を上書きするのを避けるため。
 * - 通信例外は SafeE2EError('network') に置き換え、元の例外を捨てる。
 */
export async function createAdminApiClient(
  adminBaseURL: string,
  apiBase: string,
  session: AdminSession,
  newContext: (
    options: Parameters<typeof request.newContext>[0]
  ) => Promise<APIRequestContext> = (options) => request.newContext(options),
  options: AdminApiClientOptions = {}
): Promise<AdminApiClient> {
  assertApiSharesAdminOrigin(adminBaseURL, apiBase);
  const base = new URL(apiBase);
  const basePath = base.pathname.replace(/\/+$/, '');
  let context: APIRequestContext;
  try {
    context = await newContext({
      storageState: { cookies: session.cookies, origins: [] },
      maxRedirects: 0,
    });
  } catch {
    throw new SafeE2EError(
      'config',
      'could not create the admin API request context'
    );
  }

  const send = async (
    method: 'GET' | 'DELETE',
    url: string,
    headers: Record<string, string> | undefined
  ): Promise<CleanupHttpResponse> => {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      throw new SafeE2EError('refused', `${method}: invalid URL, not sent`);
    }
    if (
      target.origin !== base.origin ||
      !(
        target.pathname === basePath ||
        target.pathname.startsWith(`${basePath}/`)
      )
    ) {
      throw new SafeE2EError(
        'refused',
        `${method} to ${target.origin}${target.pathname} refused: outside the admin API base, not sent`
      );
    }
    if (method === 'DELETE' && options.readOnly) {
      throw new SafeE2EError(
        'refused',
        `DELETE ${target.pathname} refused: this client is read-only, not sent`
      );
    }
    let resp;
    try {
      resp =
        method === 'GET'
          ? await context.get(target.href, { headers, maxRedirects: 0 })
          : await context.delete(target.href, { headers, maxRedirects: 0 });
    } catch {
      throw new SafeE2EError(
        'network',
        `${method} ${target.pathname}: request failed or the connection was closed (result unknown)`
      );
    }
    return toSafeResponse(resp, method, target.href);
  };

  const http: CleanupHttpClient = {
    get: (url, o) => send('GET', url, o?.headers),
    delete: (url, o) => send('DELETE', url, o?.headers),
  };
  return {
    http,
    dispose: () => context.dispose().catch(() => {}),
  };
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
