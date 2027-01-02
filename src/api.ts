import { createHash } from 'node:crypto'

import { APIError, type CollectionSlug, type Payload, type Where } from 'payload'

import { checkoutAllowed } from './access.js'
import { isDatabaseWriteConflict } from './guard.js'
import { logSafely } from './log.js'
import { checkRenewalConsent } from './renewal.js'
import type { Interval, MembershipRecord, MembershipStatus, PaymentRecord, ResolvedMembership, StripeEvent, StripeLike, StripeSubscription } from './types.js'

type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const idOf = (v: unknown) => (v && typeof v === 'object' ? String((v as { id: unknown }).id) : v ? String(v) : null)
function rawId(value: unknown): string | number | null {
  const id = value && typeof value === 'object' && 'id' in value ? value.id : value
  return typeof id === 'number' || typeof id === 'string' ? id : null
}

const ctx = { membershipSync: true }

export const membershipOf = (payload: Payload): ResolvedMembership => payload.config.custom?.membership as ResolvedMembership

/** A site id the plugin accepts: a string with something in it. Anything else is no site. */
export const knownScope = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null)

/** With `scopeField`, an unknown site is answered as if nothing were there: 404, before any lookup. */
const notFound = () => new APIError('Not found.', 404, undefined, true)
function requireScope(o: ResolvedMembership, scope: unknown): string | null {
  if (!o.scopeField) return null
  const known = knownScope(scope)
  if (known === null) throw notFound()
  return known
}

const stripeOf = (o: ResolvedMembership): StripeLike => {
  const s = o.stripe()
  if (!s) throw new APIError('Memberships are not available here yet.', 503, undefined, true)
  return s
}

/** What a member chooses: a tier, or amounts (cents per interval) for categories. */
export type Choice = { tier?: string | null; pledges?: { category: string; amount: number }[] | null; interval: Interval }

type Line = { product: string; name: string; amount: number }

type PricedChoice = { kind: 'tier' | 'pledge'; lines: Line[]; tier: Doc | null; pledges: { category: string | number; amount: number }[]; scopeId: string | number | null }

/** Validates a choice and turns it into priced lines (creating Stripe products on first use). */
async function linesFor(payload: Payload, o: ResolvedMembership, choice: Choice, scope: string | null): Promise<PricedChoice> {
  if (choice.interval !== 'month' && choice.interval !== 'year') throw new APIError('Choose monthly or yearly.', 400, undefined, true)
  // With `scopeField`, a row counts only when its own site is this exact site; a row with no site never does.
  if (o.scopeField && knownScope(scope) === null) throw notFound()
  const inScope = (d: Doc) => !o.scopeField || (scope !== null && idOf(d[o.scopeField]) === scope)
  const scopeIdOf = (d: Doc) => o.scopeField ? rawId(d[o.scopeField]) : null
  if (choice.tier) {
    const tier = (await payload.findByID({ collection: o.tiers as CollectionSlug, id: choice.tier, depth: 0, overrideAccess: true, disableErrors: true })) as Doc | null
    const price = tier?.[choice.interval === 'month' ? 'monthly' : 'yearly']
    if (!tier || !tier.active || !inScope(tier) || !(price > 0)) throw new APIError('That tier isn’t available.', 400, undefined, true)
    return { kind: 'tier', tier, scopeId: scopeIdOf(tier), pledges: [], lines: [{ product: await productFor(payload, o, o.tiers, tier), name: tier.name, amount: Math.round(price) }] }
  }
  const pledges = (choice.pledges ?? []).filter((p) => p && p.category && Number(p.amount) > 0).map((p) => ({ category: String(p.category), amount: Math.round(Number(p.amount)) }))
  if (pledges.length === 0) throw new APIError('Choose a tier, or at least one category with an amount.', 400, undefined, true)
  if (pledges.length > 20) throw new APIError('Choose at most 20 categories.', 400, undefined, true)
  if (new Set(pledges.map((p) => p.category)).size !== pledges.length) throw new APIError('Each category once, please.', 400, undefined, true)
  const lines: Line[] = []
  const resolved: PricedChoice['pledges'] = []
  let scopeId: PricedChoice['scopeId'] = null
  for (const p of pledges) {
    const cat = (await payload.findByID({ collection: o.categories as CollectionSlug, id: p.category, depth: 0, overrideAccess: true, disableErrors: true })) as Doc | null
    if (!cat || !cat.active || !inScope(cat)) throw new APIError('One of those categories isn’t available.', 400, undefined, true)
    const minimum = (Number(cat.minimum) || 0) * (choice.interval === 'year' ? 12 : 1)
    if (p.amount < Math.max(minimum, 50)) throw new APIError(`The minimum for ${cat.name} is ${(Math.max(minimum, 50) / 100).toFixed(2)}.`, 400, undefined, true)
    resolved.push({ category: cat.id, amount: p.amount })
    scopeId = scopeIdOf(cat)
    lines.push({ product: await productFor(payload, o, o.categories, cat), name: cat.name, amount: p.amount })
  }
  return { kind: 'pledge', tier: null, pledges: resolved, lines, scopeId }
}

