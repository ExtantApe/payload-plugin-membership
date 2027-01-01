import type { CollectionSlug, Endpoint, PayloadRequest } from 'payload'

import { inMembersCollection, membershipRole, wallShowChange } from './access.js'
import { cancelMembership, changeMembership, handleStripeEvent, knownScope, membershipOf, portalLink, startCheckout } from './api.js'
import { logSafely, nameOf } from './log.js'
import { renewalConsentFor } from './renewal.js'

const json = (body: unknown, status = 200) => Response.json(body, { status })
const fail = (err: unknown) => {
  const e = err as { status?: number; message?: string; isPublic?: boolean; data?: { code?: unknown } }
  const shown = Boolean(e.isPublic || (e.status && e.status < 500))
  const code = shown && typeof e.data?.code === 'string' ? { code: e.data.code } : {}
  return json({ error: shown ? e.message : 'Something went wrong.', ...code }, e.status && e.status >= 400 ? e.status : 500)
}
const body = async (req: PayloadRequest): Promise<Record<string, any>> => (req.json ? ((await req.json().catch(() => ({}))) as Record<string, any>) : {}) // eslint-disable-line @typescript-eslint/no-explicit-any
const origin = (req: PayloadRequest) => membershipOf(req.payload).publicURL ?? req.payload.config.serverURL ?? new URL(req.url ?? 'http://localhost').origin
/** Same-site paths only. */
const path = (p: unknown, fallback: string) => (typeof p === 'string' && /^\/(?!\/)/.test(p) ? p : fallback)

/**
 * The request's site, from `scopeOf`: a non-empty string, or `null` for anything else. A throw or
 * rejection counts as no site, so the caller refuses as it would for an unknown site. Only the
 * error's name is logged: its message could carry the host's request details.
 */
async function siteOf(req: PayloadRequest): Promise<string | null> {
  const o = membershipOf(req.payload)
  if (!o.scopeOf) return null
  try {
    return knownScope(await o.scopeOf(req))
  } catch (err) {
    logSafely(req.payload, 'warn', `Membership: scopeOf failed (${nameOf(err)}); treated as no site`)
    return null
  }
}

const idOf = (v: unknown) => (v && typeof v === 'object' ? String((v as { id: unknown }).id) : v ? String(v) : null)

/**
 * The member's own membership, or (unless `memberOnly`) one a manager may reach, on this request's
 * site only. A manager is checked against this very row with `canManage`'s answer: `true` reaches
 * every row, a query only the rows it matches. With `scopeField` and `scopeOf`, a membership from
 * another site, or asked for from an unknown site, is not found.
 */
async function ownMembership(req: PayloadRequest, { memberOnly = false } = {}) {
  const o = membershipOf(req.payload)
  if (!req.user) return null
  const id = String(req.routeParams?.id ?? '')
  const collection = o.memberships as CollectionSlug
  const m = await req.payload.findByID({ collection, id, depth: 0, overrideAccess: true, disableErrors: true })
  if (!m) return null
  if (o.scopeField) {
    const here = await siteOf(req)
    if (here === null || idOf((m as Record<string, unknown>)[o.scopeField]) !== here) return null
  }
  const role = await membershipRole(o, req, m)
  if (role === 'member') return m
  if (memberOnly || role !== 'manager') return null
  // And the collection's own read access, so rules the host added there (a tenant plugin's, say) apply too.
  const visible = await req.payload.count({ collection, where: { id: { equals: m.id } }, overrideAccess: false, user: req.user, req })
  return visible.totalDocs > 0 ? m : null
}

/**
 * The membership as this request's user may read it: what `GET /:id` would answer. The save behind
 * `change` and `cancel` runs with full access, so its document is never sent. A row the user can't
 * read comes back as its id alone. The change is already made when this runs, so a read that throws
 * (the host's access function broke) also comes back as the id alone: a 500 would say the change failed.
 */
async function readableAs(req: PayloadRequest, saved: { id?: unknown }) {
  try {
    const found = await req.payload.findByID({ collection: membershipOf(req.payload).memberships as CollectionSlug, id: String(saved.id), overrideAccess: false, user: req.user, req, disableErrors: true })
    return found ?? { id: saved.id }
  } catch (err) {
    logSafely(req.payload, 'error', `Membership: re-reading ${String(saved.id)} for the answer failed (${nameOf(err)}); answering with its id`)
    return { id: saved.id }
  }
}

/**
 * GET /api/<memberships>/renewal-consent?interval=month|year → { required: false } or
 * { required: true, text, version }: the box to show at checkout, when `renewalConsent` is on.
 * Send `version` back with checkout as `renewalConsent: { agreed: true, version }`. Anyone may ask,
 * signed in or not, so the page can show the box before sign-in. With `scopeField`, an unknown site
 * is not found, as at checkout.
 */
export const renewalConsentEndpoint: Endpoint = {
  path: '/renewal-consent',
  method: 'get',
  handler: async (req) => {
    try {
      const o = membershipOf(req.payload)
      const scope = await siteOf(req)
      if (o.scopeField && scope === null) return json({ error: 'Not found.' }, 404)
      const interval = (req.query as { interval?: unknown } | undefined)?.interval ?? new URL(req.url ?? 'http://localhost').searchParams.get('interval')
      const consent = await renewalConsentFor(req.payload, { interval: interval as never, scope })
      return json(consent ? { required: true, ...consent } : { required: false })
    } catch (err) {
      return fail(err)
    }
  },
}

