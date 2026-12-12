# 管理画面のパスキー認証（Issue #677）

## 動作と設定範囲

通常のログインはメールアドレスとパスキーを使用する。パスキーを使えない場合は、
利用者が明示的にパスワードへ切り替え、既存の TOTP チャレンジを完了する。
パスキー失敗時にパスワード認証へ自動移行したり、未認証の状態でトークンを保存したりしない。

Security では、パスキー登録・追加・個別削除・全削除による OFF を提供する。
削除は確認画面を経由し、TOTP が有効なことを再確認する。パスキーの MFA 設定を
OFF にするだけでは資格情報は残るため、認証自体の OFF には削除を使う。

本番は MFA 必須を維持する（2026-09-23 ユーザー選択）。TOTP の OFF は表示するが
無効化し、理由を説明する。MFA 任意の DEV では、パスキーが一つもなく、利用者が
確認した場合だけ TOTP を OFF にできる。AWS が拒否した設定を成功扱いしない。
パスキー MFA には別方式の MFA が最低一つ必要なため、TOTP は代替手段として残す。
SMS・メール MFA の新規提供はこの変更の範囲外。

GetUser の公開仕様には WebAuthnMfaSettings.Enabled の読み戻しがない。
登録済み一覧を「MFA 有効」と同一視せず、MFA 利用の成功メッセージは有効化 API が
成功した直後だけ表示する。登録だけ成功した場合は一覧を取り直し、登録済みパスキーの
利用設定を再実行できる。ページを開いただけで設定を変更しない。

## 構成

- Cognito Essentials、USER_AUTH / WEB_AUTHN、本人確認 `required`。
- Pool: `FactorConfiguration=MULTI_FACTOR_WITH_USER_VERIFICATION`。
- User: TOTP 有効化後に `WebAuthnMfaSettings.Enabled=true`。
- RP ID は DEV `dev.boneofmyfallacy.net`、PRD `boneofmyfallacy.net` に分離する。
- Amplify の公開 API でパスキー登録・一覧・削除・認証を行う。
- Amplify 6.20 に不足する WebAuthn MFA 設定だけ、本人の access token で Cognito の
  公開 API を呼ぶ。ID token、IAM 認証情報、API レスポンスをログへ保存しない。

## 適用順序と Terraform の管理外設定

