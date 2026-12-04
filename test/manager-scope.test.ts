import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, handleEndpoints, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { membershipPlugin } from '../src/index.js'
import { fakeStripe } from './fake-stripe.js'

// A multi-site host WITHOUT any tenant plugin: the only thing keeping a manager to their own site is
// what `canManage` returns. Made-up sites, example.com people, a fake Stripe.
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const KEY = 'membership-manager-scope'
const PASSWORD = 'a-made-up-test-password'
const SITE_FIELD = { name: 'site', type: 'text' as const, index: true }

let mongo: MongoMemoryReplSet
let payload: Payload
const { stripe, calls, subs, event } = fakeStripe()
/** What the host's `canManage` answers, per role, so a test can swap the answer. */
let answer: (user: Doc) => unknown = (u) => (u.role === 'manager' ? { site: { equals: u.site } } : u.role === 'admin' ? true : false)

let managerA: Doc, memberA: Doc, memberB: Doc, adminAll: Doc, bothRoles: Doc
let tierA: Doc, tierB: Doc
let mA: Doc, mB: Doc

const tokens = new Map<string, string>()
async function rest(method: string, path: string, user: Doc | null, opts: { body?: unknown; site?: string } = {}) {
  const headers = new Headers({ 'content-type': 'application/json', ...(opts.site ? { 'x-site': opts.site } : {}) })
  if (user) {
    if (!tokens.has(String(user.id))) tokens.set(String(user.id), (await payload.login({ collection: 'users', data: { email: user.email, password: PASSWORD } })).token!)
    headers.set('Authorization', `JWT ${tokens.get(String(user.id))}`)
  }
  const request = new Request(`https://members.example.com/api${path}`, { method, headers, ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}) })
  const res = await handleEndpoints({ config: Promise.resolve(payload.config), payloadInstanceCacheKey: KEY, request } as never)
  const text = await res.text()
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Doc }
}
const as = (u: Doc) => ({ user: { ...u, collection: 'users' } as never, overrideAccess: false as const })
const get = (collection: string, id: unknown) => payload.findByID({ collection: collection as never, id: id as string, depth: 0 }) as Promise<Doc>
const webhook = (e: Doc) => rest('POST', '/memberships/stripe-webhook', null, { body: e }).catch(() => null)

async function join(member: Doc, site: string, tier: Doc, sub: string, invoice: string) {
  const res = await rest('POST', '/memberships/checkout', member, { site, body: { tier: String(tier.id), interval: 'month' } })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  const id = res.body.membership as string
  subs.set(sub, { id: sub, status: 'active', customer: `cus_${sub}`, items: { data: [{ id: `si_${sub}`, current_period_end: 1_900_000_000 }] }, metadata: { membership: id } })
  const signed = async (e: Doc) => {
    const request = new Request('https://members.example.com/api/memberships/stripe-webhook', { method: 'POST', headers: { 'stripe-signature': 'good' }, body: JSON.stringify(e) })
    return handleEndpoints({ config: Promise.resolve(payload.config), payloadInstanceCacheKey: KEY, request } as never)
  }
  await signed(event('checkout.session.completed', { mode: 'subscription', metadata: { membership: id }, subscription: sub, customer: `cus_${sub}` }))
  await signed(event('invoice.paid', { id: invoice, subscription: sub, amount_paid: tier.monthly, currency: 'usd', created: 1_800_000_000 }))
  await payload.update({ collection: 'memberships' as never, id, data: { notes: `note ${site}` } as never })
  return get('memberships', id)
}

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger', ip: '127.0.0.1', args: ['--nounixsocket'] } })
  payload = await getPayload({
    key: KEY,
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      serverURL: 'https://members.example.com',
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('membership-manager-scope'), ensureIndexes: true }),
      collections: [{ slug: 'users', auth: true, fields: [{ name: 'role', type: 'text' }, { name: 'site', type: 'text' }] }],
      admin: { user: 'users' },
      plugins: [
        membershipPlugin({
          stripe,
          webhookSecret: 'whsec_test',
          scopeField: 'site',
          scopeOf: (req: PayloadRequest) => req.headers.get('x-site') ?? null,
          canManage: ({ req }) => answer(req.user as Doc) as never,
          overrides: {
            tiers: (c) => ({ ...c, fields: [...c.fields, SITE_FIELD] }),
            categories: (c) => ({ ...c, fields: [...c.fields, SITE_FIELD] }),
            memberships: (c) => ({ ...c, fields: [...c.fields, SITE_FIELD] }),
          },
        }),
      ],
    }),
  })
  const models = (payload.db as unknown as { collections: Record<string, { createCollection: () => Promise<unknown>; ensureIndexes: () => Promise<unknown> }> }).collections
  for (const m of Object.values(models)) await m.createCollection().catch(() => undefined)
  for (const m of Object.values(models)) await m.ensureIndexes()
  const user = (email: string, site: string, role = 'member') => payload.create({ collection: 'users', data: { email, password: PASSWORD, role, site } as never }) as Promise<Doc>
  managerA = await user('manager-a@example.com', 'a', 'manager')
  memberA = await user('member-a@example.com', 'a')
  memberB = await user('member-b@example.com', 'b')
  adminAll = await user('admin@example.com', 'a', 'admin')
  // Manager of site A, and a plain member of site B (the case that was open).
  bothRoles = managerA
  const create = (collection: string, data: Doc) => payload.create({ collection: collection as never, data: data as never, depth: 0 }) as Promise<Doc>
  tierA = await create('membership-tiers', { site: 'a', name: 'Friend', monthly: 500, stripeProduct: 'prod_a' })
  tierB = await create('membership-tiers', { site: 'b', name: 'Friend', monthly: 700, stripeProduct: 'prod_b' })
  mA = await join(memberA, 'a', tierA, 'sub_a', 'in_a1')
  mB = await join(memberB, 'b', tierB, 'sub_b', 'in_b1')
}, 180_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

