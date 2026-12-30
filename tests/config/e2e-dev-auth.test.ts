import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type BrowserContext, type Page } from '@playwright/test';
import { checkAdminListFromBrowser } from '../e2e/utils/adminAuth';
import {
  classifyPublicRequest,
  DEV_SESSION_COOKIE_NAME,
  guardAdminBrowserContext,
  guardPublicBrowserContext,
  withoutCredentialHeaders,
  type BrowserBoundaryGuard,
} from '../e2e/utils/devAuth';

/**
 * DEV ゲート Cookie / Basic / Bearer を意図しない送信先へ出さない境界 (tests/e2e/utils/devAuth.ts)、
 * ブラウザからの管理 API 一覧の判定 (utils/adminAuth.ts の checkAdminListFromBrowser)、
 * 設定読込時・掃除 CLI の端末出力を、ローカルの HTTP サーバーと架空の値だけで確かめる。
 *
 * - 公開側: 同じホストの別ポート・別スキームへの直接通信と転送を、最初のリクエストから送信前に
 *   中止し、同一オリジン・別ホストの画像や許可範囲内の転送は表示できること。
 * - 管理 API: 3xx は転送先へ送る前に失敗させ、200 でも JSON と items 配列が無ければ失敗。
 * - 実ランナー: 本物の playwright.aws.config.ts と公開 / 管理 spec を架空サーバーへ向け、
 *   正常・画面だけ異常・後処理だけ異常を分けて終了コードを確かめる。
 * - 設定読込前の例外・--list・CLI の対象表示に、生の入力値 (クエリ・パスの印) を出さない。
 */

const ROOT = resolve(import.meta.dir, '../..');

const SESSION_VALUE = 'fake-gate-cookie-r4';
const BASIC_USER = 'fake-basic-user-r4';
const BASIC_PASS = 'fake-basic-pass-r4';
const BASIC = `Basic ${Buffer.from(`${BASIC_USER}:${BASIC_PASS}`).toString('base64')}`;
const ID_TOKEN = 'fake-id-token-r4';
const EMAIL = 'fake-admin-r4@example.invalid';
const PASSWORD = 'FakePassword-r4';
const SECRETS = [
  SESSION_VALUE,
  BASIC_USER,
  BASIC_PASS,
  BASIC,
  ID_TOKEN,
  EMAIL,
  PASSWORD,
];

/** 別ホストへ向かう画像 (直接、302、307、同一オリジン内 1 段 + 別ホスト、多段の別ホスト、別ホストから戻る) */
const OFFSITE_IDS = [
  'offDirect',
  'off302',
  'off307',
  'offTwo',
  'offMulti',
  'offBack',
] as const;
let OFFSITE_IMAGES = '';

// 1x1 の透明 PNG
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
);

type Hit = {
  server: 'site' | 'otherPort' | 'otherHost' | 'otherHost2';
  path: string;
  auth: string | null;
  cookie: string | null;
};
const hits: Hit[] = [];
const servers: http.Server[] = [];
let site = '';
let otherPort = '';
let otherHost = '';
/** 多段の別ホスト転送の 2 段目 (localhost の別ポート = 別オリジン) */
let otherHost2 = '';
/** 実ランナー用の架空サイトの挙動 */
let siteMode:
  | 'normal'
  | 'publicSub'
  | 'offsite'
  | 'uiRedirect'
  | 'uiHTML'
  | 'uiJSON'
  | 'teardown401' = 'normal';
/** ブラウザ単体試験用の管理 API の挙動 */
let apiMode: 'ok' | 'redirect' | 'html' | 'noItems' | 'badJson' | '401' = 'ok';

function listen(
  name: Hit['server'],
  host: string,
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL
  ) => void
): Promise<string> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    hits.push({
      server: name,
      path: url.pathname,
      auth: req.headers.authorization ?? null,
      cookie: req.headers.cookie ?? null,
    });
    handler(req, res, url);
  });
  servers.push(server);
  return new Promise((done) =>
    server.listen(0, host, () =>
      done(`http://${host}:${(server.address() as AddressInfo).port}`)
    )
  );
}

