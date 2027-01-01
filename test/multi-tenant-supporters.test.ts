import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { multiTenantPlugin } from '@payloadcms/plugin-multi-tenant'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, handleEndpoints, type CollectionConfig, type Payload, type PayloadRequest, type Plugin, type Where } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { membershipPlugin } from '../src/index.js'
import { fakeStripe } from './fake-stripe.js'

// Supporters aren't site staff, so they have no `tenants` rows. This pins what Payload's
// multi-tenant plugin does to them by default, and the README's setup for it. Made-up data.
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const COLLECTIONS = ['membership-tiers', 'membership-categories', 'memberships', 'membership-payments']
const PASSWORD = 'a-made-up-test-password'

/** README, "Multi-tenant setup": the site's managers, never a bare yes for them. */
const canManage = ({ req }: { req: PayloadRequest }): boolean | Where => {
  const user = req.user as Doc | null
  if (user?.role === 'admin') return true
  const ids = ((user?.tenants ?? []) as Doc[]).filter((t) => t.manager).map((t) => String(t.tenant?.id ?? t.tenant))
  return ids.length ? { tenant: { in: ids } } : false
}

/** README, "Multi-tenant setup": signed-out visitors read only the request's site. */
const bySite = (siteOf: (req: PayloadRequest) => string | null) => (c: CollectionConfig): CollectionConfig => ({
  ...c,
  access: {
    ...c.access,
    read: async (args) => {
      const base = await c.access!.read!(args)
      if (args.req.user || base === false) return base
      const site = siteOf(args.req)
      if (!site) return false
      const here: Where = { tenant: { equals: site } }
      return base === true ? here : { and: [base, here] }
    },
  },
})

async function start(key: string, documented: boolean) {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger', ip: '127.0.0.1', args: ['--nounixsocket'] } })
  const sites = new Map<string, string>()
  const siteOf = (req: PayloadRequest) => sites.get(req.headers.get('x-site') ?? '') ?? null
  const fake = fakeStripe()
  const payload: Payload = await getPayload({
    key,
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      serverURL: 'https://members.example.com',
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri(key), ensureIndexes: true }),
      admin: { user: 'users' },
      collections: [
        { slug: 'tenants', fields: [{ name: 'name', type: 'text' }] },
        { slug: 'users', auth: true, fields: [{ name: 'role', type: 'text' }] },
      ],
      plugins: [
        membershipPlugin({
          stripe: fake.stripe,
          webhookSecret: 'whsec_test',
          scopeField: 'tenant',
          scopeOf: siteOf,
          canManage,
          ...(documented ? { overrides: { tiers: bySite(siteOf), categories: bySite(siteOf) } } : {}),
        }),
        multiTenantPlugin({
          collections: Object.fromEntries(COLLECTIONS.map((slug) => [slug, documented ? { useTenantAccess: false } : {}])),
          tenantsArrayField: { rowFields: [{ name: 'manager', type: 'checkbox' }] },
          userHasAccessToAllTenants: (user) => (user as Doc).role === 'admin',
        }) as Plugin,
      ],
    }),
  })
  const models = (payload.db as unknown as { collections: Record<string, { createCollection: () => Promise<unknown>; ensureIndexes: () => Promise<unknown> }> }).collections
  for (const m of Object.values(models)) await m.createCollection().catch(() => undefined)
  for (const m of Object.values(models)) await m.ensureIndexes()

  const create = (collection: string, data: Doc) => payload.create({ collection: collection as never, data: data as never, depth: 0 }) as Promise<Doc>
  const a = String((await create('tenants', { name: 'Site A' })).id)
  const b = String((await create('tenants', { name: 'Site B' })).id)
  sites.set('a', a).set('b', b)
  const user = (email: string, data: Doc = {}) => create('users', { email, password: PASSWORD, ...data })
  const supporter = await user('supporter@example.com')
  const other = await user('other@example.com')
  const managerA = await user('manager-a@example.com', { tenants: [{ tenant: a, manager: true }] })
  const tierA = await create('membership-tiers', { tenant: a, name: 'Friend', monthly: 500 })
  const tierB = await create('membership-tiers', { tenant: b, name: 'Friend', monthly: 700 })

  const tokens = new Map<string, string>()
  async function rest(method: string, path: string, who: Doc | null, opts: { body?: unknown; site?: string } = {}) {
    const headers = new Headers({ 'content-type': 'application/json', ...(opts.site ? { 'x-site': opts.site } : {}) })
    if (who) {
      if (!tokens.has(who.email)) tokens.set(who.email, (await payload.login({ collection: 'users', data: { email: who.email, password: PASSWORD } })).token!)
      headers.set('Authorization', `JWT ${tokens.get(who.email)}`)
    }
    const request = new Request(`https://members.example.com/api${path}`, { method, headers, ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}) })
    const res = await handleEndpoints({ config: Promise.resolve(payload.config), payloadInstanceCacheKey: key, request } as never)
    const text = await res.text()
    return { status: res.status, body: (text ? JSON.parse(text) : {}) as Doc }
  }
  /** Checks out through the endpoint on a site, then has server code add the payment row. */
  async function join(who: Doc, site: string, tier: Doc) {
    const res = await rest('POST', '/memberships/checkout', who, { site, body: { tier: String(tier.id), interval: 'month' } })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const id = String(res.body.membership)
    await create('membership-payments', { tenant: site === 'a' ? a : b, membership: id, user: who.id, amount: 500, currency: 'usd', paidAt: new Date().toISOString(), invoiceId: `in_${who.email}_${site}` })
    return id
  }
  const mine = await join(supporter, 'a', tierA)
  const theirs = await join(other, 'b', tierB)
  const stop = async () => {
    await payload.destroy()
    await mongo.stop()
  }
  return { payload, rest, a, b, supporter, other, managerA, mine, theirs, tierA, tierB, stop }
}