const payB = async () => ((await payload.find({ collection: 'membership-payments' as never, where: { invoiceId: { equals: 'in_b1' } }, depth: 0, pagination: false })).docs as Doc[])[0]!
const payA = async () => ((await payload.find({ collection: 'membership-payments' as never, where: { invoiceId: { equals: 'in_a1' } }, depth: 0, pagination: false })).docs as Doc[])[0]!

describe('a manager limited to one site by a Where', () => {
  it('reads their site’s memberships and payments, with notes and stripe ids', async () => {
    const found = (await payload.find({ collection: 'memberships' as never, depth: 0, pagination: false, ...as(managerA) })).docs as Doc[]
    expect(found.map((d) => d.site)).toEqual(['a'])
    expect(found[0]).toMatchObject({ notes: 'note a', stripe: { customer: 'cus_sub_a' } })
    const pays = (await payload.find({ collection: 'membership-payments' as never, depth: 0, pagination: false, ...as(managerA) })).docs as Doc[]
    expect(pays.map((p) => p.invoiceId)).toEqual(['in_a1'])
    expect(JSON.stringify(await payload.findByID({ collection: 'membership-tiers' as never, id: tierA.id, ...as(managerA) }))).toContain('prod_a')
  })

  it('never sees another site’s memberships, payments, notes or stripe ids (Local API)', async () => {
    await expect(payload.findByID({ collection: 'memberships' as never, id: mB.id, ...as(managerA) })).rejects.toThrow()
    await expect(payload.findByID({ collection: 'membership-payments' as never, id: (await payB()).id, ...as(managerA) })).rejects.toThrow()
    const all = (await payload.find({ collection: 'memberships' as never, depth: 0, pagination: false, ...as(managerA) })).docs
    expect(JSON.stringify(all)).not.toMatch(/note b|cus_sub_b/)
    // Another site's tier: readable by anyone, but its Stripe product is for managers of that site only.
    expect(JSON.stringify(await payload.findByID({ collection: 'membership-tiers' as never, id: tierB.id, ...as(managerA) }))).not.toContain('prod_b')
  })

  it('refuses writes, deletes and cancels on another site, and creating a tier there', async () => {
    await expect(payload.update({ collection: 'memberships' as never, id: mB.id, data: { notes: 'cross' } as never, ...as(managerA) })).rejects.toThrow()
    await expect(payload.delete({ collection: 'memberships' as never, id: mB.id, ...as(managerA) })).rejects.toThrow()
    await expect(payload.delete({ collection: 'membership-payments' as never, id: (await payB()).id, ...as(managerA) })).rejects.toThrow()
    await expect(payload.update({ collection: 'membership-tiers' as never, id: tierB.id, data: { name: 'Hijacked' } as never, ...as(managerA) })).rejects.toThrow()
    await expect(payload.delete({ collection: 'membership-tiers' as never, id: tierB.id, ...as(managerA) })).rejects.toThrow()
    await expect(payload.create({ collection: 'membership-tiers' as never, data: { name: 'Planted', site: 'b' } as never, ...as(managerA) })).rejects.toThrow()
    await expect(payload.create({ collection: 'membership-tiers' as never, data: { name: 'No site' } as never, ...as(managerA) })).rejects.toThrow()
    const after = await get('memberships', mB.id)
    expect([after.notes, (await get('membership-tiers', tierB.id)).name]).toEqual(['note b', 'Friend'])
  })

  it('may write and delete on their own site', async () => {
    const t = await payload.create({ collection: 'membership-tiers' as never, data: { name: 'Own site tier', site: 'a' } as never, ...as(managerA) })
    await expect(payload.update({ collection: 'membership-tiers' as never, id: t.id, data: { name: 'Renamed' } as never, ...as(managerA) })).resolves.toMatchObject({ name: 'Renamed' })
    await payload.delete({ collection: 'membership-tiers' as never, id: t.id, ...as(managerA) })
    await expect(payload.update({ collection: 'memberships' as never, id: mA.id, data: { notes: 'edited by A' } as never, ...as(managerA) })).resolves.toMatchObject({ notes: 'edited by A' })
    await payload.update({ collection: 'memberships' as never, id: mA.id, data: { notes: 'note a' } as never })
  })

  it('REST: lists, reads, patches and deletes only their own site', async () => {
    const list = await rest('GET', '/memberships?depth=0', managerA)
    expect((list.body.docs as Doc[]).map((d) => d.site)).toEqual(['a'])
    expect((await rest('GET', `/memberships/${mB.id}`, managerA)).status).toBe(404)
    expect((await rest('GET', `/membership-payments/${(await payB()).id}`, managerA)).status).toBe(404)
    expect(((await rest('GET', '/membership-payments?depth=0', managerA)).body.docs as Doc[]).map((p) => p.invoiceId)).toEqual(['in_a1'])
    expect((await rest('PATCH', `/memberships/${mB.id}`, managerA, { body: { notes: 'cross' } })).status).toBeGreaterThanOrEqual(403)
    expect((await rest('DELETE', `/memberships/${mB.id}`, managerA)).status).toBeGreaterThanOrEqual(403)
    expect((await rest('DELETE', `/membership-payments/${(await payB()).id}`, managerA)).status).toBeGreaterThanOrEqual(403)
    expect((await get('memberships', mB.id)).notes).toBe('note b')
  })

  it('their notes and stripe fields are judged per row, so a mixed list shows only their rows’ values', async () => {
    // Even through a read that is not limited to their site (the member’s own row on site B).
    const own = await payload.create({ collection: 'users', data: { email: 'dual@example.com', password: PASSWORD, role: 'manager', site: 'a' } as never }) as Doc
    const dualB = await join(own, 'b', tierB, 'sub_dual', 'in_dual')
    await payload.update({ collection: 'memberships' as never, id: dualB.id, data: { notes: 'staff note b' } as never })
    const seen = (await payload.find({ collection: 'memberships' as never, depth: 0, pagination: false, ...as(own) })).docs as Doc[]
    const mine = seen.find((d) => String(d.id) === String(dualB.id))!
    expect(mine, 'a member sees their own membership on site B').toBeTruthy()
    expect(mine.notes).toBeUndefined()
    expect(mine.stripe).toBeUndefined()
    expect(JSON.stringify(seen)).not.toContain('staff note b')
    const patched = await rest('PATCH', `/memberships/${dualB.id}`, own, { body: { notes: 'self-set' } })
    expect(patched.status).toBeGreaterThanOrEqual(400)
    expect((await get('memberships', dualB.id)).notes).toBe('staff note b')
  })
})

