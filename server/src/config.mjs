import { randomBytes } from 'node:crypto'

/**
 * Settings come from the Worker's environment: `vars` in wrangler.jsonc, secrets set with
 * `wrangler secret put`, and `.dev.vars` when running locally. Filled in by loadConfig() on the
 * first request; the rest of the code reads `config`.
 */
export const config = { problem: '' }

const loopbackUrl = (u) => { try { return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(u).hostname) } catch { return false } }

let loaded = false
export function loadConfig(env) {
  if (loaded) return config
  loaded = true
  const e = (k, d = '') => (typeof env[k] === 'string' && env[k] !== '' ? env[k] : d)
  Object.assign(config, {
    publicUrl: e('PUBLIC_URL', 'http://127.0.0.1:8787').replace(/\/$/, ''),
    jwtSecret: e('JWT_SECRET'),
    devLogin: e('DEV_LOGIN', '0') === '1',
    s3: {
      endpoint: e('S3_ENDPOINT'),
      region: e('S3_REGION', 'auto'),
      bucket: e('S3_BUCKET', 'clutch-clips'),
      accessKeyId: e('S3_ACCESS_KEY_ID'),
      secretAccessKey: e('S3_SECRET_ACCESS_KEY')
    },
    providers: {
      discord: { id: e('DISCORD_CLIENT_ID'), secret: e('DISCORD_CLIENT_SECRET') },
      google: { id: e('GOOGLE_CLIENT_ID'), secret: e('GOOGLE_CLIENT_SECRET') },
      twitch: { id: e('TWITCH_CLIENT_ID'), secret: e('TWITCH_CLIENT_SECRET') }
    },
    stripe: {
      secretKey: e('STRIPE_SECRET_KEY'),
      priceId: e('STRIPE_PRICE_ID'),
      webhookSecret: e('STRIPE_WEBHOOK_SECRET'),
      // Stripe Tax works out and collects VAT / sales tax at checkout. Needs Stripe Tax set up in the dashboard.
      automaticTax: e('STRIPE_AUTOMATIC_TAX', '1') === '1',
      // Test-mode keys (sk_test_) only sell Pro when this is 1: local testing, or a short test on the
      // live server. Otherwise the app's Upgrade button stays off until live keys are in.
      allowTestKeys: e('STRIPE_ALLOW_TEST_KEYS', '0') === '1'
    },
    // Optional: AI features for signed-in users without their own key.
    anthropicKey: e('ANTHROPIC_API_KEY'),
    smartReadModel: e('SMART_READ_MODEL', 'claude-opus-5-5'),
    visionModel: e('VISION_MODEL', 'claude-haiku-5-5'),
    // Hard ceiling on Anthropic calls per day for the whole server, whatever the per-user limits say.
    aiDailyCap: Number(e('AI_DAILY_CAP', '3000'))
  })

  if (config.devLogin && !loopbackUrl(config.publicUrl)) {
    config.problem = 'DEV_LOGIN=1 lets anyone sign in by typing a name. It only runs when PUBLIC_URL is a 127.0.0.1/localhost address.'
  } else if (!config.jwtSecret || config.jwtSecret.startsWith('change-me') || config.jwtSecret.length < 32) {
    if (config.devLogin) {
      // Never keep the example value: anyone could forge tokens with it.
      config.jwtSecret = 'dev-only-secret-' + randomBytes(32).toString('hex')
    } else {
      config.problem = 'Set the JWT_SECRET secret to a long random string (wrangler secret put JWT_SECRET).'
    }
  }
  return config
}

/** True when large uploads can go straight to R2 with a presigned link (needs an R2 API token). */
export const presignEnabled = () => !!(config.s3.endpoint && config.s3.accessKeyId && config.s3.secretAccessKey)
