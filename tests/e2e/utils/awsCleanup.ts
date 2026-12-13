/**
 * 実 AWS 環境向け [E2E-TEST] データの一覧・掃除
 * (削除は cleanup-test-data.ts、読み取り確認は global-teardown から呼ぶ)
 *
 * 認証は admin SPA と同じ Cognito ID トークンを使う。取得は呼び出し側が
 * 実 UI でログインして行い (utils/adminAuth.ts)、ここは API 呼び出しだけを持つ。
 * Playwright に依存しない最小インターフェースにしているのは、ページングや
 * 失敗時の扱いをブラウザ無しで単体テストするため。
 *
 * 削除の安全条件:
 * - 記事 (draft・published の全ページ) とカテゴリの一覧を最後まで取得し、全要素の
 *   ID・タイトル/名前・ページトークンを検証してから DELETE を始める。どこかで
 *   取得失敗・不正データ・ページ循環・上限到達があれば DELETE 0 件で throw する。
 * - DELETE の成功は API 契約どおり 204 のみ (go-functions/cmd/{posts,categories}/delete)。
 * - 送信後に結果が分からない DELETE (切断等) は確定失敗と分けて報告し、以降の
 *   DELETE は送らない。自動再試行はしない。
 */

import { SafeE2EError } from './safeErrors';

export const E2E_TEST_PREFIX = '[E2E-TEST]';

/** APIRequestContext のうち、ここで使う部分だけ */
export interface CleanupHttpResponse {
  ok(): boolean;
  status(): number;
  json(): Promise<unknown>;
}

export interface CleanupHttpClient {
  get(
    url: string,
    options?: { headers?: Record<string, string> }
  ): Promise<CleanupHttpResponse>;
  delete(
    url: string,
    options?: { headers?: Record<string, string> }
  ): Promise<CleanupHttpResponse>;
}

export interface CleanupResult {
  deletedPosts: string[];
  deletedCategories: string[];
  /** 確定した失敗 (想定外の HTTP 状態・送信前の拒否) */
  failures: string[];
  /** 送信したが結果が分からないもの (切断等)。再試行していない */
  unknown: string[];
  /** unknown 発生後に送らなかったもの */
  notAttempted: string[];
}

interface Named {
  id: string;
  title?: string;
  name?: string;
}

// ListPosts は publishStatus 未指定だと published しか返さない
// (go-functions/cmd/posts/list)。テストが作る記事の多くは下書きなので両方を引く。
const PUBLISH_STATUSES = ['draft', 'published'] as const;
const PAGE_LIMIT = 100; // ListPosts の MaxLimit
const MAX_PAGES = 50; // 超えたら不完全として失敗させる (無限ページングの保険)

/** API の ID は UUID (go-functions/cmd/{posts,categories}/create)。パス成分として安全な形だけ許可する。 */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function invalid(message: string): SafeE2EError {
  return new SafeE2EError('invalid-response', message);
}

function validateItem(
  item: unknown,
  label: string,
  textField: 'title' | 'name',
  index: number
): Named {
  if (!item || typeof item !== 'object') {
    throw invalid(`${label}: item ${index} is not an object`);
  }
  const { id } = item as { id?: unknown };
  const text = (item as Record<string, unknown>)[textField];
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    throw invalid(`${label}: item ${index} has a missing or invalid id`);
  }
  if (typeof text !== 'string') {
    throw invalid(`${label}: item ${index} has a missing ${textField}`);
  }
  return { id, [textField]: text };
}

/**
 * `[E2E-TEST]` prefix の記事一覧を取得する (削除はしない)。
 * draft・published の全ページを取得し、全要素を検証する。不完全なら throw。
 */
export async function listTestPosts(
  http: CleanupHttpClient,
  apiBase: string,
  headers: Record<string, string>
): Promise<Named[]> {
  const found: Named[] = [];
  const seenIds = new Set<string>();
  for (const status of PUBLISH_STATUSES) {
    const label = `GET /admin/posts (publishStatus=${status})`;
    const seenTokens = new Set<string>();
    let nextToken: string | undefined;
    let complete = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = new URLSearchParams({
        publishStatus: status,
        limit: String(PAGE_LIMIT),
      });
      if (nextToken) query.set('nextToken', nextToken);
      const resp = await http.get(`${apiBase}/admin/posts?${query}`, {
        headers,
      });
      if (resp.status() !== 200) {
        throw new SafeE2EError('http', `${label} returned ${resp.status()}`);
      }
      const body = (await resp.json()) as {
        items?: unknown;
        nextToken?: unknown;
      } | null;
      // 認証済みの一覧応答であることを確かめる。items が無い 2xx (HTML の
      // フォールバック等) を「0 件」として扱わない。
      if (!body || typeof body !== 'object' || !Array.isArray(body.items)) {
        throw invalid(`${label} returned an unexpected body`);
      }
      body.items.forEach((raw, i) => {
        const item = validateItem(raw, label, 'title', i);
        if (seenIds.has(item.id)) {
          throw invalid(`${label}: duplicate id across pages`);
        }
        seenIds.add(item.id);
        if (item.title?.startsWith(E2E_TEST_PREFIX)) found.push(item);
      });
      const token = body.nextToken;
      if (token === undefined || token === null || token === '') {
        complete = true;
        break;
      }
      if (typeof token !== 'string') {
        throw invalid(`${label}: nextToken is not a string`);
      }
      if (seenTokens.has(token)) {
        throw invalid(`${label}: nextToken repeated (pagination loop)`);
      }
      seenTokens.add(token);
      nextToken = token;
    }
    if (!complete) {
      throw invalid(
        `${label}: more than ${MAX_PAGES} pages; the listing is incomplete`
      );
    }
  }
  return found;
}

