import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { APIError, buildConfig, getPayload, handleEndpoints, type CollectionConfig, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { membershipPlugin } from '../src/index.js'
import { isDatabaseWriteConflict, SAME_MOMENT_MESSAGE } from '../src/guard.js'
import { fakeStripe } from './fake-stripe.js'

// Saves to one record at the same moment, through Payload's own REST routing, against a real
// (in-memory) replica set. The save the database refuses answers 409 with plain words and leaves
// nothing behind. Made-up people at example.com, a fake Stripe.
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const KEY = 'membership-same-moment'
const PASSWORD = 'a-made-up-test-password'
const MS = 'memberships'
const TIERS = 'membership-tiers'

let mongo: MongoMemoryReplSet
let payload: Payload
const { stripe, subs, event } = fakeStripe()

/** Every membership save that reached `afterChange`, by the notes it saved. A refused save must not appear. */
const saved: string[] = []
/** Every error the host's own `afterError` hook was shown. */
const hostSaw: unknown[] = []
/** Makes the next membership save by a signed-in person fail with this error. */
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
/** Pauses a save after Payload read the record inside its transaction and before it writes. */
const withPause = (c: CollectionConfig): CollectionConfig => ({
  ...c,
  hooks: {
    ...c.hooks,
    beforeValidate: [
      ...(c.hooks?.beforeValidate ?? []),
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
  },
})

const tokens = new Map<string, string>()
async function login(user: Doc) {
  if (!tokens.has(String(user.id))) tokens.set(String(user.id), (await payload.login({ collection: 'users', data: { email: user.email, password: PASSWORD } })).token!)
  return tokens.get(String(user.id))!
}
async function rest(method: string, path: string, user: Doc | null, body?: unknown) {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (user) headers.set('Authorization', `JWT ${await login(user)}`)
  const request = new Request(`https://members.example.com/api${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
  const res = await handleEndpoints({ config: Promise.resolve(payload.config), payloadInstanceCacheKey: KEY, request } as never)
  const text = await res.text()
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Doc }
}
const get = (collection: string, id: unknown) => payload.findByID({ collection: collection as never, id: id as string, depth: 0 }) as Promise<Doc>

let staff: Doc, staff2: Doc
let tier: Doc
let seq = 0
/** A made-up member with a running membership. */
async function member() {
  const n = ++seq
  const user = (await payload.create({ collection: 'users', data: { email: `member-${n}@example.com`, password: PASSWORD } as never })) as Doc
  const res = await rest('POST', `/${MS}/checkout`, user, { tier: String(tier.id), interval: 'month' })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  const id = res.body.membership as string
  const sub = `sub_same_${n}`
  subs.set(sub, { id: sub, status: 'active', customer: `cus_same_${n}`, items: { data: [{ id: `si_${sub}`, current_period_end: 1_900_000_000 }] }, metadata: { membership: id } })
  const e = event('checkout.session.completed', { mode: 'subscription', metadata: { membership: id }, subscription: sub, customer: `cus_same_${n}` })
  const request = new Request(`https://members.example.com/api/${MS}/stripe-webhook`, { method: 'POST', headers: { 'stripe-signature': 'good' }, body: JSON.stringify(e) })
  expect((await handleEndpoints({ config: Promise.resolve(payload.config), payloadInstanceCacheKey: KEY, request } as never)).status).toBe(200)
  expect(await get(MS, id)).toMatchObject({ status: 'active' })
  return { user, id }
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
      collections: [{ slug: 'users', auth: true, fields: [{ name: 'role', type: 'text' }] }],
      admin: { user: 'users' },
      plugins: [
        membershipPlugin({
          stripe,
          webhookSecret: 'whsec_test',
          canManage: ({ req }) => (req.user as Doc | null)?.role === 'staff',
          overrides: {
            tiers: withPause,
            memberships: (c) => {
              const paused = withPause(c)
              return {
                ...paused,
                hooks: {
                  ...paused.hooks,
                  beforeChange: [
                    ...(paused.hooks?.beforeChange ?? []),
                    ({ data, req }) => {
                      if (!failNext || !req.user) return data
                      const err = failNext
                      failNext = null
                      throw err
                    },
                  ],
                  afterChange: [...(paused.hooks?.afterChange ?? []), ({ doc }) => void saved.push(String((doc as Doc).notes ?? ''))],
                  afterError: [({ error }) => void hostSaw.push(error)],
                },
              }
            },
          },
        }),
      ],
    }),
  })
  // Collections and indexes exist before the first write, as on a running site.
  const models = (payload.db as unknown as { collections: Record<string, { createCollection: () => Promise<unknown>; ensureIndexes: () => Promise<unknown> }> }).collections
  for (const m of Object.values(models)) await m.createCollection().catch(() => undefined)
  for (const m of Object.values(models)) await m.ensureIndexes()
  const user = (email: string, role: string) => payload.create({ collection: 'users', data: { email, password: PASSWORD, role } as never }) as Promise<Doc>
  staff = await user('staff-one@example.com', 'staff')
  staff2 = await user('staff-two@example.com', 'staff')
  tier = (await payload.create({ collection: TIERS as never, data: { name: 'Friend', monthly: 500, stripeProduct: 'prod_friend' } as never })) as Doc
}, 180_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

