import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { sqliteAdapter } from '@payloadcms/db-sqlite'
import { buildConfig, getPayload, handleEndpoints, type Payload } from 'payload'
import { afterAll, beforeAll, expect, it } from 'vitest'

import { membershipPlugin } from '../src/index.js'
import { fakeStripe } from './fake-stripe.js'

const key = 'membership-webhook-race-sqlite'
const { stripe, event, subs } = fakeStripe()
const payments: string[] = []
const transitions: string[] = []
let directory: string
let payload: Payload

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), key + '-'))
  const file = join(directory, 'members.db')
  payload = await getPayload({
    key,
    config: await buildConfig({
      secret: 'made-up-sqlite-test-secret',
      serverURL: 'https://members.example.com',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: sqliteAdapter({ client: { url: pathToFileURL(file).href }, push: true }),
      collections: [{ slug: 'users', auth: true, fields: [] }],
      plugins: [membershipPlugin({
        stripe,
        webhookSecret: 'whsec_test',
        onPayment: ({ payment }) => void payments.push(payment.invoiceId),
        onStatusChange: ({ membership, previous }) => void transitions.push(`${membership.id}:${previous}→${membership.status}`),
      })],
    }),
  })

  const schema = new DatabaseSync(file, { readOnly: true })
  try {
    expect(schema.prepare(`
      SELECT i.name FROM pragma_index_list('membership_payments') AS i
      JOIN pragma_index_info(i.name) AS c
      WHERE i."unique" = 1 AND i.partial = 0
      GROUP BY i.name HAVING count(*) = 1 AND min(c.name) = 'invoice_id'
    `).all().length).toBeGreaterThan(0)
  } finally {
    schema.close()
  }
})

afterAll(async () => {
  try {
    await payload?.destroy()
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true })
  }
})

async function pendingMember(subscription: string) {
  const user = await payload.create({ collection: 'users', data: { email: `${subscription}@example.com`, password: 'made-up-password' } as never })
  const member = await payload.create({
    collection: 'memberships',
    data: { user: user.id, kind: 'pledge', interval: 'month', amount: 500, currency: 'usd', stripe: { subscription } } as never,
  })
  expect(member).toMatchObject({ status: 'pending', totalPaid: 0 })
  return { membership: member.id, user: user.id, subscription }
}

const invoice = (id: string, subscription: string, amount = 500) =>
  event('invoice.paid', { id, subscription, amount_paid: amount, currency: 'usd', created: 1_800_000_000 })

async function deliver(e: ReturnType<typeof invoice>) {
  const request = new Request('https://members.example.com/api/memberships/stripe-webhook', {
    method: 'POST',
    headers: { 'stripe-signature': 'good', 'content-type': 'application/json' },
    body: JSON.stringify(e),
  })
  const res = await handleEndpoints({ config: Promise.resolve(payload.config), payloadInstanceCacheKey: key, request } as never)
  const body = await res.json() as { result?: string }
  return res.status === 200 ? body.result : res.status
}

const getMember = (id: string | number) => payload.findByID({ collection: 'memberships', id, depth: 0 })

async function race(member: Awaited<ReturnType<typeof pendingMember>>, invoiceId: string) {
  const e = invoice(invoiceId, member.subscription)
  const results = await Promise.all([deliver(e), deliver(e)])
  expect(results.filter(result => result === 'handled'), JSON.stringify(results)).toHaveLength(1)
  expect(results.every(result => result === 'handled' || result === 'ignored' || result === 500)).toBe(true)
  expect(await deliver(e)).toBe('ignored')

  const rows = await payload.find({ collection: 'membership-payments' as never, where: { invoiceId: { equals: invoiceId } }, depth: 0 })
  expect(rows.totalDocs).toBe(1)
  expect(rows.docs[0]).toMatchObject({ pendingApplication: false })
  expect(await getMember(member.membership)).toMatchObject({ status: 'active', totalPaid: 500 })
  expect(payments.filter(id => id === invoiceId)).toHaveLength(1)
  expect(transitions.filter(change => change.startsWith(`${member.membership}:`))).toEqual([`${member.membership}:pending→active`])
}

it('credits only one of two simultaneous copies of a signed invoice on SQLite', async () => {
  for (let round = 0; round < 5; round++) {
    await race(await pendingMember(`sub_race_${round}`), `in_race_${round}`)
  }
})

it('credits an already recorded pending payment once across simultaneous redeliveries', async () => {
  const member = await pendingMember('sub_recovery')
  const invoiceId = 'in_recovery'
  // The durable state after the payment insert succeeds but before the membership is credited.
  const row = await payload.create({
    collection: 'membership-payments' as never,
    data: { membership: member.membership, user: member.user, amount: 500, currency: 'usd', paidAt: new Date().toISOString(), invoiceId, pendingApplication: true } as never,
  })
  expect(row).toMatchObject({ pendingApplication: true })
  expect(await getMember(member.membership)).toMatchObject({ totalPaid: 0 })
  await race(member, invoiceId)
})

it('credits both different invoices paid simultaneously for one SQLite member', async () => {
  const { membership, subscription } = await pendingMember('sub_pair')
  const results = await Promise.all([deliver(invoice('in_pair_a', subscription)), deliver(invoice('in_pair_b', subscription, 700))])
  expect(results).toEqual(['handled', 'handled'])
  expect(await getMember(membership)).toMatchObject({ status: 'active', totalPaid: 1200 })
})

it('keeps numeric pledge relationships from checkout through the first paid invoice', async () => {
  const account = { email: 'pledge@example.com', password: 'made-up-password' }
  const user = await payload.create({ collection: 'users', data: account })
  const { token } = await payload.login({ collection: 'users', data: account })
  const category = await payload.create({ collection: 'membership-categories', data: { name: 'Conservation', minimum: 100 } })
  expect(typeof category.id).toBe('number')
  const request = new Request('https://members.example.com/api/memberships/checkout', {
    method: 'POST',
    headers: { authorization: `JWT ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ interval: 'month', pledges: [{ category: String(category.id), amount: 500 }] }),
  })
  const response = await handleEndpoints({ config: Promise.resolve(payload.config), payloadInstanceCacheKey: key, request } as never)
  expect(response.status).toBe(200)
  const { membership } = await response.json() as { membership: string }
  const member = await getMember(membership)
  const relationships = { user: user.id, pledges: [{ category: category.id, amount: 500 }] }
  expect(member).toMatchObject({ ...relationships, status: 'pending' })

  const subscription = 'sub_checkout_pledge'
  subs.set(subscription, { id: subscription, status: 'incomplete', metadata: { membership } })
  expect(await deliver(invoice('in_checkout_pledge', subscription))).toBe('handled')
  const rows = await payload.find({ collection: 'membership-payments', where: { invoiceId: { equals: 'in_checkout_pledge' } }, depth: 0 })
  expect(rows.docs).toHaveLength(1)
  expect(rows.docs[0]).toMatchObject({ ...relationships, membership: member.id, pendingApplication: false })
  expect(await getMember(membership)).toMatchObject({ status: 'active', totalPaid: 500, stripe: { subscription } })
})