async function productFor(payload: Payload, o: ResolvedMembership, slug: string, doc: Doc): Promise<string> {
  if (doc.stripeProduct) return doc.stripeProduct
  const product = await stripeOf(o).products.create({ name: doc.name, metadata: { payloadCollection: slug, payloadId: String(doc.id) } })
  await payload.update({ collection: slug as CollectionSlug, id: doc.id, data: { stripeProduct: product.id } as never, overrideAccess: true, context: ctx })
  return product.id
}

const priceData = (o: ResolvedMembership, line: Line, interval: Interval) => ({
  currency: o.currency,
  product: line.product,
  unit_amount: line.amount,
  recurring: { interval },
})

const labelOf = (user: Doc, kind: 'tier' | 'pledge', tier: Doc | null, lines: Line[]) =>
  `${user.name || user.email || 'Member'} · ${kind === 'tier' ? tier!.name : lines.map((l) => l.name).join(', ')}`.slice(0, 200)

/** Members in good standing (or still paying) block a second membership in the same scope. */
async function currentMembership(payload: Payload, o: ResolvedMembership, userId: string, scope: string | null) {
  const where: Where = { and: [{ user: { equals: userId } }, { status: { in: ['active', 'past_due', 'incomplete'] } }, ...(o.scopeField ? [{ [o.scopeField]: { equals: scope } }] : [])] }
  return (await payload.find({ collection: o.memberships as CollectionSlug, where, limit: 1, depth: 0, overrideAccess: true })).docs[0] as Doc | undefined
}

/**
 * Starts a membership: validates the choice, records it as pending and opens
 * Stripe Checkout (a subscription with the member's own amounts). Returns the
 * Checkout URL; the webhook activates it once Stripe confirms. With `scopeField`,
 * `scope` must be the site's id as a non-empty string, or this answers 404
 * before it reads anything or calls Stripe. `user` must be an account in the
 * members' collection: a user whose `collection` names another one (pass
 * `req.user` as it is) is refused with 403.
 */
export async function startCheckout(
  payload: Payload,
  args: Choice & { user: Doc; successURL: string; cancelURL: string; scope?: string | null; wall?: { show?: boolean; name?: string | null }; renewalConsent?: { agreed?: boolean; version?: string } | null },
): Promise<{ url: string; membership: string }> {
  const o = membershipOf(payload)
  // A user that names its auth collection (as `req.user` does) must be in the members' collection.
  const from = (args.user as { collection?: unknown } | null | undefined)?.collection
  if (from !== undefined && from !== o.users) throw new APIError('Sign in with a member account.', 403, undefined, true)
  const scope = requireScope(o, args.scope)
  if (!(await checkoutAllowed(o, payload))) throw new APIError('Memberships are not available here yet.', 503, undefined, true)
  const stripe = stripeOf(o)
  if (await currentMembership(payload, o, String(args.user.id), scope)) throw new APIError('You already have a membership: change it instead.', 409, undefined, true)
  // With the renewal box on, an unticked box or old wording is refused before anything is stored or sent to Stripe.
  const consent = await checkRenewalConsent(payload, { interval: args.interval, scope, answer: args.renewalConsent })
  const { kind, lines, tier, pledges, scopeId } = await linesFor(payload, o, args, scope)
  const previous = (
    await payload.find({ collection: o.memberships as CollectionSlug, where: { and: [{ user: { equals: args.user.id } }, { 'stripe.customer': { exists: true } }] }, sort: '-createdAt', limit: 1, depth: 0, overrideAccess: true })
  ).docs[0] as Doc | undefined
  const membership = (await payload.create({
    collection: o.memberships as CollectionSlug,
    data: {
      label: labelOf(args.user, kind, tier, lines),
      user: args.user.id,
      kind,
      tier: tier ? tier.id : null,
      pledges,
      interval: args.interval,
      amount: lines.reduce((sum, l) => sum + l.amount, 0),
      currency: o.currency,
      status: 'pending',
      wall: { show: Boolean(args.wall?.show), name: args.wall?.name?.trim().slice(0, 80) || null },
      ...(consent ? { renewalConsent: consent } : {}),
      ...(o.scopeField ? { [o.scopeField]: scopeId } : {}),
    } as never,
    overrideAccess: true,
    context: ctx,
  })) as Doc
  const session = await stripe.checkout.sessions.create({
    mode: 'subscription',
    line_items: lines.map((l) => ({ quantity: 1, price_data: priceData(o, l, args.interval) })),
    ...(previous?.stripe?.customer ? { customer: previous.stripe.customer } : { customer_email: args.user.email }),
    client_reference_id: String(membership.id),
    metadata: { membership: String(membership.id) },
    subscription_data: { metadata: { membership: String(membership.id), ...(consent ? { renewalConsent: consent.textHash } : {}) } },
    success_url: args.successURL,
    cancel_url: args.cancelURL,
  })
  await payload.update({ collection: o.memberships as CollectionSlug, id: membership.id, data: { stripe: { checkoutSession: session.id } } as never, overrideAccess: true, context: ctx })
  if (!session.url) throw new APIError('Stripe did not return a checkout page.', 502, undefined, true)
  return { url: session.url, membership: String(membership.id) }
}