describe('a limited manager can’t move a row out of their scope', () => {
  const tierOf = (name: string) => payload.create({ collection: 'membership-tiers' as never, data: { name, site: 'a' } as never, overrideAccess: true }) as Promise<Doc>
  it('refuses moving a site A tier, category or membership to site B, in the Local API and REST', async () => {
    const t = await tierOf('Mover')
    const c = (await payload.create({ collection: 'membership-categories' as never, data: { name: 'Mover cat', site: 'a' } as never })) as Doc
    for (const [collection, id] of [['membership-tiers', t.id], ['membership-categories', c.id], ['memberships', mA.id]] as const) {
      await expect(payload.update({ collection: collection as never, id, data: { site: 'b' } as never, ...as(managerA) }), collection).rejects.toThrow()
      expect((await rest('PATCH', `/${collection}/${id}`, managerA, { body: { site: 'b' } })).status, collection).toBeGreaterThanOrEqual(403)
      expect((await get(collection, id)).site, collection).toBe('a')
    }
    // A bulk update that would move rows out is refused too.
    await expect(payload.update({ collection: 'membership-tiers' as never, where: { id: { equals: t.id } }, data: { site: 'b' } as never, ...as(managerA) })).rejects.toThrow()
    expect((await get('membership-tiers', t.id)).site).toBe('a')
    await payload.delete({ collection: 'membership-tiers' as never, id: t.id })
    await payload.delete({ collection: 'membership-categories' as never, id: c.id })
  })

  it('refuses moving a site B row into site A, and still serves in-scope updates (with or without the site in the data)', async () => {
    await expect(payload.update({ collection: 'membership-tiers' as never, id: tierB.id, data: { site: 'a' } as never, ...as(managerA) })).rejects.toThrow()
    const t = await tierOf('Stays')
    await expect(payload.update({ collection: 'membership-tiers' as never, id: t.id, data: { name: 'Stays 2', site: 'a' } as never, ...as(managerA) })).resolves.toMatchObject({ name: 'Stays 2', site: 'a' })
    await expect(payload.update({ collection: 'membership-tiers' as never, id: t.id, data: { name: 'Stays 3' } as never, ...as(managerA) })).resolves.toMatchObject({ name: 'Stays 3' })
    expect((await rest('PATCH', `/membership-tiers/${t.id}`, managerA, { body: { name: 'Stays 4', site: 'a' } })).status).toBe(200)
    await payload.delete({ collection: 'membership-tiers' as never, id: t.id })
    expect((await get('membership-tiers', tierB.id)).site).toBe('b')
  })
})

