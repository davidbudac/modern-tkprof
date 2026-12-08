// The release side of the update signature (scripts/minisign.mjs, which update-feed.mjs signs
// with) against the app side (updatesig.ts): what the one signs the other accepts, with the
// trusted comment's file and version, and a wrong password is refused, not turned into a bad key.
import { describe, expect, it } from 'vitest'
// @ts-expect-error: a plain .mjs script of the release tooling, no types
import { generateKeyPair, loadSecretKey, signUpdate } from '../scripts/minisign.mjs'
import { newHash, verifySignature } from './updatesig'

const digest = (b: Uint8Array) => newHash().update(b).digest()

describe('minisign signer (scripts/minisign.mjs)', () => {
  const file = Buffer.from('an update, any bytes\n')

  it('signs what updatesig.ts verifies, with a password-protected key', () => {
    const pair = generateKeyPair('pw')
    const sig = signUpdate(loadSecretKey(pair.secret, 'pw'), file, { file: 'mtkprof_9.9.9_amd64.deb', version: '9.9.9' })
    expect(verifySignature(sig, digest(file), pair.public)).toEqual({ file: 'mtkprof_9.9.9_amd64.deb', version: '9.9.9' })
    expect(() => verifySignature(sig, digest(Buffer.concat([file, Buffer.from('x')])), pair.public)).toThrow('does not match the file')
  })

  it('signs with a key without a password (the updater key has none)', () => {
    const pair = generateKeyPair()
    const sig = signUpdate(loadSecretKey(pair.secret), file, { file: 'f', version: '1.2.3', timestamp: 1 })
    expect(Buffer.from(sig, 'base64').toString()).toContain('trusted comment: timestamp:1\tfile:f\tversion:1.2.3\n')
    expect(verifySignature(sig, digest(file), pair.public).version).toBe('1.2.3')
  })

  it('refuses a wrong password', () => {
    expect(() => loadSecretKey(generateKeyPair('right').secret, 'wrong')).toThrow('wrong password')
  })

  it('a signature by another key fails against the app key', () => {
    const sig = signUpdate(loadSecretKey(generateKeyPair().secret), file, { file: 'f', version: '1.0.0' })
    expect(() => verifySignature(sig, digest(file))).toThrow('another key')
  })
})
