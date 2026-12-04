import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, handleEndpoints, type Config, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { cancelMembership, changeMembership, getBackers, membershipPlugin, myMembership, startCheckout, type MembershipRecord, type PaymentRecord } from '../src/index.js'
import { fakeStripe } from './fake-stripe.js'

// Sites with `scopeField` and `scopeOf` and no tenant plugin, so only the membership plugin decides
// which site a membership belongs to. Made-up sites, example.com people, a fake Stripe.
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const KEY = 'membership-site-scope'
const PASSWORD = 'a-made-up-test-password'
const SITE_FIELD = { name: 'site', type: 'text' as const, index: true }
const URLS = { successURL: 'https://members.example.com/ok', cancelURL: 'https://members.example.com/no' }

let mongo: MongoMemoryReplSet
let payload: Payload
const { stripe, calls, subs, event } = fakeStripe()
const payments: PaymentRecord[] = []
const changes: { membership: MembershipRecord; previous: string | null }[] = []
/** What `scopeOf` answers for each made-up header value. */
const SITES: Record<string, unknown> = { a: 'a', b: 'b', empty: '', blank: '  ', number: 7, object: { id: 'a' } }

let memberA: Doc, memberB: Doc, newcomer: Doc, managerA: Doc
let tierA: Doc, tierB: Doc, tierNoSite: Doc, freshTierA: Doc, catA: Doc
let mA: Doc, mB: Doc

const tokens = new Map<string, string>()
async function rest(method: string, path: string, user: Doc | null, opts: { body?: unknown; site?: string; signed?: boolean } = {}) {
  const headers = new Headers({ 'content-type': 'application/json', ...(opts.site ? { 'x-site': opts.site } : {}), ...(opts.signed ? { 'stripe-signature': 'good' } : {}) })
  if (user) {
    if (!tokens.has(String(user.id))) tokens.set(String(user.id), (await payload.login({ collection: 'users', data: { email: user.email, password: PASSWORD } })).token!)
    headers.set('Authorization', `JWT ${tokens.get(String(user.id))}`)
  }
  const request = new Request(`https://members.example.com/api${path}`, { method, headers, ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}) })
  const res = await handleEndpoints({ config: Promise.resolve(payload.config), payloadInstanceCacheKey: KEY, request } as never)
  const text = await res.text()
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Doc }
}
const get = (collection: string, id: unknown) => payload.findByID({ collection: collection as never, id: id as string, depth: 0 }) as Promise<Doc>
const count = async (collection: string, where: Doc = {}) => (await payload.count({ collection: collection as never, where, overrideAccess: true })).totalDocs
const stripeCallsSince = (n: number) => calls.slice(n).map((c) => c.what)

async function join(member: Doc, site: string, tier: Doc, sub: string) {
  const res = await rest('POST', '/memberships/checkout', member, { site, body: { tier: String(tier.id), interval: 'month', wall: { show: true, name: `${site} backer` } } })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  const id = res.body.membership as string
  subs.set(sub, { id: sub, status: 'active', customer: `cus_${sub}`, items: { data: [{ id: `si_${sub}`, current_period_end: 1_900_000_000 }] }, metadata: { membership: id } })
  await rest('POST', '/memberships/stripe-webhook', null, { signed: true, body: event('checkout.session.completed', { mode: 'subscription', metadata: { membership: id }, subscription: sub, customer: `cus_${sub}` }) })
  await rest('POST', '/memberships/stripe-webhook', null, { signed: true, body: event('invoice.paid', { id: `in_${sub}`, subscription: sub, amount_paid: tier.monthly, currency: 'usd', created: 1_800_000_000 }) })
  return get('memberships', id)
}

/** A row with no site, standing in for rows a site already has, written straight to the database. */
async function storedWithoutSite(user: Doc, tier: Doc, sub: string) {
  subs.set(sub, { id: sub, status: 'active', customer: `cus_${sub}`, items: { data: [{ id: `si_${sub}`, current_period_end: 1_900_000_000 }] }, metadata: {} })
  const now = new Date().toISOString()
  return (await payload.db.create({
    collection: 'memberships' as never,
    data: { createdAt: now, updatedAt: now, label: 'Stored row', user: user.id, kind: 'tier', tier: tier.id, pledges: [], status: 'active', interval: 'month', amount: tier.monthly, currency: 'usd', totalPaid: tier.monthly, wall: { show: true, name: 'Stored backer' }, stripe: { customer: `cus_${sub}`, subscription: sub } },
  })) as Doc
}