/** What a member's plan is: the part of a membership a change of plan sets. */
type Plan = { kind: 'tier' | 'pledge'; tier: string | null; pledges: { category: string; amount: number }[]; amount: number }

/** The subscription metadata keys that hold the plan, in pieces of at most 500 characters (Stripe's limit for one value). */
const PLAN_KEY = /^membershipPlan\d*$/
const planKey = (i: number) => (i === 0 ? 'membershipPlan' : `membershipPlan${i}`)

/**
 * The plan as subscription metadata, sent in the same Stripe call that changes the subscription, so
 * Stripe holds what the membership should say. Pieces left over from a longer plan are cleared.
 */
function planMetadata(plan: Plan, existing: Record<string, string> | undefined): Record<string, string> {
  const text = JSON.stringify({ k: plan.kind, t: plan.tier, p: plan.pledges.map((p) => [p.category, p.amount]), a: plan.amount })
  const out: Record<string, string> = {}
  for (const k of Object.keys(existing ?? {})) if (PLAN_KEY.test(k)) out[k] = '' // an empty value removes the key
  for (let i = 0; i * 500 < text.length; i++) out[planKey(i)] = text.slice(i * 500, (i + 1) * 500)
  return out
}

const wholeAmount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0

/** The plan in a subscription's metadata, or `null` when there is none or it isn't exactly the shape `planMetadata` writes. */
function planFrom(metadata: Record<string, string> | undefined | null): Plan | null {
  let text = ''
  for (let i = 0; typeof metadata?.[planKey(i)] === 'string' && metadata[planKey(i)] !== ''; i++) text += metadata[planKey(i)]
  if (!text) return null
  try {
    const v = JSON.parse(text) as { k?: unknown; t?: unknown; p?: unknown; a?: unknown }
    if (!v || typeof v !== 'object' || !wholeAmount(v.a) || !Array.isArray(v.p)) return null
    const pledges: Plan['pledges'] = []
    for (const row of v.p as unknown[]) {
      if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' || row[0] === '' || !wholeAmount(row[1])) return null
      pledges.push({ category: row[0], amount: row[1] })
    }
    if (v.k === 'tier') return typeof v.t === 'string' && v.t !== '' && pledges.length === 0 ? { kind: 'tier', tier: v.t, pledges, amount: v.a } : null
    if (v.k !== 'pledge' || v.t !== null || pledges.length === 0 || pledges.length > 20) return null
    if (new Set(pledges.map((p) => p.category)).size !== pledges.length || pledges.reduce((sum, p) => sum + p.amount, 0) !== v.a) return null
    return { kind: 'pledge', tier: null, pledges, amount: v.a }
  } catch {
    return null
  }
}

const samePlan = (m: Doc, plan: Plan) =>
  m.kind === plan.kind &&
  idOf(m.tier) === plan.tier &&
  m.amount === plan.amount &&
  JSON.stringify((m.pledges ?? []).map((p: Doc) => [idOf(p.category), p.amount])) === JSON.stringify(plan.pledges.map((p) => [p.category, p.amount]))

/**
 * The plan a membership should be given from its own subscription as Stripe holds it now (`live`),
 * or `null` to leave it alone. A plan that names a tier or category that is gone, or one from
 * another site, is left out, and the membership keeps what it has.
 */
async function planToApply(payload: Payload, o: ResolvedMembership, m: Doc, live: StripeSubscription): Promise<Doc | null> {
  if (!m.stripe?.subscription || m.stripe.subscription !== live.id) return null
  const plan = planFrom(live.metadata)
  if (!plan || samePlan(m, plan)) return null
  const site = scopeOfRow(o, m)
  const usable = (d: Doc | null) => Boolean(d) && (!o.scopeField || (site !== null && idOf(d![o.scopeField]) === site))
  const rows: [string, string][] = plan.kind === 'tier' ? [[o.tiers, plan.tier!]] : plan.pledges.map((p) => [o.categories, p.category])
  const docs: Doc[] = []
  for (const [slug, id] of rows) {
    const row = (await payload.findByID({ collection: slug as CollectionSlug, id, depth: 0, overrideAccess: true, disableErrors: true }).catch(() => null)) as Doc | null
    if (!row || !usable(row)) {
      logSafely(payload, 'warn', { membership: String(m.id) }, 'Membership: the plan on the Stripe subscription names a tier or category that isn’t available, so the membership was left as it is')
      return null
    }
    docs.push(row)
  }
  const user = (await payload.findByID({ collection: o.users as CollectionSlug, id: idOf(m.user)!, depth: 0, overrideAccess: true, disableErrors: true }).catch(() => null)) as Doc | null
  return { kind: plan.kind, tier: plan.kind === 'tier' ? docs[0]!.id : null, pledges: plan.pledges.map((p, i) => ({ ...p, category: docs[i]!.id })), amount: plan.amount, label: `${user?.name || user?.email || 'Member'} · ${docs.map((d) => d.name).join(', ')}`.slice(0, 200) }
}