describe('what a manager answer can’t get around (review of 2026-11-23)', () => {
  const answering = async (fn: (u: Doc) => unknown, body: () => Promise<void>) => {
    const was = answer
    answer = fn
    try {
      await body()
    } finally {
      answer = was
    }
  }
  const seenBy = async (u: Doc) => ((await payload.find({ collection: 'memberships' as never, depth: 0, pagination: false, ...as(u) })).docs as Doc[]).map((d) => d.site)

  it('refuses a misspelled or unknown operator on every write, instead of ignoring it', async () => {
    for (const where of [{ site: { equal: 'a' } }, { site: { bogus: 'a' } }, { site: { equals: 'a', bogus: 'a' } }, { and: [{ site: { equal: 'a' } }] }, { site: { near: [1, 2] } }])
      await answering(() => where, async () => {
        const label = JSON.stringify(where)
        await expect(payload.update({ collection: 'memberships' as never, id: mB.id, data: { notes: 'cross' } as never, ...as(managerA) }), label).rejects.toThrow()
        await expect(payload.update({ collection: 'memberships' as never, where: { id: { exists: true } }, data: { notes: 'cross' } as never, ...as(managerA) }), label).rejects.toThrow()
        await expect(payload.delete({ collection: 'membership-payments' as never, id: (await payB()).id, ...as(managerA) }), label).rejects.toThrow()
        expect((await rest('PATCH', `/memberships/${mB.id}`, managerA, { body: { notes: 'cross' } })).status, label).toBe(403)
        expect((await rest('DELETE', `/membership-payments/${(await payB()).id}`, managerA)).status, label).toBe(403)
        expect(await seenBy(managerA), label).toEqual([])
      })
    expect((await get('memberships', mB.id)).notes).toBe('note b')
    expect((await payB()).invoiceId).toBe('in_b1')
  })

  it('refuses values that would match every row (empty text, empty not_in), and bad shapes, with a clean refusal', async () => {
    const bad = [{ site: { like: '' } }, { site: { contains: '' } }, { site: { not_in: [] } }, { site: { all: [] } }, { site: { equals: {} } }, { site: { exists: 'yes' } }, { nope: { equals: 'a' } }, { site: { in: [{}] } }]
    for (const where of bad)
      await answering(() => where, async () => {
        const label = JSON.stringify(where)
        await expect(payload.update({ collection: 'memberships' as never, id: mB.id, data: { notes: 'cross' } as never, ...as(managerA) }), label).rejects.toThrow()
        expect(await seenBy(managerA), label).toEqual([])
        for (const r of [await rest('PATCH', `/memberships/${mB.id}`, managerA, { body: { notes: 'cross' } }), await rest('POST', `/memberships/${mB.id}/cancel`, managerA, { site: 'b' }), await rest('GET', '/memberships?depth=0', managerA)])
          expect(r.status, label).toBeLessThan(500)
        expect((await rest('PATCH', `/memberships/${mB.id}`, managerA, { body: { notes: 'cross' } })).status, label).toBe(403)
        expect((await rest('POST', `/memberships/${mB.id}/cancel`, managerA, { site: 'b' })).status, label).toBe(404)
      })
    expect((await get('memberships', mB.id)).notes).toBe('note b')
    // An empty list for `in` matches nothing, so it is allowed and shows nothing.
    await answering(() => ({ site: { in: [] } }), async () => expect(await seenBy(managerA)).toEqual([]))
    await answering(() => ({ site: { in: ['a'] } }), async () => expect(await seenBy(managerA)).toEqual(['a']))
  })

  it('gives managers no write access on the member, Stripe ids, plan, status, amounts or dates', async () => {
    const before = await get('memberships', mA.id)
    const attempt = { user: managerA.id, stripe: { customer: 'cus_sub_b', subscription: 'sub_b' }, kind: 'pledge', status: 'canceled', amount: 1, currency: 'eur', interval: 'year', tier: tierB.id, pledges: [{ category: tierB.id, amount: 1 }], startedAt: '2001-01-01T00:00:00.000Z', currentPeriodEnd: '2001-01-01T00:00:00.000Z', cancelAtPeriodEnd: true, canceledAt: '2001-01-01T00:00:00.000Z', label: 'renamed', notes: 'allowed note' }
    for (const who of [managerA, adminAll]) {
      await payload.update({ collection: 'memberships' as never, id: mA.id, data: attempt as never, ...as(who) })
      const after = await get('memberships', mA.id)
      for (const k of ['user', 'kind', 'status', 'amount', 'currency', 'interval', 'tier', 'startedAt', 'currentPeriodEnd', 'cancelAtPeriodEnd', 'canceledAt', 'label'])
        expect(after[k], `${k} by ${who.role}`).toEqual(before[k])
      expect(after.stripe).toEqual(before.stripe)
      expect(after.pledges).toEqual(before.pledges)
      expect(after.notes).toBe('allowed note')
    }
    const patched = await rest('PATCH', `/memberships/${mA.id}`, managerA, { body: { user: managerA.id, stripe: { subscription: 'sub_b' } } })
    expect(patched.status).toBeLessThan(500)
    expect(String((await get('memberships', mA.id)).user)).toBe(String(memberA.id))
    // So the manager is still not the member: no portal, no plan change.
    const before2 = calls.length
    for (const action of ['portal', 'change']) expect((await rest('POST', `/memberships/${mA.id}/${action}`, managerA, { site: 'a', body: { tier: String(tierA.id) } })).status, action).toBe(404)
    expect(calls.slice(before2)).toEqual([])
    await payload.update({ collection: 'memberships' as never, id: mA.id, data: { notes: 'note a' } as never })
  })

  it('lets only the member show the wall name; a manager may only hide it', async () => {
    await payload.update({ collection: 'memberships' as never, id: mA.id, data: { wall: { show: true, name: 'A backer' } } as never })
    for (const who of [managerA, adminAll]) {
      await payload.update({ collection: 'memberships' as never, id: mA.id, data: { wall: { show: true, name: 'Renamed by staff' } } as never, ...as(who) })
      expect((await get('memberships', mA.id)).wall, who.role).toEqual({ show: true, name: 'A backer' })
    }
    expect((await rest('PATCH', `/memberships/${mA.id}`, managerA, { body: { wall: { name: 'Renamed by staff' } } })).status).toBeLessThan(500)
    expect((await get('memberships', mA.id)).wall.name).toBe('A backer')
    await payload.update({ collection: 'memberships' as never, id: mA.id, data: { wall: { show: false, name: 'A backer' } } as never, ...as(managerA) })
    expect((await get('memberships', mA.id)).wall).toEqual({ show: false, name: 'A backer' })
    // Showing it again by a manager is ignored; the member's own endpoint does it.
    await payload.update({ collection: 'memberships' as never, id: mA.id, data: { wall: { show: true } } as never, ...as(managerA) })
    expect((await get('memberships', mA.id)).wall.show).toBe(false)
    expect((await rest('POST', `/memberships/${mA.id}/wall`, memberA, { site: 'a', body: { show: true, name: 'Mine' } })).status).toBe(200)
    expect((await get('memberships', mA.id)).wall).toEqual({ show: true, name: 'Mine' })
    // A manager of another site can't even hide it.
    await payload.update({ collection: 'memberships' as never, id: mB.id, data: { wall: { show: true, name: 'B backer' } } as never })
    await payload.update({ collection: 'memberships' as never, id: mB.id, data: { wall: { show: false } } as never, ...as(managerA) }).then(() => undefined, () => undefined)
    expect((await get('memberships', mB.id)).wall.show).toBe(true)
    await payload.update({ collection: 'memberships' as never, id: mB.id, data: { wall: { show: false, name: null } } as never })
  })

  it('refuses pointing a category’s parent at another site’s category', async () => {
    const mk = (name: string, site: string, extra: Doc = {}) => payload.create({ collection: 'membership-categories' as never, data: { name, site, ...extra } as never }) as Promise<Doc>
    const parentB = await mk('Parent B', 'b')
    const parentA = await mk('Parent A', 'a')
    const child = await mk('Child', 'a')
    await expect(payload.update({ collection: 'membership-categories' as never, id: child.id, data: { parent: parentB.id } as never, ...as(managerA) })).rejects.toThrow(/parent category is outside/)
    expect((await get('membership-categories', child.id)).parent ?? null).toBeNull()
    await expect(payload.create({ collection: 'membership-categories' as never, data: { name: 'New child', site: 'a', parent: parentB.id } as never, ...as(managerA) })).rejects.toThrow(/parent category is outside/)
    const created = await payload.create({ collection: 'membership-categories' as never, data: { name: 'New child', site: 'a' } as never, ...as(managerA) })
    expect((created as Doc).parent ?? null).toBeNull()
    await payload.update({ collection: 'membership-categories' as never, id: child.id, data: { parent: parentA.id } as never, ...as(managerA) })
    expect(String((await get('membership-categories', child.id)).parent)).toBe(String(parentA.id))
    for (const d of [child, parentA, parentB, created as Doc]) await payload.delete({ collection: 'membership-categories' as never, id: d.id })
  })
})

