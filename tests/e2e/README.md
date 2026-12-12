# E2E Test Environment - 3-Layer Test Strategy

Playwrightを使用したE2Eテスト環境のドキュメント

## 概要

このE2Eテスト環境は、3層テスト戦略に基づいて設計されています。

### 3層テスト戦略

```
Layer 1: ローカルE2Eテスト
  → 管理画面: MSW モック（ブラウザ内）
  → 公開サイト: モックAPIに対してビルドした Astro SSG の成果物を
    `astro preview` で配信（記事データはビルド時に焼き込まれるため、
    ブラウザ内モックは使えない）
  → UIレンダリング・ナビゲーションの高速検証
  → CI/PR時に毎回実行（~1-2分）

Layer 2: APIコントラクトテスト（Go単体テスト）
  → Go Lambda関数のレスポンス構造がMSWモックと一致することを保証
  → Go単体テストとして高速実行（~10秒）
  → CIのGoテストジョブに組み込み

Layer 3: 実環境E2Eテスト（AWS Real Environment）
  → デプロイ済みdev環境に対してPlaywrightテスト実行
  → deploy.yml完了後のpost-deployジョブとして実行
  → ローカルからも `bun run test:e2e:aws` で手動実行可能
```

## テスト範囲

### Layer 1: MSW E2Eテスト（18 spec files, 40 tests）

R43「最小限 E2E（重要なユーザーフローのみ）」方針に従い、表示・バリデーション等の
詳細はユニット/統合テストでカバーし、E2E はクロスレイヤの主要フローのみを検証する。

#### 公開サイト（3 spec / 7 tests）

| Specファイル | テスト数 | カバー範囲 |
|------------|---------|----------|
| seed.spec.ts | 4 | **AI Agent (Generator/Healer) 用リファレンス**。home/article と意図的に重複しており、`fixtures` 経由インポート / Page Object パターン / 日本語コメント / AAA 構造などの規約を模範的に示す |
| home.spec.ts | 2 | 記事一覧表示、記事詳細へのナビゲーション |
| article.spec.ts | 1 | 記事詳細の表示（タイトル / 本文）。Astro slug routing も実遷移経由で暗黙にカバー |

#### 管理画面（15 spec / 33 tests）

| Specファイル | テスト数 | カバー範囲 |
|------------|---------|----------|
| admin-auth.spec.ts | 2 | ログイン成功/失敗 |
| admin-unauthorized-access.spec.ts | 1 | 未認証アクセスリダイレクト |
| admin-crud.spec.ts | 3 | 記事 CRUD 統合フロー（作成・編集・削除） |
| admin-categories.spec.ts | 4 | カテゴリ CRUD（一覧・作成・編集・削除）。並べ替え D&D は単体テスト側でカバー |
| admin-tiptap-basic.spec.ts | 4 | エディタ初期化、Markdown 入力、整形、タブキー |
| admin-image-paste.spec.ts | 1 | クリップボード貼り付けでの画像挿入 |
| admin-image-drag.spec.ts | 1 | ドラッグ&ドロップでの画像挿入 |
| admin-image-toolbar.spec.ts | 1 | 画像ツールバー操作 |
| admin-image-fail.spec.ts | 2 | 画像アップロード失敗時のエラー / バリデーション |
| admin-metadata-sidebar.spec.ts | 4 | slug 自動生成、excerpt カウンタ、cover image (PR6) |
| admin-preview-parity.spec.ts | 1 | エディタプレビューと公開ページの Markdown 描画一致 |
| admin-autosave.spec.ts | 3 | オートセーブの発火とインジケータ |
| admin-unsaved-guard.spec.ts | 3 | 未保存変更ガード（beforeunload / キャンセル） |
| admin-publish-flow.spec.ts | 2 | 公開時のビルドステータスバッジ表示遷移 (PR5b) |
| admin-slug-conflict.spec.ts | 1 | slug 重複時の 409 エラー表示 |

### Layer 2: APIコントラクトテスト

`go-functions/tests/contract/` に配置。Go `go test` で実行。

| テスト | カバー範囲 |
|-------|----------|
| TestPostsListContract | 記事一覧レスポンス構造 |
| TestPostCreateContract | 記事作成レスポンス構造 |
| TestPostUpdateContract | 記事更新レスポンス構造 |
| TestPostDeleteContract | 記事削除レスポンス（204 No Content） |
| TestAuthLoginContract | ログインレスポンス構造 |
| TestCategoriesListContract | カテゴリ一覧レスポンス構造 |
| TestImageUploadURLContract | 画像アップロードURLレスポンス構造 |
| TestErrorResponseContract | エラーレスポンス構造 |

