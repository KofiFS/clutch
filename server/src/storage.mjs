import { createHash, createHmac } from 'node:crypto'
import { config, presignEnabled } from './config.mjs'
import { sign } from './jwt.mjs'

/**
 * Clip files live in Cloudflare R2 (binding BUCKET).
 *  - Uploads up to WORKER_UPLOAD_MAX go through this Worker with a signed one-time link.
 *  - Bigger uploads (Pro allows 1 GB, past the Worker's request limit) use a presigned R2 link,
 *    which needs an R2 API token (S3_ENDPOINT, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY).
 *  - Share links stream from R2 through the Worker, with Range support for video seeking.
 */
export const WORKER_UPLOAD_MAX = 95 * 1024 ** 2

let B = null
export const bindStorage = (bucket) => { B = bucket }

// ---------------- S3 SigV4 presigning (query-string auth) ----------------
const sha256 = (s) => createHash('sha256').update(s).digest('hex')
const hmac = (k, s) => createHmac('sha256', k).update(s).digest()
const rfc3986 = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())

/** `signed`: headers the request must carry exactly (Content-Length and Content-Type for uploads). */
function presign(method, key, expiresSeconds = 900, signed = {}) {
  const { endpoint, region, bucket, accessKeyId, secretAccessKey } = config.s3
  const url = new URL(`${endpoint.replace(/\/$/, '')}/${bucket}/${key.split('/').map(rfc3986).join('/')}`)
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '')
  const date = amzDate.slice(0, 8)
  const scope = `${date}/${region}/s3/aws4_request`
  const params = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expiresSeconds)
  }
  const headers = { host: url.host, ...Object.fromEntries(Object.entries(signed).map(([k, v]) => [k.toLowerCase(), String(v).trim()])) }
  const names = Object.keys(headers).sort()
  params['X-Amz-SignedHeaders'] = names.join(';')
  const qs = Object.keys(params).sort().map((k) => `${rfc3986(k)}=${rfc3986(params[k])}`).join('&')
  const canonical = [method, url.pathname, qs, names.map((n) => `${n}:${headers[n]}\n`).join(''), names.join(';'), 'UNSIGNED-PAYLOAD'].join('\n')
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n')
  const kSign = hmac(hmac(hmac(hmac('AWS4' + secretAccessKey, date), region), 's3'), 'aws4_request')
  return `${url.origin}${url.pathname}?${qs}&X-Amz-Signature=${createHmac('sha256', kSign).update(toSign).digest('hex')}`
}

const err = (status, msg) => Object.assign(new Error(msg), { status })

export const storage = {
  /** Where the desktop app should PUT the bytes. `which` is 'video' or 'thumb'. */
  uploadUrl(key, contentType, exactBytes, clipId, which) {
    if (exactBytes > WORKER_UPLOAD_MAX) {
      if (!presignEnabled()) throw err(503, 'Uploads this big are not set up on this server yet.')
      const headers = { 'Content-Type': contentType, 'Content-Length': String(exactBytes) }
      return { url: presign('PUT', key, 900, headers), headers }
    }
    const ticket = sign({ key, max: exactBytes, clip: clipId, which }, { kind: 'upload', ttlSeconds: 3600 })
    return { url: `${config.publicUrl}/upload/${encodeURIComponent(ticket)}`, headers: { 'Content-Type': contentType } }
  },
  /** Size of an uploaded object, or -1 if missing. */
  async size(key) {
    const o = await B.head(key)
    return o ? o.size : -1
  },
  async remove(key) {
    if (key) await B.delete(key)
  },
  /**
   * Store an upload that came through the Worker. The length must be declared up front and be
   * no more than `max`. `stillWanted` is checked after the bytes are stored: if the clip was
   * deleted meanwhile, the file is removed again.
   */
  async write(key, request, max, contentType, stillWanted) {
    const len = Number(request.headers.get('content-length'))
    if (!Number.isFinite(len) || len <= 0) throw err(411, 'Content-Length required')
    if (len > max) throw err(413, 'Upload is bigger than announced')
    await B.put(key, request.body, { httpMetadata: { contentType } })
    if (!(await stillWanted())) {
      await B.delete(key)
      throw err(409, 'Upload link already used')
    }
    return len
  },
  /** Serve an object to a browser, as the media type it should be (never what was uploaded), with Range support. */
  async serve(key, request, contentType) {
    const head = {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; media-src 'self'; img-src 'self'; sandbox",
      'Content-Disposition': contentType.startsWith('video/') ? 'inline; filename="clip.mp4"' : 'inline; filename="thumb.jpg"'
    }
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') ?? '')
    if (range && (range[1] || range[2])) {
      const meta = await B.head(key)
      if (!meta) return new Response('not found', { status: 404 })
      const size = meta.size
      const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]))
      const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1
      if (start >= size || start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } })
      const obj = await B.get(key, { range: { offset: start, length: end - start + 1 } })
      if (!obj) return new Response('not found', { status: 404 })
      return new Response(obj.body, { status: 206, headers: { ...head, 'Content-Length': String(end - start + 1), 'Content-Range': `bytes ${start}-${end}/${size}` } })
    }
    const obj = await B.get(key)
    if (!obj) return new Response('not found', { status: 404 })
    return new Response(obj.body, { status: 200, headers: { ...head, 'Content-Length': String(obj.size) } })
  }
}
