/**
 * MSW API Handlers - Happy Path Only (Simplified)
 *
 * PlaywrightUI E2Eテスト用のモックAPIハンドラー（ハッピーパスのみ）
 * バックエンドAPIをモックして、フロントエンドのUI E2Eテストを実行可能にする
 *
 * 変更履歴 (2025-11-07):
 * - 複雑なエラーシミュレーション機能を削除（simulateError, simulateRetryパラメータ削除）
 * - リトライカウンターとレート制限ロジックを削除
 * - ハッピーパスのみに簡略化
 * - エラーハンドリング詳細はユニットテスト・統合テストでカバー
 *
 * Requirements:
 * - R43: UI E2Eテスト（最小限）
 * - R44: テストデータ管理
 */

import { http, HttpResponse } from 'msw';
import { createMockJWT } from './mockSession';
import {
  mockPosts,
  createMockPost,
  mockCategories,
  slugifyCategoryName,
  toPublicPost,
  type MockCategory,
} from './mockData';

// ブラウザ環境では import.meta.env を使用
// nullish coalescing演算子(??)を使用して、undefinedとnullのみデフォルト値を使用
// 空文字列('')は有効な値として扱う
const API_BASE_URL =
  typeof import.meta !== 'undefined' &&
  import.meta.env?.VITE_API_BASE_URL !== undefined
    ? import.meta.env.VITE_API_BASE_URL
    : '/api';

let nextSiteBuildRevision = 1;
const siteBuildStartedAt: Record<string, number> = {};

// S3 presigned POST content-length-range cap (5 MiB), mirroring
// go-functions/cmd/images/get_upload_url's maxUploadSizeBytes, which in turn
// must match frontend/admin/src/utils/imageValidation.ts's MAX_IMAGE_BYTES
// (issue #684; see tests/config for the cross-check between those two).
const MAX_UPLOAD_SIZE_BYTES = 5 * 1024 * 1024;

const createSiteBuildRequest = () => ({
  targetRevision: nextSiteBuildRevision++,
  status: 'queued' as const,
});

/**
 * 認証トークンを検証するヘルパー関数
 */
const checkAuth = (request: Request): boolean => {
  const authHeader = request.headers.get('Authorization');
  if (!authHeader) {
    return false;
  }

  // Bearer トークンをチェック（モックJWT形式も受け入れる）
  const token = authHeader.replace('Bearer ', '');
  // JWTトークンの形式をチェック（header.payload.signature）
  return token.split('.').length === 3;
};