/** What a member is told when Stripe took the change and the membership's own save lost to another save made at the same moment. */
export const WENT_THROUGH_MESSAGE = 'Your change went through with Stripe. Your membership will update shortly.'

/** How long a change of plan or a cancel may hold a membership. Past this, a claim left by a process that stopped no longer blocks. */
export const CHANGE_HOLD_MS = 2 * 60 * 1000
export const CHANGE_IN_PROGRESS_MESSAGE = 'Another change to this membership is in progress. Try again in a moment.'

/**
 * Claims a membership for one change of plan: a single conditional write that sets `changingUntil`
 * only when no claim is held or the one held has run out. Returns the value to release with, or
 * `null` when another change holds it. Outside any transaction, so two claims can't both succeed.
 */
async function claimForChange(payload: Payload, o: ResolvedMembership, id: unknown): Promise<string | null> {
  const now = Date.now()
  const until = new Date(now + CHANGE_HOLD_MS).toISOString()
  const free: Where = { or: [{ changingUntil: { exists: false } }, { changingUntil: { equals: null } }, { changingUntil: { less_than: new Date(now).toISOString() } }] }
  const claimed = await payload.db.updateOne({ collection: o.memberships as CollectionSlug, where: { and: [{ id: { equals: id } }, free] }, data: { changingUntil: until } as never })
  return claimed ? until : null
}

/** Gives a claim back, only if it is still this one. A failure here is logged and left to the expiry. */
async function releaseChange(payload: Payload, o: ResolvedMembership, id: unknown, until: string): Promise<void> {
  try {
    await payload.db.updateOne({ collection: o.memberships as CollectionSlug, where: { and: [{ id: { equals: id } }, { changingUntil: { equals: until } }] }, data: { changingUntil: null } as never, returning: false })
  } catch (err) {
    logSafely(payload, 'warn', { err, membership: String(id) }, 'Membership: a change’s claim on the membership couldn’t be released; it runs out by itself')
  }
}

/**
 * Saves a membership after Stripe has already taken the change. When the save loses to another
 * save made at the same moment, nothing of it is stored and Stripe's next subscription event brings
 * the membership up to date, so the caller gets a 409 that says so. Any other error is passed on.
 */
async function saveAfterStripe(payload: Payload, o: ResolvedMembership, id: unknown, data: Doc): Promise<Doc> {
  try {
    return (await payload.update({ collection: o.memberships as CollectionSlug, id: id as string, data: data as never, overrideAccess: true, context: ctx })) as Doc
  } catch (err) {
    if (!isDatabaseWriteConflict(err)) throw err
    logSafely(payload, 'error', { err, membership: String(id) }, 'Membership: Stripe took the change, and the membership’s save lost to another save at the same moment. The next subscription event updates it.')
    throw new APIError(WENT_THROUGH_MESSAGE, 409, undefined, true)
  }
}

/**
 * Changes the tier or pledges of a running membership (same interval; takes effect from the next invoice).
 * With `scopeField`, only to tiers and categories of the membership's own site; a membership with no
 * site can't be changed (404) until it is given one.
 */
export async function changeMembership(payload: Payload, membershipId: string, choice: Omit<Choice, 'interval'>): Promise<Doc> {
  const o = membershipOf(payload)
  const m = (await payload.findByID({ collection: o.memberships as CollectionSlug, id: membershipId, depth: 1, overrideAccess: true })) as Doc
  if (!m.stripe?.subscription || !['active', 'past_due'].includes(m.status)) throw new APIError('Only a running membership can be changed.', 409, undefined, true)
  const scope = o.scopeField ? requireScope(o, idOf(m[o.scopeField])) : null
  const priced = await linesFor(payload, o, { ...choice, interval: m.interval }, scope)
  const stripe = stripeOf(o)
  // One change of plan at a time: two at once would each swap the same items and Stripe could end
  // up billing both. A second change is refused here, before Stripe hears of it.
  const claim = await claimForChange(payload, o, m.id)
  if (!claim) throw new APIError(CHANGE_IN_PROGRESS_MESSAGE, 409, undefined, true)
  try {
    return await changeClaimed(payload, o, stripe, m, priced)
  } finally {
    await releaseChange(payload, o, m.id, claim)
  }
}