const pluginOptions = {
  stripe,
  webhookSecret: 'whsec_test',
  scopeField: 'site',
  scopeOf: (req: PayloadRequest) => (SITES[req.headers.get('x-site') ?? ''] ?? null) as string | null,
  canManage: ({ req }: { req: PayloadRequest }) => {
    const u = req.user as Doc | null
    return u?.role === 'admin' ? true : u?.role === 'manager' ? { site: { equals: u.site } } : false
  },
  onPayment: ({ payment }: { payment: PaymentRecord }) => void payments.push(payment),
  onStatusChange: ({ membership, previous }: { membership: MembershipRecord; previous: string | null }) => void changes.push({ membership, previous }),
  overrides: {
    tiers: (c: Doc) => ({ ...c, fields: [...c.fields, SITE_FIELD] }),
    categories: (c: Doc) => ({ ...c, fields: [...c.fields, SITE_FIELD] }),
    memberships: (c: Doc) => ({ ...c, fields: [...c.fields, SITE_FIELD] }),
    payments: (c: Doc) => ({ ...c, fields: [...c.fields, SITE_FIELD] }),
  },
} as never

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger', ip: '127.0.0.1', args: ['--nounixsocket'] } })
  payload = await getPayload({
    key: KEY,
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      logger: { options: { level: 'silent' } },
      telemetry: false,
      serverURL: 'https://members.example.com',
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri(KEY), ensureIndexes: true }),
      collections: [{ slug: 'users', auth: true, fields: [{ name: 'role', type: 'text' }, { name: 'site', type: 'text' }] }],
      admin: { user: 'users' },
      plugins: [membershipPlugin(pluginOptions)],
    }),
  })
  const models = (payload.db as unknown as { collections: Record<string, { createCollection: () => Promise<unknown>; ensureIndexes: () => Promise<unknown> }> }).collections
  for (const m of Object.values(models)) await m.createCollection().catch(() => undefined)
  for (const m of Object.values(models)) await m.ensureIndexes()
  const user = (email: string, site: string, role = 'member') => payload.create({ collection: 'users', data: { email, password: PASSWORD, role, site } as never }) as Promise<Doc>
  memberA = await user('scope-member-a@example.com', 'a')
  memberB = await user('scope-member-b@example.com', 'b')
  newcomer = await user('scope-newcomer@example.com', 'a')
  managerA = await user('scope-manager-a@example.com', 'a', 'manager')
  const tier = (site: string | null, name: string, monthly: number, product?: string) =>
    payload.create({ collection: 'membership-tiers' as never, data: { ...(site ? { site } : {}), name, monthly, active: true, ...(product ? { stripeProduct: product } : {}) } as never }) as Promise<Doc>
  tierA = await tier('a', 'Friend A', 500, 'prod_a')
  tierB = await tier('b', 'Friend B', 700, 'prod_b')
  tierNoSite = await tier(null, 'Friend nowhere', 900, 'prod_nowhere')
  // No product yet: a checkout that went ahead would create one in Stripe.
  freshTierA = await tier('a', 'Patron A', 1500)
  catA = (await payload.create({ collection: 'membership-categories' as never, data: { site: 'a', name: 'Turtles A', active: true } as never })) as Doc
  mA = await join(memberA, 'a', tierA, 'sub_a')
  mB = await join(memberB, 'b', tierB, 'sub_b')
}, 180_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop({ doCleanup: true, force: false })
})

describe('building the plugin', () => {
  const base = { collections: [{ slug: 'users', auth: true, fields: [] }] } as unknown as Config
  it('refuses scopeField without scopeOf', () => {
    expect(() => membershipPlugin({ stripe, scopeField: 'site' })(base)).toThrow(/scopeField and scopeOf/)
  })
  it('refuses scopeOf without scopeField', () => {
    expect(() => membershipPlugin({ stripe, scopeOf: () => 'a' })(base)).toThrow(/scopeField and scopeOf/)
  })
  it('builds with both, or with neither', () => {
    expect(() => membershipPlugin({ stripe, scopeField: 'site', scopeOf: () => 'a' })(base)).not.toThrow()
    expect(() => membershipPlugin({ stripe })(base)).not.toThrow()
  })
})

