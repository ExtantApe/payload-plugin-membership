import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, handleEndpoints, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { WENT_THROUGH_MESSAGE } from '../src/api.js'
import { membershipPlugin } from '../src/index.js'
import { fakeStripe } from './fake-stripe.js'

// A change of plan or a cancel whose own save meets another save to the same membership at the same
// moment, after Stripe has taken the change. Payload's own REST routing, a real (in-memory) replica
// set, a fake Stripe that honors idempotency keys. Made-up people at example.com.
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const KEY = 'membership-change-same-moment'
const PASSWORD = 'a-made-up-test-password'
const MS = 'memberships'

let mongo: MongoMemoryReplSet
let payload: Payload
const { stripe, calls, subs, event, hooks } = fakeStripe()

/** Makes the next membership save by server code fail with this error. */
let failNext: Error | null = null

/** One pause, for the next save in a transaction by `who` (a user id, or `server` for a save with no user). */
let gate: { who: string; reached: () => void; release: Promise<void> } | null = null
function armPause(who: string) {
  let reached!: () => void
  let release!: () => void
  const atGate = new Promise<void>((r) => (reached = r))
  gate = { who, reached, release: new Promise<void>((r) => (release = r)) }
  return { atGate, release: () => release() }
}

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
async function rest(method: string, path: string, user: Doc | null, body?: unknown) {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (user) headers.set('Authorization', `JWT ${await login(user)}`)
  return send(new Request(`https://members.example.com/api${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }))
}
const webhook = (e: Doc) => send(new Request(`https://members.example.com/api/${MS}/stripe-webhook`, { method: 'POST', headers: { 'stripe-signature': 'good' }, body: JSON.stringify(e) }))
/** Stripe's subscription event, carrying the subscription as the fake holds it now. */
const subscriptionEvent = (sub: string) => webhook(event('customer.subscription.updated', structuredClone(subs.get(sub)!)))
const get = (id: unknown) => payload.findByID({ collection: MS as never, id: id as string, depth: 0 }) as Promise<Doc>
/** The part of a membership a change of plan sets. */
const planOf = (m: Doc) => ({ kind: m.kind, tier: m.tier ?? null, pledges: (m.pledges ?? []).map((p: Doc) => [String(p.category), p.amount]), amount: m.amount })
// A membership without the time of its last save, which every webhook moves.
const stored = ({ updatedAt: _, ...rest }: Doc) => rest
const updates = (sub: string) => calls.filter((c) => c.what === 'update' && c.params.id === sub)

let staff: Doc
let friend: Doc, gold: Doc
let categories: Doc[]
let seq = 0
/** A made-up member with a running Friend membership. */
async function member() {
  const n = ++seq
  const user = (await payload.create({ collection: 'users', data: { email: `changer-${n}@example.com`, name: `Changer ${n}`, password: PASSWORD } as never })) as Doc
  const res = await rest('POST', `/${MS}/checkout`, user, { tier: String(friend.id), interval: 'month' })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  const id = res.body.membership as string
  const sub = `sub_change_${n}`
  subs.set(sub, { id: sub, status: 'active', customer: `cus_change_${n}`, items: { data: [{ id: `si_${sub}`, current_period_end: 1_900_000_000 }] }, metadata: { membership: id } })
  expect((await webhook(event('checkout.session.completed', { mode: 'subscription', metadata: { membership: id }, subscription: sub, customer: `cus_change_${n}` }))).status).toBe(200)
  const m = await get(id)
  expect(m).toMatchObject({ status: 'active', kind: 'tier', amount: 500 })
  return { user, id, sub, friendPlan: planOf(m) }
}
const goldPlan = () => ({ kind: 'tier', tier: String(gold.id), pledges: [], amount: 2500 })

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
      collections: [{ slug: 'users', auth: true, fields: [{ name: 'name', type: 'text' }, { name: 'role', type: 'text' }] }],
      admin: { user: 'users' },
      plugins: [
        membershipPlugin({
          stripe,
          webhookSecret: 'whsec_test',
          canManage: ({ req }) => (req.user as Doc | null)?.role === 'staff',
          overrides: {
            memberships: (c) => ({
              ...c,
              hooks: {
                ...c.hooks,
                beforeValidate: [
                  ...(c.hooks?.beforeValidate ?? []),
                  // Pauses a save after Payload read the record inside its transaction and before it writes.
                  async ({ data, req }) => {
                    const g = gate
                    if (g && req.transactionID && (req.user ? String(req.user.id) : 'server') === g.who) {
                      gate = null
                      g.reached()
                      await g.release
                    }
                    return data
                  },
                ],
                beforeChange: [
                  ...(c.hooks?.beforeChange ?? []),
                  ({ data, req }) => {
                    if (!failNext || req.user) return data
                    const err = failNext
                    failNext = null
                    throw err
                  },
                ],
              },
            }),
          },
        }),
      ],
    }),
  })
  // Collections and indexes exist before the first write, as on a running site.
  const models = (payload.db as unknown as { collections: Record<string, { createCollection: () => Promise<unknown>; ensureIndexes: () => Promise<unknown> }> }).collections
  for (const m of Object.values(models)) await m.createCollection().catch(() => undefined)
  for (const m of Object.values(models)) await m.ensureIndexes()
  staff = (await payload.create({ collection: 'users', data: { email: 'staff-change@example.com', password: PASSWORD, role: 'staff' } as never })) as Doc
  friend = (await payload.create({ collection: 'membership-tiers' as never, data: { name: 'Friend', monthly: 500, stripeProduct: 'prod_friend' } as never })) as Doc
  gold = (await payload.create({ collection: 'membership-tiers' as never, data: { name: 'Gold', monthly: 2500, stripeProduct: 'prod_gold' } as never })) as Doc
  categories = []
  for (let i = 0; i < 20; i++) categories.push((await payload.create({ collection: 'membership-categories' as never, data: { name: `Made-up cause ${String(i).padStart(2, '0')}`, stripeProduct: `prod_cause_${i}` } as never })) as Doc)
}, 180_000)