const html = (res: http.ServerResponse, body: string, extra = {}) => {
  res.writeHead(200, { 'content-type': 'text/html', ...extra });
  res.end(body);
};
const png = (res: http.ServerResponse) => {
  res.writeHead(200, { 'content-type': 'image/png' });
  res.end(PNG);
};
const json = (res: http.ServerResponse, body: unknown) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const redirect = (res: http.ServerResponse, location: string, extra = {}) => {
  res.writeHead(302, { location, ...extra });
  res.end();
};

// 実ランナー用の管理ログイン画面 (AdminLoginPage の data-testid と同じ)
const loginHtml = `<!doctype html><html><body>
<input data-testid="email-input" id="e"><input data-testid="password-input" id="p" type="password">
<button data-testid="login-button" id="b">login</button>
<span hidden data-testid="error-message" id="err">failed</span>
<script>b.onclick=()=>{if(e.value!==${JSON.stringify(EMAIL)}||p.value!==${JSON.stringify(PASSWORD)}){err.hidden=false;return}
sessionStorage.setItem('auth_session_token',${JSON.stringify(ID_TOKEN)});history.pushState({},'','/admin/dashboard')}</script>
</body></html>`;

beforeAll(async () => {
  otherPort = await listen('otherPort', '127.0.0.1', (_req, res, url) =>
    url.pathname.endsWith('.png') ? png(res) : html(res, '<h1>other port</h1>')
  );
  otherHost2 = await listen('otherHost2', 'localhost', (_req, res, url) =>
    url.pathname.endsWith('.png')
      ? png(res)
      : html(res, '<h1>other host 2</h1>')
  );
  otherHost = await listen('otherHost', 'localhost', (_req, res, url) => {
    // 別ホストからの転送で、公開サイトと同じホストの別ポートへ向かう
    if (url.pathname === '/to-other-port.png') {
      return redirect(res, `${otherPort}/via-other-host.png`);
    }
    // 別ホスト → さらに別のホスト (多段の別ホスト転送)
    if (url.pathname === '/chain.png') {
      return redirect(res, `${otherHost2}/multi.png`);
    }
    // 別ホスト → 公開サイトへ戻る (ゲート Cookie が必要な画像)
    if (url.pathname === '/back.png') return redirect(res, `${site}/img/a.png`);
    if (url.pathname.endsWith('.png')) return png(res);
    html(res, '<h1>other host</h1>');
  });
  site = await listen('site', '127.0.0.1', (req, res, url) => {
    const path = url.pathname;
    const basic = req.headers.authorization === BASIC;
    const gate = (req.headers.cookie ?? '')
      .split(/;\s*/)
      .includes(`${DEV_SESSION_COOKIE_NAME}=${SESSION_VALUE}`);
    const bearer = req.headers.authorization === `Bearer ${ID_TOKEN}`;
    if (path === '/admin/login-page') return html(res, '<html>login</html>');

    if (path.startsWith('/api/')) {
      if (!gate || !bearer) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end('{"message":"Unauthorized"}');
      }
      const ui = url.searchParams.get('limit') === '1';
      if (ui) {
        // 画面 (ログインしたブラウザ) 側の一覧だけを異常にする
        const mode = siteMode !== 'normal' ? siteMode : apiMode;
        if (mode === 'uiRedirect' || mode === 'redirect') {
          return redirect(res, '/admin/login-page');
        }
        if (mode === 'uiHTML' || mode === 'html') {
          return html(res, '<html>login</html>');
        }
        if (mode === 'uiJSON' || mode === 'noItems') {
          return json(res, { error: 'login' });
        }
        if (mode === 'badJson') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end('{"items": [');
        }
        if (mode === '401') {
          res.writeHead(401);
          return res.end();
        }
      } else if (siteMode === 'teardown401') {
        // 後処理 (独立ログイン) 側の一覧だけを異常にする
        res.writeHead(401);
        return res.end();
      }
      const status = url.searchParams.get('publishStatus');
      return json(res, {
        items: [{ id: `id-${status}`, title: `[E2E-TEST] ${status}` }],
      });
    }

    if (!basic && !gate) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="local"' });
      return res.end();
    }
    const setCookie = basic
      ? {
          'set-cookie': `${DEV_SESSION_COOKIE_NAME}=${SESSION_VALUE}; Path=/; Secure; HttpOnly; SameSite=Strict`,
        }
      : {};

    if (path.startsWith('/admin')) {
      if (path === '/admin/img-hop.png')
        return redirect(res, '/img/a.png', setCookie);
      if (path.endsWith('/login')) return html(res, loginHtml, setCookie);
      return html(res, '<h1>dashboard</h1>', setCookie);
    }

    // 公開サイト
    if (path === '/img/a.png') return png(res);
    if (path === '/img/hop.png') return redirect(res, '/img/a.png', setCookie);
    if (path === '/img/to-other-port.png') {
      return redirect(res, `${otherPort}/via-site.png`, setCookie);
    }
    // 同一オリジンの画像が別ホストへ転送される (元の Cookie を引き継いではいけない)
    if (path === '/img/off302.png') {
      return redirect(res, `${otherHost}/x302.png`, setCookie);
    }
    if (path === '/img/off307.png') {
      res.writeHead(307, { location: `${otherHost}/x307.png`, ...setCookie });
      return res.end();
    }
    if (path === '/img/off-two.png') {
      return redirect(res, '/img/off-two-b.png', setCookie);
    }
    if (path === '/img/off-two-b.png') {
      return redirect(res, `${otherHost}/xtwo.png`, setCookie);
    }
    if (path === '/img/off-multi.png') {
      return redirect(res, `${otherHost}/chain.png`, setCookie);
    }
    if (path === '/img/off-back.png') {
      return redirect(res, `${otherHost}/back.png`, setCookie);
    }
    if (path === '/nav-to-other-port') {
      return redirect(res, `${otherPort}/landing`, setCookie);
    }
    if (path === '/nav-in-origin') return redirect(res, '/', setCookie);
    if (path === '/sub') {
      return html(
        res,
        `<img id="direct" src="${otherPort}/direct.png">` +
          '<img id="hop" src="/img/to-other-port.png">' +
          `<img id="crossHop" src="${otherHost}/to-other-port.png">` +
          '<h1>sub</h1>',
        setCookie
      );
    }
    if (path.startsWith('/posts/')) {
      return html(
        res,
        '<h1 data-testid="article-title">title</h1><div data-testid="article-content">content</div>',
        setCookie
      );
    }
    // トップ: 通常の画像 (同一オリジン・同一オリジン内の転送・別ホスト)
    const extra =
      siteMode === 'publicSub'
        ? `<img src="${otherPort}/public-logo.png">`
        : siteMode === 'offsite'
          ? OFFSITE_IMAGES
          : '';
    return html(
      res,
      '<img id="same" src="/img/a.png"><img id="sameHop" src="/img/hop.png">' +
        `<img id="crossHost" src="${otherHost}/logo.png">` +
        extra +
        '<div data-testid="article-list"><article data-testid="article-card">' +
        '<h2 data-testid="article-title"><a href="/posts/a">article</a></h2></article></div>',
      setCookie
    );
  });
});

