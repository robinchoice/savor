import { generateKeyPair, SignJWT, exportJWK } from 'jose'
import { createHash, randomUUID } from 'node:crypto'

const original = fetch
const issuer = 'https://auth.openai.com'
const resource = 'https://api.openai.com/v1'
let keys
const scope = 'resource.invoke chatgpt.tokens.use.direct'
let refresh, access, renewals = 0
const calls = new Set()

globalThis.fetch = async (url, opts) => {
  const target = String(url)
  if (![issuer, resource].some(prefix => target.startsWith(prefix))) return original(url, opts)
  const { privateKey, publicKey } = keys ??= await generateKeyPair('RS256')
  const reject = () => new Response('private failure', { status: 400 })
  if (target === issuer + '/.well-known/jwks.json') return Response.json({ keys: [await exportJWK(publicKey)] })
  if (opts.redirect !== 'error') return reject()
  if (target === issuer + '/api/accounts/oauth/token') {
    const params = opts.body
    if (params.get('resource') !== resource || params.get('client_id') !== 'pilot') return reject()
    if (params.get('grant_type') === 'refresh_token') {
      if (++renewals > 1 || params.get('refresh_token') !== refresh) return reject()
      return Response.json({ refresh_token: refresh = randomUUID(), access_token: access = randomUUID(), expires_in: 3600 })
    }
    const [nonce, challenge, port, mode] = params.get('code').split('.')
    if (createHash('sha256').update(params.get('code_verifier')).digest('base64url') !== challenge ||
        params.get('redirect_uri') !== 'http://127.0.0.1:' + port + '/auth/callback') return reject()
    const id = await new SignJWT({ nonce }).setIssuer(issuer).setAudience(mode === 'audience' ? 'wrong' : 'pilot')
      .setSubject('account').setExpirationTime('5m').setProtectedHeader({ alg: 'RS256' }).sign(privateKey)
    renewals = 0
    return Response.json({ refresh_token: refresh = randomUUID(), access_token: access = randomUUID(), expires_in: 1,
      scope: mode === 'scope' ? 'openid' : scope, id_token: mode === 'signature' ? id + 'broken' : id })
  }
  if (target === issuer + '/api/accounts/oauth/revoke') return new Response(null, { status: opts.body.get('token') === refresh ? 200 : 400 })
  if (!access || opts.headers.Authorization !== 'Bearer ' + access) return reject()
  if (target === resource + '/models') return Response.json({ models: [{ slug: 'gpt-6.3-astra', visibility: 'list' }] })
  if (target !== resource + '/responses' || renewals !== 1) return reject()
  const b = JSON.parse(opts.body)
  const q = b.input.at(-1).content
  if (b.model !== 'gpt-6.3-astra' || b.store !== false || !b.stream || b.tools.length || b.input.length > 5 || calls.has(q)) return reject()
  calls.add(q)
  if (q === 'rate limit' || q === '30% of 90') return new Response('private failure', { status: 429 })
  if (q === 'fail' || q === '-2 + 5') return reject()
  const event = data => 'data: ' + JSON.stringify(data) + '\n\n'
  const delta = delta => event({ type: 'response.output_text.delta', delta })
  const done = event({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 3 }, output_tokens: 2 } } })
  if (q === 'stop me') return new Response(new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(delta('waiting')))
      opts.signal.addEventListener('abort', () => c.error(opts.signal.reason))
    },
  }))
  if (q === 'broken') return new Response(delta('unfinished'))
  if (q === 'read the project' || q === 'Was ist SMTP?' || q === 'What is TCP?') return new Response(delta('HAND') + delta('OFF') + done)
  return new Response(delta('Pilot ') + delta(q) + done)
}
