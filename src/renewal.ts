import { createHash } from 'node:crypto'

import { APIError, type CollectionSlug, type Payload, type Where } from 'payload'

import { recordOf } from './api.js'
import { logSafely, nameOf } from './log.js'
import type { Interval, RenewalConsentRecord, ResolvedMembership } from './types.js'

type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const idOf = (v: unknown) => (v && typeof v === 'object' ? String((v as { id: unknown }).id) : v ? String(v) : null)

/** Error codes the checkout answers with when the renewal box is on. */
export const RENEWAL_CONSENT_REQUIRED = 'renewal_consent_required'
export const RENEWAL_CONSENT_OUTDATED = 'renewal_consent_outdated'

/** The wording when the host gives none. */
export const defaultRenewalText = ({ interval }: { interval: Interval }) => `I agree this membership renews every ${interval === 'year' ? 'year' : 'month'} until I end it.`

/** The longest wording the plugin stores. */
const MAX_TEXT = 1000

/** The version of a wording: the SHA-256 of its exact text, as 64 lowercase hex characters. */
export const renewalTextVersion = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

/**
 * The renewal box as this site shows it for this interval: `{ text, version }`, or `null` when the
 * box is off. A host wording that isn't a usable string (empty, too long, a throw) refuses checkout
 * with a 503 rather than record consent to something unknown.
 */
export async function renewalConsentFor(payload: Payload, args: { interval: Interval; scope?: string | null }): Promise<{ text: string; version: string } | null> {
  const o = payload.config.custom?.membership as ResolvedMembership
  if (!o.renewalConsent) return null
  if (args.interval !== 'month' && args.interval !== 'year') throw new APIError('Choose monthly or yearly.', 400, undefined, true)
  let text: unknown
  try {
    text = await o.renewalConsent.text({ interval: args.interval, scope: args.scope ?? null })
  } catch (err) {
    logSafely(payload, 'error', `Membership: renewalConsent.text failed (${nameOf(err)}); checkout refused`)
    throw new APIError('Memberships are not available here yet.', 503, undefined, true)
  }
  if (typeof text !== 'string' || text.trim() === '' || text.length > MAX_TEXT) {
    logSafely(payload, 'error', 'Membership: renewalConsent.text gave no usable wording (a non-empty string of at most 1000 characters); checkout refused')
    throw new APIError('Memberships are not available here yet.', 503, undefined, true)
  }
  return { text, version: renewalTextVersion(text) }
}

/**
 * Checks the member's answer to the renewal box. Returns the record to store on the membership, or
 * `null` when the box is off. Refuses unless `agreed` is exactly `true` (400, `renewal_consent_required`)
 * and `version` is the version of the wording shown now (409, `renewal_consent_outdated`).
 */
export async function checkRenewalConsent(payload: Payload, args: { interval: Interval; scope: string | null; answer: unknown }): Promise<RenewalConsentRecord | null> {
  const shown = await renewalConsentFor(payload, args)
  if (!shown) return null
  const a = args.answer as { agreed?: unknown; version?: unknown } | null | undefined
  if (!a || typeof a !== 'object' || a.agreed !== true)
    throw new APIError('Tick the box to agree that your membership renews until you end it.', 400, { code: RENEWAL_CONSENT_REQUIRED }, true)
  if (a.version !== shown.version)
    throw new APIError('The renewal wording has changed. Reload the page, read it again and tick the box.', 409, { code: RENEWAL_CONSENT_OUTDATED }, true)
  return { agreedAt: new Date().toISOString(), text: shown.text, textHash: shown.version }
}

/** The date `years` years after `from`, same day and time in UTC (29 February falls on 28 February). */
function anniversary(from: Date, years: number): Date {
  const d = new Date(Date.UTC(from.getUTCFullYear() + years, from.getUTCMonth(), 1, from.getUTCHours(), from.getUTCMinutes(), from.getUTCSeconds(), from.getUTCMilliseconds()))
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()
  d.setUTCDate(Math.min(from.getUTCDate(), last))
  return d
}

const DAY = 24 * 60 * 60 * 1000

/**
 * Which membership year a reminder is due for now: the largest `k` whose k-th anniversary of the
 * start, less `daysBefore`, has passed. `0` means none is due yet.
 */
export function reminderYearDue(start: Date, now: Date, daysBefore: number): number {
  const lead = now.getTime() + daysBefore * DAY
  let k = 0
  while (anniversary(start, k + 1).getTime() <= lead) k++
  return k
}

export type RenewalReminderResult = { sent: string[]; failed: string[] }

