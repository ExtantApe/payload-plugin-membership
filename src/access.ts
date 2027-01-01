import type { CollectionSlug, Payload, PayloadRequest, Where } from 'payload'

import type { ResolvedMembership } from './types.js'

/** Only an answer of exactly `true` passes; anything else, a thrown error included, is no. */
export async function exactlyTrue(check: () => unknown): Promise<boolean> {
  try {
    return (await check()) === true
  } catch {
    return false
  }
}

const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

const scalar = (v: unknown) => v === null || ['string', 'number', 'boolean'].includes(typeof v)
const scalars = (v: unknown, minimum: number) => Array.isArray(v) && v.length >= minimum && v.every(scalar)
// Whitespace and zero-width characters alone would match nearly every row, so they don't count as text.
const nonEmptyText = (v: unknown) => typeof v === 'string' && /[^\s\u200b-\u200d\u2060\ufeff]/.test(v)
const number = (v: unknown) => typeof v === 'number' || typeof v === 'string'

/**
 * The operators the plugin accepts, each with a check on its value. An unknown operator (a typo
 * such as `equal`) is refused rather than ignored, because Payload ignores some unknown operators
 * on writes. Values that would match every row, such as an empty `like` or an empty `not_in`, are refused.
 */
const OPERATORS: Record<string, (v: unknown) => boolean> = {
  equals: scalar,
  not_equals: scalar,
  in: (v) => scalars(v, 0), // an empty list matches nothing
  not_in: (v) => scalars(v, 1),
  all: (v) => scalars(v, 1),
  exists: (v) => typeof v === 'boolean',
  greater_than: number,
  greater_than_equal: number,
  less_than: number,
  less_than_equal: number,
  like: nonEmptyText,
  contains: nonEmptyText,
}

/**
 * A usable query: a plain object with at least one key, where `and`/`or` hold non-empty lists of
 * usable queries and every field key holds a non-empty plain object of known operators with
 * sensible values. `{}` matches every row, so it is not usable: a host that means "all" returns `true`.
 */
export function usableWhere(w: unknown, depth = 0): w is Where {
  if (!isPlain(w) || depth > 8) return false
  const keys = Object.keys(w)
  if (!keys.length) return false
  return keys.every((k) => {
    const v = w[k]
    if (k === 'and' || k === 'or') return Array.isArray(v) && v.length > 0 && v.every((x) => usableWhere(x, depth + 1))
    if (!isPlain(v)) return false
    const ops = Object.entries(v)
    return ops.length > 0 && ops.every(([op, arg]) => Object.hasOwn(OPERATORS, op) && OPERATORS[op]!(arg))
  })
}

/**
 * What a manager may reach: `true` (everything), a query (only the rows it matches), or `null` (nothing).
 * Only an exact `true` or a usable query counts, and a query must also run against the memberships
 * collection (an unknown field makes it a no). Everything else, a throw or rejection included,
 * and anyone not signed in, is `null`.
 */
export type ManagerScope = true | Where | null

export async function managerScope(
  o: Pick<ResolvedMembership, 'canManage' | 'memberships'>,
  req: PayloadRequest,
  on?: { collection: string; via?: (w: Where) => Where },
): Promise<ManagerScope> {
  if (!req.user) return null
  try {
    const answer: unknown = await o.canManage({ req })
    if (answer === true) return true
    if (!usableWhere(answer)) return null
    // The query must run on the memberships collection and on the collection it is used on (a field
    // that only memberships have can't be queried on tiers or categories), or the answer is no.
    const checked = ((req.context as Record<string, unknown>).membershipWhereChecked ??= new Map<string, boolean>()) as Map<string, boolean>
    const runsOn = async (collection: string, where: Where) => {
      const key = `${collection}:${JSON.stringify(where)}`
      let ok = checked.get(key)
      if (ok === undefined) {
        try {
          await req.payload.count({ collection: collection as CollectionSlug, where, overrideAccess: true, req })
          ok = true
        } catch {
          ok = false
        }
        checked.set(key, ok)
      }
      return ok
    }
    let ok = await runsOn(o.memberships, answer)
    if (ok && on && on.collection !== o.memberships) ok = await runsOn(on.collection, on.via ? on.via(answer) : answer)
    return ok ? answer : null
  } catch {
    return null
  }
}

/** A manager of anything at all (a scope or all): for callers that go on to check a particular row. */
export async function isManager(o: Pick<ResolvedMembership, 'canManage' | 'memberships'>, req: PayloadRequest): Promise<boolean> {
  return (await managerScope(o, req)) !== null
}

/** The query as it applies to payments: written against memberships, so every field goes through `membership`. */
export function viaMembership(where: Where): Where {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(where)) {
    if (k === 'and' || k === 'or') out[k] = (v as Where[]).map(viaMembership)
    else out[k === 'id' ? 'membership' : `membership.${k}`] = v
  }
  return out as Where
}

/**
 * The query as it applies to a collection's saved versions, where every field sits under `version`
 * and the row's own id is `parent`.
 */
export function inVersions(where: Where): Where {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(where)) {
    if (k === 'and' || k === 'or') out[k] = (v as Where[]).map(inVersions)
    else out[k === 'id' ? 'parent' : `version.${k}`] = v
  }
  return out as Where
}

const idOf = (v: unknown): unknown => (v && typeof v === 'object' && 'id' in v ? (v as { id: unknown }).id : v)
const same = (a: unknown, b: unknown) => a != null && b != null && String(idOf(a)) === String(idOf(b))

/**
 * Checks a query against data in memory (a row about to be created). Supports `equals`, `not_equals`,
 * `in`, `not_in`, `exists`, `and` and `or`; anything else is no, so an unknown operator fails closed.
 */