async function changeClaimed(payload: Payload, o: ResolvedMembership, stripe: StripeLike, read: Doc, { kind, lines, tier, pledges }: PricedChoice): Promise<Doc> {
  // Read again now that the claim is held: an earlier change may have finished in between.
  const m = (await payload.findByID({ collection: o.memberships as CollectionSlug, id: read.id, depth: 1, overrideAccess: true })) as Doc
  if (!m.stripe?.subscription || m.stripe.subscription !== read.stripe.subscription || m.interval !== read.interval || !['active', 'past_due'].includes(m.status)) throw new APIError('Only a running membership can be changed.', 409, undefined, true)
  const sub = await stripe.subscriptions.retrieve(m.stripe.subscription)
  const plan: Plan = { kind, tier: tier ? String(tier.id) : null, pledges: pledges.map((p) => ({ ...p, category: String(p.category) })), amount: lines.reduce((sum, l) => sum + l.amount, 0) }
  // The same change sent twice against the same subscription items is one change to Stripe.
  const items = sub.items.data.map((i) => i.id)
  const idempotencyKey = `membership-change-${createHash('sha256').update(JSON.stringify([String(m.id), plan.kind, plan.tier, plan.pledges.map((p) => [p.category, p.amount]), plan.amount, [...items].sort()])).digest('hex')}`
  await stripe.subscriptions.update(
    sub.id,
    {
      items: [...items.map((id) => ({ id, deleted: true })), ...lines.map((l) => ({ quantity: 1, price_data: priceData(o, l, m.interval) }))],
      metadata: planMetadata(plan, sub.metadata),
      proration_behavior: 'none',
      cancel_at_period_end: false,
    },
    { idempotencyKey },
  )
  return saveAfterStripe(payload, o, m.id, { kind, tier: tier ? tier.id : null, pledges, amount: plan.amount, cancelAtPeriodEnd: false, label: labelOf(typeof m.user === 'object' ? m.user : { email: '' }, kind, tier, lines) })
}

/** Cancels at the end of the paid period (the member keeps their perks until then). Takes the same hold as a change of plan. */
export async function cancelMembership(payload: Payload, membershipId: string): Promise<Doc> {
  const o = membershipOf(payload)
  const m = (await payload.findByID({ collection: o.memberships as CollectionSlug, id: membershipId, depth: 0, overrideAccess: true })) as Doc
  if (!m.stripe?.subscription) throw new APIError('This membership has no subscription to cancel.', 409, undefined, true)
  const stripe = stripeOf(o)
  // A cancel takes the same hold as a change of plan. Without it, a change already at Stripe would
  // send cancel_at_period_end: false after the cancel and quietly undo it. The loser gets a 409
  // before anything reaches Stripe.
  const claim = await claimForChange(payload, o, m.id)
  if (!claim) throw new APIError(CHANGE_IN_PROGRESS_MESSAGE, 409, undefined, true)
  try {
    await stripe.subscriptions.update(m.stripe.subscription, { cancel_at_period_end: true })
    return await saveAfterStripe(payload, o, m.id, { cancelAtPeriodEnd: true })
  } finally {
    await releaseChange(payload, o, m.id, claim)
  }
}

/** Stripe's customer portal (payment method, invoices, cancel). */
export async function portalLink(payload: Payload, membershipId: string, returnURL: string): Promise<string> {
  const o = membershipOf(payload)
  const m = (await payload.findByID({ collection: o.memberships as CollectionSlug, id: membershipId, depth: 0, overrideAccess: true })) as Doc
  if (!m.stripe?.customer) throw new APIError('Nothing to manage yet.', 409, undefined, true)
  return (await stripeOf(o).billingPortal.sessions.create({ customer: m.stripe.customer, return_url: returnURL })).url
}

const statusFrom = (s: string): MembershipStatus =>
  s === 'active' || s === 'trialing' ? 'active' : s === 'past_due' || s === 'unpaid' ? 'past_due' : s === 'incomplete' ? 'incomplete' : s === 'paused' ? 'past_due' : 'canceled'

const scopeOfRow = (o: ResolvedMembership, m: Doc): string | null => (o.scopeField ? knownScope(idOf(m[o.scopeField])) : null)

/** A membership row as the hooks receive it. */
export const recordOf = (o: ResolvedMembership, m: Doc): MembershipRecord => ({
  id: String(m.id),
  scope: scopeOfRow(o, m),
  user: String(idOf(m.user)),
  kind: m.kind,
  tier: idOf(m.tier),
  pledges: (m.pledges ?? []).map((p: Doc) => ({ category: String(idOf(p.category)), amount: p.amount })),
  interval: m.interval,
  amount: m.amount,
  currency: m.currency,
  status: m.status,
})

async function setMembership(payload: Payload, o: ResolvedMembership, m: Doc, data: Doc): Promise<Doc> {
  const updated = (await payload.update({ collection: o.memberships as CollectionSlug, id: m.id, data: data as never, overrideAccess: true, depth: 0, context: ctx })) as Doc
  if (data.status && data.status !== m.status && o.onStatusChange) await notify(() => o.onStatusChange!({ payload, membership: recordOf(o, updated), previous: m.status ?? null }))
  return updated
}

async function findBy(payload: Payload, o: ResolvedMembership, where: Where) {
  return (await payload.find({ collection: o.memberships as CollectionSlug, where, limit: 1, depth: 0, overrideAccess: true })).docs[0] as Doc | undefined
}

const subscriptionIdOf = (obj: Doc): string | null =>
  idOf(obj.subscription) ?? idOf(obj.parent?.subscription_details?.subscription) ?? idOf(obj.lines?.data?.[0]?.parent?.subscription_item_details?.subscription) ?? null
