/**
 * OpenCode provider keys at rest: sealed with the provider-instance helper,
 * migrated from the old plain-text `opencode.env.<KEY>` rows at startup.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createMigratedDb } from './helpers/test-db'

let safeStorageAvailable = true
let decryptBroken = false
const prefix = Buffer.from([0xaa, 0xbb])

vi.mock('../../src/main/runtime', () => ({
  isElectron: false,
  userDataDir: () => '/tmp/switchboard-vitest',
  appRootDir: () => '/tmp/switchboard-vitest',
  getSafeStorage: () =>
    safeStorageAvailable
      ? {
          isEncryptionAvailable: () => true,
          encryptString: (s: string) => Buffer.concat([prefix, Buffer.from(s, 'utf-8')]),
          decryptString: (buf: Buffer) => {
            if (decryptBroken || !buf.subarray(0, prefix.length).equals(prefix)) throw new Error('bad ciphertext')
            return buf.subarray(prefix.length).toString('utf-8')
          },
        }
      : null,
}))

import { getSetting, setSetting } from '../../src/main/db/database'
import {
  migrateOpencodeKeys,
  readOpencodeKey,
  removeOpencodeKey,
  sealedKeyName,
  writeOpencodeKey,
} from '../../src/main/db/opencode-keys'
import { clearDecryptedEnvCache } from '../../src/main/db/provider-instances'

const PLAIN = 'opencode.env.OPENAI_API_KEY'
const SEALED = sealedKeyName('OPENAI_API_KEY')

beforeEach(() => {
  createMigratedDb()
  safeStorageAvailable = true
  decryptBroken = false
  delete process.env.SWITCHBOARD_SECRET
})

describe('migrateOpencodeKeys', () => {
  it('seals each plain row and removes the plain text', () => {
    setSetting(PLAIN, 'sk-one')
    setSetting('opencode.env.GROQ_API_KEY', 'gsk-two')
    expect(migrateOpencodeKeys()).toBe(2)
    expect(getSetting(PLAIN)).toBeNull()
    expect(getSetting('opencode.env.GROQ_API_KEY')).toBeNull()
    expect(getSetting(SEALED)).not.toContain('sk-one')
    expect(readOpencodeKey('OPENAI_API_KEY')).toBe('sk-one')
    expect(readOpencodeKey('GROQ_API_KEY')).toBe('gsk-two')
  })

  it('is idempotent', () => {
    setSetting(PLAIN, 'sk-one')
    migrateOpencodeKeys()
    const sealed = getSetting(SEALED)
    expect(migrateOpencodeKeys()).toBe(0)
    expect(getSetting(SEALED)).toBe(sealed)
    expect(readOpencodeKey('OPENAI_API_KEY')).toBe('sk-one')
  })

  it('finishes after a crash that left both the sealed copy and the plain row', () => {
    writeOpencodeKey('OPENAI_API_KEY', 'sk-old')
    setSetting(PLAIN, 'sk-new') // the plain row is the source of truth until deleted
    expect(readOpencodeKey('OPENAI_API_KEY')).toBe('sk-new')
    expect(migrateOpencodeKeys()).toBe(1)
    expect(getSetting(PLAIN)).toBeNull()
    expect(readOpencodeKey('OPENAI_API_KEY')).toBe('sk-new')
  })

  it('keeps the plain row when the sealed copy does not read back', () => {
    setSetting(PLAIN, 'sk-one')
    decryptBroken = true
    expect(migrateOpencodeKeys()).toBe(0)
    decryptBroken = false
    expect(getSetting(PLAIN)).toBe('sk-one')
    expect(readOpencodeKey('OPENAI_API_KEY')).toBe('sk-one')
  })

  it('keeps plain text when safeStorage is unavailable', () => {
    safeStorageAvailable = false
    setSetting(PLAIN, 'sk-one')
    expect(migrateOpencodeKeys()).toBe(0)
    expect(getSetting(PLAIN)).toBe('sk-one')
    expect(getSetting(SEALED)).toBeNull()
    expect(readOpencodeKey('OPENAI_API_KEY')).toBe('sk-one')
  })
})

describe('write / read / remove', () => {
  it('writes the sealed row only and reads it back', () => {
    writeOpencodeKey('OPENAI_API_KEY', 'sk-one')
    expect(getSetting(PLAIN)).toBeNull()
    expect(getSetting(SEALED)).not.toContain('sk-one')
    expect(readOpencodeKey('OPENAI_API_KEY')).toBe('sk-one')
  })

  it('a new write replaces an old plain row', () => {
    safeStorageAvailable = false
    writeOpencodeKey('OPENAI_API_KEY', 'sk-plain')
    expect(getSetting(PLAIN)).toBe('sk-plain')
    safeStorageAvailable = true
    writeOpencodeKey('OPENAI_API_KEY', 'sk-sealed')
    expect(getSetting(PLAIN)).toBeNull()
    expect(readOpencodeKey('OPENAI_API_KEY')).toBe('sk-sealed')
  })

  it('returns null when the sealed row cannot be opened', () => {
    writeOpencodeKey('OPENAI_API_KEY', 'sk-one')
    clearDecryptedEnvCache() // a fresh process: nothing decrypted yet
    safeStorageAvailable = false
    expect(readOpencodeKey('OPENAI_API_KEY')).toBeNull()
  })

  it('remove deletes both forms', () => {
    writeOpencodeKey('OPENAI_API_KEY', 'sk-one')
    setSetting(PLAIN, 'sk-two')
    removeOpencodeKey('OPENAI_API_KEY')
    expect(getSetting(PLAIN)).toBeNull()
    expect(getSetting(SEALED)).toBeNull()
    expect(readOpencodeKey('OPENAI_API_KEY')).toBeNull()
  })
})
