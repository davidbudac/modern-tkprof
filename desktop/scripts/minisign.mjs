// minisign signatures of the update feed (scripts/update-feed.mjs), in place of the Tauri CLI's
// `signer sign --app-version`, byte for byte the same: Ed25519 over the file's BLAKE2b-512
// ("ED", prehashed), a trusted comment `timestamp:<s>\tfile:<name>\tversion:<v>` under the global
// signature, the whole signature file in base64 as latest.json carries it. The app verifies it
// with electron/updatesig.ts.
// The secret key is a minisign secret key file (as `rsign`/the Tauri CLI wrote it, optionally in
// base64): Ed, scrypt (libsodium's scryptsalsa208sha256 parameters from opslimit/memlimit, an empty
// password when it has none) and a BLAKE2b-256 checksum that proves the password right.

import { createPrivateKey, createPublicKey, randomBytes, scryptSync, sign } from 'node:crypto'
import { blake2b } from '@noble/hashes/blake2.js'

const text = (s) => {
  const t = String(s).trim()
  return t.startsWith('untrusted comment:') ? t : Buffer.from(t, 'base64').toString('utf8')
}

/** libsodium's pickparams: scrypt N, r, p of a minisign key's opslimit and memlimit. */
function scryptParams(opslimit, memlimit) {
  const ops = Math.max(opslimit, 32768)
  const r = 8
  let nLog2 = 1
  let p
  if (ops < memlimit / 32) {
    p = 1
    const maxN = ops / (r * 4)
    for (; nLog2 < 63; nLog2++) if (2 ** nLog2 > maxN / 2) break
  } else {
    const maxN = memlimit / (r * 128)
    for (; nLog2 < 63; nLog2++) if (2 ** nLog2 > maxN / 2) break
    const maxrp = Math.min(Math.floor(ops / 4 / 2 ** nLog2), 0x3fffffff)
    p = Math.floor(maxrp / r)
  }
  return { N: 2 ** nLog2, r, p }
}

const keystream = (password, salt, opslimit, memlimit) => {
  const { N, r, p } = scryptParams(opslimit, memlimit)
  return scryptSync(Buffer.from(password, 'utf8'), salt, 104, { N, r, p, maxmem: 256 * N * r + 2 ** 20 })
}

/**
 * The secret key of a minisign secret key file (its text, or base64 of it). Throws on a wrong
 * password or a damaged file.
 */
export function loadSecretKey(file, password = '') {
  const raw = Buffer.from(text(file).split(/\r?\n/)[1] ?? '', 'base64')
  if (raw.length !== 158 || raw.subarray(0, 2).toString() !== 'Ed' || raw.subarray(4, 6).toString() !== 'B2') throw new Error('not a minisign secret key')
  const kdf = raw.subarray(2, 4).toString('latin1')
  const sk = Buffer.from(raw.subarray(54))
  if (kdf === 'Sc') {
    const stream = keystream(password, raw.subarray(6, 38), Number(raw.readBigUInt64LE(38)), Number(raw.readBigUInt64LE(46)))
    for (let i = 0; i < sk.length; i++) sk[i] ^= stream[i]
  } else if (kdf !== '\0\0') throw new Error(`unknown key derivation ${JSON.stringify(kdf)}`)
  const id = sk.subarray(0, 8)
  const secret = sk.subarray(8, 72)
  const sum = blake2b(Buffer.concat([raw.subarray(0, 2), id, secret]), { dkLen: 32 })
  if (!Buffer.from(sum).equals(sk.subarray(72, 104))) throw new Error('wrong password for the updater key (or a damaged key file)')
  const jwk = { kty: 'OKP', crv: 'Ed25519', d: secret.subarray(0, 32).toString('base64url'), x: secret.subarray(32, 64).toString('base64url') }
  return { id: Buffer.from(id), key: createPrivateKey({ key: jwk, format: 'jwk' }), publicKey: Buffer.from(secret.subarray(32, 64)) }
}

/**
 * The signature of `bytes` (the whole file) for latest.json: base64 of the minisign signature
 * file, its trusted comment naming the file and the version.
 */
export function signUpdate(secret, bytes, { file, version, timestamp = Math.floor(Date.now() / 1000) }) {
  const digest = blake2b(bytes, { dkLen: 64 })
  const sig = sign(null, digest, secret.key)
  const comment = `timestamp:${timestamp}\tfile:${file}\tversion:${version}`
  const global = sign(null, Buffer.concat([sig, Buffer.from(comment)]), secret.key)
  const out =
    'untrusted comment: signature from tauri secret key\n' +
    `${Buffer.concat([Buffer.from('ED'), secret.id, sig]).toString('base64')}\n` +
    `trusted comment: ${comment}\n` +
    `${global.toString('base64')}\n`
  return Buffer.from(out).toString('base64')
}

/** A new key pair as minisign files (base64, as the Tauri CLI wrote them); for tests. */
export function generateKeyPair(password = '', { opslimit = 32768, memlimit = 16 * 2 ** 20 } = {}) {
  const pair = (() => {
    const priv = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), randomBytes(32)]), format: 'der', type: 'pkcs8' })
    const pub = createPublicKey(priv).export({ format: 'jwk' }).x
    const d = priv.export({ format: 'jwk' }).d
    return { seed: Buffer.from(d, 'base64url'), pub: Buffer.from(pub, 'base64url') }
  })()
  const id = randomBytes(8)
  const secret = Buffer.concat([pair.seed, pair.pub])
  const sum = Buffer.from(blake2b(Buffer.concat([Buffer.from('Ed'), id, secret]), { dkLen: 32 }))
  const sk = Buffer.concat([id, secret, sum])
  const salt = randomBytes(32)
  const stream = keystream(password, salt, opslimit, memlimit)
  for (let i = 0; i < sk.length; i++) sk[i] ^= stream[i]
  const limits = Buffer.alloc(16)
  limits.writeBigUInt64LE(BigInt(opslimit), 0)
  limits.writeBigUInt64LE(BigInt(memlimit), 8)
  const raw = Buffer.concat([Buffer.from('EdScB2', 'latin1'), salt, limits, sk])
  const secretFile = `untrusted comment: rsign encrypted secret key\n${raw.toString('base64')}\n`
  const publicFile = `untrusted comment: minisign public key: ${Buffer.from(id).reverse().toString('hex').toUpperCase()}\n${Buffer.concat([Buffer.from('Ed'), id, pair.pub]).toString('base64')}\n`
  return { secret: Buffer.from(secretFile).toString('base64'), public: Buffer.from(publicFile).toString('base64') }
}