### Layer 3: 実環境E2Eテスト

MSW E2Eテストと同じspecファイルを使用し、`playwright.aws.config.ts` でconfig切り替え。

## アーキテクチャ

```
E2E Test Environment
├── tests/e2e/
│   ├── specs/              # テストスペック（18 ファイル / 40 テスト）
│   │   ├── seed.spec.ts    # AI Agent (Generator/Healer) 用リファレンス
│   │   ├── home.spec.ts    # 公開: 記事一覧、ナビゲーション
│   │   ├── article.spec.ts # 公開: 記事詳細
│   │   ├── admin-auth.spec.ts                # 管理: ログイン
│   │   ├── admin-unauthorized-access.spec.ts # 管理: セキュリティリダイレクト
│   │   ├── admin-crud.spec.ts                # 管理: 記事 CRUD
│   │   ├── admin-categories.spec.ts          # 管理: カテゴリ CRUD
│   │   ├── admin-tiptap-basic.spec.ts        # 管理: エディタ基本
│   │   ├── admin-image-*.spec.ts             # 管理: 画像 paste/drag/toolbar/fail
│   │   ├── admin-metadata-sidebar.spec.ts    # 管理: メタデータサイドバー (PR6)
│   │   ├── admin-preview-parity.spec.ts      # 管理: プレビュー一致
│   │   ├── admin-autosave.spec.ts            # 管理: オートセーブ (PR5a)
│   │   ├── admin-unsaved-guard.spec.ts       # 管理: 未保存ガード (PR5a)
│   │   ├── admin-publish-flow.spec.ts        # 管理: ビルドステータス (PR5b)
│   │   └── admin-slug-conflict.spec.ts       # 管理: slug 409
│   ├── pages/              # ページオブジェクト
│   ├── fixtures/           # カスタムフィクスチャ
│   ├── mocks/              # MSWモックハンドラー（ハッピーパスのみ）
│   │   ├── handlers.ts     # APIモックハンドラー
│   │   └── mockData.ts     # テストデータ（記事 / カテゴリ）
│   ├── utils/              # テストヘルパー
│   ├── global-setup.ts     # グローバルセットアップ（MSW/AWS環境対応）
│   └── global-teardown.ts  # グローバルティアダウン（実環境: 認証済み admin 一覧の読み取り検査。削除しない）
├── playwright.config.ts       # 公開サイトテスト設定（astro preview で dist を配信）
├── playwright.admin.config.ts # 管理画面MSWテスト設定
└── playwright.aws.config.ts   # 実環境テスト設定（Basic認証対応）
```

## テスト実行コマンド

### Layer 1: MSW E2Eテスト

```bash
# 公開サイトテスト
bun run test:e2e

# 管理画面テスト
bun run test:e2e:admin

# 全テスト
bun run test:e2e:all
```

### Layer 2: APIコントラクトテスト

```bash
cd go-functions && go test ./tests/contract/ -v
```

### Layer 3: 実環境E2Eテスト

```bash
# 全実環境テスト
BASE_URL=https://your-dev-site.com bun run test:e2e:aws

# 公開サイトのみ
BASE_URL=https://your-dev-site.com bun run test:e2e:aws:public

# 管理画面のみ
BASE_URL=https://your-dev-site.com bun run test:e2e:aws:admin
```

### UIモード・デバッグ

```bash
bun run test:e2e:ui           # UIモード
bun run test:e2e:headed       # ブラウザ表示
bun run test:e2e:debug        # デバッグモード
bun run test:e2e:admin:ui     # 管理画面UIモード
```

## テストデータ管理

### [E2E-TEST] prefix規約

検証のために実環境へ作るデータは `[E2E-TEST]` prefix を付け、slug なしの下書きに留めます
(公開や slug はサイト再ビルドを起動する)。`playwright.aws.config.ts` が実環境で流す spec
(home / article / admin-auth) はデータを作りません。

