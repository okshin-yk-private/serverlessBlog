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

パスワードは `random_password.e2e_admin`（生成器）の値です。Cognito のパスワードと
SSM `/serverless-blog/<env>/e2e/admin-password` は、どちらもこの値から作られます。
生成器の値が変わるのは、明示的な回転（`-replace=module.auth.random_password.e2e_admin[0]`）の
ときだけです。ユーザーを作り直しても、生成器の値は再生成されません。

- **通常の apply:** SSM には `ignore_changes = [value]` を設定しています。そのため、Terraform 外で
  書き込まれた新しい世代を refresh で読み込んでも、生成器に残る以前の世代へ書き戻す update は
  計画されません。Cognito のパスワードは provider が読み戻さないため、state の値と設定値が一致して
  いる限り送信されません。
- **明示回転:** SSM には `replace_triggered_by` を設定しています。生成器が置換されると SSM パラメータも
  作り直され（削除後に作成）、Cognito のパスワードと同じ新しい世代が書き込まれます。
  `ignore_changes` は作成時の値には作用しません。
- **DEV の plan ガード:** `scripts/rotate_dev_access.py guard-plan` を、tier-upgrade、SMS 復旧
  （targeted）、最終 plan のすべての適用段階で apply 前に実行します。次の plan は、値を出力せずに拒否します。
  - 通常の段階で生成器・SSM パスワード・グループ所属・ユーザー名・Cognito パスワードを変える plan。
  - E2E リソースの作成・削除・置換・欠落・再有効化を含む plan。
  - 回転時に SSM と Cognito が同じ新しい世代へ移らない plan。
- **回転の事前確認:** Basic 認証のパスワードを変える前に、`rotate_dev_access.py prepare` が次を確認します。
  - state 上の E2E ユーザー、pool、ユーザー名パラメータが一致すること。
  - state の Cognito パスワードが生成器と一致すること。
  - `Enabled` が意図した状態（DEV では `false`）であること。

  SSM が外部で書き込まれた世代のままでも、回転は旧値に戻さず新しい世代へ進みます。
- **途中失敗:** 片方だけが新しい世代になった場合でも、ユーザーは無効のまま停止します。
  旧値への復帰や再有効化はしません。通常のデプロイは、Cognito パスワードの差分をガードで拒否します。
  復旧は、もう一度明示回転して両方をさらに新しい世代へ進めます。
- **残る制約:**
  - pipeline を通さない直接の `terraform apply` では、ガードは働きません。
    - SSM パラメータを外部で削除した場合は、作成時に生成器の値が書かれます。
    - Cognito ユーザーを外部で削除した場合も、再作成時に生成器の値が書かれます。
    - state の `password` が欠落している場合は、生成器の値への update が計画されます。
  - 回転では SSM パラメータを作り直すため、パラメータの履歴は引き継がれません。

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
