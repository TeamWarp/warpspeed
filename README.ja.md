<div align="center">

<img src="docs/assets/warpspeed.png" alt="Warpspeed" width="400">

**開発のスピードを落とさずに、コードレビューと承認を自動化。**<br>
Warpspeed はプルリクエストの変更内容を確認し、バグが見つからなければ自動で承認します。

[はじめに](#はじめに) · [設定例](#設定例) · [セットアップ](#セットアップ) · [設定リファレンス](#warpspeedyml-の設定)

</div>

<p align="center">
  <a href="README.md">English</a> |
  <a href="README.zh.md">简体中文</a> |
  <a href="README.ja.md">日本語</a>
</p>

## はじめに

1. **[Warpspeed をクローンし](#1-warpspeed-をクローンする)**、`bun install` で依存パッケージをインストールします。
2. **[GitHub App を作成し](#2-github-app-を作成する)**、必要な権限を付与します。
3. **[環境変数を設定します](#3-環境変数を設定する)**。`.env.example` を `.env` にコピーし、GitHub App の認証情報、Webhook シークレット、Anthropic API キーを入力します。
4. **[Cloudflare にデプロイし](#4-cloudflare-にデプロイする)**、GitHub App の Webhook URL を `<Worker URL>/webhooks/github` に設定します。
5. レビュー対象のリポジトリに **[GitHub App をインストールします](#5-github-app-をインストールする)**。
6. [`warpspeed.yml`](warpspeed.yml) で **[リポジトリを設定します](#6-リポジトリを設定する)**。まずは `mode: observe` で、自動承認せずにルールの動作を確認しましょう。
7. プルリクエストのコメントで App にメンションし、**[最初のレビューを依頼します](#7-最初のレビューを依頼する)**。

## 設定例

以下のいずれかの例を、リポジトリのルートにある `warpspeed.yml` にコピーしてください。

> [!TIP]
> どの例でも `mode: observe` にすると、Warpspeed がどのプルリクエストを承認するか確認できます。実際に承認したり、マージをブロックしたりすることはありません。

### 小さな変更を自動で承認する

変更が 250 行以内でレビューに合格したプルリクエストを、Warpspeed が自動で承認します。行数は追加と削除の合計です。

```yaml
version: 1
mode: enforce

review_policy:
  run: every_push

rules:
  - name: All changes
    paths: ["**"]
    auto_approve: { max_lines: 250 }
```

| プルリクエストの内容 | 結果 |
| --- | --- |
| 200 行を追加し、50 行を削除 | レビューに合格すれば自動承認 |
| 200 行を追加し、51 行を削除 | 人による承認が必要 |

### 重要なファイルの変更には人による承認を必須にする

250 行の上限はそのままに、認証、インフラ、CI に関わる変更は人による承認を必須にします。Warpspeed が自動承認できるのは、**該当するすべてのルール**が許可している場合だけです。

```yaml
version: 1
mode: enforce

review_policy:
  run: every_push

rules:
  - name: All changes
    paths: ["**"]
    auto_approve: { max_lines: 250 }

  - name: Authentication, infrastructure, and CI
    paths: ["src/auth/**", "infra/**", ".github/workflows/**"]
```

| プルリクエストの内容 | 結果 |
| --- | --- |
| `README.md` の誤字を修正 | レビューに合格すれば自動承認 |
| `src/button.ts` を 100 行変更 | レビューに合格すれば自動承認 |
| `src/button.ts` を 100 行、`src/auth/login.ts` を 1 行変更 | 人による承認が必要 |
| `.github/workflows/deploy.yml` を更新 | 人による承認が必要 |
| `src/button.ts` を 500 行変更 | 人による承認が必要 |

### 信頼するパスの変更をレビューなしで自動承認する

`skip_review: true` を指定すると、社内ツールだけの変更はレビューを実行せず、CI の完了も待たずに承認されます。GitHub のマージ要件は変わりません。

```yaml
version: 1
mode: enforce

review_policy:
  run: every_push

rules:
  - name: All changes
    paths: ["**"]
    auto_approve: { max_lines: 250 }

  - name: Internal tools
    paths: ["internal-tools/**"]
    auto_approve: { skip_review: true }

  - name: Credentials
    paths: ["**/credentials/**"]
```

| プルリクエスト | 結果 |
| --- | --- |
| `internal-tools/` 内の 10,000 行を変更 | レビューなしで自動承認 |
| `internal-tools/` と `src/` で合計 100 行を変更 | レビューに合格すれば自動承認 |
| `internal-tools/` と `src/` で合計 300 行を変更 | 人による承認が必要 |
| `internal-tools/credentials/config.yml` を変更 | 人による承認が必要 |

### 依存パッケージの更新を自動で承認する

Dependabot または Renovate による 100 行以内の更新を自動承認の対象にします。`package.json` と `bun.lock` 以外のファイルが 1 つでも変更されていれば、人による承認が必要です。

```yaml
version: 1
mode: enforce

review_policy:
  run: every_push

rules:
  - name: Dependency updates
    paths: ["package.json", "bun.lock"]
    auto_approve:
      only_authors: ["dependabot[bot]", "renovate[bot]"]
      max_lines: 100
```

| プルリクエストの内容 | 結果 |
| --- | --- |
| Dependabot がパッケージのバージョンを上げ、`bun.lock` を 20 行更新 | レビューに合格すれば自動承認 |
| 開発者が同じプルリクエストにコミットをプッシュ | 人による承認が必要 |
| Renovate が `package.json` と `src/app.ts` を更新 | 人による承認が必要 |

## セットアップ

まずは自分の Cloudflare アカウントに Warpspeed をデプロイし、1 つのリポジトリで試してみましょう。最初のレビューでは、自動承認もマージのブロックも行いません。

| 必要なもの | 用途 |
| --- | --- |
| [Bun](https://bun.com/docs/installation) | 依存パッケージのインストールと Warpspeed のデプロイ |
| [Docker](https://docs.docker.com/get-docker/) | レビュー用コンテナのビルド |
| [Cloudflare Workers 有料プラン](https://developers.cloudflare.com/containers/platform/pricing/) | Warpspeed のホスティングとコンテナの実行（月額 5 ドルから） |
| [Anthropic API キー](https://platform.claude.com/keys/api-keys) | Claude によるレビューの実行（従量課金） |
| [GitHub の権限](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app) | 個人アカウントまたは組織への GitHub App の登録とインストール |

**コーディングエージェントでセットアップする**

次のプロンプトをコーディングエージェントに貼り付けてください。

```text
https://github.com/TeamWarp/warpspeed#setup に沿って、1 つのリポジトリに Warpspeed を設定する手順を案内してください。
シークレットはチャットではなく、私がローカルで入力します。デプロイや GitHub での変更は必ず事前に私に確認してください。
observe モードで手動で依頼した最初のレビューが完了したら、そこで作業を終えてください。
```

### 1. Warpspeed をクローンする

```sh
git clone https://github.com/TeamWarp/warpspeed.git
cd warpspeed
bun install
```

### 2. GitHub App を作成する

レビュー対象のリポジトリを所有するアカウントに App を登録してください。

- **個人アカウント**：[必要な項目が入力済みの GitHub App 登録フォームを開く](https://github.com/settings/apps/new?url=https%3A%2F%2Fgithub.com%2FTeamWarp%2Fwarpspeed&public=false&webhook_active=false&contents=read&pull_requests=write&issues=write&checks=write&statuses=read&merge_queues=read&members=read&events%5B%5D=pull_request&events%5B%5D=pull_request_review&events%5B%5D=pull_request_review_comment&events%5B%5D=issue_comment&events%5B%5D=check_suite&events%5B%5D=status&events%5B%5D=merge_group)。
- **組織**：上のリンクをコピーし、`/settings` の前に `/organizations/YOUR-ORG` を挿入してから開きます。たとえば組織名が `acme` なら、`github.com/organizations/acme/settings/apps/new` の後ろに元のクエリパラメーターをそのまま付けます。

**Acme Reviewer** のように、他と重複しない名前を付けます。デプロイ先の URL がわかるまで、**Webhook → Active** のチェックは外しておきます。**Only on this account** を選び、**Create GitHub App** をクリックします。設定ページは開いたままにしてください。

**Warpspeed に必要な権限とイベント**

| 権限 | アクセス | 用途 | イベント |
| --- | --- | --- | --- |
| Contents | 読み取り | コードと `warpspeed.yml` の読み取り | |
| Pull requests | 読み書き | 変更のレビュー、差分へのコメント、プルリクエストの承認 | `pull_request`, `pull_request_review`, `pull_request_review_comment` |
| Issues | 読み書き | プルリクエストのコメントで App へのメンションを検出し、リアクションを付ける | `issue_comment` |
| Checks | 読み書き | Warpspeed のチェックの公開と CI 結果の読み取り | `check_suite` |
| Commit statuses | 読み取り | コミットステータスとして報告された CI 結果の読み取り | `status` |
| Merge queues | 読み取り | プルリクエストがマージキューに入ったことの検知 | `merge_group` |
| Metadata | 読み取り | ブランチの要件と書き込み権限を持つユーザーの確認。GitHub が自動で付与します。 | |
| Members（組織の権限） | 読み取り | チームメンバーの確認 | |

### 3. 環境変数を設定する

Warpspeed のディレクトリで、ローカルの `.env` ファイルを作成します。

```sh
cp .env.example .env
```

以下の 4 つの値を入力してください。`.env` とダウンロードした秘密鍵はバージョン管理に含めないでください。

| 変数 | 取得方法 |
| --- | --- |
| `GITHUB_WEBHOOK_SECRET` | `openssl rand -hex 32` を実行し、出力を貼り付けます。手順 4 でも同じ値を使います。 |
| `GITHUB_APP_ID` | App の **General** ページから **App ID** をコピーします。Client ID ではありません。 |
| `GITHUB_APP_PRIVATE_KEY` | **Private keys** の **Generate a private key** をクリックします。`.pem` ファイルの内容を先頭行と最終行も含めてすべて引用符の間に貼り付けます。 |
| `ANTHROPIC_API_KEY` | Claude Console で [API キーを作成](https://platform.claude.com/keys/api-keys)します。 |

### 4. Cloudflare にデプロイする

Docker を起動し、Cloudflare アカウントに接続してからデプロイします。アカウントの接続は初回のみ必要です。

```sh
bun alchemy profile edit --add Cloudflare
bun run deploy
```

デプロイが完了すると、Worker の URL とレビュー依頼時に使うメンションが表示されます。出力例：

```text
{ url: 'https://warpspeed.acme.workers.dev', tag: '@acme-reviewer' }
```

App の **General** ページに戻り、**Webhook → Active** にチェックを入れて以下を設定します。

- **Webhook URL**：Worker の URL の末尾に `/webhooks/github` を追加します。上の例では `https://warpspeed.acme.workers.dev/webhooks/github` です。
- **Webhook secret**：`.env` に保存した `GITHUB_WEBHOOK_SECRET` と同じ値を貼り付けます。

**Save changes** をクリックします。**Permissions & events** で[手順 2 のイベント一覧](#2-github-app-を作成する)と照らし合わせ、未選択のイベントがあれば選択して変更を保存します。

### 5. GitHub App をインストールする

App のサイドバーで **Install App** をクリックし、アカウントの横にある **Install** をクリックします。**Only select repositories** を選び、試したいリポジトリを 1 つ選択して **Install** をクリックします。

### 6. リポジトリを設定する

**レビュー対象のリポジトリ**に移動します。ルートに以下の `warpspeed.yml` を追加し、テスト用のプルリクエストを作る前に**デフォルトブランチ**にマージしてください。

```yaml
version: 1
mode: observe

review_policy:
  run: manual

rules:
  - name: All changes
    paths: ["**"]
    auto_approve: { max_lines: 250 }
```

`manual` では、App にメンションしたときだけレビューが始まります。`observe` では、Warpspeed が承認するかどうかを表示するだけで、実際には承認しません。

### 7. 最初のレビューを依頼する

README の誤字修正など、小さな変更でプルリクエストを作成します。フォークではなく、同じリポジトリ内のブランチを使ってください。手順 4 で表示されたメンションを**新しいコメント**として投稿します。

```text
@acme-reviewer
```

App が 👀 でリアクションします。プルリクエストのチェックに **Observe mode: Reviewing** と表示され、レビューに合格すると **Observe mode: Approved** に変わります。

対象となる変更をプッシュのたびに自動でレビューするには、`run: every_push` を設定します。自動承認を有効にする準備ができたら `mode: enforce` に切り替えてください。詳しくは[設定例](#設定例)または [`warpspeed.yml` の設定](#warpspeedyml-の設定)をご覧ください。

**最初のレビューで困ったときは**

| 症状 | 確認すること |
| --- | --- |
| デプロイ時に App が見つからない | App ID と秘密鍵が同じ App のものか確認してください。 |
| **Advanced → Recent Deliveries** に `issue_comment` がない | 対象のリポジトリに App がインストールされ、`issue_comment` を購読しているか確認してください。 |
| Webhook の応答が `202` ではなく `401` または `404` になる | `401` の場合は Webhook シークレットが `.env` の値と一致しているか、`404` の場合は URL が `/webhooks/github` で終わっているか確認してください。 |
| 👀 のリアクションが付かない | 書き込み権限が必要です。新しいコメントで、引用やコードの外に [App へのメンション](#7-最初のレビューを依頼する)を書いてください。既存のコメントを編集してもレビューは始まりません。 |

## `warpspeed.yml` の設定

Warpspeed は**デフォルトブランチ**のルートにある `warpspeed.yml` を読み込みます。プルリクエストでルールを変更しても、そのプルリクエスト自体の承認には適用されません。

どの設定にも `version: 1`、`mode`、`review_policy.run` と、`rules` に少なくとも 1 つのルールが必要です。[手動レビューの設定](#6-リポジトリを設定する)や[設定例](#設定例)から始められます。

### observe モードと enforce モード

| `mode` | GitHub 上での動作 |
| --- | --- |
| `observe` | レビューを実行し、ルールに従うとどう判定されるかを表示します。チェックは中立のままで、App は承認も承認の取り消しも行いません。 |
| `enforce` | 条件を満たした変更を App が承認します。App が承認するか、人による承認が該当するすべてのルールを満たすと、チェックが通ります。 |

`enforce` モードでチェックが通るまでマージをブロックするには、GitHub で `<repository> approvals` を必須のステータスチェックに設定します。たとえば `acme/store` の場合、チェック名は `store approvals` です。GitHub 側のレビュー要件も引き続き適用されます。

### レビューの実行タイミング

自動レビューの対象は、自動承認の条件を満たす変更だけです。Warpspeed は必須の CI チェックが通るのを待ち、人による承認がすでにすべてのルールを満たしていればレビューをスキップします。

| `review_policy` のフィールド | デフォルト | 動作 |
| --- | --- | --- |
| `run` | 必須 | `manual` はメンションを待ちます。`once` はプルリクエストに対して初めて合格または不合格の判定が出た時点で自動レビューを終了します。`every_push` は条件を満たすリビジョンごとにレビューします。 |
| `drafts` | `false` | `true` にするとドラフトもレビューします。承認はドラフトを解除するまで行いません。 |
| `branches` | すべてのブランチ | 自動レビューの対象をマージ先のブランチで絞り込みます。例：`[main, "release/**"]`。 |
| `ignore_paths` | `[]` | 変更されたファイルが 1 つでも一致すると自動レビューをスキップし、**プルリクエスト全体**に人による承認を求めます。 |
| `ignore_checks` | `[]` | 完了を待たずにレビューを開始してよい必須 CI チェックを、正確な名前で指定します。GitHub のマージ要件は変わりません。 |

[App にメンション](#7-最初のレビューを依頼する)すると、CI を待たずにレビューが始まります。ドラフトや `branches` に含まれないブランチ宛てのプルリクエストでも同様です。承認ルールは変わりません。

### 変更に適用するルールの決まり方

各ルールに一意の `name` を付け、`paths` に 1 つ以上のパターンを指定します。変更されたファイルが 1 つでもパターンに一致すると、そのルールが適用されます。記述した順序にかかわらず、**該当するルールがすべて適用されます**。

- パスはリポジトリのルートからの相対パスで指定します。`"**"` はすべてのファイル、`"src/auth/**"` はそのディレクトリ以下のファイル、`"**/*.ts"` は TypeScript ファイルに一致します。パターンの先頭に `/` や `!` は付けません。
- ファイル名を変更した場合、変更前と変更後の両方のパスを確認します。
- どのルールにも該当しないファイルには人による承認が必要です。`warpspeed.yml` を変更する場合は、プッシュのたびに人が改めて承認する必要があります。

各ルールには次の 3 種類の条件を設定できます。

- `if`：条件を満たす場合にだけルールを適用します。
- `unless`：条件を満たす場合はルールをスキップします。
- `auto_approve`：条件を満たす場合に、Warpspeed が人に代わって承認できるようにします。

各ブロックには 1 つ以上の条件が必要ですが、`auto_approve` には `skip_review: true` だけを指定することもできます。[レビューなしの承認](#レビューなしの承認)で行数制限が適用されない場合を除き、**同じブロック内の条件はすべて満たす必要があります。**

| 条件 | 例 | 判定基準 |
| --- | --- | --- |
| `opened_by` | `[ana, acme/payments]` | プルリクエストの作成者だけが対象です。作成者がリストに含まれていれば、その後に誰が変更を加えても判定は変わりません。 |
| `only_authors` | `["renovate[bot]"]` | プルリクエストの作成者と、変更の作成、コミット、プッシュに関わった全員がリストに含まれている必要があります。 |
| `base` | `[main, "release/**"]` | マージ先のブランチがいずれかのパターンに一致する必要があります。 |
| `max_lines` | `250` | プルリクエスト全体の追加行数と削除行数の合計が上限以内であること。行数が不明な場合は条件を満たしません。 |

たとえば 51 行の変更に対して、`if: { max_lines: 50 }` はルール自体をスキップします。`auto_approve: { max_lines: 50 }` はルールを適用したまま、人による承認を求めます。

### 必要な承認数と承認者

デフォルトでは、書き込み権限を持つ 1 人の承認が必要です。プルリクエストの作成者、変更に関わった人、ボットの承認は数えません。1 人の承認で複数のルールを満たせますが、各ルールでは 1 回しか数えません。

| ルールのフィールド | デフォルト | 動作 |
| --- | --- | --- |
| `approvals` | `1` | 承認が必要な人数です。`1` 以上の整数を指定します。 |
| `approvers` | 条件を満たす人なら誰でも | 承認者を GitHub のユーザー名またはチームで絞り込みます。例：`[ana, acme/payments]`。`@` は付けません。 |
| `fallback` | なし | `anyone` を指定すると、変更に関わった人を除いて承認者が足りない場合に、リスト外の人でも承認資格があれば不足分を補えます。リストに残った人全員の承認は引き続き必要です。 |

### 自動承認

レビューの合格が人による承認の代わりになるのは、**該当するすべてのルール**に `auto_approve` があり、その条件をすべて満たす場合だけです。人による承認を必須にするルールでは `auto_approve` を省略してください。

`approvals: 2` なら、条件を満たす 2 人が承認するか、App が単独で承認します。1 人の承認と App の承認を合わせて 2 人分と数えることはできません。

必須のレビューで人による確認が必要と判定された場合や、誰かが App の承認を取り消した場合、App はそのリビジョンを再び承認しません。

### レビューなしの承認

`auto_approve` に `skip_review: true` を指定すると、そのルールのパスを信頼します。デフォルトは `false` です。人による承認を求める `review_policy.ignore_paths` とは異なり、`run: manual` でもドラフトでなければ App がすぐに承認できます。

- 名前変更前後のパスを含め、**変更されたすべてのパス**が信頼するルールのいずれかに一致する必要があります。それ以外はプルリクエスト全体に通常のレビューと行数制限が適用されます。
- すべてのパスを信頼する場合、信頼するルールの `auto_approve.max_lines` だけが適用されます。各上限はプルリクエスト全体の行数で判定します。たとえば `auto_approve: { skip_review: true, max_lines: 1000 }` なら、1,000 行を超えると人による承認が必要です。
- 該当するすべてのルールの作成者やマージ先ブランチの条件は引き続き適用されます。`auto_approve` のないルールでは必ず人による承認が必要です。フォークからの変更、ファイル一覧が不完全な場合、無視するパスや `warpspeed.yml` の変更は対象外です。
- App にメンションすればレビューを依頼できます。レビューなしの承認条件を満たしている限り、指摘は承認に影響しません。
- プッシュでレビューが必要なパスが加わると、`dismiss_stale: false` でもレビューなしでの承認は取り消されます。

### プッシュ後の承認の扱い

ルールごとに `dismiss_stale` を設定して、新しいコミットをプッシュした後もどの承認を有効とするかを決めます。

| `dismiss_stale` | 人による承認 | App による承認 |
| --- | --- | --- |
| `{ people: false, app: true }`（デフォルト） | 引き続き数える | 取り消す |
| `true` | 数えない | 取り消す |
| `false` | 引き続き数える | 維持する |
| `{ people: true, app: false }` | 数えない | 維持する |

以前の承認は、新たに適用されるルールには使えません。App が承認を維持するのは、該当するすべてのルールが維持を許可し、変更が引き続き自動承認の条件を満たす場合だけです。Warpspeed が GitHub 上で人の承認を取り消すことはありません。