/**
 * Sends each running membership one renewal reminder per membership year, through the host's
 * `renewalReminder.send`, `daysBefore` days before each anniversary of its start. Run it from a
 * scheduled job (once a day is plenty); a second run, or two at once, sends nothing twice.
 *
 * Each membership is claimed for its year with one conditional write before `send` is called. When
 * `send` throws, the claim is given back so the next run tries again; when giving it back fails too,
 * that year is skipped rather than risk a second email. Memberships that are ending (`cancelAtPeriodEnd`),
 * canceled, pending or incomplete get none. At most `limit` (default 100) are sent per run.
 */
export async function sendRenewalReminders(payload: Payload, opts: { now?: Date; limit?: number } = {}): Promise<RenewalReminderResult> {
  const o = payload.config.custom?.membership as ResolvedMembership
  if (!o.renewalReminder) throw new Error('Membership: sendRenewalReminders needs the renewalReminder option.')
  const { send, daysBefore } = o.renewalReminder
  const now = opts.now ?? new Date()
  const limit = Math.max(1, Math.min(Math.floor(opts.limit ?? 100), 1000))
  // Anything started more than (365 − daysBefore) days ago may be due; the exact anniversary is checked below.
  const startedBefore = new Date(now.getTime() + daysBefore * DAY - 365 * DAY).toISOString()
  const where: Where = {
    and: [
      { status: { in: ['active', 'past_due'] } },
      { cancelAtPeriodEnd: { not_equals: true } },
      { or: [{ startedAt: { less_than_equal: startedBefore } }, { and: [{ startedAt: { exists: false } }, { createdAt: { less_than_equal: startedBefore } }] }] },
    ],
  }
  const result: RenewalReminderResult = { sent: [], failed: [] }
  const collection = o.memberships as CollectionSlug
  for (let page = 1; result.sent.length < limit; page++) {
    const found = await payload.find({ collection, where, sort: 'createdAt', page, limit: 100, depth: 0, overrideAccess: true })
    for (const m of found.docs as Doc[]) {
      if (result.sent.length >= limit) break
      const start = new Date(m.startedAt ?? m.createdAt)
      if (Number.isNaN(start.getTime())) continue
      const year = reminderYearDue(start, now, daysBefore)
      if (year < 1) continue
      const previous = typeof m.renewalReminderYear === 'number' ? m.renewalReminderYear : null
      if (previous !== null && previous >= year) continue
      const sentAt = now.toISOString()
      const claimed = await payload.db.updateOne({
        collection,
        where: { and: [{ id: { equals: m.id } }, { or: [{ renewalReminderYear: { exists: false } }, { renewalReminderYear: { equals: null } }, { renewalReminderYear: { less_than: year } }] }] },
        // Not `returning: false`: the adapter answers null then whether or not a row matched, and the answer is the claim.
        data: { renewalReminderYear: year, renewalReminderSentAt: sentAt } as never,
      })
      if (!claimed) continue
      try {
        const user = (await payload.findByID({ collection: o.users as CollectionSlug, id: idOf(m.user)!, depth: 0, overrideAccess: true, disableErrors: true })) as Doc | null
        if (!user) throw new Error('member not found')
        await send({
          payload,
          membership: recordOf(o, m),
          user: { id: String(user.id), email: typeof user.email === 'string' ? user.email : null, name: typeof user.name === 'string' ? user.name : null },
          year,
          anniversary: anniversary(start, year).toISOString(),
          currentPeriodEnd: m.currentPeriodEnd ?? null,
          consent: m.renewalConsent?.textHash ? { agreedAt: m.renewalConsent.agreedAt, text: m.renewalConsent.text, textHash: m.renewalConsent.textHash } : null,
        })
        result.sent.push(String(m.id))
      } catch (err) {
        result.failed.push(String(m.id))
        logSafely(payload, 'error', `Membership: the renewal reminder for ${String(m.id)} failed (${nameOf(err)}); the next run tries again`)
        try {
          await payload.db.updateOne({
            collection,
            where: { and: [{ id: { equals: m.id } }, { renewalReminderYear: { equals: year } }, { renewalReminderSentAt: { equals: sentAt } }] },
            data: { renewalReminderYear: previous, renewalReminderSentAt: previous === null ? null : (m.renewalReminderSentAt ?? null) } as never,
            returning: false,
          })
        } catch (releaseErr) {
          logSafely(payload, 'error', `Membership: the reminder claim for ${String(m.id)} couldn’t be given back (${nameOf(releaseErr)}); that year is skipped`)
        }
      }
    }
    if (!found.hasNextPage) break
  }
  return result
}