beforeAll(() => {
  OFFSITE_IMAGES =
    `<img id="offDirect" src="${otherHost}/direct.png">` +
    '<img id="off302" src="/img/off302.png">' +
    '<img id="off307" src="/img/off307.png">' +
    '<img id="offTwo" src="/img/off-two.png">' +
    '<img id="offMulti" src="/img/off-multi.png">' +
    '<img id="offBack" src="/img/off-back.png">';
});

afterAll(() => {
  for (const s of servers) s.close();
});

const foreignHits = () => hits.filter((h) => h.server === 'otherPort');
/** 別ホスト (2 台) に届いた、公開サイトの資格情報 (ゲート Cookie・Basic・Bearer) の件数 */
const leakedToOtherHosts = () =>
  hits.filter(
    (h) =>
      (h.server === 'otherHost' || h.server === 'otherHost2') &&
      ((h.cookie ?? '').includes(SESSION_VALUE) || h.auth !== null)
  ).length;

async function withContext<T>(
  fn: (context: BrowserContext, page: Page) => Promise<T>
): Promise<T> {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({
      serviceWorkers: 'block',
      httpCredentials: {
        username: BASIC_USER,
        password: BASIC_PASS,
        origin: site,
      },
    });
    return await fn(context, await context.newPage());
  } finally {
    siteMode = 'normal';
    apiMode = 'ok';
    await browser.close();
  }
}

