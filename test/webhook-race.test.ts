import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, handleEndpoints, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { cancelMembership, membershipPlugin, startCheckout, type PaymentRecord } from '../src/index.js'
import { fakeStripe } from './fake-stripe.js'

// The same Stripe invoice webhook delivered more than once at the same moment, through Payload's
// own REST routing, against a real (in-memory) replica set. Made-up people, a fake Stripe.
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const KEY = 'membership-webhook-race'
let mongo: MongoMemoryReplSet
let payload: Payload
const { stripe, subs, event } = fakeStripe()
/** onPayment is where a site awards perks and sends its receipt email: it must run once per invoice. */
const paid: PaymentRecord[] = []
const statusChanges: string[] = []
/** Makes the next payment write fail, as a database outage would. */
let failNextPaymentWrite = false
let membershipConflict: Error | undefined
let attempts: unknown[] | undefined
/** While set, writes made with `context.holdForTest` wait here. */
let hold: Promise<void> | null = null

async function deliver(e: Doc, signature = 'good') {
  const request = new Request('https://members.example.com/api/memberships/stripe-webhook', { method: 'POST', headers: { 'stripe-signature': signature, 'content-type': 'application/json' }, body: JSON.stringify(e) })
  const res = await handleEndpoints({ config: Promise.resolve(payload.config), payloadInstanceCacheKey: KEY, request } as never)
  return { status: res.status, body: (await res.json()) as Doc }
}
const o = () => payload.config.custom!.membership as Doc
const get = (id: unknown) => payload.findByID({ collection: 'memberships' as never, id: id as string, depth: 0 }) as Promise<Doc>
const paymentsFor = async (invoiceId: string) => (await payload.count({ collection: 'membership-payments' as never, where: { invoiceId: { equals: invoiceId } } })).totalDocs

let seq = 0
/** A member awaiting checkout confirmation; Stripe's subscription starts `incomplete` until the first invoice is paid. */
async function pendingMember() {
  const n = ++seq
  const user = (await payload.create({ collection: 'users', data: { email: `racer-${n}@example.com`, password: 'a-made-up-test-password' } as never })) as Doc
  const { membership } = await startCheckout(payload, { user, tier: tierId, interval: 'month', successURL: 'https://members.example.com/', cancelURL: 'https://members.example.com/' })
  const sub = `sub_race_${n}`
  subs.set(sub, { id: sub, status: 'incomplete', customer: `cus_race_${n}`, items: { data: [{ id: `si_${sub}`, current_period_end: 1_900_000_000 }] }, metadata: { membership } })
  const checkout = event('checkout.session.completed', { mode: 'subscription', metadata: { membership }, subscription: sub, customer: `cus_race_${n}` })
  return { membership, sub, checkout }
}
async function member() {
  const { membership, sub, checkout } = await pendingMember()
  expect((await deliver(checkout)).body.result).toBe('handled')
  expect(await get(membership)).toMatchObject({ status: 'incomplete', totalPaid: 0 })
  return { membership, sub }
}
const invoice = (id: string, sub: string, periodEnd: number) =>
  event('invoice.paid', { id, subscription: sub, amount_paid: 500, currency: 'usd', status_transitions: { paid_at: 1_800_000_000 }, lines: { data: [{ period: { end: periodEnd } }] } })