describe('member endpoints with a scoped manager', () => {
  it('refuse a manager from site A on site B’s membership, whatever site they ask from', async () => {
    const before = calls.length
    for (const site of ['a', 'b'])
      for (const action of ['cancel', 'change', 'portal', 'wall']) {
        const res = await rest('POST', `/memberships/${mB.id}/${action}`, managerA, { site, body: { tier: String(tierB.id), show: false, name: 'x' } })
        expect(res.status, `${action} from ${site}`).toBe(404)
      }
    expect(calls.slice(before)).toEqual([])
  })

  it('let a manager of the site cancel, but never open the member’s portal or change their plan', async () => {
    const before = calls.length
    for (const action of ['portal', 'change']) expect((await rest('POST', `/memberships/${mA.id}/${action}`, managerA, { site: 'a', body: { tier: String(tierA.id) } })).status, action).toBe(404)
    expect(calls.slice(before)).toEqual([])
    expect((await rest('POST', `/memberships/${mA.id}/cancel`, managerA, { site: 'a' })).status).toBe(200)
    expect((await get('memberships', mA.id)).cancelAtPeriodEnd).toBe(true)
    await payload.update({ collection: 'memberships' as never, id: mA.id, data: { cancelAtPeriodEnd: false } as never })
  })

  it('give the member their own portal and plan change', async () => {
    expect(await rest('POST', `/memberships/${mA.id}/portal`, memberA, { site: 'a', body: {} })).toMatchObject({ status: 200, body: { url: 'https://portal.example/cus_sub_a' } })
    expect((await rest('POST', `/memberships/${mA.id}/portal`, memberB, { site: 'a', body: {} })).status).toBe(404)
  })

  it('serve a manager of everything (true) for cancel across sites, but still not portal or change', async () => {
    expect((await rest('POST', `/memberships/${mB.id}/portal`, adminAll, { site: 'b' })).status).toBe(404)
    expect((await rest('POST', `/memberships/${mB.id}/change`, adminAll, { site: 'b', body: { tier: String(tierB.id) } })).status).toBe(404)
    expect((await rest('POST', `/memberships/${mB.id}/cancel`, adminAll, { site: 'b' })).status).toBe(200)
    await payload.update({ collection: 'memberships' as never, id: mB.id, data: { cancelAtPeriodEnd: false } as never })
  })
})

