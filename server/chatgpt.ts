import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import path from 'node:path'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { z } from 'zod'
import { HOME, readJson, writeJson, hash, safeEqual } from './store.js'

const issuer = 'https://auth.openai.com'
const resource = 'https://api.openai.com/v1'
const jwks = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks.json'))
const registration = path.join(HOME, 'chatgpt-registration.json')
const random = () => randomBytes(32).toString('base64url')
const tokens = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().positive(),
  scope: z.string().optional(),
  id_token: z.string().optional(),
})
const allowed = (scope = '') => ['resource.invoke', 'chatgpt.tokens.use.direct'].every(s => scope.split(' ').includes(s))

async function exchange(fields: Record<string, string>) {
  const response = await fetch(issuer + '/api/accounts/oauth/token', {
    method: 'POST', redirect: 'error', body: new URLSearchParams({ ...fields, resource }), signal: AbortSignal.timeout(15000),
  })
  if (response.status === 400 || response.status === 401) return null
  if (!response.ok) throw new Error('ChatGPT authorization failed')
  const result = tokens.parse(await response.json())
  return { ...result, expires: Date.now() + result.expires_in * 1000 }
}

// Only the registration survives a daemon restart. No tokens on disk or in the browser.
type Session = { client: string; access: string; refresh: string; expires: number; limited?: boolean; stop: AbortController }
let session: Session | undefined
let pending = false
let refreshing: Promise<void> | undefined
export const status = () => ({ connected: !!session, pending, limited: !!session?.limited })
export function resume() { if (session) session.limited = false }

export async function signIn() {
  if (pending || session) throw new Error('Already signing in or connected.')
  const saved = readJson<{ host: string; client?: string; account?: string }>(registration, { host: 'urn:uuid:' + randomUUID() })
  writeJson(registration, saved)
  const state = random(), nonce = random(), code_verifier = random()
  const server = createServer()
  pending = true
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
  } catch {
    pending = false
    throw new Error('Cannot start ChatGPT sign-in.')
  }
  const host = '127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port
  const redirect_uri = 'http://' + host + '/auth/callback'
  let consumed = false
  const timer = setTimeout(() => {
    consumed = true
    server.close()
    pending = false
  }, 300000)
  server.on('request', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    const query = new URLSearchParams(req.url?.split('?')[1])
    if (consumed || req.method !== 'GET' || req.headers.host !== host || !req.url?.startsWith('/auth/callback?') || !safeEqual(query.get('state'), state))
      return res.writeHead(400).end()
    consumed = true
    clearTimeout(timer)
    server.close()
    try {
      const code = query.get('code')
      const client_id = query.get('client_id') ?? saved.client
      if (query.has('error') || !code || !client_id || client_id === 'dynamic_agent_client' || (saved.client && saved.client !== client_id)) throw new Error()
      const grant = await exchange({ grant_type: 'authorization_code', client_id, code, code_verifier, redirect_uri })
      if (!grant?.id_token || !allowed(grant.scope)) throw new Error()
      const { payload } = await jwtVerify(grant.id_token, jwks, {
        issuer, audience: client_id, algorithms: ['RS256'], requiredClaims: ['exp', 'sub', 'nonce'],
      })
      if (!payload.sub || !safeEqual(payload.nonce, nonce) || (saved.account && saved.account !== hash(payload.sub))) throw new Error()
      const catalog = await fetch(resource + '/models', {
        headers: { Authorization: 'Bearer ' + grant.access_token }, redirect: 'error', signal: AbortSignal.timeout(15000),
      })
      if (!catalog.ok || !(await catalog.json()).models.some((m: any) => m.slug === MODEL && m.visibility === 'list')) throw new Error()
      writeJson(registration, { host: saved.host, client: client_id, account: hash(payload.sub) })
      session = { client: client_id, access: grant.access_token, refresh: grant.refresh_token, expires: grant.expires, stop: new AbortController() }
      res.end('Connected. Return to Savor. / Verbunden. Zurück zu Savor.')
    } catch {
      res.writeHead(400).end('Sign-in failed or Astra unavailable. / Anmeldung fehlgeschlagen oder Astra nicht verfügbar.')
    } finally {
      pending = false
    }
  })
  const params = new URLSearchParams({
    ...(!saved.client && { agent_name_hint: 'Savor' }),
    client_id: saved.client ?? 'dynamic_agent_client', ext_agent_host_id: saved.host, response_type: 'code',
    scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
    resource, redirect_uri, state, nonce, code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(code_verifier).digest('base64url'),
  })
  return { url: issuer + '/api/accounts/authorize?' + params }
}

async function renew(s: Session) {
  const next = await exchange({ grant_type: 'refresh_token', client_id: s.client, refresh_token: s.refresh })
  if (!next || (next.scope !== undefined && !allowed(next.scope))) {
    if (session === s) session = undefined
    throw new Error('ChatGPT refresh failed')
  }
  s.refresh = next.refresh_token
  s.access = next.access_token
  s.expires = next.expires
}

export async function signOut() {
  const s = session
  if (!s) return { revoked: true }
  session = undefined
  s.stop.abort()
  pending = true
  try {
    await refreshing?.catch(() => {})
    const body = new URLSearchParams({ client_id: s.client, token: s.refresh, token_type_hint: 'refresh_token' })
    const response = await fetch(issuer + '/api/accounts/oauth/revoke', { method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(10000) })
    return { revoked: response.status === 200 }
  } catch {
    return { revoked: false }
  } finally {
    pending = false
  }
}

export const MODEL = 'gpt-6.3-astra'

export async function responses(instructions: string, input: { role: string; content: string }[], signal: AbortSignal, sent: () => void) {
  const s = session
  if (!s || s.limited) throw new Error('ChatGPT unavailable')
  if (s.expires <= Date.now() + 60000) {
    refreshing ??= renew(s).finally(() => { refreshing = undefined })
    await refreshing
  }
  signal.throwIfAborted()
  if (session !== s) throw new Error('ChatGPT signed out')
  sent()
  const response = await fetch(resource + '/responses', {
    method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, s.stop.signal]),
    headers: { Authorization: 'Bearer ' + s.access, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, instructions, input, store: false, stream: true, tools: [], reasoning: { effort: 'low' } }),
  })
  if (response.status === 429) s.limited = true
  if (response.status === 401 && session === s) session = undefined
  return response
}
