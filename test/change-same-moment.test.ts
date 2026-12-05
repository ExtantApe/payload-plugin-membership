import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, handleEndpoints, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { CHANGE_HOLD_MS, CHANGE_IN_PROGRESS_MESSAGE, WENT_THROUGH_MESSAGE } from '../src/api.js'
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

// While true, the host's read access throws for a read of one record by id (the re-read behind the answer), and only then.
let readThrows = false
/** What that read throws, when a test wants something other than a plain error. */
let readError: (() => unknown) | null = null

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
// A membership without the time of its last save, which every webhook moves, and without the hold a
// change of plan takes and gives back.
const stored = ({ updatedAt: _, changingUntil: __, ...rest }: Doc) => rest
/** Whether a change of plan holds the membership now. */
const held = async (id: unknown) => {
  const until = (await get(id)).changingUntil
  return Boolean(until) && new Date(until).getTime() > Date.now()
}
/** Sets or clears the hold directly, as the plugin's own claim writes it. */
const setHold = (id: unknown, until: Date | null) => payload.db.updateOne({ collection: MS as never, id: id as string, data: { changingUntil: until ? until.toISOString() : null } as never, returning: false })
/** What the subscription in the fake bills now, in cents. */
const billed = (sub: string) => (subs.get(sub)!.items.data as Doc[]).map((i) => i.price?.unit_amount)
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
              access: {
                ...c.access,
                read: (args) => {
                  if (readThrows && (args as Doc).id !== undefined) throw readError ? readError() : new Error('The host read access broke')
                  return c.access!.read!(args)
                },
              },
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
      expect(stored(after)).toEqual(stored(committed))
      expect(planOf(after)).toEqual(friendPlan)
      expect(after.label).toMatch(/Friend$/)
      // The hold was there while the change ran and is given back after the clash.
      expect(committed.changingUntil).toBeTruthy()
      expect(after.changingUntil ?? null).toBeNull()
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
    expect(stored(await get(id))).toEqual(stored(committed))
    expect(await held(id)).toBe(false)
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

  /** Holds the first change inside its call to Stripe, runs `during`, then lets it go. */
  async function whileChanging(first: () => Promise<{ status: number; body: Doc }>, during: () => Promise<void>) {
    let reached!: () => void
    let release!: () => void
    const atStripe = new Promise<void>((r) => (reached = r))
    const go = new Promise<void>((r) => (release = r))
    hooks.beforeUpdate = () => (reached(), go)
    try {
      const running = first()
      await atStripe
      try {
        await during()
      } finally {
        release()
      }
      return await running
    } finally {
      hooks.beforeUpdate = undefined
    }
  }

  it('a second change while one is at Stripe answers 409 with nothing sent to Stripe, whether it is the same change or a different one', async () => {
    const pledges = [{ category: String(categories[0]!.id), amount: 700 }]
    for (const second of [{ tier: String(gold.id) }, { pledges }]) {
      const { user, id, sub } = await member()
      const first = await whileChanging(
        () => rest('POST', `/${MS}/${id}/change`, user, { tier: String(gold.id) }),
        async () => {
          expect(await held(id)).toBe(true)
          const before = await get(id)
          const sent = calls.length
          const r = await rest('POST', `/${MS}/${id}/change`, user, second)
          expect(r.status, JSON.stringify(r.body)).toBe(409)
          expect(r.body).toEqual({ error: CHANGE_IN_PROGRESS_MESSAGE })
          // Refused before Stripe: no call of any kind, and the record is as it was.
          expect(calls).toHaveLength(sent)
          expect(await get(id)).toEqual(before)
        },
      )
      expect(first.status, JSON.stringify(first.body)).toBe(200)
      expect(updates(sub)).toHaveLength(1)
      expect(updates(sub)[0]!.applied).toBe(true)
      expect(billed(sub)).toEqual([2500])
      expect(planOf(await get(id))).toEqual(goldPlan())
      expect(await held(id)).toBe(false)
      await subscriptionEvent(sub)
      expect(planOf(await get(id))).toEqual(goldPlan())
      // With the first one done, the other change goes through.
      const later = await rest('POST', `/${MS}/${id}/change`, user, { pledges })
      expect(later.status, JSON.stringify(later.body)).toBe(200)
      expect(billed(sub)).toEqual([700])
      expect(planOf(await get(id))).toEqual({ kind: 'pledge', tier: null, pledges: [[pledges[0]!.category, 700]], amount: 700 })
    }
    expect(CHANGE_IN_PROGRESS_MESSAGE).toBe('Another change to this membership is in progress. Try again in a moment.')
  })

  it('two different changes sent at the same moment give exactly one change at Stripe, and the record matches it', async () => {
    const pledges = [{ category: String(categories[1]!.id), amount: 700 }]
    const pledgePlan = { kind: 'pledge', tier: null, pledges: [[pledges[0]!.category, 700]], amount: 700 }
    const won = new Set<number>()
    for (let round = 0; round < 8; round++) {
      const { user, id, sub } = await member()
      const bodies = round % 2 ? [{ pledges }, { tier: String(gold.id) }] : [{ tier: String(gold.id) }, { pledges }]
      const results = await Promise.all(bodies.map((b) => rest('POST', `/${MS}/${id}/change`, user, b)))
      const statuses = results.map((r) => r.status)
      expect([...statuses].sort(), JSON.stringify(results.map((r) => r.body))).toEqual([200, 409])
      expect(results.find((r) => r.status === 409)!.body).toEqual({ error: CHANGE_IN_PROGRESS_MESSAGE })
      const sent = updates(sub)
      expect(sent).toHaveLength(1)
      expect(sent[0]!.applied).toBe(true)
      // Stripe bills one plan, and it is the one on the record.
      const winner = 'tier' in bodies[statuses.indexOf(200)]! ? goldPlan() : pledgePlan
      won.add(winner.amount)
      expect(billed(sub)).toEqual([winner.amount])
      expect(planOf(await get(id))).toEqual(winner)
      expect(await held(id)).toBe(false)
      await subscriptionEvent(sub)
      expect(planOf(await get(id))).toEqual(winner)
    }
    expect(won.size).toBeGreaterThan(0)
  })

  it('a cancel while a change is at Stripe answers 409 with nothing sent, and the change is not undone or undoing anything', async () => {
    const { user, id, sub } = await member()
    const first = await whileChanging(
      () => rest('POST', `/${MS}/${id}/change`, user, { tier: String(gold.id) }),
      async () => {
        const before = await get(id)
        const sent = calls.length
        const r = await rest('POST', `/${MS}/${id}/cancel`, user)
        expect(r.status, JSON.stringify(r.body)).toBe(409)
        expect(r.body).toEqual({ error: CHANGE_IN_PROGRESS_MESSAGE })
        expect(calls).toHaveLength(sent)
        expect(await get(id)).toEqual(before)
      },
    )
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    expect(updates(sub)).toHaveLength(1)
    expect(subs.get(sub)!.cancel_at_period_end).toBe(false)
    expect(await get(id)).toMatchObject({ cancelAtPeriodEnd: false, ...goldPlan() })
    expect(await held(id)).toBe(false)
    // With the change done, the cancel goes through and stays.
    expect((await rest('POST', `/${MS}/${id}/cancel`, user)).status).toBe(200)
    expect(subs.get(sub)!.cancel_at_period_end).toBe(true)
    expect((await get(id)).cancelAtPeriodEnd).toBe(true)
  })

  it('a staff cancel while a change is at Stripe is refused the same way', async () => {
    const { user, id, sub } = await member()
    const first = await whileChanging(
      () => rest('POST', `/${MS}/${id}/change`, user, { tier: String(gold.id) }),
      async () => {
        const r = await rest('POST', `/${MS}/${id}/cancel`, staff)
        expect(r.status, JSON.stringify(r.body)).toBe(409)
        expect(r.body).toEqual({ error: CHANGE_IN_PROGRESS_MESSAGE })
      },
    )
    expect(first.status).toBe(200)
    expect(subs.get(sub)!.cancel_at_period_end).toBe(false)
    expect((await get(id)).cancelAtPeriodEnd).toBe(false)
    expect(await held(id)).toBe(false)
  })

  it('a change while a cancel is at Stripe answers 409 with nothing sent, and the cancel stands', async () => {
    const { user, id, sub, friendPlan } = await member()
    const first = await whileChanging(
      () => rest('POST', `/${MS}/${id}/cancel`, user),
      async () => {
        expect(await held(id)).toBe(true)
        const before = await get(id)
        const sent = calls.length
        const r = await rest('POST', `/${MS}/${id}/change`, user, { tier: String(gold.id) })
        expect(r.status, JSON.stringify(r.body)).toBe(409)
        expect(r.body).toEqual({ error: CHANGE_IN_PROGRESS_MESSAGE })
        expect(calls).toHaveLength(sent)
        expect(await get(id)).toEqual(before)
      },
    )
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    expect(updates(sub)).toHaveLength(1)
    expect(subs.get(sub)!.cancel_at_period_end).toBe(true)
    expect(await get(id)).toMatchObject({ cancelAtPeriodEnd: true })
    expect(planOf(await get(id))).toEqual(friendPlan)
    expect(await held(id)).toBe(false)
  })

  it('a cancel and a change sent at the same moment: one wins, Stripe and the record agree, and a cancel that answered 200 is never undone', async () => {
    const outcomes = new Set<string>()
    for (let round = 0; round < 10; round++) {
      const { user, id, sub, friendPlan } = await member()
      const requests = [() => rest('POST', `/${MS}/${id}/cancel`, user), () => rest('POST', `/${MS}/${id}/change`, user, { tier: String(gold.id) })]
      if (round % 2) requests.reverse()
      const results = await Promise.all(requests.map((r) => r()))
      const [cancel, change] = round % 2 ? [results[1]!, results[0]!] : [results[0]!, results[1]!]
      expect([cancel.status, change.status].sort(), JSON.stringify(results.map((r) => r.body))).toEqual([200, 409])
      const loser = cancel.status === 409 ? cancel : change
      expect(loser.body).toEqual({ error: CHANGE_IN_PROGRESS_MESSAGE })
      expect(updates(sub)).toHaveLength(1)
      expect(await held(id)).toBe(false)
      const cancelled = cancel.status === 200
      outcomes.add(cancelled ? 'cancel' : 'change')
      expect(subs.get(sub)!.cancel_at_period_end ?? false).toBe(cancelled)
      // The cancel leaves the original item in place; the change swaps it for the 25.00 one.
      expect(billed(sub)).toEqual(cancelled ? [undefined] : [2500])
      const record = await get(id)
      expect(record.cancelAtPeriodEnd).toBe(cancelled)
      expect(planOf(record)).toEqual(cancelled ? friendPlan : goldPlan())
      // Stripe's next event leaves the record as it is.
      await subscriptionEvent(sub)
      expect(await get(id)).toMatchObject({ cancelAtPeriodEnd: cancelled })
      expect(subs.get(sub)!.cancel_at_period_end ?? false).toBe(cancelled)
    }
    expect(outcomes.size).toBeGreaterThan(0)
  })

  it('a hold still running refuses a change; one past its time doesn’t block', async () => {
    const { user, id, sub, friendPlan } = await member()
    // Held, as a change in another process would hold it.
    await setHold(id, new Date(Date.now() + CHANGE_HOLD_MS))
    const before = await get(id)
    const sent = calls.length
    const refused = await rest('POST', `/${MS}/${id}/change`, user, { tier: String(gold.id) })
    expect(refused.status, JSON.stringify(refused.body)).toBe(409)
    expect(refused.body).toEqual({ error: CHANGE_IN_PROGRESS_MESSAGE })
    expect(calls).toHaveLength(sent)
    expect(await get(id)).toEqual(before)
    expect(planOf(before)).toEqual(friendPlan)
    // The refused change didn't take the other change's hold away.
    expect(await held(id)).toBe(true)
    // Left behind by a process that stopped: once its time is up it no longer blocks.
    await setHold(id, new Date(Date.now() - 1000))
    const ok = await rest('POST', `/${MS}/${id}/change`, user, { tier: String(gold.id) })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(updates(sub)).toHaveLength(1)
    expect(planOf(await get(id))).toEqual(goldPlan())
    expect((await get(id)).changingUntil ?? null).toBeNull()
    expect(CHANGE_HOLD_MS).toBeLessThanOrEqual(5 * 60 * 1000)
  })

  it('the hold is given back when Stripe refuses the change or the choice is bad, and nobody can set it through the API', async () => {
    const { user, id, sub, friendPlan } = await member()
    hooks.beforeUpdate = () => Promise.reject(new Error('Made-up Stripe outage'))
    try {
      const failed = await rest('POST', `/${MS}/${id}/change`, user, { tier: String(gold.id) })
      expect(failed.status).toBe(500)
      expect(failed.body).toEqual({ error: 'Something went wrong.' })
    } finally {
      hooks.beforeUpdate = undefined
    }
    expect((await get(id)).changingUntil ?? null).toBeNull()
    expect(planOf(await get(id))).toEqual(friendPlan)
    const bad = await rest('POST', `/${MS}/${id}/change`, user, { tier: '0123456789abcdef01234567' })
    expect(bad.status).toBe(400)
    expect((await get(id)).changingUntil ?? null).toBeNull()
    // Staff can't set a hold, and it isn't shown.
    const until = new Date(Date.now() + CHANGE_HOLD_MS).toISOString()
    const patched = await rest('PATCH', `/${MS}/${id}`, staff, { changingUntil: until, notes: 'A note with a hold' })
    expect(patched.status).toBe(200)
    expect((await get(id)).changingUntil ?? null).toBeNull()
    expect((await get(id)).notes).toBe('A note with a hold')
    await setHold(id, new Date(Date.now() + CHANGE_HOLD_MS))
    for (const who of [staff, user]) {
      const seen = await rest('GET', `/${MS}/${id}`, who)
      expect(seen.status).toBe(200)
      expect('changingUntil' in seen.body).toBe(false)
    }
    // A staff save while it is held leaves the hold as it is.
    expect((await rest('PATCH', `/${MS}/${id}`, staff, { notes: 'Another note' })).status).toBe(200)
    expect(await held(id)).toBe(true)
    await setHold(id, null)
    expect((await rest('POST', `/${MS}/${id}/change`, user, { tier: String(gold.id) })).status).toBe(200)
    // The change Stripe refused never took effect, so this is the only one it holds.
    expect(updates(sub).filter((c) => c.applied)).toHaveLength(1)
    expect(billed(sub)).toEqual([2500])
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
    expect(stored(after)).toEqual(stored(committed))
    expect(after.cancelAtPeriodEnd).not.toBe(true)
    expect(await held(id)).toBe(false)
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
    expect(stored(await get(id))).toEqual(stored(committed))
    expect(updates(sub)).toHaveLength(1)
    expect(await held(id)).toBe(false)
  })
})

