import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { renewalConsentEndpoint } from '../src/endpoints.js'
import { membershipPlugin, renewalConsentFor, sendRenewalReminders, startCheckout } from '../src/index.js'
import { fakeStripe } from './fake-stripe.js'

// Neither renewal option set: checkout and memberships behave as before 0.6.0. Made-up people at
// example.org, a fake Stripe, a throwaway in-memory database.
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
let payload: Payload
let mongo: MongoMemoryReplSet
const { stripe, calls } = fakeStripe()

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger', ip: '127.0.0.1', args: ['--nounixsocket'] } })
  payload = await getPayload({
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      serverURL: 'https://example.org',
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('membership-renewal-off'), ensureIndexes: true }),
      collections: [{ slug: 'users', auth: true, fields: [{ name: 'name', type: 'text' }] }],
      admin: { user: 'users' },
      plugins: [membershipPlugin({ stripe, webhookSecret: 'whsec_test' })],
    }),
  })
}, 120_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

describe('renewal options off (the default)', () => {
  it('checks out without the box, ignores an answer sent anyway, and records no consent', async () => {
    const u = await payload.create({ collection: 'users', data: { email: 'off@example.org', name: 'Off', password: 'a-made-up-test-password' } as never })
    const tier = await payload.create({ collection: 'membership-tiers' as never, data: { name: 'Friend', monthly: 500 } as never })
    const r = await startCheckout(payload, { user: u as Doc, tier: String(tier.id), interval: 'month', renewalConsent: { agreed: true, version: 'anything' }, successURL: 'https://example.org/a', cancelURL: 'https://example.org/b' })
    const m = (await payload.findByID({ collection: 'memberships' as never, id: r.membership })) as Doc
    expect(m.renewalConsent?.agreedAt ?? null).toBeNull()
    expect(m.renewalConsent?.textHash ?? null).toBeNull()
    const session = calls.filter((c) => c.what === 'checkout').at(-1)!.params
    expect(session.subscription_data?.metadata?.renewalConsent).toBeUndefined()
  })

  it('says no box is needed', async () => {
    expect(await renewalConsentFor(payload, { interval: 'month' })).toBeNull()
    const res = await renewalConsentEndpoint.handler({ payload, query: { interval: 'month' }, url: 'https://example.org/api/memberships/renewal-consent', user: null } as never)
    expect(await res.json()).toEqual({ required: false })
  })

  it('refuses to send reminders without the option', async () => {
    await expect(sendRenewalReminders(payload)).rejects.toThrow(/renewalReminder option/)
  })
})