**本番 TOTP UI の公開、既存管理者の登録と新規 TOTP ログイン確認を先に完了する。**
ユーザーが承認した本番 MFA 必須化を、パスキー移行の前段で実行する。
本番 HCL の `ON` は #689 で既に取り込まれているため、重複する #687 のマージは不要。
旧スクリプトは「本番が既に ON」を要求するだけで初回適用経路がなく、
[本番 deploy 35832425373](https://github.com/okshin-yk-private/serverlessBlog/actions/runs/35832425373/job/107088013738)
が設定変更前に停止した。以下の初回フェーズで解消する。

AWS Provider は `FactorConfiguration` に未対応であり、この項目は Terraform plan に
現れない。Provider の MFA 更新がこの項目を欠落させる可能性があるため、通常の
`terraform apply` だけで導入を完了したとは扱わない。デプロイは次の順序で実行する。

1. PRD では `--require-production-mfa` を実行する。既に `ON` なら読み取りのみで終了。
   `OPTIONAL` の場合は、SMS ロールがあれば同一 ARN の実在、`admin` グループの全ページ、
   各有効管理者の `CONFIRMED`・TOTP 有効・TOTP 優先を読み取り確認する。
   対象管理者が0人、未登録者、未知の MFA 設定、TOTP 無効、MFA `OFF` は変更前に停止する。
   設定を再読込して変更がないことを確認し、既存 SMS/TOTP/Email/WebAuthn を保持したまま
   `SetUserPoolMfaConfig` で `MfaConfiguration` だけを `ON` にする。全設定の読み戻しが
   一致しない場合はパスキー移行へ進まない。利用者の MFA 選択や資格情報は変更しない。
   DEV では tier と MFA の設定を確認する。tier の更新が不要で WebAuthn の RP ID、
   本人確認必須、Factor がすでに一致する場合は、全体 plan で SMS 用 IAM を検査する。
   ロールと inline policy が両方とも `no-op` なら、個別の復旧と MFA の再設定を省略し、
   検査済みの全体 plan を使って手順4へ進む。
2. DEV で IAM の作成が必要なら全体 plan を破棄する。作成が必要な場合や tier・MFA を
   変更する場合は、Cognito への書き込み前に IAM 2件に限定した plan を検査する。
   作成が必要な場合だけ適用する。tier の変更が必要なら `enable_passkeys=false` の
   全体 plan で Essentials を先に準備する。
3. GetUserPoolMfaConfig の既存 MFA 設定を保持し、RP ID・本人確認必須・Factor を
   SetUserPoolMfaConfig で設定する。SMS を含む既存設定を送信し、読み戻しで全設定の
   一致を要求する。一致しなければ停止する。書き込み後には必ず新しい全体 plan を作成する。
   すべての全体 plan で、Provider の MFA API 呼出しを起こす6項目の差分・未知値やプールの
   作成・削除・置換を拒否する。DEV の全体 plan は SMS 用 IAM 2件が `no-op` の場合のみ適用する。
4. 許可した plan を適用し、Factor、MFA、RP ID、tier、Pool の第一要素、Client の
   `ALLOW_USER_AUTH` を再取得する。一致しない場合はデプロイ失敗とする。
5. 管理画面ビルドも同じ読み取り確認を要求し、確認済みの MFA policy とパスキー有効化を埋め込む。

実装: `scripts/deploy_passkey_infrastructure.sh` と `scripts/configure_passkey_mfa.py`。
CLI は新フィールドに対応した AWS CLI v2 が必要（ローカル 2.36.23 のモデルで確認）。
SSM の対象環境 pool/client ID、Cognito Describe/Get/SetUserPoolMfaConfig 権限が必要。
PRD の初回必須化には ListUsersInGroup / AdminGetUser と、既存 SMS ロールがある場合の
IAM GetRole 権限も必要。ユーザー名・メールアドレス・API の生レスポンスはログに出さない。
SSO・リージョン・環境を切り替えて検証失敗を回避したり、本番 MFA を任意に下げたりしない。
RP ID が既存値と異なる場合も停止し、資格情報を無効にする変更を自動適用しない。

本番での読み取り専用の事前確認は、対象アカウントの認証状態を確認したうえで
`python3 scripts/configure_passkey_mfa.py --environment prd --check-production-mfa-readiness`
を使う。CLI による登録状態の確認は、実際の TOTP 再ログイン試験の代わりにはならない。
初回の `ON` 化も Terraform plan 外の API 設定である。後続のパスキー移行が失敗しても
MFA を `OPTIONAL` に戻さず、既存のパスワード＋TOTP ログインを維持した状態で原因を確認する。

### DEV の SMS ロール復元

2026-09-23 の [DEV deploy](https://github.com/okshin-yk-private/serverlessBlog/actions/runs/35828952546/job/107076974079)
は `SetUserPoolMfaConfig` の `InvalidSmsRoleTrustRelationshipException` で停止した。
CloudTrail と IAM の読み取りで、プールの SMS 設定が参照するロールが `NoSuchEntity`
であることを確認した。後続の Terraform `UpdateUserPool` も同じ参照を再送するため、
ヘルパーで SMS を省略するだけでは解決しない。

`terraform/environments/dev/cognito_sms_recovery.tf` は同名・同 ARN のロールを復元する。
信頼先を Cognito サービス、既存 ExternalId、現在のアカウント、SSM にある DEV プールの
ARN に制限する。送信権限は対象リージョンの `sns:Publish`。直接 SMS 送信はトピック
ARN を持たないため `Resource = "*"` が必要になる。これは既存 SMS 送信能力を復元する
変更であり、送信が利用されれば SMS 料金が発生し得る。TOTP 設定や利用者の MFA 選択は変更しない。
PRD のロール復元は含めない。

ロールまたは inline policy の更新・削除・置換や、plan 上での検査対象の欠落・重複は拒否する。
復旧用の plan では対象外のリソース変更も拒否する。全体 plan で作成を検出してから復元する場合、
全体 plan を再作成するため、従来より時間がかかることがある。通常時の読み取り確認では
`SetUserPoolMfaConfig` による SMS 権限の検査や実際の SMS 配信は確認できない。

復元後も通常の全体 plan と MFA 読み戻しを必ず実行する。DEV のロール作成直後の IAM
伝播遅延に限り、SMS ロールの信頼・アクセス権エラーを最大6回、合計31秒の待機で再試行する。
解消しない場合は失敗とし、ログの操作名・AWS エラーコードで判断する。他のエラーは再試行しない。
リクエスト JSON、認証情報、AWS の生のエラー本文はログに出さない。

根拠: [AWS Cognito の SMS 用 IAM 設定](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-sms-settings.html)、
[AWS Provider 6.66 の UpdateUserPool 実装](https://github.com/hashicorp/terraform-provider-aws/blob/v6.66.0/internal/service/cognitoidp/user_pool.go)。

## 確認状況と残る受入条件

- DEV 読み取り: Essentials / MFA OPTIONAL / 第一要素 PASSWORD、TOTP 有効を確認。
- パスキー登録、本人確認付き署名、ログイン、設定有効化、削除は実 Amplify と
  Chromium の仮想認証器で検証する。AWS HTTP 応答は fixture であり、実 Cognito の
  新 MFA API の成功を証明する試験ではない。
- Terraform mock test、移行スクリプトの読み戻し・plan gate・失敗時停止を検証する。
- DEV で上記移行、実端末/1Password の登録、ログアウト後のパスキーログイン、
  パスワード＋TOTP への切り替え、キー追加・削除・全削除後の復帰を確認してから PRD に進む。
- 特に「WEB_AUTHN policy 有効化前の Factor 先行設定」と、MFA 必須下での利用者の
  WebAuthn 設定・最後のキー削除は実 Cognito での確認が必要。API 拒否を模擬試験で隠さない。
- 1Password の従来の自動サインインとの相互作用は実機確認対象。今回の変更だけで
  拡張機能側の問題が解消したとは判断しない。

一次資料:

- [AWS WebAuthnConfiguration](https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_WebAuthnConfigurationType.html)
- [AWS WebAuthnMfaSettings](https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_WebAuthnMfaSettingsType.html)
- [AWS SetUserMFAPreference](https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_SetUserMFAPreference.html)
- [AWS MFA とパスキーの条件](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-mfa.html)
- [Amplify パスキー管理](https://docs.amplify.aws/react/build-a-backend/auth/manage-users/manage-webauthn-credentials/)
