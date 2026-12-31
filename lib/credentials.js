import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes, randomUUID, createCipheriv, createDecipheriv } from 'node:crypto'

// Keep this module self-contained. Codex invokes the installed copy even if the plugin moves.
const source = fileURLToPath(import.meta.url)
const root = () => path.join(os.homedir(), '.local/share/dsh-go-codex-switch')
export { root as credentialRoot }
const helper = () => path.join(root(), 'credential.mjs')
const master = () => path.join(root(), 'master.key')
const keyFile = ref => {
  if (!/^[0-9a-f-]{36}$/.test(ref)) throw new Error('无效的凭据引用')
  return path.join(root(), ref + '.bin')
}

function install() {
  fs.mkdirSync(root(), { recursive: true, mode: 0o700 })
  if (!fs.existsSync(master())) {
    if (fs.readdirSync(root()).some(file => file.endsWith('.bin'))) {
      throw new Error('凭据主密钥丢失，请先恢复凭据目录')
    }
    fs.writeFileSync(master(), randomBytes(32), { flag: 'wx', mode: 0o600 })
  }
  const bytes = fs.readFileSync(source)
  if (fs.existsSync(helper()) && fs.readFileSync(helper()).equals(bytes)) return
  const tmp = helper() + '.' + randomUUID()
  try {
    fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600 })
    fs.renameSync(tmp, helper())
  } finally { fs.rmSync(tmp, { force: true }) }
}

export function seal(bytes, purpose) {
  install()
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', fs.readFileSync(master()), iv)
  cipher.setAAD(Buffer.from(purpose))
  const data = Buffer.concat([cipher.update(bytes), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), data])
}

export function unseal(bytes, purpose) {
  const decipher = createDecipheriv('aes-256-gcm', fs.readFileSync(master()), bytes.subarray(0, 12))
  decipher.setAAD(Buffer.from(purpose))
  decipher.setAuthTag(bytes.subarray(12, 28))
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()])
}

export function saveKey(key, base) {
  const ref = randomUUID()
  const bytes = seal(Buffer.from(key), 'api:' + ref + ':' + base)
  fs.writeFileSync(keyFile(ref), bytes, { flag: 'wx', mode: 0o600 })
  return ref
}

export function readKey(ref, base) {
  return unseal(fs.readFileSync(keyFile(ref)), 'api:' + ref + ':' + base).toString()
}

export function keyCommand(ref, base) {
  install()
  return { command: process.execPath, args: [helper(), ref, base] }
}

export function localKeyRef(auth, base) {
  const args = auth?.args
  if (auth?.command === process.execPath && Array.isArray(args) && args.length === 3 &&
      args[0] === helper() && args[2] === base && typeof args[1] === 'string') return args[1]
}

if (source === helper() && process.argv[1] === source) {
  try { process.stdout.write(readKey(process.argv[2], process.argv[3])) }
  catch { process.exitCode = 1 }
}

// Older profiles have no key_ref. Reuse their active or last known reference without rewriting them.
const legacyRefs = new Map()
export function reusableKey(profile, base, activeRef) {
  const slot = path.join(root(), profile.id)
  for (const ref of [activeRef, legacyRefs.get(slot)]) {
    if (!ref) continue
    try {
      if (readKey(ref, base) !== profile.apiKey) continue
      legacyRefs.set(slot, ref)
      return ref
    } catch { /* stale reference */ }
  }
  const ref = saveKey(profile.apiKey, base)
  legacyRefs.set(slot, ref)
  return ref
}