const loaded = (page: Page, id: string) =>
  page.evaluate(
    (sel) => (document.getElementById(sel) as HTMLImageElement).naturalWidth,
    id
  );

describe('classifyPublicRequest', () => {
  test('blocks only the same host on another port or scheme', () => {
    const base = 'https://dev.example.test/';
    expect(
      classifyPublicRequest('https://dev.example.test/posts/a', base)
    ).toBe('follow');
    expect(
      classifyPublicRequest('https://images.example.org/a.png', base)
    ).toBe('follow');
    expect(
      classifyPublicRequest('https://bucket.s3.amazonaws.com/a.png', base)
    ).toBe('follow');
    expect(classifyPublicRequest('https://dev.example.test:8443/a', base)).toBe(
      'block'
    );
    expect(classifyPublicRequest('http://dev.example.test/a', base)).toBe(
      'block'
    );
    expect(classifyPublicRequest('ftp://images.example.org/a', base)).toBe(
      'block'
    );
    expect(classifyPublicRequest('not a url', base)).toBe('block');
  });
});

describe('guardPublicBrowserContext (local HTTP, Chromium)', () => {
  test('from the first request: normal images and in-origin redirects load, no other-port traffic', async () => {
    hits.length = 0;
    await withContext(async (context, page) => {
      const guard = await guardPublicBrowserContext(context, `${site}/`);
      await page.goto(`${site}/`);
      await page.waitForLoadState('load');
      for (const id of ['same', 'sameHop', 'crossHost']) {
        expect(await loaded(page, id)).toBe(1);
      }
      expect(guard.violated()).toBe(false);
      // Basic のチャレンジで発行された Cookie を保持し、2 回目は Cookie で通る
      await page.goto(`${site}/nav-in-origin`);
      await page.waitForURL(`${site}/`);
      expect(guard.violated()).toBe(false);
    });
    expect(foreignHits()).toEqual([]);
    // 別ホストへはゲート Cookie も Basic も届かない
    for (const h of hits.filter((x) => x.server === 'otherHost')) {
      expect(h.cookie ?? '').not.toContain(SESSION_VALUE);
      expect(h.auth).toBeNull();
    }
    expect(
      hits.some(
        (h) => h.server === 'site' && (h.cookie ?? '').includes(SESSION_VALUE)
      )
    ).toBe(true);
  }, 30000);

  test('another port directly, via an in-origin redirect, and via another host redirect is never sent', async () => {
    hits.length = 0;
    await withContext(async (context, page) => {
      const guard = await guardPublicBrowserContext(context, `${site}/`);
      await page.goto(`${site}/sub`);
      await page.waitForLoadState('load');
      expect(guard.violations()).toEqual({
        navigation: 0,
        subresource: 3,
        apiRedirect: 0,
      });
      for (const id of ['direct', 'hop', 'crossHop']) {
        expect(await loaded(page, id)).toBe(0);
      }
    });
    expect(foreignHits()).toEqual([]);
  }, 30000);

  test('navigations to another port, directly or by redirect, are aborted before sending', async () => {
    hits.length = 0;
    await withContext(async (context, page) => {
      const guard = await guardPublicBrowserContext(context, `${site}/`);
      await page.goto(`${site}/`);
      await page.goto(`${site}/nav-to-other-port`).catch(() => undefined);
      await page.goto(`${otherPort}/landing`).catch(() => undefined);
      await page
        .goto(`${site.replace('http:', 'https:')}/`)
        .catch(() => undefined);
      expect(guard.violations().navigation).toBe(3);
    });
    expect(foreignHits()).toEqual([]);
  }, 30000);

  test('same-origin images redirected to other hosts (302, 307, in-origin hop, multi-host, back) load without carrying the original credentials', async () => {
    hits.length = 0;
    siteMode = 'offsite';
    await withContext(async (context, page) => {
      const guard = await guardPublicBrowserContext(context, `${site}/`);
      await page.goto(`${site}/`);
      await page.waitForLoadState('load');
      // 許可する画像はすべて実際に表示される
      for (const id of OFFSITE_IDS) expect(await loaded(page, id)).toBe(1);
      expect(guard.violated()).toBe(false);
    });
    // 各転送先へ実際に届いている (到達ゼロでの見かけの合格ではない)
    const paths = hits
      .filter((h) => h.server === 'otherHost' || h.server === 'otherHost2')
      .map((h) => `${h.server}${h.path}`);
    for (const p of [
      'otherHost/direct.png',
      'otherHost/x302.png',
      'otherHost/x307.png',
      'otherHost/xtwo.png',
      'otherHost/chain.png',
      'otherHost2/multi.png',
      'otherHost/back.png',
    ]) {
      expect(paths).toContain(p);
    }
    // 送信先での一致ゼロ (Cookie・Authorization)
    expect(leakedToOtherHosts()).toBe(0);
    expect(foreignHits()).toEqual([]);
    // 公開サイトへ戻る段は、同一オリジンの認証 (ゲート Cookie) で通る
    const back = hits.filter(
      (h) => h.server === 'site' && h.path === '/img/a.png'
    );
    expect(back.length).toBeGreaterThan(0);
    expect(back.every((h) => (h.cookie ?? '').includes(SESSION_VALUE))).toBe(
      true
    );
  }, 30000);

  test('withoutCredentialHeaders drops Cookie, Authorization, Proxy-Authorization and connection headers only', () => {
    expect(
      withoutCredentialHeaders({
        Cookie: 'a=b',
        authorization: 'Basic x',
        'Proxy-Authorization': 'Basic y',
        host: 'dev.example.test',
        'content-length': '3',
        ':authority': 'dev.example.test',
        accept: 'image/*',
        referer: 'https://dev.example.test/',
      })
    ).toEqual({ accept: 'image/*', referer: 'https://dev.example.test/' });
  });

  test('pre-fix shape: without the guard the browser sends the host-only cookie to another port', async () => {
    hits.length = 0;
    siteMode = 'publicSub';
    await withContext(async (_context, page) => {
      await page.goto(`${site}/`);
      await page.waitForLoadState('load');
    });
    expect(
      foreignHits().some((h) => (h.cookie ?? '').includes(SESSION_VALUE))
    ).toBe(true);
  }, 30000);
});