const linked = new Map<string, unknown>()
let tierId: string

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger', ip: '127.0.0.1', args: ['--nounixsocket'] } })
  payload = await getPayload({
    key: KEY,
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      serverURL: 'https://members.example.com',
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('membership-webhook-race'), ensureIndexes: true }),
      collections: [{ slug: 'users', auth: true, fields: [{ name: 'name', type: 'text' }] }],
      admin: { user: 'users' },
      plugins: [
        membershipPlugin({
          stripe,
          webhookSecret: 'whsec_test',
          onPayment: ({ payment }) => void paid.push(payment),
          onStatusChange: ({ membership, previous }) => void statusChanges.push(`${membership.id}:${previous}→${membership.status}`),
          overrides: {
            // Holds a write between Payload reading the membership and saving it, when asked to.
            memberships: (c) => ({
              ...c,
              hooks: {
                ...c.hooks,
                beforeChange: [...(c.hooks?.beforeChange ?? []), ({ data, req }) => {
                  attempts?.push(req.transactionID)
                  if (membershipConflict) {
                    const error = membershipConflict
                    membershipConflict = undefined
                    throw error
                  }
                  return data
                }, async ({ data, context }) => (context.holdForTest && hold ? (await hold, data) : data)],
                afterChange: [
                  ...(c.hooks?.afterChange ?? []),
                  async ({ doc, previousDoc, req }) => {
                    if ((doc as Doc).stripe?.subscription && !(previousDoc as Doc | undefined)?.stripe?.subscription) {
                      const saved = await req.payload.findByID({ collection: 'memberships' as never, id: doc.id, depth: 0, req })
                      linked.set(String(doc.id), (saved as Doc).changingUntil)
                    }
                  },
                ],
              },
            }),
            payments: (c) => ({
              ...c,
              hooks: {
                ...c.hooks,
                beforeChange: [
                  ...(c.hooks?.beforeChange ?? []),
                  ({ data }) => {
                    if (!failNextPaymentWrite) return data
                    failNextPaymentWrite = false
                    throw new Error('Made-up database outage')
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
  tierId = String((await payload.create({ collection: 'membership-tiers' as never, data: { name: 'Friend', monthly: 500 } as never })).id)
}, 180_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

describe('the same invoice webhook arriving twice at once', () => {
  /**
   * Delivers copies at once. Exactly one is handled; each other copy is either acknowledged as a
   * repeat (200, ignored) or refused for Stripe to retry (500), never counted. A retry afterwards
   * is acknowledged and changes nothing.
   */
  async function race(copies: number) {
    const { membership, sub } = await member()
    const id = `in_race_${seq}`
    const e = invoice(id, sub, 1_802_592_000)
    const before = { paid: paid.length, changes: statusChanges.length }
    const results = await Promise.all(Array.from({ length: copies }, () => deliver(e)))
    const handled = results.filter((r) => r.status === 200 && r.body.result === 'handled')
    const others = results.filter((r) => !handled.includes(r))
    expect(handled, JSON.stringify(results)).toHaveLength(1)
    for (const r of others) expect(r.status === 200 ? r.body.result : r.status, JSON.stringify(r.body)).toMatch(/^(ignored|500)$/)
    expect((await deliver(e)).body.result).toBe('ignored') // Stripe's later retry
    const m = await get(membership)
    expect(await paymentsFor(id)).toBe(1)
    expect(m).toMatchObject({ status: 'active', totalPaid: 500, currentPeriodEnd: new Date(1_802_592_000 * 1000).toISOString() })
    expect(paid.slice(before.paid).map((p) => p.invoiceId)).toEqual([id])
    expect(statusChanges.slice(before.changes)).toEqual([`${membership}:incomplete→active`])
    return membership
  }

  it('counts one payment, one period and one onPayment for two identical signed events', async () => {
    for (let round = 0; round < 5; round++) await race(2)
  })

  it('holds with four copies at once, and the next month’s invoice still counts', async () => {
    const membership = await race(4)
    const sub = `sub_race_${seq}`
    const next = invoice(`in_race_${seq}_next`, sub, 1_805_184_000)
    const results = await Promise.all([deliver(next), deliver(next)])
    expect(results.filter((r) => r.body.result === 'handled')).toHaveLength(1)
    expect(await get(membership)).toMatchObject({ totalPaid: 1000, currentPeriodEnd: new Date(1_805_184_000 * 1000).toISOString() })
  })

  it('two different invoices paid at once both count toward totalPaid', async () => {
    for (let round = 0; round < 5; round++) {
      const { membership, sub } = await member()
      const before = paid.length
      const changes = statusChanges.length
      const e1 = event('invoice.paid', { id: `in_pair_${seq}_1`, subscription: sub, amount_paid: 500, currency: 'usd', created: 1_800_000_000 })
      const e2 = event('invoice.paid', { id: `in_pair_${seq}_2`, subscription: sub, amount_paid: 700, currency: 'usd', created: 1_800_000_001 })
      const results = await Promise.all([deliver(e1), deliver(e2)])
      expect(results.map((r) => r.body.result), JSON.stringify(results)).toEqual(['handled', 'handled'])
      expect((await get(membership)).totalPaid).toBe(1200)
      expect(paid.slice(before).map((p) => p.amount).sort()).toEqual([500, 700])
      expect(statusChanges.slice(changes)).toEqual([`${membership}:incomplete→active`])
    }
  })

  it('subscription events and staff edits saved at the same moment as invoices never write back an older total', async () => {
    const { membership, sub } = await member()
    let expected = 0
    // Subscription updates are read from Stripe as it stands, so the fake carries what these events say.
    subs.set(sub, { ...subs.get(sub)!, status: 'active' })
    for (let round = 0; round < 8; round++) {
      const invoices = [300, 400, 500].map((amount, i) => (expected += amount, deliver(event('invoice.paid', { id: `in_mixed_${seq}_${round}_${i}`, subscription: sub, amount_paid: amount, currency: 'usd', created: 1_800_000_000 + round }))))
      subs.set(sub, { ...subs.get(sub)!, cancel_at_period_end: round % 2 === 1, items: { data: [{ id: `si_${sub}`, current_period_end: 1_900_000_000 + round }] } })
      const others = [
        deliver(event('customer.subscription.updated', { id: sub, status: 'active', cancel_at_period_end: round % 2 === 1, items: { data: [{ id: `si_${sub}`, current_period_end: 1_900_000_000 + round }] } })),
        deliver(event('customer.subscription.updated', { id: sub, status: 'active', items: { data: [] } })),
        payload.update({ collection: 'memberships' as never, id: membership, data: { notes: `Staff note ${round}` } as never }).then(() => ({ status: 200, body: {} }), () => ({ status: 500, body: {} })),
      ]
      const results = await Promise.all([...invoices, ...others])
      // An invoice that loses a write conflict is retried by Stripe; the retry must count it once.
      for (const [i, r] of results.slice(0, 3).entries())
        if (r.status !== 200) expect((await deliver(event('invoice.paid', { id: `in_mixed_${seq}_${round}_${i}`, subscription: sub, amount_paid: [300, 400, 500][i], currency: 'usd', created: 1_800_000_000 + round }))).status).toBe(200)
      expect((await get(membership)).totalPaid, `round ${round}`).toBe(expected)
    }
  })

  it('a whole-document write held across an invoice (no transaction) doesn’t write back the older total', async () => {
    const { membership, sub } = await member()
    await deliver(invoice(`in_held_${seq}_1`, sub, 1_802_592_000))
    let release!: () => void
    hold = new Promise((r) => (release = r))
    try {
      // A staff edit reads the membership (totalPaid 500), then waits before saving.
      const edit = payload.update({ collection: 'memberships' as never, id: membership, data: { notes: 'held edit' } as never, context: { holdForTest: true }, disableTransaction: true })
      await new Promise((r) => setTimeout(r, 50))
      expect((await deliver(invoice(`in_held_${seq}_2`, sub, 1_805_184_000))).body.result).toBe('handled')
      release()
      await edit
    } finally {
      hold = null
    }
    expect(await get(membership)).toMatchObject({ totalPaid: 1000, notes: 'held edit' })
  })

  it('only invoice.paid changes totalPaid: API, staff and server writes leave it alone', async () => {
    const { membership, sub } = await member()
    await deliver(invoice(`in_ro_${seq}`, sub, 1_802_592_000))
    const admin = (await payload.create({ collection: 'users', data: { email: `staff-${seq}@example.com`, password: 'a-made-up-test-password' } as never })) as Doc
    o().canManage = () => true
    try {
      await payload.update({ collection: 'memberships' as never, id: membership, data: { totalPaid: 999_999, notes: 'edited' } as never, overrideAccess: false, user: { ...admin, collection: 'users' } as never })
    } finally {
      o().canManage = () => false
    }
    await payload.update({ collection: 'memberships' as never, id: membership, data: { totalPaid: 0 } as never })
    expect(await get(membership)).toMatchObject({ totalPaid: 500, notes: 'edited' })
  })

  it('a payment that fails to save for another reason is refused for Stripe to retry, not dropped', async () => {
    const { membership, sub } = await member()
    const e = invoice(`in_outage_${seq}`, sub, 1_802_592_000)
    const before = paid.length
    failNextPaymentWrite = true
    const first = await deliver(e)
    expect(first.status).toBe(500)
    expect([await paymentsFor(`in_outage_${seq}`), paid.length - before, (await get(membership)).totalPaid]).toEqual([0, 0, 0])
    expect((await deliver(e)).body.result).toBe('handled') // Stripe's retry
    expect([await paymentsFor(`in_outage_${seq}`), paid.length - before, (await get(membership)).totalPaid]).toEqual([1, 1, 500])
  })

  it('refuses an unsigned copy outright', async () => {
    const { sub } = await member()
    const e = invoice(`in_unsigned_${seq}`, sub, 1_802_592_000)
    expect((await deliver(e, 'forged')).status).toBe(400)
    expect(await paymentsFor(`in_unsigned_${seq}`)).toBe(0)
  })
})

describe('the first paid invoice and checkout', () => {
  async function expectPaid(id: string, membership: string) {
    expect(await get(membership)).toMatchObject({ status: 'active', totalPaid: 500 })
    expect(await paymentsFor(id)).toBe(1)
    expect(paid.filter((p) => p.invoiceId === id)).toHaveLength(1)
  }

  it.each(['invoice', 'checkout'])('records one payment with %s first, including redelivery', async (first) => {
    const { membership, sub, checkout } = await pendingMember()
    const id = `in_order_${seq}`
    const e = invoice(id, sub, 1_802_592_000)
    const events = first === 'invoice' ? [e, checkout] : [checkout, e]
    for (const delivery of events) expect((await deliver(delivery)).body.result).toBe('handled')
    await expectPaid(id, membership)
    expect(linked.get(membership)).toBeTruthy()
    const saved = await get(membership)
    expect(saved.changingUntil ?? null).toBeNull()
    expect(saved.stripe).toMatchObject({ subscription: sub, customer: subs.get(sub)!.customer })
    expect(saved.startedAt).toBeTruthy()
    expect((await deliver(e)).body.result).toBe('ignored')
    expect((await deliver(checkout)).body.result).toBe('handled')
    await expectPaid(id, membership)
    expect(statusChanges.filter((s) => s.startsWith(membership))).toEqual([`${membership}:pending→incomplete`, `${membership}:incomplete→active`])
    expect((await cancelMembership(payload, membership)).cancelAtPeriodEnd).toBe(true)
  })

  it('handles simultaneous deliveries and retries', async () => {
    for (let round = 0; round < 5; round++) {
      const { membership, sub, checkout } = await pendingMember()
      const id = `in_concurrent_${seq}`
      const e = invoice(id, sub, 1_802_592_000)
      const events = [checkout, e, checkout, e]
      const results = await Promise.all(events.map((entry) => deliver(entry)))
      for (const [i, result] of results.entries()) {
        if (result.status === 500) expect((await deliver(events[i]!)).status).toBe(200)
        else expect(result.status).toBe(200)
      }
      await expectPaid(id, membership)
    }
  })

  it.each(['invoice.paid', 'invoice.payment_failed', 'checkout.session.completed'])('retries a membership update conflict for %s', async (type) => {
    const { membership, sub, checkout } = await pendingMember()
    if (type === 'invoice.payment_failed') expect((await deliver(checkout)).status).toBe(200)
    const id = `in_conflict_${seq}`
    const e = type === 'invoice.paid' ? invoice(id, sub, 1_802_592_000)
      : type === 'checkout.session.completed' ? checkout : event(type, { subscription: sub })
    const before = statusChanges.length
    membershipConflict = type === 'invoice.payment_failed'
      ? new Error('wrapped', { cause: { errorLabels: ['TransientTransactionError'] } })
      : Object.assign(new Error('write conflict'), { code: 112 })
    attempts = []
    try {
      expect((await deliver(e)).body.result).toBe('handled')
      expect(attempts).toHaveLength(2)
      expect(new Set(attempts).size).toBe(2)
    } finally {
      membershipConflict = undefined
      attempts = undefined
    }
    const transitions = type === 'invoice.paid' ? ['pending→incomplete', 'incomplete→active']
      : type === 'invoice.payment_failed' ? ['incomplete→past_due'] : ['pending→incomplete']
    expect(statusChanges.slice(before)).toEqual(transitions.map((change) => `${membership}:${change}`))
    if (type === 'invoice.paid') await expectPaid(id, membership)
    else expect((await get(membership)).status).toBe(type === 'invoice.payment_failed' ? 'past_due' : 'incomplete')
  })

  it('returns 500 after persistent conflicts and allows Stripe to redeliver', async () => {
    const { membership, sub } = await member()
    const e = event('invoice.payment_failed', { subscription: sub })
    const update = vi.spyOn(payload, 'update').mockRejectedValue(Object.assign(new Error('write conflict'), { code: 112 }))
    try {
      expect((await deliver(e)).status).toBe(500)
      expect(update).toHaveBeenCalledTimes(5)
    } finally {
      update.mockRestore()
    }
    expect((await deliver(e)).body.result).toBe('handled')
    expect((await get(membership)).status).toBe('past_due')
  })

  it('credits a saved payment once after a membership write failure', async () => {
    const { membership, sub } = await member()
    const id = `in_credit_${seq}`
    const e = invoice(id, sub, 1_802_592_000)
    const changes = statusChanges.length
    const updateOne = payload.db.updateOne.bind(payload.db)
    let failCredit = true
    const update = vi.spyOn(payload.db, 'updateOne').mockImplementation(async (args) => {
      if (failCredit && args.collection === 'memberships') {
        failCredit = false
        throw new Error('Membership credit failed')
      }
      return updateOne(args)
    })
    try {
      expect((await deliver(e)).status).toBe(500)
    } finally {
      update.mockRestore()
    }
    expect(await paymentsFor(id)).toBe(1)
    expect(await get(membership)).toMatchObject({ status: 'incomplete', totalPaid: 0 })
    expect(statusChanges.slice(changes)).toEqual([])
    expect(paid.filter((p) => p.invoiceId === id)).toHaveLength(0)

    for (const result of ['handled', 'ignored']) {
      expect(await deliver(e)).toMatchObject({ status: 200, body: { result } })
      await expectPaid(id, membership)
      expect((await get(membership)).currentPeriodEnd).toBe(new Date(1_802_592_000 * 1000).toISOString())
      expect(statusChanges.slice(changes)).toEqual([`${membership}:incomplete→active`])
    }
  })

  it('finishes a payment saved before the membership could be credited', async () => {
    const { membership, sub } = await member()
    const m = await get(membership)
    const id = `in_pending_${seq}`
    await payload.create({
      collection: 'membership-payments' as never,
      data: { membership, user: m.user, invoiceId: id, amount: 500, currency: 'usd', paidAt: new Date().toISOString(), pendingApplication: true } as never,
    })
    const e = invoice(id, sub, 1_802_592_000)
    expect((await deliver(e)).body.result).toBe('handled')
    expect((await deliver(e)).body.result).toBe('ignored')
    await expectPaid(id, membership)
    expect((await get(membership)).currentPeriodEnd).toBe(new Date(1_802_592_000 * 1000).toISOString())
  })

  it('acknowledges simultaneous first invoice and checkout without redelivery', async () => {
    const { membership, sub, checkout } = await pendingMember()
    const id = `in_simultaneous_${seq}`
    const results = await Promise.all([deliver(checkout), deliver(invoice(id, sub, 1_802_592_000))])
    expect(results.map((result) => result.body.result)).toEqual(['handled', 'handled'])
    await expectPaid(id, membership)
  })

  it('retries a failed Stripe read', async () => {
    const { membership, sub } = await pendingMember()
    const id = `in_retry_${seq}`
    const e = invoice(id, sub, 1_802_592_000)
    const read = vi.spyOn(stripe.subscriptions, 'retrieve').mockRejectedValueOnce(new Error('Read failed'))
    try {
      expect((await deliver(e)).status).toBe(500)
    } finally {
      read.mockRestore()
    }
    expect(await paymentsFor(id)).toBe(0)
    expect(await get(membership)).toMatchObject({ status: 'pending', totalPaid: 0 })
    expect((await deliver(e)).body.result).toBe('handled')
    await expectPaid(id, membership)
  })

  it.each(['no metadata', 'unknown', 'malformed', 'different subscription'])('ignores %s', async (kind) => {
    const { membership, sub, checkout } = await pendingMember()
    if (kind === 'different subscription') expect((await deliver(checkout)).body.result).toBe('handled')
    const foreign = `sub_foreign_${seq}`
    const metadata = kind === 'no metadata' ? undefined : { membership: kind === 'unknown' ? 'aaaaaaaaaaaaaaaaaaaaaaaa' : kind === 'malformed' ? 'invalid-id' : membership }
    subs.set(foreign, { ...subs.get(sub), id: foreign, metadata })
    const before = await get(membership)
    const id = `in_foreign_${seq}`
    expect(await deliver(invoice(id, foreign, 1_802_592_000))).toMatchObject({ status: 200, body: { result: 'ignored' } })
    expect(await get(membership)).toEqual(before)
    expect(await paymentsFor(id)).toBe(0)
    expect(paid.filter((p) => p.invoiceId === id)).toHaveLength(0)
  })

  it('a delayed checkout cannot save its old subscription status over a paid invoice', async () => {
    const { membership, sub, checkout } = await pendingMember()
    const id = `in_delayed_${seq}`
    let entered!: () => void
    let release!: () => void
    const enteredRead = new Promise<void>((resolve) => { entered = resolve })
    const holdRead = new Promise<void>((resolve) => { release = resolve })
    const retrieve = stripe.subscriptions.retrieve
    const read = vi.spyOn(stripe.subscriptions, 'retrieve').mockImplementationOnce(async (id) => {
      const snapshot = await retrieve(id)
      entered()
      await holdRead
      return snapshot
    })
    const delayed = deliver(checkout)
    try {
      await enteredRead
      subs.set(sub, { ...subs.get(sub), status: 'active' })
      expect((await deliver(invoice(id, sub, 1_802_592_000))).body.result).toBe('handled')
    } finally {
      release()
      read.mockRestore()
    }
    expect((await delayed).body.result).toBe('handled')
    await expectPaid(id, membership)
    expect(statusChanges.filter((s) => s.startsWith(membership))).toEqual([`${membership}:pending→active`])
  })
})
