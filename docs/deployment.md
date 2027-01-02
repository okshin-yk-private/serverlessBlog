# デプロイメントガイド

> **⚠️ 要更新**: このドキュメントの多くのセクションはCDK時代のものです。
> 現在のインフラはTerraformで管理されています（`terraform/` ディレクトリ参照）。
> バックエンドはGo Lambda（`go-functions/`）、パッケージマネージャーはBunを使用しています。

## 概要

このドキュメントでは、Serverless Blog PlatformのAWS環境へのデプロイ手順とCI/CDパイプラインの設定について説明します。

## 前提条件

### 必要なツール
- **Bun**: パッケージマネージャー兼ランタイム
- **Go**（版は`go-functions/go.mod`が唯一の参照元）: Lambda関数のビルド
- **Terraform**: インフラストラクチャ管理
- **AWS CLI**: AWSアカウントへのアクセス設定済み
- **Git**: バージョン管理

### AWSアカウント要件
- **dev環境用AWSアカウント**: 開発環境デプロイ用
- **prd環境用AWSアカウント**: 本番環境デプロイ用（オプション、同じアカウントでも可）
- **IAMロール**: GitHub ActionsからのOIDC認証用

## ローカルデプロイ

### 1. 依存関係のインストール

```bash
# Go Lambda関数の依存関係
cd go-functions
go mod download
cd ..

# フロントエンドの依存関係
cd frontend/admin
bun install

cd ../public-astro
bun install
cd ../..
```

### 2. AWS認証情報の設定

```bash
# AWS CLIプロファイルを設定
aws configure --profile dev

# または環境変数を設定
export AWS_ACCESS_KEY_ID=your_access_key
export AWS_SECRET_ACCESS_KEY=your_secret_key
export AWS_REGION=ap-northeast-1
```

### 3. Go Lambda関数のビルド

```bash
cd go-functions

# 全Lambda関数をビルド（arm64 / Amazon Linux 2023用）
make build

# または個別にビルド
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 \
  go build -trimpath -ldflags="-s -w" -tags="lambda.norpc" \
  -o bin/posts-create/bootstrap ./cmd/posts/create
```

### 4. Terraform Init（初回のみ）

```bash
cd terraform/environments/dev
terraform init
```

### 5. Terraform Plan（変更確認）

デプロイ前に、インフラストラクチャの変更内容を確認します。

```bash
terraform plan
```

### 6. Terraform Apply（デプロイ）

```bash
terraform apply
```

個別モジュールを対象にする場合：

```bash
terraform apply -target=module.database
terraform apply -target=module.lambda
terraform apply -target=module.api
terraform apply -target=module.cdn
```

## CI/CDパイプライン設定

### GitHub OIDC と環境の対応

以下はリポジトリが要求する設定で、IAM と GitHub の設定は別途管理する。リージョンは workflow の `AWS_REGION` で固定する。
同じ DEV アカウントでも OIDC の subject、引受ロール、環境を分ける。Environment secret は認証ステップだけで参照する。

| GitHub Environment | Environment secret | 用途 |
| --- | --- | --- |
| `dev` | `AWS_ROLE_ARN` | 既存のパスなしロールを DEV Plan 専用に縮小。同一 repo の develop 宛 PR と develop の merge group |
| `dev-apply` | `AWS_DEV_APPLY_ROLE_ARN` | パスなし `serverless-blog-dev-apply`。インフラ1ジョブ。保存計画の検査を経た既存17関数のコード更新まで |
| `dev-site` | `AWS_DEV_SITE_ROLE_ARN` | パスなし `serverless-blog-dev-site`。Admin・Astro の各ビルドと公開の4ジョブ |
| `dev-e2e` | `AWS_DEV_E2E_ROLE_ARN` | [管理 E2E 専用](dev-e2e-iam.md) |
| `prod` | `AWS_ROLE_ARN` | 従来の PRD 用。配信は main 限定で既存の承認を維持 |

`target-env` は `dev` / `prd`。インフラの `github-env` は `dev-apply` / `prod`、サイトの `site-github-env` は `dev-site` / `prod` に対応させる。
DEV 配信は develop の push と同ブランチの手動指定だけ。サイトのみの変更ではインフラをスキップできる。
手動の DEV は `environment=dev`、`components` は `all`、`infrastructure`、`frontend`、`astro` のいずれかで、回転は無効にする。
共用ビルドの DEV は依存導入後に専用認証を実行し、DEV のみ成功したことを SSM 参照前に検査する。
PRD は従来の認証 action、SSM、依存導入の順序を維持する。

DEV の Plan、Apply とサイトは `scripts/ci/dev_oidc_auth.py` が GitHub OIDC のみで認証する。
`scripts/rotate_dev_access.py` の DEV 定数を使い、リポジトリと旧ロール名の一致を SHA-256 で検査する。
照合方法は定数のコメントを参照。ハッシュは秘匿手段ではない。名称や所有者の変更時は独立した経路で値を再確認する。
JWT の event、workflow、ref、SHA、run / attempt、期限等を照合し、署名検証は STS に委ねる。
STS で1時間のセッションを要求し、応答の subject・audience・期限・主体と専用プロファイルでの GetCallerIdentity を確認する。
サイトは job ごとに `admin-build`、`admin-pub`、`astro-build`、`astro-pub` のいずれかを固定し、手動時は対象 component も照合する。
`dev-<用途>-<run>-<attempt>` は監査用。失敗時は中止し、別の認証方式を試さない。
プロファイルは runner の一時領域に限定し、AWS 利用後に削除する。強制終了で後処理できない場合も発行済みセッションは残り得る。

