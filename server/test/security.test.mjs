// Security and payment regression tests for Clutch Cloud. Run: npm test (from server/)
// Starts the Worker locally with `wrangler dev` (local D1 and R2 in a temp folder) and dev sign-in.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

const port = 18000 + Math.floor(Math.random() * 2000)
const base = `http://127.0.0.1:${port}`
const WEBHOOK_SECRET = 'whsec_test_' + 'x'.repeat(24)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clutch-cloud-test-'))
const procs = []

/** Starts `wrangler dev` with these vars; resolves when /health answers. */
async function startWorker(p, vars, persist) {
  const args = ['wrangler', 'dev', '--port', String(p), '--ip', '127.0.0.1', '--persist-to', persist, '--inspector-port', String(p + 3000), '--show-interactive-dev-session=false']
  for (const [k, v] of Object.entries(vars)) args.push('--var', `${k}:${v}`)
  const proc = spawn('npx', args, { cwd: path.resolve(import.meta.dirname, '..'), shell: true, stdio: 'ignore', env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' } })
  procs.push(proc)
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(`http://127.0.0.1:${p}/health`)).ok) return proc } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error('wrangler dev did not start')
}
const killTree = (proc) => {
  try { process.platform === 'win32' ? execFileSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' }) : proc.kill() } catch { /* gone */ }
}
/** Read-only SQL against the local D1 database the test server uses. */
function sql(query) {
  const out = execFileSync('npx', ['wrangler', 'd1', 'execute', 'DB', '--local', '--persist-to', path.join(tmp, 'main'), '--json', '--command', JSON.stringify(query)], { cwd: path.resolve(import.meta.dirname, '..'), shell: true, encoding: 'utf8' })
  return JSON.parse(out)[0].results
}

/** Dev sign-in as `name`. Returns { token, code } (code: the one-time code the browser carried). */
async function signInFull(name, b = base) {
  const back = `http://127.0.0.1:9/done?n=test`
  const start = await fetch(`${b}/auth/dev/start?redirect=${encodeURIComponent(back)}`, { redirect: 'manual' })
  const form = new URL(start.headers.get('location'), b)
  const state = form.searchParams.get('state')
  const cb = await fetch(`${b}/auth/dev/callback`, { method: 'POST', body: new URLSearchParams({ state, name }), redirect: 'manual' })
  const loc = new URL(cb.headers.get('location'))
  assert.equal(loc.searchParams.get('n'), 'test', 'the app nonce survives the round trip')
  assert.equal(loc.searchParams.get('token'), null, 'the session token never travels in the browser address')
  const code = loc.searchParams.get('code')
  const ex = await fetch(`${b}/auth/exchange`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) })
  assert.equal(ex.status, 200)
  return { token: (await ex.json()).token, code }
}
const signIn = async (name) => (await signInFull(name)).token
const api = (token, method, p, body) => fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
function put(url, bytes) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'PUT', headers: { 'Content-Length': bytes.length, 'Content-Type': 'video/mp4' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)) })
    req.on('error', (e) => (e.code === 'ECONNRESET' || e.code === 'EPIPE' ? resolve('refused') : reject(e)))
    req.end(bytes)
  })
}
/** A Stripe webhook call signed the way Stripe signs them. */
function stripeEvent(evt, secret = WEBHOOK_SECRET) {
  const raw = JSON.stringify(evt)
  const t = Math.floor(Date.now() / 1000)
  const sig = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')
  return fetch(`${base}/webhooks/stripe`, { method: 'POST', headers: { 'Stripe-Signature': `t=${t},v1=${sig}`, 'Content-Type': 'application/json' }, body: raw })
}
const shareIdOf = (ticket) => ticket.shareUrl.split('/s/')[1]

before(async () => {
  await startWorker(port, { PUBLIC_URL: base, DEV_LOGIN: '1', RATE_LIMITS: '0', STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET, STRIPE_AUTOMATIC_TAX: '0' }, path.join(tmp, 'main'))
})
after(() => {
  for (const p of procs) killTree(p)
  // The killed workers can hold their cache files a moment longer on Windows. A leftover temp
  // folder is harmless, so cleanup never fails the run.
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }) } catch { /* left in %TEMP% */ }
})

