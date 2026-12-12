/**
 * 実環境の admin ログインで資格情報を admin オリジンの外へ出さないための確認。
 * global-teardown 用のログイン (utils/adminAuth.ts) と、spec のログイン
 * (pages/AdminLoginPage.ts) の両方が使う。
 *
 * - isWithinAdmin: URL が admin と同じオリジン (scheme + host + port) かつ admin パス配下か
 * - loginRedirectsStayOnAdmin: ブラウザで開く前にログイン URL のリダイレクトを確認する
 *   (route() はリダイレクト先を横取りできず、ブラウザはホスト限定 Cookie を別ポートにも送るため)
 * - blockForeignNavigation: admin オリジン外へのトップレベル遷移を送信前に中止する
 */

import type { BrowserContext } from '@playwright/test';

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

/**
 * ログイン用ブラウザで、admin オリジン以外へのトップレベル遷移 (リダイレクト含む)
 * を送信前に中止する。サブリソース (Cognito への XHR 等) は対象にしない。
 * 中止した遷移があれば記録し、呼び出し側は入力・トークン取得を行わない。
 */
export async function blockForeignNavigation(
  context: BrowserContext,
  adminBaseURL: string
): Promise<{ blocked: () => boolean }> {
  const adminOrigin = new URL(adminBaseURL).origin;
  let blocked = false;
  await context.route('**/*', async (route) => {
    const req = route.request();
    let foreignTopLevel = false;
    try {
      foreignTopLevel =
        req.isNavigationRequest() &&
        req.frame() === req.frame().page()?.mainFrame() &&
        new URL(req.url()).origin !== adminOrigin;
    } catch {
      // frame を持たないリクエスト (service worker 等) はトップレベル遷移ではない
    }
    if (foreignTopLevel) {
      blocked = true;
      await route.abort('blockedbyclient');
      return;
    }
    await route.fallback();
  });
  return { blocked: () => blocked };
}

/**
 * ブラウザで開く前に、ログイン URL のリダイレクトを 1 段ずつ (自動追従なしで) 確認する。
 * route() はリダイレクト先のリクエストを横取りできず、ブラウザは同一ホストの
 * 別ポートへの転送にもホスト限定 Cookie を付けるため、転送先が admin オリジン外なら
 * ブラウザを遷移させずに中止する。
 */
export async function loginRedirectsStayOnAdmin(
  context: BrowserContext,
  loginURL: string,
  adminBaseURL: string
): Promise<boolean> {
  let url = loginURL;
  for (let hop = 0; hop < 5; hop++) {
    if (!isWithinAdmin(url, adminBaseURL)) return false;
    let resp;
    try {
      resp = await context.request.get(url, { maxRedirects: 0 });
    } catch {
      return false;
    }
    const status = resp.status();
    await resp.dispose().catch(() => {});
    if (status < 300 || status >= 400) return true;
    const location = resp.headers()['location'];
    if (!location) return false;
    url = new URL(location, url).href;
  }
  return false;
}
