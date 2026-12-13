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

### GitHub OIDC認証の設定

GitHub ActionsからAWSへ安全に認証するため、OIDC（OpenID Connect）を使用します。

> **OIDC認証の仕組み**: GitHub Actionsワークフロー内で`aws-actions/configure-aws-credentials@v4`アクションを使用することで、長期的なアクセスキーを保存せずに、短期的なAWS認証情報を自動的に取得できます。ワークフロー実行時にGitHubが発行するOIDCトークンを使用して、AWSのSTSサービスからセッション認証情報を取得します。
>
> 例外として DEV の管理 E2E（`post-deploy-e2e-dev`）はこのアクションを使わず、`scripts/ci/dev_e2e_auth.py` が GitHub OIDC だけで専用ロールを引き受ける（[dev-e2e-iam.md](dev-e2e-iam.md)）。

**設定済みの機能**:
- ✅ `.github/workflows/deploy.yml`でOIDC認証を設定済み
- ✅ `permissions: id-token: write`でOIDCトークン取得権限を付与
- ✅ AWS STSで現在のアカウントIDを自動取得
- ✅ セキュアな短期セッション認証（role-session-name付き）

#### 1. AWS IAMでOIDCプロバイダーを作成

1. AWSコンソールでIAMサービスを開く
2. 「IDプロバイダー」→「プロバイダーを追加」をクリック
3. 以下の設定でOIDCプロバイダーを作成：
   - **プロバイダーのタイプ**: OpenID Connect
   - **プロバイダーのURL**: `https://token.actions.githubusercontent.com`
   - **対象者**: `sts.amazonaws.com`

#### 2. IAMロールの作成

##### dev環境用IAMロール

1. AWSコンソールでIAMサービスを開く
2. 「ロール」→「ロールを作成」をクリック
3. 信頼されたエンティティタイプ：「ウェブアイデンティティ」を選択
4. IDプロバイダー：`token.actions.githubusercontent.com` を選択
5. Audience：`sts.amazonaws.com` を選択
6. 「次へ」をクリック
7. 以下のポリシーをアタッチ：
   - `AdministratorAccess`（開発環境の場合）
   - または、最小権限ポリシー（後述）
8. ロール名：`GitHubActions-Deploy-Dev-Role`
9. 信頼関係を編集して、GitHubリポジトリを指定：

