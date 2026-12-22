<p align="left">
  <img src="apps/web/public/logo.svg" width="40" alt="tokenburnmarket mark" />
</p>

# tokenburnmarket

**Who burns the most tokens?** Compete on AI coding usage, race other developer communities and predict the winners with play credits.

Start at `/communities` for league standings, `/compare` for a head-to-head chart, or `/markets` for open questions and your positions. Credits have no cash value.

Built by [Formidable Builders](https://formidable.builders). Licensed under the [MIT + NO CLAUDE License (`MITNC-1.0`)](LICENSE). Commits before the switch to `MITNC-1.0` stay available under the MIT License, and vendored third-party files keep their original MIT headers.

## How it works

1. Install the collector with Node.js 22.15 or later. Run `tokenburnmarket connect` and approve the short code in your browser. The [setup guide](apps/web/src/app/docs/setup/page.tsx) covers updates and Antigravity discovery.
2. Run `tokenburnmarket daemon install` for automatic uploads at the four UTC sync slots. Signed uploads include counts and hashed identifiers. Prompts stay on your machine.
3. Join a public community. Each UTC day its top three eligible builders score up to 100 million points each. Your first current public community earns your points from the first full UTC day of membership. Share a weekly or monthly matchup link to follow the race.
4. Earn credits on closed days. Choose an outcome and preview how your budget affects the price, or sell shares before trading closes. A winning share pays one credit. If a market is void, open shares are refunded at cost.

### What counts

Collector **0.6.0+** and the measurement service score the eligible subset of the latest seven UTC days, including today, at standard server prices. Completed Codex, Claude and Antigravity turns in T3 Code must match local history. From 0.7.0, the same goes for Claude Code, Codex, Grok CLI and Antigravity responses [reported live to the daemon](packages/cli/README.md#score-agents-used-outside-t3-code). Local records can be edited. The independent alternative is a server-fetched OpenAI or Anthropic report for a dedicated API key configured by an operator. Unsupported local totals cannot earn new points. Earlier accepted scores are preserved.

The league and newly opened markets require positive, checked usage with qualifying evidence. Duplicates, reported totals and quarantined rows are excluded. Existing markets keep their original rules and trades. See [competition and settlement](docs/adr/0010-community-league-and-market-rules.md) and [collector coverage](packages/cli/README.md#usage-sources).

## Repository

```
apps/web         Next.js App Router on Vercel. Neon Postgres, Drizzle, GitHub sign-in.
packages/core    Pure domain logic: mint curve, LMSR market maker, plausibility checks, sync schema. Tested.
packages/cli     npm `tokenburnmarket`: connect | sync | daemon | mcp | status. Depends on ccusage + core.
docs/adr         Architecture decisions.
docs/superpowers/specs   The v1 design spec.
CONTEXT.md       Vocabulary. Read this before naming anything.
DESIGN.md        Look, motion, voice.
CLAUDE.md        Entry point for coding agents.
```

## Develop

Requires Node.js 22.15 or later and pnpm 12.

```sh
pnpm install
cp .env.example apps/web/.env.local          # Neon DATABASE_URL, AUTH_SECRET, GitHub OAuth id + secret
pnpm --filter @tokenburnmarket/web db:migrate   # apply migrations to that database
pnpm dev                                      # web on http://localhost:3000
pnpm check && pnpm test && pnpm lint && pnpm build
```

Use a disposable test database for integration and browser tests. Tests write fixtures to the configured database.

Without a GitHub OAuth app, set `DEV_USER` to a GitHub handle and `/signin` offers a local
sign-in as that Builder. That provider is never registered in production.

Schema lives in `apps/web/src/db/schema.ts`. After changing it, run
`pnpm --filter @tokenburnmarket/web db:generate` and commit the SQL in `apps/web/drizzle/`.

## Design and decisions

- [ADR 0001](docs/adr/0001-nextjs-neon-drizzle-github-oauth.md) Next.js on Vercel, Neon + Drizzle, GitHub OAuth
- [ADR 0002](docs/adr/0002-lmsr-house-backed-market-maker.md) LMSR house-backed market maker
- [ADR 0003](docs/adr/0003-receipt-streams-and-trust-levels.md) Signed syncs, receipt streams, trust levels
- [ADR 0004](docs/adr/0004-curved-daily-credit-mint.md) Curved daily credit mint
- [ADR 0010](docs/adr/0010-community-league-and-market-rules.md) Community scoring, market terms and settlement
- [v1 spec](docs/superpowers/specs/2026-08-17-tokenburnmarket-v1-design.md)

## Contributing

Work is broken into tracer-bullet issues labeled `ready-for-agent`, each listing what blocks it. Pick one whose blockers are done, open a PR against `main`. Keep copy short and human, keep numbers tabular, keep yellow for one action per view. See `DESIGN.md`.

## Production

Live at **https://tokenburnmarket.vercel.app**. Docs at [/docs](https://tokenburnmarket.vercel.app/docs).

Vercel project `tokenburnmarket` under the `stockestate` team (Pro), Root Directory `apps/web`, connected to this repository for automatic deploys. The pnpm workspace installs from the repo root, so `packages/core` builds with the app. Cron schedules come from `apps/web/vercel.json`, which is the project root Vercel builds.

Environment variables, set for Production and Preview:

| variable | value |
| --- | --- |
| `DATABASE_URL` | Neon Postgres. One database serves development and production for now; split it before there are real users. |
| `AUTH_SECRET` | 32 random bytes, base64. Generated for the deployment, not shared with development. |
| `CRON_SECRET` | The bearer token the cron routes check. Without it they answer 401. |
| `ADMIN_HANDLES` | `alexconstantin` |
| `NEXT_PUBLIC_APP_URL` | `https://tokenburnmarket.vercel.app` |
| `AUTH_GITHUB_ID`, `AUTH_GITHUB_SECRET` | Not set yet. Sign-in is dark until they are. See below. |

### Sign-in needs a GitHub OAuth app

A human has to create it; there is no API for this. Once it exists, sign-in works with no code change.

1. Go to https://github.com/settings/developers (or the org's developer settings) and choose **New OAuth App**.
2. Application name `tokenburnmarket`, homepage URL `https://tokenburnmarket.vercel.app`.
3. Authorization callback URL: `https://tokenburnmarket.vercel.app/api/auth/callback/github`.
4. Register, then **Generate a new client secret**.
5. `vercel env add AUTH_GITHUB_ID production` and `vercel env add AUTH_GITHUB_SECRET production`, then the same for `preview`.
6. Redeploy: `vercel deploy --prod`.

For preview deployments, add a second OAuth app whose callback is the preview URL, or accept that sign-in only works in production.

### Cron schedules

All three crons run inside the midnight sync slot so they share one database wake-up (ADR 0005). `/api/cron/markets` runs at 00:05 UTC, opening a global Model Race from the top models of the trailing seven UTC days while keeping Community markets weekly. `/api/cron/resolve` runs at 00:10 UTC. `/api/cron/mint` runs at 00:20 UTC and also prunes Receipt Streams older than seven days. Deployment Protection is switched off for this project because the app is public and the cron endpoints authenticate with `CRON_SECRET`.
