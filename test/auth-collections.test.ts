import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { handleStripeEvent, membershipPlugin, startCheckout } from '../src/index.js'
import { fakeStripe } from './fake-stripe.js'

type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

// A site with two auth collections: members in `users`, staff in `admins`. Both use text ids, so an
// account in each can carry the same id. Only `users` accounts are members; `admins` accounts reach
// memberships only through `canManage`. All names, addresses and ids are made up.
const { stripe, calls, subs, event } = fakeStripe()
let payload: Payload
let mongo: MongoMemoryReplSet

let member: Doc // users/shared-1, with a membership
let sameIdStaff: Doc // admins/shared-1, not a manager
let managedMember: Doc // users/shared-2, with a membership
let sameIdManager: Doc // admins/shared-2, a manager
let manager: Doc // admins/boss, a manager whose id matches no member
let tier: Doc
let membership: Doc
let managedMembership: Doc

const urls = { successURL: 'https://example.org/thanks', cancelURL: 'https://example.org/membership' }
const asMember = (u: Doc) => ({ ...u, collection: 'users' })
const asStaff = (u: Doc) => ({ ...u, collection: 'admins' })
const ep = (path: string) => (payload.collections['memberships' as never]!.config.endpoints as { path: string; handler: (req: never) => Promise<Response> }[]).find((e) => e.path === path)!
const hit = (path: string, user: Doc, opts: { id?: string; body?: Doc } = {}) =>
  ep(path).handler({ payload, user, routeParams: opts.id ? { id: opts.id } : {}, json: async () => opts.body ?? {}, headers: new Headers() } as never)
const stored = async (id: unknown) => (await payload.findByID({ collection: 'memberships' as never, id: String(id), depth: 0 })) as Doc
const countFor = async (userId: string) => (await payload.count({ collection: 'memberships' as never, where: { user: { equals: userId } } })).totalDocs

async function activeMembership(user: Doc, sub: string) {
  const { membership: id } = await startCheckout(payload, { user, tier: String(tier.id), interval: 'month', wall: { show: true, name: `Backer ${user.id}` }, ...urls })
  subs.set(sub, { id: sub, status: 'active', customer: `cus_${user.id}`, items: { data: [{ id: `si_${sub}`, current_period_end: 1_900_000_000 }] }, metadata: { membership: id } })
  await handleStripeEvent(payload, event('checkout.session.completed', { mode: 'subscription', metadata: { membership: id }, subscription: sub, customer: `cus_${user.id}` }))
  await handleStripeEvent(payload, event('invoice.paid', { id: `in_${sub}`, subscription: sub, amount_paid: 500, currency: 'usd', status_transitions: { paid_at: 1_800_000_000 }, lines: { data: [{ period: { end: 1_802_592_000 } }] } }))
  return stored(id)
}

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger', ip: '127.0.0.1', args: ['--nounixsocket'] } })
  payload = await getPayload({
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      serverURL: 'https://example.org',
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('membership-auth-collections'), ensureIndexes: true }),
      collections: [
        { slug: 'users', auth: true, fields: [{ name: 'id', type: 'text' }, { name: 'name', type: 'text' }] },
        { slug: 'admins', auth: true, fields: [{ name: 'id', type: 'text' }, { name: 'role', type: 'text' }] },
      ],
      admin: { user: 'admins' },
      plugins: [
        membershipPlugin({
          users: 'users',
          stripe,
          webhookSecret: 'whsec_test',
          canManage: ({ req }) => (req.user as Doc | null)?.collection === 'admins' && (req.user as Doc).role === 'manager',
        }),
      ],
    }),
  })
  const account = (collection: 'users' | 'admins', id: string, extra: Doc = {}) =>
    payload.create({ collection, data: { id, email: `${collection}-${id}@example.org`, password: 'a-long-password', ...extra } as never }) as Promise<Doc>
  member = await account('users', 'shared-1', { name: 'Member One' })
  sameIdStaff = await account('admins', 'shared-1')
  managedMember = await account('users', 'shared-2', { name: 'Member Two' })
  sameIdManager = await account('admins', 'shared-2', { role: 'manager' })
  manager = await account('admins', 'boss', { role: 'manager' })
  tier = (await payload.create({ collection: 'membership-tiers' as never, data: { name: 'Friend', monthly: 500 } as never })) as Doc
  membership = await activeMembership(member, 'sub_one')
  managedMembership = await activeMembership(managedMember, 'sub_two')
}, 120_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