describe('two saves to one record at the same moment', () => {
  it('a staff edit held while another commits answers 409 in plain words, and nothing of it is kept', async () => {
    const { id } = await member()
    const before = saved.length
    const seen = hostSaw.length
    const { atGate, release } = armPause(String(staff.id))
    const held = rest('PATCH', `/${MS}/${id}`, staff, { notes: 'Held note' })
    await atGate
    // The second edit commits while the first waits inside its transaction.
    expect((await rest('PATCH', `/${MS}/${id}`, staff2, { notes: 'Committed note' })).status).toBe(200)
    const committed = await get(MS, id)
    release()
    const r = await held
    expect(r.status, JSON.stringify(r.body)).toBe(409)
    expect(r.body).toEqual({ errors: [{ message: SAME_MOMENT_MESSAGE }] })
    // The record is exactly as the committed edit left it, updatedAt included, and the refused edit ran no afterChange.
    expect(await get(MS, id)).toEqual(committed)
    expect(committed.notes).toBe('Committed note')
    expect(saved.slice(before)).toEqual(['Committed note'])
    // The host's own afterError hook still saw the database's error.
    expect(hostSaw.slice(seen)).toHaveLength(1)
    expect(isDatabaseWriteConflict(hostSaw.at(-1))).toBe(true)
    // Sent again, the edit goes through.
    expect((await rest('PATCH', `/${MS}/${id}`, staff, { notes: 'Held note' })).status).toBe(200)
    expect((await get(MS, id)).notes).toBe('Held note')
  })

  it('a member’s wall choice held while staff save a note answers 409, and the wall is unchanged', async () => {
    const { user, id } = await member()
    const { atGate, release } = armPause('server')
    const held = rest('POST', `/${MS}/${id}/wall`, user, { show: true, name: 'Made-up Backer' })
    await atGate
    expect((await rest('PATCH', `/${MS}/${id}`, staff, { notes: 'Note during the wall save' })).status).toBe(200)
    const committed = await get(MS, id)
    release()
    const r = await held
    expect(r.status, JSON.stringify(r.body)).toBe(409)
    expect(r.body.errors[0].message).toBe(SAME_MOMENT_MESSAGE)
    expect(await get(MS, id)).toEqual(committed)
    expect(committed.wall).toMatchObject({ show: false })
    expect((await rest('POST', `/${MS}/${id}/wall`, user, { show: true, name: 'Made-up Backer' })).status).toBe(200)
    expect(await get(MS, id)).toMatchObject({ notes: 'Note during the wall save', wall: { show: true, name: 'Made-up Backer' } })
  })

  it('holds for a tier too', async () => {
    const t = (await payload.create({ collection: TIERS as never, data: { name: 'Made-up tier', monthly: 700, stripeProduct: 'prod_made_up' } as never })) as Doc
    const { atGate, release } = armPause(String(staff.id))
    const held = rest('PATCH', `/${TIERS}/${t.id}`, staff, { monthly: 900 })
    await atGate
    expect((await rest('PATCH', `/${TIERS}/${t.id}`, staff2, { monthly: 800 })).status).toBe(200)
    release()
    const r = await held
    expect(r.status, JSON.stringify(r.body)).toBe(409)
    expect(r.body.errors[0].message).toBe(SAME_MOMENT_MESSAGE)
    expect((await get(TIERS, t.id)).monthly).toBe(800)
  })

  it('ten edits at once: each answers 200 or 409, never 500, and the record ends as one of the edits that answered 200', async () => {
    const { id } = await member()
    let refused = 0
    for (let round = 0; round < 12; round++) {
      const before = saved.length
      const notes = Array.from({ length: 10 }, (_, i) => `Round ${round} note ${i}`)
      const results = await Promise.all(notes.map((n, i) => rest('PATCH', `/${MS}/${id}`, i % 2 ? staff : staff2, { notes: n })))
      const statuses = results.map((r) => r.status)
      for (const r of results) {
        expect([200, 409], `round ${round}: ${JSON.stringify(statuses)}`).toContain(r.status)
        if (r.status === 409) expect(r.body).toEqual({ errors: [{ message: SAME_MOMENT_MESSAGE }] })
      }
      const won = notes.filter((_, i) => statuses[i] === 200)
      expect(won.length, `round ${round}: ${JSON.stringify(statuses)}`).toBeGreaterThan(0)
      const stored = await get(MS, id)
      expect(won, `round ${round}`).toContain(stored.notes)
      // Only the edits that answered 200 reached afterChange, each once.
      expect(saved.slice(before).sort()).toEqual([...won].sort())
      // What staff can't change is as it was.
      expect(stored).toMatchObject({ status: 'active', kind: 'tier', amount: 500, totalPaid: 0, wall: { show: false } })
      refused += statuses.filter((s) => s === 409).length
    }
    // The overlap is real: across 120 edits the database refused some.
    expect(refused).toBeGreaterThan(0)
  })
})

