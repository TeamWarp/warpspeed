# Warpspeed

## Tooling

- Use Bun, not npm, pnpm, yarn or Node: `bun install`, `bun run <script>`, `bunx <package>`.
- Type check with `bun check`, not `tsc`.
- Bun loads `.env` automatically, so don't use dotenv.
- Code in `src/` runs in Cloudflare Workers, not Bun. `Bun.*` APIs don't exist there.
- `src/container/` is the exception: it runs on Bun, inside the review container. The Worker also imports its `index.ts`, so that file can't use Bun or import Pi.
- Use Effect generator functions and the `effect` standard library over native equivalents.
- Use GitHub's GraphQL API. Fall back to REST only for what GraphQL doesn't support.

## Names

A name should say what a function does and what it acts on, so a call makes sense without opening the function.

- Don't use a generic verb or noun on its own: `publishCheckIfChanged`, not `publish`, and `requirementRow`, not `row`.
- Say what a number or ID identifies: `pullRequestNumber`, not `number`. Fields in GitHub's data and `warpspeed.yml` keep their own names.
- Make yes/no functions read like a statement: `isRuleActive`, `hasPassingReview`.
- Name converters after what they return: `toApproval`.
- Give each name one meaning. Two functions that do different things can't both be `authorsOf`.

## Comments

Don't add comments. Code should speak for itself through clear names and small, well-named functions. If code needs a comment to be understood, rewrite the code first.

Use them very sparingly, and only for something the code can't show, such as a constraint in an external system. Never describe what the code does.
