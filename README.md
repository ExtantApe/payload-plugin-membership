# payload-plugin-membership

Memberships for [Payload](https://payloadcms.com), billed as Stripe subscriptions. Run it like
Patreon, or let members support **categories** with **their own amount** — or both.

> **Status: 0.x, so a new version can include breaking changes. The [CHANGELOG](https://github.com/ExtantApe/payload-plugin-membership/blob/main/CHANGELOG.md) marks them.**
> The automated tests run on Payload 3.94.2 with an in-memory MongoDB and a fake Stripe. CI runs them on
> Node 24. They call REST and GraphQL in-process, and include `@payloadcms/plugin-multi-tenant` 3.94.2.
> The renewal box and the yearly reminder are tested the same way.
> Not tested: real Stripe, real email, a real scheduled job, the admin UI in a browser, REST or GraphQL through a running web server,
> databases other than MongoDB, Payload versions after 3.94.2, Node 22, Node 26.13.1 or newer, and upgrading a real
> database from an earlier version. You need Payload 3.94.2 or later, and Node ^22.23.5, ^24.22.3, or 26.13.1 or newer.

- **Tiers** (Patreon-style): fixed monthly and/or yearly prices, perks, colors. Drag-and-drop order.
- **Categories**: things members can choose to support (e.g. "Turtles", "North American turtles"),
  nestable, with a minimum amount and an optional **earmarked** flag (otherwise the category is the
  member's preference). New categories go in A–Z; drag to reorder. Add your own fields to tie them to
  anything (taxa, regions, projects…).
- **Memberships**: one running membership per member (per scope); a tier, or pledges split across
  categories. Monthly or yearly. Members change, cancel (at the end of the paid period) or open Stripe's
  customer portal.
- **Payments ledger**: every paid invoice recorded once (idempotent webhooks). `onPayment` runs once per
  invoice: award perks, votes, credits, receipts.
- **Backers wall**: opt-in only, with the name the member chooses; listed under their tier or under each
  category they support, **A–Z within each group**.
- **Works with** [`@extantape/payload-plugin-sponsors`](https://www.npmjs.com/package/@extantape/payload-plugin-sponsors):
  mark a tier "Members are listed as sponsors" and call `upsertListing`/`retireListing` from `onStatusChange`.

## On its own, and with others

**On its own.** Membership needs a Stripe account (a secret key and a webhook) and an auth collection for members. It doesn't import any other plugin. Perks, votes and credits are whatever your own `onPayment` and `onStatusChange` do.

**Needs.** Payload `^3.94.2` as a peer dependency. No other EXTANT APE plugin is required.

**Works with:**

- **Sponsors** (`@extantape/payload-plugin-sponsors`): tick "Members are listed as sponsors" on a tier, and call Sponsors' `upsertListing()` and `retireListing()` from `onStatusChange`. Your site makes the call; neither plugin imports the other.
- **Roadmap** (`@extantape/payload-plugin-roadmap`): Roadmap's extra votes come from a number your site works out (`allocation.earned`), and a membership can be where they come from. There's no adapter for this. It's a few lines of your own code.
- **Multi-tenant** (`@payloadcms/plugin-multi-tenant`): set `scopeField` and `scopeOf`, and each site has its own tiers and members. The member endpoints answer only for the site `scopeOf` names: another site's membership, or a request from a site `scopeOf` doesn't know, gets a 404, and so does a request where `scopeOf` throws (only the error's name is logged). By default the tenant plugin also locks supporters out of their own rows, so change its settings as in [Multi-tenant setup](#multi-tenant-setup). See [Sites](#sites) for what `scopeOf` returns and how `getBackers` and `myMembership` take a site.

**Color Theory.** None needed. It has no screens of its own, and its collections use Payload's standard admin, which takes Color Theory's admin colors when its `applyToAdmin` option is on.

**Family.** Membership is in the Patronage family, with Sponsors, Backing, Credits, Printify and Roadmap. Backing and Credits are named but not built yet, and the families are a working draft that may change.

## Install

Requires Payload 3.94.2 or later, and Node ^22.23.5, ^24.22.3, or 26.13.1 or newer (`^22.23.5 || ^24.22.3 || >=26.13.1`, the same range as Payload 3.94.2).

```bash
npm install @extantape/payload-plugin-membership
```

```ts
import { membershipPlugin } from '@extantape/payload-plugin-membership'

export default buildConfig({
  plugins: [
    membershipPlugin({
      stripeSecretKey: process.env.STRIPE_SECRET_KEY,
      webhookSecret: process.env.STRIPE_MEMBERSHIP_WEBHOOK_SECRET,
      canManage: ({ req }) => req.user?.role === 'admin',
      onPayment: async ({ payload, payment, membership }) => {
        // e.g. thank the member, grant perks
      },
    }),
  ],
})
```

In Stripe, add a webhook endpoint `https://<your site>/api/memberships/stripe-webhook` for
`checkout.session.completed`, `invoice.paid`, `invoice.payment_failed`,
`customer.subscription.updated` and `customer.subscription.deleted`.

## Endpoints (signed-in members)

| Endpoint | Body | Result |
|---|---|---|
| `POST /api/memberships/checkout` | `{ tier }` or `{ pledges: [{ category, amount }] }`, `interval` (`month`/`year`), `wall?: { show, name }`, `renewalConsent?: { agreed, version }`, `successPath?`, `cancelPath?` | `{ url }` of Stripe Checkout |
| `GET /api/memberships/renewal-consent?interval=month` | | `{ required: false }`, or `{ required: true, text, version }` when the renewal box is on. Signed-in or not |
| `POST /api/memberships/:id/change` | `{ tier }` or `{ pledges }` | the updated membership as the caller can read it (from the next invoice) |
| `POST /api/memberships/:id/cancel` | | cancels at the end of the paid period; answers with the membership as the caller can read it |
| `POST /api/memberships/:id/portal` | `{ returnPath? }` | `{ url }` of Stripe's customer portal |
| `POST /api/memberships/:id/wall` | `{ show, name }` | the member's backers-wall choice. A manager may only send `show: false` |

Amounts are in cents. Server code can call `startCheckout`, `changeMembership`, `cancelMembership`,
`portalLink`, `myMembership`, `getBackers`, `renewalConsentFor` and `sendRenewalReminders` directly.

Only accounts in the members' collection are members: the `users` option, or `admin.user` when you
don't set it. On a site with more than one auth collection,
an account from another one never counts as the member of a membership, even when its id is the
same: it can't start a checkout (403), and it reaches memberships and payments only through
`canManage`. `startCheckout` refuses a `user` whose `collection` names another collection, and
`myMembership` takes an id, so check `req.user.collection` before passing `req.user.id`. Payload
fills in `admin.user` on a Local API `user` that has no `collection`, so when `users` is a different
collection, set `collection` on the user you pass.

When two saves reach one record at the same moment, MongoDB keeps one and refuses the other. Over REST
the refused save answers 409 (`Another change to this record was being saved at the same moment, so
this one was not saved. Try again.`) and nothing of it is stored, so send it again. This covers
saves of a single record only: Payload's own REST routes by id for the plugin's four collections,
and the wall endpoint. A bulk PATCH (one with a `where`) that meets a conflict still answers 500,
with nothing of it stored. GraphQL and the Local API pass on the database's error as before.

`change` and `cancel` call Stripe first and save the membership after. If that save loses to another
save made at the same moment, Stripe has already taken the change, so they answer 409 with
`Your change went through with Stripe. Your membership will update shortly.` Don't send it again.
Nothing of the lost save is stored, and the membership catches up when Stripe's
`customer.subscription.updated` event arrives. For that, `change` writes the new plan (tier or
pledges, and the amount) into the subscription's metadata under `membershipPlan`, in the same Stripe
call, and the webhook reads it from the subscription as Stripe holds it at that moment. Once a
subscription carries a plan there, that plan is what the membership follows, so change plans through
`change` or `changeMembership`. A plan that names a tier or category that no longer exists, or one
from another site, is left out and the membership keeps what it has. `change` also sends Stripe an
idempotency key made from the membership, the new plan and the subscription's current items, so the
same change sent to Stripe twice is one change there. `cancel` sends no key: asking twice does no
harm. `changeMembership` and `cancelMembership` throw the same 409 to server code. The clash is
logged at error level with the membership's id.

`change` and `cancel` answer with the membership read again with the caller's own access, so the body is what
`GET /api/memberships/:id` would give them. A member's answer has no `stripe` ids, no staff `notes` and no
`changingUntil`; staff get what staff can read, and still never `changingUntil`.
If that read finds nothing, or the host's read access throws, the answer is still 200 with just the id, because the change has been made by then. The log line for that throw, for a failed `scopeOf` and for a failed webhook holds the error's name only (control characters dropped, then cut to 60 characters), never its message. Every log call in the plugin goes through one wrapper, so a logger that throws doesn't change the answer, including a 409 after Stripe has taken a change and a cancel whose claim couldn't be released.

Changing plan after a cancel keeps the membership going. `change` tells Stripe not to cancel at the end of
the period, so the cancel is lifted, whoever made it, and the member has to cancel again to stop it.

One change of plan or cancel runs at a time for a membership. `change` and `cancel` (staff cancel
included, it is the same endpoint) hold the membership before they call Stripe and give it back when
they are done. A second change or cancel sent meanwhile answers 409 with
`Another change to this membership is in progress. Try again in a moment.` Nothing is sent to Stripe
for it and nothing is stored, so it is safe to send again. This also means a cancel can't be undone
by a change that was already at Stripe. The hold lasts two minutes at most, so a process that stops
halfway can't leave a membership stuck. It lives in a hidden `changingUntil` field that only the
plugin writes. It shows up in the GraphQL types, reads return null, and `where`, `sort` and
`select` on it are refused.

The hold is atomic on MongoDB, where it is tested. On Postgres and SQLite it has not been run:
`updateOne` with a `where` may be a read followed by a write there, so two claims could both win. The
`changingUntil` field also needs a migration on those adapters, or changes will fail.

On `customer.subscription.updated` the webhook reads the subscription from Stripe and takes the
status, `cancelAtPeriodEnd`, the period end and the plan from what Stripe holds at that moment. The
event's own copy isn't used, so an older event that arrives late can't undo a cancel or bring an
older plan back. A subscription event reaches only the membership that already holds that
subscription's id. Checkout links the subscription, or a paid invoice can link it first using the
membership ID in the subscription metadata. Subscription updates and deletions for any other
subscription are ignored.

## Options

| Option | Default | |
|---|---|---|
| `slugs` | `membership-tiers`, `membership-categories`, `memberships`, `membership-payments` | |
| `users` | `admin.user` | The members' auth collection |
| `canManage` | nobody | Who manages tiers, categories and memberships in the admin: `true`, or a `Where` for one site's rows. See [Access](#access) |
| `canCheckout` | always | E.g. off in development. Only `true` allows a checkout |
| `stripeSecretKey` / `stripe` | | Key, or a ready client (tests) |
| `webhookSecret` | | Signing secret of the webhook endpoint |
| `currency` | `usd` | |
| `publicURL` | `serverURL` | Origin for Stripe return links |
| `scopeField` / `scopeOf` | | Multi-site: the owner field (e.g. `tenant`) and how to read it from a request. Set both or neither. See [Sites](#sites) |
| `onPayment` | | Once per paid invoice |
| `onStatusChange` | | When a membership's status changes |
| `renewalConsent` | off | `true`, or `{ text }`: an unticked box at checkout that the member must tick. See [Renewal consent and reminders](#renewal-consent-and-reminders) |
| `renewalReminder` | off | `{ send, daysBefore? }`: one email a year before each membership's anniversary, sent by your own function. `daysBefore` defaults to 30 |
| `overrides` | | Adjust the generated collections |

## Renewal consent and reminders

Both are off unless you turn them on. They help with the rules some places have for subscriptions
that renew on their own, such as the EU, the UK and California: agreement given on its own, a record
of it, and a yearly reminder. Members already cancel online with `POST /api/memberships/:id/cancel`.
Ask your own lawyer what applies to you; this plugin doesn't decide that.

### The checkout box

```ts
membershipPlugin({
  // …
  renewalConsent: {
    text: ({ interval, scope }) => `I agree this membership renews every ${interval} until I end it.`,
  },
})
```

`text` is a string or a function of the interval and the site, at most 1,000 characters.
`renewalConsent: true` uses `I agree this membership renews every month until I end it.` (or
`every year`). If your function throws or gives no usable text, checkout answers 503 instead of
recording agreement to something unknown.

Your page asks `GET /api/memberships/renewal-consent?interval=month` for the box, shows `text` next
to an unticked checkbox, and sends what it got back with checkout:

```json
{ "tier": "…", "interval": "month", "renewalConsent": { "agreed": true, "version": "<version from the GET>" } }
```

`version` is the SHA-256 of the exact text, in hex. Checkout refuses:

- 400 with `code: "renewal_consent_required"` unless `agreed` is exactly `true`.
- 409 with `code: "renewal_consent_outdated"` when `version` is missing or isn't the current text's,
  for example because you changed the wording after the page loaded. Reload the box and ask again.

Both refusals happen before anything is saved or sent to Stripe. The codes are exported as
`RENEWAL_CONSENT_REQUIRED` and `RENEWAL_CONSENT_OUTDATED`.

When checkout goes ahead, the membership keeps `renewalConsent.agreedAt`, `renewalConsent.text` (the
exact words) and `renewalConsent.textHash`, and the hash also goes into the Stripe subscription's
metadata as `renewalConsent`. Nobody can change these through the API, and a copy of the membership
starts without them. The member and managers can read them. California asks for this record to be
kept for at least three years, so don't delete memberships sooner than that.

### The yearly reminder

```ts
membershipPlugin({
  // …
  renewalReminder: {
    daysBefore: 30,
    send: async ({ payload, membership, user, year, anniversary, currentPeriodEnd, consent }) => {
      await payload.sendEmail({ to: user.email!, subject: 'Your membership renews soon', text: '…' })
    },
  },
})
```

The plugin has no mailer of its own: `send` is yours, so use Payload's email adapter or anything
else. It gets the membership, the member's id, email and name, which membership year it is,
the anniversary date, the paid period's end and the recorded consent (or `null`).

Nothing runs by itself. Call `sendRenewalReminders(payload)` from a scheduled job once a day. Each
running membership (`active` or `past_due`, not set to end) gets one reminder per membership year,
`daysBefore` days before each anniversary of its start. Running it again, or twice at once, sends
nothing twice: each membership is claimed for its year with one conditional database write before
`send` is called. If `send` throws, the claim is given back and the next run tries again. At most
`limit` reminders go out per run (default 100, up to 1,000); the rest go next time. It answers
`{ sent, failed }` with membership ids.

On Vercel, or any host with no process that keeps running, add a cron route:

```ts
// app/api/cron/renewal-reminders/route.ts
import { getPayload } from 'payload'
import config from '@payload-config'
import { sendRenewalReminders } from '@extantape/payload-plugin-membership'

export async function GET(request: Request) {
  if (request.headers.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) {
    return new Response('Unauthorized', { status: 401 })
  }
  const payload = await getPayload({ config })
  return Response.json(await sendRenewalReminders(payload))
}
```

```json
{ "crons": [{ "path": "/api/cron/renewal-reminders", "schedule": "0 15 * * *" }] }
```

The second block goes in `vercel.json`. Vercel sends `CRON_SECRET` as the bearer token when that
environment variable is set.

The reminder record lives in two fields, `renewalReminderYear` and `renewalReminderSentAt`, that
only managers can read and only the plugin writes. Every save leaves them out. On Postgres and SQLite
they need a migration, and the claim has not been run there (see the note on `changingUntil`).

## Sites

Leave out `scopeField` and `scopeOf` on a single site. For several sites, set both: the plugin
refuses to build with only one of them.

- `scopeOf(req)` returns the request's site id as a non-empty string. Anything else counts as no
  site: `null`, an empty string, a number, or a throw. If your ids are numbers, return `String(id)`.
- With no site, checkout answers 404 (`Not found.`) before it reads anything or calls Stripe, and so
  do the member endpoints. Server code calling `startCheckout` passes `scope` the same way.
- Each membership is saved with its site, and only tiers and categories of that site can be chosen,
  at checkout and when the member changes plan. A tier or category with no site is never offered.
  A membership with no site can't be changed (404) until it has one.
- `getBackers(payload, { scope })` lists one site's wall. `getBackers(payload, { allSites: true })`
  lists every site's. Anything else throws, including both at once.
- `myMembership(payload, userId, scope)` needs the site too, and throws without it.
- `onPayment` and `onStatusChange` get the site as `scope` on `membership` and `payment`. It is `null`
  on a single site and for a row with no site, so don't treat `null` as a site.

### Multi-tenant setup

The tenant plugin assumes everyone signed in is site staff with a `tenants` row. Supporters have
none, so with its defaults they get 403 on their own memberships, their payments and the tier list,
while signed-out visitors see every site's tiers. Turn its access rule off for these four
collections and let `canManage` scope your managers:

```ts
const siteOf = (req: PayloadRequest) => siteIdFromHost(req) // your lookup; null when unknown

/** Signed-out visitors read only the request's site. */
const bySite = (c: CollectionConfig): CollectionConfig => ({
  ...c,
  access: {
    ...c.access,
    read: async (args) => {
      const base = await c.access!.read!(args)
      if (args.req.user || base === false) return base
      const site = await siteOf(args.req)
      if (!site) return false
      const here: Where = { tenant: { equals: site } }
      return base === true ? here : { and: [base, here] }
    },
  },
})

plugins: [
  membershipPlugin({
    scopeField: 'tenant',
    scopeOf: siteOf,
    // A query for site managers. A bare `true` here would give them every site.
    canManage: ({ req }) => {
      if (isPlatformAdmin(req.user)) return true
      const ids = sitesManagedBy(req.user)
      return ids.length ? { tenant: { in: ids } } : false
    },
    overrides: { tiers: bySite, categories: bySite },
  }),
  multiTenantPlugin({
    collections: {
      'membership-tiers': { useTenantAccess: false },
      'membership-categories': { useTenantAccess: false },
      memberships: { useTenantAccess: false },
      'membership-payments': { useTenantAccess: false },
    },
  }),
]
```

**Change `canManage` first.** With `useTenantAccess: false`, it is the only thing that keeps one
site's manager out of another site's members and payments. A role check that answers `true` for
managers was safe with the tenant rule on and isn't with it off.

Signed-in people can read every site's tiers and categories, so filter by site in your pages.

## Access

`canManage` decides everything a manager can do. It gets `{ req }` and answers one of three things:

- `true`: a manager of every row.
- A `Where`, such as `{ tenant: { equals: siteId } }`: a manager of only the rows it matches. Write it
  against the memberships collection and the `scopeField` of tiers and categories. For payments the
  plugin applies it through each payment's `membership`.
- Anything else is no: `false`, `null`, `0`, `''`, `1`, `'yes'`, an array, an empty `{}` or `{ and: [] }`,
  a field with no operator, an operator Payload doesn't have or the plugin doesn't take (a typo such as
  `equal` included), a value that would match every row (`like` or `contains` with nothing or only whitespace, `not_in: []`,
  `all: []`), a query that doesn't run against the memberships collection or against the tiers,
  categories or payments it is used on (an unknown field), or an
  error thrown or rejected. The request is refused cleanly, never a 500. An empty `{}` would match
  every row, so it is a no. Return `true` to mean all. The accepted operators are `equals`,
  `not_equals`, `in`, `not_in`, `all`, `exists`, `greater_than`, `greater_than_equal`, `less_than`,
  `less_than_equal`, `like` and `contains`. `in: []` is accepted and matches nothing.

Nobody who isn't signed in is a manager, whatever `canManage` says.

```ts
canManage: ({ req }) => {
  const user = req.user as { role?: string; site?: string } | null
  if (user?.role === 'admin') return true
  if (user?.role === 'manager' && user.site) return { site: { equals: user.site } }
  return false
}
```

A manager limited by a `Where` reaches only the matching memberships, payments, tiers and categories:
list, read, edit, delete, REST and GraphQL alike, and the endpoints below. A new tier or category
must match the `Where` in its own data. The plugin checks `equals`, `not_equals`, `in`, `not_in`,
`exists`, `and` and `or` there; any other operator is a no for a create. An update that names a
field your `Where` uses is checked the same way, on the stored row with the new data merged over it, so
a limited manager can't move a row out of their scope or into another one. An update that leaves those
fields alone isn't checked again.

`notes`, `stripe` and `stripeProduct` are judged row by row with the same answer, so a manager of
site A never reads site B's notes or Stripe ids, even in a list that includes site B's rows (for
example a membership they hold as a member there).

| Where | A manager | A signed-in member | Signed out |
|---|---|---|---|
| Tiers, categories | Reads; creates, edits, deletes within their scope | Reads | Reads |
| Their `stripeProduct` (field) | Reads within their scope; never writes | Never sees it | Never sees it |
| Memberships | Reads and edits within their scope, deletes within their scope | Reads their own | Nothing |
| A membership's `stripe` and `notes` (fields) | Reads and writes within their scope | Never sees them | Nothing |
| Payments | Reads and deletes within their scope | Reads their own | Nothing |
| `cancel` endpoint | A membership within their scope, on this request's site | Their own | 404 |
| `wall` endpoint | Only to hide (`show: false`), within their scope | Their own, show and name | 404 |
| A membership's `wall.show` (field, the admin form included) | Only to hide, within their scope | Through the `wall` endpoint | Nothing |
| `change`, `portal` endpoints | Never | Their own | 404 |

Only the member changes their own plan, opens their own Stripe billing portal, shows themselves on the
backers wall or sets the wall name. A manager, even one who manages everything, gets a 404 on `change`
and `portal`, and may only hide a wall entry (`show: false`, for an offensive name or a takedown
request). Managers keep `cancel`. (Decided 2026-11-23.)

This is enforced in field access too, not just in the endpoints, so editing a membership through
Payload's own REST, GraphQL or admin can't get around it. A manager can't write a membership's `user`,
`kind`, `status`, `interval`, `tier`, `pledges`, `amount`, `currency`, `label`, the period dates or the
`stripe` group, or `wall.name`, and can only set `wall.show` to `false`. Only `notes` is theirs to edit, plus hiding a wall entry.

A manager of a membership hides its wall entry in the admin form by clearing the `show` box and
saving. The box is open to them only while the entry is shown. Once it is hidden the box is
read-only, and only the member can show it again, through the wall endpoint. The wall endpoint
(`POST /api/memberships/:id/wall` with `show: false`), REST and the Local API hide an entry too. One
check decides who may hide on all of them, so the admin form allows what the wall endpoint allows.
The wall endpoint also looks the membership up on the request's site first. With `scopeField`, a
membership with no site is on no site, so the wall endpoint answers 404 for it, while a manager of
every row (`canManage` answering `true`) can still hide it through the field: the admin form, REST
or the Local API. A save
from a manager that sets `show` to `true` leaves the entry hidden and saves the other fields.
Server code that writes with `overrideAccess` (checkout, Stripe events) is unchanged. A manager can
set a category's `parent` only to a category in their scope. That is judged on the parent the row
ends up with, whether the save is a create, an update, a duplicate (which keeps the original's parent
unless the data changes it) or a restore. A save whose final parent is outside their scope is refused
with a message saying so; clear the parent or choose one they manage. If you localize `parent` through
`overrides`, every locale's parent counts: a save in one locale is refused while another locale's
parent is outside their scope, until that locale's parent is cleared or moved.

Saves to the plugin's collections send each field by its plain name, with nested fields as nested
objects. A field name that starts with a dollar sign or contains a dot is refused (400) on every save,
through any API, bulk updates, drafts and duplicates included, and from your server code with
`overrideAccess` too, since the Local API overrides access by default. The values of JSON and rich
text fields are left alone. The plugin puts this check at the front of each collection's
`beforeOperation` hooks, after your `overrides`. A plugin that runs after this one can still add its
own hook in front of it, so that hook sees the data before the check does.

A manager limited by a `Where` may restore a version of a tier, category or membership only when the
version itself matches their `Where`. A version that can't be read is refused. (Restoring a
membership by anyone other than server code fails validation, as it did before, because the fields
managers can't write aren't refilled on restore.)

If you turn on drafts for tiers or categories through `overrides`, people who aren't managers read
only published rows (and rows saved before drafts were on). A limited manager also reads drafts in
their scope, and a manager of every row reads all of them.

Saved versions are for managers only: the `versions` routes in REST, the version queries in GraphQL,
and `findVersions` and `findVersionByID` in the Local API with access on. Members and signed-out
visitors get none, and a limited manager gets only the versions that match their `Where`. This covers
all four collections, versions you turn on through `overrides` included. If your `overrides` set
`access.readVersions`, your rule is used. If they replace `access` without one, the plugin's rule is
put back, so these collections always have a rule for versions.

A server-side duplicate of a membership starts as `pending`, without Stripe ids, period dates,
`canceledAt` or `cancelAtPeriodEnd`. It also starts without the staff `notes` and off the backers
wall (`wall.show` false, no `wall.name`). Server code that wants any of these on the copy passes them
in `data`.

`stripeProduct` on tiers and categories is set only by server code (`overrideAccess`): the plugin
stores it at a row's first checkout, and your own server code (a seed or an import) may set it on
create or update. A create or update that doesn't override access ignores it. It belongs to one row,
so a duplicate starts without it, in every locale, and gets its own at its first checkout. That
includes a duplicate made by your server code. To give a copy a particular value, pass `stripeProduct`
in the `data` of a duplicate that overrides access.

Nobody creates memberships or payments directly: checkout and Stripe do. The member endpoints answer
404, not 403, to anyone who may not use them, so they don't say whether a membership exists.

Memberships' and payments' read access returns a query for members: the plugin's own "your rows"
filter. A manager's query comes only from `canManage`, and only when it passes the checks above.
`canCheckout` follows the exact-`true` rule: only `true` lets a checkout start, and anything else,
an error included, refuses it with "Memberships are not available here yet." (503).

Upgrading: a `canManage` that returned `true` or `false` works as before. One that returned an object
(it was a no) now has that object used as a query, so return `false` if you meant no.

Upgrading, `stripeProduct`: if anything other than server code writes it (the REST or GraphQL API, or
the Local API with `overrideAccess: false`), move that write to server code with `overrideAccess`,
after your own permission check. If your server code duplicates a tier or category and expects the
copy to keep the value, pass it in `data`. Rows saved earlier keep what they hold, and checkout uses
it, so check them: each value should be used by one row only, and a product the plugin created names
its row in its Stripe metadata (`payloadCollection`, `payloadId`). Where a value belongs to another
row, set it to `null` from server code (in each locale, if you localize the field). The next checkout
creates the row's own product.

Upgrading from 0.2.0, checks to run once from server code:

1. Stored products. For each tier and category with a `stripeProduct`, clear it (set `null` with
   `overrideAccess`, in each locale if you localize the field) when more than one row holds the same
   value, or when the product's Stripe metadata `payloadCollection` and `payloadId` don't name this
   collection and this row's id. Clear every row that shares a value, the first one too. The next
   checkout makes each row its own product. Running it again should find nothing.
2. Parent categories. If you use a `Where` for managers, list categories whose `parent` is outside the
   category's own scope (on another site). If you localize `parent`, check it in each locale. A limited
   manager can't save such a category until its parent is cleared or moved into their scope, so fix
   these from server code or as a manager of every row.

Upgrading, sites (only if you set `scopeField`):

1. Set `scopeOf` too, if you hadn't. Make sure it returns the site id as a string.
2. Pass a `scope` to every server call of `startCheckout` and `myMembership`. Pass `scope` or
   `allSites: true` to every `getBackers` call.
3. Find memberships that have no site, from server code. With `tenant` as your `scopeField`:

   ```ts
   const { docs } = await payload.find({
     collection: 'memberships',
     where: { or: [{ tenant: { exists: false } }, { tenant: { equals: null } }] },
     depth: 0,
     pagination: false,
     overrideAccess: true,
   })
   ```

   For a text field, also look for an empty string. For each row, first try to give it the site its
   tier or categories belong to, with
   `payload.update({ collection: 'memberships', id, data: { tenant: siteId }, overrideAccess: true })`,
   and its payments too if you added the field to them. If you can't, `cancelMembership(payload, id)`
   ends it at the close of the paid period, with no refund. To stop it now or refund, do that in
   Stripe. A member who joins again before then pays for both. A row with no site can't be managed by
   the member from any site, and it isn't on any one site's backers wall (`allSites: true` still lists
   it). A Checkout opened before the upgrade can still finish afterwards and activate a row with no
   site, so run the query again a day later.
4. Give a site to any tier or category that has none, or it won't be offered.
5. Check: a checkout with no site answers 404 and creates nothing, a checkout on a site works, and the
   query in step 3 finds nothing.

This version requires Payload 3.94.2 or later (peer range `^3.94.2`). Upgrade Payload before you
install it.

Saves to these collections, from your front end, scripts and server code alike, must use plain field
names (no leading dollar sign, no dots). Nested fields go as nested objects.

`overrides` can change a collection's `access`; if you do, your rules replace these, except that a
collection whose `access` has no `readVersions` keeps the plugin's.

## License

MIT
