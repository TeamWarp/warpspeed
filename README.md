# warpspeed

To install dependencies:

```bash
bun install
```

Create `.env` from the example and set `GITHUB_WEBHOOK_SECRET`:

```bash
cp .env.example .env
```

Connect Cloudflare once. Running locally needs it too, because Alchemy keeps its deployment state there:

```bash
bun alchemy profile edit --add Cloudflare
```

To run locally:

```bash
bun run dev
```

To type check:

```bash
bun check
```

To run the tests:

```bash
bun test
```

To deploy:

```bash
bun run deploy
```

## GitHub App

Set the webhook URL to `<worker url>/webhooks/github` and the webhook secret to the value in `.env`. Then add the App's ID and a new private key to `.env`.

On the App's **Permissions & events** page, set these permissions and subscribe to their events:

| Repository permission | What it's for | Events |
| --- | --- | --- |
| Contents (read) | Read `warpspeed.yml` and the repository's files | |
| Pull requests (read and write) | Read changes and reviews, submit approvals, and react to comments on the diff | `pull_request`, `pull_request_review`, `pull_request_review_comment` |
| Issues (read and write) | Read comments in a pull request's main thread, which GitHub counts as issue comments, and react to them | `issue_comment` |
| Checks (read and write) | Publish our check and read CI results | `check_suite` |
| Commit statuses (read) | Read CI results that aren't checks, such as Vercel's | `status` |
| Merge queues (read) | See when a pull request enters the merge queue | `merge_group` |
| Metadata (read) | See which checks a branch requires and who has write access. GitHub adds this one itself | |

It also needs the organization permission Members (read), to look up teams.

When you add a permission, GitHub emails the organization's owners. It doesn't take effect until one of them approves it.

Issues, write access to Pull requests, and the two comment events are for features that aren't built yet: submitting approvals, and starting a review when someone tags `@warpspeed-reviewer` in a comment.

Run `bun lint` to find problems in the code and `bun fmt` to format it.

This project was created using `bun init` in bun v1.5.0. [Bun](https://bun.com) is a fast all-in-one JavaScript runtime.