### DEV サイトの権限と資格情報

- IAM ではサイトに必要な SSM の設定読取、Cognito の構成照会、Admin の `admin/` 同期（削除あり）、公開サイトのリリース・アセットの読取と条件付き作成、公開用 KVS 操作、対象配信の無効化に絞る。Lambda 更新、Terraform state とロック、DNS 資格、バックアップ直接操作は許可しない。Apply 側からはサイト公開用の書込を外し、Terraform の refresh 用読取とは分けて確認する。
- 公開は同じ実行の成果物を取得し、空の入口ファイル、リンク、実行権限付きファイルなどを認証前に拒否する。これだけで内容や出所は保証できない。Admin の同期は部分反映され得る。リージョン誤りなどで一覧の prefix 制限に抵触したら対象とリージョンを確認し、無条件の一覧許可を追加しない。
- DEV の Astro は API URL の取得失敗や形式不一致で停止する。API と公開先の HTTP 401 時に限り該当処理が Basic 資格を読む。これらの送信先を決める SSM 設定とコードを保護する。ビルド自体は AWS 用ファイル削除後に実行する。公開時の外部 manifest 検証には AWS プロファイルを渡さないが、その後の無効化にはまだファイルを使う。

### DEV の切替手順

**切替条件**　以下は別途承認された管理作業として、対象変更のマージ前に実施する。通常ロック操作の事前承認は IAM・GitHub 設定、マージや実配信の許可を兼ねない。DEV の GitHub Environment に本人の都度承認は追加しない。

1. 独立した管理経路、承認者と停止手順を確保する。PR・queue、develop 変更、手動配信、再実行を凍結し、待機・実行中の処理を解消する。停止を保証できなければ切替を延期する。
2. **旧管理者権限を先に閉じる。** 旧 trust と権限を Plan に限定し、別 Allow、権限昇格経路と既発行セッションの失効・期限切れを確認する。Plan は state・機密設定の読取とロック操作が必要で、情報漏えい・ロック競合のリスクがある。PR への書込権限と queue の元 PR、provider、スクリプト、依存と生成物も審査する。queue のイベント単独では元 PR の信頼性を証明できない。
3. 管理元で Apply とサイトの専用ロールおよび `dev-apply`、`dev-site` を事前作成し、両環境の保護を確認する。ブランチ型の `develop` 完全一致だけ、タグ不可、管理者 bypass 無効。PR と queue を受ける `dev` に同じブランチ制約を付けない。同名の repo / organization secret がなく、各新環境には対応する上表の secret だけがあることを確認する。式から secret の配置元は判別できない。
4. 各ロールの trust は既存 GitHub OIDC provider、`sts:AssumeRoleWithWebIdentity`、audience `sts.amazonaws.com`、`sub` は `repo:<OWNER>/<REPO>:environment:<環境名>` の完全一致に限定する。Apply とサイトはそれぞれ environment も固定し、ref は `refs/heads/develop`。利用可能な repository / owner ID 条件と実際の claim も照合する。別環境・タグ・別主体の拒否と通常の許可範囲を先に模擬検査し、実引受は別承認後に確認する。
5. 累積差分、実行 SHA、同一 run の成果物と cache の出所を確認して対象 PR のみ再開する。PR と queue の DEV Plan、統合後 push の選択結果と E2E を個別に確認する。認証 helper 単独の変更は CI で Terraform と Go を選択し、Deploy も起動するが、それだけではインフラ・サイトの配信を選択しない。直近成功 push 以降の他の変更があれば配信され得る。
6. 5経路の確認は実変更を伴う。別承認を得て最新 develop の新しい手動 DEV `all` を回転なしで実行し、各セッション、Apply、Admin 同期、Astro の公開・検証と無効化、E2E、summary を突合する。古い run の部分再実行は異なる attempt や旧定義を混在させるので使わない。

**信頼境界**　AWS trust の独立した条件キーに `event_name` や `workflow_ref` を指定して制限する前提は置かない。
現行 workflow と helper は両方を検査するが、将来の別 workflow は helper を経由せず OIDC を要求できる。
たとえば `pull_request_target` は base ref を使う。ブランチ制約だけでは防げないため workflow、依存、キャッシュの変更に独立した審査を強制する。
IAM の trust と権限を分離して初めて、サイト環境のトークンによるインフラロールの引受を拒否できる。別 job がインフラ環境を選べる点は残る。
サイト4ジョブはビルドにも公開権限があり、用途名は AWS 側で権限を制限しない。job 内の `id-token: write` はステップ間で隔離されない。
不要なプロセスから認証入力を外しても、同じ runner 上のファイルへのアクセス、追加トークンの発行や既発行セッションの利用までは防げない。

**失敗時の確認と復旧**