describe('an older event that arrives late', () => {
  it('doesn’t undo a cancel: the membership stays cancelling', async () => {
    const { user, id, sub } = await member()
    const older = structuredClone(subs.get(sub)!)
    expect(older.cancel_at_period_end).not.toBe(true)
    expect((await rest('POST', `/${MS}/${id}/cancel`, user)).status).toBe(200)
    const before = await get(id)
    expect(before.cancelAtPeriodEnd).toBe(true)
    for (const late of [older, { ...older, cancel_at_period_end: false }]) {
      const r = await webhook(event('customer.subscription.updated', late))
      expect([r.status, r.body.result]).toEqual([200, 'handled'])
      expect(stored(await get(id))).toEqual(stored(before))
    }
    expect(updates(sub)).toHaveLength(1)
  })

  it('takes the status and the period end Stripe holds now, whatever the event says', async () => {
    const { id, sub } = await member()
    const older = structuredClone(subs.get(sub)!)
    subs.set(sub, { ...subs.get(sub)!, status: 'past_due', cancel_at_period_end: true, items: { data: [{ id: `si_${sub}`, current_period_end: 1_950_000_000 }] } })
    const r = await webhook(event('customer.subscription.updated', { ...older, status: 'active', cancel_at_period_end: false }))
    expect(r.body.result).toBe('handled')
    expect(await get(id)).toMatchObject({ status: 'past_due', cancelAtPeriodEnd: true, currentPeriodEnd: new Date(1_950_000_000 * 1000).toISOString() })
  })

  it('an update for a subscription Stripe no longer has changes nothing', async () => {
    const { id, sub } = await member()
    const last = structuredClone(subs.get(sub)!)
    const before = await get(id)
    subs.delete(sub)
    try {
      const r = await webhook(event('customer.subscription.updated', { ...last, status: 'canceled', cancel_at_period_end: true }))
      expect([r.status, r.body.result]).toEqual([200, 'ignored'])
      expect(await get(id)).toEqual(before)
    } finally {
      subs.set(sub, last)
    }
  })
})

