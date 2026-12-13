# DEV 管理 E2E の専用ロール分離

`deploy.yml` の `post-deploy-e2e-dev`（Post-Deploy E2E Tests (DEV)）だけを、DEV の管理者ロールから
専用の最小権限ロールへ切り替える。対象は DEV のみで、PRD と他の6用途（DEV Plan、DEV Apply、
Admin build / deploy、Astro build / deploy）の環境・secret・権限は変えない。

> この文書の識別子はすべてプレースホルダ（`<DEV_ACCOUNT_ID>`、`<OWNER>/<REPO>`、`<REPOSITORY_ID>`、
> `<OWNER_ID>`、`<DEV_USER_POOL_ID>`）。実アカウント ID、実 ARN、secret の値を文書・コミット・ログに書かない。

## 1. 保証する範囲と保証しない範囲

**ロール名を変えるだけでは分離にならない。** 旧 DEV 管理者ロールの trust が `environment:dev` を
ワイルドカード（`StringLike`）で受けたままなら、`dev-e2e` の job もワイルドカードに一致しうる。
分離の前提は **旧 trust の `sub` を `repo:<OWNER>/<REPO>:environment:dev` の完全一致（`StringEquals`）に
狭めること**で、これを先に済ませる。

| 保証する | 保証しない |
| --- | --- |
| 現行コードの E2E job（`environment: dev-e2e`）が受け取る OIDC トークンでは旧管理者ロールの `sub` に一致しない | 同じリポジトリの任意の workflow / job が `environment: dev` を指定して管理者になること（現行の無保護 `dev`） |
| E2E job は専用 ARN 以外（旧 ARN、空、別アカウント、別ロール名、パス付き）を引き受ける前に失敗する | 過去の Deploy 定義の再実行や旧 branch からの実行（旧版は `environment: dev` と `AWS_ROLE_ARN` のまま） |
| 認証後の主体が想定 DEV アカウントの専用ロールと今回の run / attempt のセッションであることを確認する（主体は出力しない） | develop 上の別 job が `environment: dev-e2e` を指定して専用ロールを得ること（job 名は表示名で、IAM で job を固定できない） |
| ブラウザ実行（Playwright）に AWS 認証情報と OIDC トークン取得用の値を渡さない | job 内の他ステップが `id-token: write` で OIDC トークンを取得すること（環境変数の除去は隔離の根拠にならない） |

「新環境が管理者経路にならないこと」と「未承認 workflow を排除すること」は別の要件。後者まで
必要なら `dev` と `dev-e2e` に独立した承認（自己承認・管理者 bypass 禁止、実行元 SHA と定義の審査）を
追加する必要があり、承認者の確保・既存自動化・merge queue の60分 timeout への影響について所有者の
合意が要る。この段階では導入しない。

## 2. ロール契約

| 項目 | 旧 DEV 管理者ロール（変更は trust の縮小のみ） | 新 DEV E2E ロール |
| --- | --- | --- |
| 名前 | 既存のまま | `serverless-blog-dev-e2e`（**パスなし**。workflow は `arn:aws:iam::<DEV_ACCOUNT_ID>:role/serverless-blog-dev-e2e` との完全一致だけを受け付ける） |
| GitHub secret | `dev` 環境の `AWS_ROLE_ARN`（変更しない） | `dev-e2e` 環境の `AWS_DEV_E2E_ROLE_ARN` だけ |
| Principal | 既存の DEV GitHub OIDC provider | 同じ provider を共有（provider の新設・audience 追加はしない） |
| Action | `sts:AssumeRoleWithWebIdentity` のみ | 同左 |
| `token.actions.githubusercontent.com:aud` | `sts.amazonaws.com` | 同左 |
| `token.actions.githubusercontent.com:sub` | `repo:<OWNER>/<REPO>:environment:dev`（完全一致） | `repo:<OWNER>/<REPO>:environment:dev-e2e`（完全一致） |
| `token.actions.githubusercontent.com:ref` | 最小切替では条件を追加しない | `refs/heads/develop` |
| `token.actions.githubusercontent.com:environment` | 追加する場合は `dev` | `dev-e2e`（`sub` と重ねて明示する） |
| `repository_id` / `repository_owner_id` | 追加する場合は事前確認した不変 ID | `<REPOSITORY_ID>` / `<OWNER_ID>` に固定 |
| 条件演算子 | すべて `StringEquals`（AND） | 同左 |
| 最大セッション時間 | 既存のまま | 3600 秒以上（workflow は 1800 秒を要求） |