afterAll(async () => {
  hooks.beforeUpdate = undefined
  await payload?.destroy()
  await mongo?.stop()
})

/**
 * Sends `request` and holds its save inside its transaction, runs `during` so another save commits,
 * then lets the held save go. Returns the held request's answer and the record as `during` left it.
 */
async function clash(id: string, request: () => Promise<{ status: number; body: Doc }>, during: () => Promise<unknown>) {
  const { atGate, release } = armPause('server')
  const held = request()
  await atGate
  await during()
  const committed = await get(id)
  release()
  return { answer: await held, committed }
}
const staffNote = (id: string, notes: string) => async () => expect((await rest('PATCH', `/${MS}/${id}`, staff, { notes })).status).toBe(200)

describe('a change of plan whose save meets another save at the same moment', () => {
  it('answers 409 saying Stripe took it, charges once, keeps the old plan whole, and the webhook then brings the new plan in', async () => {
    const { user, id, sub, friendPlan } = await member()
    const logged = vi.spyOn(payload.logger, 'error')
    try {
      const { answer, committed } = await clash(id, () => rest('POST', `/${MS}/${id}/change`, user, { tier: String(gold.id) }), staffNote(id, 'Note during the change'))
      expect(answer.status, JSON.stringify(answer.body)).toBe(409)
      expect(answer.body).toEqual({ error: WENT_THROUGH_MESSAGE })
      expect(WENT_THROUGH_MESSAGE).toBe('Your change went through with Stripe. Your membership will update shortly.')
      // Stripe was changed once, with the plan in the same call.
      expect(updates(sub)).toHaveLength(1)
      expect(updates(sub)[0]).toMatchObject({ applied: true, key: expect.stringMatching(/^membership-change-[0-9a-f]{64}$/) })
      expect(JSON.parse(subs.get(sub)!.metadata.membershipPlan)).toEqual({ k: 'tier', t: String(gold.id), p: [], a: 2500 })
      expect(subs.get(sub)!.metadata.membership).toBe(id)
      // Nothing of the refused save is stored: the record is exactly as the other save left it, on the old plan.
      const after = await get(id)
      expect(after).toEqual(committed)
      expect(planOf(after)).toEqual(friendPlan)
      expect(after.label).toMatch(/Friend$/)
      // The clash is logged at error with the membership's id.
      expect(logged.mock.calls.some(([first]) => (first as Doc)?.membership === id && Boolean((first as Doc).err))).toBe(true)
    } finally {
      logged.mockRestore()
    }
    // Stripe's event brings the plan in, with the label, and keeps the other save.
    expect((await subscriptionEvent(sub)).body.result).toBe('handled')
    const synced = await get(id)
    expect(planOf(synced)).toEqual(goldPlan())
    expect(synced).toMatchObject({ label: `Changer ${seq} · Gold`, notes: 'Note during the change', status: 'active', cancelAtPeriodEnd: false, totalPaid: 0 })
    // Delivered again, it changes nothing, and Stripe was never called a second time.
    await subscriptionEvent(sub)
    expect(stored(await get(id))).toEqual(stored(synced))
    expect(updates(sub)).toHaveLength(1)
  })

  it('holds when the webhook arrives before the clash: the webhook’s plan stands and the change answers 409', async () => {
    const { user, id, sub } = await member()
    const { answer, committed } = await clash(id, () => rest('POST', `/${MS}/${id}/change`, user, { tier: String(gold.id) }), async () => expect((await subscriptionEvent(sub)).body.result).toBe('handled'))
    expect(planOf(committed)).toEqual(goldPlan())
    expect(answer.status, JSON.stringify(answer.body)).toBe(409)
    expect(answer.body).toEqual({ error: WENT_THROUGH_MESSAGE })
    expect(await get(id)).toEqual(committed)
    expect(updates(sub)).toHaveLength(1)
    // The event again, after the clash, leaves it as it is.
    await subscriptionEvent(sub)
    expect(stored(await get(id))).toEqual(stored(committed))
  })

  it('a pledge to 20 categories survives the clash: the plan spans several metadata values and comes back whole', async () => {
    const { user, id, sub } = await member()
    const pledges = categories.map((c, i) => ({ category: String(c.id), amount: 100 + i }))
    const { answer } = await clash(id, () => rest('POST', `/${MS}/${id}/change`, user, { pledges }), staffNote(id, 'Note during the pledge'))
    expect(answer.status, JSON.stringify(answer.body)).toBe(409)
    const pieces = Object.keys(subs.get(sub)!.metadata).filter((k) => k.startsWith('membershipPlan'))
    expect(pieces.length).toBeGreaterThan(1)
    for (const k of pieces) expect(subs.get(sub)!.metadata[k].length).toBeLessThanOrEqual(500)
    await subscriptionEvent(sub)
    const total = pledges.reduce((sum, p) => sum + p.amount, 0)
    expect(planOf(await get(id))).toEqual({ kind: 'pledge', tier: null, pledges: pledges.map((p) => [p.category, p.amount]), amount: total })
    // Back to a tier with no clash: the longer plan's extra values are cleared from Stripe.
    const back = await rest('POST', `/${MS}/${id}/change`, user, { tier: String(gold.id) })
    expect(back.status, JSON.stringify(back.body)).toBe(200)
    expect(Object.keys(subs.get(sub)!.metadata).filter((k) => k.startsWith('membershipPlan'))).toEqual(['membershipPlan'])
    await subscriptionEvent(sub)
    expect(planOf(await get(id))).toEqual(goldPlan())
  })

  it('the same change sent twice at once is one change to Stripe, and each answer is 200 or 409', async () => {
    for (let round = 0; round < 4; round++) {
      const { user, id, sub } = await member()
      // Both requests read the subscription before either changes it.
      let waiting = 0
      let open!: () => void
      const both = new Promise<void>((r) => (open = r))
      hooks.beforeUpdate = () => (++waiting === 2 && open(), both)
      let results
      try {
        results = await Promise.all([0, 1].map(() => rest('POST', `/${MS}/${id}/change`, user, { tier: String(gold.id) })))
      } finally {
        hooks.beforeUpdate = undefined
      }
      const statuses = results.map((r) => r.status)
      for (const r of results) {
        expect([200, 409], JSON.stringify(statuses)).toContain(r.status)
        if (r.status === 409) expect(r.body).toEqual({ error: WENT_THROUGH_MESSAGE })
      }
      expect(statuses).toContain(200)
      const sent = updates(sub)
      expect(sent).toHaveLength(2)
      expect(sent[0]!.key).toBe(sent[1]!.key)
      expect(sent.map((c) => c.applied)).toEqual([true, false])
      expect(subs.get(sub)!.items.data).toHaveLength(1)
      expect(planOf(await get(id))).toEqual(goldPlan())
      await subscriptionEvent(sub)
      expect(planOf(await get(id))).toEqual(goldPlan())
    }
  })

  it('a different change, another membership or new subscription items each get their own idempotency key', async () => {
    const a = await member()
    const b = await member()
    expect((await rest('POST', `/${MS}/${a.id}/change`, a.user, { tier: String(gold.id) })).status).toBe(200)
    expect((await rest('POST', `/${MS}/${b.id}/change`, b.user, { tier: String(gold.id) })).status).toBe(200)
    expect((await rest('POST', `/${MS}/${a.id}/change`, a.user, { tier: String(friend.id) })).status).toBe(200)
    // The first change again, now against the items the earlier changes left.
    expect((await rest('POST', `/${MS}/${a.id}/change`, a.user, { tier: String(gold.id) })).status).toBe(200)
    const keys = [...updates(a.sub), ...updates(b.sub)].map((c) => c.key)
    expect(keys).toHaveLength(4)
    expect(new Set(keys).size).toBe(4)
    expect([...updates(a.sub), ...updates(b.sub)].every((c) => c.applied)).toBe(true)
  })

  it('another failure of the save stays a 500 with no detail, and the webhook still brings the plan in', async () => {
    const { user, id, sub, friendPlan } = await member()
    failNext = new Error('Made-up database outage')
    const r = await rest('POST', `/${MS}/${id}/change`, user, { tier: String(gold.id) })
    expect(r.status).toBe(500)
    expect(r.body).toEqual({ error: 'Something went wrong.' })
    expect(planOf(await get(id))).toEqual(friendPlan)
    expect(updates(sub)).toHaveLength(1)
    await subscriptionEvent(sub)
    expect(planOf(await get(id))).toEqual(goldPlan())
  })
})

