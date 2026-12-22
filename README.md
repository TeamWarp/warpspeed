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

To deploy:

```bash
bun run deploy
```

## GitHub App

Set the webhook URL to `<worker url>/webhooks/github`, the content type to `application/json`, and the secret to the value in `.env`.

| Repository permission (read) | Events |
| --- | --- |
| Pull requests | `pull_request`, `pull_request_review` |
| Checks | `check_suite` |
| Commit statuses | `status` |
| Merge queues | `merge_group` |

Run `bun lint` to find problems in the code and `bun fmt` to format it.

This project was created using `bun init` in bun v1.5.0. [Bun](https://bun.com) is a fast all-in-one JavaScript runtime.
