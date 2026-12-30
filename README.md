<div align="center">

<img src="docs/assets/warpspeed.png" alt="Warpspeed" width="400">

**Automated code review and approval for teams that move fast.**<br>
Warpspeed finds bugs and automatically approves pull requests when it doesn't.

[Get started](#get-started) · [Examples](#examples) · [Setup](#setup) · [Configuration](#warpspeedyml-configuration)

</div>

<p align="center">
  <a href="README.md">English</a> |
  <a href="README.zh.md">简体中文</a> |
  <a href="README.ja.md">日本語</a>
</p>

## Get Started

1. **[Clone Warpspeed](#1-clone-warpspeed)** and install dependencies with `bun install`.
2. **[Create a GitHub App](#2-create-a-github-app)** with the required permissions.
3. **[Configure your environment](#3-configure-your-environment).** Copy `.env.example` to `.env` and add your GitHub App credentials, webhook secret, and Anthropic API key.
4. **[Deploy to Cloudflare](#4-deploy-to-cloudflare)** and set your GitHub App’s webhook URL to `<worker URL>/webhooks/github`.
5. **[Install the GitHub App](#5-install-the-github-app)** on the repositories you want reviewed.
6. **[Configure your repository](#6-configure-your-repository)** with [`warpspeed.yml`](warpspeed.yml). Start with `mode: observe` to try your rules without automatic approvals.
7. **[Request your first review](#7-request-your-first-review)** by tagging your App in a pull request comment.

## Examples

Copy one of these examples into `warpspeed.yml` at the root of your repository.

> [!TIP]
> Set `mode: observe` in any example to see what Warpspeed would approve without submitting approvals or blocking merges.

### Automatically approve small changes

Warpspeed approves pull requests that pass review and change at most 250 lines. Additions and deletions both count.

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

| Pull request | Result |
| --- | --- |
| Adds 200 lines and removes 50 | Warpspeed approves if review passes |
| Adds 200 lines and removes 51 | Requires human approval |

### Require human approval for sensitive files

Keep the 250-line limit, but require a human for changes to authentication, infrastructure, or CI. Warpspeed can only approve a pull request if **every matching rule** allows it.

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

| Pull request | Result |
| --- | --- |
| Fixes a typo in `README.md` | Warpspeed approves if review passes |
| Changes 100 lines in `src/button.ts` | Warpspeed approves if review passes |
| Changes 100 lines in `src/button.ts` and one in `src/auth/login.ts` | Requires human approval |
| Updates `.github/workflows/deploy.yml` | Requires human approval |
| Changes 500 lines in `src/button.ts` | Requires human approval |

### Automatically approve trusted paths without review

Use `skip_review: true` to approve changes confined to internal tools without running a review or waiting for CI. GitHub's merge requirements still apply.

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

| Pull request | Result |
| --- | --- |
| Changes 10,000 lines in `internal-tools/` | Warpspeed approves without review |
| Changes 100 lines total in `internal-tools/` and `src/` | Warpspeed approves if review passes |
| Changes 300 lines total in `internal-tools/` and `src/` | Requires human approval |
| Updates `internal-tools/credentials/config.yml` | Requires human approval |

### Automatically approve dependency updates

Let Warpspeed approve updates of up to 100 lines from Dependabot or Renovate. Changes to any file outside `package.json` and `bun.lock` need human approval.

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

| Pull request | Result |
| --- | --- |
| Dependabot bumps a package version and updates 20 lines in `bun.lock` | Warpspeed approves if review passes |
| A developer pushes a commit to the same pull request | Requires human approval |
| Renovate updates `package.json` and `src/app.ts` | Requires human approval |

## Setup

You'll deploy Warpspeed to your Cloudflare account and try it on one repository. Your first review won't approve anything or block a merge.

| What you need | Why |
| --- | --- |
| [Bun](https://bun.com/docs/installation) | Install dependencies and deploy Warpspeed |
| [Docker](https://docs.docker.com/get-docker/) | Build the review container |
| [Cloudflare Workers Paid](https://developers.cloudflare.com/containers/platform/pricing/) | Host Warpspeed and run containers, starting at $5/month |
| [Anthropic API key](https://platform.claude.com/keys/api-keys) | Pay for Claude reviews based on usage |
| [GitHub permissions](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app) | Register and install an App on your account or organization |

Set up with a coding agent

Paste this prompt into your coding agent:

```text
Walk me through https://github.com/TeamWarp/warpspeed#setup for one repository.
Have me enter secrets locally, never in chat. Ask before deploying or making
changes on GitHub. Stop after the first manual review in observe mode.
```



### 1. Clone Warpspeed

```sh
git clone https://github.com/TeamWarp/warpspeed.git
cd warpspeed
bun install
```

### 2. Create a GitHub App

Register the App under the account that owns the repository you want reviewed.

- **Personal account:** [Open the prefilled GitHub App form](https://github.com/settings/apps/new?url=https%3A%2F%2Fgithub.com%2FTeamWarp%2Fwarpspeed&public=false&webhook_active=false&contents=read&pull_requests=write&issues=write&checks=write&statuses=read&merge_queues=read&members=read&events%5B%5D=pull_request&events%5B%5D=pull_request_review&events%5B%5D=pull_request_review_comment&events%5B%5D=issue_comment&events%5B%5D=check_suite&events%5B%5D=status&events%5B%5D=merge_group).
- **Organization:** Copy the link above and insert `/organizations/YOUR-ORG` before `/settings`. For example, an organization named `acme` would use `github.com/organizations/acme/settings/apps/new` with the same query parameters.

Give the App a unique name, like **Acme Reviewer**. Leave **Webhook → Active** unchecked until you have a deployment URL. Choose **Only on this account**, then click **Create GitHub App**. Keep the settings page open.

Permissions and events Warpspeed needs

| Permission | Access | Why | Events |
| --- | --- | --- | --- |
| Contents | Read | Read the code and `warpspeed.yml` | |
| Pull requests | Read and write | Review changes, comment on the diff, and submit approvals | `pull_request`, `pull_request_review`, `pull_request_review_comment` |
| Issues | Read and write | Read and react to tags in the pull request conversation | `issue_comment` |
| Checks | Read and write | Publish the Warpspeed check and read CI results | `check_suite` |
| Commit statuses | Read | Read CI results reported as statuses | `status` |
| Merge queues | Read | Detect pull requests entering the merge queue | `merge_group` |
| Metadata | Read | Check branch requirements and who has write access. GitHub grants this automatically. | |
| Members (organization) | Read | Look up team members | |



### 3. Configure your environment

In the Warpspeed directory, create your local `.env` file:

```sh
cp .env.example .env
```

Fill in these four values. Keep `.env` and the downloaded private key out of version control.

| Variable | Where to get it |
| --- | --- |
| `GITHUB_WEBHOOK_SECRET` | Run `openssl rand -hex 32` and paste the output here. You'll reuse it in step 4. |
| `GITHUB_APP_ID` | Copy **App ID** from the App's **General** page, not the Client ID. |
| `GITHUB_APP_PRIVATE_KEY` | Under **Private keys**, click **Generate a private key**. Paste the entire `.pem` file between the quotes, including the first and last lines. |
| `ANTHROPIC_API_KEY` | [Create an API key](https://platform.claude.com/keys/api-keys) in the Claude Console. |

### 4. Deploy to Cloudflare

Start Docker. Connect your Cloudflare account once, then deploy:

```sh
bun alchemy profile edit --add Cloudflare
bun run deploy
```

The deployment prints your Worker URL and the tag you'll use to request reviews. For example:

```text
{ url: 'https://warpspeed.acme.workers.dev', tag: '@acme-reviewer' }
```

Back on the App's **General** page, check **Webhook → Active** and fill in:

- **Webhook URL:** Append `/webhooks/github` to your Worker URL. For this example, that's `https://warpspeed.acme.workers.dev/webhooks/github`.
- **Webhook secret:** Paste the same `GITHUB_WEBHOOK_SECRET` you saved in `.env`.

Click **Save changes**. Under **Permissions & events**, select any missing [events from step 2](#2-create-a-github-app) and save your changes.

### 5. Install the GitHub App

In the App's sidebar, click **Install App** → **Install** next to your account. Choose **Only select repositories**, pick one repository to try, and click **Install**.

### 6. Configure your repository

Switch to **the repository you want reviewed**. Add this `warpspeed.yml` at the root and merge it into the **default branch** before opening your test pull request.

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

`manual` runs a review only when you tag the App. `observe` shows whether Warpspeed would approve the change without submitting an approval.

### 7. Request your first review

Open a pull request with a small change, like fixing a typo in the README. Use a branch in the same repository, not a fork. Post a **new comment** with the tag from step 4:

```text
@acme-reviewer
```

The App reacts with 👀. Look for **Observe mode: Reviewing** in the pull request checks. If the review passes, you'll see **Observe mode: Approved**.

To review eligible changes on every push, set `run: every_push`. When you're ready for automatic approvals, set `mode: enforce`. See the [examples](#examples) or the `warpspeed.yml` [configuration reference](#warpspeedyml-configuration).

Troubleshooting your first review

| Symptom | What to check |
| --- | --- |
| Deploy can't find the App | Check that the App ID and private key belong to the same App. |
| No `issue_comment` in **Advanced → Recent Deliveries** | Check that the App is installed on the repository and subscribed to `issue_comment`. |
| A delivery returns `401` or `404` instead of `202` | For `401`, make sure the webhook secret matches `.env`. For `404`, check that the URL ends in `/webhooks/github`. |
| No 👀 reaction | You need write access. [Tag the App](#7-request-your-first-review) in a new comment, outside quotes or code. Editing a comment won't trigger a review. |



## `warpspeed.yml` configuration

Warpspeed reads `warpspeed.yml` from the root of your **default branch**. A pull request can't change its own approval rules.

Every policy needs `version: 1`, `mode`, `review_policy.run`, and at least one entry in `rules`. Start with the [manual review setup](#6-configure-your-repository) or an [example](#examples).

### Observe and enforce modes

| `mode` | What happens on GitHub |
| --- | --- |
| `observe` | Warpspeed runs reviews and reports what it would do. The check stays neutral. The App doesn't submit or dismiss approvals. |
| `enforce` | The App submits approvals for eligible changes. The check passes once the App has approved or people have satisfied every matching rule. |

To block merges in `enforce` mode, make `<repository> approvals` a required status check in GitHub. For `acme/store`, the check is called `store approvals`. GitHub's own review requirements still apply.

### When reviews run

Warpspeed only starts automatic reviews for changes it could approve. It waits for required CI checks to pass and skips the review if people have already satisfied every rule.

| `review_policy` field | Default | What it does |
| --- | --- | --- |
| `run` | Required | `manual` waits for a tag. `once` stops after the first pass or rejection on the pull request. `every_push` reviews each eligible revision. |
| `drafts` | `false` | Set to `true` to review drafts. The App still waits until the pull request is ready before approving. |
| `branches` | All branches | Limit automatic reviews to target branches, e.g. `[main, "release/**"]`. |
| `ignore_paths` | `[]` | If any changed file matches, skip automatic review and require human approval for the **entire pull request**. |
| `ignore_checks` | `[]` | List required CI checks by exact name to start reviews without waiting for them. This doesn't change GitHub's merge requirements. |

[Tagging the App](#7-request-your-first-review) starts a review without waiting for CI, even on a draft or a branch outside `branches`. It never overrides approval rules.

### How rules match changes

Each rule needs a unique `name` and at least one pattern in `paths`. A rule matches if **any** changed file matches one of its patterns. **All matching rules apply**, regardless of order.

- Write paths relative to the repository root: `"**"` for everything, `"src/auth/**"` for a directory, or `"**/*.ts"` for TypeScript files. Don't start a pattern with `/` or `!`.
- For renamed files, Warpspeed checks both the old and new paths.
- A file that no rule covers requires human approval. Changes to `warpspeed.yml` always require a fresh human approval.

Each rule can use three kinds of conditions:

- `if` applies the rule only when the conditions match.
- `unless` skips the rule when the conditions match.
- `auto_approve` lets Warpspeed approve in place of a person when the conditions match.

Each block needs at least one condition, except that `auto_approve` can contain just `skip_review: true`. **All conditions in the same block must match** unless a [trusted path](#approval-without-review) overrides a line limit.

| Condition | Example | What it checks |
| --- | --- | --- |
| `opened_by` | `[ana, acme/payments]` | Only the pull request opener must be on the list. Later contributors don't affect this condition. |
| `only_authors` | `["renovate[bot]"]` | The opener and everyone who authored, committed, or pushed changes must be on the list. |
| `base` | `[main, "release/**"]` | The target branch must match one of the patterns. |
| `max_lines` | `250` | Additions plus deletions across the whole pull request must not exceed this limit. An unknown line count doesn't match. |

For example, on a 51-line change, `if: { max_lines: 50 }` skips the rule entirely. `auto_approve: { max_lines: 50 }` keeps the rule and requires a human instead.

### Required approvals and approvers

By default, one person with write access must approve. The person who opened the pull request, anyone who contributed to it, and bots don't count. One person can satisfy several rules, but only counts once per rule.

| Rule field | Default | What it does |
| --- | --- | --- |
| `approvals` | `1` | Number of distinct people required. Must be at least `1`. |
| `approvers` | Any eligible person | Restrict approvals to GitHub usernames or teams, e.g. `[ana, acme/payments]`. Omit the `@`. |
| `fallback` | None | Set to `anyone` if too few listed approvers remain after excluding authors. Those who remain must still approve, but other eligible people can fill the gap. |

### Automatic approvals

A passing review can replace human approvals only if **every matching rule** has an `auto_approve` block whose conditions match. Omit `auto_approve` from any rule that must always require a person.

With `approvals: 2`, either two eligible people approve or the App approves on its own. One person and the App don't count as two approvals.

If a required review asks for a person or someone dismisses the App's approval, the App won't approve that revision again.

### Approval without review

Set `skip_review: true` inside `auto_approve` to trust a rule's paths. It defaults to `false`. Unlike `review_policy.ignore_paths`, which requires a person, this lets the App approve as soon as the pull request is ready, even with `run: manual`.

- **Every changed path** must match a trusted rule, including both paths of a rename. Otherwise, normal review rules and line limits apply to the entire pull request.
- Only trusted rules' `auto_approve.max_lines` limits apply when all paths are trusted. Each limit counts the entire pull request. For example, `auto_approve: { skip_review: true, max_lines: 1000 }` requires a person above 1,000 lines.
- Author and target branch conditions still apply across all matching rules. A rule without `auto_approve` always requires a person. Forks, incomplete file lists, ignored paths, and changes to `warpspeed.yml` never qualify.
- You can still tag the App for a review. Findings don't affect approval while the change qualifies.
- If a push introduces a path that needs review, Warpspeed withdraws the approval granted without review, even with `dismiss_stale: false`.

### Stale approvals after a push

Set `dismiss_stale` on each rule to choose which approvals still count after a push.

| `dismiss_stale` | Human approvals | App approval |
| --- | --- | --- |
| `{ people: false, app: true }` (default) | Keep | Dismiss |
| `true` | Stop counting | Dismiss |
| `false` | Keep | Keep |
| `{ people: true, app: false }` | Stop counting | Keep |

Earlier approvals don't cover newly matching rules. The App keeps its approval only if every matching rule allows it and the change still qualifies. Warpspeed never dismisses a person's approval on GitHub.

