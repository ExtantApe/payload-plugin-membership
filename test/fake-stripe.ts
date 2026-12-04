import type { StripeLike } from '../src/index.js'

type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * A fake Stripe that records calls and never reaches the network. Events are "signed" when the
 * signature header is `good`; anything else is refused, as a bad signature would be.
 *
 * A subscription update swaps the items it is given, merges metadata (an empty value removes a key)
 * and honors an idempotency key: a second update with a key already used returns the first answer
 * and changes nothing. Each recorded update says whether it was `applied`.
 */
export function fakeStripe() {
  const calls: { what: string; params: Doc; key?: string; applied?: boolean }[] = []
  const subs = new Map<string, Doc>()
  const answered = new Map<string, Doc>()
  /** Set `beforeUpdate` to make every subscription update wait, after its caller has read the subscription. */
  const hooks: { beforeUpdate?: () => Promise<void> } = {}
  let n = 0
  const stripe: StripeLike = {
    products: { create: async (params) => (calls.push({ what: 'product', params }), { id: `prod_${++n}` }) },
    checkout: { sessions: { create: async (params) => (calls.push({ what: 'checkout', params }), { id: `cs_${++n}`, url: `https://checkout.example/${n}` }) } },
    billingPortal: { sessions: { create: async (params) => (calls.push({ what: 'portal', params }), { url: `https://portal.example/${String(params.customer)}` }) } },
    subscriptions: {
      retrieve: async (id) => (subs.has(id) ? structuredClone(subs.get(id)) : undefined) as never,
      update: async (id, params, options) => {
        await hooks.beforeUpdate?.()
        const key = options?.idempotencyKey
        if (key && answered.has(key)) {
          calls.push({ what: 'update', params: { id, ...params }, key, applied: false })
          return structuredClone(answered.get(key)) as never
        }
        calls.push({ what: 'update', params: { id, ...params }, ...(key ? { key } : {}), applied: true })
        const before = subs.get(id)!
        const s: Doc = { ...before, ...(params.cancel_at_period_end !== undefined ? { cancel_at_period_end: params.cancel_at_period_end } : {}) }
        if (Array.isArray(params.items)) {
          const gone = new Set((params.items as Doc[]).filter((i) => i.deleted).map((i) => i.id))
          const end = before.items?.data?.[0]?.current_period_end
          const kept = ((before.items?.data ?? []) as Doc[]).filter((i) => !gone.has(i.id))
          const added = (params.items as Doc[]).filter((i) => !i.id).map((i) => ({ id: `si_new_${++n}`, current_period_end: end, price: { unit_amount: i.price_data?.unit_amount } }))
          s.items = { data: [...kept, ...added] }
        }
        if (params.metadata && typeof params.metadata === 'object') {
          const metadata: Doc = { ...before.metadata }
          for (const [k, v] of Object.entries(params.metadata as Doc)) {
            if (v === '') delete metadata[k]
            else metadata[k] = v
          }
          s.metadata = metadata
        }
        subs.set(id, s)
        if (key) answered.set(key, structuredClone(s))
        return structuredClone(s) as never
      },
    },
    webhooks: {
      constructEvent: (raw, sig) => {
        if (sig !== 'good') throw new Error('bad signature')
        return JSON.parse(raw)
      },
    },
  }
  const event = (type: string, object: Doc) => ({ id: `evt_${++n}`, type, data: { object } })
  return { stripe, calls, subs, event, hooks }
}
