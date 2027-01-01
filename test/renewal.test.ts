import { createHash } from 'node:crypto'

import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, type Payload } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { checkoutEndpoint, renewalConsentEndpoint } from '../src/endpoints.js'
import { membershipPlugin, RENEWAL_CONSENT_OUTDATED, RENEWAL_CONSENT_REQUIRED, renewalConsentFor, renewalTextVersion, sendRenewalReminders, startCheckout, type RenewalReminderArgs } from '../src/index.js'
import { reminderYearDue } from '../src/renewal.js'
import { fakeStripe } from './fake-stripe.js'

// The renewal box, the consent it records and the yearly reminder, all turned on. Made-up people at
// example.org, a fake Stripe, a throwaway in-memory database.
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
let payload: Payload
let mongo: MongoMemoryReplSet
const { stripe, calls } = fakeStripe()

const WORDING = { month: 'I agree this membership renews every month until I end it in my account.', year: 'I agree this membership renews every year until I end it in my account.' }
let wording: (args: { interval: 'month' | 'year'; scope: string | null }) => unknown = ({ interval }) => WORDING[interval]
const sent: RenewalReminderArgs[] = []
let sendFails = false
let sendGate: Promise<void> | null = null

let n = 0
let tier: Doc
const user = async (name: string) => payload.create({ collection: 'users', data: { email: `${name.toLowerCase()}-${++n}@example.org`, name, password: 'a-made-up-test-password' } as never })
const urls = { successURL: 'https://example.org/thanks', cancelURL: 'https://example.org/membership' }
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
const errorOf = (p: Promise<unknown>) => p.then(() => null, (e: Doc) => ({ status: e.status, code: e.data?.code, message: e.message }))
const count = async (u: Doc) => (await payload.count({ collection: 'memberships' as never, where: { user: { equals: u.id } } })).totalDocs

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger', ip: '127.0.0.1', args: ['--nounixsocket'] } })
  payload = await getPayload({
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      serverURL: 'https://example.org',
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('membership-renewal'), ensureIndexes: true }),
      collections: [{ slug: 'users', auth: true, fields: [{ name: 'name', type: 'text' }, { name: 'role', type: 'text' }] }],
      admin: { user: 'users' },
      plugins: [
        membershipPlugin({
          stripe,
          webhookSecret: 'whsec_test',
          canManage: ({ req }) => (req.user as Doc | null)?.role === 'admin',
          renewalConsent: { text: (args) => wording(args) as string },
          renewalReminder: {
            daysBefore: 30,
            send: async (args) => {
              if (sendGate) await sendGate
              if (sendFails) throw new Error('mail service down')
              sent.push(args)
            },
          },
        }),
      ],
    }),
  })
  tier = await payload.create({ collection: 'membership-tiers' as never, data: { name: 'Friend', monthly: 500, yearly: 5000 } as never })
}, 120_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

beforeEach(() => {
  wording = ({ interval }) => WORDING[interval]
  sendFails = false
  sendGate = null
})