const periodEndOf = (sub: Doc): number | undefined => sub.current_period_end ?? sub.items?.data?.[0]?.current_period_end

async function linkSubscription(payload: Payload, o: ResolvedMembership, subId: string | null, checkout?: Doc): Promise<Doc | undefined> {
  const sub = subId ? await stripeOf(o).subscriptions.retrieve(subId) : null
  const id = checkout ? checkout.metadata?.membership ?? checkout.client_reference_id : sub?.metadata?.membership
  if (typeof id !== 'string' || !id) return
  const collection = o.memberships as CollectionSlug
  // Foreign metadata can contain an ID the host's adapter cannot parse.
  const candidate = (await payload.findByID({ collection, id, depth: 0, overrideAccess: true, disableErrors: true }).catch((err) => {
    if (err?.name === 'CastError' || err?.name === 'BSONError' || err?.code === '22P02' || err?.cause?.code === '22P02') return null
    throw err
  })) as Doc | null
  if (!candidate || String(candidate.id) !== id || (!checkout && candidate.stripe?.subscription && candidate.stripe.subscription !== subId)) return
  if (subId && candidate.stripe?.subscription === subId) return candidate
  let claim = await claimForChange(payload, o, id)
  for (let delay = 10; !claim && delay <= 80; delay *= 2) {
    await new Promise((resolve) => setTimeout(resolve, delay))
    const current = (await payload.findByID({ collection, id, depth: 0, overrideAccess: true })) as Doc
    if (subId && current.stripe?.subscription === subId) return current
    claim = await claimForChange(payload, o, id)
  }
  if (!claim) throw new Error(CHANGE_IN_PROGRESS_MESSAGE)
  try {
    const m = (await payload.findByID({ collection, id, depth: 0, overrideAccess: true })) as Doc
    if (subId && m.stripe?.subscription === subId) return m
    if (!checkout && m.stripe?.subscription) return
    const end = sub && periodEndOf(sub)
    return await setMembership(payload, o, m, {
      stripe: { ...m.stripe, customer: idOf(checkout ? checkout.customer : sub?.customer), subscription: subId },
      status: sub ? statusFrom(sub.status) : 'incomplete',
      startedAt: m.startedAt ?? new Date().toISOString(),
      ...(end ? { currentPeriodEnd: new Date(end * 1000).toISOString() } : {}),
    })
  } finally {
    await releaseChange(payload, o, id, claim)
  }
}

function transientConflict(error: unknown): boolean {
  const seen = new Set<object>()
  while (error && typeof error === 'object' && !seen.has(error)) {
    seen.add(error)
    const e = error as Doc
    if (e.code === 112 || (Array.isArray(e.errorLabels) && e.errorLabels.includes('TransientTransactionError')) ||
      (typeof e.hasErrorLabel === 'function' && e.hasErrorLabel('TransientTransactionError'))) return true
    error = e.cause
  }
  return false
}

// Host callbacks can have external effects even when they throw.
class CallbackFailure {
  constructor(readonly error: unknown) {}
}

async function notify(callback: () => unknown) {
  try {
    await callback()
  } catch (error) {
    throw new CallbackFailure(error)
  }
}

/**
 * Applies one Stripe webhook event. Safe to receive twice: payments are keyed
 * by invoice, and status updates are idempotent.
 */
export async function handleStripeEvent(payload: Payload, event: StripeEvent): Promise<'handled' | 'ignored'> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await applyStripeEvent(payload, event)
    } catch (error) {
      if (error instanceof CallbackFailure) throw error.error
      if (attempt >= 4 || !transientConflict(error)) throw error
      await new Promise((resolve) => setTimeout(resolve, 10 * 2 ** attempt))
    }
  }
}

