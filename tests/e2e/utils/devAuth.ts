/**
 * 実環境の admin ログインで、資格情報を admin オリジンの外へ出さないためのブラウザ側の境界。
 * global-teardown 用のログイン (utils/adminAuth.ts) と、spec のログイン
 * (pages/AdminLoginPage.ts) の両方が使う。
 *
 * 守る対象と、ブラウザが自動で送る経路:
 * - DEV ゲート Cookie (`__Host-dev-access`): ホスト限定でポートを区別しないため、
 *   同じホストの別ポート (別オリジン) へのリクエストにもブラウザが付ける。
 * - Basic 認証: httpCredentials の origin に限定しているので、admin オリジンの
 *   401 チャレンジにだけ応答する。
 * - 入力するメール・パスワード: 呼び出し側が入力・送信の直前に isWithinAdmin で確かめる。
 *
 * route() はリダイレクトの次のリクエストを横取りできない (ブラウザが直接送る)。
 * そこで admin オリジンへのリクエストは route.fetch で自動追従せずに Node 側から送り、
 * 3xx をブラウザへ渡さない:
 * - 画面遷移の 3xx: 転送先が admin オリジンなら location.replace だけの HTML を返し、
 *   次の遷移も route を通す。admin オリジン外なら中止する。
 * - サブリソースの 3xx: 転送先を 1 段ずつ確かめて Node 側で追い、最終応答を返す。
 * それ以外の送信先:
 * - admin と同じホスト名の別オリジン (別ポート・別スキーム): 送信前に中止する。
 * - https の `*.amazonaws.com` (Cognito / 画像バケット。admin の CSP connect-src と同じ範囲):
 *   ブラウザにそのまま送らせる。
 * - その他のホスト: 送信前に中止する。
 * Service Worker は route を迂回するので、呼び出し側のコンテキストで serviceWorkers: 'block' にする。
 */

import type { BrowserContext, Route } from '@playwright/test';

/**
 * DEV の CloudFront が Basic 認証成功時に発行する環境ゲート Cookie
 * (terraform/modules/cdn/main.tf の dev_session、検査は functions/viewer-guard.js.tftpl)。
 */
export const DEV_SESSION_COOKIE_NAME = '__Host-dev-access';

/** url が admin と同じオリジン (scheme + host + port) かつ admin のパス配下か */
export function isWithinAdmin(url: string, adminBaseURL: string): boolean {
  try {
    const target = new URL(url);
    const admin = new URL(adminBaseURL);
    return (
      target.origin === admin.origin &&
      target.pathname.startsWith(admin.pathname)
    );
  } catch {
    return false;
  }
}

/** 正当な外部通信 (Cognito・画像バケット) として、ブラウザにそのまま送らせる送信先 */
export function isAllowedExternal(url: string): boolean {
  try {
    const u = new URL(url);
    return (
      u.protocol === 'https:' &&
      u.port === '' &&
      /^[a-z0-9.-]+\.amazonaws\.com$/.test(u.hostname)
    );
  } catch {
    return false;
  }
}

export type GuardDecision = 'admin' | 'external' | 'block';

/** 1 リクエストの扱い (admin オリジン経由で送る / そのまま送らせる / 中止する) */
export function classifyRequest(
  url: string,
  adminBaseURL: string
): GuardDecision {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return 'block';
  }
  const admin = new URL(adminBaseURL);
  if (target.origin === admin.origin) return 'admin';
  if (target.hostname === admin.hostname) return 'block';
  return isAllowedExternal(url) ? 'external' : 'block';
}

/** route.fetch の応答 (保持できる最小限) */
type FetchedResponse = Awaited<ReturnType<Route['fetch']>>;

export interface AdminBrowserGuard {
  /** 中止したリクエストの件数 (種別ごと)。URL・値は保持しない。 */
  violations: () => { navigation: number; subresource: number };
  /** 1 件でも中止していれば true */
  violated: () => boolean;
}

const MAX_HOPS = 5;

function redirectTarget(resp: FetchedResponse, from: string): string | null {
  const status = resp.status();
  if (status < 300 || status >= 400) return null;
  const location = resp.headers()['location'];
  if (!location) return '';
  try {
    return new URL(location, from).href;
  } catch {
    return '';
  }
}

/**
 * コンテキストの全リクエストに上記の境界を設定する。最初の遷移より前に呼ぶこと。
 */
export async function guardAdminBrowserContext(
  context: BrowserContext,
  adminBaseURL: string
): Promise<AdminBrowserGuard> {
  const adminOrigin = new URL(adminBaseURL).origin;
  const counts = { navigation: 0, subresource: 0 };

  await context.route('**/*', async (route) => {
    const req = route.request();
    let isNavigation = false;
    try {
      isNavigation = req.isNavigationRequest();
    } catch {
      isNavigation = false;
    }
    const block = async () => {
      counts[isNavigation ? 'navigation' : 'subresource']++;
      await route.abort('blockedbyclient').catch(() => {});
    };

    const decision = classifyRequest(req.url(), adminBaseURL);
    if (decision === 'block') return block();
    if (decision === 'external') return route.fallback();

    let url = req.url();
    try {
      for (let hop = 0; hop <= MAX_HOPS; hop++) {
        const resp = await route.fetch({ url, maxRedirects: 0 });
        const next = redirectTarget(resp, url);
        if (next === null) {
          // 最終応答。元の URL のまま返す (サブリソースの追従時のみ URL が異なる)
          return await route.fulfill({ response: resp });
        }
        await resp.dispose().catch(() => {});
        if (!next || new URL(next).origin !== adminOrigin) return block();
        if (isNavigation) {
          // 3xx をブラウザに渡すと次のリクエストが route を通らないので、
          // クライアント側の遷移に置き換える (次の遷移もこの route を通る)
          return await route.fulfill({
            status: 200,
            contentType: 'text/html',
            body: `<!doctype html><script>location.replace(${JSON.stringify(next)})</script>`,
          });
        }
        url = next;
      }
      return block();
    } catch {
      // 通信失敗・ページ終了など。詳細 (URL・ヘッダー) は出さない
      await route.abort('failed').catch(() => {});
    }
  });

  return {
    violations: () => ({ ...counts }),
    violated: () => counts.navigation + counts.subresource > 0,
  };
}