describe('checkout needs a known site', () => {
  it('answers 404 over REST when scopeOf names no site, with nothing saved and no Stripe call', async () => {
    const before = calls.length
    for (const site of [undefined, 'unknown', 'empty', 'blank', 'number', 'object']) {
      for (const choice of [{ tier: String(freshTierA.id) }, { tier: String(tierB.id) }, { pledges: [{ category: String(catA.id), amount: 900 }] }]) {
        const res = await rest('POST', '/memberships/checkout', newcomer, { site, body: { ...choice, interval: 'month' } })
        expect(res, `site ${site ?? 'none'}`).toEqual({ status: 404, body: { error: 'Not found.' } })
      }
    }
    expect(await count('memberships', { user: { equals: newcomer.id } })).toBe(0)
    expect(stripeCallsSince(before)).toEqual([])
    expect((await get('membership-tiers', freshTierA.id)).stripeProduct ?? null).toBeNull()
  })

  it('answers 404 from the Local API when the scope is missing, empty or not a string', async () => {
    const before = calls.length
    for (const scope of [undefined, null, '', '   ', 0, 7, { id: 'a' }]) {
      const err = await startCheckout(payload, { user: newcomer, tier: String(freshTierA.id), interval: 'month', ...URLS, ...(scope === undefined ? {} : { scope: scope as never }) }).then(
        () => null,
        (e: { status?: number; message?: string }) => e,
      )
      expect(err, `scope ${JSON.stringify(scope)}`).toMatchObject({ status: 404, message: 'Not found.' })
    }
    expect(await count('memberships', { user: { equals: newcomer.id } })).toBe(0)
    expect(stripeCallsSince(before)).toEqual([])
  })

  it('answers 404 for a member who already pays on another site, the same as for anyone', async () => {
    const res = await rest('POST', '/memberships/checkout', memberB, { body: { tier: String(tierA.id), interval: 'month' } })
    expect(res).toEqual({ status: 404, body: { error: 'Not found.' } })
  })

  it('offers only the site’s own tiers, never one without a site', async () => {
    const before = calls.length
    for (const tier of [tierB, tierNoSite]) {
      const res = await rest('POST', '/memberships/checkout', newcomer, { site: 'a', body: { tier: String(tier.id), interval: 'month' } })
      expect(res).toMatchObject({ status: 400, body: { error: 'That tier isn’t available.' } })
    }
    expect(stripeCallsSince(before)).toEqual([])
  })

  it('saves the site on the membership, its payments and what the hooks receive', async () => {
    expect(mA.site).toBe('a')
    const pays = (await payload.find({ collection: 'membership-payments' as never, where: { membership: { equals: mA.id } }, depth: 0, overrideAccess: true })).docs as Doc[]
    expect(pays.map((p) => p.site)).toEqual(['a'])
    expect(payments.find((p) => p.membership === String(mA.id))).toMatchObject({ scope: 'a' })
    expect(changes.find((c) => c.membership.id === String(mA.id))?.membership).toMatchObject({ scope: 'a', status: 'active' })
  })

  it('still lets a member of one site join another site', async () => {
    const res = await rest('POST', '/memberships/checkout', memberB, { site: 'a', body: { tier: String(tierA.id), interval: 'month' } })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect((await get('memberships', res.body.membership)).site).toBe('a')
  })
})