/**
 * `[E2E-TEST]` prefix のカテゴリ一覧を取得する (削除はしない)。
 * `/categories` は認証不要の公開エンドポイント (DEV では CloudFront ゲートあり)。
 */
export async function listTestCategories(
  http: CleanupHttpClient,
  apiBase: string
): Promise<Named[]> {
  const label = 'GET /categories';
  const catResp = await http.get(`${apiBase}/categories`);
  if (catResp.status() !== 200) {
    throw new SafeE2EError('http', `${label} returned ${catResp.status()}`);
  }
  const body = await catResp.json();
  if (!Array.isArray(body)) {
    throw invalid(`${label} returned an unexpected body`);
  }
  const seen = new Set<string>();
  return body
    .map((raw, i) => {
      const item = validateItem(raw, label, 'name', i);
      if (seen.has(item.id)) throw invalid(`${label}: duplicate id`);
      seen.add(item.id);
      return item;
    })
    .filter((c) => c.name?.startsWith(E2E_TEST_PREFIX));
}

/**
 * 認証済みの admin 記事一覧 (draft・published) が取得できることを確かめる。
 * 削除はしない。閲覧・認証だけのデプロイ後スモーク (global-teardown) が使い、
 * 401 などの失敗は throw して呼び出し側に検知させる。
 * 戻り値は残っている `[E2E-TEST]` 記事の件数 (削除は cleanup:test-data で行う)。
 */
export async function verifyAdminPostList(
  http: CleanupHttpClient,
  apiBase: string,
  idToken: string
): Promise<{ leftoverTestPosts: number }> {
  const posts = await listTestPosts(http, apiBase, {
    Authorization: `Bearer ${idToken}`,
  });
  return { leftoverTestPosts: posts.length };
}

type DeleteOutcome = 'deleted' | 'failed' | 'unknown';

async function deleteOne(
  http: CleanupHttpClient,
  url: string,
  headers: Record<string, string>,
  label: string,
  result: CleanupResult
): Promise<DeleteOutcome> {
  try {
    const resp = await http.delete(url, { headers });
    // API 契約は 204 No Content のみ。200 (HTML のフォールバック等) も失敗扱い。
    if (resp.status() === 204) return 'deleted';
    result.failures.push(`${label}: ${resp.status()}`);
    return 'failed';
  } catch (error) {
    if (error instanceof SafeE2EError && error.kind === 'network') {
      result.unknown.push(`${label}: result unknown (connection failed)`);
      return 'unknown';
    }
    const reason =
      error instanceof SafeE2EError && error.kind === 'refused'
        ? 'refused before sending'
        : 'error';
    result.failures.push(`${label}: ${reason}`);
    return 'failed';
  }
}

/**
 * [E2E-TEST] prefix の記事とカテゴリを削除する。
 * 記事とカテゴリの一覧を両方取得・検証してから削除を始める (どちらかの一覧取得・
 * 認証・検証が失敗したら何も消さずに throw する)。記事を先に消す (カテゴリ削除が
 * 参照中の記事で拒否されないように)。確定失敗は記録して続行し、結果不明が出たら
 * 残りは送らずに notAttempted として返す。
 */
export async function cleanupE2ETestData(
  http: CleanupHttpClient,
  apiBase: string,
  idToken: string
): Promise<CleanupResult> {
  const headers = { Authorization: `Bearer ${idToken}` };
  const result: CleanupResult = {
    deletedPosts: [],
    deletedCategories: [],
    failures: [],
    unknown: [],
    notAttempted: [],
  };

  const posts = await listTestPosts(http, apiBase, headers);
  const categories = await listTestCategories(http, apiBase);

  const queue = [
    ...posts.map((p) => ({
      url: `${apiBase}/admin/posts/${encodeURIComponent(p.id)}`,
      label: `post ${p.id}`,
      done: () => result.deletedPosts.push(p.title ?? p.id),
    })),
    ...categories.map((c) => ({
      url: `${apiBase}/admin/categories/${encodeURIComponent(c.id)}`,
      label: `category ${c.id}`,
      done: () => result.deletedCategories.push(c.name ?? c.id),
    })),
  ];
  for (let i = 0; i < queue.length; i++) {
    const item = queue[i];
    const outcome = await deleteOne(
      http,
      item.url,
      headers,
      item.label,
      result
    );
    if (outcome === 'deleted') item.done();
    if (outcome === 'unknown') {
      result.notAttempted.push(...queue.slice(i + 1).map((q) => q.label));
      break;
    }
  }
  return result;
}

/** 削除が完全に成功したか (確定失敗・結果不明・未実行がないか) */
export function cleanupSucceeded(result: CleanupResult): boolean {
  return (
    result.failures.length === 0 &&
    result.unknown.length === 0 &&
    result.notAttempted.length === 0
  );
}