describe('the renewal box at checkout', () => {
  it('offers the wording and its SHA-256 for each interval', async () => {
    expect(await renewalConsentFor(payload, { interval: 'month' })).toEqual({ text: WORDING.month, version: sha(WORDING.month) })
    expect(await renewalConsentFor(payload, { interval: 'year' })).toEqual({ text: WORDING.year, version: sha(WORDING.year) })
    expect(renewalTextVersion(WORDING.year)).toBe(sha(WORDING.year))
    expect(await errorOf(renewalConsentFor(payload, { interval: 'week' as never }))).toMatchObject({ status: 400 })
  })

  it('refuses checkout when the box is not ticked, before anything is created or sent to Stripe', async () => {
    const u = await user('Una')
    const before = calls.length
    for (const answer of [undefined, null, {}, { agreed: false, version: sha(WORDING.month) }, { agreed: 'true', version: sha(WORDING.month) }, { agreed: 1 }]) {
      const e = await errorOf(startCheckout(payload, { user: u, tier: String(tier.id), interval: 'month', renewalConsent: answer as never, ...urls }))
      expect(e).toMatchObject({ status: 400, code: RENEWAL_CONSENT_REQUIRED })
    }
    expect(await count(u)).toBe(0)
    expect(calls.length).toBe(before)
  })

  it('refuses a missing or stale version, so the stored wording is the wording shown', async () => {
    const u = await user('Vic')
    for (const version of [undefined, '', sha(WORDING.year), sha('something else')]) {
      const e = await errorOf(startCheckout(payload, { user: u, tier: String(tier.id), interval: 'month', renewalConsent: { agreed: true, version }, ...urls }))
      expect(e).toMatchObject({ status: 409, code: RENEWAL_CONSENT_OUTDATED })
    }
    expect(await count(u)).toBe(0)
  })

  it('records the time, the exact wording and its hash when ticked, and tells Stripe the hash', async () => {
    const u = await user('Wren')
    const before = Date.now()
    const r = await startCheckout(payload, { user: u, tier: String(tier.id), interval: 'year', renewalConsent: { agreed: true, version: sha(WORDING.year) }, ...urls })
    const m = (await payload.findByID({ collection: 'memberships' as never, id: r.membership })) as Doc
    expect(m.renewalConsent).toMatchObject({ text: WORDING.year, textHash: sha(WORDING.year) })
    expect(new Date(m.renewalConsent.agreedAt).getTime()).toBeGreaterThanOrEqual(before - 1000)
    const session = calls.filter((c) => c.what === 'checkout').at(-1)!.params
    expect(session.subscription_data.metadata).toMatchObject({ membership: r.membership, renewalConsent: sha(WORDING.year) })
  })

  it('refuses checkout with a 503 when the host wording is unusable', async () => {
    const u = await user('Xia')
    for (const bad of [() => '', () => '   ', () => 42, () => 'x'.repeat(1001), () => { throw new Error('boom') }]) {
      wording = bad
      expect(await errorOf(startCheckout(payload, { user: u, tier: String(tier.id), interval: 'month', renewalConsent: { agreed: true, version: 'x' }, ...urls }))).toMatchObject({ status: 503 })
    }
    expect(await count(u)).toBe(0)
  })

  it('answers the box over REST, and checkout errors carry their code', async () => {
    const get = await renewalConsentEndpoint.handler({ payload, query: { interval: 'month' }, url: 'https://example.org/api/memberships/renewal-consent?interval=month', user: null } as never)
    expect(get.status).toBe(200)
    expect(await get.json()).toEqual({ required: true, text: WORDING.month, version: sha(WORDING.month) })
    const fromURL = await renewalConsentEndpoint.handler({ payload, url: 'https://example.org/api/memberships/renewal-consent?interval=year', user: null } as never)
    expect(await fromURL.json()).toMatchObject({ version: sha(WORDING.year) })
    const bad = await renewalConsentEndpoint.handler({ payload, query: { interval: 'week' }, url: 'https://example.org/x', user: null } as never)
    expect(bad.status).toBe(400)

    const u = await user('Yan')
    const post = (b: Doc) => checkoutEndpoint.handler({ payload, user: { ...u, collection: 'users' }, json: async () => b, url: 'https://example.org/api/memberships/checkout' } as never)
    const unticked = await post({ tier: String(tier.id), interval: 'month' })
    expect(unticked.status).toBe(400)
    expect(await unticked.json()).toMatchObject({ code: RENEWAL_CONSENT_REQUIRED })
    const stale = await post({ tier: String(tier.id), interval: 'month', renewalConsent: { agreed: true, version: 'old' } })
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ code: RENEWAL_CONSENT_OUTDATED })
    const ok = await post({ tier: String(tier.id), interval: 'month', renewalConsent: { agreed: true, version: sha(WORDING.month) } })
    expect(ok.status).toBe(200)
  })

  it('keeps the recorded consent out of reach of API writes, and a copy starts without it', async () => {
    const u = await user('Zed')
    const r = await startCheckout(payload, { user: u, tier: String(tier.id), interval: 'month', renewalConsent: { agreed: true, version: sha(WORDING.month) }, ...urls })
    const admin = await user('Ada')
    await payload.update({ collection: 'users', id: admin.id, data: { role: 'admin' } as never })
    const asAdmin = { ...admin, role: 'admin', collection: 'users' }
    await payload.update({ collection: 'memberships' as never, id: r.membership, data: { renewalConsent: { text: 'changed', textHash: 'changed', agreedAt: new Date(0).toISOString() }, notes: 'kept' } as never, overrideAccess: false, user: asAdmin as never })
    const m = (await payload.findByID({ collection: 'memberships' as never, id: r.membership })) as Doc
    expect(m.notes).toBe('kept')
    expect(m.renewalConsent).toMatchObject({ text: WORDING.month, textHash: sha(WORDING.month) })
    const copy = (await payload.duplicate({ collection: 'memberships' as never, id: r.membership, overrideAccess: true })) as Doc
    expect(copy.renewalConsent?.textHash ?? null).toBeNull()
    expect(copy.renewalConsent?.agreedAt ?? null).toBeNull()
  })
})

