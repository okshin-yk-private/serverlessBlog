# 週次の本番リリース

通常リリースの予定は土曜09:00 JSTです。GitHubの混雑で起動が遅れたり、その週の定期実行が発生しなかったりする場合があります。

| Actionsでの起動方法                   | 実行可能時間（JST）    | 動作                                                                                         |
| ------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------- |
| 定期実行（`schedule`）                | 土曜09:00以上12:00未満 | 差分と検査条件を満たせば、自動でリリースPRを作成・マージする。                               |
| 手動の `operation=diagnostic`（既定） | 随時                   | `main`の保護、両ブランチのSHA、tree差分の有無、DEV証跡を読み取る。                           |
| 手動の `operation=fallback`           | 土曜10:00以上12:00未満 | 通常の書き込みジョブが未開始で差分があるとき、指定した個人の承認後に同じリリース処理を行う。 |

リリース処理が書き込みを行うのは`develop`での初回実行かつ`WEEKLY_RELEASE_MODE=enabled`のときに限ります。Re-runではリリース処理を再開できません。run作成時と各書き込み要求の直前に、同じ土曜の該当時間帯かを確認します。

対象はDependabotだけでなく、開始時点の`develop`に含まれる機能・インフラ変更全体です。
本番のデプロイ後Smoke Testは既存Deploy workflowで実行します。
マージ後のデプロイ失敗を自動revertする仕組みはありません。

リポジトリの「Allow auto-merge」はagentのdevelop PR（`enqueue_pr.py --auto`）向けに
有効化されています。このcontrollerはdevelop→mainのPRが既存のnative Auto-merge予約を
持つ場合は引き続き拒否するため（`auto_merge is None`）、このPRへ`--auto`で予約しては
いけません。

## 通常起動が遅れたときの操作

1. Actionsの **Weekly Production Release** で、当日の `develop` の定期実行と `release` ジョブを確認する。通常ジョブが開始・完了していれば、そのrunを追う。未開始を判定できない場合も予備経路を止める。差分の有無は **Run workflow** でブランチ `develop`、既定の `diagnostic` を選んで確認できる。
2. 土曜10:00以降も通常ジョブが未開始で、未リリース差分があれば、同じworkflowの **Run workflow** で `develop` と `fallback` を選ぶ。`inspect` は両ブランチのtreeが同じなら、承認を求めずタグ・ブランチ・PRを作らずに終了する。
3. 承認者はそのrunの Summary にある **Requested weekly fallback** を開く。`run` が開いているrun ID、`date` が当日のJST日付、`environment` が専用EnvironmentのIDであることを確認する。`base`（マージ前の `main`）と `source`（対象の `develop`）のコミットを比較し、`base_tree` と `tree` を含めて今回本番へ出す内容を確認する。一致した場合に限り、同じrunの **Review deployments** から `weekly-release-fallback` を承認する。**この承認により、後続検査を通過するとコントローラーがPRをマージし、対象パスに変更があれば本番デプロイが始まる。** 後続のDeploy workflowに適用される `prod` Environmentの保護ルールは別途有効になる。
4. 承認待ちは共通ロックの外にある。承認中に通常実行が先行する場合があるため、予備の `release` はロック取得後に時刻と当該runの承認履歴を検査する。書き込み直前に両ブランチのSHA・tree、通常ジョブの状態を再照合する。差分が消えれば無変更で終了し、差分が残ったまま承認対象が変わった場合、通常ジョブが開始した場合、または判定不能の場合は停止する。

## リリースの流れ