async function applyStripeEvent(payload: Payload, event: StripeEvent): Promise<'handled' | 'ignored'> {
  const o = membershipOf(payload)
  const obj = event.data.object as Doc
  switch (event.type) {
    case 'checkout.session.completed': {
      if (obj.mode !== 'subscription') return 'ignored'
      return (await linkSubscription(payload, o, idOf(obj.subscription), obj)) ? 'handled' : 'ignored'
    }
    case 'invoice.paid': {
      const subId = subscriptionIdOf(obj)
      if (!subId || !(obj.amount_paid > 0)) return 'ignored'
      const m = (await findBy(payload, o, { 'stripe.subscription': { equals: subId } })) ?? (await linkSubscription(payload, o, subId))
      if (!m) return 'ignored'
      const exists = await payload.find({ collection: o.payments as CollectionSlug, where: { invoiceId: { equals: obj.id } }, limit: 1, depth: 0, overrideAccess: true })
      let payment = exists.docs[0] as Doc | undefined
      if (payment && (!payment.pendingApplication || idOf(payment.membership) !== String(m.id))) return 'ignored'
      const paidAt = new Date(((obj.status_transitions?.paid_at as number) ?? (obj.created as number) ?? Date.now() / 1000) * 1000).toISOString()
      const share = (amount: number) => (m.amount > 0 ? Math.round((amount * obj.amount_paid) / m.amount) : 0)
      const pledges = (m.pledges ?? []).map((p: Doc) => ({ category: rawId(p.category), amount: share(p.amount) }))
      if (!payment) {
        try {
          payment = (await payload.create({
            collection: o.payments as CollectionSlug,
            data: { membership: m.id, user: rawId(m.user), amount: obj.amount_paid, currency: obj.currency ?? m.currency, paidAt, pendingApplication: true, invoiceId: obj.id, tier: rawId(m.tier), pledges, ...(scopeOfRow(o, m) !== null ? { [o.scopeField!]: rawId(m[o.scopeField!]) } : {}) } as never,
            overrideAccess: true,
            context: ctx,
            // One document, kept unique by the invoiceId index; no transaction needed. Inside one,
            // a multi-tenant host's relationship checks run in parallel and Mongo aborts them.
            disableTransaction: true,
          })) as Doc
        } catch (err) {
          if (transientConflict(err)) throw err
          // The same invoice arrived twice at once: the unique invoiceId let the other copy record it.
          const recorded = await payload.count({ collection: o.payments as CollectionSlug, where: { invoiceId: { equals: obj.id } }, overrideAccess: true })
          if (recorded.totalDocs) return 'ignored'
          throw err // anything else (or the other copy not committed yet): fail, so Stripe retries
        }
      }
      const periodEnd = obj.lines?.data?.[0]?.period?.end as number | undefined
      // Commit the invoice marker and membership credit together. Only the
      // delivery that commits them owns the callbacks for this payment.
      const memberships = o.memberships as CollectionSlug
      const transactionID = await payload.db.beginTransaction()
      const req = transactionID == null ? undefined : { transactionID }
      let ownsPayment = false
      let credited = false
      let updated: Doc
      let previous: MembershipStatus
      let activated = false
      try {
        const claimed = await payload.db.updateOne({
          collection: o.payments as CollectionSlug, req,
          where: { and: [{ id: { equals: payment.id } }, { pendingApplication: { equals: true } }] },
          data: { pendingApplication: false } as never,
        })
        if (!claimed) {
          if (req) await payload.db.commitTransaction(req.transactionID)
          return 'ignored'
        }
        ownsPayment = true
        const current = await payload.db.findOne({ collection: memberships, where: { id: { equals: m.id } }, req })
        if (!current) throw new Error('Payment membership missing')
        previous = (current as Doc).status
        const credit = { totalPaid: { $inc: payment.amount }, ...(periodEnd ? { currentPeriodEnd: new Date(periodEnd * 1000).toISOString() } : {}) }
        const activation = previous !== 'active' && await payload.db.updateOne({
          collection: memberships, req,
          where: { and: [{ id: { equals: m.id } }, { status: { not_equals: 'active' } }] },
          data: { ...credit, status: 'active' } as never,
        })
        activated = Boolean(activation)
        updated = (activation || await payload.db.updateOne({ collection: memberships, id: m.id, req, data: credit as never })) as Doc
        credited = true
        if (req) await payload.db.commitTransaction(req.transactionID)
      } catch (error) {
        if (req) await payload.db.rollbackTransaction(req.transactionID)
        else if (ownsPayment && !credited) {
          await payload.db.updateOne({ collection: o.payments as CollectionSlug, id: payment.id, data: { pendingApplication: true } as never })
        }
        throw error
      }
      const receipt: PaymentRecord = {
        id: String(payment.id), membership: String(m.id), user: String(idOf(payment.user)), amount: payment.amount,
        currency: payment.currency, paidAt: payment.paidAt, invoiceId: obj.id, tier: idOf(payment.tier),
        pledges: (payment.pledges ?? []).map((p: Doc) => ({ category: String(idOf(p.category)), amount: p.amount })), scope: scopeOfRow(o, m),
      }
      if (activated && o.onStatusChange) await notify(() => o.onStatusChange!({ payload, membership: recordOf(o, updated), previous }))
      if (o.onPayment) await notify(() => o.onPayment!({ payload, membership: recordOf(o, updated), payment: receipt }))
      return 'handled'
    }
    case 'invoice.payment_failed': {
      const subId = subscriptionIdOf(obj)
      const m = subId ? await findBy(payload, o, { 'stripe.subscription': { equals: subId } }) : undefined
      if (!m) return 'ignored'
      await setMembership(payload, o, m, { status: 'past_due' })
      return 'handled'
    }
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      const named = obj as unknown as StripeSubscription
      // Only the membership that already holds this subscription: an event for any other
      // subscription changes nothing, whatever its metadata says.
      const m = typeof named.id === 'string' && named.id !== '' ? await findBy(payload, o, { 'stripe.subscription': { equals: named.id } }) : undefined
      if (!m || m.stripe?.subscription !== named.id) return 'ignored'
      // Stripe can deliver an update late or out of order, so an update only says something may have
      // changed: the status, the cancel flag, the period end and the plan are read from the
      // subscription as Stripe holds it now. A deleted subscription is final, and is taken as sent.
      let sub = named
      if (event.type === 'customer.subscription.updated') {
        const live = await stripeOf(o).subscriptions.retrieve(named.id)
        if (!live || live.id !== named.id || typeof live.status !== 'string') return 'ignored'
        sub = live
      }
      const status = event.type === 'customer.subscription.deleted' ? 'canceled' : statusFrom(sub.status)
      const end = periodEndOf(sub as unknown as Doc)
      // A change of plan whose own save didn't land is brought in here.
      const plan = event.type === 'customer.subscription.updated' ? await planToApply(payload, o, m, sub) : null
      await setMembership(payload, o, m, {
        ...(plan ?? {}),
        status,
        cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
        ...(end ? { currentPeriodEnd: new Date(end * 1000).toISOString() } : {}),
        ...(status === 'canceled' ? { canceledAt: new Date().toISOString() } : {}),
      })
      return 'handled'
    }
    default:
      return 'ignored'
  }
}

