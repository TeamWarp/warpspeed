<div align="center">

<img src="docs/assets/warpspeed.png" alt="Warpspeed" width="400">

**为快速迭代的团队提供自动化代码审查与审批。**<br>
Warpspeed 会在拉取请求（PR）中查找 Bug，没发现问题就自动批准。

[快速开始](#快速开始) · [示例](#示例) · [安装与部署](#安装与部署) · [配置参考](#warpspeedyml-配置参考)

</div>

<p align="center">
  <a href="README.md">English</a> |
  <a href="README.zh.md">简体中文</a> |
  <a href="README.ja.md">日本語</a>
</p>

## 快速开始

1. **[克隆 Warpspeed](#1-克隆-warpspeed)**，然后运行 `bun install` 安装依赖。
2. **[创建 GitHub App](#2-创建-github-app)**，授予所需权限。
3. **[配置环境变量](#3-配置环境变量)**。将 `.env.example` 复制为 `.env`，填入 GitHub App 凭据、Webhook 密钥和 Anthropic API 密钥。
4. **[部署到 Cloudflare](#4-部署到-cloudflare)**，将 GitHub App 的 Webhook URL 设为 `<Worker URL>/webhooks/github`。
5. **[安装 GitHub App](#5-安装-github-app)**，选择要审查的仓库。
6. 使用 [`warpspeed.yml`](warpspeed.yml) **[配置仓库](#6-配置仓库)**。先用 `mode: observe` 测试规则，暂不自动批准 PR。
7. 在 PR 评论中提及你的 App，**[发起首次审查](#7-发起首次审查)**。

## 示例

将下面任一示例复制到仓库根目录的 `warpspeed.yml` 中。

> [!TIP]
> 在任一示例中设置 `mode: observe`，即可预览 Warpspeed 会批准哪些 PR。此模式不会实际批准 PR，也不会阻止合并。

### 自动批准小改动

如果 PR 通过审查且改动不超过 250 行，Warpspeed 就会自动批准。新增和删除的行数合并计算。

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

| PR 内容 | 结果 |
| --- | --- |
| 新增 200 行，删除 50 行 | 审查通过后自动批准 |
| 新增 200 行，删除 51 行 | 需要人工批准 |

### 敏感文件必须由人工批准

保留 250 行的限制，但涉及身份验证、基础设施或 CI 的改动必须由人工批准。只有**所有匹配的规则**都允许，Warpspeed 才能自动批准 PR。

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

| PR 内容 | 结果 |
| --- | --- |
| 修正 `README.md` 中的一个错别字 | 审查通过后自动批准 |
| 修改 `src/button.ts` 中的 100 行 | 审查通过后自动批准 |
| 修改 `src/button.ts` 中的 100 行，另改 `src/auth/login.ts` 中的 1 行 | 需要人工批准 |
| 更新 `.github/workflows/deploy.yml` | 需要人工批准 |
| 修改 `src/button.ts` 中的 500 行 | 需要人工批准 |

### 自动批准受信任路径的改动，无需审查

设置 `skip_review: true` 后，如果只改动内部工具，Warpspeed 会直接批准，无需运行审查或等待 CI。GitHub 的合并要求仍然有效。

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

| PR | 结果 |
| --- | --- |
| 在 `internal-tools/` 下改动 10,000 行 | 无需审查，直接批准 |
| 在 `internal-tools/` 和 `src/` 下共改动 100 行 | 审查通过后自动批准 |
| 在 `internal-tools/` 和 `src/` 下共改动 300 行 | 需要人工批准 |
| 修改 `internal-tools/credentials/config.yml` | 需要人工批准 |

### 自动批准依赖更新

允许 Warpspeed 自动批准 Dependabot 或 Renovate 提交的不超过 100 行的依赖更新。只要改动涉及 `package.json` 和 `bun.lock` 以外的文件，就需要人工批准。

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

| PR 内容 | 结果 |
| --- | --- |
| Dependabot 升级了一个依赖包，并更新了 `bun.lock` 中的 20 行 | 审查通过后自动批准 |
| 开发者向同一个 PR 推送了一次提交 | 需要人工批准 |
| Renovate 同时更新了 `package.json` 和 `src/app.ts` | 需要人工批准 |

## 安装与部署

你将把 Warpspeed 部署到自己的 Cloudflare 账户，先在一个仓库中试用。首次审查不会自动批准 PR，也不会阻止合并。

| 准备工作 | 用途 |
| --- | --- |
| [Bun](https://bun.com/docs/installation) | 安装依赖并部署 Warpspeed |
| [Docker](https://docs.docker.com/get-docker/) | 构建代码审查容器 |
| [Cloudflare Workers 付费套餐](https://developers.cloudflare.com/containers/platform/pricing/) | 托管 Warpspeed 并运行容器，每月 5 美元起 |
| [Anthropic API 密钥](https://platform.claude.com/keys/api-keys) | Claude 的代码审查按用量计费 |
| [GitHub 权限](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app) | 在个人账户或组织下注册和安装 GitHub App |

**使用编程助手完成部署**

将以下提示词粘贴到你的编程助手中：

```text
请按照 https://github.com/TeamWarp/warpspeed#setup 的说明，带我为一个仓库配置 Warpspeed。
让我在本地输入密钥，不要让我在聊天中提供。部署或在 GitHub 上做任何更改前，请先征得我的同意。
在 observe 模式下完成第一次手动触发的审查后就停止。
```

### 1. 克隆 Warpspeed

```sh
git clone https://github.com/TeamWarp/warpspeed.git
cd warpspeed
bun install
```

### 2. 创建 GitHub App

请在目标仓库所属的个人账户或组织下注册 App。

- **个人账户**：[打开已预填的 GitHub App 注册表单](https://github.com/settings/apps/new?url=https%3A%2F%2Fgithub.com%2FTeamWarp%2Fwarpspeed&public=false&webhook_active=false&contents=read&pull_requests=write&issues=write&checks=write&statuses=read&merge_queues=read&members=read&events%5B%5D=pull_request&events%5B%5D=pull_request_review&events%5B%5D=pull_request_review_comment&events%5B%5D=issue_comment&events%5B%5D=check_suite&events%5B%5D=status&events%5B%5D=merge_group)。
- **组织**：复制上面的链接，在 `/settings` 前插入 `/organizations/YOUR-ORG`。例如，组织名为 `acme` 时，地址应为 `github.com/organizations/acme/settings/apps/new`，保留原有的查询参数。

为 App 取一个不重复的名称，例如 **Acme Reviewer**。在拿到部署地址前，先不要勾选 **Webhook → Active**。选择 **Only on this account**，然后点击 **Create GitHub App**。先别关闭设置页面。

**Warpspeed 所需的权限和事件**

| 权限 | 访问级别 | 用途 | 事件 |
| --- | --- | --- | --- |
| Contents | 只读 | 读取代码和 `warpspeed.yml` | |
| Pull requests | 读写 | 审查改动、在代码差异中发表评论并批准 PR | `pull_request`, `pull_request_review`, `pull_request_review_comment` |
| Issues | 读写 | 读取 PR 讨论中提及 App 的评论并添加表情回应 | `issue_comment` |
| Checks | 读写 | 发布 Warpspeed 检查并读取 CI 结果 | `check_suite` |
| Commit statuses | 只读 | 读取通过提交状态上报的 CI 结果 | `status` |
| Merge queues | 只读 | 检测 PR 是否进入合并队列 | `merge_group` |
| Metadata | 只读 | 查看分支要求和拥有写入权限的用户。GitHub 会自动授予此权限。 | |
| Members（组织权限） | 只读 | 查询团队成员 | |

### 3. 配置环境变量

在 Warpspeed 目录中创建本地 `.env` 文件：

```sh
cp .env.example .env
```

填入以下四个值。不要将 `.env` 或下载的私钥提交到版本库。

| 变量 | 获取方式 |
| --- | --- |
| `GITHUB_WEBHOOK_SECRET` | 运行 `openssl rand -hex 32`，将输出粘贴到这里。第 4 步还要用到同一个值。 |
| `GITHUB_APP_ID` | 从 App 的 **General** 页面复制 **App ID**，注意不是 Client ID。 |
| `GITHUB_APP_PRIVATE_KEY` | 在 **Private keys** 下点击 **Generate a private key**。将 `.pem` 文件的完整内容粘贴到引号之间，包括首尾两行。 |
| `ANTHROPIC_API_KEY` | 在 Claude Console 中[创建 API 密钥](https://platform.claude.com/keys/api-keys)。 |

### 4. 部署到 Cloudflare

启动 Docker，连接 Cloudflare 账户，然后部署。连接账户的命令只需运行一次：

```sh
bun alchemy profile edit --add Cloudflare
bun run deploy
```

部署完成后，终端会显示 Worker URL 和请求审查时要用的 App 用户名。例如：

```text
{ url: 'https://warpspeed.acme.workers.dev', tag: '@acme-reviewer' }
```

回到 App 的 **General** 页面，勾选 **Webhook → Active**，然后填入以下内容：

- **Webhook URL**：在 Worker URL 末尾加上 `/webhooks/github`。上例中应填写 `https://warpspeed.acme.workers.dev/webhooks/github`。
- **Webhook secret**：粘贴 `.env` 中 `GITHUB_WEBHOOK_SECRET` 的值。

点击 **Save changes**。在 **Permissions & events** 下，对照[第 2 步的事件列表](#2-创建-github-app)补选遗漏的事件，并保存更改。

### 5. 安装 GitHub App

在 App 设置页面的侧栏中点击 **Install App**，再点击账户旁边的 **Install**。选择 **Only select repositories**，选一个仓库试用，然后点击 **Install**。

### 6. 配置仓库

切换到**要审查的仓库**。在根目录添加如下 `warpspeed.yml` 文件，先将其合并到**默认分支**，再创建用于测试的 PR。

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

`manual` 表示只有在评论中提及 App 时才会发起审查。`observe` 只显示 Warpspeed 是否会批准改动，不会实际批准 PR。

### 7. 发起首次审查

用一个小改动创建 PR，例如修正 README 中的错别字。请使用同一仓库的分支，不要从 fork 发起。发一条**新评论**，填入第 4 步输出的 App 用户名，带上 `@`：

```text
@acme-reviewer
```

App 会用 👀 回应评论。此时，PR 的检查列表中会显示 **Observe mode: Reviewing**。如果审查通过，状态就会变为 **Observe mode: Approved**。

要在每次推送后自动审查符合条件的改动，请设置 `run: every_push`。准备好启用自动批准后，再设置 `mode: enforce`。详见[示例](#示例)或 [`warpspeed.yml` 配置参考](#warpspeedyml-配置参考)。

**首次审查常见问题**

| 现象 | 排查方法 |
| --- | --- |
| 部署时找不到 App | 确认 App ID 和私钥来自同一个 App。 |
| **Advanced → Recent Deliveries** 中没有 `issue_comment` | 确认已在目标仓库安装 App，并订阅了 `issue_comment` 事件。 |
| Webhook 返回 `401` 或 `404`，而不是 `202` | 如果是 `401`，确认 Webhook 密钥与 `.env` 中的一致。如果是 `404`，检查 URL 是否以 `/webhooks/github` 结尾。 |
| 没收到 👀 回应 | 你需要有仓库的写入权限。请在一条新评论中[提及 App](#7-发起首次审查)，不要写在引用或代码中。编辑已有评论不会触发审查。 |

## `warpspeed.yml` 配置参考

Warpspeed 从仓库**默认分支**的根目录读取 `warpspeed.yml`。PR 不能修改适用于自身的审批规则。

每份配置都需要指定 `version: 1`、`mode` 和 `review_policy.run`，并在 `rules` 中至少定义一条规则。可以从[手动审查配置](#6-配置仓库)或[示例](#示例)开始。

### 观察模式与执行模式

| `mode` | 在 GitHub 上的行为 |
| --- | --- |
| `observe` | Warpspeed 执行审查并显示按规则会做出的决定。检查结果保持中立，App 不会批准 PR，也不会撤销已有的批准。 |
| `enforce` | App 会批准符合条件的改动。App 已批准，或人工批准已满足所有匹配的规则时，检查才会通过。 |

如果希望在 `enforce` 模式下阻止未通过检查的 PR 合并，请在 GitHub 中将 `<repository> approvals` 设为必需的状态检查。例如，`acme/store` 的检查名为 `store approvals`。GitHub 自身的审查要求仍然有效。

### 何时发起审查

Warpspeed 只对符合自动批准条件的改动发起自动审查。它会等待必需的 CI 检查全部通过。如果人工批准已满足所有规则，就会跳过自动审查。

| `review_policy` 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `run` | 必填 | `manual` 等待有人在评论中提及 App。`once` 在 PR 首次得到通过或拒绝的审查结论后停止自动审查。`every_push` 会审查每次推送后符合条件的新版本。 |
| `drafts` | `false` | 设为 `true` 可审查草稿 PR。App 仍会等到 PR 退出草稿状态后才批准。 |
| `branches` | 所有分支 | 只自动审查目标分支匹配指定模式的 PR，例如 `[main, "release/**"]`。 |
| `ignore_paths` | `[]` | 只要有一个改动的文件匹配，就会跳过自动审查，**整个 PR** 都需要人工批准。 |
| `ignore_checks` | `[]` | 填写必需的 CI 检查的完整名称。Warpspeed 无需等待这些检查就能开始审查，但 GitHub 的合并要求不变。 |

在评论中[提及 App](#7-发起首次审查) 就能立即发起审查，无需等待 CI。即使 PR 仍是草稿或目标分支不在 `branches` 中也可以，但这不会绕过审批规则。

### 规则如何匹配改动

每条规则都需要一个唯一的 `name`，并在 `paths` 中至少指定一个路径模式。只要有一个改动的文件符合其中一个模式，就会匹配这条规则。**所有匹配的规则都会生效**，与排列顺序无关。

- 路径相对于仓库根目录。`"**"` 匹配所有文件，`"src/auth/**"` 匹配该目录下的所有文件，`"**/*.ts"` 匹配 TypeScript 文件。模式不能以 `/` 或 `!` 开头。
- 如果文件被重命名，Warpspeed 会同时检查新旧路径。
- 没有规则覆盖的文件需要人工批准。修改 `warpspeed.yml` 后，每次推送都必须重新获得人工批准。

每条规则都可以使用以下三种条件块：

- `if`：仅在条件匹配时应用该规则。
- `unless`：条件匹配时跳过该规则。
- `auto_approve`：条件匹配时，允许 Warpspeed 代替人工批准。

每个条件块至少要指定一个条件，但 `auto_approve` 可以只包含 `skip_review: true`。除[免审批准](#免审批准)时不适用的行数限制外，**同一块内的所有条件都必须满足**。

| 条件 | 示例 | 判断方式 |
| --- | --- | --- |
| `opened_by` | `[ana, acme/payments]` | 只要求 PR 发起人在名单中，后续参与者不影响判断。 |
| `only_authors` | `["renovate[bot]"]` | PR 发起人以及所有编写、提交或推送改动的人都必须在名单中。 |
| `base` | `[main, "release/**"]` | 目标分支必须匹配其中一个模式。 |
| `max_lines` | `250` | 整个 PR 的新增和删除行数之和不能超过此限制。无法确定行数时，视为不匹配。 |

例如，对于改动了 51 行的 PR，`if: { max_lines: 50 }` 会跳过整条规则，而 `auto_approve: { max_lines: 50 }` 会保留规则，改为要求人工批准。

### 批准人数与审批人

默认情况下，需要一位有写入权限的成员批准。PR 发起人、参与改动的人和机器人都不计入人数。同一个人的批准可以同时满足多条规则，但在每条规则中只计一次。

| 规则字段 | 默认值 | 说明 |
| --- | --- | --- |
| `approvals` | `1` | 所需的审批人数，必须为不小于 `1` 的整数。 |
| `approvers` | 任何符合条件的人 | 仅接受指定 GitHub 用户或团队成员的批准，例如 `[ana, acme/payments]`。不要加 `@`。 |
| `fallback` | 无 | 设为 `anyone` 时，如果排除作者后名单里的人数不足，剩下的人仍须全部批准，缺额可由其他符合条件的人补足。 |

### 自动批准

只有**每一条匹配的规则**都设置了 `auto_approve` 且满足其中的条件时，通过审查才能代替人工批准。对于始终需要人工批准的规则，请省略 `auto_approve`。

设置 `approvals: 2` 时，要么由两位符合条件的人批准，要么由 App 单独批准。App 的批准不能抵其中一票。

如果必需的审查要求人工介入，或者有人撤销了 App 的批准，App 就不会再批准同一版本。

### 免审批准

在 `auto_approve` 中设置 `skip_review: true`，即可将该规则覆盖的路径设为受信任路径。默认值为 `false`。与要求人工批准的 `review_policy.ignore_paths` 不同，即使设置了 `run: manual`，只要 PR 不是草稿，App 就可以立即批准。

- **所有改动的路径**都必须匹配至少一条免审规则，包括重命名前后的路径。否则，整个 PR 都按常规审查规则和行数限制处理。
- 如果所有路径都受信任，只有免审规则中的 `auto_approve.max_lines` 生效。每个上限都按整个 PR 的改动行数计算。例如，设置 `auto_approve: { skip_review: true, max_lines: 1000 }` 后，超过 1,000 行就需要人工批准。
- 所有匹配规则中的作者和目标分支条件仍然有效。没有设置 `auto_approve` 的规则始终要求人工批准。来自 fork 的 PR、文件列表不完整的 PR，以及涉及忽略路径或 `warpspeed.yml` 的改动都不能免审批准。
- 仍可在评论中提及 App 来请求审查。只要改动仍符合免审条件，审查结果就不会影响批准。
- 如果后续推送涉及需要审查的路径，即使设置了 `dismiss_stale: false`，Warpspeed 也会撤销先前的免审批准。

### 推送后已有的批准是否有效

可以为每条规则设置 `dismiss_stale`，决定推送新提交后哪些批准仍然有效。

| `dismiss_stale` | 人工批准 | App 的批准 |
| --- | --- | --- |
| `{ people: false, app: true }`（默认） | 继续计入 | 撤销 |
| `true` | 不再计入 | 撤销 |
| `false` | 继续计入 | 保留 |
| `{ people: true, app: false }` | 不再计入 | 保留 |

之前的批准不适用于新匹配的规则。要保留 App 之前的批准，所有匹配的规则都必须允许保留，且改动仍须符合自动批准条件。Warpspeed 绝不会在 GitHub 上撤销他人的批准。