1. `main`の保護と現在の`develop`・`main`のSHAを確認する。
2. treeが同じなら差分なしで終了。既存のmain向けPRがあれば重複作成せず停止する。
3. 最新DEV Deployの成功と、公開サイト・管理画面のデプロイ後E2Eステップの成功を確認する。
   原則として対象develop SHAの実行が必要。docsなど明示した管理用ファイルだけが
   後から変更されている場合は、その祖先SHAの成功を再利用し、PR本文に記録する。
   アプリ・依存・Terraform・デプロイ設定・E2E等が変わっていれば再利用しない。
   手動DEV Deployを証跡にする場合は、Infra・Admin・Astroすべてのデプロイ成功が必要。
   E2Eのjob/step自体がskippedなら不合格。テスト内の個別skip数はこのcontrollerでは解析しない。
4. 通常・予備とも、固定したdevelop SHAに `refs/tags/weekly-release-slot/YYYY-MM-DD`（JST日付）を新規作成する。その日付タグを取得できた実行だけが `release/weekly-YYYY-MM-DD-<run-id>` を同じSHAから作る。
   固定したmain SHAをこの一時ブランチに通常mergeし、両SHAの祖先関係と
   **候補treeが元developと完全に一致すること**を確認する。競合・内容の不一致は停止。
   `develop`自体の書き換え、force push、`ours`による競合の強制解決は行わない。
5. この一時ブランチからmainへPRを作り、候補SHAの最新の3つのworkflowと必須jobを待つ。
   - CI / All CI Checks Passed
   - Security Scan / Security Scan Summary
   - Dependency Update Security / Dependency Update Security Gate
6. mainとdevelop、候補SHA、DEV結果、必須チェック、main保護を再取得する。
   変化・失敗・`no-automerge`ラベルがあれば停止する。
7. 全条件を満たせば、期待するhead SHAをREST APIに指定して**merge commit**でマージする。
   長期ブランチの祖先関係を維持するためsquash/rebaseは使わない。マージ後のmain pushがDeploy workflowのパス条件に一致すると、PRD Deployが起動する。