/** POST /api/<memberships>/checkout { tier? | pledges?, interval, wall?, renewalConsent?, successPath?, cancelPath? } → { url } */
export const checkoutEndpoint: Endpoint = {
  path: '/checkout',
  method: 'post',
  handler: async (req) => {
    if (!req.user) return json({ error: 'Sign in first.' }, 401)
    const o = membershipOf(req.payload)
    // A membership belongs to an account in the members' collection; ids repeat across auth collections.
    if (!inMembersCollection(o, req.user)) return json({ error: 'Sign in with a member account.' }, 403)
    try {
      const b = await body(req)
      const base = origin(req)
      const result = await startCheckout(req.payload, {
        user: req.user as never,
        tier: b.tier ?? null,
        pledges: Array.isArray(b.pledges) ? b.pledges : null,
        interval: b.interval,
        wall: b.wall,
        renewalConsent: b.renewalConsent && typeof b.renewalConsent === 'object' ? b.renewalConsent : null,
        scope: await siteOf(req),
        successURL: `${base}${path(b.successPath, '/')}`,
        cancelURL: `${base}${path(b.cancelPath, '/')}`,
      })
      return json(result)
    } catch (err) {
      return fail(err)
    }
  },
}

/** POST /api/<memberships>/:id/change { tier? | pledges? }: the member's own only. */
export const changeEndpoint: Endpoint = {
  path: '/:id/change',
  method: 'post',
  handler: async (req) => {
    const m = await ownMembership(req, { memberOnly: true })
    if (!m) return json({ error: 'Not found.' }, 404)
    try {
      const b = await body(req)
      return json({ membership: await readableAs(req, await changeMembership(req.payload, String(m.id), { tier: b.tier ?? null, pledges: Array.isArray(b.pledges) ? b.pledges : null })) })
    } catch (err) {
      return fail(err)
    }
  },
}

/** POST /api/<memberships>/:id/cancel: ends at the close of the paid period. */
export const cancelEndpoint: Endpoint = {
  path: '/:id/cancel',
  method: 'post',
  handler: async (req) => {
    const m = await ownMembership(req)
    if (!m) return json({ error: 'Not found.' }, 404)
    try {
      return json({ membership: await readableAs(req, await cancelMembership(req.payload, String(m.id))) })
    } catch (err) {
      return fail(err)
    }
  },
}

/** POST /api/<memberships>/:id/portal { returnPath? } → { url } (Stripe customer portal): the member's own only. */
export const portalEndpoint: Endpoint = {
  path: '/:id/portal',
  method: 'post',
  handler: async (req) => {
    const m = await ownMembership(req, { memberOnly: true })
    if (!m) return json({ error: 'Not found.' }, 404)
    try {
      const b = await body(req)
      return json({ url: await portalLink(req.payload, String(m.id), `${origin(req)}${path(b.returnPath, '/')}`) })
    } catch (err) {
      return fail(err)
    }
  },
}

/** POST /api/<memberships>/:id/wall { show, name }: the member's own choice for the backers wall. A manager may only send `show: false`. */
export const wallEndpoint: Endpoint = {
  path: '/:id/wall',
  method: 'post',
  handler: async (req) => {
    const m = await ownMembership(req)
    if (!m) return json({ error: 'Not found.' }, 404)
    const b = await body(req)
    // Only the member shows themselves on the wall or changes the name; a manager may only hide it.
    // The same check answers for the field in the admin form and the other APIs.
    const { role, allowed } = await wallShowChange(membershipOf(req.payload), req, m, b.show)
    if (!allowed) return json({ error: 'Only the member can do that.' }, 403)
    const member = role === 'member'
    const name = member ? (typeof b.name === 'string' ? b.name.trim().slice(0, 80) : '') : ((m as { wall?: { name?: string | null } }).wall?.name ?? '')
    const updated = await req.payload.update({
      collection: membershipOf(req.payload).memberships as CollectionSlug,
      id: m.id,
      data: { wall: { show: member ? Boolean(b.show) && Boolean(name) : false, name: name || null } } as never,
      overrideAccess: true,
      context: { membershipSync: true },
    })
    return json({ wall: (updated as { wall?: unknown }).wall })
  },
}

/** POST /api/<memberships>/stripe-webhook: Stripe events, verified with the endpoint's signing secret. */
export const webhookEndpoint: Endpoint = {
  path: '/stripe-webhook',
  method: 'post',
  handler: async (req) => {
    const o = membershipOf(req.payload)
    const stripe = o.stripe()
    if (!stripe || !o.webhookSecret) return json({ error: 'Not configured.' }, 503)
    const signature = req.headers.get('stripe-signature')
    const raw = req.text ? await req.text() : ''
    let event
    try {
      event = stripe.webhooks.constructEvent(raw, signature ?? '', o.webhookSecret)
    } catch {
      return json({ error: 'Invalid signature.' }, 400)
    }
    try {
      return json({ received: true, result: await handleStripeEvent(req.payload, event) })
    } catch (err) {
      logSafely(req.payload, 'error', { errorName: nameOf(err), event: event.type }, 'Membership webhook failed')
      return json({ error: 'Failed.' }, 500) // Stripe retries
    }
  },
}