describe('the answers of canManage', () => {
  const answering = async (fn: (u: Doc) => unknown, body: () => Promise<void>) => {
    const was = answer
    answer = fn
    try {
      await body()
    } finally {
      answer = was
    }
  }

  it('true is every row, including notes and stripe ids', async () => {
    const found = (await payload.find({ collection: 'memberships' as never, depth: 0, pagination: false, ...as(adminAll) })).docs as Doc[]
    expect(found.length).toBeGreaterThanOrEqual(2)
    expect(JSON.stringify(found)).toMatch(/note b/)
    expect(JSON.stringify(found)).toMatch(/cus_sub_b/)
  })

  it('an empty Where, null, 0, an empty string, a throw and a rejection all mean no manager', async () => {
    const noes: unknown[] = [{}, null, 0, '', undefined, { and: [] }, { or: [] }, { site: {} }, [], 'a']
    const failures = [() => { throw new Error('made-up failure') }, async () => { throw new Error('made-up failure') }]
    for (const fn of [...noes.map((v) => () => v), ...failures])
      await answering(fn, async () => {
        const seen = (await payload.find({ collection: 'memberships' as never, depth: 0, pagination: false, ...as(managerA) })).docs as Doc[]
        expect(seen, String(fn)).toEqual([]) // managerA owns no membership, so a no leaves nothing
        expect((await payload.find({ collection: 'membership-payments' as never, depth: 0, pagination: false, ...as(managerA) })).docs).toEqual([])
        await expect(payload.update({ collection: 'memberships' as never, id: mA.id, data: { notes: 'x' } as never, ...as(managerA) })).rejects.toThrow()
        await expect(payload.delete({ collection: 'memberships' as never, id: mA.id, ...as(managerA) })).rejects.toThrow()
        await expect(payload.create({ collection: 'membership-tiers' as never, data: { name: 'Nope', site: 'a' } as never, ...as(managerA) })).rejects.toThrow()
        expect((await rest('POST', `/memberships/${mA.id}/cancel`, managerA, { site: 'a' })).status).toBe(404)
        expect((await rest('GET', '/memberships?depth=0', managerA)).body.docs).toEqual([])
      })
    expect((await get('memberships', mA.id)).notes).toBe('note a')
  })

  it('a Where that matches nothing shows nothing, and an allow-all query is the host’s explicit choice', async () => {
    await answering(() => ({ site: { equals: 'nowhere' } }), async () => {
      expect((await payload.find({ collection: 'memberships' as never, depth: 0, pagination: false, ...as(managerA) })).docs).toEqual([])
      expect((await rest('POST', `/memberships/${mA.id}/cancel`, managerA, { site: 'a' })).status).toBe(404)
    })
    await answering(() => ({ site: { exists: true } }), async () => {
      expect((await payload.find({ collection: 'memberships' as never, depth: 0, pagination: false, ...as(managerA) })).docs.length).toBeGreaterThanOrEqual(2)
    })
    await answering(() => ({ or: [{ site: { equals: 'a' } }, { site: { in: ['zzz'] } }] }), async () => {
      expect(((await payload.find({ collection: 'memberships' as never, depth: 0, pagination: false, ...as(managerA) })).docs as Doc[]).map((d) => d.site)).toEqual(['a'])
      await expect(payload.create({ collection: 'membership-tiers' as never, data: { name: 'Via or', site: 'a' } as never, ...as(managerA) })).resolves.toBeTruthy()
    })
  })

  it('a create is checked against the query: an operator it can’t judge is a no', async () => {
    await answering(() => ({ site: { like: 'a' } }), async () => {
      await expect(payload.create({ collection: 'membership-tiers' as never, data: { name: 'Odd', site: 'a' } as never, ...as(managerA) })).rejects.toThrow()
    })
  })

  it('a signed-out caller is never a manager, even when canManage says true', async () => {
    await answering(() => true, async () => {
      await expect(payload.find({ collection: 'memberships' as never, overrideAccess: false })).rejects.toThrow()
    })
  })

  it('leaves nothing behind but what the tests made, and the fake Stripe saw no portal for managers', async () => {
    expect(calls.filter((c) => c.what === 'portal').map((c) => c.params.customer)).toEqual(['cus_sub_a'])
    expect((await payA()).invoiceId).toBe('in_a1')
  })
})

describe('the wall endpoint for managers', () => {
  it('lets a manager only hide an entry, and never show it or rename it', async () => {
    await payload.update({ collection: 'memberships' as never, id: mA.id, data: { wall: { show: true, name: 'A backer' } } as never })
    expect((await rest('POST', `/memberships/${mA.id}/wall`, managerA, { site: 'a', body: { show: true, name: 'Staff name' } })).status).toBe(403)
    expect((await rest('POST', `/memberships/${mA.id}/wall`, adminAll, { site: 'a', body: { name: 'Staff name' } })).status).toBe(403)
    expect((await get('memberships', mA.id)).wall).toEqual({ show: true, name: 'A backer' })
    expect((await rest('POST', `/memberships/${mA.id}/wall`, managerA, { site: 'a', body: { show: false, name: 'Staff name' } })).status).toBe(200)
    expect((await get('memberships', mA.id)).wall).toEqual({ show: false, name: 'A backer' })
    await payload.update({ collection: 'memberships' as never, id: mA.id, data: { wall: { show: false, name: null } } as never })
  })

  it('on a row with no site, the wall endpoint answers 404 from every site while a manager of every row hides through the field', async () => {
    // A row from before the host had sites, written straight to the database.
    const now = new Date().toISOString()
    const row = (await payload.db.create({
      collection: 'memberships' as never,
      data: { createdAt: now, updatedAt: now, label: 'Stored row', user: memberB.id, kind: 'tier', tier: tierA.id, pledges: [], status: 'active', interval: 'month', amount: 500, currency: 'usd', totalPaid: 0, wall: { show: true, name: 'Stored backer' }, stripe: {} },
    })) as Doc
    try {
      const shown = { show: true, name: 'Stored backer' }
      // The endpoint looks the row up on the request's site first, and a row with no site is on none.
      for (const site of ['a', 'b', undefined]) {
        const r = await rest('POST', `/memberships/${row.id}/wall`, adminAll, { site, body: { show: false } })
        expect([r.status, r.body.error], String(site)).toEqual([404, 'Not found.'])
      }
      expect((await rest('POST', `/memberships/${row.id}/wall`, memberB, { site: 'b', body: { show: false } })).status).toBe(404)
      expect((await get('memberships', row.id)).wall).toEqual(shown)
      // A manager limited to one site doesn't reach the row through the field either.
      expect((await rest('PATCH', `/memberships/${row.id}`, managerA, { body: { wall: { show: false } } })).status).not.toBe(200)
      expect((await get('memberships', row.id)).wall).toEqual(shown)
      // A manager of every row does, and may still only hide.
      expect((await rest('PATCH', `/memberships/${row.id}`, adminAll, { body: { wall: { show: false, name: 'Staff name' } } })).status).toBe(200)
      expect((await get('memberships', row.id)).wall).toEqual({ show: false, name: 'Stored backer' })
      expect((await rest('PATCH', `/memberships/${row.id}`, adminAll, { body: { wall: { show: true } } })).status).toBe(200)
      expect((await get('memberships', row.id)).wall.show).toBe(false)
    } finally {
      await payload.db.deleteOne({ collection: 'memberships' as never, where: { id: { equals: row.id } } })
    }
  })
})