PR作成後の待機上限は45分です。両経路ともマージ直前に時刻を再確認し、12:00 JST以降はマージ要求を送りません。待機中にdevelopが進んだ場合も停止します。停止後の扱いは[日付タグ取得後の復旧](#日付タグ取得後の復旧)を参照してください。

## 保護と権限

mainにはPR経由の変更、上記3チェック（GitHub Actions App ID 15368に固定）、
strict（最新baseとの同期）、管理者にも適用、force pushと削除の禁止を設定します。
`Dependency Update Security`はdevelopとmainの両方で実行します。

既存のリポジトリ限定GitHub Appを利用し、権限を追加しません。
Contents/Pull requests write、Actions/Checks/Administration readが必要です。
App tokenはPR検査には渡さず、信頼したdevelop上のcontrollerだけが使います。
PRのコード・artifact・cacheはcontrollerで実行しません。
Appにbypass権限は付与せず、GitHubの保護に従います。
GitHub標準のAuto-merge予約は使わないため、予約が翌日以降に残ることはありません。

### 予備経路を有効にする前の確認

- **Environment** — 2026-12-12のOKS-28レビュー時点では `weekly-release-fallback` は未作成。運用開始には、デプロイ可能なブランチを `develop` に制限し、管理者による保護ルールのbypassを無効にする。Required reviewersに少なくとも1人の個人ユーザーを直接登録する。未作成、ルール未設定、チームのみ、当該runに対応する承認記録がない場合はいずれも停止する。設定変更はリポジトリ所有者の承認を得て行う。
- **認証とAPI** — 本番から隔離した許可済みリポジトリで、読み取り用AppトークンがEnvironmentのID・必須レビュアールール・ジョブ一覧を取得でき、組み込みの `GITHUB_TOKEN` とリリース用Appトークンで同じrunのEnvironmentと承認履歴を照合できることを実測する。書き込み用トークンの発行は組み込みトークンでの照合後。実AppでのEnvironment取得と、待機中の通常ジョブで `status=queued`、`started_at=null`、`conclusion=null` が実際に返るかは未測定。通常runがまだ登録されていない場合、またはrunが `queued` でジョブ一覧が空の場合も未開始として扱う。
- **日付タグ** — `weekly-release-slot/*` を対象とするタグのrulesetで更新と削除を禁止し、管理者やAppにbypassを許さない。隔離先でリリース用Appによる新規作成、同名タグの二重作成拒否、更新・削除の拒否を確認する。タグを残すことで、マージ後にdevelopが進んでも同日の二重リリースを防ぐ。

## 日付タグ取得後の復旧

日付タグはその週の処理を1件のrunが引き受けた記録です。タグ取得直後の障害でも残るため、当日に新しく通常・予備実行を起動しても引き継げません。**再試行のためにタグを削除・移動したり、別名タグで処理を続けたりしないでください。**

1. **まず読み取りだけで到達点を特定する。** 当日の通常・予備runのURLとID、最終成功ステップ、日付タグのSHA、一時ブランチ、対応するmain向けPR（open・closed・merged）を照合する。PRがあれば本文のrunリンク、候補SHA、DEV証跡と照合する。APIがタイムアウトした場合も、GitHub上の状態で操作の成否を確かめる。
2. **マージ済みなら、同じ変更を再リリースしない。** PRのマージSHA・treeとmainの履歴を照合し、そのSHAのDeploy起動条件、該当するPRD Deploy・Smoke Testの結果を追う。デプロイ失敗時の再デプロイやrevertは別の本番操作として、対象SHAと影響を示し、所有者の明示承認を得る。
3. **未マージなら、原因を記録して原則は次の週次枠を待つ。** タグだけ、一時ブランチだけ、または未マージPRが残る場合がある。既存のmain向けPRは次回も新規作成を妨げるため、必要なクローズや片付けは所有者の判断で行う。緊急の手動復旧には、現在のmain・develop・候補SHA、差分、DEV証跡、必須チェック、他の実行が書き込み中でないことを再確認し、対象と実施時刻を示して本番マージの明示承認を別途得る。この手順による復旧も該当時間帯内に限り、時間切れなら次の週次枠に繰り越す。元の予備runの承認は流用しない。到達点や二重実行の有無を確定できない場合は停止を維持する。

## 停止

- `WEEKLY_RELEASE_MODE=dry-run`へ戻すと次回以降は読み取り専用になる。
- 既に開始した実行には変数変更が即時反映されないため、実行中のworkflowもキャンセルする。
- PR単位では`no-automerge`を付ける。ただし最終API呼び出しと同時の操作は原子的でない。
- 緊急時はAppのインストール停止・token失効を行う。Dependabot自動マージも同じAppのため停止する。

この設定はCIが捕捉しない互換性問題、未知の脆弱性、悪意あるコードを保証しません。
Security Scanの成功と検出件数ゼロは別です。追加ゲートは新規・変化した既知のHigh/Criticalと
検出可能な秘密情報を停止し、既存の同一検出を安全と認定するものではありません。

## 検証と一次資料

`bun run test:unit:config`、Python挙動テスト、actionlint、変更ファイルのformat/lintを実行します。
手動の `diagnostic` で確認できるのはApp認証・main保護・両ブランチの内容差分・DEV証跡です。Environmentの実承認、待機中ジョブのAPI応答、タグ保護は、上記の隔離先で個別に確認します。

実装と照合する際は[週次workflow](../.github/workflows/weekly-production-release.yml)、[週次コントローラー](../scripts/ci/weekly_release.py)、[Deployの起動条件](../.github/workflows/deploy.yml)、[非本番の挙動テスト](../tests/config/weekly_release_test.py)を参照してください。

- [GitHub schedule仕様](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)
- [GitHub branch merge API](https://docs.github.com/en/rest/branches/branches#merge-a-branch)
- [GitHub SHA条件付きPR merge API](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request)
- [GitHub長期ブランチのマージ方式](https://docs.github.com/en/pull-requests/reference/pull-request-merges)