- 作成例: `[E2E-TEST] New Test Article`
- `global-teardown.ts` は読み取りのみの検査で、データを削除しない
  - 実 AWS 環境では admin SPA に実 UI でログイン (Amplify SRP → Cognito) し、SPA が
    sessionStorage に置いた ID トークンと、DEV の CloudFront がログイン時に発行する
    `__Host-dev-access` Cookie で admin API (`GET /admin/posts`、下書き・公開済み) を呼ぶ。
    DEV は `/api/*` にも Basic か この Cookie を要求するため、Bearer だけでは 401 になる
  - トークンと Cookie はメモリ内だけで扱い、admin と同一オリジンにだけ送る
    (別オリジンの `VITE_API_BASE_URL` は拒否、リダイレクトは追わない)。ログに値を出さない
  - `TEST_ADMIN_EMAIL` / `TEST_ADMIN_PASSWORD` が未設定 (公開側だけの実行) なら検査を skip。
    設定済みでログイン失敗・Cookie 未発行・一覧の 401 / 3xx / 想定外の応答のいずれかなら
    throw し、Playwright が非ゼロで終了する (デプロイ後ジョブが失敗する)
  - 残っている `[E2E-TEST]` 記事は件数だけ表示する。削除は下記 CLI で明示的に行う
- 手動クリーンアップ: `bun run cleanup:test-data` (`tests/e2e/cleanup-test-data.ts`)
  - `global-teardown.ts` と同じログイン・API クライアント (`utils/adminAuth.ts`) を使い、
    `[E2E-TEST]` prefix の記事・カテゴリだけを `cleanupE2ETestData` で削除する CLI。
    記事・カテゴリの両方を API 経由で削除するので、公開記事削除時のサイト再ビルドと
    S3 画像掃除も動く (Issue #737 — 旧 `scripts/cleanup-test-data.js` は DynamoDB を
    直接叩いていたためこれらが起きなかった)
  - **DEV 専用ガード**: `CLEANUP_TARGET_ENV=dev` を明示的に設定しない限り拒否する
    (未設定・`dev` 以外はすべて拒否)。加えて対象 URL のホスト名が prd の配信ホスト
    (`boneofmyfallacy.net` / `www.boneofmyfallacy.net`、prd CDN の `domain_names`) の場合は
    `CLEANUP_TARGET_ENV=dev` を設定していても拒否する。DEV の `dev.boneofmyfallacy.net` は
    拒否対象ではない (サフィックス一致ではなくホスト名の完全一致)。
    どちらのチェックもネットワーク呼び出しの前に行う
  - 必要な環境変数は AWS E2E / `global-teardown.ts` と共通:
    `BASE_URL` (または `ADMIN_BASE_URL`), `TEST_ADMIN_EMAIL`, `TEST_ADMIN_PASSWORD`、
    DEV の Basic 認証を使う場合は `DEV_BASIC_AUTH_USERNAME` / `DEV_BASIC_AUTH_PASSWORD`
  - 記事・カテゴリの一覧取得または認証に失敗した場合は何も削除せずに終了コード 1。
    個別の削除失敗 (部分失敗) も終了コード 1 で、失敗した ID を表示する
  - 削除せず対象の記事・カテゴリ名を表示するだけなら `bun run cleanup:test-data -- --dry-run`。
    実行前に必ず dry-run の一覧を確認し、自分が作ったデータだけであることを確かめる
  - 例:
    ```bash
    export CLEANUP_TARGET_ENV=dev
    export BASE_URL=$(aws ssm get-parameter --name /serverless-blog/dev/cdn/public-url --query Parameter.Value --output text)
    export TEST_ADMIN_EMAIL=$(aws ssm get-parameter --name /serverless-blog/dev/e2e/admin-email --with-decryption --query Parameter.Value --output text)
    export TEST_ADMIN_PASSWORD=$(aws ssm get-parameter --name /serverless-blog/dev/e2e/admin-password --with-decryption --query Parameter.Value --output text)
    export DEV_BASIC_AUTH_USERNAME=$(aws ssm get-parameter --name /serverless-blog/dev/basic-auth/username --with-decryption --query Parameter.Value --output text)
    export DEV_BASIC_AUTH_PASSWORD=$(aws ssm get-parameter --name /serverless-blog/dev/basic-auth/password --with-decryption --query Parameter.Value --output text)
    bun run cleanup:test-data -- --dry-run   # まず対象を確認
    bun run cleanup:test-data                # 実際に削除
    ```

### MSW環境

MSW環境では `resetMockPosts()` でインメモリデータをリセット。各テストの `beforeEach` でリセットされます。

## 環境変数