describe('a cancel whose save meets another save at the same moment', () => {
  it('answers 409 saying Stripe took it, with no idempotency key, and the webhook then marks the membership', async () => {
    const { user, id, sub, friendPlan } = await member()
    const { answer, committed } = await clash(id, () => rest('POST', `/${MS}/${id}/cancel`, user), staffNote(id, 'Note during the cancel'))
    expect(answer.status, JSON.stringify(answer.body)).toBe(409)
    expect(answer.body).toEqual({ error: WENT_THROUGH_MESSAGE })
    expect(updates(sub)).toHaveLength(1)
    expect(updates(sub)[0]!.params).toEqual({ id: sub, cancel_at_period_end: true })
    expect(updates(sub)[0]!.key).toBeUndefined()
    expect(subs.get(sub)!.cancel_at_period_end).toBe(true)
    const after = await get(id)
    expect(after).toEqual(committed)
    expect(after.cancelAtPeriodEnd).not.toBe(true)
    await subscriptionEvent(sub)
    const synced = await get(id)
    expect(synced).toMatchObject({ cancelAtPeriodEnd: true, status: 'active', notes: 'Note during the cancel' })
    expect(planOf(synced)).toEqual(friendPlan)
    // Sent again with no clash, the cancel answers 200 and nothing else changes.
    expect((await rest('POST', `/${MS}/${id}/cancel`, user)).status).toBe(200)
    expect(await get(id)).toMatchObject({ cancelAtPeriodEnd: true, status: 'active' })
  })

  it('holds when the webhook arrives before the clash', async () => {
    const { user, id, sub } = await member()
    const { answer, committed } = await clash(id, () => rest('POST', `/${MS}/${id}/cancel`, user), () => subscriptionEvent(sub))
    expect(committed.cancelAtPeriodEnd).toBe(true)
    expect(answer.status, JSON.stringify(answer.body)).toBe(409)
    expect(await get(id)).toEqual(committed)
    expect(updates(sub)).toHaveLength(1)
  })
})

