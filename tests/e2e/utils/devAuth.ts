/**
 * 実環境 (DEV) のブラウザで、DEV の資格情報を意図しない送信先へ出さないための境界。
 * - admin: global-teardown 用のログイン (utils/adminAuth.ts) と spec のログイン
 *   (pages/AdminLoginPage.ts) が guardAdminBrowserContext を使う。
 * - 公開側: 公開 spec (specs/home.spec.ts, specs/article.spec.ts) が
 *   publicBoundaryFixtures 経由で guardPublicBrowserContext を使う。
 *
 * 守る対象と、ブラウザが自動で送る経路:
 * - DEV ゲート Cookie (`__Host-dev-access`): ホスト限定でポートもスキームも区別しないため、
 *   同じホストの別ポート・別スキーム (別オリジン) へのリクエストにもブラウザが付ける。
 * - Basic 認証: httpCredentials の origin に限定しているので、そのオリジンの
 *   401 チャレンジにだけ応答する。
 * - admin で入力するメール・パスワード: 呼び出し側が入力・送信の直前に isWithinAdmin で確かめる。
 *
 * route() はリダイレクトの次のリクエストを横取りできない (ブラウザが直接送る)。
 * そこで境界内へのリクエストは route.fetch で自動追従せずに Node 側から送り、
 * 3xx をブラウザへ渡さない:
 * - 画面遷移の 3xx: 転送先が許可範囲なら location.replace だけの HTML を返し、
 *   次の遷移も route を通す。許可範囲外なら中止する。
 * - サブリソースの 3xx: 転送先を 1 段ずつ確かめて Node 側で追い、最終応答を返す。
 *   元のリクエストと異なるオリジンへ進む段では、ブラウザが元の送信先向けに付けた
 *   Cookie・Authorization・Proxy-Authorization を除いて送る (withoutCredentialHeaders)。
 *   送信先向けの Cookie はコンテキストの Cookie ストアから付く (ブラウザの通常の転送と同じ)。
 * - admin の fetch / XHR (管理 API 呼び出し) の 3xx: 追わずに中止する。API が
 *   ログインページ等へ転送されたのに、転送先の 200 を API の成功として返さないため。
 *
 * 送信先ごとの扱い:
 * | 送信先 | admin | 公開側 |
 * | --- | --- | --- |
 * | 基準と同じオリジン | Node 側から送る (上記) | Node 側から送る (上記) |
 * | 同じホスト名の別オリジン (別ポート・別スキーム) | 送信前に中止 | 送信前に中止 |
 * | https の `*.amazonaws.com` (Cognito / 画像バケット) | ブラウザにそのまま送らせる | Node 側から送る |
 * | その他のホスト | 送信前に中止 | Node 側から送る (転送先も確かめる) |
 * 公開側の別ホスト (画像 CDN 等) へは、ゲート Cookie (ホスト限定) を持たない要求として送る:
 * 直接の参照ならブラウザが付けない。同一オリジンの画像が別ホストへ転送された場合も、
 * 上記のとおり元の資格情報を除いて次の段を送る。転送先が同じホストの別ポートに戻ると
 * Cookie が付くため、その段は送信前に中止する。
 * Service Worker は route を迂回するので、呼び出し側のコンテキストで serviceWorkers: 'block' にする。
 * WebSocket は route の対象外 (公開 SPA / admin SPA とも使わない)。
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

/**
 * 公開側の 1 リクエストの扱い。公開オリジンと同じホスト名の別オリジン (別ポート・別スキーム)
 * だけを中止し、それ以外は Node 側から送って転送先を確かめる ('follow')。
 */
export function classifyPublicRequest(
  url: string,
  publicBaseURL: string
): 'follow' | 'block' {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return 'block';
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return 'block';
  }
  const base = new URL(publicBaseURL);
  if (target.origin === base.origin) return 'follow';
  return target.hostname === base.hostname ? 'block' : 'follow';
}

/** route.fetch の応答 (保持できる最小限) */
type FetchedResponse = Awaited<ReturnType<Route['fetch']>>;

export interface BlockedCounts {
  /** 画面遷移 (転送を含む) を中止した件数 */
  navigation: number;
  /** サブリソース (画像・スクリプト等、転送を含む) を中止した件数 */
  subresource: number;
  /** admin の fetch / XHR が 3xx を返したため、追わずに中止した件数 */
  apiRedirect: number;
}

export interface BrowserBoundaryGuard {
  /** 中止したリクエストの件数 (種別ごと)。URL・値は保持しない。 */
  violations: () => BlockedCounts;
  /** 1 件でも中止していれば true */
  violated: () => boolean;
}

/** 互換名 (admin 側の呼び出し元が使う) */
export type AdminBrowserGuard = BrowserBoundaryGuard;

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

/** 転送先へ引き継がないヘッダー (資格情報と、送信先から決まる接続ヘッダー) */
const NON_FORWARDED_HEADERS = new Set([
  'cookie',
  'authorization',
  'proxy-authorization',
  'host',
  'content-length',
]);

/** 元のリクエストのヘッダーから、別オリジンへ引き継がないものを除く */
export function withoutCredentialHeaders(
  headers: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (key.startsWith(':') || NON_FORWARDED_HEADERS.has(key)) continue;
    out[name] = value;
  }
  return out;
}

