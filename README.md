# warpspeed

To install dependencies:

```bash
bun install
```

Create `.env` from the example and set `GITHUB_WEBHOOK_SECRET` and `ANTHROPIC_API_KEY`. 

```bash
cp .env.example .env
```

Connect Cloudflare once. Running locally needs it too, because Alchemy keeps its deployment state there:

```bash
bun alchemy profile edit --add Cloudflare
```

To run locally, start Docker first. Reviews run in a container, and Alchemy builds its image:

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

To deploy, which also needs Docker:

```bash
bun run deploy
```

## GitHub App

Set the webhook URL to `<worker url>/webhooks/github` and the webhook secret to the value in `.env`. Then add the App's ID and a new private key to `.env`. Running locally and deploying both need them.

You can name the App anything. Its name is also its tag, so an App called Acme Reviewer is tagged as `@acme-reviewer`. Each deploy looks the name up on GitHub and prints the tag. If you rename the App, deploy again.

On the App's **Permissions & events** page, set these permissions and subscribe to their events:

| Repository permission | What it's for | Events |
| --- | --- | --- |
| Contents (read) | Read `warpspeed.yml` and the repository's files | |
| Pull requests (read and write) | Read changes and reviews, submit approvals, comment on the diff, and react to reviews and comments on the diff | `pull_request`, `pull_request_review`, `pull_request_review_comment` |
| Issues (read and write) | Read comments in a pull request's main thread, which GitHub counts as issue comments, and react to them | `issue_comment` |
| Checks (read and write) | Publish our check and read CI results | `check_suite` |
| Commit statuses (read) | Read CI results that aren't checks, such as Vercel's | `status` |
| Merge queues (read) | See when a pull request enters the merge queue | `merge_group` |
| Metadata (read) | See which checks a branch requires and who has write access. GitHub adds this one itself | |

It also needs the organization permission Members (read), to look up teams.

When you add a permission, GitHub emails the organization's owners. It doesn't take effect until one of them approves it.

Run `bun lint` to find problems in the code and `bun fmt` to format it.

This project was created using `bun init` in bun v1.5.0. [Bun](https://bun.com) is a fast all-in-one JavaScript runtime.

## When the App approves

With `mode: enforce`, the App approves a pull request once its review passes and every rule that applies has `auto_approve`. Its check only passes once GitHub has that approval, unless people already approved.

- After a push, `dismiss_stale` decides which earlier approvals still count. Use `true` for none, `false` for all, or `{ people: false, app: true }` to choose separately. That last one is the default.
- The App only dismisses its own approvals, never anyone else's.
- If someone dismisses the App's approval, it doesn't approve that commit again. A new commit starts over.
- It waits with drafts until they're ready.

Switching to `mode: observe` leaves the approvals the App already gave, so dismiss those first. Removing `warpspeed.yml` does dismiss them, but only once something happens on each pull request.

## Asking for a review

Tag the App in a comment on a pull request, such as `@acme-reviewer`. You can do that in the main thread, on the diff, or in the summary of a review. The App reacts with 👀 and starts a review right away, whatever `warpspeed.yml` says about when reviews run.

- You need write access to the repository.
- Tags in quotes or code don't count, and neither do tags added by editing a comment.
- Pull requests from forks can't be reviewed yet.
- The App doesn't read the rest of your comment, so you can't give it instructions.

