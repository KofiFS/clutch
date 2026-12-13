import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { config, loadConfig, presignEnabled } from './config.mjs'
import { adStats, bindDb, clips, counters, loginCodes, users } from './db.mjs'
import { verify } from './jwt.mjs'
import { enabledProviders, finish, isProvider, readState, safeRedirect, sessionToken, startUrl } from './oauth.mjs'
import { PLANS, planOf } from './plans.mjs'
import { bindStorage, storage, WORKER_UPLOAD_MAX } from './storage.mjs'
import { billingEnabled, checkoutUrl, handleEvent, portalUrl, verifyWebhook } from './billing.mjs'
import { devLoginPage, messagePage, sharePage } from './pages.mjs'
import { smartRead, smartReadEnabled, takeSmartRead } from './importer.mjs'
import { judgeFrames, takeVisionCheck, visionEnabled } from './vision.mjs'
import { youtubeAccessToken, youtubeConnectUrl, youtubeDisconnect, youtubeEnabled, youtubeFinish, youtubeStatus } from './youtube.mjs'
import adsFile from '../ads.json'

/**
 * Clutch Cloud as a Cloudflare Worker: sign-in, cloud clips and share links, Pro subscriptions
 * (Stripe), sponsored cards, and the optional AI features. See README.md and wrangler.jsonc.
 */

// ---------------- helpers ----------------
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status } }
const send = (status, body, headers = {}) => {
  const isStr = typeof body === 'string'
  return new Response(isStr ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': isStr ? 'text/html; charset=utf-8' : 'application/json', 'X-Content-Type-Options': 'nosniff', ...headers }
  })
}
const redirect = (to) => new Response(null, { status: 302, headers: { Location: to, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } })
const today = () => new Date().toISOString().slice(0, 10)

const LOOPBACK = ['127.0.0.1', '::1', '::ffff:127.0.0.1']
const clientIp = (req) => req.headers.get('cf-connecting-ip') ?? ''
const isLoopback = (req, url) => { const ip = clientIp(req); return ip ? LOOPBACK.includes(ip) : ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) }
/** Addresses are only kept as a salted hash, and only for a day (ad counting). */
const ipTag = (req) => createHash('sha256').update(`${config.jwtSecret}|${clientIp(req)}`).digest('base64url').slice(0, 16)

// Ad counters are public, so each address counts once per card per day (clicks) and a few times per hour (views).
async function countAd(req, id, kind) {
  const hour = new Date().getUTCHours()
  const key = kind === 'click' ? `adc:${ipTag(req)}:${id}:${today()}` : `adv:${ipTag(req)}:${id}:${hour}:${today()}`
  if (await counters.take(key, kind === 'click' ? 1 : 6)) await adStats.bump(id, kind)
}

async function readBody(req, limit = 64 * 1024) {
  if (Number(req.headers.get('content-length') ?? 0) > limit) throw new HttpError(413, 'Body too large')
  if (!req.body) return ''
  const reader = req.body.getReader()
  const chunks = []
  let n = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    n += value.length
    if (n > limit) { await reader.cancel().catch(() => undefined); throw new HttpError(413, 'Body too large') }
    chunks.push(value)
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8')
}
const json = async (req, limit) => {
  const raw = await readBody(req, limit)
  try { return JSON.parse(raw || '{}') } catch { throw new HttpError(400, 'Invalid JSON') }
}
async function authed(req) {
  const t = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '')
  const s = verify(t, 'session')
  const user = s && (await users.get(s.sub))
  // A token from before "sign out everywhere" carries an old version and stops working.
  if (!user || (s.v ?? 0) !== (user.token_version ?? 0)) throw new HttpError(401, 'Sign in again')
  return user
}
const shareUrl = (c) => `${config.publicUrl}/s/${c.share_id}`
const publicClip = (c) => ({ id: c.id, title: c.title, game: c.game, duration: c.duration, size: c.size, created: c.created, expires: c.expires, views: c.views, shareUrl: shareUrl(c) })
const me = async (u) => {
  const plan = planOf(u)
  return {
    user: { id: u.id, name: u.name, avatar: u.avatar, provider: u.provider, email: u.email },
    plan: { id: plan.id, name: plan.name, until: u.plan_until ?? null, storageBytes: plan.storageBytes, maxClipBytes: plan.maxClipBytes, linkDays: plan.linkDays, features: plan.features },
    usage: { bytes: await clips.usedBytes(u.id) },
    billing: { enabled: billingEnabled(), hasSubscription: !!u.stripe_subscription }
  }
}

