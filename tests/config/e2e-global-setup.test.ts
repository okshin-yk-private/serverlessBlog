import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { checkRealEnvironmentConnection } from '../e2e/global-setup';

/**
 * global-setup.ts の実環境接続確認 (checkRealEnvironmentConnection)。
 *
 * 旧実装はブラウザで baseURL を開き、extraHTTPHeaders で Basic を全リクエストに
 * 付けていたため、ページが読み込む別ホストのサブリソースや同じホストの別ポートへも
 * Basic が送られていた。現在はブラウザを使わず、baseURL のオリジンへ GET を 1 回だけ、
 * リダイレクトを追わずに送る。値はすべて架空。
 */

const USER = 'fake-setup-user-g1';
const PASS = 'fake-setup-pass-g1';
const BASIC = `Basic ${Buffer.from(`${USER}:${PASS}`).toString('base64')}`;
const SECRETS = [USER, PASS, BASIC.slice(6)];

type Seen = { server: string; path: string; auth: string | null };
const seen: Seen[] = [];
const servers: http.Server[] = [];
let mode: 'ok' | 'redirectOtherPort' | 'redirectOtherHost' | 'error' = 'ok';
let siteURL: string;
let otherPortURL: string;
let otherHostURL: string;

function listen(
  name: string,
  host: string,
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<string> {
  const server = http.createServer((req, res) => {
    seen.push({
      server: name,
      path: req.url ?? '',
      auth: req.headers.authorization ?? null,
    });
    handler(req, res);
  });
  servers.push(server);
  return new Promise((r) =>
    server.listen(0, host, () =>
      r(`http://${host}:${(server.address() as AddressInfo).port}`)
    )
  );
}

beforeAll(async () => {
  otherPortURL = await listen('otherPort', '127.0.0.1', (_q, s) => s.end('x'));
  otherHostURL = await listen('otherHost', 'localhost', (_q, s) => s.end('x'));
  siteURL = await listen('site', '127.0.0.1', (req, res) => {
    if (req.headers.authorization !== BASIC) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="DEV"' });
      return res.end();
    }
    if (mode === 'redirectOtherPort') {
      res.writeHead(302, { location: `${otherPortURL}/` });
      return res.end();
    }
    if (mode === 'redirectOtherHost') {
      res.writeHead(302, { location: `${otherHostURL}/` });
      return res.end();
    }
    if (mode === 'error') return req.socket.destroy();
    // ブラウザなら読み込む別ホスト・別ポートのサブリソース (この確認では読み込まない)
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(
      `<img src="${otherPortURL}/logo"><script src="${otherHostURL}/s.js"></script>`
    );
  });
});

afterAll(() => {
  for (const s of servers) s.close();
});

const env = { DEV_BASIC_AUTH_USERNAME: USER, DEV_BASIC_AUTH_PASSWORD: PASS };

function expectNoSecrets(text: string) {
  for (const s of SECRETS) expect(text).not.toContain(s);
}

describe('checkRealEnvironmentConnection', () => {
  test('sends one GET with Basic only to the base origin and loads no subresources', async () => {
    mode = 'ok';
    seen.length = 0;
    const result = await checkRealEnvironmentConnection(
      `${siteURL}/some/path?x=1`,
      env
    );
    expect(result).toEqual({ ok: true, detail: 'HTTP 200' });
    expect(seen.filter((s) => s.server !== 'site')).toEqual([]);
    // 401 チャレンジ → Basic 付きの再送の 2 回だけ (オリジン直下)
    expect(seen.map((s) => [s.path, s.auth === BASIC])).toEqual([
      ['/', false],
      ['/', true],
    ]);
  });

  test('does not follow a redirect to the same host on another port or to another host', async () => {
    for (const m of ['redirectOtherPort', 'redirectOtherHost'] as const) {
      mode = m;
      seen.length = 0;
      const result = await checkRealEnvironmentConnection(siteURL, env);
      expect(result.ok).toBe(false);
      expect(result.detail).toBe('HTTP 302 redirect (not followed)');
      expect(seen.filter((s) => s.server !== 'site')).toEqual([]);
    }
    mode = 'ok';
  });

  test('reports a dropped connection without the URL, headers or the raw exception', async () => {
    mode = 'error';
    const result = await checkRealEnvironmentConnection(siteURL, env);
    mode = 'ok';
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('details suppressed');
    expect(result.detail).not.toContain(siteURL);
    expect(result.detail).not.toContain('127.0.0.1');
    expectNoSecrets(result.detail);
  });

  test('an invalid base URL is reported without echoing the value', async () => {
    const marker = 'fake-marker-in-url-g1';
    const result = await checkRealEnvironmentConnection(
      `not a url ${marker}`,
      env
    );
    expect(result.ok).toBe(false);
    expect(result.detail).not.toContain(marker);
  });

  test('without Basic credentials it sends no Authorization header', async () => {
    mode = 'ok';
    seen.length = 0;
    const result = await checkRealEnvironmentConnection(siteURL, {});
    expect(result).toEqual({ ok: false, detail: 'unexpected HTTP 401' });
    expect(seen.every((s) => s.auth === null)).toBe(true);
  });

  test('the AWS branch of global-setup uses no browser, no extraHTTPHeaders and prints no URL', () => {
    const src = readFileSync(
      resolve(import.meta.dir, '../e2e/global-setup.ts'),
      'utf8'
    );
    expect(src).not.toMatch(/extraHTTPHeaders\s*[:=]/);
    const awsBranch = src.slice(src.indexOf('// AWS環境: 接続確認'));
    expect(awsBranch).not.toContain('chromium.launch');
    expect(awsBranch).not.toContain('Base URL');
    expect(awsBranch).toContain('checkRealEnvironmentConnection(');
  });
});