const ids = (res: { body: Doc }) => ((res.body.docs ?? []) as Doc[]).map((d) => String(d.id)).sort()

describe('multi-tenant defaults (why the README says to change them)', () => {
  let s: Awaited<ReturnType<typeof start>>
  beforeAll(async () => void (s = await start('supporters-default', false)), 180_000)
  afterAll(async () => s?.stop())

  it('supporters can’t read their own rows or list tiers, while signed-out visitors see every site’s', async () => {
    for (const path of ['/memberships', '/membership-payments', '/membership-tiers']) expect((await s.rest('GET', path, s.supporter, { site: 'a' })).status, path).toBe(403)
    expect((await s.rest('GET', '/membership-tiers', null, { site: 'a' })).body.totalDocs).toBe(2)
  })
})

describe('the README’s multi-tenant setup', () => {
  let s: Awaited<ReturnType<typeof start>>
  beforeAll(async () => void (s = await start('supporters-documented', true)), 180_000)
  afterAll(async () => s?.stop())

  it('a supporter reads only their own membership and payment', async () => {
    expect(ids(await s.rest('GET', '/memberships', s.supporter))).toEqual([s.mine])
    expect((await s.rest('GET', '/membership-payments?depth=0', s.supporter)).body.docs.map((d: Doc) => String(d.membership))).toEqual([s.mine])
    expect((await s.rest('GET', `/memberships/${s.theirs}`, s.supporter)).status).toBe(404)
    expect((await s.rest('GET', '/memberships', null)).status).toBe(403)
    expect((await s.rest('GET', '/membership-payments', null)).status).toBe(403)
  })

  it('a site’s manager reaches only that site', async () => {
    expect(ids(await s.rest('GET', '/memberships', s.managerA))).toEqual([s.mine])
    expect((await s.rest('GET', `/memberships/${s.theirs}`, s.managerA)).status).toBe(404)
    expect((await s.rest('PATCH', `/memberships/${s.theirs}`, s.managerA, { body: { notes: 'x' } })).status).toBeGreaterThanOrEqual(403)
    expect((await s.rest('PATCH', `/membership-tiers/${s.tierB.id}`, s.managerA, { body: { name: 'x' } })).status).toBeGreaterThanOrEqual(403)
    expect((await s.rest('PATCH', `/membership-tiers/${s.tierA.id}`, s.managerA, { body: { tenant: s.b } })).status).toBeGreaterThanOrEqual(403)
    expect((await s.rest('DELETE', `/membership-tiers/${s.tierB.id}`, s.managerA)).status).toBeGreaterThanOrEqual(403)
    expect((await s.rest('POST', '/membership-tiers', s.managerA, { body: { tenant: s.b, name: 'x', monthly: 100 } })).status).toBeGreaterThanOrEqual(400)
    expect((await s.rest('POST', '/membership-tiers', s.supporter, { body: { tenant: s.a, name: 'x', monthly: 100 } })).status).toBeGreaterThanOrEqual(403)
  })

  it('signed-out visitors see the request’s site only, and nothing for an unknown one', async () => {
    expect(ids(await s.rest('GET', '/membership-tiers', null, { site: 'a' }))).toEqual([String(s.tierA.id)])
    expect((await s.rest('GET', `/membership-tiers/${s.tierB.id}`, null, { site: 'a' })).status).toBe(404)
    expect((await s.rest('GET', '/membership-tiers', null)).status).toBe(403)
    // Signed-in people read every site's tiers: filter by site in your pages.
    expect((await s.rest('GET', '/membership-tiers', s.supporter, { site: 'a' })).body.totalDocs).toBe(2)
  })
})