describe('checkAdminListFromBrowser with guardAdminBrowserContext (local HTTP, Chromium)', () => {
  async function check(): Promise<{
    problem: string | null;
    guard: BrowserBoundaryGuard;
    imgWidth: number;
  }> {
    return withContext(async (context, page) => {
      const guard = await guardAdminBrowserContext(context, `${site}/admin/`);
      await page.goto(`${site}/admin/dashboard`);
      await page.evaluate(
        ([key, token]) => sessionStorage.setItem(key, token),
        ['auth_session_token', ID_TOKEN]
      );
      // 同一オリジン内の画像の転送は従来どおり追う (API の 3xx とは区別する)
      const imgWidth = await page.evaluate(
        (src) =>
          new Promise<number>((done) => {
            const img = new Image();
            img.onload = () => done(img.naturalWidth);
            img.onerror = () => done(0);
            img.src = src;
          }),
        `${site}/admin/img-hop.png`
      );
      const problem = await checkAdminListFromBrowser(page, `${site}/api`);
      return { problem, guard, imgWidth };
    });
  }

  test('a valid JSON list with an items array succeeds; image redirects in the admin origin still load', async () => {
    apiMode = 'ok';
    const r = await check();
    expect(r.problem).toBeNull();
    expect(r.guard.violated()).toBe(false);
    expect(r.imgWidth).toBe(1);
  }, 30000);

  test('an API redirect to the login page fails before the redirect is followed (no Bearer to the login page)', async () => {
    apiMode = 'redirect';
    hits.length = 0;
    const r = await check();
    expect(r.problem).not.toBeNull();
    expect(r.guard.violations().apiRedirect).toBe(1);
    expect(hits.filter((h) => h.path === '/admin/login-page')).toEqual([]);
    expect(foreignHits()).toEqual([]);
  }, 30000);

  for (const [mode, reason] of [
    ['html', 'HTTP 200 but the body is not JSON'],
    ['badJson', 'HTTP 200 but the body is not JSON'],
    ['noItems', 'HTTP 200 JSON without an items array'],
    ['401', 'HTTP 401'],
  ] as const) {
    test(`a ${mode} response is not a success: "${reason}"`, async () => {
      apiMode = mode;
      const r = await check();
      expect(r.problem).toBe(reason);
      for (const s of SECRETS) expect(r.problem ?? '').not.toContain(s);
    }, 30000);
  }
});