DEV の job は `environment: dev` を指定するため、OIDC トークンの `sub` は ref ではなく
`repo:YOUR_ORG/YOUR_REPO:environment:dev` になる。ワイルドカード（`StringLike`）にせず完全一致で指定する。
`dev` 以外の環境（後述の `dev-e2e` を含む）がこのロールに一致してはならない。

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::ACCOUNT_ID:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": "repo:YOUR_ORG/YOUR_REPO:environment:dev"
        }
      }
    }
  ]
}
```

##### DEV 管理 E2E 用 IAM ロール

`post-deploy-e2e-dev` だけは管理者ロールを使わず、専用の最小権限ロール `serverless-blog-dev-e2e`
（パスなし、`ssm:GetParameter` を対象パラメータに限定）を `dev-e2e` 環境から引き受ける。trust の `sub` は
`repo:YOUR_ORG/YOUR_REPO:environment:dev-e2e`、`ref` は `refs/heads/develop`。権限・切替・復旧は
[dev-e2e-iam.md](dev-e2e-iam.md) を参照。上の DEV ロールの `sub` を完全一致に狭めることが分離の前提。

##### prd環境用IAMロール

同様の手順でprd環境用のIAMロールを作成します。信頼関係の`sub`条件を`main`ブランチに変更：

```json
"token.actions.githubusercontent.com:sub": "repo:YOUR_ORG/YOUR_REPO:ref:refs/heads/main"
```

#### 2. GitHub Variables の設定

1. GitHubリポジトリの「Settings」→「Secrets and variables」→「Actions」を開く
2. 「Variables」タブで以下の変数を追加：
   - **Name**: `AWS_REGION`
   - **Value**: `ap-northeast-1`（または使用するリージョン）

> **Note**: AWS Account IDはワークフロー内でOIDC認証後に自動的に取得されるため、Secretsに保存する必要はありません。

#### 3. GitHub Environmentsの設定

> **DRY原則**: 各環境に同じ名前（`AWS_ROLE_ARN`）のSecretを設定することで、ワークフロー定義を簡潔に保ちます。

##### dev環境

1. GitHubリポジトリの「Settings」→「Environments」を開く
2. 「New environment」をクリック
3. Name: `dev`
4. 「Configure environment」をクリック
5. 「Environment secrets」で以下のシークレットを追加：
   - **Name**: `AWS_ROLE_ARN`
   - **Value**: dev環境のIAMロールARN（例: `arn:aws:iam::123456789012:role/GitHubActions-Deploy-Dev-Role`）

##### dev-e2e環境（DEV 管理 E2E 専用）

1. Name: `dev-e2e`（job の初回実行より前に作成し、自動作成に任せない）
2. Deployment branches: **Selected branches** で `develop` のみ（タグは許可しない）
3. 「Environment secrets」で以下のシークレットだけを追加：
   - **Name**: `AWS_DEV_E2E_ROLE_ARN`
   - **Value**: 専用ロール `serverless-blog-dev-e2e` の ARN（パスなし）
4. `AWS_ROLE_ARN` はこの環境に置かない。workflow は `AWS_DEV_E2E_ROLE_ARN` が DEV アカウントの専用ロールと
   完全一致しない場合に失敗し、他の ARN へフォールバックしない（[dev-e2e-iam.md](dev-e2e-iam.md)）。

##### prd環境

1. Name: `prd`
2. 「Environment protection rules」を有効化：
   - ☑ **Required reviewers**: レビュアーを追加（承認者）
   - ☑ **Wait timer**: 必要に応じて待機時間を設定（例: 5分）
3. 「Environment secrets」で以下のシークレットを追加：
   - **Name**: `AWS_ROLE_ARN`（dev環境と同じ名前）
   - **Value**: prd環境のIAMロールARN（例: `arn:aws:iam::987654321098:role/GitHubActions-Deploy-Prd-Role`）

**ポイント**:
- 両環境で同じSecret名（`AWS_ROLE_ARN`）を使用（例外: DEV の管理 E2E は `dev-e2e` 環境の `AWS_DEV_E2E_ROLE_ARN`）
- ワークフロー内でEnvironment名が動的に決定される（develop → dev, main → prd）
- 各Environmentから適切なARNが自動的に読み込まれる

## デプロイワークフロー

### ワークフローの特徴（DRY原則）

`.github/workflows/deploy.yml`は、DRY（Don't Repeat Yourself）原則に基づいて設計されています：

**主な特徴**:
- ✅ **Terraform管理インフラ**: dev/prd環境を`terraform/environments/`で管理
- ✅ **Go Lambdaビルド**: バイナリの完全一致キャッシュがない場合、`make -C go-functions build` で先頭の `posts/create` をビルドして AWS SDK などの共通依存をコンパイルし、残りを最大2関数ずつ並列ビルドする。CI と Deploy では Lambda 専用の `lambda-go-linux-arm64-*` キーで Go モジュールとビルドキャッシュを保存する。キーにはランナーの OS・アーキテクチャと `go.mod`・`go.sum`・`Makefile` のハッシュを含め、依存監査のキャッシュと分離する。
- ✅ **動的な環境判定**: ブランチ名から環境を自動決定（develop → dev, main → prd）
- ✅ **共通のSecret名**: 各環境で`AWS_ROLE_ARN`という同じ名前を使用

**動作フロー**:
```
develop ブランチ push → Environment: dev → secrets.AWS_ROLE_ARN (dev環境のARN)
                      → (E2E のみ) Environment: dev-e2e → secrets.AWS_DEV_E2E_ROLE_ARN (専用ロール)
main ブランチ push → Environment: prd → secrets.AWS_ROLE_ARN (prd環境のARN) + 手動承認
```

### 自動デプロイフロー

1. `develop` 向け PR とマージキューで `.github/workflows/ci-secure.yml` が検証を実行する。
2. マージ後、対象パスに変更のある `develop` への push で `deploy.yml` が DEV に、`main` への push で承認を経て PRD にデプロイする。
3. 同じブランチの直近の成功した push デプロイを基準に対象を判定する。インフラが対象なら Lambda の復元またはビルド後に Terraform を実行する。
4. インフラ反映が成功、または対象外の場合に、対象の Admin と Astro を並行してビルド・配信する。公開サイトの配置と検証は [atomic deployment](atomic-public-deployment.md) を参照。

### Terraform の工程別計測

`Terraform Apply` ステップの `terraform-deploy-phase` ログには工程名（`phase`）、経過ミリ秒（`durationMs`）、成否（`status`）を出力する。DEV の SMS 復旧は `sms-recovery-*`、必要時の Cognito ティア変更は `tier-upgrade-*`、本適用は `final-*` で区別する。MFA の設定・再確認も個別に記録する。

`*-show` は保存した plan ごとに1回の `terraform show -json` の所要時間。出力には平文の認証情報が含まれ得るため、権限 `0700` の一時ディレクトリ内に `0600` で保存する。`*-backup-check`、`*-mfa-check`、必要時の `final-rotation-capture`、`*-summary` は同じ JSON を読み込む。JSON は apply 前に削除し、失敗時も終了処理でディレクトリごと削除する。キャッシュや成果物には保存しない。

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
