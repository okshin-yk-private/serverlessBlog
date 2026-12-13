# Auth Module

Cognito User PoolとApp Clientを管理するTerraformモジュールです。

## 概要

ブログプラットフォームのユーザー認証を提供する以下のリソースを作成・管理します:

- **User Pool**: Eメールベースサインイン、パスワードポリシー、MFA設定
- **App Client**: 認証フロー設定、トークン有効期限

## 使用方法

```hcl
module "auth" {
  source = "../../modules/auth"

  user_pool_name          = "serverless-blog-dev"
  environment             = "dev"
  mfa_configuration       = "OPTIONAL"
  password_minimum_length = 12

  tags = {
    Project     = "serverless-blog"
    Environment = "dev"
  }
}
```

## Requirements

| Name | Version |
|------|---------|
| terraform | ~> 1.14 |
| aws | ~> 6.0 |

## Providers

| Name | Version |
|------|---------|
| aws | ~> 6.0 |

## Resources

| Name | Type |
|------|------|
| aws_cognito_user_pool.main | resource |
| aws_cognito_user_pool_client.main | resource |

## Inputs

| Name | Description | Type | Default | Required |
|------|-------------|------|---------|:--------:|
| user_pool_name | Cognito User Pool name | `string` | n/a | yes |
| environment | Environment identifier (dev, prd) | `string` | n/a | yes |
| mfa_configuration | MFA configuration (OFF, OPTIONAL, ON) | `string` | `"OPTIONAL"` | no |
| password_minimum_length | Minimum password length | `number` | `12` | no |
| create_e2e_test_user | Create a Cognito user for post-deploy E2E tests (non-production only) | `bool` | `false` | no |
| e2e_test_user_enabled | Whether the E2E test user may sign in | `bool` | `false` | no |
| tags | Additional tags for resources | `map(string)` | `{}` | no |

## Outputs

| Name | Description |
|------|-------------|
| user_pool_id | Cognito User Pool ID |
| user_pool_arn | Cognito User Pool ARN |
| user_pool_client_id | Cognito User Pool Client ID |

## パスワードポリシー

| 設定 | 値 |
|------|-----|
| 最小長 | 12文字（デフォルト） |
| 大文字必須 | true |
| 小文字必須 | true |
| 数字必須 | true |
| 記号必須 | true |

## 認証フロー

App Clientで有効な認証フロー（管理画面はAmplify経由でCognitoに直接SRP/パスキー認証するため、
`ALLOW_USER_PASSWORD_AUTH`は無効化しています）:

- `ALLOW_USER_SRP_AUTH`: SRP認証
- `ALLOW_REFRESH_TOKEN_AUTH`: リフレッシュトークン
- `ALLOW_USER_AUTH`: パスキー認証（`enable_passkeys = true`の場合）

## トークン有効期限

| トークン | 有効期限 |
|---------|---------|
| Access Token | 1時間 |
| ID Token | 1時間 |
| Refresh Token | 7日 |

## E2E テストユーザーのサインイン可否

`create_e2e_test_user = true` で作成するテストユーザーのサインイン可否は
`e2e_test_user_enabled`（既定 `false`）で明示的に管理します。

- `aws_cognito_user` の `enabled` は provider 既定値が `true` で、refresh 時に実環境の値を読み込みます。
  未指定のままだと、Terraform 外で無効化したユーザーを通常の apply が再有効化します。
- `enabled` だけが異なる plan は、既存ユーザーへの in-place 更新（`AdminEnableUser` / `AdminDisableUser`）
  になります。ユーザーの置換、`admin` グループ所属、パスワード、SSM パラメータはこの差分では変わりません。
  他の差分が同時にある plan については、次節の世代管理と plan ガードを参照してください。
- 新規作成時は、`AdminCreateUser` の直後に `AdminDisableUser` が呼ばれます。このため作成から無効化までの
  短い間はユーザーが有効です。無効化が失敗した場合の扱い（tainted 判定と次回 apply での置換）は未検証です。
- DEV のデプロイは、サインインの再有効化を plan ガードで拒否します（後述）。再有効化するには
  `e2e_test_user_enabled = true` への変更とあわせて、ガード・workflow の `DEV_E2E_ADMIN_SIGN_IN`・
  対応するテストを同じ PR でレビューを受けて変更します。

## E2E パスワードの世代管理

パスワードは `random_password.e2e_admin`（生成器）の値です。Cognito のパスワードは、Terraform が
生成器の値を設定します。SSM `/serverless-blog/<env>/e2e/admin-password` は、作成時だけ Terraform が
生成器の値で作ります。それ以降、Terraform はこのパラメータを書き換えも削除・再作成もしません
（`ignore_changes = [value]`）。

生成器の値が変わるのは、DEV の手動回転入口（`rotate_dev_access=true` の Deploy）が
`-replace=module.auth.random_password.e2e_admin[0]` を指定したときだけです。
これは plan ガード付きの運用での保証です。生成器の設定変更、欠落、ガードを通らない直接の apply には
同じ保証はありません。