export type Backer = { name: string; since: string | null }
export type BackerGroup<T> = { group: T; backers: Backer[] }

/**
 * The backers wall: active members who chose to be shown, under their tier or
 * under each category they support, A–Z within each (user decision for
 * the original site). Groups follow the admin's (drag-and-drop) order.
 *
 * With `scopeField`, pass the site's id as `scope` for that site's wall, or `allSites: true` for
 * every site's together. Anything else throws, so a wall never lists more than was asked for.
 * Without `scopeField`, both are ignored.
 */
export async function getBackers(payload: Payload, opts: { scope?: string | null; allSites?: boolean; locale?: string } = {}): Promise<{ tiers: BackerGroup<Doc>[]; categories: BackerGroup<Doc>[] }> {
  const o = membershipOf(payload)
  let scope: string | null = null
  if (o.scopeField) {
    scope = knownScope(opts.scope)
    const allSites = opts.allSites === true
    if (allSites === (scope !== null)) throw new Error('getBackers needs either a scope (the site’s id as a non-empty string) or allSites: true, not both, when scopeField is set.')
  }
  const scoped = (w: Where[]): Where => ({ and: [...w, ...(o.scopeField && scope !== null ? [{ [o.scopeField]: { equals: scope } }] : [])] })
  const read = { depth: 0, pagination: false as const, overrideAccess: true, locale: opts.locale as never }
  const [members, tiers, categories] = await Promise.all([
    payload.find({ collection: o.memberships as CollectionSlug, where: scoped([{ status: { equals: 'active' } }, { 'wall.show': { equals: true } }]), select: { kind: true, tier: true, pledges: true, wall: true, startedAt: true } as never, ...read }),
    payload.find({ collection: o.tiers as CollectionSlug, where: scoped([]), sort: '_order', select: { name: true, description: true, color: true } as never, ...read }),
    payload.find({ collection: o.categories as CollectionSlug, where: scoped([]), sort: '_order', select: { name: true, description: true, color: true, parent: true } as never, ...read }),
  ])
  const byTier = new Map<string, Backer[]>()
  const byCategory = new Map<string, Backer[]>()
  const add = (map: Map<string, Backer[]>, key: string | null, b: Backer) => key && map.set(key, [...(map.get(key) ?? []), b])
  for (const m of members.docs as Doc[]) {
    const name = String(m.wall?.name ?? '').trim()
    if (!name) continue
    const b: Backer = { name, since: m.startedAt ?? null }
    if (m.kind === 'tier') add(byTier, idOf(m.tier), b)
    else for (const p of m.pledges ?? []) add(byCategory, idOf(p.category), b)
  }
  const az = (list: Backer[]) => [...list].sort((a, b) => a.name.localeCompare(b.name, opts.locale ?? 'en', { sensitivity: 'base' }))
  return {
    tiers: (tiers.docs as Doc[]).map((t) => ({ group: t, backers: az(byTier.get(String(t.id)) ?? []) })).filter((g) => g.backers.length),
    categories: (categories.docs as Doc[]).map((c) => ({ group: c, backers: az(byCategory.get(String(c.id)) ?? []) })).filter((g) => g.backers.length),
  }
}

/**
 * The signed-in member's current membership in a scope (for account pages). With `scopeField`, `scope`
 * must be the site's id as a non-empty string, or this throws. `userId` is an id in the members'
 * collection (`users`): check `req.user.collection` before passing `req.user.id`, because ids repeat
 * across auth collections.
 */
export async function myMembership(payload: Payload, userId: string, scope: string | null = null): Promise<Doc | null> {
  const o = membershipOf(payload)
  if (o.scopeField && knownScope(scope) === null) throw new Error('myMembership needs a scope (the site’s id as a non-empty string) when scopeField is set.')
  const where: Where = { and: [{ user: { equals: userId } }, { status: { not_equals: 'pending' } }, ...(o.scopeField ? [{ [o.scopeField]: { equals: scope } }] : [])] }
  return ((await payload.find({ collection: o.memberships as CollectionSlug, where, sort: '-createdAt', limit: 1, depth: 1, overrideAccess: true })).docs[0] as Doc) ?? null
}
