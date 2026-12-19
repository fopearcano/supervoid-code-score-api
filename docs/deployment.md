# Production deployment

The workflow uses a Cloudflare D1 database named `supervoid-code-score` and publishes the Worker `supervoid-code-score-api` on your account’s `workers.dev` subdomain. It verifies the Worker bundle and migration locally before using any production credentials.

## One-time setup

1. Sign in to your Cloudflare account and enable a [workers.dev subdomain](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/).
2. Create `supervoid-code-score` in D1 and save its database UUID. You can use the dashboard or the Wrangler command below. Keep the checked-in local development binding if Wrangler offers to edit it. [Cloudflare D1 setup](https://developers.cloudflare.com/d1/get-started/)
3. Create an account-scoped deployment token with permission to deploy Worker scripts and write to D1. The Cloudflare Workers edit template can be used as a starting point. Add D1 edit access to the target account. [Cloudflare GitHub Actions credentials](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/)
4. In the [GitHub repository environments](https://github.com/fopearcano/supervoid-code-score-api/settings/environments), configure `production` as shown below. Enter the token directly into GitHub’s secrets form.
5. In **Actions → Score API**, run the workflow on `main`. Once the configuration is set, subsequent pushes to `main` also deploy automatically.

```sh
npm ci
npx wrangler d1 create supervoid-code-score
```

| GitHub setting | Value |
| --- | --- |
| Secret `CLOUDFLARE_API_TOKEN` | Cloudflare production deploy token |
| Variable `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account ID |
| Variable `CLOUDFLARE_D1_DATABASE_ID` | Production D1 UUID |
| Optional variable `CLOUDFLARE_ALLOWED_ORIGINS` | Comma-separated HTTPS origins for web clients |

During deployment GitHub generates a temporary Wrangler production configuration, applies outstanding D1 migrations, publishes the Worker, and reads `/v1/games` from the deployment URL. The workflow summary or verification log provides the API origin to configure in games. The Android WebView origin used by ALMOST-C is included in production. Add the exact origins of other browser-hosted games to the optional setting.

## Account erasure deployment

Before a Worker deployment that includes account deletion, apply the [Supabase account erasure migration](../supabase/migrations/20261219000000_account_deletion.sql) in each configured mirror's SQL Editor. D1 account-deletion migration 0006 is applied by the existing GitHub workflow. Verify the public privacy and deletion resources and the authenticated erasure path using a disposable account only.

## Operations

Add new games and boards through new migrations. Keep previously applied migrations intact because D1 tracks them by filename. Do the same for board tuning so changes are prepared alongside the client release.

API credentials, player recovery keys, and deployment secrets belong outside source control. The only production values needed by games are the public Worker origin and the public game and board identifiers. Each client stores its own player credential.

Old deployments and schema are separate. Use backward-compatible migrations when updating an active Worker. Verify the Cloudflare dashboard and rerun the GitHub workflow after correcting a failed deployment. [D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/)

The Worker’s daily scheduled job removes unused tickets one week after expiration. It keeps submitted runs and leaderboards unless their owner requests account deletion. Scheduled invocations also retry pending erasures and expire completed deletion receipts.

See the [Supabase mirror setup](supabase-mirror.md) to enable a second copy of accepted scores.

## Multiplayer deployment

The existing Worker hosts the PartySocket route. Wrangler applies the additive `multiplayer-v1` Worker migration, which creates the SQLite-backed `RaceRelay` Durable Object. This Durable Object is supported on the Workers Free plan. No additional D1 migration or ticket-signing secret is required. [PartyServer migration guide](https://docs.partykit.io/guides/migrate-to-partyserver/)

Include the browser game's exact HTTPS origin in `CLOUDFLARE_ALLOWED_ORIGINS` before deployment. Ticket issuance and browser WebSocket upgrades validate this allowlist. Ticket-authenticated multiplayer upgrades also support ALMOST-C desktop and iOS custom-scheme WebView origins. The production configuration already includes the Android WebView origin. Run `npm run test:worker` to exercise local D1 and a real PartySocket client before deployment.