// The admin form asks Payload what the user may edit (`/access/:id`), then saves the whole form as
// multipart data with the document in `_payload`. These tests take both steps in-process.
describe('the show box in the admin form', () => {
  const wallOf = async (id: unknown) => (await get('memberships', id)).wall as Doc
  const setWall = (id: unknown, wall: Doc) => payload.update({ collection: 'memberships' as never, id: id as string, data: { wall } as never })
  /** What the admin form is told about the row: may it be saved at all, and is the show box open. */
  async function form(user: Doc | null, id: unknown, unsaved?: Doc) {
    const res = await rest('POST', `/memberships/access/${id}`, user, unsaved ? { body: unsaved } : {})
    const yes = (v: unknown, op: string): boolean => v === true || (Boolean(v) && typeof v === 'object' && (v as Doc)[op] === true)
    const wall = res.body.fields?.wall as Doc | true | undefined
    const field = (name: string) => wall === true || yes((wall as Doc | undefined)?.fields?.[name], 'update')
    return { status: res.status, save: yes(res.body.update, 'permission') || res.body.update === true, show: field('show'), name: field('name') }
  }
  /** The save the admin form sends. */
  async function saveForm(user: Doc, id: unknown, doc: Doc) {
    const body = new FormData()
    body.set('_payload', JSON.stringify(doc))
    if (!tokens.has(String(user.id))) tokens.set(String(user.id), (await payload.login({ collection: 'users', data: { email: user.email, password: PASSWORD } })).token!)
    const request = new Request(`https://members.example.com/api/memberships/${id}`, { method: 'PATCH', headers: { Authorization: `JWT ${tokens.get(String(user.id))}` }, body })
    const res = await handleEndpoints({ config: Promise.resolve(payload.config), payloadInstanceCacheKey: KEY, request } as never)
    const text = await res.text()
    return { status: res.status, body: (text ? JSON.parse(text) : {}) as Doc }
  }

  it('opens the box for a manager of the row while the entry is shown, and a save hides it', async () => {
    await setWall(mA.id, { show: true, name: 'A backer' })
    expect(await form(managerA, mA.id)).toEqual({ status: 200, save: true, show: true, name: false })
    // Unsaved form values don't decide it: the stored row does.
    expect((await form(managerA, mA.id, { wall: { show: false, name: 'A backer' } })).show).toBe(true)
    const saved = await saveForm(managerA, mA.id, { wall: { show: false, name: 'Staff name' }, notes: 'hidden after a report' })
    expect(saved.status, JSON.stringify(saved.body)).toBe(200)
    const after = await get('memberships', mA.id)
    expect(after.wall).toEqual({ show: false, name: 'A backer' })
    expect(after.notes).toBe('hidden after a report')
    // Once hidden the box is closed to the manager, and unsaved values can't open it.
    expect(await form(managerA, mA.id)).toEqual({ status: 200, save: true, show: false, name: false })
    expect((await form(managerA, mA.id, { wall: { show: true, name: 'A backer' } })).show).toBe(false)
    // A form that ticks it anyway saves the rest and leaves the entry hidden.
    expect((await saveForm(managerA, mA.id, { wall: { show: true, name: 'A backer' }, notes: 'note a' })).status).toBe(200)
    expect(await wallOf(mA.id)).toEqual({ show: false, name: 'A backer' })
    expect((await get('memberships', mA.id)).notes).toBe('note a')
  })

  it('lets a manager hide over REST and the Local API, and only the member show it again', async () => {
    await setWall(mA.id, { show: true, name: 'A backer' })
    const hidden = await rest('PATCH', `/memberships/${mA.id}`, managerA, { body: { wall: { show: false } } })
    expect(hidden.status, JSON.stringify(hidden.body)).toBe(200)
    expect(await wallOf(mA.id)).toEqual({ show: false, name: 'A backer' })
    expect((await rest('PATCH', `/memberships/${mA.id}`, managerA, { body: { wall: { show: true } } })).status).toBe(200)
    expect(await wallOf(mA.id)).toEqual({ show: false, name: 'A backer' })
    // The wall endpoint answers by the same check.
    const refused = await rest('POST', `/memberships/${mA.id}/wall`, managerA, { site: 'a', body: { show: true } })
    expect([refused.status, refused.body.error]).toEqual([403, 'Only the member can do that.'])
    expect(await wallOf(mA.id)).toEqual({ show: false, name: 'A backer' })
    expect((await rest('POST', `/memberships/${mA.id}/wall`, memberA, { site: 'a', body: { show: true, name: 'A backer' } })).status).toBe(200)
    expect(await wallOf(mA.id)).toEqual({ show: true, name: 'A backer' })
    await payload.update({ collection: 'memberships' as never, id: mA.id, data: { wall: { show: false } } as never, ...as(managerA) })
    expect(await wallOf(mA.id)).toEqual({ show: false, name: 'A backer' })
  })

  it('refuses a manager of another site and a signed-out caller, and nothing changes', async () => {
    await setWall(mB.id, { show: true, name: 'B backer' })
    const before = JSON.stringify(await get('memberships', mB.id))
    expect(await form(managerA, mB.id)).toMatchObject({ save: false, show: false, name: false })
    expect(await form(null, mB.id)).toMatchObject({ save: false, show: false, name: false })
    for (const send of [
      () => rest('PATCH', `/memberships/${mB.id}`, managerA, { body: { wall: { show: false } } }),
      () => saveForm(managerA, mB.id, { wall: { show: false, name: 'B backer' } }),
      () => rest('PATCH', `/memberships/${mB.id}`, null, { body: { wall: { show: false } } }),
    ]) {
      const res = await send()
      expect(res.status, JSON.stringify(res.body)).toBe(403)
      expect(res.body.errors?.[0]?.message).toBe('You are not allowed to perform this action.')
      expect(JSON.stringify(await get('memberships', mB.id))).toBe(before)
    }
    const viaWall = await rest('POST', `/memberships/${mB.id}/wall`, managerA, { site: 'b', body: { show: false } })
    expect([viaWall.status, viaWall.body.error]).toEqual([404, 'Not found.'])
    await expect(payload.update({ collection: 'memberships' as never, id: mB.id, data: { wall: { show: false } } as never, ...as(managerA) })).rejects.toThrow('You are not allowed to perform this action.')
    expect(JSON.stringify(await get('memberships', mB.id))).toBe(before)
    // A manager whose answer stops counting loses the box on their own site too.
    await setWall(mA.id, { show: true, name: 'A backer' })
    const was = answer
    answer = () => ({})
    try {
      expect(await form(managerA, mA.id)).toMatchObject({ save: false, show: false })
      const res = await saveForm(managerA, mA.id, { wall: { show: false, name: 'A backer' } })
      expect([res.status, res.body.errors?.[0]?.message]).toEqual([403, 'You are not allowed to perform this action.'])
      expect(await wallOf(mA.id)).toEqual({ show: true, name: 'A backer' })
    } finally {
      answer = was
    }
    await setWall(mB.id, { show: false, name: null })
  })

  it('keeps a member off someone else’s box, and off the admin save for their own', async () => {
    await setWall(mA.id, { show: true, name: 'A backer' })
    const before = JSON.stringify(await get('memberships', mA.id))
    expect(await form(memberB, mA.id)).toMatchObject({ save: false, show: false, name: false })
    for (const send of [
      () => rest('PATCH', `/memberships/${mA.id}`, memberB, { body: { wall: { show: false } } }),
      () => saveForm(memberB, mA.id, { wall: { show: false, name: 'Hijack' } }),
    ]) {
      const res = await send()
      expect([res.status, res.body.errors?.[0]?.message]).toEqual([403, 'You are not allowed to perform this action.'])
      expect(JSON.stringify(await get('memberships', mA.id))).toBe(before)
    }
    for (const site of ['a', 'b']) {
      const res = await rest('POST', `/memberships/${mA.id}/wall`, memberB, { site, body: { show: false } })
      expect([res.status, res.body.error], site).toEqual([404, 'Not found.'])
    }
    expect(JSON.stringify(await get('memberships', mA.id))).toBe(before)
    // The member's own choice still goes through the wall endpoint: the admin save stays closed to members.
    expect((await form(memberA, mA.id)).save).toBe(false)
    expect((await rest('PATCH', `/memberships/${mA.id}`, memberA, { body: { wall: { show: false } } })).status).toBe(403)
    expect(JSON.stringify(await get('memberships', mA.id))).toBe(before)
  })

  it('leaves a manager of every row as before: hide only', async () => {
    await setWall(mB.id, { show: true, name: 'B backer' })
    expect(await form(adminAll, mB.id)).toEqual({ status: 200, save: true, show: true, name: false })
    const refused = await rest('POST', `/memberships/${mB.id}/wall`, adminAll, { site: 'b', body: { show: true, name: 'Staff name' } })
    expect([refused.status, refused.body.error]).toEqual([403, 'Only the member can do that.'])
    expect(await wallOf(mB.id)).toEqual({ show: true, name: 'B backer' })
    expect((await saveForm(adminAll, mB.id, { wall: { show: false, name: 'Staff name' } })).status).toBe(200)
    expect(await wallOf(mB.id)).toEqual({ show: false, name: 'B backer' })
    expect(await form(adminAll, mB.id)).toEqual({ status: 200, save: true, show: false, name: false })
    expect((await rest('PATCH', `/memberships/${mB.id}`, adminAll, { body: { wall: { show: true, name: 'Staff name' } } })).status).toBe(200)
    expect(await wallOf(mB.id)).toEqual({ show: false, name: 'B backer' })
    expect((await rest('POST', `/memberships/${mB.id}/wall`, adminAll, { site: 'b', body: { show: false } })).status).toBe(200)
    await setWall(mB.id, { show: false, name: null })
    await setWall(mA.id, { show: false, name: null })
  })

  it('counts a manager who is the member as the member', async () => {
    const own = await join(managerA, 'a', tierA, 'sub_own', 'in_own')
    await setWall(own.id, { show: false, name: 'Staff backer' })
    expect(await form(managerA, own.id)).toEqual({ status: 200, save: true, show: true, name: true })
    expect((await saveForm(managerA, own.id, { wall: { show: true, name: 'Staff backer' } })).status).toBe(200)
    expect(await wallOf(own.id)).toEqual({ show: true, name: 'Staff backer' })
    await payload.delete({ collection: 'membership-payments' as never, where: { invoiceId: { equals: 'in_own' } } })
    await payload.delete({ collection: 'memberships' as never, id: own.id })
  })
})
