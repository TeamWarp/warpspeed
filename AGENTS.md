# Warpspeed

## Tooling

- Use Bun, not npm, pnpm, yarn or Node: `bun install`, `bun run <script>`, `bunx <package>`.
- Type check with `bun check`, not `tsc`.
- Bun loads `.env` automatically, so don't use dotenv.
- Code in `src/` runs in Cloudflare Workers, not Bun. `Bun.*` APIs don't exist there.

## Comments

Don't add comments. Code should speak for itself through clear names and small, well-named functions. If code needs a comment to be understood, rewrite the code first.

Use them very sparingly, and only for something the code can't show, such as a constraint in an external system. Never describe what the code does.