describe('what the webhook takes from the subscription', () => {
  it('reads the plan Stripe holds now, so an older event arriving late doesn’t bring an older plan back', async () => {
    const { user, id, sub, friendPlan } = await member()
    expect((await rest('POST', `/${MS}/${id}/change`, user, { tier: String(gold.id) })).status).toBe(200)
    const older = structuredClone(subs.get(sub)!)
    expect((await rest('POST', `/${MS}/${id}/change`, user, { tier: String(friend.id) })).status).toBe(200)
    const before = await get(id)
    expect((await webhook(event('customer.subscription.updated', older))).body.result).toBe('handled')
    expect(planOf(await get(id))).toEqual(friendPlan)
    expect((await get(id)).label).toBe(before.label)
  })

  it('leaves the plan alone when the subscription’s plan isn’t one the plugin wrote or names something that is gone, and still takes the status', async () => {
    const { id, sub, friendPlan } = await member()
    const gone = '0123456789abcdef01234567'
    const bad: (string | Doc)[] = [
      'not json',
      '[]',
      { k: 'tier', t: gone, p: [], a: 2500 }, // a tier that doesn't exist
      { k: 'tier', t: String(gold.id), p: [], a: 0 },
      { k: 'tier', t: String(gold.id), p: [], a: 25.5 },
      { k: 'tier', t: String(gold.id), p: [], a: '2500' },
      { k: 'tier', t: String(gold.id), p: [[String(categories[0]!.id), 100]], a: 2500 },
      { k: 'gift', t: String(gold.id), p: [], a: 2500 },
      { k: 'pledge', t: null, p: [], a: 100 },
      { k: 'pledge', t: null, p: [[String(categories[0]!.id), 100]], a: 999 }, // the amounts don't add up
      { k: 'pledge', t: null, p: [[String(categories[0]!.id), -100]], a: -100 },
      { k: 'pledge', t: null, p: [[String(categories[0]!.id), 100], [String(categories[0]!.id), 100]], a: 200 },
      { k: 'pledge', t: null, p: [[gone, 100]], a: 100 }, // a category that doesn't exist
      { k: 'pledge', t: String(gold.id), p: [[String(categories[0]!.id), 100]], a: 100 },
    ]
    for (const [i, plan] of bad.entries()) {
      subs.set(sub, { ...subs.get(sub)!, status: i % 2 ? 'active' : 'past_due', metadata: { membership: id, membershipPlan: typeof plan === 'string' ? plan : JSON.stringify(plan) } })
      const r = await subscriptionEvent(sub)
      expect([r.status, r.body.result], JSON.stringify(plan)).toEqual([200, 'handled'])
      const m = await get(id)
      expect(planOf(m), JSON.stringify(plan)).toEqual(friendPlan)
      expect(m.status).toBe(i % 2 ? 'active' : 'past_due')
      expect(m.label).toMatch(/Friend$/)
    }
    expect(updates(sub)).toHaveLength(0)
  })

  it('a subscription with no plan in its metadata changes no plan', async () => {
    const { id, sub, friendPlan } = await member()
    await subscriptionEvent(sub)
    expect(planOf(await get(id))).toEqual(friendPlan)
  })
})