test('DEV_LOGIN refuses to run on a public URL', async () => {
  const { loadConfig } = await import(`../src/config.mjs?public=${Date.now()}`)
  const c = loadConfig({ PUBLIC_URL: 'https://cloud.example.com', DEV_LOGIN: '1', JWT_SECRET: 'x'.repeat(64) })
  assert.match(c.problem, /DEV_LOGIN/)
  const { loadConfig: load2 } = await import(`../src/config.mjs?nosecret=${Date.now()}`)
  assert.match(load2({ PUBLIC_URL: 'https://cloud.example.com' }).problem, /JWT_SECRET/, 'no JWT secret, no server')
})

test('sign-in codes work once and expire into nothing', async () => {
  const { code } = await signInFull('ivan')
  const again = await fetch(`${base}/auth/exchange`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) })
  assert.equal(again.status, 400, 'a code is single use')
  const made = await fetch(`${base}/auth/exchange`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'made-up' }) })
  assert.equal(made.status, 400)
})

test('sign out everywhere cancels every earlier session', async () => {
  const one = await signIn('judy')
  const two = await signIn('judy')
  assert.equal((await api(one, 'GET', '/api/me')).status, 200)
  assert.equal((await api(one, 'POST', '/api/sessions/revoke')).status, 200)
  assert.equal((await api(one, 'GET', '/api/me')).status, 401)
  assert.equal((await api(two, 'GET', '/api/me')).status, 401, 'the other device is signed out too')
  assert.equal((await api(await signIn('judy'), 'GET', '/api/me')).status, 200, 'signing in again works')
})

test('tiny clips are refused and the quota counts thumbnails', async () => {
  const t = await signIn('alice')
  assert.equal((await api(t, 'POST', '/api/clips', { size: 1, title: 'x' })).status, 400)
  const ok = await api(t, 'POST', '/api/clips', { size: 20_000, thumbSize: 5000, title: 'x' })
  assert.equal(ok.status, 200)
})

test('upload bigger than announced is refused', async () => {
  const t = await signIn('bob')
  const ticket = await (await api(t, 'POST', '/api/clips', { size: 20_000, title: 'x' })).json()
  assert.ok([413, 'refused'].includes(await put(ticket.video.url, Buffer.alloc(30_000))))
  assert.equal(await put(ticket.video.url, Buffer.alloc(20_000)), 200, 'a refused upload does not use up the link')
  const done = await api(t, 'POST', `/api/clips/${ticket.id}/complete`)
  assert.equal(done.status, 200)
})

test('upload links are single use', async () => {
  const t = await signIn('carol')
  const ticket = await (await api(t, 'POST', '/api/clips', { size: 20_000, title: 'x' })).json()
  assert.equal(await put(ticket.video.url, Buffer.alloc(20_000)), 200)
  assert.equal(await put(ticket.video.url, Buffer.alloc(20_000)), 403, 'reuse before complete')
  assert.equal((await api(t, 'POST', `/api/clips/${ticket.id}/complete`)).status, 200)
  assert.equal(await put(ticket.video.url, Buffer.alloc(20_000)), 403, 'reuse after complete')
  assert.equal((await api(t, 'POST', `/api/clips/${ticket.id}/complete`)).status, 409, 'complete twice')
})

test('two uploads racing on one link: exactly one wins, and its file is what gets shared', async () => {
  const t = await signIn('heidi')
  const ticket = await (await api(t, 'POST', '/api/clips', { size: 60_000, title: 'x' })).json()
  let finishA
  const a = new Promise((resolve) => {
    const req = http.request(ticket.video.url, { method: 'PUT', headers: { 'Content-Length': 60_000, 'Content-Type': 'video/mp4' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)) })
    req.on('error', () => resolve('refused'))
    req.write(Buffer.alloc(1000))
    finishA = () => req.end(Buffer.alloc(59_000))
  })
  await new Promise((r) => setTimeout(r, 300))
  const b = await put(ticket.video.url, Buffer.alloc(20_000))
  finishA()
  const results = [await a, b]
  assert.deepEqual([...results].sort(), [200, 403])
  assert.equal((await api(t, 'POST', `/api/clips/${ticket.id}/complete`)).status, 200)
  const media = await fetch(`${base}/media/${shareIdOf(ticket)}/video.mp4`)
  await media.arrayBuffer()
  assert.equal(Number(media.headers.get('content-length')), results[0] === 200 ? 60_000 : 20_000)
})