describe('changing a membership', () => {
  it('refuses a running membership that has no site, with no Stripe call and the row unchanged', async () => {
    const stored = await storedWithoutSite(newcomer, tierA, 'sub_stored_change')
    const before = calls.length
    for (const tier of [tierA, tierB, freshTierA]) {
      await expect(changeMembership(payload, String(stored.id), { tier: String(tier.id) })).rejects.toMatchObject({ status: 404 })
    }
    expect(stripeCallsSince(before)).toEqual([])
    expect(await get('memberships', stored.id)).toMatchObject({ tier: String(tierA.id), amount: 500 })
    await payload.db.deleteOne({ collection: 'memberships' as never, where: { id: { equals: stored.id } } })
  })

  it('changes within the membership’s own site only', async () => {
    await expect(changeMembership(payload, String(mA.id), { tier: String(tierB.id) })).rejects.toMatchObject({ status: 400 })
    const changed = await rest('POST', `/memberships/${mA.id}/change`, memberA, { site: 'a', body: { tier: String(freshTierA.id) } })
    expect(changed.status, JSON.stringify(changed.body)).toBe(200)
    expect([String(changed.body.membership.tier?.id ?? changed.body.membership.tier), changed.body.membership.amount]).toEqual([String(freshTierA.id), 1500])
    await changeMembership(payload, String(mA.id), { tier: String(tierA.id) })
  })

  it('the webhook takes a plan from the subscription only when its tier is on the membership’s own site', async () => {
    const before = await get('memberships', mA.id)
    const live = structuredClone(subs.get('sub_a')!)
    try {
      for (const other of [tierB, tierNoSite]) {
        subs.set('sub_a', { ...live, metadata: { ...live.metadata, membershipPlan: JSON.stringify({ k: 'tier', t: String(other.id), p: [], a: other.monthly }) } })
        const r = await rest('POST', '/memberships/stripe-webhook', null, { signed: true, body: event('customer.subscription.updated', subs.get('sub_a')!) })
        expect([r.status, r.body.result]).toEqual([200, 'handled'])
        const after = await get('memberships', mA.id)
        expect([String(after.tier), after.amount, after.label, after.site]).toEqual([String(before.tier), before.amount, before.label, 'a'])
      }
      // A tier of the membership's own site is taken.
      subs.set('sub_a', { ...live, metadata: { ...live.metadata, membershipPlan: JSON.stringify({ k: 'tier', t: String(freshTierA.id), p: [], a: 1500 }) } })
      await rest('POST', '/memberships/stripe-webhook', null, { signed: true, body: event('customer.subscription.updated', subs.get('sub_a')!) })
      expect([String((await get('memberships', mA.id)).tier), (await get('memberships', mA.id)).amount]).toEqual([String(freshTierA.id), 1500])
    } finally {
      subs.set('sub_a', live)
      await rest('POST', '/memberships/stripe-webhook', null, { signed: true, body: event('customer.subscription.updated', live) })
    }
    expect([String((await get('memberships', mA.id)).tier), (await get('memberships', mA.id)).amount]).toEqual([String(before.tier), before.amount])
  })
})

describe('reading memberships', () => {
  it('getBackers needs a scope or allSites', async () => {
    for (const opts of [undefined, {}, { scope: null }, { scope: '' }, { scope: 7 }, { allSites: false }, { scope: 'a', allSites: true }]) {
      await expect(getBackers(payload, opts as never), JSON.stringify(opts)).rejects.toThrow(/getBackers/)
    }
  })

  it('getBackers lists one site, or every site with allSites', async () => {
    const names = (w: Awaited<ReturnType<typeof getBackers>>) => w.tiers.flatMap((g) => g.backers.map((b) => b.name)).sort()
    expect(names(await getBackers(payload, { scope: 'a' }))).toEqual(['a backer'])
    expect(names(await getBackers(payload, { scope: 'b' }))).toEqual(['b backer'])
    expect(names(await getBackers(payload, { allSites: true }))).toEqual(['a backer', 'b backer'])
  })

  it('myMembership needs a scope and reads only that site', async () => {
    for (const scope of [undefined, null, '', 7]) {
      await expect(myMembership(payload, String(memberA.id), scope as never), JSON.stringify(scope)).rejects.toThrow(/myMembership/)
    }
    expect((await myMembership(payload, String(memberA.id), 'a'))?.id).toBe(mA.id)
    expect(await myMembership(payload, String(memberA.id), 'b')).toBeNull()
  })
})

