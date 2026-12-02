import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { configToSchema } from '@payloadcms/graphql'
import type { GraphQLSchema } from 'graphql'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { createRequire } from 'node:module'
import { buildConfig, createLocalReq, getPayload, handleEndpoints, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { usableWhere } from '../src/access.js'
import { membershipPlugin } from '../src/index.js'
import { fakeStripe } from './fake-stripe.js'

// A manager of site A on a host with two sites, held to the same refusals through every route that
// reaches a row: REST, GraphQL, the Local API, bulk saves, the plugin's endpoints and field access.
// Made-up sites, example.com people, a fake Stripe, a throwaway in-memory database.
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const { graphql } = createRequire(import.meta.url)('graphql') as typeof import('graphql')

const KEY = 'membership-site-routes'
const PASSWORD = 'a-made-up-test-password'
const SITE_FIELD = { name: 'site', type: 'text' as const, index: true }
const TIERS = 'membership-tiers'
const CATS = 'membership-categories'
const MS = 'memberships'
const PAYS = 'membership-payments'
// A group inside a group, and a group inside a named tab, on memberships.
const NESTED = [
  { name: 'extra', type: 'group' as const, fields: [{ name: 'inner', type: 'group' as const, fields: [{ name: 'label', type: 'text' as const }] }] },
  { type: 'tabs' as const, tabs: [{ name: 'profile', fields: [{ name: 'social', type: 'group' as const, fields: [{ name: 'handle', type: 'text' as const }] }] }] },
  // A host-added blocks field whose block holds a group.
  { name: 'sections', type: 'blocks' as const, blocks: [{ slug: 'card', fields: [{ name: 'title', type: 'text' as const }, { name: 'style', type: 'group' as const, fields: [{ name: 'color', type: 'text' as const }] }] }] },
]

let mongo: MongoMemoryReplSet
let payload: Payload
let schema: GraphQLSchema
const { stripe, calls, subs, event } = fakeStripe()
let answer: (u: Doc) => unknown = (u) => (u.role === 'manager' ? { site: { equals: u.site } } : u.role === 'admin' ? true : false)

let managerA: Doc, adminAll: Doc, memberA: Doc, memberB: Doc
let tierB: Doc, catA: Doc, catB: Doc, childB: Doc
let mA: Doc, mB: Doc

const tokens = new Map<string, string>()
async function login(user: Doc) {
  if (!tokens.has(String(user.id))) tokens.set(String(user.id), (await payload.login({ collection: 'users', data: { email: user.email, password: PASSWORD } })).token!)
  return tokens.get(String(user.id))!
}
async function send(request: Request) {
  const res = await handleEndpoints({ config: Promise.resolve(payload.config), payloadInstanceCacheKey: KEY, request } as never)
  const text = await res.text()
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Doc }
}
async function rest(method: string, path: string, user: Doc | null, body?: unknown, site?: string) {
  const headers = new Headers({ 'content-type': 'application/json', ...(site ? { 'x-site': site } : {}) })
  if (user) headers.set('Authorization', `JWT ${await login(user)}`)
  return send(new Request(`https://members.example.com/api${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }))
}
async function gql(source: string, user: Doc | null) {
  schema ??= configToSchema(payload.config).schema
  const req = (await createLocalReq({ user: user ? ({ ...user, collection: 'users' } as never) : undefined }, payload)) as PayloadRequest
  req.payloadAPI = 'GraphQL'
  return graphql({ schema, source, contextValue: { req, headers: new Headers() } })
}
const as = (u: Doc) => ({ user: { ...u, collection: 'users' } as never, overrideAccess: false as const })
const get = (collection: string, id: unknown) => payload.findByID({ collection: collection as never, id: id as string, depth: 0 }) as Promise<Doc>
const count = async (collection: string) => (await payload.count({ collection: collection as never })).totalDocs
const mk = (collection: string, data: Doc) => payload.create({ collection: collection as never, data: data as never, depth: 0 }) as Promise<Doc>
const signed = (e: Doc) => send(new Request('https://members.example.com/api/memberships/stripe-webhook', { method: 'POST', headers: { 'stripe-signature': 'good' }, body: JSON.stringify(e) }))

async function join(member: Doc, site: string, tier: Doc, sub: string) {
  const res = await rest('POST', '/memberships/checkout', member, { tier: String(tier.id), interval: 'month' }, site)
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  const id = res.body.membership as string
  subs.set(sub, { id: sub, status: 'active', customer: `cus_${sub}`, items: { data: [{ id: `si_${sub}`, current_period_end: 1_900_000_000 }] }, metadata: { membership: id } })
  await signed(event('checkout.session.completed', { mode: 'subscription', metadata: { membership: id }, subscription: sub, customer: `cus_${sub}` }))
  await signed(event('invoice.paid', { id: `in_${sub}`, subscription: sub, amount_paid: tier.monthly, currency: 'usd', created: 1_800_000_000 }))
  await payload.update({ collection: MS as never, id, data: { notes: `note ${site}` } as never })
  return get(MS, id)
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
      db: mongooseAdapter({ url: mongo.getUri(KEY), ensureIndexes: true }),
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
            // `region` exists on memberships only: a Where that names it can't run on tiers or categories.
            memberships: (c) => ({ ...c, fields: [...c.fields, SITE_FIELD, { name: 'region', type: 'text' as const }, ...NESTED] }),
          },
        }),
      ],
    }),
  })
  const models = (payload.db as unknown as { collections: Record<string, { createCollection: () => Promise<unknown>; ensureIndexes: () => Promise<unknown> }> }).collections
  for (const m of Object.values(models)) await m.createCollection().catch(() => undefined)
  for (const m of Object.values(models)) await m.ensureIndexes()
  const user = (email: string, site: string, role: string) => payload.create({ collection: 'users', data: { email, password: PASSWORD, role, site } as never }) as Promise<Doc>
  managerA = await user('manager-a@example.com', 'a', 'manager')
  adminAll = await user('admin@example.com', 'a', 'admin')
  memberA = await user('member-a@example.com', 'a', 'member')
  memberB = await user('member-b@example.com', 'b', 'member')
  const tierA = await mk(TIERS, { site: 'a', name: 'Friend', monthly: 500, stripeProduct: 'prod_a' })
  tierB = await mk(TIERS, { site: 'b', name: 'Friend', monthly: 700, stripeProduct: 'prod_b' })
  catA = await mk(CATS, { site: 'a', name: 'Parent A', stripeProduct: 'prod_cat_a' })
  catB = await mk(CATS, { site: 'b', name: 'Parent B', stripeProduct: 'prod_cat_b' })
  childB = await mk(CATS, { site: 'b', name: 'Child B', parent: catB.id })
  mA = await join(memberA, 'a', tierA, 'sub_a')
  mB = await join(memberB, 'b', tierB, 'sub_b')
}, 180_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

const answering = async (fn: (u: Doc) => unknown, body: () => Promise<void>) => {
  const was = answer
  answer = fn
  try {
    await body()
  } finally {
    answer = was
  }
}

describe('a category’s parent when a manager of one site saves, over every route', () => {
  it('refuses another site’s parent on create and update: Local API, REST and GraphQL, bulk included, with nothing written', async () => {
    const own = await mk(CATS, { site: 'a', name: 'Own child', parent: catA.id })
    const rows = await count(CATS)
    const bad = catB.id

    await expect(payload.create({ collection: CATS as never, data: { name: 'x', site: 'a', parent: bad } as never, ...as(managerA) })).rejects.toThrow(/parent category is outside/)
    await expect(payload.update({ collection: CATS as never, id: own.id, data: { parent: bad } as never, ...as(managerA) })).rejects.toThrow(/parent category is outside/)
    // Bulk, by query: the refusal is in the result, and the row is unchanged.
    const bulk = await payload.update({ collection: CATS as never, where: { site: { equals: 'a' } }, data: { parent: bad } as never, ...as(managerA) })
    expect((bulk as { docs: Doc[] }).docs).toEqual([])
    expect(((bulk as { errors: Doc[] }).errors ?? []).length).toBeGreaterThan(0)

    expect((await rest('POST', `/${CATS}`, managerA, { name: 'x', site: 'a', parent: bad })).status).toBe(403)
    expect((await rest('PATCH', `/${CATS}/${own.id}`, managerA, { parent: bad })).status).toBe(403)
    const restBulk = await rest('PATCH', `/${CATS}?where[site][equals]=a`, managerA, { parent: bad })
    expect(restBulk.body.docs ?? []).toEqual([])
    expect(restBulk.status).toBeGreaterThanOrEqual(400)

    const created = await gql(`mutation { createMembershipCategory(data: { name: "x", site: "a", parent: "${bad}" }) { id } }`, managerA)
    expect(created.errors?.[0]?.message).toMatch(/parent category is outside/)
    const updated = await gql(`mutation { updateMembershipCategory(id: "${own.id}", data: { parent: "${bad}" }) { id } }`, managerA)
    expect(updated.errors?.[0]?.message).toMatch(/parent category is outside/)

    expect(await count(CATS)).toBe(rows)
    expect(String((await get(CATS, own.id)).parent)).toBe(String(catA.id))
    await payload.delete({ collection: CATS as never, id: own.id })
  })

  it('refuses a duplicate of another site’s child, and a duplicate that moves a row to another site, with nothing written', async () => {
    const rows = await count(CATS)
    await expect(payload.duplicate({ collection: CATS as never, id: childB.id, data: { site: 'a' } as never, ...as(managerA) })).rejects.toThrow()
    await expect(payload.duplicate({ collection: CATS as never, id: childB.id, data: { site: 'b', parent: null } as never, ...as(managerA) })).rejects.toThrow()
    expect((await rest('POST', `/${CATS}/${childB.id}/duplicate`, managerA, { site: 'a' })).status).toBeGreaterThanOrEqual(403)
    expect((await rest('POST', `/${CATS}/${childB.id}/duplicate`, managerA, { site: 'b', parent: null })).status).toBeGreaterThanOrEqual(403)
    const viaGql = await gql(`mutation { duplicateMembershipCategory(id: "${childB.id}", data: { name: "Copy", site: "a" }) { id } }`, managerA)
    expect(viaGql.errors?.length).toBeGreaterThan(0)
    expect(await count(CATS)).toBe(rows)
  })

  it('never hands a manager of site A another site’s parent or its Stripe product when a row of theirs points there', async () => {
    // A row on site A that points at a site B parent can only come from server code or an old save.
    const stray = await mk(CATS, { site: 'a', name: 'Stray', parent: catB.id })
    for (const out of [
      JSON.stringify(await payload.findByID({ collection: CATS as never, id: stray.id, depth: 1, ...as(managerA) })),
      JSON.stringify((await rest('GET', `/${CATS}/${stray.id}?depth=1`, managerA)).body),
      JSON.stringify(await gql(`{ MembershipCategory(id: "${stray.id}") { parent { id stripeProduct } } }`, managerA)),
    ])
      expect(out).not.toContain('prod_cat_b')
    // And the manager can't save it again while the parent is out of scope.
    await expect(payload.update({ collection: CATS as never, id: stray.id, data: { name: 'Stray 2' } as never, ...as(managerA) })).rejects.toThrow(/parent category is outside/)
    await payload.delete({ collection: CATS as never, id: stray.id })
  })
})

describe('a manager of site A on site B’s rows, over every route', () => {
  it('reads nothing of site B’s memberships and payments (Local API, REST, GraphQL)', async () => {
    const pay = ((await payload.find({ collection: PAYS as never, where: { invoiceId: { equals: 'in_sub_b' } }, depth: 0 })).docs as Doc[])[0]!
    await expect(payload.findByID({ collection: MS as never, id: mB.id, ...as(managerA) })).rejects.toThrow()
    expect((await rest('GET', `/${MS}/${mB.id}`, managerA)).status).toBe(404)
    expect((await rest('GET', `/${PAYS}/${pay.id}`, managerA)).status).toBe(404)
    expect(JSON.stringify((await rest('GET', `/${MS}?depth=0`, managerA)).body)).not.toMatch(/note b|cus_sub_b/)
    const g = await gql(`{ Memberships { docs { id site notes stripe { customer } } } MembershipPayments { docs { id invoiceId } } }`, managerA)
    expect(JSON.stringify(g)).not.toMatch(/note b|cus_sub_b|in_sub_b/)
    const byId = await gql(`{ Membership(id: "${mB.id}") { id notes } }`, managerA)
    expect(JSON.stringify(byId)).not.toContain('note b')
  })

  it('refuses edits and deletes on site B’s rows: bulk, REST, GraphQL and Local API, and nothing changes', async () => {
    const before = [await count(MS), await count(TIERS), await count(CATS), await count(PAYS)]
    // Bulk by query across both sites: only site A rows may change.
    const bulk = await payload.update({ collection: TIERS as never, where: { name: { equals: 'Friend' } }, data: { name: 'Hijacked' } as never, ...as(managerA) }).catch(() => null)
    expect((bulk as { docs: Doc[] } | null)?.docs.map((d) => d.site) ?? []).not.toContain('b')
    expect((await get(TIERS, tierB.id)).name).toBe('Friend')
    await payload.update({ collection: TIERS as never, where: { site: { equals: 'a' } }, data: { name: 'Friend' } as never })

    await expect(payload.delete({ collection: CATS as never, where: { site: { equals: 'b' } }, ...as(managerA) })).resolves.toMatchObject({ docs: [] })
    expect((await rest('DELETE', `/${CATS}?where[site][equals]=b`, managerA)).body.docs ?? []).toEqual([])
    expect((await rest('DELETE', `/${CATS}/${catB.id}`, managerA)).status).toBeGreaterThanOrEqual(403)
    expect((await rest('PATCH', `/${CATS}/${catB.id}`, managerA, { name: 'x' })).status).toBeGreaterThanOrEqual(403)
    expect((await rest('PATCH', `/${TIERS}/${tierB.id}`, managerA, { name: 'x' })).status).toBeGreaterThanOrEqual(403)
    expect((await rest('DELETE', `/${MS}/${mB.id}`, managerA)).status).toBeGreaterThanOrEqual(403)

    const edits = [
      `mutation { updateMembershipTier(id: "${tierB.id}", data: { name: "x" }) { id } }`,
      `mutation { deleteMembershipTier(id: "${tierB.id}") { id } }`,
      `mutation { updateMembershipCategory(id: "${catB.id}", data: { name: "x" }) { id } }`,
      `mutation { deleteMembershipCategory(id: "${catB.id}") { id } }`,
      `mutation { updateMembership(id: "${mB.id}", data: { notes: "x" }) { id } }`,
      `mutation { deleteMembership(id: "${mB.id}") { id } }`,
    ]
    for (const q of edits) expect((await gql(q, managerA)).errors?.length, q).toBeGreaterThan(0)

    expect([await count(MS), await count(TIERS), await count(CATS), await count(PAYS)]).toEqual(before)
    expect([(await get(TIERS, tierB.id)).name, (await get(CATS, catB.id)).name, (await get(MS, mB.id)).notes]).toEqual(['Friend', 'Parent B', 'note b'])
  })

  it('shows site B’s Stripe product and notes to nobody on site A, on REST and GraphQL too', async () => {
    const rows = [
      JSON.stringify((await rest('GET', `/${TIERS}/${tierB.id}`, managerA)).body),
      JSON.stringify((await rest('GET', `/${CATS}?depth=0`, managerA)).body),
      JSON.stringify(await gql(`{ MembershipTiers { docs { name stripeProduct } } MembershipCategories { docs { name stripeProduct } } }`, managerA)),
    ]
    for (const r of rows) expect(r).not.toMatch(/prod_b|prod_cat_b/)
    // Their own site's value is still theirs.
    expect(JSON.stringify((await rest('GET', `/${CATS}/${catA.id}`, managerA)).body)).toContain('prod_cat_a')
  })

  it('is refused by the plugin’s endpoints on site B, from either site, with no Stripe call', async () => {
    const before = calls.length
    for (const site of ['a', 'b'])
      for (const action of ['cancel', 'change', 'portal', 'wall']) expect((await rest('POST', `/${MS}/${mB.id}/${action}`, managerA, { tier: String(tierB.id), show: false }, site)).status, `${action} from ${site}`).toBe(404)
    expect(calls.slice(before)).toEqual([])
    expect((await get(MS, mB.id)).cancelAtPeriodEnd ?? false).toBe(false)
  })
})

describe('what a host’s Where can’t get around', () => {
  const seen = async (u: Doc) => ((await payload.find({ collection: MS as never, depth: 0, pagination: false, ...as(u) })).docs as Doc[]).map((d) => d.site)

  it('refuses a like or contains with only whitespace, which would match nearly every row', () => {
    for (const op of ['like', 'contains'])
      for (const v of [' ', '   ', '\t', '\n', ' ', '　', ' ​ ']) expect(usableWhere({ site: { [op]: v } }), `${op} ${JSON.stringify(v)}`).toBe(false)
    expect(usableWhere({ site: { like: 'a' } })).toBe(true)
    expect(usableWhere({ site: { contains: ' a ' } })).toBe(true)
  })

  it('treats a whitespace-only like as no manager: nothing read, edited or deleted, on any route', async () => {
    await answering(() => ({ site: { like: ' ' } }), async () => {
      expect(await seen(managerA)).toEqual([])
      expect((await rest('PATCH', `/${MS}/${mB.id}`, managerA, { notes: 'cross' })).status).toBe(403)
      expect((await rest('PATCH', `/${MS}/${mA.id}`, managerA, { notes: 'cross' })).status).toBe(403)
      expect((await rest('PATCH', `/${TIERS}/${tierB.id}`, managerA, { name: 'x' })).status).toBe(403)
      expect((await rest('DELETE', `/${CATS}/${catB.id}`, managerA)).status).toBe(403)
      expect((await rest('POST', `/${MS}/${mB.id}/cancel`, managerA, {}, 'b')).status).toBe(404)
      expect((await gql(`mutation { updateMembership(id: "${mA.id}", data: { notes: "x" }) { id } }`, managerA)).errors?.length).toBeGreaterThan(0)
    })
    expect([(await get(MS, mA.id)).notes, (await get(MS, mB.id)).notes]).toEqual(['note a', 'note b'])
  })

  it('judges a Where on each collection it is used on: one that can’t run on tiers or categories is no there, never a 500', async () => {
    // `region` is a field of memberships only. The host's answer runs on memberships, so it passes there.
    await answering((u) => (u.role === 'manager' ? { region: { equals: 'north' } } : false), async () => {
      const t = await rest('PATCH', `/${TIERS}/${tierB.id}`, managerA, { name: 'x' })
      const c = await rest('PATCH', `/${CATS}/${catB.id}`, managerA, { name: 'x' })
      const d = await rest('DELETE', `/${CATS}/${catB.id}`, managerA)
      const created = await rest('POST', `/${TIERS}`, managerA, { name: 'Planted', site: 'b' })
      for (const r of [t, c, d, created]) {
        expect(r.status).toBeGreaterThanOrEqual(400)
        expect(r.status).toBeLessThan(500)
      }
      await expect(payload.update({ collection: TIERS as never, id: tierB.id, data: { name: 'x' } as never, ...as(managerA) })).rejects.toThrow()
      const g = await gql(`mutation { updateMembershipTier(id: "${tierB.id}", data: { name: "x" }) { id } }`, managerA)
      expect(g.errors?.length).toBeGreaterThan(0)
      // Reading tiers and categories stays public, and a manager's Stripe fields stay hidden.
      expect(JSON.stringify((await rest('GET', `/${TIERS}/${tierB.id}`, managerA)).body)).not.toContain('prod_b')
    })
    expect([(await get(TIERS, tierB.id)).name, (await get(CATS, catB.id)).name]).toEqual(['Friend', 'Parent B'])
  })
})

describe('the wall on a membership', () => {
  it('refuses a null in a nested group or a tab with a 400, and the row is unchanged', async () => {
    const before = await get(MS, mA.id)
    for (const data of [{ extra: { inner: null } }, { extra: null }, { profile: { social: null } }, { profile: null }, { extra: { inner: 'x' } }]) {
      const r = await rest('PATCH', `/${MS}/${mA.id}`, adminAll, data)
      expect(r.status, JSON.stringify(data)).toBe(400)
      await expect(payload.update({ collection: MS as never, id: mA.id, data: data as never })).rejects.toThrow()
    }
    const after = await get(MS, mA.id)
    expect(after.extra).toEqual(before.extra)
    expect(after.profile).toEqual(before.profile)
    expect(after.updatedAt).toBe(before.updatedAt)
    // An object still saves, so the refusal is only for the wrong shape.
    await payload.update({ collection: MS as never, id: mA.id, data: { extra: { inner: { label: 'ok' } }, profile: { social: { handle: 'h' } } } as never })
    const saved = await get(MS, mA.id)
    expect(saved.extra.inner.label).toBe('ok')
    expect(saved.profile.social.handle).toBe('h')
  })

  it('refuses a null or non-object group inside a host-added blocks row, handles other malformed blocks values without a 500, and a valid row saves', async () => {
    const before = await get(MS, mA.id)
    // The blocks value, the row and the group each hold null, [], 'x' and 0. Payload itself accepts or drops the first two
    // levels (status 200, or 400 for 'x'); only a bad group is the guard's refusal, with the same 400 and reason as elsewhere.
    const level = ['null', '[]', "'x'", '0']
    const values: Record<string, unknown> = { null: null, '[]': [], "'x'": 'x', '0': 0 }
    for (const k of level) {
      const r = await rest('PATCH', `/${MS}/${mA.id}`, adminAll, { sections: values[k] })
      expect(r.status, `blocks ${k}`).toBeLessThan(500)
      const row = await rest('PATCH', `/${MS}/${mA.id}`, adminAll, { sections: [values[k]] })
      expect(row.status, `row ${k}`).toBeLessThan(500)
      const data = { sections: [{ blockType: 'card', title: 'T', style: values[k] }] }
      const g = await rest('PATCH', `/${MS}/${mA.id}`, adminAll, data)
      expect(g.status, `group ${k}`).toBe(400)
      expect(JSON.stringify(g.body), `group ${k}`).toContain('style must be an object.')
      await expect(payload.update({ collection: MS as never, id: mA.id, data: data as never })).rejects.toThrow('style must be an object.')
    }
    // The refused saves wrote nothing: no title or group from them, and the other fields are as they were.
    const after = await get(MS, mA.id)
    expect(JSON.stringify(after.sections ?? [])).not.toContain('"T"')
    expect(after.notes).toBe(before.notes)
    expect(after.wall).toEqual(before.wall)
    // A valid blocks row saves, and so does a row whose group is an object.
    await payload.update({ collection: MS as never, id: mA.id, data: { sections: [{ blockType: 'card', title: 'Hi', style: { color: 'red' } }] } as never })
    const saved = await get(MS, mA.id)
    expect(saved.sections[0].style.color).toBe('red')
  })

  it('treats wall: undefined as not sent on the Local API', async () => {
    const before = await get(MS, mA.id)
    await payload.update({ collection: MS as never, id: mA.id, data: { wall: undefined, notes: 'undefined wall' } as never })
    const after = await get(MS, mA.id)
    expect(after.notes).toBe('undefined wall')
    expect(after.wall).toEqual(before.wall)
  })

  it('refuses wall: null on a PATCH from a manager, a member and the wall endpoint, cleanly, and the row is unchanged', async () => {
    const before = (await get(MS, mA.id)).wall
    for (const who of [managerA, memberA, adminAll]) {
      const r = await rest('PATCH', `/${MS}/${mA.id}`, who, { wall: null })
      expect(r.status, who.role).toBeLessThan(500)
      expect(JSON.stringify((await get(MS, mA.id)).wall)).toBe(JSON.stringify(before))
    }
    await expect(payload.update({ collection: MS as never, id: mA.id, data: { wall: null } as never, ...as(managerA) })).rejects.toThrow()
    expect((await gql(`mutation { updateMembership(id: "${mA.id}", data: { wall: null }) { id } }`, managerA)).errors?.length).toBeGreaterThan(0)
    for (const body of [{ wall: null }, null, { show: null, name: null }]) expect((await rest('POST', `/${MS}/${mA.id}/wall`, managerA, body ?? undefined, 'a')).status).toBeLessThan(500)
    expect(JSON.stringify((await get(MS, mA.id)).wall)).toBe(JSON.stringify(before))
  })
})