trust は従来の `StringLike` を **置換** する。新旧の併存、別 Allow、例外 `sub`、`...IfExists` は作らない。
両ロールの管理元はアプリの Terraform（`terraform/`）ではなく、既存の DEV IAM 管理元（現状は手動管理）。
このリポジトリの変更では IAM の実体を作らない・変えない。

### 新ロールの権限（モード別、和集合を常設しない）

`ssm:GetParameter` のみ。対象は `arn:aws:ssm:ap-northeast-1:<DEV_ACCOUNT_ID>:parameter/serverless-blog/dev/` に
次の相対名を連結した完全 ARN。`deploy.yml` の `DEV_E2E_ADMIN_SIGN_IN` に合わせて付け替える。

| 相対名 | 型 | enabled | disabled |
| --- | --- | --- | --- |
| `cdn/public-url` | String | 許可 | 許可 |
| `basic-auth/username` | String | 許可 | 許可 |
| `basic-auth/password` | SecureString（`alias/aws/ssm`） | 許可 | 許可 |
| `e2e/admin-email` | SecureString（`alias/aws/ssm`） | 許可 | **付けない** |
| `e2e/admin-password` | SecureString（`alias/aws/ssm`） | 許可 | **付けない** |
| `cognito/user-pool-id` | String | **付けない** | 許可 |

- disabled のときだけ `cognito-idp:AdminGetUser` を `arn:aws:cognito-idp:ap-northeast-1:<DEV_ACCOUNT_ID>:userpool/<DEV_USER_POOL_ID>` の1件に付ける。
  ユーザー単位の IAM 制限はできない。enabled へ戻すときは管理者2点を戻し、pool 読取と `AdminGetUser` を外す。
- KMS: SecureString は AWS 管理キー `aws/ssm` のため、`kms:*` や汎用の `kms:Decrypt`、顧客管理キーへの許可を付けない。
  直接復号まで防ぐ追加制限が必要なら、`kms:ViaService = ssm.ap-northeast-1.amazonaws.com` と
  `kms:EncryptionContext:PARAMETER_ARN` を上表の SecureString に限る条件を、条件違反の明示 Deny と併せて検証する
  （実 key policy は未確認）。IAM 事前検査案はこの明示 Deny（鍵、東京の SSM 経由、上表の SecureString 3件の
  暗号化コンテキスト以外を拒否）を含む。適用する場合はこの文書を案に合わせて更新する。顧客管理キーへの移行は別件。
- 付けない: `ssm:GetParameters`、`GetParametersByPath`、履歴・一覧・更新、STS `AssumeRole`、IAM、S3、DynamoDB、
  state、デプロイ、Cognito のユーザー管理変更、Cloudflare。`sts:GetCallerIdentity` は Allow 不要。
- 管理者のアプリ資格情報（`e2e/admin-*`）はアプリの admin グループに属する。IAM を縮小しても、その資格情報の悪用は
  アプリへの書き込みにつながる。E2E 側は読み取り検査だけに限定している（`tests/e2e/global-teardown.ts`）。

モード切替（enabled ⇄ disabled）は、先に運用側で認証停止・再開と IAM の付け替えを調整し、切替中は E2E を保留する。
不整合のときは SSM 読取か `AdminGetUser` が失敗し、job が失敗する（成功扱いにはならない）。

## 3. GitHub 側の設定（このリポジトリの変更では行わない）

- `dev-e2e` 環境を **job の初回実行より前に** 作成する。環境の自動作成に任せない（自動作成された環境には保護がない）。
- Deployment branches を **Selected branches: `develop` のみ**、タグは許可しない。
- `AWS_DEV_E2E_ROLE_ARN` を `dev-e2e` の environment secret に置く。repo / organization secret には置かない。
- `dev` 環境の `AWS_ROLE_ARN` は変更しない。`dev` を `develop` に制限すると PR と merge queue の DEV Plan が止まるため、
  この段階では制限しない。