describe('only accounts in the members’ collection are members', () => {
  it('the set-up gives each account in both collections the same id', () => {
    expect(String(member.id)).toBe(String(sameIdStaff.id))
    expect(String(managedMember.id)).toBe(String(sameIdManager.id))
  })

  it('the member endpoints answer 404 to an account from another collection with the member’s id', async () => {
    for (const path of ['/:id/change', '/:id/cancel', '/:id/portal', '/:id/wall']) {
      const res = await hit(path, asStaff(sameIdStaff), { id: String(membership.id), body: { tier: String(tier.id), show: true, name: 'Other' } })
      expect(res.status, path).toBe(404)
    }
    const after = await stored(membership.id)
    expect(after).toMatchObject({ status: 'active', wall: { show: true, name: 'Backer shared-1' } })
    expect(after.cancelAtPeriodEnd).not.toBe(true)
    expect(calls.some((c) => c.what === 'portal' || c.what === 'update')).toBe(false)
  })

  it('the member still opens their own billing portal', async () => {
    const res = await hit('/:id/portal', asMember(member), { id: String(membership.id) })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ url: 'https://portal.example/cus_shared-1' })
  })

  it('reads of memberships and payments give such an account nothing, and the member their own', async () => {
    for (const collection of ['memberships', 'membership-payments']) {
      const other = await payload.find({ collection: collection as never, overrideAccess: false, user: asStaff(sameIdStaff) as never })
      expect(other.totalDocs, collection).toBe(0)
      const own = await payload.find({ collection: collection as never, overrideAccess: false, user: asMember(member) as never })
      expect(own.totalDocs, collection).toBeGreaterThan(0)
      expect(own.docs.every((d: Doc) => String(typeof d.user === 'object' ? d.user.id : d.user) === String(member.id)), collection).toBe(true)
    }
  })

  it('checkout refuses an account from another collection and records nothing for it', async () => {
    const before = await countFor(String(sameIdStaff.id))
    const res = await hit('/checkout', asStaff(sameIdStaff), { body: { tier: String(tier.id), interval: 'month' } })
    expect(res.status).toBe(403)
    await expect(startCheckout(payload, { user: asStaff(sameIdStaff), tier: String(tier.id), interval: 'month', ...urls })).rejects.toMatchObject({ status: 403 })
    expect(await countFor(String(sameIdStaff.id))).toBe(before)
  })

  it('checkout still works for a new member, from the endpoint and from server code', async () => {
    const newcomer = (await payload.create({ collection: 'users', data: { id: 'newcomer', email: 'users-newcomer@example.org', password: 'a-long-password' } as never })) as Doc
    const res = await hit('/checkout', asMember(newcomer), { body: { tier: String(tier.id), interval: 'month' } })
    expect(res.status).toBe(200)
    const other = (await payload.create({ collection: 'users', data: { id: 'server-side', email: 'users-server-side@example.org', password: 'a-long-password' } as never })) as Doc
    await expect(startCheckout(payload, { user: other, tier: String(tier.id), interval: 'month', ...urls })).resolves.toMatchObject({ url: expect.any(String) })
  })

  it('a manager whose id matches a member is still only a manager on that membership', async () => {
    const id = String(managedMembership.id)
    // A manager may only hide a wall entry, and never opens the member's portal or changes the plan.
    expect((await hit('/:id/wall', asStaff(sameIdManager), { id, body: { show: true, name: 'Set by staff' } })).status).toBe(403)
    expect((await hit('/:id/portal', asStaff(sameIdManager), { id })).status).toBe(404)
    expect((await hit('/:id/change', asStaff(sameIdManager), { id, body: { tier: String(tier.id) } })).status).toBe(404)
    // The wall name is the member's alone, through the collection's own update too.
    await payload.update({ collection: 'memberships' as never, id, data: { wall: { name: 'Set by staff' }, notes: 'staff note' } as never, overrideAccess: false, user: asStaff(sameIdManager) as never })
    expect(await stored(id)).toMatchObject({ notes: 'staff note', wall: { show: true, name: 'Backer shared-2' } })
  })

  it('managers keep what canManage gives them', async () => {
    const id = String(managedMembership.id)
    const read = await payload.find({ collection: 'memberships' as never, overrideAccess: false, user: asStaff(manager) as never })
    expect(read.totalDocs).toBeGreaterThanOrEqual(2)
    const hidden = await hit('/:id/wall', asStaff(manager), { id, body: { show: false } })
    expect(hidden.status).toBe(200)
    expect(await hidden.json()).toEqual({ wall: { show: false, name: 'Backer shared-2' } })
    expect((await hit('/:id/cancel', asStaff(manager), { id })).status).toBe(200)
    expect((await stored(id)).cancelAtPeriodEnd).toBe(true)
  })
})
