# Clutch Cloud

The backend behind Clutch's optional cloud features. The desktop app works fully without it; you
only need it for **sign-in, share links, cloud storage, auto-upload accounts, Clutch Pro and the
sponsored-card feed**.

It runs on **Cloudflare**: a Worker for the API and share pages, **D1** for accounts and clips,
**R2** for the video files. All three have free tiers and then charge by use, and R2 has no download
fees, so watching a share link costs nothing. Live at `https://cloud.kofifshang.dev`.

```bash
cd server
npm install
cp .dev.vars.example .dev.vars   # local settings; DEV_LOGIN=1 gives a type-your-name sign-in
npm run dev                      # http://127.0.0.1:8787, with local D1 and R2
npm test                         # security and payment tests against a throwaway local Worker
```

## What it does

| Endpoint | Purpose |
|---|---|
| `GET /auth/providers` | Which sign-in buttons the app should show |
| `GET /auth/:provider/start?redirect=…` | Starts Discord / Google / Twitch sign-in. Only `http://127.0.0.1:<port>` redirects are accepted |
| `POST /auth/exchange` | The app swaps the one-time code the browser brought back for its session token |
| `GET /api/me` | Account, plan, features, cloud usage |
| `POST /api/sessions/revoke` | Sign out everywhere (the app calls it on sign-out) |
| `POST /api/clips` → upload → `POST /api/clips/:id/complete` | Cloud upload with quota and per-clip size checks |
| `GET /s/:id`, `/media/:id/video.mp4` | Public watch page (plays inline in Discord) and the video, with Range support |
| `POST /api/billing/checkout`, `/api/billing/portal`, `/webhooks/stripe` | Clutch Pro via Stripe, with Stripe Tax |
| `GET /api/ads?placement=home` | Sponsored cards from `ads.json` (no tracking, aggregate counts only) |

Plans and limits live in `src/plans.mjs`. Free share links expire after 30 days; an hourly cron
deletes expired links and abandoned uploads. Each address gets 120 API calls and 20 sign-in calls a
minute (`ratelimits` in `wrangler.jsonc`).

Uploads up to 95 MB go through the Worker with a one-time link. Bigger ones (Pro allows 1 GB, past
the Worker's request limit) go straight to R2 with a presigned link, which needs an R2 API token.

## First deploy

1. `npx wrangler login`
2. `npx wrangler d1 create clutch-cloud`, then put the `database_id` it prints into `wrangler.jsonc`.
3. `npx wrangler r2 bucket create clutch-clips` (R2 must be turned on in the dashboard first).
4. Secrets, one at a time (each asks for the value; nothing goes in a file):
   `npx wrangler secret put JWT_SECRET` (64+ random characters), then the sign-in, Stripe and R2
   values below as you set them up.
5. `npm run deploy`. The custom domain `cloud.kofifshang.dev` is created on the first deploy.
6. In the desktop app, set `OFFICIAL_CLOUD_URL` in `src/shared/types.ts` to the address and ship an update.

The database tables are created on the first request, so there is no migration step.

## Sign-in

Create an OAuth app for each provider and set its redirect URL to `PUBLIC_URL/auth/<provider>/callback`:

- **Discord**: discord.com/developers/applications → OAuth2. Scopes `identify email`.
  Secrets `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`.
- **Google / YouTube**: console.cloud.google.com → Credentials → OAuth client (Web application).
  Add `PUBLIC_URL/auth/youtube/callback` too for one-click YouTube. `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`.
- **Twitch**: dev.twitch.tv/console → Register application. `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`.

`DEV_LOGIN=1` adds a type-your-name test login. It refuses to run unless `PUBLIC_URL` is a
127.0.0.1/localhost address, and those routes only answer requests from the same PC.

## Subscriptions (Clutch Pro)

1. Stripe → Product catalog → "Clutch Pro", recurring monthly price ($4.99, *tax included in price*).
   Secret `STRIPE_PRICE_ID` = the price id (`price_…`).
2. Stripe → Tax: set your business address and turn on Stripe Tax. Checkout then adds or includes VAT
   and sales tax from the buyer's address. Set the var `STRIPE_AUTOMATIC_TAX=0` to switch it off.
3. Stripe → Developers → Webhooks → endpoint `PUBLIC_URL/webhooks/stripe` with events
   `checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`.
   Secret `STRIPE_WEBHOOK_SECRET` = its signing secret (`whsec_…`).
4. Stripe → Settings → Billing → Customer portal: turn it on, so "Manage subscription" works.
5. Secret `STRIPE_SECRET_KEY` (`sk_live_…`, or a restricted key with Checkout, Customer portal and
   Customers write access).

Test the whole flow in Stripe's test mode first (`sk_test_…` keys in `.dev.vars`, card 4242 4242 4242 4242).

## Large uploads (R2 API token)

R2 → Manage API tokens → create a token with **Object Read & Write** on `clutch-clips`. Secrets
`S3_ENDPOINT` (`https://<account-id>.r2.cloudflarestorage.com`), `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`.
Without it, clips over 95 MB can't be uploaded (Free's limit is 100 MB, so this mainly matters for Pro).

## AI features (optional)

`ANTHROPIC_API_KEY` turns on smart read (settings import) and screen watching for signed-in users
without their own key. Limits are in `src/plans.mjs` (screen checks 60/day Free, 800/day Pro; smart
reads 3/day Free, 25/day Pro) and `AI_DAILY_CAP` caps the whole server.