1. 後続の投入を止め、対象 SHA・run・attempt ごとに認証、インフラ、Admin、Astro、E2E の成否と実際の反映範囲を個別確認する。失敗、キャンセルや summary だけから未反映と判断しない。旧ロールへの切戻し、権限追加や旧版の再実行はしない。
2. インフラの反映済み関数とロック、Admin の追加・削除とキャッシュ、Astro の公開中 revision と外部 manifest、無効化を確認する。公開後の検証失敗時には既に KVS が切り替わっている可能性がある。サイト間・インフラ間で一括ロールバックされない。
3. 欠落した変更と復旧先を特定し、原因と保護設定を修正後、個別承認を得て最新 develop から必要な範囲だけ新規実行する。旧版へ戻す場合は審査済みの修正を経て再配信する。再度各経路、外部公開結果、E2E と summary の一致を確認してから通常運用を再開する。

### DEV の Terraform 実行待ちとロック

事前承認の範囲は、下記の直列化を満たす同一リポジトリの develop 宛 PR・merge group と develop push の初回自動実行による既存 S3 ロックの通常取得・正常解放だけ。
手動実行・再実行は投入前に対象 SHA、入力、直前の反映状況、競合とロックの有無を確認し、本人の個別確認を得る。異常時の解除も別途本人確認が必要で、自動解除しない。これらは運用手順で、workflow の入力検査や attempt 照合が本人確認を強制するわけではない。

同じリポジトリの次の2ジョブは `dev-terraform-state` を共有する。対象ジョブの開始前に待機し、認証前から後処理を含むジョブ終了まで一度に1件だけ実行する。