// --- 実ランナー (本物の playwright.aws.config.ts と spec) -------------------------------

type RunResult = { code: number | null; out: string; summary: string };

function runBun(
  args: string[],
  env: Record<string, string>,
  timeout = 90000
): Promise<RunResult> {
  const baseEnv: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    // 色付けの制御文字を出させない (出力の文字列照合のため)
    FORCE_COLOR: '0',
    NO_COLOR: '1',
  };
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) {
    baseEnv.PLAYWRIGHT_BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH;
  }
  return new Promise((done) => {
    // bun を stdin を pipe にして起動すると bun run が失敗することがあるので ignore にする
    const child = spawn('bun', args, {
      cwd: ROOT,
      env: { ...baseEnv, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout,
    });
    let out = '';
    child.stdout.on('data', (b) => (out += b.toString()));
    child.stderr.on('data', (b) => (out += b.toString()));
    child.on('close', (code) => {
      const summaryFile = env.E2E_SAFE_SUMMARY_FILE;
      const summary =
        summaryFile && existsSync(summaryFile)
          ? readFileSync(summaryFile, 'utf8')
          : '';
      done({ code, out, summary });
    });
  });
}

let tmp = '';
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'e2e-dev-auth-'));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function runnerEnv(kind: 'public' | 'admin'): Record<string, string> {
  return {
    CI: 'true',
    VITE_ENABLE_MSW_MOCK: 'false',
    BASE_URL: site,
    DEV_BASIC_AUTH_USERNAME: BASIC_USER,
    DEV_BASIC_AUTH_PASSWORD: BASIC_PASS,
    E2E_SAFE_SUMMARY_FILE: join(tmp, `${kind}.json`),
    E2E_SUMMARY_LABEL: kind,
    ...(kind === 'admin'
      ? {
          TEST_ADMIN_EMAIL: EMAIL,
          TEST_ADMIN_PASSWORD: PASSWORD,
          E2E_ADMIN_API_CHECK: 'required',
        }
      : {}),
  };
}