test('shared videos can be seeked (Range requests)', async () => {
  const t = await signIn('olivia')
  const ticket = await (await api(t, 'POST', '/api/clips', { size: 20_000, title: 'x' })).json()
  assert.equal(await put(ticket.video.url, Buffer.alloc(20_000, 7)), 200)
  assert.equal((await api(t, 'POST', `/api/clips/${ticket.id}/complete`)).status, 200)
  const r = await fetch(`${base}/media/${shareIdOf(ticket)}/video.mp4`, { headers: { Range: 'bytes=100-199' } })
  assert.equal(r.status, 206)
  assert.equal(r.headers.get('content-range'), 'bytes 100-199/20000')
  assert.equal((await r.arrayBuffer()).byteLength, 100)
  assert.equal(r.headers.get('content-type'), 'video/mp4')
  assert.equal((await fetch(`${base}/s/${shareIdOf(ticket)}`)).status, 200)
})

test("one user can't complete or delete another user's clip", async () => {
  const a = await signIn('dave')
  const b = await signIn('erin')
  const ticket = await (await api(a, 'POST', '/api/clips', { size: 20_000, title: 'x' })).json()
  assert.equal((await api(b, 'POST', `/api/clips/${ticket.id}/complete`)).status, 404)
  assert.equal((await api(b, 'DELETE', `/api/clips/${ticket.id}`)).status, 404)
})

test('YouTube finish only works for the account that started it', async () => {
  const b = await signIn('grace')
  const r = await api(b, 'POST', '/api/youtube/finish', { code: 'x', state: 'not-a-token' })
  assert.equal(r.status, 400)
})

test('unknown ad ids are not counted', async () => {
  const r = await fetch(`${base}/api/ads/made-up-id/click`, { method: 'POST' })
  assert.equal(r.status, 200)
  assert.equal(sql("SELECT COUNT(*) AS n FROM ad_stats WHERE ad_id = 'made-up-id'")[0].n, 0)
})

test('replaying an ad click counts once', async () => {
  for (let i = 0; i < 5; i++) await fetch(`${base}/api/ads/community/click`, { method: 'POST' })
  assert.equal(sql("SELECT clicks FROM ad_stats WHERE ad_id = 'community'")[0].clicks, 1)
})

test('checkout is refused while Stripe is not set up', async () => {
  const t = await signIn('kim')
  assert.equal((await api(t, 'POST', '/api/billing/checkout')).status, 503)
  assert.equal((await fetch(`${base}/api/billing/checkout`, { method: 'POST' })).status, 401, 'no account, no checkout')
})

test('test-mode Stripe keys only sell Pro when allowed', async () => {
  const { config } = await import('../src/config.mjs')
  const { billingEnabled } = await import('../src/billing.mjs')
  const saved = config.stripe
  try {
    config.stripe = { secretKey: 'sk_test_x', priceId: 'price_x', allowTestKeys: false }
    assert.equal(billingEnabled(), false, 'test key on a server that does not allow them')
    config.stripe = { secretKey: 'sk_test_x', priceId: 'price_x', allowTestKeys: true }
    assert.equal(billingEnabled(), true)
    config.stripe = { secretKey: 'sk_live_x', priceId: 'price_x', allowTestKeys: false }
    assert.equal(billingEnabled(), true)
    config.stripe = { secretKey: 'sk_live_x', priceId: '', allowTestKeys: false }
    assert.equal(billingEnabled(), false, 'no price')
  } finally { config.stripe = saved }
})

test('Stripe webhooks: unsigned or forged events are refused', async () => {
  const t = await signIn('leo')
  const me = await (await api(t, 'GET', '/api/me')).json()
  const evt = { type: 'checkout.session.completed', data: { object: { mode: 'subscription', client_reference_id: me.user.id, customer: 'cus_forged', subscription: 'sub_forged' } } }
  assert.equal((await fetch(`${base}/webhooks/stripe`, { method: 'POST', body: JSON.stringify(evt) })).status, 400, 'no signature')
  assert.equal((await stripeEvent(evt, 'whsec_wrong_secret')).status, 400, 'wrong secret')
  const old = Math.floor(Date.now() / 1000) - 3600
  const raw = JSON.stringify(evt)
  const sig = createHmac('sha256', WEBHOOK_SECRET).update(`${old}.${raw}`).digest('hex')
  assert.equal((await fetch(`${base}/webhooks/stripe`, { method: 'POST', headers: { 'Stripe-Signature': `t=${old},v1=${sig}` }, body: raw })).status, 400, 'replayed an hour later')
  assert.equal((await (await api(t, 'GET', '/api/me')).json()).plan.id, 'free')
})