describe('the yearly renewal reminder', () => {
  const member = async (name: string, startedAt: string, extra: Doc = {}) => {
    const u = await user(name)
    const m = (await payload.create({
      collection: 'memberships' as never,
      data: { user: u.id, kind: 'tier', tier: tier.id, status: 'active', interval: 'month', amount: 500, currency: 'usd', startedAt, ...extra } as never,
    })) as Doc
    return { u, m }
  }
  const sentTo = (m: Doc) => sent.filter((s) => s.membership.id === String(m.id))
  const sweep = (now: string, limit?: number) => sendRenewalReminders(payload, { now: new Date(now), limit })

  it('works out the membership year, including from 29 February', () => {
    const start = new Date('2024-02-29T12:00:00Z')
    expect(reminderYearDue(start, new Date('2025-01-29T11:59:59Z'), 30)).toBe(0)
    expect(reminderYearDue(start, new Date('2025-01-29T12:00:00Z'), 30)).toBe(1) // 28 Feb 2025 less 30 days
    expect(reminderYearDue(start, new Date('2026-02-01T00:00:00Z'), 30)).toBe(2)
    expect(reminderYearDue(start, new Date('2025-02-28T12:00:00Z'), 0)).toBe(1)
    expect(reminderYearDue(start, new Date('2025-02-28T11:00:00Z'), 0)).toBe(0)
  })

  it('sends once per membership year, however often it runs, and again in the next year', async () => {
    const { u, m } = await member('Ola', '2030-06-15T00:00:00.000Z')
    expect(await sweep('2031-05-15T00:00:00.000Z')).toMatchObject({ sent: [] }) // 31 days before: not yet
    const first = await sweep('2031-05-17T00:00:00.000Z')
    expect(first.sent).toContain(String(m.id))
    expect(sentTo(m)).toHaveLength(1)
    expect(sentTo(m)[0]).toMatchObject({ year: 1, anniversary: '2031-06-15T00:00:00.000Z', user: { id: String(u.id), email: u.email, name: 'Ola' } })
    await sweep('2031-05-18T00:00:00.000Z')
    await sweep('2031-06-20T00:00:00.000Z')
    expect(sentTo(m)).toHaveLength(1)
    await sweep('2032-05-20T00:00:00.000Z')
    expect(sentTo(m).map((s) => s.year)).toEqual([1, 2])
  })

  it('a whole-document save leaves the reminder record alone', async () => {
    const { m } = await member('Pia', '2030-07-01T00:00:00.000Z')
    await sweep('2031-06-10T00:00:00.000Z')
    expect(sentTo(m)).toHaveLength(1)
    const full = (await payload.findByID({ collection: 'memberships' as never, id: m.id })) as Doc
    await payload.update({ collection: 'memberships' as never, id: m.id, data: { ...full, renewalReminderYear: 0, renewalReminderSentAt: null, notes: 'saved' } as never })
    const after = (await payload.findByID({ collection: 'memberships' as never, id: m.id })) as Doc
    expect(after.renewalReminderYear).toBe(1)
    await sweep('2031-06-11T00:00:00.000Z')
    expect(sentTo(m)).toHaveLength(1)
  })

  it('two runs at once send one reminder', async () => {
    const { m } = await member('Quin', '2030-08-01T00:00:00.000Z')
    let open!: () => void
    sendGate = new Promise((r) => (open = r))
    const both = Promise.all([sweep('2031-07-10T00:00:00.000Z'), sweep('2031-07-10T00:00:00.000Z')])
    await new Promise((r) => setTimeout(r, 200))
    open()
    await both
    expect(sentTo(m)).toHaveLength(1)
  })

  it('gives the claim back when sending fails, so the next run tries again', async () => {
    const { m } = await member('Rae', '2030-09-01T00:00:00.000Z')
    sendFails = true
    const failed = await sweep('2031-08-10T00:00:00.000Z')
    expect(failed.failed).toContain(String(m.id))
    expect(sentTo(m)).toHaveLength(0)
    sendFails = false
    await sweep('2031-08-11T00:00:00.000Z')
    expect(sentTo(m)).toHaveLength(1)
  })

  it('skips memberships that are ending, canceled, pending or past their run', async () => {
    const ending = await member('Sam', '2030-10-01T00:00:00.000Z', { cancelAtPeriodEnd: true })
    const canceled = await member('Tia', '2030-10-01T00:00:00.000Z', { status: 'canceled' })
    const pending = await member('Uli', '2030-10-01T00:00:00.000Z', { status: 'pending' })
    const pastDue = await member('Val', '2030-10-01T00:00:00.000Z', { status: 'past_due' })
    await sweep('2031-09-10T00:00:00.000Z')
    expect(sentTo(ending.m)).toHaveLength(0)
    expect(sentTo(canceled.m)).toHaveLength(0)
    expect(sentTo(pending.m)).toHaveLength(0)
    expect(sentTo(pastDue.m)).toHaveLength(1)
  })

  it('sends at most `limit` per run and the rest next time', async () => {
    const a = await member('Wes', '2030-11-01T00:00:00.000Z')
    const b = await member('Xan', '2030-11-01T00:00:00.000Z')
    const first = await sweep('2031-10-10T00:00:00.000Z', 1)
    expect(first.sent).toHaveLength(1)
    await sweep('2031-10-10T00:00:00.000Z', 1)
    expect(sentTo(a.m)).toHaveLength(1)
    expect(sentTo(b.m)).toHaveLength(1)
  })

  it('passes the recorded consent along with the reminder', async () => {
    const u = await user('Yul')
    const r = await startCheckout(payload, { user: u, tier: String(tier.id), interval: 'month', renewalConsent: { agreed: true, version: sha(WORDING.month) }, ...urls })
    await payload.db.updateOne({ collection: 'memberships' as never, id: r.membership, data: { status: 'active', startedAt: '2030-12-01T00:00:00.000Z' } as never })
    await sweep('2031-11-10T00:00:00.000Z')
    const s = sent.find((x) => x.membership.id === r.membership)!
    expect(s.consent).toMatchObject({ text: WORDING.month, textHash: sha(WORDING.month) })
  })

  it('keeps the reminder record from members', async () => {
    const { u, m } = await member('Zoe', '2031-01-01T00:00:00.000Z')
    await sweep('2031-12-10T00:00:00.000Z')
    const own = (await payload.findByID({ collection: 'memberships' as never, id: m.id, overrideAccess: false, user: { ...u, collection: 'users' } as never })) as Doc
    expect(own.renewalReminderYear ?? null).toBeNull()
    expect(own.renewalReminderSentAt ?? null).toBeNull()
  })
})

describe('configuration', () => {
  const base = { stripe, webhookSecret: 'whsec_test' }
  const build = (extra: Doc) => () => membershipPlugin({ ...base, ...extra } as never)({ collections: [{ slug: 'users', auth: true, fields: [] }], admin: { user: 'users' } } as never)
  it('refuses a renewal option it can’t use', () => {
    expect(build({ renewalConsent: 'yes' })).toThrow(/renewalConsent/)
    expect(build({ renewalConsent: { text: 42 } })).toThrow(/renewalConsent/)
    expect(build({ renewalReminder: {} })).toThrow(/renewalReminder/)
    expect(build({ renewalReminder: { send: () => undefined, daysBefore: 400 } })).toThrow(/renewalReminder/)
    expect(build({ renewalReminder: { send: () => undefined, daysBefore: 1.5 } })).toThrow(/renewalReminder/)
    expect(build({ renewalConsent: true, renewalReminder: { send: () => undefined } })).not.toThrow()
  })
})