export function matchesWhere(where: Where, data: Record<string, unknown> | undefined): boolean {
  if (!data) return false
  return Object.entries(where).every(([k, v]) => {
    if (k === 'and') return (v as Where[]).every((x) => matchesWhere(x, data))
    if (k === 'or') return (v as Where[]).some((x) => matchesWhere(x, data))
    const value = data[k]
    return Object.entries(v as Record<string, unknown>).every(([op, arg]) => {
      switch (op) {
        case 'equals':
          return same(value, arg)
        case 'not_equals':
          return value != null && !same(value, arg)
        case 'in':
          return Array.isArray(arg) && arg.some((a) => same(value, a))
        case 'not_in':
          return value != null && Array.isArray(arg) && !arg.some((a) => same(value, a))
        case 'exists':
          return (value != null) === Boolean(arg)
        default:
          return false
      }
    })
  })
}

/**
 * Whether this manager may reach one row: `true` always, a query only when it matches that row
 * (checked against the database), nobody else. The answer is kept for the request.
 */
export async function managerReaches(
  o: Pick<ResolvedMembership, 'canManage' | 'memberships'>,
  req: PayloadRequest,
  collection: string,
  id: unknown,
  via: (w: Where) => Where = (w) => w,
): Promise<boolean> {
  const scope = await managerScope(o, req, { collection, via })
  if (scope === true) return true
  if (!scope || id == null || id === '') return false
  const cache = ((req.context as Record<string, unknown>).membershipReach ??= new Map<string, boolean>()) as Map<string, boolean>
  const key = `${collection}:${String(id)}:${JSON.stringify(scope)}`
  const known = cache.get(key)
  if (known !== undefined) return known
  let reached = false
  try {
    const found = await req.payload.count({
      collection: collection as CollectionSlug,
      where: { and: [{ id: { equals: id } }, via(scope)] } as Where,
      overrideAccess: true,
      req,
    })
    reached = found.totalDocs > 0
  } catch {
    reached = false
  }
  cache.set(key, reached)
  return reached
}

/**
 * Whether the signed-in user is an account in the members' auth collection (`users`). Ids are only
 * unique within one collection, so an account from any other collection is never a member, whatever
 * its id. Payload always sets `collection` on `req.user`; a user without it is not a member either.
 */
export const inMembersCollection = (o: Pick<ResolvedMembership, 'users'>, user: unknown): user is { id: unknown; collection: string } =>
  Boolean(user && typeof user === 'object' && (user as { collection?: unknown }).collection === o.users)

/** The signed-in user's row in the members' collection is this one: same collection and same id. */
export const isMemberOf = (o: Pick<ResolvedMembership, 'users'>, user: unknown, rowUser: unknown): boolean => inMembersCollection(o, user) && same(rowUser, user.id)

/** Who the signed-in user is to one membership: its member, a manager who reaches it, or nobody. */
export type MembershipRole = 'member' | 'manager' | null

type Row = { id?: unknown; user?: unknown } | null | undefined

/**
 * The one answer to who someone is to a membership. The member's own row comes first, so a manager
 * who is also the member counts as the member. Only an account in the members' collection can be the
 * member. A manager is judged on this very row.
 */
export async function membershipRole(o: Pick<ResolvedMembership, 'canManage' | 'memberships' | 'users'>, req: PayloadRequest, row: Row): Promise<MembershipRole> {
  if (!req.user || !row) return null
  if (isMemberOf(o, req.user, row.user)) return 'member'
  return row.id != null && (await managerReaches(o, req, o.memberships, row.id)) ? 'manager' : null
}

/**
 * The one rule for a membership's `wall.show`, used by the wall endpoint and by the field's access
 * (REST, GraphQL, the Local API and the admin form): the member may set anything, a manager who
 * reaches the row may only hide it (exactly `false`), and nobody else may change it.
 */
export async function wallShowChange(
  o: Pick<ResolvedMembership, 'canManage' | 'memberships' | 'users'>,
  req: PayloadRequest,
  row: Row,
  show: unknown,
): Promise<{ role: MembershipRole; allowed: boolean }> {
  const role = await membershipRole(o, req, row)
  return { role, allowed: role === 'member' || (role === 'manager' && show === false) }
}

/**
 * Whether the admin form's show box is open to this user for a stored row. A checkbox can only flip
 * the stored value, so the answer is `wallShowChange` for the opposite of what is stored: a manager
 * gets the box while the entry is shown and loses it once it is hidden. The stored row is read here,
 * because the data Payload passes at this point can be unsaved form values. A row that can't be read is no.
 */
export async function wallShowOpen(o: Pick<ResolvedMembership, 'canManage' | 'memberships' | 'users'>, req: PayloadRequest, id: unknown): Promise<boolean> {
  if (!req.user || id == null || id === '') return false
  try {
    const stored = (await req.payload.findByID({
      collection: o.memberships as CollectionSlug,
      id: id as string,
      depth: 0,
      overrideAccess: true,
      disableErrors: true,
      select: { user: true, wall: true } as never,
      req,
    })) as { id: unknown; user?: unknown; wall?: { show?: unknown } | null } | null
    if (!stored) return false
    return (await wallShowChange(o, req, stored, stored.wall?.show !== true)).allowed
  } catch {
    return false
  }
}

/** Checkout is allowed here: no `canCheckout`, or `canCheckout` answered exactly `true`. */
export const checkoutAllowed = (o: Pick<ResolvedMembership, 'canCheckout'>, payload: Payload): Promise<boolean> =>
  o.canCheckout ? exactlyTrue(() => o.canCheckout!({ payload })) : Promise.resolve(true)