| 変数 | 用途 | デフォルト |
|-----|------|---------|
| `BASE_URL` | テスト対象のベースURL | `http://localhost:3000` |
| `ADMIN_BASE_URL` | 管理画面のベースURL | `http://localhost:3001` |
| `VITE_ENABLE_MSW_MOCK` | MSWモック有効化 | `true` |
| `DEV_BASIC_AUTH_USERNAME` | DEV環境Basic認証ユーザー名 | (未設定) |
| `DEV_BASIC_AUTH_PASSWORD` | DEV環境Basic認証パスワード | (未設定) |
| `TEST_ADMIN_EMAIL` | テスト用管理者メール | `admin@example.com` |
| `TEST_ADMIN_PASSWORD` | テスト用管理者パスワード | `testpassword` |
| `HEADLESS` | ヘッドレスモード制御 | `true` |

### 実 AWS 環境の管理者認証情報

MSW 環境のデフォルト値 (`admin@example.com` / `testpassword`) は実 Cognito には
存在しない。DEV 環境用のテストユーザーは `terraform/modules/auth`
(`create_e2e_test_user`) が作成し、パスワードは `random_password` で生成されて
SSM SecureString に格納される。CI (`deploy.yml` の post-deploy E2E) はそこから
読み出して `TEST_ADMIN_EMAIL` / `TEST_ADMIN_PASSWORD` に渡す。

| パラメータ | 内容 |
|-----|------|
| `/serverless-blog/dev/e2e/admin-email` | テストユーザーのメール (= ユーザー名) |
| `/serverless-blog/dev/e2e/admin-password` | 同パスワード |

平文はリポジトリにもワークフローログにも現れない。手元で実環境に対して実行する
場合は同じパラメータを読んで環境変数に設定する:

```bash
export TEST_ADMIN_EMAIL=$(aws ssm get-parameter --name /serverless-blog/dev/e2e/admin-email --with-decryption --query Parameter.Value --output text)
export TEST_ADMIN_PASSWORD=$(aws ssm get-parameter --name /serverless-blog/dev/e2e/admin-password --with-decryption --query Parameter.Value --output text)
```

未設定の場合、ログインを要するテストは失敗ではなく skip される。

## CI/CD統合

### PR時（ci-secure.yml）

```
Job 6: e2e-public-tests → 公開サイト全 spec (3 / 7 tests)
        ※ モックAPIに対して Astro をビルドしてから実行する
Job 7: e2e-admin-tests  → 管理画面の admin-*.spec.ts 全件 (15 spec / 33 tests)
APIコントラクトテスト（Layer 2）→ GoテストCIジョブに自動組み込み
```

> コミット deee4d8 は Tiptap エディタ起動のレースによる flakiness を理由に
> 9 spec を PR CI から除外し、「post-deploy の AWS E2E で全件回す」としていたが、
> その代替経路は実在しなかった（Issue #520）。現在はレースが解消しており、
> CI と同じ並列度・retry 無しで 5 回連続 33 passed（各 26 秒）を確認したうえで
> 全件を PR でゲートしている。

### デプロイ後（deploy.yml）

```
post-deploy-e2e-dev
  ├─ Public  → home / article spec（実環境）
  └─ Admin   → admin-auth spec のみ（実環境の smoke）
```

実環境に対して流すのは「デプロイされたものが動くか」の確認に絞っている
（admin SPA が `/admin` 配下で配信され、実 Cognito で認証でき、API に到達できる）。
エディタ・画像・autosave といった UI の振る舞いは、データが決定的で速い MSW 環境の
方が適した層であり、PR CI 側で全 spec がゲートされているため実環境では二重に持たない。

デプロイ後検証は読み取りのみで、`global-teardown.ts` は認証済み admin 一覧の取得を検査するだけ
(失敗すると Admin ステップが非ゼロで落ちる)。`[E2E-TEST]` データは削除しない。
掃除は `bun run cleanup:test-data` で明示的に行う (DEV 専用ガード・`--dry-run` は上記「テストデータ管理」参照)。

#### 実環境に接続しないローカル再現

DEV の CloudFront ゲート (Basic または `__Host-dev-access` Cookie) を模したローカル Bun
サーバーと架空の値で、teardown / CLI の認証経路を確かめられる。実環境・実認証情報は不要。