interface BoundaryPolicy {
  /** 最初のリクエストの扱い。'fetch' は Node 側から送って転送を確かめる */
  decide: (url: string) => 'fetch' | 'passthrough' | 'block';
  /** 転送先 (絶対 URL) へ進んでよいか */
  hopAllowed: (url: string) => boolean;
  /** fetch / XHR の 3xx を追わずに中止するか (admin の API 呼び出し) */
  stopApiRedirects: boolean;
}

async function installBoundary(
  context: BrowserContext,
  policy: BoundaryPolicy
): Promise<BrowserBoundaryGuard> {
  const counts: BlockedCounts = {
    navigation: 0,
    subresource: 0,
    apiRedirect: 0,
  };

  await context.route('**/*', async (route) => {
    const req = route.request();
    let isNavigation = false;
    try {
      isNavigation = req.isNavigationRequest();
    } catch {
      isNavigation = false;
    }
    const isApiCall =
      !isNavigation &&
      (req.resourceType() === 'fetch' || req.resourceType() === 'xhr');
    const block = async (kind?: keyof BlockedCounts) => {
      counts[kind ?? (isNavigation ? 'navigation' : 'subresource')]++;
      await route.abort('blockedbyclient').catch(() => {});
    };

    const decision = policy.decide(req.url());
    if (decision === 'block') return block();
    if (decision === 'passthrough') return route.fallback();

    let url = req.url();
    const requestOrigin = new URL(url).origin;
    try {
      for (let hop = 0; hop <= MAX_HOPS; hop++) {
        // route.fetch は headers を省略すると元のリクエストのヘッダー (ブラウザが元の
        // 送信先向けに付けた Cookie・Authorization を含む) をそのまま使う。転送で別の
        // オリジンへ進むときは、資格情報のヘッダーを除いて送る (送信先向けの Cookie は
        // コンテキストの Cookie ストアから Playwright が付ける)。元のオリジンへ戻る段は
        // 元のヘッダーのままでよい。
        const headers =
          new URL(url).origin === requestOrigin
            ? undefined
            : withoutCredentialHeaders(await req.allHeaders());
        const resp = await route.fetch({ url, maxRedirects: 0, headers });
        const next = redirectTarget(resp, url);
        if (next === null) {
          // 最終応答。元の URL のまま返す (サブリソースの追従時のみ URL が異なる)
          return await route.fulfill({ response: resp });
        }
        await resp.dispose().catch(() => {});
        // API の転送は転送先へ 1 回も送らずに失敗させる (ログインページの 200 などを
        // API の成功に見せない。転送先へ Bearer 等を届けない)
        if (isApiCall && policy.stopApiRedirects) return block('apiRedirect');
        if (!next || !policy.hopAllowed(next)) return block();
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
    violated: () =>
      counts.navigation + counts.subresource + counts.apiRedirect > 0,
  };
}

/**
 * admin のコンテキストの全リクエストに上記の境界を設定する。最初の遷移より前に呼ぶこと。
 */
export async function guardAdminBrowserContext(
  context: BrowserContext,
  adminBaseURL: string
): Promise<AdminBrowserGuard> {
  const adminOrigin = new URL(adminBaseURL).origin;
  return installBoundary(context, {
    decide: (url) => {
      const decision = classifyRequest(url, adminBaseURL);
      return decision === 'admin'
        ? 'fetch'
        : decision === 'external'
          ? 'passthrough'
          : 'block';
    },
    hopAllowed: (url) => {
      try {
        return new URL(url).origin === adminOrigin;
      } catch {
        return false;
      }
    },
    stopApiRedirects: true,
  });
}

/**
 * 公開側のコンテキストの全リクエストに上記の境界を設定する。最初の遷移より前に呼ぶこと。
 * 公開ページの通常の読み込み (同一オリジン・別ホストの画像や、許可範囲内の転送) は維持する。
 */
export async function guardPublicBrowserContext(
  context: BrowserContext,
  publicBaseURL: string
): Promise<BrowserBoundaryGuard> {
  return installBoundary(context, {
    decide: (url) =>
      classifyPublicRequest(url, publicBaseURL) === 'follow'
        ? 'fetch'
        : 'block',
    hopAllowed: (url) => classifyPublicRequest(url, publicBaseURL) === 'follow',
    // 公開側の fetch (prefetch 等) は CloudFront の末尾スラッシュ転送などを正当に受けうる
    stopApiRedirects: false,
  });
}

/** 実環境の公開 spec でテスト終了時に投げるエラー (URL・値を含めない) */
export const PUBLIC_BOUNDARY_MESSAGE =
  'public page made a request to the same host on another port or scheme ' +
  '(or was redirected there); it was blocked before sending';

/**
 * 公開 spec 用の fixture 上書き。`test.extend(publicBoundaryFixtures)` で使う。
 * 実環境 (VITE_ENABLE_MSW_MOCK=false) では、ページを作る前のコンテキストに境界を設定し
 * (= 最初のリクエストから対象)、テスト終了時に中止が 1 件でもあれば失敗させる。
 * MSW のローカル実行では何もしない。
 */
export const publicBoundaryFixtures = {
  context: async (
    { context }: { context: BrowserContext },
    use: (context: BrowserContext) => Promise<void>,
    testInfo: { project: { use: { baseURL?: string } } }
  ): Promise<void> => {
    const baseURL = testInfo.project.use.baseURL;
    if (process.env.VITE_ENABLE_MSW_MOCK !== 'false' || !baseURL) {
      await use(context);
      return;
    }
    const guard = await guardPublicBrowserContext(context, baseURL);
    await use(context);
    if (guard.violated()) throw new Error(PUBLIC_BOUNDARY_MESSAGE);
  },
};