async function runSpecs(kind: 'public' | 'admin'): Promise<RunResult> {
  hits.length = 0;
  const r = await runBun(
    [
      'run',
      'playwright',
      'test',
      '--config=playwright.aws.config.ts',
      `--project=${kind === 'public' ? 'chromium' : 'admin-chromium'}`,
      '--workers=1',
      '--retries=0',
    ],
    runnerEnv(kind)
  );
  for (const s of SECRETS) {
    expect(r.out).not.toContain(s);
    expect(r.summary).not.toContain(s);
  }
  return r;
}

const passedCount = (out: string) =>
  Number(out.match(/(\d+) passed, (\d+) failed/)?.[1] ?? -1);
const failedCount = (out: string) =>
  Number(out.match(/(\d+) passed, (\d+) failed/)?.[2] ?? -1);

describe('real Playwright runner against a local fake DEV (public and admin)', () => {
  test('public: normal pages pass with the boundary installed', async () => {
    siteMode = 'normal';
    const r = await runSpecs('public');
    expect(r.code).toBe(0);
    expect(passedCount(r.out)).toBe(3);
    expect(foreignHits()).toEqual([]);
  }, 120000);

  test('public: a same-host other-port image fails the run and is never sent', async () => {
    siteMode = 'publicSub';
    const r = await runSpecs('public');
    siteMode = 'normal';
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('same host on another port or scheme');
    expect(foreignHits()).toEqual([]);
  }, 120000);

  test('public: same-origin images redirected to other hosts pass and no credential reaches them', async () => {
    siteMode = 'offsite';
    const r = await runSpecs('public');
    siteMode = 'normal';
    expect(r.code).toBe(0);
    expect(passedCount(r.out)).toBe(3);
    expect(
      hits.filter((h) => h.server === 'otherHost' && h.path === '/x302.png')
        .length
    ).toBeGreaterThan(0);
    expect(leakedToOtherHosts()).toBe(0);
    expect(foreignHits()).toEqual([]);
  }, 120000);

  test('admin: normal login, browser list and teardown list pass', async () => {
    siteMode = 'normal';
    const r = await runSpecs('admin');
    expect(r.code).toBe(0);
    expect(passedCount(r.out)).toBe(2);
    expect(r.out).toContain('Authenticated admin post list succeeded');
    expect(foreignHits()).toEqual([]);
  }, 120000);

  for (const mode of ['uiRedirect', 'uiHTML', 'uiJSON'] as const) {
    test(`admin: only the browser list is wrong (${mode}) -> the spec fails, teardown still passes`, async () => {
      siteMode = mode;
      const r = await runSpecs('admin');
      siteMode = 'normal';
      expect(r.code).not.toBe(0);
      expect(failedCount(r.out)).toBe(1);
      expect(r.out).toContain('Authenticated admin post list succeeded');
      // 転送先 (ログインページ) へは 1 回も送らない
      expect(hits.filter((h) => h.path === '/admin/login-page')).toEqual([]);
      expect(foreignHits()).toEqual([]);
    }, 120000);
  }

  test('admin: only the teardown list is wrong (401) -> specs pass, the run fails', async () => {
    siteMode = 'teardown401';
    const r = await runSpecs('admin');
    siteMode = 'normal';
    expect(r.code).not.toBe(0);
    expect(passedCount(r.out)).toBe(2);
    expect(failedCount(r.out)).toBe(0);
    expect(r.out).not.toContain('Authenticated admin post list succeeded');
  }, 120000);
});