/** After sign-in the browser goes back to the app with a one-time code (not the session token itself). */
async function backToApp(appUrl, user) {
  const code = randomBytes(24).toString('base64url')
  await loginCodes.add(code, user.id)
  return redirect(`${appUrl}${appUrl.includes('?') ? '&' : '?'}code=${code}`)
}

/** Clips under this size are refused: no real video is this small, and tiny clips were a way around the quota. */
const MIN_CLIP_BYTES = 10 * 1024
const MAX_THUMB_BYTES = 2 * 1024 ** 2

const loadAds = () => adsFile.ads ?? []
function pickAds(placement, count) {
  // The Pro card only while Pro can actually be bought (live Stripe keys).
  const pool = loadAds().filter((a) => (!placement || (a.placements ?? []).includes(placement)) && (a.url !== 'clutch://pro' || billingEnabled()))
  const out = []
  while (pool.length && out.length < count) {
    const total = pool.reduce((n, a) => n + (a.weight ?? 1), 0)
    let r = Math.random() * total
    const i = pool.findIndex((a) => (r -= a.weight ?? 1) <= 0)
    out.push(pool.splice(Math.max(0, i), 1)[0])
  }
  return out.map(({ id, title, body, cta, url, image, sponsor }) => ({ id, title, body, cta, url, image, sponsor }))
}

/** Per-address request limits (Cloudflare's rate limiter). Share pages and media are not limited. */
async function rateLimited(env, req, p) {
  const limiter = p.startsWith('/auth/') ? env.AUTH_LIMIT : p.startsWith('/api/') || p.startsWith('/upload/') ? env.API_LIMIT : null
  if (!limiter || env.RATE_LIMITS === '0') return false
  const { success } = await limiter.limit({ key: clientIp(req) || 'local' })
  return !success
}