describe('an event for another subscription', () => {
  it('changes nothing on a membership it names: no plan, no status, no cancel', async () => {
    const { id, sub, friendPlan } = await member()
    const before = await get(id)
    const other = `sub_other_${seq}`
    const theirs = {
      id: other,
      status: 'canceled',
      cancel_at_period_end: true,
      customer: 'cus_other',
      items: { data: [{ id: `si_${other}`, current_period_end: 1_999_999_999 }] },
      metadata: { membership: id, membershipPlan: JSON.stringify({ k: 'tier', t: String(gold.id), p: [], a: 2500 }) },
    }
    subs.set(other, theirs)
    for (const type of ['customer.subscription.updated', 'customer.subscription.deleted']) {
      const r = await webhook(event(type, structuredClone(theirs)))
      expect([r.status, r.body.result], type).toEqual([200, 'ignored'])
      const after = await get(id)
      expect(after, type).toEqual(before)
      expect(planOf(after)).toEqual(friendPlan)
      expect(after.stripe.subscription).toBe(sub)
    }
    // An event with no subscription id is left alone as well.
    const r = await webhook(event('customer.subscription.updated', { status: 'canceled', metadata: theirs.metadata }))
    expect(r.body.result).toBe('ignored')
    expect(await get(id)).toEqual(before)
    // The membership's own subscription still reaches it.
    expect((await subscriptionEvent(sub)).body.result).toBe('handled')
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

describe('what change and cancel answer with', () => {
  // Top-level fields of a membership whose read access the plugin limits, from the collection's own config.
  const limited = () => {
    const fields = (payload.collections[MS as never] as { config: { flattenedFields: { name: string; access?: { read?: unknown } }[] } }).config.flattenedFields
    return fields.filter((f) => f.access?.read).map((f) => f.name)
  }

  it('reads the limited fields from the collection config, so a field added later is covered', () => {
    expect(limited()).toEqual(expect.arrayContaining(['stripe', 'notes', 'changingUntil']))
  })

  for (const action of ['cancel', 'change'] as const) {
    const send = (id: string, user: Doc) => rest('POST', `/${MS}/${id}/${action}`, user, action === 'change' ? { tier: String(gold.id) } : undefined)

    it(`${action}: a member's 200 body has none of the fields they can't read and equals their own GET`, async () => {
      const { user, id } = await member()
      expect((await rest('PATCH', `/${MS}/${id}`, staff, { notes: 'Staff only, made up' })).status).toBe(200)
      const res = await send(id, user)
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      const body = res.body.membership as Doc
      for (const name of limited()) expect(Object.keys(body), name).not.toContain(name)
      expect(JSON.stringify(body)).not.toMatch(/Staff only|cus_change|sub_change|si_sub_change/)
      expect(body.changingUntil).toBeUndefined()
      expect(body.cancelAtPeriodEnd).toBe(action === 'cancel')
      const read = await rest('GET', `/${MS}/${id}`, user)
      expect(read.status).toBe(200)
      expect(body).toEqual(read.body)
    })
  }

  for (const action of ['cancel', 'change'] as const) {
    it(`${action}: a read access that throws on the re-read still answers 200 with just the id, after Stripe and the record changed, with no hold left`, async () => {
      const { user, id, sub, friendPlan } = await member()
      const before = updates(sub).length
      const logged = vi.spyOn(payload.logger, 'error')
      readThrows = true
      let res: { status: number; body: Doc }
      try {
        res = await rest('POST', `/${MS}/${id}/${action}`, user, action === 'change' ? { tier: String(gold.id) } : undefined)
      } finally {
        readThrows = false
      }
      // Only the error's name and the membership id are logged: raw arguments, one string, no error object.
      const lines = logged.mock.calls.filter((c) => typeof c[0] === 'string' && c[0].includes('re-reading'))
      logged.mockRestore()
      expect(lines).toHaveLength(1)
      expect(lines[0]).toEqual([`Membership: re-reading ${id} for the answer failed (Error); answering with its id`])
      expect(logged.mock.calls.flat().some((a) => a instanceof Error)).toBe(false)
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      expect(res.body).toEqual({ membership: { id } })
      expect(updates(sub)).toHaveLength(before + 1)
      const after = await get(id)
      if (action === 'cancel') {
        expect(subs.get(sub)!.cancel_at_period_end).toBe(true)
        expect(after.cancelAtPeriodEnd).toBe(true)
      } else {
        expect(planOf(after)).toEqual(goldPlan())
        expect(planOf(after)).not.toEqual(friendPlan)
      }
      expect(await held(id)).toBe(false)
      expect(after.changingUntil ?? null).toBeNull()
    })
  }

  for (const action of ['cancel', 'change'] as const) {
    const run = async (error: (() => unknown) | null, breakLogger: boolean) => {
      const { user, id, sub } = await member()
      const before = updates(sub).length
      const logged = vi.spyOn(payload.logger, 'error')
      if (breakLogger) logged.mockImplementation(() => { throw new Error('The logger broke') })
      readThrows = true
      readError = error
      try {
        const res = await rest('POST', `/${MS}/${id}/${action}`, user, action === 'change' ? { tier: String(gold.id) } : undefined)
        return { res, id, changed: updates(sub).length === before + 1, calls: [...logged.mock.calls] }
      } finally {
        readThrows = false
        readError = null
        logged.mockRestore()
      }
    }

    it(`${action}: an error whose name getter throws still answers 200 with just the id, and logs the name as Error`, async () => {
      const { res, id, changed, calls } = await run(() => Object.defineProperty(new Error('made-up message'), 'name', { get: () => { throw new Error('name getter broke') } }), false)
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      expect(res.body).toEqual({ membership: { id } })
      expect(changed).toBe(true)
      expect(calls.filter((c) => String(c[0]).includes('re-reading'))).toEqual([[`Membership: re-reading ${id} for the answer failed (Error); answering with its id`]])
    })

    it(`${action}: a logger that throws still answers 200 with just the id`, async () => {
      const { res, id, changed, calls } = await run(null, true)
      expect(calls).toHaveLength(1)
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      expect(res.body).toEqual({ membership: { id } })
      expect(changed).toBe(true)
    })

    it(`${action}: an error with a very long name is logged with its first 60 characters only`, async () => {
      const long = 'N'.repeat(500)
      const { res, id, calls } = await run(() => Object.assign(new Error('made-up message'), { name: long }), false)
      expect(res.status).toBe(200)
      expect(calls.filter((c) => String(c[0]).includes('re-reading'))).toEqual([[`Membership: re-reading ${id} for the answer failed (${'N'.repeat(60)}); answering with its id`]])
    })
  }

  it('cancel: a staff caller gets what staff can read, and never the hold', async () => {
    const { id } = await member()
    expect((await rest('PATCH', `/${MS}/${id}`, staff, { notes: 'Staff only, made up' })).status).toBe(200)
    const res = await rest('POST', `/${MS}/${id}/cancel`, staff)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const body = res.body.membership as Doc
    expect(body.notes).toBe('Staff only, made up')
    expect(body.stripe?.subscription).toMatch(/^sub_change_/)
    expect(body.changingUntil).toBeUndefined()
    expect(body).toEqual((await rest('GET', `/${MS}/${id}`, staff)).body)
  })

  for (const action of ['cancel', 'change'] as const) {
    const nameLogged = async (name: string) => {
      const { user, id } = await member()
      const logged = vi.spyOn(payload.logger, 'error')
      readThrows = true
      readError = () => Object.assign(new Error('made-up message'), { name })
      try {
        const res = await rest('POST', `/${MS}/${id}/${action}`, user, action === 'change' ? { tier: String(gold.id) } : undefined)
        expect(res.status).toBe(200)
        return { id, lines: logged.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('re-reading')) }
      } finally {
        readThrows = false
        readError = null
        logged.mockRestore()
      }
    }

    it(`${action}: line breaks and escape codes in an error's name are dropped from the log line`, async () => {
      const { id, lines } = await nameLogged('Fake\r\nERROR second line \u001b[31mred\u001b[0m\u0085\u007f\u009b!')
      expect(lines).toEqual([`Membership: re-reading ${id} for the answer failed (FakeERROR second line [31mred[0m!); answering with its id`])
    })

    it(`${action}: control characters are dropped before the 60-character cut, and a name of nothing else is logged as Error`, async () => {
      const first = await nameLogged(`\n\u001b${'N'.repeat(100)}`)
      expect(first.lines).toEqual([`Membership: re-reading ${first.id} for the answer failed (${'N'.repeat(60)}); answering with its id`])
      const second = await nameLogged('\n\r\u001b\u0085')
      expect(second.lines).toEqual([`Membership: re-reading ${second.id} for the answer failed (Error); answering with its id`])
    })
  }

  it('a later change of plan turns a cancel off: the member must cancel again to stop it', async () => {
    const { user, id, sub } = await member()
    expect((await rest('POST', `/${MS}/${id}/cancel`, user)).status).toBe(200)
    expect(subs.get(sub)!.cancel_at_period_end).toBe(true)
    const changed = await rest('POST', `/${MS}/${id}/change`, user, { tier: String(gold.id) })
    expect(changed.status).toBe(200)
    expect(changed.body.membership.cancelAtPeriodEnd).toBe(false)
    expect(subs.get(sub)!.cancel_at_period_end).toBe(false)
    expect((await get(id)).cancelAtPeriodEnd).toBe(false)
    expect((await rest('POST', `/${MS}/${id}/cancel`, user)).status).toBe(200)
    expect(subs.get(sub)!.cancel_at_period_end).toBe(true)
    expect((await get(id)).cancelAtPeriodEnd).toBe(true)
  })
})

describe('a logger that throws on the paths after Stripe has changed', () => {
  // Each case runs twice, with a working logger and with one that throws, and the two answers must match.
  const choice = (action: 'cancel' | 'change') => (action === 'change' ? { tier: String(gold.id) } : undefined)

  for (const action of ['cancel', 'change'] as const) {
    const releaseFails = async (breakLogger: boolean) => {
      const { user, id, sub } = await member()
      const warned = vi.spyOn(payload.logger, 'warn')
      if (breakLogger) warned.mockImplementation(() => { throw new Error('The logger broke') })
      const original = payload.db.updateOne.bind(payload.db)
      // Only the write that gives the claim back fails.
      const write = vi.spyOn(payload.db, 'updateOne').mockImplementation(((args: Doc) => (args.data?.changingUntil === null ? Promise.reject(new Error('Made-up database outage')) : original(args as never))) as never)
      try {
        const res = await rest('POST', `/${MS}/${id}/${action}`, user, choice(action))
        const releaseLogs = warned.mock.calls.filter((c) => String(c[1]).includes('claim on the membership'))
        return { res, id, releaseLogs: releaseLogs.length, applied: updates(sub).filter((c) => c.applied).length }
      } finally {
        write.mockRestore()
        warned.mockRestore()
        await setHold(id, null)
      }
    }

    it(`${action}: a logger that throws while a failed release is logged gives the same answer as a working one, and the release was still tried`, async () => {
      const working = await releaseFails(false)
      const broken = await releaseFails(true)
      expect(working.res.status, JSON.stringify(working.res.body)).toBe(200)
      expect(working.releaseLogs).toBe(1)
      expect(broken.releaseLogs).toBe(1)
      expect(broken.res.status, JSON.stringify(broken.res.body)).toBe(working.res.status)
      expect(Object.keys(broken.res.body)).toEqual(Object.keys(working.res.body))
      expect(broken.applied).toBe(working.applied)
    })

    it(`${action}: a logger that throws while a lost save is logged gives the same 409 as a working one`, async () => {
      const run = async (breakLogger: boolean) => {
        const { user, id, sub } = await member()
        const logged = vi.spyOn(payload.logger, 'error')
        if (breakLogger) logged.mockImplementation(() => { throw new Error('The logger broke') })
        try {
          const { answer } = await clash(id, () => rest('POST', `/${MS}/${id}/${action}`, user, choice(action)), staffNote(id, 'Note during the change'))
          return { answer, called: logged.mock.calls.length, applied: updates(sub).filter((c) => c.applied).length, held: await held(id) }
        } finally {
          logged.mockRestore()
        }
      }
      const working = await run(false)
      const broken = await run(true)
      expect(working.answer.status, JSON.stringify(working.answer.body)).toBe(409)
      expect(working.answer.body).toEqual({ error: WENT_THROUGH_MESSAGE })
      expect(broken.called).toBe(1)
      expect(broken.answer).toEqual(working.answer)
      expect(broken.applied).toBe(working.applied)
      expect(broken.held).toBe(false)
    })
  }
})