describe('raw input never reaches the terminal (config load, --list, cleanup CLI)', () => {
  const QUERY_MARK = 'qmark-r4-0f3a';
  const PATH_MARK = 'pmark-r4-9c1d';
  const invalid = `!invalid?arg=${QUERY_MARK}&known=${BASIC_PASS}`;

  for (const [name, extra] of [
    ['BASE_URL', { BASE_URL: invalid }],
    [
      'ADMIN_BASE_URL',
      { BASE_URL: 'http://127.0.0.1:9', ADMIN_BASE_URL: invalid },
    ],
    [
      'BASE_URL without Basic',
      { BASE_URL: invalid, DEV_BASIC_AUTH_PASSWORD: '' },
    ],
  ] as const) {
    for (const mode of ['--list', 'run'] as const) {
      test(`invalid ${name} (${mode}): fixed message, no value, no cause`, async () => {
        const env: Record<string, string> = {
          CI: 'true',
          VITE_ENABLE_MSW_MOCK: 'false',
          DEV_BASIC_AUTH_USERNAME: BASIC_USER,
          DEV_BASIC_AUTH_PASSWORD: BASIC_PASS,
          E2E_SAFE_SUMMARY_FILE: join(tmp, 'config-error.json'),
          ...extra,
        };
        const r = await runBun(
          [
            'run',
            'playwright',
            'test',
            '--config=playwright.aws.config.ts',
            '--project=admin-chromium',
            ...(mode === '--list' ? ['--list'] : []),
          ],
          env,
          60000
        );
        expect(r.code).not.toBe(0);
        expect(r.out).toContain('is not a valid http(s) URL (value not shown)');
        expect(r.out).not.toContain(QUERY_MARK);
        expect(r.out).not.toContain('!invalid');
        expect(r.out).not.toContain('ERR_INVALID_URL');
        expect(r.out).not.toMatch(/\binput\b/);
        for (const s of SECRETS) expect(r.out).not.toContain(s);
        expect(r.summary).toBe('');
      }, 70000);
    }
  }

  test('cleanup CLI shows only the redacted origin, not the path or query of ADMIN_BASE_URL', async () => {
    const r = await runBun(
      ['run', 'cleanup:test-data', '--', '--dry-run'],
      {
        // 待ち受けの無いローカルポート: ログインで失敗させる (外部へは出ない)
        ADMIN_BASE_URL: `http://127.0.0.1:9/${PATH_MARK}/${BASIC_PASS}/admin?arg=${QUERY_MARK}`,
        BASE_URL: 'http://127.0.0.1:9',
        CLEANUP_TARGET_ENV: 'dev',
        TEST_ADMIN_EMAIL: EMAIL,
        TEST_ADMIN_PASSWORD: PASSWORD,
        DEV_BASIC_AUTH_USERNAME: BASIC_USER,
        DEV_BASIC_AUTH_PASSWORD: BASIC_PASS,
      },
      60000
    );
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('target origin: http://127.0.0.1:9');
    expect(r.out).not.toContain(PATH_MARK);
    expect(r.out).not.toContain(QUERY_MARK);
    for (const s of SECRETS) expect(r.out).not.toContain(s);
  }, 70000);
});

describe('wiring', () => {
  test('every public spec in the AWS chromium project installs the boundary; both projects block service workers', () => {
    const config = readFileSync(join(ROOT, 'playwright.aws.config.ts'), 'utf8');
    const publicMatch = config.match(
      /name: 'chromium',\s*testMatch: \[([^\]]*)\]/
    );
    expect(publicMatch).not.toBeNull();
    const specs = [
      ...(publicMatch?.[1] ?? '').matchAll(/\*\*\/([\w.-]+)/g),
    ].map((m) => m[1]);
    expect(specs).toEqual(['home.spec.ts', 'article.spec.ts']);
    for (const spec of specs) {
      const src = readFileSync(join(ROOT, 'tests/e2e/specs', spec), 'utf8');
      expect(src).toContain('cspTest.extend(publicBoundaryFixtures)');
      expect(src).not.toContain('import { test, expect }');
    }
    expect(config.match(/serviceWorkers: 'block'/g)?.length).toBe(2);
    // 設定読込時の URL 検査は固定文言で、catch の外で投げる (cause を持たせない)
    expect(config).toContain('(value not shown)');
    expect(config).not.toMatch(/\bcause\s*:/);
  });
});
