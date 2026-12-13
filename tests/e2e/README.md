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
# 公開サイト (chromium プロジェクト。package.json の test:e2e:aws は --project=chromium 固定)
BASE_URL=https://your-dev-site.com bun run test:e2e:aws

# 公開サイトの spec を明示する版
BASE_URL=https://your-dev-site.com bun run test:e2e:aws:public

# 管理画面 (admin-chromium: admin-auth のログインと、teardown の認証済み一覧検査)
BASE_URL=https://your-dev-site.com bun run test:e2e:aws:admin
```

実環境用設定 (`playwright.aws.config.ts`) の出力と送信先:

- **保存物**: 標準の html / json / junit レポーターと trace・video・screenshot を使わない。
  結果は端末とサマリー JSON (テスト名・状態・所要時間・伏せたエラーのみ、
  `tests/e2e/utils/safeReporter.ts`) だけ。サマリーの既定の出力先は
  `playwright-report-aws/summary.json` で、`E2E_SAFE_SUMMARY_FILE` で実行ごとに変えられる。
  レポーターは開始時にそのファイルを消し、onBegin で `status: "running"` を書き、終了時に
  最終結果へ置き換える (開始前に失敗した実行はファイル無し、中断した実行は running のまま)。
  エラー文は既知の資格情報と Bearer/Basic/Cookie の形を伏せてから 2000 文字に切り詰める。
  失敗したテストごとに Playwright が書く `error-context.md` (入力欄の値を含むページ
  スナップショット) は `PLAYWRIGHT_NO_COPY_PROMPT=1` で止め、一時出力先 `test-results/aws/`
  は実行後にレポーターが削除する。`--reporter` で別のレポーターに差し替えた実行や、
  デバッグ用に trace を有効にした実行は、この保証の対象外。
- **設定の読み込み**: `BASE_URL` / `ADMIN_BASE_URL` が http(s) の URL として解析できなければ、
  設定の読み込み時 (レポーターの生成前、`--list` を含む) に固定文言
  (`... is not a valid http(s) URL (value not shown)`) で止める。入力値・元の例外
  (`ERR_INVALID_URL` の input 欄・cause) は端末に出さない。
- **接続確認 (global-setup)**: ブラウザを使わず、公開側 baseURL のオリジン直下へ GET を 1 回
  だけ送る。リダイレクトは追わず、Basic はそのオリジンに限定した `httpCredentials` で渡す。
  出力は HTTP 状態だけ (URL・元の例外は出さない)。失敗してもテストは止めない。
- **Basic 認証**: 各プロジェクトも、対象オリジンに限定した `httpCredentials` で渡す
  (401 チャレンジにだけ応答する)。`extraHTTPHeaders` は使わない。
- **ブラウザの送信先の境界 (`utils/devAuth.ts`)**: 実環境 (`VITE_ENABLE_MSW_MOCK=false`) では、
  公開 spec (home / article) はページを作る前に、admin のログイン (spec と global-teardown) は
  最初の遷移より前に、コンテキストへ境界を設定する (= 最初のリクエストから対象)。
  DEV ゲート Cookie はホスト限定でポートもスキームも区別しないため、同じホストの別ポート・
  別スキームへのリクエストにもブラウザが付ける。これを送信前に止める。

  | 送信先 | admin | 公開側 |
  |---|---|---|
  | 基準と同じオリジン | Node 側から自動追従なしで送る | 同左 |
  | 同じホスト名の別オリジン (別ポート・別スキーム) | 送信前に中止 | 送信前に中止 |
  | https の `*.amazonaws.com` (Cognito・画像バケット) | ブラウザにそのまま送らせる | Node 側から送る |
  | その他のホスト | 送信前に中止 | Node 側から送る (ゲート Cookie・Authorization を付けない。転送先も確かめる) |

  - 3xx はブラウザへ渡さない (渡すと次のリクエストが route を通らない)。画面遷移は転送先を
    確かめてからクライアント側の遷移に置き換え、画像などのサブリソースは転送先を 1 段ずつ
    確かめて Node 側で追う。許可範囲外への転送は送信前に中止する
  - 転送で元のリクエストと異なるオリジンへ進む段では、元の送信先向けの Cookie・Authorization・
    Proxy-Authorization を引き継がない (同一オリジンの画像が 302 / 307 / 多段で別ホストへ
    転送されても、別ホストにゲート Cookie は届かない)。送信先向けの Cookie だけがコンテキストの
    Cookie ストアから付き、元のオリジンへ戻る段は同一オリジンの認証で通る
  - admin の fetch / XHR (管理 API 呼び出し) が 3xx を返したら、転送先へ 1 回も送らずに中止する
    (ログインページの 200 を API の成功に見せない。転送先へ Bearer を届けない)。画像などの
    同一オリジン内の転送は従来どおり追う
  - 中止したリクエストが 1 件でもあればテストを失敗させる。admin はメール・パスワードを入力
    せずに止め、入力と送信の直前にもページが admin オリジン上にあることを確かめる。公開側は
    テスト終了時に固定文言 (`... same host on another port or scheme ...`) で失敗する
  - 公開ページの通常の読み込み (同一オリジン・別ホストの画像、許可範囲内の転送) は維持する
  - Service Worker は route を迂回するので、両プロジェクトとも `serviceWorkers: 'block'`
  - WebSocket は route の対象外 (公開サイト・admin SPA とも使わない)
  - MSW のローカル実行ではこの境界を設定しない
- **admin spec の API 確認**: ログイン成功テストは、画面遷移に加えて、ログインしたブラウザ
  自身 (DEV ゲート Cookie + sessionStorage の Bearer) から
  `GET /admin/posts?publishStatus=draft&limit=1` を 1 回呼ぶ (`utils/adminAuth.ts` の
  `checkAdminListFromBrowser`)。`clearCredentials` は DEV ゲート Cookie を残す
  (消すと画面の API 呼び出しが 401 になる)。

  | 判定 | 画面 (admin spec、1 回) | 後処理 (global-teardown、独立ログイン) |
  |---|---|---|
  | 成功の条件 | 転送なしの HTTP 200、本文が JSON、`items` が配列 | 同左 + 各記事の ID・タイトル、下書き・公開済みの全ページ |
  | 3xx | 転送先へ送らずに失敗 (境界が中止し、種別 `apiRedirect` で報告) | 追わずに失敗 |
  | 401・HTML・`items` の無い JSON・不正な JSON | 失敗 | 失敗 |
  | 失敗時の出力 | 固定文言と HTTP 状態の数値だけ (本文・ヘッダー・トークンは出さない) | 段階・パス・HTTP 状態だけ |

  画面と後処理は別々に判定する: 画面だけ異常なら admin spec が失敗し、後処理だけ異常なら
  spec は成功しても teardown が失敗する。どちらでも Playwright は非ゼロで終了する。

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
- `global-teardown.ts` は読み取りのみの検査で、データを削除しない (DELETE は送信前に拒否する
  読み取り専用クライアントを使う)
  - 実 AWS 環境では admin SPA に実 UI でログイン (Amplify SRP → Cognito) し、SPA が
    sessionStorage に置いた ID トークンと、DEV の CloudFront がログイン時に発行する
    `__Host-dev-access` Cookie で admin API (`GET /admin/posts`、下書き・公開済みの全ページ) を呼ぶ。
    DEV は `/api/*` にも Basic か この Cookie を要求するため、Bearer だけでは 401 になる
  - 入力・トークン・Cookie は admin と同じオリジン (scheme・ホスト・ポート) にだけ渡す。
    ログイン用ブラウザには上記「admin のブラウザ」の境界を設定し、中止したリクエストがあれば
    入力前・トークン取得前に止める。トークン取得前にも admin オリジン上のダッシュボードに
    いることを確かめる。API は各リクエストの送信前に admin オリジンと API パスを確かめ、
    リダイレクトは追わない
  - 失敗時のエラーは段階・パス・HTTP 状態だけにし、Bearer・Cookie・入力値を含みうる元の例外は
    出さない (`tests/e2e/utils/safeErrors.ts`)
  - いつ検査するか:
    「実行したプロジェクト」は、Playwright が実際にテストを割り当てたプロジェクト
    (`safeReporter` が onBegin で記録)。`--project` の複数指定・ワイルドカード・大文字小文字の
    違い・ファイル指定による絞り込みは Playwright 自身の解決結果に従う。

    | 条件 | 動作 |
    |---|---|
    | `E2E_ADMIN_API_CHECK=required` (deploy.yml の Admin ステップ) | 実行したプロジェクトに関係なく必ず検査する。認証情報が欠けていれば admin-auth のログイン成功テストと teardown が失敗 (非ゼロ)。公開側だけの実行に付けた場合も検査する |
    | required なし、admin-chromium にテストが割り当てられなかった (公開側だけ) | 検査しない (管理者の認証情報があっても admin API に触れない) |
    | required なし、admin-chromium を実行、`TEST_ADMIN_EMAIL` / `TEST_ADMIN_PASSWORD` の片方でも未設定 | skip (終了 0。手元での実行用) |
    | required なし、実行したプロジェクトが分からない (`--reporter` で安全なレポーターを差し替えた等) | 検査を飛ばして成功させず、失敗 (非ゼロ) |
    | ログイン失敗・境界外への送信を中止・Cookie 未発行・一覧の 401 / 3xx / 通信切断 / 形式不正 | throw し Playwright が非ゼロで終了 |
  - 残っている `[E2E-TEST]` 記事は件数だけ表示する。削除は下記 CLI で明示的に行う
- 明示的な掃除: `bun run cleanup:test-data` (`tests/e2e/cleanup-test-data.ts`)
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
    どちらのチェックもネットワーク呼び出しの前に行う。任意のホストが DEV であることまでは
    保証しないので、対象 URL は自分で確かめる
  - 必要な環境変数は AWS E2E / `global-teardown.ts` と共通:
    `BASE_URL` (または `ADMIN_BASE_URL`), `TEST_ADMIN_EMAIL`, `TEST_ADMIN_PASSWORD`、
    DEV の Basic 認証を使う場合は `DEV_BASIC_AUTH_USERNAME` / `DEV_BASIC_AUTH_PASSWORD`。
    シェルに残っている `ADMIN_BASE_URL` / `VITE_API_BASE_URL` は対象を上書きするので、
    意図しない値なら `unset` する (`VITE_API_BASE_URL` は admin と同一オリジンのみ許可)
  - 削除の条件と失敗時の動作 (dry-run・live 共通の一覧部分を含む):
    | 状況 | DELETE | 終了コード |
    |---|---|---|
    | 記事 (下書き・公開済みの全ページ) とカテゴリの一覧を取得・検証できた | 対象だけ送る | 下記 |
    | 一覧の取得失敗・認証失敗・通信切断・形式不正 (ID・タイトル/名前の欠落や不正、ページトークンの循環、50 ページ超) | 0 件 | 1 |
    | すべて 204 No Content | — | 0 |
    | 200 を含む 204 以外の応答 (拒否・誤応答) | 確定失敗として記録し続行 | 1 |
    | 送信後に通信が切れた (結果不明) | その 1 件を「結果不明」、残りを「未実行」として中止 (自動再試行しない) | 1 |
  - 結果不明・未実行が出たら、再実行の前に dry-run で現在の対象を取り直して確かめる
  - 端末の対象表示はオリジン (`target origin: https://...`) だけで、既知の資格情報を伏せてから出す。
    URL のパス・クエリは出さない
  - 例: 環境変数の設定 (DEV アカウントであることを先に確かめる)
    ```bash
    aws sts get-caller-identity --query Account --output text   # DEV アカウントか確認
    unset ADMIN_BASE_URL VITE_API_BASE_URL                       # 意図しない上書きを外す
    export CLEANUP_TARGET_ENV=dev
    export BASE_URL=$(aws ssm get-parameter --name /serverless-blog/dev/cdn/public-url --query Parameter.Value --output text)
    export TEST_ADMIN_EMAIL=$(aws ssm get-parameter --name /serverless-blog/dev/e2e/admin-email --with-decryption --query Parameter.Value --output text)
    export TEST_ADMIN_PASSWORD=$(aws ssm get-parameter --name /serverless-blog/dev/e2e/admin-password --with-decryption --query Parameter.Value --output text)
    export DEV_BASIC_AUTH_USERNAME=$(aws ssm get-parameter --name /serverless-blog/dev/basic-auth/username --with-decryption --query Parameter.Value --output text)
    export DEV_BASIC_AUTH_PASSWORD=$(aws ssm get-parameter --name /serverless-blog/dev/basic-auth/password --with-decryption --query Parameter.Value --output text)
    echo "$BASE_URL"                                             # 解決後の URL を確認
    ```
  - 例: まず削除せずに対象を確認する
    ```bash
    bun run cleanup:test-data -- --dry-run
    ```
    終了コード 0 で、表示された記事・カテゴリがすべて自分が検証のために作ったものだと
    確かめるまで、次のブロックを実行しない。他の人が検証中のデータが含まれていたら実行しない
  - 例: 確認後に、別のコマンドとして削除を実行する
    ```bash
    bun run cleanup:test-data
    ```
    live は実行時に一覧を取り直すので、dry-run の後に増えたデータも対象になりうる
    (dry-run の結果で対象を固定するものではない)。実行後は dry-run をもう一度流すか、
    admin 画面の一覧など別の経路で残りがないことを確かめる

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
SSM SecureString に格納される。CI (`deploy.yml` の post-deploy E2E) は
`DEV_E2E_ADMIN_SIGN_IN: 'enabled'` のときだけそこから読み出して
`TEST_ADMIN_EMAIL` / `TEST_ADMIN_PASSWORD` に渡す。`'disabled'` (サインイン無効を
維持している間) は読み出さない (下記「デプロイ後（deploy.yml）」参照)。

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

未設定の場合、ログインを要するテストは失敗ではなく skip される。ただし
`E2E_ADMIN_API_CHECK=required` (deploy.yml の Admin ステップが設定) のときは skip せず失敗する。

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
  ├─ Verify  → DEV_E2E_ADMIN_SIGN_IN=disabled のとき: E2E 管理者が Enabled=false であることを確認
  └─ Admin   → DEV_E2E_ADMIN_SIGN_IN=enabled のときだけ: admin-auth spec（実環境の smoke）
```

`DEV_E2E_ADMIN_SIGN_IN` (deploy.yml の workflow env) は `terraform/environments/dev/main.tf` の
`e2e_test_user_enabled` と一致させる。`disabled` の間は管理者の資格情報を読まず、Admin ステップと
そのサマリーのアップロードは実行しない。代わりに Verify が Enabled=false を確認できたときだけ、
管理ログイン・認証済み管理 API・Admin スイートが未実施であることをジョブサマリーに明示する
(確認できなければ失敗)。`enabled` のときは Admin ステップが `E2E_ADMIN_API_CHECK=required` で動き、
資格情報の欠落や一覧検査の 401 などは非ゼロ終了になる。現在の DEV は `enabled` で、毎回の Deploy で Admin まで実行する。
無効→有効の切り替えはレビュー済みの承認値を伴う一回限りの遷移で、手順・無効化・緊急停止は
`terraform/modules/auth/README.md` の「E2E テストユーザーのサインイン可否」を参照。以下の Admin ステップの記述は `enabled` 時のもの。

`E2E_ADMIN_API_CHECK=required` の実行は、次のどれでも非ゼロ終了になる (検査を実行しないまま成功に見せない)。

- 資格情報の欠落 (admin-auth のログイン成功テストと teardown が失敗)
- ログイン失敗、ログイン後の画面からの管理 API 一覧の失敗 (3xx・HTML・`items` 欠落など)
- 後処理 (`global-teardown.ts`) の認証済み一覧検査の失敗 (401 を含む)。読み取り専用で削除はしない
- admin-chromium のテストが 1 件も実行されない・skip を含む (`safeReporter.ts`)、
  または admin-chromium が実行されていない (`global-teardown.ts`)
- admin-chromium のどれかの試行が失敗した。初回の 401 やログイン失敗の後に retry で通っても失敗にする
  (`playwright.aws.config.ts` の `failOnFlakyTests` と `safeReporter.ts` の試行ごとの判定。retry は診断用に残す)
- 正常ログイン → ログイン後の画面からの管理 API 一覧まで通った試行の印 (`e2e-admin-check` / `login-and-list`、
  `admin-auth.spec.ts` が検査の成功後にだけ付ける) が無い。負のテストだけの実行、`--grep` などの絞り込みで
  成功テストが外れた場合も失敗する。後処理の一覧検査は別セッションなので、この印の代わりにはならない

アップロードは対応する実行ステップが実際に動いたときだけ行い (`steps.<id>.outcome != 'skipped'`)、
開始前に `$RUNNER_TEMP/e2e-safe-summary` を空にするため、skip されたステップの同名の古いサマリーは上がらない。

実環境に対して流すのは「デプロイされたものが動くか」の確認に絞っている
（admin SPA が `/admin` 配下で配信され、実 Cognito で認証でき、API に到達できる）。
エディタ・画像・autosave といった UI の振る舞いは、データが決定的で速い MSW 環境の
方が適した層であり、PR CI 側で全 spec がゲートされているため実環境では二重に持たない。

デプロイ後検証は読み取りのみで、`global-teardown.ts` は認証済み admin 一覧の取得を検査するだけ
(失敗すると Admin ステップが非ゼロで落ちる)。各ステップは `E2E_SAFE_SUMMARY_FILE` で
`$RUNNER_TEMP/e2e-safe-summary/{public,admin}.json` に書き、そのファイルだけを
`e2e-summary-{public,admin}-attempt-<試行番号>` としてアップロードする (開始前に失敗した
ステップは何も上げない)。`[E2E-TEST]` データは削除しない。
掃除は `bun run cleanup:test-data` で明示的に行う (DEV 専用ガード・`--dry-run` は上記「テストデータ管理」参照)。

#### 実環境に接続しないローカル再現

DEV の CloudFront ゲート (Basic または `__Host-dev-access` Cookie) を模したローカル HTTP
サーバーと架空の値で、teardown / CLI の認証経路・失敗時の動作・出力の安全性を確かめられる。
実環境・実認証情報は不要 (CLI と Chromium はループバックの模擬サーバーにだけ接続する)。
`e2e-admin-auth` / `e2e-cleanup` / `e2e-dev-auth` は Chromium を起動するので、先に
`bunx playwright install chromium` が必要 (PR CI の lint ジョブは自分で導入する。
ブラウザが無い場合は skip ではなく失敗する)。

```bash
bun test tests/config/e2e-admin-auth.test.ts \
  tests/config/e2e-dev-auth.test.ts \
  tests/config/e2e-global-setup.test.ts \
  tests/config/e2e-global-teardown.test.ts \
  tests/config/e2e-project-selection.test.ts \
  tests/config/ci-secure.test.ts \
  tests/config/e2e-cleanup.test.ts \
  tests/config/e2e-aws-cleanup.test.ts \
  tests/config/cleanup-test-data-runner.test.ts \
  tests/config/e2e-report-safety.test.ts
```

- `e2e-admin-auth.test.ts`: 実 Playwright で、Bearer だけなら 401、Cookie 付きなら成功。
  別ホスト・同じホストの別ポート・API パス外への送信を送信前に拒否、リダイレクトを追わない、
  読み取り専用で DELETE を送らない、通信切断の例外に Bearer/Cookie が残らない。実 Chromium で、
  実際の遷移だけで現れる別ポートへの転送、admin オリジン内の転送の次の段での別ポート転送、
  同じホストの別ポートへのサブリソース (直接・転送経由)、別ポート・別ホストへの直接遷移の
  どれでも転送先へ何も送らない (`utils/devAuth.ts`)。`AdminLoginPage` の境界設定・入力前確認・
  DEV ゲート Cookie を残す `clearCredentials` の配線
- `e2e-dev-auth.test.ts`: 実 Chromium で、公開側の境界が最初のリクエストから同じホストの
  別ポート・別スキーム (直接・同一オリジンからの転送・別ホストからの転送、画面遷移とサブリソース)
  へ何も送らず、同一オリジン・別ホストの画像と許可範囲内の転送は表示できる (境界なしなら
  Cookie が別ポートへ届くことも確かめる)。同一オリジンの画像が別ホストへ転送される場合 (302・307・
  同一オリジン内 1 段の後・多段の別ホスト・別ホストから戻る) も画像は表示され、別ホスト 2 台の受信
  ヘッダーにゲート Cookie・Authorization が 0 件 (実ランナーでも同じ)。ブラウザからの管理一覧は、正しい JSON の items 配列
  だけを成功とし、API の 3xx は転送先へ送らずに失敗、HTML・items の無い JSON・不正な JSON・401 も
  失敗。本物の `playwright.aws.config.ts` と公開 / admin spec を架空サーバーへ向けた実ランナーで、
  公開の正常と別ポート画像、admin の正常・画面だけ異常 (転送・HTML・items なし)・後処理だけ 401 を
  分けて終了コードを確かめる。不正な `BASE_URL` / `ADMIN_BASE_URL` (`--list` を含む) と掃除 CLI の
  対象表示に、入力値のパス・クエリ・資格情報が出ない
- `e2e-global-setup.test.ts`: 接続確認が Basic をオリジン直下の 1 回にだけ付け、サブリソースや
  別ポート・別ホストへの転送先に送らない。失敗時に URL・元の例外を出さない
- `e2e-project-selection.test.ts`: 実際の Playwright ランナーで、`--project` の複数指定・
  ワイルドカード・大文字小文字・ファイル絞り込み・公開側だけ・required・レポーター差し替えの
  各場合に、admin API 検査を行うかが実行したプロジェクトと一致する
- `ci-secure.test.ts`: PR CI の lint ジョブが tests/config より前に Chromium を導入する
- `e2e-global-teardown.test.ts`: 成功時に削除しない、401・通信切断・ログイン失敗で安全な例外を
  投げる、`E2E_ADMIN_API_CHECK=required` で認証情報の欠落を失敗にする、公開側だけの実行では
  admin API に触れない、実行したプロジェクトが分からなければ失敗する
- `e2e-aws-cleanup.test.ts` / `cleanup-test-data-runner.test.ts`: ID 欠落・不正なパス成分・
  ページ循環・上限到達・一覧の取得失敗で DELETE 0 件、DELETE は 204 だけを成功とし、200・拒否・
  全失敗・結果不明 (再試行なし) を区別して返す
- `e2e-cleanup.test.ts`: 実際の CLI を模擬 DEV に対して起動し、一覧中の切断で DELETE 0 件・
  終了 1、DELETE の切断で「結果不明」と終了 1、200 HTML で終了 1、どの場合も出力に架空の
  資格情報が残らない。不正な URL・`CLEANUP_TARGET_ENV`・prd ホストの設定ミスは入力値を
  表示せずに拒否する
- `e2e-report-safety.test.ts`: 伏せ字処理 (切り詰め位置をまたぐ値を含む)、安全なレポーターの
  端末出力とサマリー (開始時の削除・running・最終結果)、実環境用設定 (レポーター・trace 無効・
  error-context.md を残さない・オリジン限定の Basic・Service Worker 無効)、deploy.yml が
  各ステップの新しいサマリーファイルだけをアップロードすること

## トラブルシューティング

### テストが失敗する場合

1. **スクリーンショットを確認**: `test-results/` に保存 (ローカル・MSW 設定。実環境用設定は保存しない)
2. **トレースを確認**: `playwright-report/` のHTMLレポート (同上。実環境はサマリー JSON だけ。CI では `e2e-summary-*` アーティファクト)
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