const reflections: Record<string, string | number>[] = [];
export const handlers = [
  // カテゴリ一覧取得（公開サイト・管理画面共用）
  http.get(`${API_BASE_URL}/categories`, () => {
    return HttpResponse.json(mockCategories);
  }),

  // 管理画面: カテゴリ作成
  http.post(`${API_BASE_URL}/admin/categories`, async ({ request }) => {
    if (!checkAuth(request)) {
      return HttpResponse.json({ message: 'Unauthorized' }, { status: 401 });
    }

    const body = (await request.json()) as {
      name: string;
      slug?: string;
      description?: string;
      sortOrder?: number;
    };

    const slug = body.slug?.trim() || slugifyCategoryName(body.name);

    if (mockCategories.some((c) => c.slug === slug)) {
      return HttpResponse.json(
        { message: 'category with this slug already exists' },
        { status: 409 }
      );
    }

    const now = new Date().toISOString();
    const newCategory: MockCategory = {
      id: `cat-${Date.now()}`,
      name: body.name,
      slug,
      description: body.description,
      sortOrder:
        body.sortOrder ??
        Math.max(0, ...mockCategories.map((c) => c.sortOrder)) + 1,
      createdAt: now,
      updatedAt: now,
    };
    mockCategories.push(newCategory);

    return HttpResponse.json(newCategory, { status: 201 });
  }),

  // 管理画面: カテゴリ更新
  http.put(
    `${API_BASE_URL}/admin/categories/:id`,
    async ({ request, params }) => {
      if (!checkAuth(request)) {
        return HttpResponse.json({ message: 'Unauthorized' }, { status: 401 });
      }

      const { id } = params;
      const idx = mockCategories.findIndex((c) => c.id === id);
      if (idx === -1) {
        return HttpResponse.json(
          { message: 'Category not found' },
          { status: 404 }
        );
      }

      const body = (await request.json()) as {
        name?: string;
        slug?: string;
        description?: string;
        sortOrder?: number;
      };

      mockCategories[idx] = {
        ...mockCategories[idx],
        ...body,
        updatedAt: new Date().toISOString(),
      };

      return HttpResponse.json(mockCategories[idx]);
    }
  ),

  // 管理画面: カテゴリ削除
  http.delete(`${API_BASE_URL}/admin/categories/:id`, ({ request, params }) => {
    if (!checkAuth(request)) {
      return HttpResponse.json({ message: 'Unauthorized' }, { status: 401 });
    }

    const { id } = params;
    const idx = mockCategories.findIndex((c) => c.id === id);
    if (idx === -1) {
      return HttpResponse.json(
        { message: 'Category not found' },
        { status: 404 }
      );
    }

    mockCategories.splice(idx, 1);
    return new HttpResponse(null, { status: 204 });
  }),

  // 管理画面: カテゴリ並び順一括更新（D&D は E2E ではカバーしないが
  // ハンドラを置かないと UI の楽観的更新が永続化に失敗してエラーバナーが
  // 出るため、無害なスタブを提供する）
  http.patch(`${API_BASE_URL}/admin/categories/sort`, async ({ request }) => {
    if (!checkAuth(request)) {
      return HttpResponse.json({ message: 'Unauthorized' }, { status: 401 });
    }
    const body = (await request.json()) as {
      orders: Array<{ id: string; sortOrder: number }>;
    };
    for (const order of body.orders) {
      const cat = mockCategories.find((c) => c.id === order.id);
      if (cat) cat.sortOrder = order.sortOrder;
    }
    return HttpResponse.json([...mockCategories]);
  }),

  // 記事一覧取得（公開サイト）- Happy Path Only
  http.get(`${API_BASE_URL}/posts`, ({ request }) => {
    const url = new URL(request.url);
    const category = url.searchParams.get('category');
    // 'q' パラメータをサポート（新API）、'tags'もフォールバックとしてサポート
    const searchQuery =
      url.searchParams.get('q') || url.searchParams.get('tags');
    const limit = Number(url.searchParams.get('limit')) || 10;
    const nextToken = url.searchParams.get('nextToken');

    let filteredPosts = [...mockPosts];

    // カテゴリフィルタリング
    if (category) {
      filteredPosts = filteredPosts.filter(
        (post) => post.category === category
      );
    }

    // 検索フィルタリング（タイトルまたはタグで検索）
    if (searchQuery) {
      const query = searchQuery.toLowerCase();
      filteredPosts = filteredPosts.filter(
        (post) =>
          post.title.toLowerCase().includes(query) ||
          post.tags?.some((tag) => tag.toLowerCase().includes(query))
      );
    }

    // 公開記事のみ
    filteredPosts = filteredPosts.filter(
      (post) => post.publishStatus === 'published'
    );

    // ページネーション
    let startIndex = 0;
    if (nextToken === 'mock-next-token') {
      startIndex = limit; // 次のページから開始
    }

    const paginatedPosts = filteredPosts.slice(startIndex, startIndex + limit);
    const hasMore = startIndex + limit < filteredPosts.length;

    // issue #683: unauthenticated list responses omit authorId (the raw
    // Cognito sub), matching Go's list handler (processResults with
    // includeAuthorID=false). contentMarkdown was already excluded here.
    return HttpResponse.json({
      items: paginatedPosts.map(toPublicPost), // Backend APIは "items" キーを返す
      count: paginatedPosts.length,
      nextToken: hasMore ? 'mock-next-token' : undefined,
    });
  }),

  // 記事詳細取得（公開サイト・slug指定 / PR7）
  // /posts/by-slug/:slug must be matched BEFORE /posts/:id so MSW doesn't
  // treat "by-slug" as a post id.
  http.get(`${API_BASE_URL}/posts/by-slug/:slug`, ({ params }) => {
    const { slug } = params;
    const post = mockPosts.find(
      (p) => p.slug === slug && p.publishStatus === 'published'
    );
    if (!post) {
      return HttpResponse.json({ message: 'Post not found' }, { status: 404 });
    }
    // issue #683: mirrors Go's get_by_slug, which always returns the public
    // DTO (no contentMarkdown/authorId) since this route is public-only.
    return HttpResponse.json(toPublicPost(post));
  }),

  // 記事詳細取得（公開サイト）
  http.get(`${API_BASE_URL}/posts/:id`, ({ params }) => {
    const { id } = params;
    const post = mockPosts.find((p) => p.id === id);

    if (!post) {
      return HttpResponse.json({ message: 'Post not found' }, { status: 404 });
    }

    if (post.publishStatus !== 'published') {
      return HttpResponse.json({ message: 'Post not found' }, { status: 404 });
    }

    // issue #683: mirrors Go's get_public, which always returns the public
    // DTO (no contentMarkdown/authorId) since this route is public-only.
    return HttpResponse.json(toPublicPost(post));
  }),

  // 管理画面: ログイン - Happy Path Only
  http.post('/auth/login', async ({ request }) => {
    const body = (await request.json()) as { email: string; password: string };

    if (body.password === 'testpassword') {
      if (body.email === 'totp@example.com')
        return HttpResponse.json({ step: 'code' });
      if (body.email === 'totp-setup@example.com')
        return HttpResponse.json({
          step: 'setup',
          sharedSecret: 'JBSWY3DPEHPK3PXP',
          setupUri: 'otpauth://totp/Test?secret=JBSWY3DPEHPK3PXP&issuer=Test',
        });
      if (body.email === 'new-password-totp@example.com')
        return HttpResponse.json({ step: 'password' });
    }

    // テスト用の認証情報をチェック（レート制限削除）
    if (
      body.email === 'admin@example.com' &&
      body.password === 'testpassword'
    ) {
      return HttpResponse.json({
        token: createMockJWT(), // 有効なJWT形式のトークンを返す
        user: {
          id: 'user-123',
          email: 'admin@example.com',
        },
      });
    }

    // ログイン失敗（シンプルなエラーレスポンス）
    return HttpResponse.json(
      { message: 'ログインに失敗しました' },
      { status: 401 }
    );
  }),

  // Test-only TOTP fixtures; these are never production authentication endpoints.
  http.post('/auth/confirm', async ({ request }) => {
    const body = (await request.json()) as {
      email: string;
      challenge: string;
      challengeResponse: string;
    };
    if (
      body.email === 'new-password-totp@example.com' &&
      body.challenge === 'password'
    ) {
      return HttpResponse.json({ step: 'code' });
    }
    if (
      [
        'totp@example.com',
        'totp-setup@example.com',
        'new-password-totp@example.com',
      ].includes(body.email) &&
      body.challenge === 'totp' &&
      body.challengeResponse === '123456'
    ) {
      return HttpResponse.json({ step: 'done' });
    }
    return HttpResponse.json({ message: 'Invalid code' }, { status: 401 });
  }),

  // 管理画面: ログアウト
  http.post(`${API_BASE_URL}/auth/logout`, () => {
    return HttpResponse.json({ message: 'Logged out successfully' });
  }),

  // 管理画面: トークン更新
  http.post(`${API_BASE_URL}/auth/refresh`, async ({ request }) => {
    const body = (await request.json()) as { refreshToken: string };

    if (body.refreshToken === 'mock-refresh-token') {
      return HttpResponse.json({
        accessToken: createMockJWT(), // 有効なJWT形式のトークンを返す
        idToken: createMockJWT(), // 有効なJWT形式のトークンを返す
        expiresIn: 3600,
      });
    }

    return HttpResponse.json(
      { message: 'Invalid refresh token' },
      { status: 401 }
    );
  }),

  // 管理画面: 記事一覧取得
  http.get(`${API_BASE_URL}/admin/posts`, ({ request }) => {
    // 認証チェック
    if (!checkAuth(request)) {
      return HttpResponse.json({ message: 'Unauthorized' }, { status: 401 });
    }

    const url = new URL(request.url);
    if (url.searchParams.get('view') === 'journey') {
      return HttpResponse.json({
        items: mockPosts
          .filter((p) => p.publishStatus === 'published')
          .map(({ id, title, createdAt, publishedAt, slug, excerpt }) => ({
            id,
            title,
            createdAt,
            publishedAt,
            slug,
            excerpt,
          })),
      });
    }
    const publishStatus = url.searchParams.get('publishStatus');
    const limit = Number(url.searchParams.get('limit')) || 10;

    let filteredPosts = [...mockPosts];

    // 公開ステータスフィルタリング
    if (publishStatus) {
      filteredPosts = filteredPosts.filter(
        (post) => post.publishStatus === publishStatus
      );
    }

    const paginatedPosts = filteredPosts.slice(0, limit);

    return HttpResponse.json({
      items: paginatedPosts, // Backend APIは "items" キーを返す
      count: paginatedPosts.length,
      nextToken: filteredPosts.length > limit ? 'mock-next-token' : undefined,
    });
  }),

  // 管理画面: 記事作成
  http.post(`${API_BASE_URL}/admin/posts`, async ({ request }) => {
    // 認証チェック
    if (!checkAuth(request)) {
      return HttpResponse.json({ message: 'Unauthorized' }, { status: 401 });
    }

    const body = (await request.json()) as {
      title: string;
      contentMarkdown: string;
      category: string;
      publishStatus: 'draft' | 'published';
      saveMode?: 'manual' | 'autosave';
      slug?: string;
      excerpt?: string;
      coverImageUrl?: string;
    };

    // PR6: slug uniqueness — match server-side semantics (409 on collision).
    if (body.slug && mockPosts.some((p) => p.slug === body.slug)) {
      return HttpResponse.json(
        { message: 'post with this slug already exists' },
        { status: 409 }
      );
    }

    const newPost = createMockPost({
      ...body,
      publishStatus:
        body.saveMode === 'autosave' ? 'draft' : body.publishStatus,
      version: 1,
    });
    mockPosts.unshift(newPost);

    return HttpResponse.json(
      {
        ...newPost,
        ...(body.saveMode !== 'autosave' && body.publishStatus === 'published'
          ? { siteBuild: createSiteBuildRequest() }
          : {}),
      },
      { status: 201 }
    );
  }),

  // 管理画面: 振り返りは記事と別に保持する
  http.get(`${API_BASE_URL}/admin/posts/_journey`, ({ request }) => {
    if (!checkAuth(request)) return new HttpResponse(null, { status: 401 });
    return HttpResponse.json({ entries: reflections });
  }),
  http.put(`${API_BASE_URL}/admin/posts/_journey`, async ({ request }) => {
    if (!checkAuth(request)) return new HttpResponse(null, { status: 401 });
    const { postId, note, stance, days } = (await request.json()) as {
      postId: string;
      note: string;
      stance: string;
      days: number;
    };
    const post = mockPosts.find(
      (p) => p.id === postId && p.publishStatus === 'published'
    );
    if (!post) return new HttpResponse(null, { status: 404 });
    if (reflections.some((r) => r.postId === postId && r.days === days))
      return new HttpResponse(null, { status: 409 });
    const entry = {
      postId,
      note,
      stance,
      days,
      title: post.title,
      publishedAt: post.publishedAt || post.createdAt,
      recordedAt: new Date().toISOString(),
    };
    reflections.push(entry);
    return HttpResponse.json(entry);
  }),

  http.get(`${API_BASE_URL}/admin/posts/:id`, ({ request, params }) => {
    // 認証チェック
    if (!checkAuth(request)) {
      return HttpResponse.json({ message: 'Unauthorized' }, { status: 401 });
    }

    const { id } = params;
    const post = mockPosts.find((p) => p.id === id);

    if (!post) {
      return HttpResponse.json({ message: 'Post not found' }, { status: 404 });
    }

    return HttpResponse.json(post);
  }),

  // 管理画面: 記事更新
  http.put(`${API_BASE_URL}/admin/posts/:id`, async ({ request, params }) => {
    // 認証チェック
    if (!checkAuth(request)) {
      return HttpResponse.json({ message: 'Unauthorized' }, { status: 401 });
    }

    const { id } = params;
    const body = (await request.json()) as {
      version?: number;
      title?: string;
      contentMarkdown?: string;
      category?: string;
      publishStatus?: 'draft' | 'published';
      saveMode?: 'manual' | 'autosave';
      slug?: string;
      excerpt?: string;
      coverImageUrl?: string;
    };

    const postIndex = mockPosts.findIndex((p) => p.id === id);

    if (postIndex === -1) {
      return HttpResponse.json({ message: 'Post not found' }, { status: 404 });
    }

    // PR6: slug uniqueness for update — only collide with *other* posts.
    if (
      body.slug !== undefined &&
      body.slug !== mockPosts[postIndex].slug &&
      mockPosts.some((p) => p.slug === body.slug && p.id !== id)
    ) {
      return HttpResponse.json(
        { message: 'post with this slug already exists' },
        { status: 409 }
      );
    }

    const wasPublished = mockPosts[postIndex].publishStatus === 'published';
    if (
      body.version !== mockPosts[postIndex].version ||
      (wasPublished && body.saveMode === 'autosave')
    ) {
      return HttpResponse.json(
        { message: 'post changed or requires manual save' },
        { status: 409 }
      );
    }
    const updatedPost = {
      ...mockPosts[postIndex],
      ...body,
      version: mockPosts[postIndex].version + 1,
      contentHtml:
        body.contentMarkdown === undefined
          ? mockPosts[postIndex].contentHtml
          : `<p>${body.contentMarkdown}</p>`,
      updatedAt: new Date().toISOString(),
    };

    if (
      body.publishStatus === 'published' &&
      mockPosts[postIndex].publishStatus === 'draft'
    ) {
      updatedPost.publishedAt = new Date().toISOString();
    }

    mockPosts[postIndex] = updatedPost;

    return HttpResponse.json({
      ...updatedPost,
      ...(body.saveMode !== 'autosave' &&
      (wasPublished || body.publishStatus === 'published')
        ? { siteBuild: createSiteBuildRequest() }
        : {}),
    });
  }),

  // 管理画面: ビルドステータス取得 (PR5b)
  // 公開直後のサイトリビルド進捗をバッジに表示するためのモック。
  // targetRevision ごとに開始から5秒未満は `in-progress`、以降は
  // `succeeded` を返す。Strict Modeの同時初回取得も同じ状態になる。
  http.get(`${API_BASE_URL}/admin/posts/:id/build-status`, ({ request }) => {
    if (!checkAuth(request)) {
      return HttpResponse.json({ message: 'Unauthorized' }, { status: 401 });
    }
    const targetRevision = new URL(request.url).searchParams.get(
      'targetRevision'
    );
    if (!targetRevision) {
      return HttpResponse.json({
        status: 'idle',
        desiredRevision: nextSiteBuildRevision - 1,
        deployedRevision: nextSiteBuildRevision - 1,
      });
    }
    siteBuildStartedAt[targetRevision] ??= Date.now();
    const revision = Number(targetRevision);
    const buildId = `mock-build-${targetRevision}`;
    const startTime = new Date().toISOString();
    if (Date.now() - siteBuildStartedAt[targetRevision] < 5_000) {
      return HttpResponse.json({
        buildId,
        status: 'in-progress',
        phase: 'BUILD',
        startTime,
        targetRevision: revision,
        desiredRevision: revision,
        deployedRevision: revision - 1,
      });
    }
    return HttpResponse.json({
      buildId,
      status: 'succeeded',
      phase: 'COMPLETED',
      startTime,
      endTime: new Date(Date.now() + 1000).toISOString(),
      targetRevision: revision,
      desiredRevision: revision,
      deployedRevision: revision,
    });
  }),

  // 管理画面: 記事削除
  http.delete(`${API_BASE_URL}/admin/posts/:id`, ({ request, params }) => {
    // 認証チェック
    if (!checkAuth(request)) {
      return HttpResponse.json({ message: 'Unauthorized' }, { status: 401 });
    }

    const { id } = params;
    const postIndex = mockPosts.findIndex((p) => p.id === id);

    if (postIndex === -1) {
      return HttpResponse.json({ message: 'Post not found' }, { status: 404 });
    }

    mockPosts.splice(postIndex, 1);

    return new HttpResponse(null, { status: 204 });
  }),

  // 管理画面: 画像アップロードURL取得
  http.post(`${API_BASE_URL}/admin/images/upload-url`, async ({ request }) => {
    // 認証チェック
    if (!checkAuth(request)) {
      return HttpResponse.json({ message: 'Unauthorized' }, { status: 401 });
    }

    const body = (await request.json()) as {
      fileName: string;
      contentType: string;
      fileSize?: number;
    };

    // E2E 失敗系テスト用: ファイル名 prefix で 500 を強制する。
    // (page.route は SW intercept を上書きできないため、MSW 側で発火する)
    if (body.fileName.startsWith('__force_500__')) {
      return HttpResponse.json(
        { message: 'forced internal server error (test fixture)' },
        { status: 500 }
      );
    }

    // MSW SW は cross-origin (amazonaws.com など) を intercept できないため、
    // E2E では同 origin の擬似 S3 パスを返す。実環境の挙動とは異なるが、
    // フロントエンド側の挙動 (フィールド + file を multipart/form-data で
    // POST する) は同等に検証できる。
    // 注: バックエンドは presigned POST (uploadUrl + fields) を返す
    // (posts.ts getUploadUrl / uploadImage 参照、issue #684)。
    return HttpResponse.json({
      uploadUrl: `${API_BASE_URL}/_mock_s3_post/${body.fileName}`,
      fields: {
        key: `mock/${body.fileName}`,
        policy: 'mock-policy',
        'x-amz-signature': 'mock-signature',
      },
      key: `mock/${body.fileName}`,
      url: `https://mock-cdn.cloudfront.net/images/${body.fileName}`,
    });
  }),

  // 管理画面: 同 origin S3 POST (presigned POST) スタブ。
  // multipart/form-data を受け取り、5MiB (MAX_UPLOAD_SIZE_BYTES) を超える
  // ファイルには実際の S3 content-length-range 違反と同様の 400
  // EntityTooLarge を返す (issue #684)。
  http.post(`${API_BASE_URL}/_mock_s3_post/:filename`, async ({ request }) => {
    const formData = await request.formData();
    const file = formData.get('file');
    const size = file instanceof Blob ? file.size : 0;

    if (size > MAX_UPLOAD_SIZE_BYTES) {
      return new HttpResponse(
        '<?xml version="1.0" encoding="UTF-8"?>\n' +
          '<Error><Code>EntityTooLarge</Code>' +
          '<Message>Your proposed upload exceeds the maximum allowed size</Message></Error>',
        { status: 400, headers: { 'Content-Type': 'application/xml' } }
      );
    }

    return new HttpResponse(null, { status: 204 });
  }),

  // 記事作成（認証必須）- `/api/posts` POST
  http.post(`${API_BASE_URL}/posts`, async ({ request }) => {
    // 認証チェック
    if (!checkAuth(request)) {
      return HttpResponse.json({ message: 'Unauthorized' }, { status: 401 });
    }

    const body = (await request.json()) as {
      title: string;
      content: string;
    };

    const newPost = createMockPost({
      title: body.title,
      contentMarkdown: body.content,
    });
    mockPosts.unshift(newPost);

    return HttpResponse.json(newPost, { status: 201 });
  }),

  // 記事更新（認証必須）- `/api/posts/:id` PUT
  http.put(`${API_BASE_URL}/posts/:id`, async ({ request, params }) => {
    // 認証チェック
    if (!checkAuth(request)) {
      return HttpResponse.json({ message: 'Unauthorized' }, { status: 401 });
    }

    const { id } = params;
    const postIndex = mockPosts.findIndex((p) => p.id === id);

    if (postIndex === -1) {
      return HttpResponse.json({ message: 'Post not found' }, { status: 404 });
    }

    const body = (await request.json()) as {
      title: string;
      content: string;
    };

    const updatedPost = {
      ...mockPosts[postIndex],
      title: body.title,
      contentMarkdown: body.content,
      updatedAt: new Date().toISOString(),
    };

    mockPosts[postIndex] = updatedPost;

    return HttpResponse.json(updatedPost);
  }),

  // 記事削除（認証必須）- `/api/posts/:id` DELETE
  http.delete(`${API_BASE_URL}/posts/:id`, ({ request, params }) => {
    // 認証チェック
    if (!checkAuth(request)) {
      return HttpResponse.json({ message: 'Unauthorized' }, { status: 401 });
    }

    const { id } = params;
    const postIndex = mockPosts.findIndex((p) => p.id === id);

    if (postIndex === -1) {
      return HttpResponse.json({ message: 'Post not found' }, { status: 404 });
    }

    mockPosts.splice(postIndex, 1);

    return new HttpResponse(null, { status: 204 });
  }),
];