- **通常の apply:** SSM が外部で書き込まれた世代（B）でも、refresh で B を読み込むだけで、
  生成器の旧世代（A）への update は計画されません。Cognito のパスワードは provider が読み戻さないため、
  state の値と設定値が一致している限り送信されません。
- **明示回転:**
  1. `rotate_dev_access.py prepare` が、Basic 認証のパスワードを変える前に次を確認します。
     - E2E ユーザー、pool、ユーザー名パラメータが一致すること。
     - `Enabled` が意図した状態（DEV では `false`）であること。
     - SSM パラメータが 1 件だけ存在する SecureString であること。現在の値・版・KeyId・Tier を記録します。
     - state 上の生成器と Cognito のパスワード記録が、後述の再開可能な関係にあること。
  2. 最終 plan では、生成器が置換され、既存ユーザーのパスワードだけが in-place で更新されます。
     SSM は no-op で、削除・再作成は計画されません。
  3. 最終 apply の成功後にだけ、`rotate_dev_access.py sync-e2e` が次を順に行います。
     - Terraform の記録で、Cognito に新しい生成器の値が設定されたことを確認します。
     - SSM の値と版が prepare 時から変わっていないこと、KeyId と Tier が同じであることを確認します。
     - 同じパラメータを `PutParameter`（`Overwrite`、同じ KeyId・Tier）で上書きします。
     - 読み戻して、値と版（+1）を確認します。

     タグと版の履歴は残ります。PutParameter は版条件付きの更新ではないため、回転中に外部の書込みを
     止めておく必要があります。
  4. `verify` は、SSM の値が Terraform の記録する Cognito パスワードと同じ新世代であること、
     global sign-out、`Enabled` が変わっていないことを確認します。Cognito はパスワードを返さないため、
     実際のパスワード一致は確認していません。
- **DEV の plan ガード:** `scripts/rotate_dev_access.py guard-plan` を、tier-upgrade、SMS 復旧
  （targeted）、最終 plan のすべての適用段階で apply 前に実行します。次の plan は、値を出力せずに拒否します。
  - SSM の書込み・削除・再作成・型変更（タグのみの更新は許可）。
  - 通常段階での生成器・Cognito パスワードの変更。
  - ユーザーの識別子（username、pool、sub）の変更。
  - 意図した状態（`DEV_E2E_ADMIN_SIGN_IN`）と異なる `enabled`。
  - E2E リソースの作成・削除・欠落。
- **途中で止まった場合（ユーザーは無効のまま、旧値への復帰はしない）:**

  | 状態 | 扱い |
  |------|------|
  | prepare の確認で停止 | 何も書き込んでいません。原因を解消してから再実行します |
  | apply 前に停止（Basic の SSM だけ新値） | 通常の Deploy で現在の SSM の Basic 値を反映します。E2E は通常ガードを通ります |
  | apply が途中で失敗（生成器だけ新値 C、Cognito の記録は A、SSM は B） | 通常 Deploy はガードで止まります。C は未公開なので、次の明示回転が再開として受け付け、さらに新しい世代へ進めます |
  | apply 成功後に sync-e2e が失敗（Cognito は C、SSM は B） | 通常 Deploy は通ります（SSM と Cognito は不一致のまま）。次の明示回転で両方を新しい世代へ進めます |
  | 別判断が必要 | SSM パラメータの欠落、state の Cognito パスワード記録の欠落、生成器の値が SSM に公開済みなのに Cognito の記録と異なる場合、対象の不一致。いずれも Basic を変える前に停止します |
  | Basic の SSM だけ新値で、エッジが旧値のまま E2E も止まっている場合 | 通常 Deploy は E2E ガードで止まり、明示回転はプローブで止まります。別途承認された復旧が必要です |

- **残る制約:**
  - pipeline を通さない直接の `terraform apply` では、ガードは働きません。
    - SSM パラメータを外部で削除した場合は、作成時に生成器の値が書かれます。
    - Cognito ユーザーを外部で削除した場合も、再作成時に生成器の値が書かれます。
    - state の `password` が欠落している場合は、生成器の値への update が計画されます。
  - 無効ユーザーに対する `AdminSetUserPassword` と `AdminUserGlobalSignOut` の成否は、実環境で未確認です。

## 既存リソースのインポート

```hcl
# import.tf
import {
  to = aws_cognito_user_pool.main
  id = "ap-northeast-1_XXXXXXXXX"  # User Pool ID
}

import {
  to = aws_cognito_user_pool_client.main
  id = "ap-northeast-1_XXXXXXXXX/YYYYYYYYYYYYYYYYYYYYYYYYY"  # {user_pool_id}/{client_id}
}
```

## セキュリティ考慮事項

- MFAはデフォルトでOPTIONAL（ユーザー選択可能）
- パスワードポリシーは厳格に設定
- App ClientはクライアントシークレットなしでSPA向けに設定

## 関連モジュール

- [api](../api/README.md) - Cognito AuthorizerによるAPI保護
- [lambda](../lambda/README.md) - 認証関連Lambda関数