## 4. workflow 側の検査（`.github/workflows/deploy.yml`）

- `on.push.paths` に `scripts/ci/dev_e2e_auth.py` を含め、認証補助の単独変更でも `develop` push で DEV Deploy と E2E が実行されるようにする
  （`scripts/ci/weekly_release.py` の判定や PRD 配信動作は変えない）。
- `detect-changes` の冒頭で、DEV の `workflow_dispatch` を `refs/heads/develop` 以外から拒否する。別 ref で Apply や
  配信を済ませた後で `dev-e2e` の E2E だけが止まる状態を作らない。PRD は従来どおり `main` 限定。
- E2E job は `environment: dev-e2e`、job ID・名前・依存・公開/管理テストの順序・成果物・summary は従来どおり。
- `Verify dedicated DEV E2E role`: `GITHUB_REF` が `refs/heads/develop`、secret が
  `arn:aws:iam::<DEV_ACCOUNT_ID>:role/serverless-blog-dev-e2e` と完全一致することを引き受け前に確認する。
  `<DEV_ACCOUNT_ID>` はリポジトリ内の既存定数 `scripts/rotate_dev_access.py` の `DEV_ACCOUNT` から読む（新しい識別子を
  workflow に書かない）。旧 `AWS_ROLE_ARN`、repo 変数、静的キーへのフォールバックはない。
