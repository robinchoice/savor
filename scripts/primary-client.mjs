// Confirm a pairing at the server console. Credentials stay in this process.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline/promises'

if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Run at the server console.')
const { token, primaryClient } = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.savor', 'state.json'), 'utf8'))
const input = createInterface({ input: process.stdin, output: process.stdout })
try {
  const root = path.resolve(process.argv[2] ?? '')
  if (primaryClient) console.log('Primary client', primaryClient.id, primaryClient.root)
  const id = await input.question('Enter the pairing ID shown on your Mac, or "revoke" to remove primary access: ')
  if (id !== 'revoke' && (!/^[a-f0-9]{16}$/.test(id) || !process.argv[2])) throw new Error('Supply the projects folder as an argument and enter the pairing ID.')
  const prompt = id === 'revoke' ? 'Revoke primary access' : `Allow ${id} to manage projects in ${root} and update and restart ${os.hostname()}`
  if (await input.question(`${prompt}? Type YES to confirm: `) === 'YES') {
    const response = await fetch('http://127.0.0.1:4317/api/primary-client', {
      method: 'PUT', redirect: 'error', headers: { cookie: `savor_token=${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ id: id === 'revoke' ? null : id, root }),
    })
    if (!response.ok) throw new Error('Could not change primary access. Check the pairing, folder and running server version.')
    console.log('Primary access changed.')
  }
} finally {
  input.close()
}