// ---------------- routes ----------------
async function route(req, env) {
  const url = new URL(req.url)
  const p = url.pathname
  const m = (re) => re.exec(p)
  let r

  if (req.method === 'GET' && p === '/health') return send(200, { ok: true })
  if (await rateLimited(env, req, p)) return send(429, { error: 'Too many requests. Wait a minute and try again.' }, { 'Retry-After': '60' })

  // --- sign-in ---
  if (req.method === 'GET' && p === '/auth/providers') return send(200, { providers: enabledProviders() })
  if (req.method === 'GET' && (r = m(/^\/auth\/(\w+)\/start$/))) {
    const provider = r[1]
    const back = safeRedirect(url.searchParams.get('redirect') ?? '')
    if (!isProvider(provider)) return send(404, messagePage('Not available', `${provider} sign-in is not set up on this server.`))
    if (!back) return send(400, messagePage('Bad request', 'Sign-in can only return to the Clutch app on this computer.'))
    return redirect(startUrl(provider, back))
  }
  if (config.devLogin && (p.startsWith('/auth/dev/') || p === '/api/dev/plan') && !isLoopback(req, url)) throw new HttpError(404, 'Not found')
  if (req.method === 'GET' && p === '/auth/dev/form' && config.devLogin) return send(200, devLoginPage(url.searchParams.get('state') ?? ''))
  if (req.method === 'POST' && p === '/auth/dev/callback' && config.devLogin) {
    const form = new URLSearchParams(await readBody(req))
    const st = readState(form.get('state'), 'dev')
    if (!st) return send(400, messagePage('Expired', 'That sign-in link expired. Try again from the app.'))
    const name = (form.get('name') ?? 'Tester').trim().slice(0, 40) || 'Tester'
    return backToApp(st.redirect, await users.upsert({ provider: 'dev', providerId: name.toLowerCase(), name }))
  }
  if (req.method === 'GET' && (r = m(/^\/auth\/(\w+)\/callback$/)) && r[1] !== 'youtube') {
    const provider = r[1]
    const st = readState(url.searchParams.get('state'), provider)
    if (!st) return send(400, messagePage('Expired', 'That sign-in link expired. Try again from the app.'))
    const sep = st.redirect.includes('?') ? '&' : '?'
    if (url.searchParams.get('error')) return redirect(`${st.redirect}${sep}error=${encodeURIComponent(url.searchParams.get('error'))}`)
    try {
      return await backToApp(st.redirect, await finish(provider, url.searchParams.get('code') ?? ''))
    } catch (e) {
      return redirect(`${st.redirect}${sep}error=${encodeURIComponent(e.message)}`)
    }
  }
  // The app swaps the one-time code for its session token over a direct request.
  if (req.method === 'POST' && p === '/auth/exchange') {
    const b = await json(req)
    const userId = typeof b.code === 'string' ? await loginCodes.take(b.code) : null
    const user = userId && (await users.get(userId))
    if (!user) throw new HttpError(400, 'That sign-in expired. Try again.')
    return send(200, { token: sessionToken(user) }, { 'Cache-Control': 'no-store' })
  }

  // --- account ---
  if (req.method === 'GET' && p === '/api/me') return send(200, await me(await authed(req)))
  if (req.method === 'GET' && p === '/api/plans') return send(200, { plans: PLANS, billing: billingEnabled() })
  // Sign out everywhere: every session token issued so far stops working.
  if (req.method === 'POST' && p === '/api/sessions/revoke') {
    await users.revokeSessions((await authed(req)).id)
    return send(200, { ok: true })
  }

  // --- cloud clips ---
  if (req.method === 'POST' && p === '/api/clips') {
    const user = await authed(req)
    const plan = planOf(user)
    const b = await json(req)
    const size = Number(b.size)
    if (!Number.isFinite(size) || size < MIN_CLIP_BYTES) throw new HttpError(400, 'size required')
    const thumbSize = Math.min(Math.max(0, Math.floor(Number(b.thumbSize) || 0)), MAX_THUMB_BYTES)
    if (size > plan.maxClipBytes) throw new HttpError(413, `Clips can be up to ${Math.round(plan.maxClipBytes / 1024 ** 2)} MB on ${plan.name}.`)
    if (size > WORKER_UPLOAD_MAX && !presignEnabled()) throw new HttpError(503, 'Uploads this big are not set up on this server yet.')
    if ((await clips.usedBytes(user.id)) + size + thumbSize > plan.storageBytes) throw new HttpError(507, `Your ${Math.round(plan.storageBytes / 1024 ** 3)} GB of cloud space is full. Delete some cloud clips${plan.id === 'free' ? ' or upgrade to Pro' : ''}.`)
    const id = randomUUID()
    const c = await clips.create({
      id, userId: user.id, shareId: randomBytes(6).toString('base64url'),
      title: String(b.title ?? 'Clip').slice(0, 120), game: b.game ? String(b.game).slice(0, 80) : null,
      duration: Number(b.duration) || null, width: Number(b.width) || null, height: Number(b.height) || null,
      size: Math.floor(size) + thumbSize, videoKey: `${user.id}/${id}.mp4`, thumbKey: thumbSize ? `${user.id}/${id}.jpg` : null,
      expires: plan.linkDays ? Date.now() + plan.linkDays * 86400_000 : null
    })
    return send(200, {
      id,
      shareUrl: shareUrl(c),
      expires: c.expires,
      // The upload must be exactly the size declared here (signed into the link).
      video: storage.uploadUrl(c.video_key, 'video/mp4', Math.floor(size), id, 'video'),
      thumb: c.thumb_key ? storage.uploadUrl(c.thumb_key, 'image/jpeg', thumbSize, id, 'thumb') : null
    })
  }
  if (req.method === 'PUT' && (r = m(/^\/upload\/(.+)$/))) {
    const t = verify(decodeURIComponent(r[1]), 'upload')
    if (!t) throw new HttpError(403, 'Upload link expired')
    const which = t.which === 'thumb' ? 'thumb' : 'video'
    // Each link works once, and only while its clip is still waiting for its upload.
    if (!t.clip || !(await clips.claimUpload(t.clip, which))) throw new HttpError(403, 'Upload link already used')
    try {
      const n = await storage.write(t.key, req, t.max, which === 'thumb' ? 'image/jpeg' : 'video/mp4', () => clips.isPending(t.clip))
      return send(200, { ok: true, bytes: n })
    } catch (e) {
      await clips.releaseUpload(t.clip, which)
      throw e
    }
  }
  if (req.method === 'POST' && (r = m(/^\/api\/clips\/([\w-]+)\/complete$/))) {
    const user = await authed(req)
    const c = await clips.get(r[1])
    if (!c || c.user_id !== user.id) throw new HttpError(404, 'Not found')
    if (c.status !== 'pending') throw new HttpError(409, 'Already finished')
    const size = await storage.size(c.video_key)
    if (size <= 0) throw new HttpError(409, 'Upload not finished')
    const thumb = c.thumb_key ? Math.max(0, await storage.size(c.thumb_key)) : 0
    // Check what actually arrived, not what the app said it would send.
    const plan = planOf(user)
    const others = (await clips.usedBytes(user.id)) - c.size
    if (size + thumb > c.size || size < MIN_CLIP_BYTES || size > plan.maxClipBytes || thumb > MAX_THUMB_BYTES || others + size + thumb > plan.storageBytes) {
      await storage.remove(c.video_key)
      await storage.remove(c.thumb_key)
      await clips.remove(c.id)
      throw new HttpError(413, 'The upload was bigger than announced or than your cloud space allows.')
    }
    await clips.ready(c.id, size + thumb)
    return send(200, publicClip(await clips.get(c.id)))
  }
  if (req.method === 'GET' && p === '/api/clips') return send(200, { clips: (await clips.list((await authed(req)).id)).map(publicClip) })
  if (req.method === 'DELETE' && (r = m(/^\/api\/clips\/([\w-]+)$/))) {
    const user = await authed(req)
    const c = await clips.get(r[1])
    if (!c || c.user_id !== user.id) throw new HttpError(404, 'Not found')
    await clips.remove(c.id)
    await storage.remove(c.video_key)
    await storage.remove(c.thumb_key)
    return send(200, { ok: true })
  }

  // --- public share pages ---
  if (req.method === 'GET' && (r = m(/^\/s\/([\w-]+)$/))) {
    const c = await clips.byShare(r[1])
    if (!c) return send(404, messagePage('Clip not found', 'This link was deleted or has expired.'))
    await clips.view(c.id)
    return send(200, sharePage(c))
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && (r = m(/^\/media\/([\w-]+)\/(video\.mp4|thumb\.jpg)$/))) {
    const c = await clips.byShare(r[1])
    if (!c) return send(404, { error: 'not found' })
    const key = r[2] === 'video.mp4' ? c.video_key : c.thumb_key
    if (!key) return send(404, { error: 'not found' })
    return storage.serve(key, req, r[2] === 'video.mp4' ? 'video/mp4' : 'image/jpeg')
  }

  // --- billing ---
  if (req.method === 'POST' && p === '/api/billing/checkout') {
    const user = await authed(req)
    if (!billingEnabled()) throw new HttpError(503, 'Subscriptions are not set up on this server yet.')
    return send(200, { url: await checkoutUrl(user) })
  }
  if (req.method === 'POST' && p === '/api/billing/portal') return send(200, { url: await portalUrl(await authed(req)) })
  if (req.method === 'GET' && p === '/billing/done') return send(200, messagePage(url.searchParams.get('ok') === '1' ? 'Thanks for supporting Clutch!' : 'No changes made', 'You can close this tab and go back to the app.'))
  if (req.method === 'POST' && p === '/webhooks/stripe') {
    const raw = await readBody(req, 1024 * 1024)
    if (!verifyWebhook(raw, req.headers.get('stripe-signature'))) throw new HttpError(400, 'Bad signature')
    return send(200, { result: await handleEvent(JSON.parse(raw)) })
  }
  if (req.method === 'POST' && p === '/api/dev/plan' && config.devLogin) {
    const user = await authed(req)
    const b = await json(req)
    await users.setPlan(user.id, b.plan === 'pro' ? 'pro' : 'free')
    return send(200, await me(await users.get(user.id)))
  }

  // --- settings import: smart read of screenshots (the app reads them offline first) ---
  if (req.method === 'POST' && p === '/api/import/read') {
    const user = await authed(req)
    if (!smartReadEnabled()) throw new HttpError(503, 'Smart read is not set up on this server.')
    // Taken before reading the body, so parallel requests can't all pass the check.
    const slot = await takeSmartRead(user.id, planOf(user).features.smartReadsPerDay ?? 3)
    if (!slot) throw new HttpError(429, "You have used all of today's smart reads. Try again tomorrow.")
    let images
    try {
      const body = await json(req, 12 * 1024 * 1024)
      images = Array.isArray(body.images) ? body.images.slice(0, 4) : []
      if (!images.length || !images.every((i) => i && ['image/jpeg', 'image/png', 'image/webp'].includes(i.media_type) && typeof i.data === 'string' && i.data.length < 5_000_000)) throw new HttpError(400, 'Send 1 to 4 JPEG or PNG screenshots')
    } catch (e) { await slot.release(); throw e }
    try {
      return send(200, { settings: await smartRead(images), left: slot.left })
    } catch (e) {
      console.error('[smart-read]', e?.message ?? e)
      throw new HttpError(502, 'The smart read failed. Try again in a minute.')
    }
  }

  // --- YouTube through the Clutch account (no Google Cloud project per user) ---
  if (req.method === 'GET' && p === '/api/youtube') return send(200, await youtubeStatus((await authed(req)).id))
  if (req.method === 'POST' && p === '/api/youtube/connect') {
    const user = await authed(req)
    if (!youtubeEnabled()) throw new HttpError(503, 'YouTube is not set up on this server yet.')
    const b = await json(req)
    const back = safeRedirect(String(b.redirect ?? ''))
    if (!back) throw new HttpError(400, 'Update Clutch to connect YouTube.')
    return send(200, { url: youtubeConnectUrl(user.id, back) })
  }
  // Google sends the browser here; it is passed on to the Clutch app that started the connection,
  // which finishes it with its own session (so a link someone else started can't take your channel).
  if (req.method === 'GET' && p === '/auth/youtube/callback') {
    const st = verify(url.searchParams.get('state') ?? '', 'yt')
    if (!st?.redirect || !safeRedirect(st.redirect)) return send(400, messagePage('YouTube not connected', 'This link expired. Start connecting again from Clutch.'))
    const q = new URLSearchParams()
    for (const k of ['code', 'state', 'error']) { const v = url.searchParams.get(k); if (v) q.set(k, v) }
    return redirect(`${st.redirect}${st.redirect.includes('?') ? '&' : '?'}${q}`)
  }
  if (req.method === 'POST' && p === '/api/youtube/finish') {
    const user = await authed(req)
    const b = await json(req)
    try {
      return send(200, await youtubeFinish(String(b.code ?? ''), String(b.state ?? ''), user.id))
    } catch (e) {
      throw new HttpError(400, e instanceof Error ? e.message : String(e))
    }
  }
  if (req.method === 'POST' && p === '/api/youtube/token') {
    const t = await youtubeAccessToken((await authed(req)).id).catch((e) => { throw new HttpError(409, `Reconnect YouTube: ${e.message}`) })
    if (!t) throw new HttpError(404, 'YouTube is not connected')
    return send(200, t, { 'Cache-Control': 'no-store' })
  }
  if (req.method === 'POST' && p === '/api/youtube/disconnect') {
    await youtubeDisconnect((await authed(req)).id)
    return send(200, { ok: true })
  }

  // --- screen watching for accounts without their own AI key (the app gates and rate-limits first) ---
  if (req.method === 'POST' && p === '/api/vision/judge') {
    const user = await authed(req)
    if (!visionEnabled()) throw new HttpError(503, 'Screen watching is not set up on this server.')
    const slot = await takeVisionCheck(user.id, planOf(user).features.visionChecksPerDay ?? 60)
    if (!slot) throw new HttpError(429, "You have used today's screen checks. They reset tomorrow, or go Pro for more.")
    let body
    try {
      body = await json(req, 4 * 1024 * 1024)
      if (typeof body.prev !== 'string' || typeof body.frame !== 'string' || body.prev.length > 1_500_000 || body.frame.length > 1_500_000) throw new HttpError(400, 'Send two JPEG frames')
    } catch (e) { await slot.release(); throw e }
    try {
      return send(200, { verdict: await judgeFrames(body), left: slot.left })
    } catch (e) {
      console.error('[vision]', e?.message ?? e)
      throw new HttpError(502, 'The screen check failed. It will try again on the next moment.')
    }
  }

  // --- sponsored cards ---
  if (req.method === 'GET' && p === '/api/ads') {
    const ads = pickAds(url.searchParams.get('placement') ?? '', Math.min(3, Number(url.searchParams.get('count') ?? 1)))
    for (const a of ads) await countAd(req, a.id, 'impression')
    return send(200, { ads }, { 'Cache-Control': 'no-store' })
  }
  if (req.method === 'POST' && (r = m(/^\/api\/ads\/([\w-]+)\/click$/))) {
    if (loadAds().some((a) => a.id === r[1])) await countAd(req, r[1], 'click')
    return send(200, { ok: true })
  }

  throw new HttpError(404, 'Not found')
}

// Housekeeping: expired free links, abandoned uploads, old counters and sign-in codes.
async function cleanup() {
  for (const c of [...(await clips.expired()), ...(await clips.stalePending())]) {
    await clips.remove(c.id)
    await storage.remove(c.video_key)
    await storage.remove(c.thumb_key)
  }
  for (const c of await clips.recentlyDeleted()) {
    await storage.remove(c.video_key)
    await storage.remove(c.thumb_key)
  }
  await counters.prune(today())
  await loginCodes.prune()
}

async function setup(env) {
  loadConfig(env)
  if (config.problem) return false
  await bindDb(env.DB)
  bindStorage(env.BUCKET)
  return true
}

export default {
  async fetch(req, env) {
    try {
      if (!(await setup(env))) return send(503, { error: config.problem })
      return await route(req, env)
    } catch (e) {
      const status = e.status ?? 500
      if (status >= 500) console.error(e)
      return send(status, { error: status >= 500 && !e.status ? 'Server error' : e.message })
    }
  },
  async scheduled(_evt, env, ctx) {
    if (await setup(env)) ctx.waitUntil(cleanup())
  }
}