- `Assume dedicated DEV E2E role (GitHub OIDC)`: `scripts/ci/dev_e2e_auth.py`（Python 標準ライブラリのみ）で引き受ける。
  `aws-actions/configure-aws-credentials` はこのジョブでは使わない。固定版（v6.3.1 で確認したように）は成功時に `AssumedRoleId`
  （ロール固有 ID とセッション名）を info ログに出し、マスクの対象外である。また OIDC の要求トークンが無いと SDK 既定の
  資格情報探索や `WEB_IDENTITY_TOKEN_FILE` 経由の別経路へ進む。補助スクリプトは次だけを行う。
  - `ACTIONS_ID_TOKEN_REQUEST_URL` / `_TOKEN`（`id-token: write`）が無ければ失敗する。環境変数のキー、トークンファイル、
    プロファイル、インスタンスメタデータなど他の認証元は見ない。STS 呼び出しは署名なしの `AssumeRoleWithWebIdentity`。
  - 初回 OIDC 要求の前に、`ACTIONS_ID_TOKEN_REQUEST_URL` が正規の HTTPS URL であり、ホストが
    `*.actions.githubusercontent.com`（DNS ラベル境界・最大 253 文字）、標準ポート（明示時は `:443` のみ）、
    `/` 始まりのパス、印字可能 ASCII のみであることを検証する（特定の 1 ホストやパス、`iss` との同一は仮定しない）。
    userinfo・`#` fragment・`\`・制御文字・非標準ポート・想定外ホストは外部呼出し 0 件で拒否する。`request_token` の制御文字も
    同様に拒否する。`OpenerDirector` は HTTPS のみ（`ProxyHandler` 除外・リダイレクト禁止）で構成し、プロキシ環境変数による
    迂回を防ぐ。
  - 呼び出し前に ref、専用 ARN、トークンの `aud`（`sts.amazonaws.com`）・`iss`・`sub`・`ref`・`environment`・
    `repository`・run / attempt を照合する（署名検証は STS が行う。これは事前の取り違え検出）。
  - セッション名 `GitHubActions-E2E-DEV-<run_id>-<run_attempt>`、1800 秒。応答の assumed-role ARN・
    `AssumedRoleId` の末尾・`SubjectFromWebIdentityToken`・`Audience`・`Expiration`（現在時刻より後）を照合する。
  - 識別子と秘密値（アカウント、要求トークン、JWT、アクセスキー、セッショントークン、ARN、`AssumedRoleId`）は
    `%` などを符号化して `::add-mask::` に登録し、表示するのは固定文だけ（HTTP / STS のエラー本文は出さない）。
    リダイレクトは追わない。
  - 一時認証情報は GitHub の環境変数（`GITHUB_ENV`）に書かず、`$RUNNER_TEMP/dev-e2e-aws/credentials`（ディレクトリ 0700、
    ファイル 0600、既存なら失敗）の `dev-e2e` プロファイルにだけ書く。ジョブ env の `AWS_SHARED_CREDENTIALS_FILE`、
    `AWS_PROFILE=dev-e2e`、`AWS_CONFIG_FILE=/dev/null`、`AWS_EC2_METADATA_DISABLED=true` で AWS CLI にこのファイルだけを使わせ、
    AWS を使う各ステップは許可リスト 5 変数（`AWS_REGION`、`AWS_CONFIG_FILE`、`AWS_PROFILE`、`AWS_EC2_METADATA_DISABLED`、
    `AWS_SHARED_CREDENTIALS_FILE`）以外の `AWS_*`（`AWS_ENDPOINT_URL*` や `AWS_CA_BUNDLE` を含む）、`ACTIONS_ID_TOKEN_*`、
    プロキシ・CA 上書き変数を `unset` する。
  - enabled は config ステップの最後に、disabled は検査ステップの終了時にファイルを消す。最後の
    `Remove DEV E2E AWS credentials`（`always()`）も消す。
- `Verify AWS principal is the dedicated DEV E2E role`: `sts get-caller-identity` の出力を生バイトで検査（NUL・制御文字・空値を
  シェル代入前に拒否）した上で、ARN が `arn:aws:sts::<DEV_ACCOUNT_ID>:assumed-role/serverless-blog-dev-e2e/<今回のセッション名>` と
  完全一致することを確認し、主体・アカウント・CLI のエラーは出力しない。
- SSM はパラメータごとの `get-parameter` のみ。取得失敗・空値・`None`・NUL を含む制御文字・改行を含む値（末尾の改行を含む。
  CLI が付与する末尾 1 個の改行のみを除去して値側の改行と区別）は、シェル変数へ格納する前かつマスク指示と `GITHUB_OUTPUT` より前に
  生バイト検査（`python3 -I`）で失敗させ、出力を書かない。値は 1 行に限るので出力に別の行を足せない。マスクは `%` を `%25` に
  符号化して重複なく登録する。AWS CLI の stderr は出さない。
- disabled の検査は pool ID も同じくシェル変数へ格納する前に生バイト検査（NUL・制御文字・非 ASCII を拒否、1 行かつ Cognito の
  pool ID に使える文字 `[A-Za-z0-9_-]{1,55}` のみ）を `AdminGetUser` の前に確かめる。`AdminGetUser` の応答も生バイトで `False` を
  確認してから処理し、SSM / Cognito のエラーは生 stderr を出さず固定文で失敗させ、`Enabled=False` の明示確認と未実施の明記は従来どおり。
- Public / Admin の Playwright 実行前に、そのシェルから `AWS_*` の全変数（認証情報、プロファイル、ファイルの場所、
  リージョン）と `ACTIONS_ID_TOKEN_REQUEST_*` を外す。enabled ではその時点で一時認証情報のファイルも消えている。

回帰検査: `tests/config/dev-e2e-iam.test.ts`（`scripts/ci/dev_e2e_auth.test.py` を含む）、
`tests/config/change-detection.test.ts`、`tests/config/dev-e2e-disabled.test.ts`、`tests/config/e2e-report-safety.test.ts`
（`bun run test:unit:config`）。

## 5. 残るリスク

- **旧版の再実行**: 切替前の Deploy run を Re-run すると旧定義（`environment: dev`、`AWS_ROLE_ARN`）で動き、E2E も
  管理者ロールで実行される。切替後は旧 run の再実行を禁止し、CloudTrail で E2E 由来の管理者セッションがないことを監視する。
- **任意の dev job**: 改変された workflow や PR / merge queue で実行されるコードが `environment: dev` と `id-token: write` を
  要求すれば管理者ロールに一致する。現行の `dev` 環境は無保護。補強は1節の独立承認か、旧 trust の `ref` を
  `refs/heads/develop`、`refs/pull/*/merge`、`refs/heads/gh-readonly-queue/develop/*` に限る方法（実 ref を検証してから）。
- **任意の develop job**: develop 上の別 job が `environment: dev-e2e` を指定すれば専用ロールを得る。専用ロールの権限を
  上表に限ることで影響を抑える。
- 管理者ロール（6用途）は新ロールや SSM を変更できるため、分離は「現行 E2E からの直接引受」に限る。
- 依存インストール後のステップも同じ job の `id-token` を使える。ブラウザ実行から環境変数を外すのは多重防御で、隔離の根拠ではない。
  disabled では Public 実行中も一時認証情報のファイルが残る（検査が Public の後のため）。外部 action・依存・ブラウザの間で
  強い隔離が必要ならジョブを分ける必要があり、資格情報の受け渡しと管理の手間が増える。

## 6. 移行手順

| 順序 | 内容と進行条件 |
| --- | --- |
| 0 所有者確認 | 旧ロールの管理元・担当者と SSO 復旧担当を特定し、既存 trust を再現可能な形で保存する。切替中の DEV push / dispatch と旧 run の再実行を止める合意を取る。 |
| 1 旧 trust の縮小 | 旧ロール1件の trust だけを `sub` 完全一致へ置換し、読み戻してワイルドカードの消滅を確認する。provider・付与ポリシー・他ロールは不変。この期間は E2E を走らせない（旧定義の E2E はまだ管理者）。既発行セッションは trust 更新では失効しないため、期限切れか失効措置を確認する。 |
| 2 新設 | 承認された管理元で `serverless-blog-dev-e2e` とモード別ポリシー、`dev-e2e` 環境（develop 限定）と `AWS_DEV_E2E_ROLE_ARN` を作る。provider 新設・アプリ Terraform・SSM 更新はしない。承認後に正負の引受テストを行う。 |
| 3 repo 切替 | この変更（workflow・スクリプト・テスト・文書）を `develop` 向け PR へ入れ、`merge_group` を経て取り込む。`scripts/ci/*` と `tests/config/*` を含むため、`ci-secure.yml`（`scripts/ci/detect-changes.sh ci`）は `terraform=true`・`go=true`・`astro=true`・`admin=true` を返し、同一 repo の `develop` 向け PR と `merge_group` では前提ジョブ成功時に旧 `dev` ロールを使う `terraform-plan-dev` が必須実行される（手順 1 の旧 trust 置換を先に済ませておく必要がある）。一方、`develop` への統合 push（`deploy.yml` の `scripts/ci/detect-changes.sh deploy`）では 11 パスすべてが Apply・配信コンポーネントの対象外（`infrastructure=false`・`admin=false`・`astro=false`）となり、infra / admin / astro の Apply・配信ジョブは skip されて `post-deploy-e2e-dev` だけが実行される。 |
| 4 完了確認 | PR / `merge_group` で 6 用途のうち DEV Plan が縮小後の旧 `dev` ロールで成功し、統合 SHA の `develop` push で E2E が新 `dev-e2e` ロールで成功することを確認する。push 後の DEV Apply・Admin build/deploy・Astro build/deploy（残り 5 用途）はこの差分だけでは skip されるため、対象パスの変更 push（または `develop` 上の `workflow_dispatch`）で別途確認する。CloudTrail でセッション名（run / attempt）・時間・対象を突合する。E2E から旧ロール、旧 `dev` から新ロール、非 develop / タグから新ロールが拒否されることを確認する。enabled は Public / Admin / 認証済み一覧の成功と SSM 5件、disabled は管理者2件の取得なし・`Enabled=false`・Admin 未実施。 |

## 7. 復旧（管理者ロールに戻さない）

1. 新規の Deploy 実行を止める。
2. DEV SSO の権限（`iam:GetRole`、`iam:UpdateAssumeRolePolicy`）で、旧ロールの trust を **最後に確認できた
   `environment:dev` 完全一致** の版へ戻す。追加した ID / ref 条件の誤りだけを取り除く。旧ワイルドカードへは戻さない。
3. 新ロール側の誤りは、新ロールの trust か専用ポリシーを修正する（必要なら新ロールを停止する）。
4. E2E を管理者ロールで動かすための単純な `git revert`（`environment: dev` と `AWS_ROLE_ARN` への復帰）は行わない。
   安全な版を用意できないあいだ、E2E は失敗のまま修正する。
5. 外部の管理元にも修正を反映し、自動再適用で戻らないことを確認する。