- CI の `terraform-plan-dev` は develop 宛の同一リポジトリ PR と merge queue のうち、DEV の計画が必要と検出され前提ジョブが成功したもの。対象は[定常適用範囲](#dev-の定常適用範囲)を参照。
- Deploy の `deploy-infrastructure-dev` は develop の対象 push と、develop 上で DEV の `all` または `infrastructure` を指定した有効な手動実行。独自の plan、保存計画の検査、apply の間も同じ枠を保持する。PRD、サイト配信、E2E はこの枠を取得しないが、インフラの待機で後続処理が遅れることはある。

両方のジョブに [GitHub Actions の concurrency](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idconcurrency) の `queue: max` を指定する。実行中のジョブを新しい投入で中断せず、最大100件が待機できる。満杯なら追加分がキャンセルされる。実行順の保証はなく、merge queue の制限時間を超えることもある。必要な Plan の欠落、中断、失敗は成功扱いにしない。集計自体が動かない場合もあるため、最新 PR と merge group それぞれの SHA で必須チェックを確認する。

**上位 workflow の待機枠は別に1件。** CI は PR 番号または ref ごとにまとめ、develop 宛 PR は main への宛先変更による中断を避けるため別名にする。実行中の自動キャンセルは main 宛だけ。Deploy は従来どおり ref ごとに実行中の配信を中断しない。内側のジョブ待機中も上位枠を占有し、同じ上位グループに後から届く実行が待機中の1件を置き換え得る。[要保守の判断](#dev-の要保守判断)を待つ間も同じで、その PR の次の push は、承認、却下またはキャンセルまで始まらない。runner、AWS 認証、`dev-terraform-state` は占有しない。

手動実行は最新の develop を使い、投入前に PR、merge queue、配信の実行・待機状況を確認する。手動と push は上位枠を共有し、入力検査より先に待機枠に影響し得る。後続の対象 push があれば直近成功 push からの累積差分を検査するが、手動の成功はその基準を更新しない。後続 push がない場合や配信対象が異なる場合は、未反映差分を確認して対処する。

**S3 のネイティブロックは各操作で取得する。** CI Plan の待ち時間は5分、Deploy の plan と apply は各10分。ジョブの制限時間はそれぞれ20分と30分。保存計画を作った後に一度解放し、適用時に再取得する。別のグループを使う旧版やローカル実行、直接の API 操作までジョブの直列化は及ばない。手動キャンセルや runner 障害でロックが残る、または一部だけ反映される可能性がある。異常時は新規投入を止め、保持者・実行履歴・反映範囲を独立した管理経路で確認する。ロックの無効化、強制解除、自動再試行は行わない。

### DEV の定常適用範囲

- 同一リポジトリの develop 向け PR と merge queue では、次のどれかに当たると DEV Plan と定常判定が必須になる。フォーマット検査、Lambda 全体のビルドまたは完全一致キャッシュの復元と検証、DEV Validate も必須。fork の PR に DEV の資格情報は渡さない。
  - DEV の適用内容が変わる: `terraform/**`、`.terraform-version`、`go-functions/**`、保守スクリプト3本
  - 判定自体が変わる: `scripts/ci/**`、`.github/actions/**`、`ci-secure.yml`、`deploy.yml`
  - Deploy を起動する変更で、直近の成功 push 以降のインフラ変更が未配備。サイトだけの push でも Deploy はその差分を適用するため、同じ履歴と `deploy-base.sh` で調べる。履歴を読めなければ計画する。比較が終わらない、または結果が `true` と `false` のどちらでもない場合は止め、結果が失われた場合も「計画が必要」と扱う
- `All CI Checks Passed` は、イベント自体が示す宛先と、変更検出の全出力、DEV Plan を選んだ結果を突き合わせる。宛先や検出結果の欠落、不明な値、互いの矛盾があれば、DEV Plan が skip されていても成功にしない。fork と main 宛では DEV Plan を選ばないことを確かめるだけで、DEV の認証は始めない。
- 計画の作成と適用の許可は別に扱う。計画を作成して分類できれば DEV Plan ジョブは成功し、統合の可否は `All CI Checks Passed` が決める。判定結果は PR コメント、成果物、job summary に、固定の語句と件数、候補の SHA だけで表示する。対象名、属性値、コード、診断は出さない。バックアップ保全の検査が拒否した計画は従来どおり要約も公開しない。

  | 判定 | 条件 | PR | merge queue と Deploy |
  | --- | --- | --- | --- |
  | 定常 `routine` | 下記の許容範囲だけ | 通す | それぞれ自身の計画で「定常」なら通す |
  | 要保守判断 `maintenance` | DEV の公開関数2本の更新だけで、変更が審査済みの旧新コード (#990 → #989) だけの計画 | [判断](#dev-の要保守判断)が済むまで止める。**保護を証明できないため、現在は常に止まる** | 止める |
  | 禁止 `prohibited` | 対象外と確定した変更。作成、削除、置換、設定、タグ、IAM、認証値、審査済みの版と違う関数コード、2本の一方だけの更新、2本と他の変更 (許可済みの Lambda や読取を含む) の混在等 | 止める | 止める |
  | 判定不能 `indeterminate` | ドリフト、未確定値、想定外の形状、重複、欠損等 | 止める | 止める |

- 複数の判定が混ざれば、判定不能、禁止、要保守判断の順で厳しい方にする。禁止と判定不能は人の承認では通せない。未配備の保守差分やドリフトが残る間は、上の対象に当たる別の PR も止まる。保守が1本だけ済んだ状態も禁止になるため、2本とも完了させてから計画を取り直す。
- 要保守判断は、次をすべて証明できる場合だけ。1つでも証明できなければ、判定不能か禁止として止まる。
  - 2本とも、コードが審査済みの版と1バイトも違わず、コード以外の全属性が前後で同じ。属性の型、公開状態、未確定値と機微マスクの形も、固定した provider の形に一致する。
  - 2本の前後4つのコードが同じ認証値を持つ。Basic 認証は計画の入力値、セッションは変更のない `random_password.dev_access_session` と一致する。照合はメモリ上だけで行い、値もハッシュも出力しない。
  - 2本の KVS の関連付けが、変更のない DEV の `public_release` の ARN と一致する。
  - 照合に使うセッションと KVS の2リソース自体も、Terraform の定義と矛盾しない。セッションは長さ48、記号なしで、値が機微と示されている。KVS は名前、説明と `Environment` タグが DEV のもの。どちらも属性の型が正しく、未確定値がなく、マスクの形と項目が値に対応する。矛盾は判定不能にする。
- 公開中 (LIVE) の版と更新権限は証明しない。拒否の件数だけでは対象の関数を特定できないため、件数を根拠に保守の対象を決めない。対象を変える場合は `check_dev_routine_plan.py` の `REVIEWED` を別の審査で更新する。
- DEV の CloudFront 配信は API ステージに加え、呼出権限、キーの関連付け、メソッド設定、レスポンス、ログ権限が揃うまで待つ。CodeBuild プロジェクトは配信 URL と KVS、監視は関数名とステージを参照する。これにより Go コードだけの変更で、別用途のアーカイブやアカウント情報の読取を適用時まで延期しない。
- DEV の Apply はまずティア・MFA を検査し、`configure_passkey_mfa.py --environment dev --check-only` で既存のパスキー、サインイン方式、アプリクライアントも確認する。段階適用スクリプトによる保全・E2E・MFA の検査と適用後の再確認を残す。実際に適用する保存 plan を直前にもう一度 JSON に変換し、同じ検査を必須とする。判定不能なら全件を停止する。CI の plan は再利用しない。
- 許容するのは変更なし、列挙したデータソースの読取と、東京リージョンの既存 DEV Lambda 17件（アプリ16件とバックアップ用 `module.content_backup.aws_lambda_function.export`）の純粋なコード更新だけ。単独でも、共通 Go 入力の更新で17件が同時に変わる場合でも、同じ保存計画の全件を検査する。
- アドレス、AWS provider、DEV アカウント、関数識別子、実行ロール、ZIP のパス、`source_code_hash` と適用直前のファイルの SHA-256 を照合する。差分はハッシュと限定した provider 計算属性の未確定値だけを許す。実行ロール、環境変数、タグ、設定、他リソース、外部 DNS、移動・取込・置換、ドリフトの変更が混在する場合は適用前に全件停止する。`-target` で一部を適用して完了扱いにしない。
- バックアップ関数は別モジュールの ZIP を使う。関数の更新権限があれば、変更したコードの実行時に既存ロールを通じて下書きを含む記事・カテゴリを DynamoDB から読み取り、大阪の S3 に書き込める。[バックアップの権限とリスク](content-backup.md#dev-の定常配信)を踏まえ、変更内容とビルド成果物の出所を審査する。DEV の定常配信には GitHub 上での本人承認を必須としない。
- 通常のインフラ配信は edge 変更を含まないため、既存リリースの KVS ルート再生成は行わない。サイトの新規公開は従来どおり `scripts/deploy/atomicDeploy.ts` がファイルを検証し、ルートとポインタを条件付きで更新する。edge 移行では独立した手順で旧リリースを検証し、必要なルートを切替**前**に準備する。
- 判定は現行の Bash 呼出しと Terraform JSON・provider の出力形状に依存する。変更時は同じバージョンの匿名化した形で再検証する。判定後の外部変更、権限不足や複数関数の途中失敗は防げない。失敗時は対象ごとのコードハッシュと状態を照合する。自動再試行で成功扱いにしない。

### DEV の要保守判断

**現在は無効。** develop の merge queue を迂回できる主体がいないことを、この workflow のトークンでは証明できない見込みのため、`dev-decision-preflight` が理由を表示して止める。下記の設定を揃えるだけでは有効にならない。

この経路の承認は「この候補の公開関数2本の保守が別経路で完了したことを、承認者が実施者とは独立に確認した」という記録で、意味は「通常許可ではなく、統合候補の新しい計画で再判定が必要」に限る。適用も保守の実施も許可しない。完了していない、または確認できない場合は却下する。

流れは、計画で要保守判断 → 事前確認 → 候補の検査と待機先の指定 → 保護された待機 → 承認 → 再確認 → `All CI Checks Passed` → merge queue の新しい全体計画。待機中も承認後も、他の検査はやり直さない。承認後に動くのは再確認と集約だけ。merge queue と Deploy は承認を引き継がず、**それぞれの新しい計画が「定常」でなければ通らない。**

#### 確認する内容

事前確認と再確認は、毎回次のすべてを読み直す。再確認は、事前確認が記録した候補との完全な一致と、この実行に対する別の主体の承認が1件だけあることも求める。

- 実行が初回で、作成から24時間以内である。承認履歴に試行番号がないため、再実行 (Re-run) では進めない。
- 番号、件数、コミットの SHA と日時が、型も形式も正しい。存在しない日時や未来の日時は受け付けない。
- イベント、PR の現在の情報、develop、統合コミットの親が、同じ基点と head を指す。PR が報告する統合結果がこの実行の SHA と一致し、衝突がない。GitHub が古い基点を返す場合も止まる。
- PR の全コミットを、欠けも重複もなく取得できる。
- PR の作成者、イベントの送信者、実行の主体、全コミットの作成者と登録者が、個人のアカウントである。この全員を申請側とし、承認者にしない。
- develop の必須チェックと必須 merge queue。queue を定める ruleset が、有効で、develop の branch を対象とし、迂回できる主体の一覧が空である。**一覧が返らない場合は「無効」として止める。**
- Environment の保護。対象の ref は種類が branch の `refs/pull/*/merge` だけ。

候補には SHA、番号、コミット数、実行の作成時刻、期限と、一致を求める条件全体の SHA-256 を1つ記録する。条件は、当事者と各コミットの主体、develop の必須チェックと発行元、develop に適用される全規則、queue を定める ruleset の全体、Environment の全設定で、GitHub の応答を並び順に依存しない1つの形に揃えて計算する。待機中にこのどれかが変われば、更新時刻や番号が同じでも失効する。queue の上限や待ち時間、対象 branch、必須チェックの追加も含む。判断に無関係な設定の変更でも失効するが、その場合は新しい実行でやり直す。アカウント ID の一覧は出さない。ただし ID は推測できるため、この値で主体を秘匿できるわけではない。

存在しない Environment を workflow が参照すると、保護のない状態で作られることがある。そのため待機ジョブの `environment` に名前を直接書かない。名前を出すのは `dev-decision-name` だけで、事前確認から届いた候補の全項目の形式、期限と、この実行との一致を検査した後に限る。取り消された実行と再実行では、このジョブは始まらない。待機ジョブは次をすべて満たす時だけ名前を使う。1つでも欠ければ名前は空になり、同じ条件を使う `if` でジョブも始まらない。

- workflow の初回の実行である。失敗したジョブだけの再実行では前回の出力が残るため、ここで止める。
- 事前確認と `dev-decision-name` の両方が成功している。
- 名前が `dev-maintenance-decision` と一致する。
- 事前確認が出した候補が、`dev-decision-name` が検査した写しと一致し、この実行の PR 番号、実行番号、基点、head、統合結果で始まる。

#### 有効にするための条件

優先順に、いずれも別途承認された作業で行う。この workflow は設定も権限も変更しない。

1. 保守の経路、担当、必要権限、旧版への復旧手順と、完了を独立に確認する方法。
2. PR から変更できない場所で動き、merge queue の迂回一覧を読める判定元。権限の追加だけで足りるとは限らず、別の設計と審査が要る。
3. PR の作成・push・実行・コミットを行う主体と、承認者を別の個人アカウントにする。GitHub アカウントに結び付かないコミットや、bot のコミットがあれば止める。
4. Environment `dev-maintenance-decision`。必須レビュアーは個人で指定、自己承認の禁止を有効、管理者によるバイパスを無効、対象の ref は上記だけ。secret、変数、待機時間など他の規則は置かない。既存の Environment は転用しない。

事前確認と再確認は `GITHUB_TOKEN` による読み取りだけで、次を使う。1つでも読めなければ止まる。

| 確認するもの | REST API (`/repos/{owner}/{repo}` 以下) | 必要な読み取り権限 |
| --- | --- | --- |
| 実行、承認履歴 | `/actions/runs/{id}`、同 `/approvals` | Actions |
| Environment の保護 | `/environments/{name}`、同 `/deployment-branch-policies` | Actions |
| PR とコミットの主体 | `/pulls/{n}`、同 `/commits` | Pull requests |
| 基点、統合結果、必須チェック | `/git/ref/heads/develop`、`/git/commits/{sha}`、`/branches/develop` | Contents |
| merge queue と ruleset | `/rules/branches/develop`、`/rulesets/{id}` | Metadata。迂回一覧 `bypass_actors` は ruleset を変更できる主体にだけ返る |

**この workflow のトークンは `contents: read` だけで、Actions、Pull requests と ruleset を変更する権限を持たない。** 公開リポジトリの公開情報として一部を読める可能性はあるが、未確認。表の権限と応答の項目は、設計する前に公式資料で確かめ直す。必須チェックは `/branches/develop` の要約から読み、Administration 権限が必要な `/protection` は使わない。要約に必要な項目がなければ止まる。

#### 限界

- **取り消し。** `environment` の式では、取り消しの有無を参照できない (`cancelled()` は `if` でだけ使える)。`dev-decision-name` の成功後に取り消された場合、待機ジョブは `if` が止めるが、`environment` の式は名前を返す。
- **待機期限。** 24時間は再確認が比較する期限で、待機を終わらせる処理はない。期限後に承認しても再確認で止まる。待機中は同じ PR の次の push の検査が始まらないため、不要になった待機は却下するかキャンセルする。
- **再確認は一時点の確認。** 再確認の後に保護や当事者が変わっても、その PR の成功した検査結果は取り消されない。保守前の差分が残っていれば、queue の新しい計画が止める。queue を迂回した統合は、この経路では防げない。Deploy は自身の計画で判定し、定常でなければ適用しない。
- **PR 側のコード。** PR の CI は PR 側の workflow とスクリプトで動き、merge queue も統合後のコードで動く。判定やヘルパーを変える PR は、この仕組み自体を無効にできる。`.github/**` か `scripts/ci/**` を変える PR では、承認者がその差分も審査する。機械的に防ぐには、上記2の判定元が要る。
- **保守の完了。** 承認の記録だけでは、保守が完了したことも、承認者が実施者と別人であることも証明できない。承認者の確認と、queue の新しい計画の両方で補う。
- **Environment の消失。** 確認と待機開始の間に Environment が削除されると、保護のない状態で作り直される可能性は残る。待機開始までに保護が外された場合も、承認なしでジョブが進み得る。どちらも再確認が止めるが、作られた Environment は残るため、管理者が確認して対処する。待機中は設定を変えない。
- **主体の識別。** コミットの名義はメールアドレスによる自己申告で、偽の名義や、1人が持つ複数のアカウントは検出できない。
- **未実証。** この経路は合成データでしか試験していない。名前が空の `environment` や、skip されるジョブの式を GitHub がどう扱うかは未確認。どの順で評価されても、証拠が揃うまで実名は渡らない。公開状態として受け付ける値、計画に含まれる入力値の形も、実際の計画では未確認。違っていれば止まる。

### 定常権限外の変更と復旧

- DEV の定常配信は回転、SMS ロール復旧、一般の IAM 書込みを扱わない。回転入力は検出時に停止し、従来の準備・検証・後処理には到達しない。ティア変更や MFA 初期設定も保守作業で先に解消する。
- 例外は配信を止め、対象と差分、必要権限、復旧担当を確認し、個別承認された独立の保守経路で実施する。回転は SSM・Cognito・API キーの世代と旧認証拒否の確認まで、SMS は下記の復元と MFA の読戻しまでを一組にする。定常ロールに一時的な管理者権限を与えない。
- 途中失敗ではロック、KVS、S3、SSM と Cognito の整合を確認する。異常な引受は新規引受と既存セッションを両方封じ込める。原因を限定修正し最新 SHA で新規実行する。旧 secret や旧管理者への復帰、単純 revert、過去の run の再実行は避ける。

## デプロイワークフロー

- ✅ **Go Lambdaビルド**: バイナリの完全一致キャッシュがない場合、`make -C go-functions build` で先頭の `posts/create` をビルドして AWS SDK などの共通依存をコンパイルし、残りを最大2関数ずつ並列ビルドする。CI と Deploy では Lambda 専用の `lambda-go-linux-arm64-*` キーで Go モジュールとビルドキャッシュを保存する。キーにはランナーの OS・アーキテクチャと `go.mod`・`go.sum`・`Makefile` のハッシュを含め、依存監査のキャッシュと分離する。

### 自動デプロイフロー

1. `develop` 向け PR とマージキューで `.github/workflows/ci-secure.yml` が検証を実行する。DEV の計画が必要な変更は、それぞれの計画が[定常](#dev-の定常適用範囲)と判定されるまで統合できない。
2. マージ後、対象パスに変更のある `develop` への push で `deploy.yml` が DEV に、`main` への push で承認を経て PRD にデプロイする。
3. 同じブランチの直近の成功した push デプロイを基準に対象を判定する。インフラが対象なら Lambda の復元またはビルド後に Terraform を実行する。
4. DEV はインフラ反映が成功、または対象外でスキップした場合に、対象の Admin と Astro を並行してビルド・配信する。PRD の共用ビルドは従来どおり両インフラジョブの success / skipped を許容し、インフラ選択時でも skipped なら進み得る。配信結果は必ず個別に確認する。公開サイトの配置と検証は [atomic deployment](atomic-public-deployment.md) を参照。

### Terraform の工程別計測

`Terraform Apply` ステップの `terraform-deploy-phase` ログには工程名（`phase`）、経過ミリ秒（`durationMs`）、成否（`status`）を出力する。DEV の SMS 復旧は `sms-recovery-*`、必要時の Cognito ティア変更は `tier-upgrade-*`、本適用は `final-*` で区別する。MFA の設定・再確認も個別に記録する。

`*-show` は段階適用スクリプトが保存した plan ごとに1回行う `terraform show -json` の所要時間。出力には平文の認証情報が含まれ得るため、権限 `0700` の一時ディレクトリ内に `0600` で保存する。`*-backup-check`、`*-mfa-check`、必要時の `final-rotation-capture`、`*-summary` は同じ JSON を読み込む。JSON は apply 前に削除し、失敗時も終了処理でディレクトリごと削除する。キャッシュや成果物には保存しない。DEV の `final-apply` は再変換・定常判定を含む。内訳は `DEV re-show`、`DEV routine gate`、`DEV apply command` で記録する。`starting` はコマンド呼出し直前の記録であり、AWS の変更を証明しない。失敗や中断時は部分反映も確認する。

DEV 判定拒否時は固定の分類と件数だけをログに出す。許可外の更新・読取、読取の延期理由、更新の未確定値、既知の設定差、ドリフト等は重複し得る。分類不能時も拒否を維持する。`class_maintenance`、`class_prohibited`、`class_indeterminate` は重複せず、[判定](#dev-の定常適用範囲)ごとの対象数を示す。計画全体の理由 (ドリフト等) は含まない。CI の要約・成果物には操作件数に加えて判定表を載せる。

DEV で tier と MFA の変更が不要かつ全体 plan で SMS 用 IAM 2件がともに `no-op` の場合、`sms-recovery-*` と `configure-mfa` は実行しない。適用後の `verify-mfa` は常に実行する。復旧が必要な場合は [DEV の SMS ロール復元](security/admin-passkey-rollout.md#dev-の-sms-ロール復元) を参照。

plan と apply はロック待ちを含む処理全体の所要時間。リソースごとの内訳、引数、plan 本文、プロバイダーの診断情報は計測ログに含めない。

### 手動承認の手順

1. GitHubリポジトリの「Actions」タブを開く
2. 「Deploy」ワークフローを選択
3. 実行中のワークフローをクリック
4. 「deploy-infrastructure-prd」ジョブの「Review deployments」ボタンをクリック
5. 変更内容を確認
6. 「Approve and deploy」をクリック

## トラブルシューティング

### Terraform Init失敗

**エラー**: `Failed to install provider`

**解決策**:
```bash
cd terraform/environments/dev
terraform init -upgrade
```

### OIDC認証失敗

**エラー**: `Error: Could not assume role`

**解決策**:
1. IAMロールの信頼関係を確認
2. GitHubリポジトリ名が正しいか確認
3. ブランチ名が正しいか確認（develop/main）
4. GitHub SecretsとEnvironment Secretsが正しく設定されているか確認

### Goビルド失敗

**エラー**: `go: no module provides package`

**解決策**:
```bash
cd go-functions
go mod tidy
go mod download
```

### カバレッジ未達成でCI失敗

**エラー**: `coverage: X.X% of statements`

**解決策**:
1. Go Lambda関数のカバレッジレポートを確認：
   ```bash
   cd go-functions
   go test ./... -coverprofile=coverage.out
   go tool cover -html=coverage.out -o coverage.html
   ```
2. 未カバレッジのコードにテストを追加
3. フロントエンドのカバレッジ確認：
   ```bash
   cd frontend/admin
   bun run test:coverage
   ```

## ロールバック手順

### Terraformによるロールバック

```bash
# 前のバージョンのstateに戻す
git checkout <previous-commit-sha>
cd terraform/environments/dev
terraform apply
```

### GitHubによるロールバック

1. GitHubリポジトリの「Actions」タブを開く
2. 前回成功したワークフローを選択
3. 「Re-run all jobs」をクリック

## ベストプラクティス

### デプロイ前のチェックリスト

- [ ] すべてのテストが成功している（CI/CDパイプライン緑）
- [ ] Goカバレッジが90%以上達成されている
- [ ] `terraform plan`で変更内容を確認した
- [ ] dev環境で動作確認が完了している
- [ ] プルリクエストがレビュー・承認されている

### セキュリティ

- IAMロールは最小権限の原則に従う
- GitHub Secretsは暗号化されている
- OIDC認証を使用し、長期的なアクセスキーを避ける
- 本番環境へのデプロイは必ず手動承認を経る

### 監視とアラート

- CloudWatchダッシュボードで各環境のメトリクスを監視
- CloudWatchアラームでエラー率をトラッキング
- X-Rayでパフォーマンスボトルネックを特定

## 最終統合テストとデプロイメント検証

### テストスイート実行

デプロイ前に、完全なテストスイートを実行して、すべてのコンポーネントが正常に動作することを確認します。

#### 1. Go Lambda関数のテスト

```bash
cd go-functions
go test ./... -v -coverprofile=coverage.out
```

**期待される結果**:
- すべてのテストが成功
- カバレッジ: 90%以上

#### 2. フロントエンドテストの実行

```bash
# 管理画面ユニットテスト
cd frontend/admin
bun run test:coverage
```

**期待される結果**:
- すべてのテストが成功
- カバレッジ: 100%

#### 3. E2Eテストの実行

```bash
# 公開サイトE2Eテスト
bun run test:e2e

# 管理画面E2Eテスト
bun run test:e2e:admin
```

**期待される結果**:
- 公開サイト・管理画面のE2Eテストがすべて成功
- Playwright Chromiumブラウザで検証済み

### デプロイメント検証チェックリスト

dev環境へのデプロイ後、以下の項目を確認します。

#### インフラストラクチャ検証

- [ ] **DynamoDB**: BlogPostsテーブルが作成されている
  ```bash
  aws dynamodb describe-table --table-name BlogPosts-dev --region ap-northeast-1
  ```
- [ ] **S3バケット**: 画像ストレージ、公開サイト、管理画面バケットが作成されている
  ```bash
  aws s3 ls | grep blog
  ```
- [ ] **Lambda関数**: すべてのLambda関数がデプロイされている
  ```bash
  aws lambda list-functions --region ap-northeast-1 | grep blog
  ```
- [ ] **API Gateway**: REST APIが作成されている
  ```bash
  aws apigateway get-rest-apis --region ap-northeast-1
  ```
- [ ] **CloudFront**: ディストリビューションが作成され、有効化されている
  ```bash
  aws cloudfront list-distributions --region ap-northeast-1
  ```
- [ ] **Cognito**: User Poolが作成されている
  ```bash
  aws cognito-idp list-user-pools --max-results 10 --region ap-northeast-1
  ```

#### サービス稼働確認

- [ ] **API Gateway**: ヘルスチェックエンドポイントが200を返す
  ```bash
  curl -i https://YOUR_API_GATEWAY_URL/health
  ```
- [ ] **Lambda関数**: CloudWatch Logsにログが出力されている
  ```bash
  aws logs tail /aws/lambda/posts-create-dev --region ap-northeast-1
  ```
- [ ] **DynamoDB**: テーブルへの読み書きが成功する
  ```bash
  aws dynamodb put-item --table-name BlogPosts-dev \
    --item '{"id":{"S":"test-id"},"title":{"S":"Test Post"},...}'
  ```
- [ ] **S3**: 画像アップロードが成功する
  ```bash
  aws s3 cp test-image.jpg s3://blog-images-dev/test-image.jpg
  ```
- [ ] **CloudFront**: CDN経由で画像にアクセスできる
  ```bash
  curl -I https://YOUR_CLOUDFRONT_URL/test-image.jpg
  ```

#### 監視・ロギング検証

- [ ] **CloudWatch Logs**: すべてのLambda関数でログが出力されている
- [ ] **X-Ray**: トレーシングデータが記録されている
- [ ] **CloudWatch Metrics**: Lambda関数のメトリクス（実行時間、エラー率）が記録されている
- [ ] **CloudWatch Alarms**: アラームが設定されている（エラー率、実行時間、スロットル）

#### セキュリティ検証

- [ ] **Checkov/Trivy**: セキュリティスキャンが成功している
  ```bash
  cd terraform && checkov -d .
  ```
- [ ] **S3バケット**: パブリックアクセスブロックが有効化されている
- [ ] **API Gateway**: Cognito Authorizerが設定されている
- [ ] **Lambda IAMロール**: 最小権限ポリシーが適用されている

## 参考リンク

- [Terraform ドキュメント](https://developer.hashicorp.com/terraform/docs)
- [GitHub Actions OIDC認証](https://docs.github.com/en/actions/deployment/security-hardening-your-deployments/configuring-openid-connect-in-amazon-web-services)
- [監視ガイド](./monitoring.md) - CloudWatch、X-Ray、Lambda Powertoolsの使用方法
- [セキュリティスキャン運用](./SECURITY_SCANNING.md) - Checkov、Trivy、gitleaks、govulncheck の運用
- [セキュリティ](./SECURITY.md) - 実装済みの対策と、見送った対策の判断
- [パフォーマンス最適化ガイド](./performance-optimization.md) - Lambda、DynamoDB、CloudFrontの最適化