describe('rows stored without a site', () => {
  it('the README’s query finds them; the member endpoints don’t serve them; server code can cancel them or give them a site', async () => {
    const stored = await storedWithoutSite(newcomer, tierA, 'sub_stored_fix')
    // The README's query.
    const found = await payload.find({ collection: 'memberships' as never, where: { or: [{ site: { exists: false } }, { site: { equals: null } }] }, depth: 0, pagination: false, overrideAccess: true })
    expect((found.docs as Doc[]).map((d) => String(d.id))).toEqual([String(stored.id)])
    for (const site of ['a', 'b', undefined]) for (const action of ['cancel', 'portal', 'wall', 'change']) {
      const res = await rest('POST', `/memberships/${stored.id}/${action}`, newcomer, { site, body: { show: false, tier: String(tierA.id) } })
      expect(res.status, `${action} @ ${site ?? 'none'}`).toBe(404)
    }
    // Not on any site's wall.
    expect((await getBackers(payload, { scope: 'a' })).tiers.flatMap((g) => g.backers.map((b) => b.name))).not.toContain('Stored backer')
    // Cancelling from server code works.
    await expect(cancelMembership(payload, String(stored.id))).resolves.toMatchObject({ cancelAtPeriodEnd: true })
    // Or give it its site, and the member's endpoints serve it there.
    await payload.update({ collection: 'memberships' as never, id: stored.id, data: { site: 'a' } as never, overrideAccess: true })
    expect((await rest('POST', `/memberships/${stored.id}/portal`, newcomer, { site: 'a', body: {} })).status).toBe(200)
    expect((await rest('POST', `/memberships/${stored.id}/portal`, newcomer, { site: 'b', body: {} })).status).toBe(404)
    await payload.db.deleteOne({ collection: 'memberships' as never, where: { id: { equals: stored.id } } })
  })

  it('webhooks still record a payment for a row with no site, with scope null in the hook', async () => {
    const stored = await storedWithoutSite(newcomer, tierA, 'sub_stored_paid')
    const res = await rest('POST', '/memberships/stripe-webhook', null, { signed: true, body: event('invoice.paid', { id: 'in_stored_paid', subscription: 'sub_stored_paid', amount_paid: 500, currency: 'usd', created: 1_800_000_100 }) })
    expect(res).toMatchObject({ status: 200, body: { result: 'handled' } })
    expect(payments.find((p) => p.invoiceId === 'in_stored_paid')).toMatchObject({ membership: String(stored.id), scope: null, amount: 500 })
    await payload.db.deleteMany({ collection: 'membership-payments' as never, where: { invoiceId: { equals: 'in_stored_paid' } } })
    await payload.db.deleteOne({ collection: 'memberships' as never, where: { id: { equals: stored.id } } })
  })
})

describe('a single-site host (no scopeField) works as before', () => {
  const SINGLE = 'membership-site-scope-single'
  let single: Payload
  const fake = fakeStripe()
  beforeAll(async () => {
    single = await getPayload({
      key: SINGLE,
      config: await buildConfig({
        secret: 'test-secret-not-for-production',
        logger: { options: { level: 'silent' } },
        telemetry: false,
        serverURL: 'https://members.example.com',
        typescript: { autoGenerate: false },
        db: mongooseAdapter({ url: mongo.getUri(SINGLE), ensureIndexes: true }),
        collections: [{ slug: 'users', auth: true, fields: [] }],
        admin: { user: 'users' },
        plugins: [membershipPlugin({ stripe: fake.stripe, webhookSecret: 'whsec_test' })],
      }),
    })
  }, 120_000)
  afterAll(async () => {
    await single?.destroy()
  })

  it('checks out with no scope, reads with no scope, and changes the plan', async () => {
    const member = (await single.create({ collection: 'users', data: { email: 'single-member@example.com', password: PASSWORD } as never })) as Doc
    const t1 = (await single.create({ collection: 'membership-tiers' as never, data: { name: 'One', monthly: 500, active: true } as never })) as Doc
    const t2 = (await single.create({ collection: 'membership-tiers' as never, data: { name: 'Two', monthly: 900, active: true } as never })) as Doc
    const { membership } = await startCheckout(single, { user: member, tier: String(t1.id), interval: 'month', wall: { show: true, name: 'Single backer' }, ...URLS })
    fake.subs.set('sub_single', { id: 'sub_single', status: 'active', customer: 'cus_single', items: { data: [{ id: 'si_single', current_period_end: 1_900_000_000 }] }, metadata: { membership } })
    const { handleStripeEvent } = await import('../src/index.js')
    await handleStripeEvent(single, fake.event('checkout.session.completed', { mode: 'subscription', metadata: { membership }, subscription: 'sub_single', customer: 'cus_single' }) as never)
    expect((await myMembership(single, String(member.id)))?.id).toBe(membership)
    expect((await getBackers(single)).tiers.flatMap((g) => g.backers.map((b) => b.name))).toEqual(['Single backer'])
    expect((await getBackers(single, { scope: 'ignored' })).tiers).toHaveLength(1)
    await expect(changeMembership(single, membership, { tier: String(t2.id) })).resolves.toMatchObject({ amount: 900 })
  })
})
