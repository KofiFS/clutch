import { randomUUID } from 'node:crypto'

/**
 * Cloudflare D1 (SQLite). The schema is created on the first request of each Worker instance
 * (every statement is IF NOT EXISTS), so there is no separate migration step.
 */
let D = null
let ready = null

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    name TEXT NOT NULL,
    avatar TEXT,
    email TEXT,
    plan TEXT NOT NULL DEFAULT 'free',
    plan_until INTEGER,
    stripe_customer TEXT,
    stripe_subscription TEXT,
    token_version INTEGER NOT NULL DEFAULT 0,
    created INTEGER NOT NULL,
    UNIQUE (provider, provider_id)
  )`,
  `CREATE TABLE IF NOT EXISTS clips (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    share_id TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    game TEXT,
    duration REAL,
    width INTEGER,
    height INTEGER,
    size INTEGER NOT NULL DEFAULT 0,
    video_key TEXT NOT NULL,
    thumb_key TEXT,
    video_up INTEGER NOT NULL DEFAULT 0,
    thumb_up INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',
    created INTEGER NOT NULL,
    expires INTEGER,
    views INTEGER NOT NULL DEFAULT 0
  )`,
  'CREATE INDEX IF NOT EXISTS clips_user ON clips(user_id)',
  'CREATE INDEX IF NOT EXISTS users_customer ON users(stripe_customer)',
  'CREATE TABLE IF NOT EXISTS ad_stats (ad_id TEXT PRIMARY KEY, impressions INTEGER NOT NULL DEFAULT 0, clicks INTEGER NOT NULL DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS usage_counters (key TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS youtube_links (user_id TEXT PRIMARY KEY, refresh_token TEXT NOT NULL, channel TEXT, created INTEGER NOT NULL)',
  // One-time codes the browser carries back to the app after sign-in; the app swaps one for a session token.
  'CREATE TABLE IF NOT EXISTS login_codes (code TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires INTEGER NOT NULL)'
]

export function bindDb(d1) {
  D = d1
  ready ??= D.batch(SCHEMA.map((s) => D.prepare(s))).catch((e) => { ready = null; throw e })
  return ready
}

const q = (sql, args) => D.prepare(sql).bind(...args.map((a) => (a === undefined ? null : a)))
export const one = (sql, ...args) => q(sql, args).first()
export const all = async (sql, ...args) => (await q(sql, args).all()).results
export const run = async (sql, ...args) => (await q(sql, args).run()).meta?.changes ?? 0

/**
 * Daily limits that can't be raced: a slot is taken in one SQL statement before any work starts,
 * and given back if the request fails before it costs anything. Keys end in `:YYYY-MM-DD`.
 */
export const counters = {
  async take(key, limit) {
    if (limit <= 0) return false
    await run('INSERT INTO usage_counters (key, n) VALUES (?, 0) ON CONFLICT(key) DO NOTHING', key)
    return (await run('UPDATE usage_counters SET n = n + 1 WHERE key = ? AND n < ?', key, limit)) === 1
  },
  give: (key) => run('UPDATE usage_counters SET n = MAX(0, n - 1) WHERE key = ?', key),
  used: async (key) => (await one('SELECT n FROM usage_counters WHERE key = ?', key))?.n ?? 0,
  /** Drop counters from previous days. */
  prune: (today) => run('DELETE FROM usage_counters WHERE key NOT LIKE ?', `%:${today}`)
}

export const users = {
  get: (id) => one('SELECT * FROM users WHERE id = ?', id),
  byCustomer: (cus) => (cus ? one('SELECT * FROM users WHERE stripe_customer = ?', cus) : null),
  async upsert({ provider, providerId, name, avatar, email }) {
    const existing = await one('SELECT * FROM users WHERE provider = ? AND provider_id = ?', provider, providerId)
    if (existing) {
      await run('UPDATE users SET name = ?, avatar = ?, email = COALESCE(?, email) WHERE id = ?', name, avatar ?? null, email ?? null, existing.id)
      return users.get(existing.id)
    }
    const id = randomUUID()
    await run('INSERT INTO users (id, provider, provider_id, name, avatar, email, created) VALUES (?, ?, ?, ?, ?, ?, ?)', id, provider, providerId, name, avatar ?? null, email ?? null, Date.now())
    return users.get(id)
  },
  setPlan: (id, plan, extra = {}) =>
    run('UPDATE users SET plan = ?, plan_until = ?, stripe_customer = COALESCE(?, stripe_customer), stripe_subscription = COALESCE(?, stripe_subscription) WHERE id = ?',
      plan, extra.until ?? null, extra.customer ?? null, extra.subscription ?? null, id),
  /** Signs the account out everywhere: every session token issued before this stops working. */
  revokeSessions: (id) => run('UPDATE users SET token_version = token_version + 1 WHERE id = ?', id)
}

export const loginCodes = {
  add: (code, userId) => run('INSERT INTO login_codes (code, user_id, expires) VALUES (?, ?, ?)', code, userId, Date.now() + 120_000),
  /** Single use: the code is deleted in the same statement that reads it. */
  take: async (code) => (await one('DELETE FROM login_codes WHERE code = ? AND expires > ? RETURNING user_id', code, Date.now()))?.user_id ?? null,
  prune: () => run('DELETE FROM login_codes WHERE expires < ?', Date.now())
}

export const clips = {
  get: (id) => one('SELECT * FROM clips WHERE id = ?', id),
  byShare: (shareId) => one("SELECT c.*, u.name AS user_name, u.avatar AS user_avatar FROM clips c JOIN users u ON u.id = c.user_id WHERE c.share_id = ? AND c.status = 'ready' AND (c.expires IS NULL OR c.expires > ?)", shareId, Date.now()),
  list: (userId) => all("SELECT * FROM clips WHERE user_id = ? AND status = 'ready' ORDER BY created DESC", userId),
  usedBytes: async (userId) => (await one("SELECT COALESCE(SUM(size), 0) AS n FROM clips WHERE user_id = ? AND status != 'deleted'", userId)).n,
  async create(row) {
    await run('INSERT INTO clips (id, user_id, share_id, title, game, duration, width, height, size, video_key, thumb_key, status, created, expires) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      row.id, row.userId, row.shareId, row.title, row.game ?? null, row.duration ?? null, row.width ?? null, row.height ?? null, row.size, row.videoKey, row.thumbKey ?? null, 'pending', Date.now(), row.expires ?? null)
    return clips.get(row.id)
  },
  ready: (id, size) => run("UPDATE clips SET status = 'ready', size = ? WHERE id = ?", size, id),
  remove: (id) => run("UPDATE clips SET status = 'deleted' WHERE id = ?", id),
  view: (id) => run('UPDATE clips SET views = views + 1 WHERE id = ?', id),
  expired: () => all("SELECT * FROM clips WHERE status != 'deleted' AND expires IS NOT NULL AND expires < ?", Date.now()),
  /** Upload tickets that were never completed (e.g. the app closed mid-upload). */
  stalePending: () => all("SELECT * FROM clips WHERE status = 'pending' AND created < ?", Date.now() - 6 * 3600_000),
  /** Deleted while an upload link could still be used (links last at most an hour): delete their files again. */
  recentlyDeleted: () => all("SELECT * FROM clips WHERE status = 'deleted' AND created > ?", Date.now() - 3 * 3600_000),
  isPending: async (id) => (await one("SELECT 1 AS ok FROM clips WHERE id = ? AND status = 'pending'", id)) !== null,
  /** Each upload link works once: claims the video or thumbnail slot of a pending clip. */
  claimUpload: async (id, which) => (await run(`UPDATE clips SET ${which === 'thumb' ? 'thumb_up' : 'video_up'} = 1 WHERE id = ? AND status = 'pending' AND ${which === 'thumb' ? 'thumb_up' : 'video_up'} = 0`, id)) === 1,
  releaseUpload: (id, which) => run(`UPDATE clips SET ${which === 'thumb' ? 'thumb_up' : 'video_up'} = 0 WHERE id = ? AND status = 'pending'`, id)
}

export const adStats = {
  bump: async (adId, field) => {
    await run('INSERT INTO ad_stats (ad_id) VALUES (?) ON CONFLICT(ad_id) DO NOTHING', adId)
    await run(`UPDATE ad_stats SET ${field === 'click' ? 'clicks = clicks + 1' : 'impressions = impressions + 1'} WHERE ad_id = ?`, adId)
  }
}