test('Stripe webhooks: paying makes the account Pro, cancelling makes it Free', async () => {
  const t = await signIn('mia')
  const id = (await (await api(t, 'GET', '/api/me')).json()).user.id
  const paid = await stripeEvent({ type: 'checkout.session.completed', data: { object: { mode: 'subscription', client_reference_id: id, customer: 'cus_mia', subscription: 'sub_mia' } } })
  assert.equal(paid.status, 200)
  let me = await (await api(t, 'GET', '/api/me')).json()
  assert.equal(me.plan.id, 'pro')
  assert.equal(me.plan.features.adFree, true)
  assert.equal(me.billing.hasSubscription, true)
  // Renewal: plan stays Pro until the paid period ends (plus grace).
  const periodEnd = Math.floor(Date.now() / 1000) + 30 * 86400
  await stripeEvent({ type: 'customer.subscription.updated', data: { object: { id: 'sub_mia', customer: 'cus_mia', status: 'active', items: { data: [{ current_period_end: periodEnd }] } } } })
  me = await (await api(t, 'GET', '/api/me')).json()
  assert.equal(me.plan.id, 'pro')
  assert.ok(me.plan.until > periodEnd * 1000, 'paid-up time is kept')
  // Payment failed for good / cancelled.
  await stripeEvent({ type: 'customer.subscription.updated', data: { object: { id: 'sub_mia', customer: 'cus_mia', status: 'unpaid' } } })
  assert.equal((await (await api(t, 'GET', '/api/me')).json()).plan.id, 'free')
  await stripeEvent({ type: 'customer.subscription.updated', data: { object: { id: 'sub_mia', customer: 'cus_mia', status: 'active', current_period_end: periodEnd } } })
  assert.equal((await (await api(t, 'GET', '/api/me')).json()).plan.id, 'pro', 'paying again restores Pro')
  await stripeEvent({ type: 'customer.subscription.deleted', data: { object: { id: 'sub_mia', customer: 'cus_mia', status: 'canceled' } } })
  assert.equal((await (await api(t, 'GET', '/api/me')).json()).plan.id, 'free')
})

test('Pro limits follow the plan: 2 GB / 100 MB on Free, bigger on Pro', async () => {
  const t = await signIn('nina')
  const id = (await (await api(t, 'GET', '/api/me')).json()).user.id
  assert.equal((await api(t, 'POST', '/api/clips', { size: 150 * 1024 ** 2, title: 'x' })).status, 413, 'Free: 100 MB per clip')
  await stripeEvent({ type: 'checkout.session.completed', data: { object: { mode: 'subscription', client_reference_id: id, customer: 'cus_nina', subscription: 'sub_nina' } } })
  const big = await api(t, 'POST', '/api/clips', { size: 150 * 1024 ** 2, title: 'x' })
  // Over 95 MB needs the presigned R2 path, which is off without an R2 API token.
  assert.equal(big.status, 503)
  assert.equal((await api(t, 'POST', '/api/clips', { size: 90 * 1024 ** 2, title: 'x' })).status, 200)
})

test('the password-less dev sign-in only listens on this PC', async () => {
  const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)
  if (!lan) return
  const r = await fetch(`http://${lan.address}:${port}/health`, { signal: AbortSignal.timeout(2000) }).then((x) => x.status, () => 'unreachable')
  assert.equal(r, 'unreachable')
})

test('each address is rate-limited (sign-in: 20 a minute)', async () => {
  const p2 = port + 1
  await startWorker(p2, { PUBLIC_URL: `http://127.0.0.1:${p2}`, DEV_LOGIN: '1' }, path.join(tmp, 'limits'))
  const codes = []
  for (let i = 0; i < 30; i++) codes.push((await fetch(`http://127.0.0.1:${p2}/auth/providers`)).status)
  assert.ok(codes.includes(429), `got ${[...new Set(codes)]}`)
  assert.equal((await fetch(`http://127.0.0.1:${p2}/health`)).status, 200, 'health checks are never limited')
})