```bash
bun test tests/config/e2e-admin-auth.test.ts \
  tests/config/e2e-global-teardown.test.ts \
  tests/config/e2e-cleanup.test.ts \
  tests/config/e2e-aws-cleanup.test.ts \
  tests/config/cleanup-test-data-runner.test.ts
```

- `e2e-admin-auth.test.ts`: 実 Playwright APIRequestContext で、Bearer だけなら 401、
  Cookie 付きなら成功、別オリジンへのリダイレクト・送信で Bearer/Cookie が渡らないこと
- `e2e-global-teardown.test.ts`: 成功時に削除しないこと、401・ログイン失敗で throw すること、
  認証情報なしで skip すること
- `e2e-aws-cleanup.test.ts` / `cleanup-test-data-runner.test.ts`: 一覧取得失敗時に DELETE を
  発行しないこと、部分失敗が呼び出し側に返ること

## トラブルシューティング

### テストが失敗する場合

1. **スクリーンショットを確認**: `test-results/` に保存
2. **トレースを確認**: `playwright-report/` のHTMLレポート
3. **デバッグモード**: `bun run test:e2e:debug`

### 実環境テストの認証エラー

Basic認証の環境変数が正しく設定されているか確認:

```bash
export DEV_BASIC_AUTH_USERNAME=your-username
export DEV_BASIC_AUTH_PASSWORD=your-password
```

## パフォーマンス目標

| Layer | 実行時間 | 実行タイミング |
|-------|---------|-------------|
| Layer 1 (MSW E2E) | ~1-2分 | PR毎 |
| Layer 2 (Contract) | ~10秒 | PR毎（Goジョブ内） |
| Layer 3 (AWS E2E) | ~3-5分 | デプロイ後 |


## AI Agents ワークフロー

Playwright v1.56+ の AI Test Agents を活用し、テストの作成・修復をAI駆動で効率化します。

### 3つのAI活用レイヤー

```
Layer A: テスト計画の自動生成（Planner Agent）
  → アプリをブラウザで探索しMarkdown形式のテスト計画を生成
  → 新機能追加時にClaude Codeから呼び出し

Layer B: テストコードの自動生成（Generator Agent）
  → テスト計画からPlaywright specファイルを自動生成
  → セレクタをライブアプリに対して検証しながら生成
  → 既存のPage Object・フィクスチャを活用するよう制約

Layer C: テストの自動修復（Healer Agent）
  → テスト失敗時にトレース解析→自動パッチ
  → 修復不能な場合はtest.fixme()でマーク（無限ループ防止）
```

### Agent定義ファイル

| ファイル | 役割 |
|---------|------|
| `.claude/agents/playwright-test-planner.md` | テスト計画の自動生成 |
| `.claude/agents/playwright-test-generator.md` | テストコードの自動生成 |
| `.claude/agents/playwright-test-healer.md` | テスト失敗の自動修復 |

### リファレンステスト（seed.spec.ts）

`tests/e2e/specs/seed.spec.ts` はAI Agentがテスト生成・修復時に参照するリファレンスです。
プロジェクト固有の規約を模範的に示します：

- `import { test, expect } from '../fixtures'` パターン
- Page Objectの`navigate()` → アクション → `expect` のAAA構造
- 日本語コメント
- MSWモック環境での動作前提

### 使用方法

#### テスト計画の生成（Planner）

Claude Codeで `/playwright-test-planner` を呼び出し、対象ページのURLを指定：
```
/playwright-test-planner https://localhost:3000
```

#### テストコードの生成（Generator）

テスト計画を元に `/playwright-test-generator` を呼び出し：
```
/playwright-test-generator
```

#### テストの自動修復（Healer）

テスト失敗時に `/playwright-test-healer` を呼び出し、自動修復を実行：
```
# テストを実行して失敗結果を保存
bun run test:e2e:heal

# Healer Agentで自動修復
/playwright-test-healer
```

### MCP Server設定

Playwright Test MCP Serverが `.mcp.json` に設定されています：
```json
{
  "playwright-test": {
    "command": "npx",
    "args": ["playwright", "run-test-mcp-server"]
  }
}
```

このサーバーは以下のツールを提供：
- `test_run` / `test_list` / `test_debug`: テスト実行・一覧・デバッグ
- `browser_*`: ブラウザ操作（navigate, click, snapshot等）
- `planner_setup_page` / `generator_setup_page`: Agent専用セットアップ
- `generator_write_test` / `generator_read_log`: テスト生成支援
