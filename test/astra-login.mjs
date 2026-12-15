import assert from 'node:assert/strict'

export async function login(start, mode = '') {
  const auth = new URL((await start()).url)
  assert.equal(auth.origin + auth.pathname, 'https://auth.openai.com/api/accounts/authorize')
  const params = auth.searchParams
  assert.equal(params.get('code_challenge_method'), 'S256')
  const callback = new URL(params.get('redirect_uri'))
  assert.equal(callback.hostname, '127.0.0.1')
  callback.searchParams.set('state', 'wrong')
  assert.equal((await fetch(callback)).status, 400)
  callback.searchParams.set('state', params.get('state'))
  callback.searchParams.set('client_id', 'pilot')
  callback.searchParams.set('code', [mode === 'nonce' ? 'wrong' : params.get('nonce'), params.get('code_challenge'), callback.port, mode].join('.'))
  assert.equal((await fetch(callback)).status, mode ? 400 : 200)
  return params
}
