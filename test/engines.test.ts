import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const json = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'))

const pkg = json('../package.json')
const payload = json('../node_modules/payload/package.json')
// Only comparable when the installed Payload is the oldest one the peer range allows.
const atPeerMinimum = pkg.peerDependencies.payload === `^${payload.version}`

describe('the Node range', () => {
  it.skipIf(!atPeerMinimum)('is the one the oldest allowed Payload asks for', () => {
    expect(pkg.engines.node).toBe(payload.engines.node)
  })

  it('is the same in the lockfile', () => {
    expect(json('../package-lock.json').packages[''].engines).toEqual(pkg.engines)
  })
})