describe('only the database’s own write conflict is answered this way', () => {
  it('recognizes the conflict by its code or its code name, and never by a message', () => {
    expect(isDatabaseWriteConflict({ code: 112 })).toBe(true)
    expect(isDatabaseWriteConflict({ codeName: 'WriteConflict' })).toBe(true)
    expect(isDatabaseWriteConflict(new Error('WriteConflict error: this operation conflicted with another operation'))).toBe(false)
    expect(isDatabaseWriteConflict(new Error('Write conflict during plan execution'))).toBe(false)
    expect(isDatabaseWriteConflict({ code: '112' })).toBe(false)
    expect(isDatabaseWriteConflict({ code: 11000 })).toBe(false)
    expect(isDatabaseWriteConflict({ errorLabelSet: new Set(['TransientTransactionError']) })).toBe(false)
    expect(isDatabaseWriteConflict(new Error('NoSuchTransaction'))).toBe(false)
    expect(isDatabaseWriteConflict(new Error('made-up failure'))).toBe(false)
    expect(isDatabaseWriteConflict('WriteConflict')).toBe(false)
    expect(isDatabaseWriteConflict(null)).toBe(false)
  })

  it('another failure stays a 500 with no detail, a signed-out edit 403 and a bad value 400, with nothing saved', async () => {
    const { id } = await member()
    const stored = await get(MS, id)
    failNext = new Error('Made-up database outage')
    const outage = await rest('PATCH', `/${MS}/${id}`, staff, { notes: 'Lost to the outage' })
    expect(outage.status).toBe(500)
    expect(JSON.stringify(outage.body)).not.toMatch(/outage|same moment/)
    expect((await rest('PATCH', `/${MS}/${id}`, null, { notes: 'Signed out' })).status).toBe(403)
    expect((await rest('PATCH', `/${MS}/${id}`, staff, { wall: null })).status).toBe(400)
    expect(await get(MS, id)).toEqual(stored)
  })

  it('a 400 whose message mentions WriteConflict stays a 400 with its own message', async () => {
    const { id } = await member()
    const stored = await get(MS, id)
    const message = 'Made-up refusal that mentions WriteConflict and a Write conflict during plan execution.'
    failNext = new APIError(message, 400, undefined, true)
    const r = await rest('PATCH', `/${MS}/${id}`, staff, { notes: 'Refused by the host' })
    expect(r.status, JSON.stringify(r.body)).toBe(400)
    expect(r.body.errors[0].message).toBe(message)
    expect(await get(MS, id)).toEqual(stored)
  })

  it('a bulk edit is not covered: held while a single edit commits it answers 500, and nothing of it is kept', async () => {
    const { id } = await member()
    const { atGate, release } = armPause(String(staff.id))
    const held = rest('PATCH', `/${MS}?where[id][equals]=${id}`, staff, { notes: 'Bulk note' })
    await atGate
    expect((await rest('PATCH', `/${MS}/${id}`, staff2, { notes: 'Committed note' })).status).toBe(200)
    const committed = await get(MS, id)
    release()
    const r = await held
    expect(r.status, JSON.stringify(r.body)).toBe(500)
    expect(await get(MS, id)).toEqual(committed)
  })
})
