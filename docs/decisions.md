# Decisions

## 2026-11-23: a manager can be limited to a set of rows

A security sweep found that `canManage` took `{ req }` and answered with a yes or no. On a site with several owners, a manager of site A who was a plain member of site B got manager rights on site B's memberships and payments, Stripe ids and staff notes included.

Decided:

- `canManage` may return `true` (every row), a `Where` (only the rows it matches) or no. Only an exact `true` or a usable `Where` counts. A list of scope ids was not added: a `Where` already says the same thing and works with whatever field the host uses.
- An empty `{}` is no, since it would match every row. A host that means all returns `true`.
- Field access for notes and Stripe fields checks the particular row against the answer.
- Owner decision, 2026-11-23: only the member opens their own Stripe billing portal and changes their own plan. `/:id/portal` and `/:id/change` are member only, for every manager. Managers keep `/:id/cancel`.
- The `Where` is written against the memberships collection. Payments get it through `membership.<field>`.
- This is breaking only for a host that returned an object from `canManage`, which used to mean no.

## 2026-11-23: the wall is the member's, and managers can't rewrite the member

- Owner decision ("Member only, managers may hide"): only the member sets `wall.show` to true or changes `wall.name`. A manager may only set `show: false`. Field access enforces it as well as the endpoint.
- Managers get no write access on `user`, `stripe`, `kind`, `status`, `interval`, `tier`, `pledges`, `amount`, `currency`, `label` and the period dates. Otherwise a manager could reassign `user` and then pass the member-only portal and change checks, or point `stripe` at another site's subscription.
- A `Where` accepts only known operators with values that can't match every row, and must run once against the memberships collection. Payload ignores some unknown operators on writes, so a typo would otherwise have allowed cross-site writes.

## 2026-11-27: versions are for managers, and a localized parent counts in every locale

- The plugin sets `readVersions` on all four collections: managers only, a limited manager only within their `Where` (rewritten for the versions collection). Members read their membership itself; version history is for managers.
- The rule is put back after `overrides` when the host's `access` has none, so turning versions on or rebuilding `access` keeps the rule. A host that sets `readVersions` keeps its own.
- When a host localizes a category's `parent`, every locale's final parent is checked. Payload doesn't tell a `beforeChange` field hook whether access is overridden, so the `beforeValidate` hook marks server-code saves; an unmarked save is checked, which can only refuse more.
- A server copy of a membership starts without staff notes and off the backers wall, like its Stripe ids and dates. Server code passes values in `data` to keep them.

## 2026-11-28: release 0.3.0 and require Payload 3.94.2

- Owner decision (D342): "Release it (Recommended)", "0.3.0 (Recommended)", "Push now (Recommended)", "Raise peer to ^3.94.2".
- The `payload` peer range is `^3.94.2`. It was `^3.80.0`. This breaks installs on an older Payload, so the CHANGELOG and README say a host must upgrade Payload first.
- npm publishing still waits for the owner's approval of the staged release.

## 2026-11-28: the Node range follows Payload 3.94.2, in 0.3.1

- Owner decision: "Fix in a 0.3.1 later (Recommended)".
- `engines.node` is `^22.23.5 || ^24.22.3 || >=26.13.1`, as in Payload 3.94.2, the oldest Payload the peer range allows. It was `>=20.9`, which named Node versions that Payload doesn't support. The version number changes when 0.3.1 is released.

## 2026-11-28: with `scopeField`, every membership has a known site

- `scopeField` and `scopeOf` are set together or not at all; the plugin refuses to build with one.
- A site is a non-empty string. Anything else from `scopeOf` or in `scope` is no site, and with no site checkout and the member endpoints answer 404 before any read or Stripe call. When a check can't tell the site, the answer is no.
- Tiers and categories count only when their own site is the membership's site; one with no site is never offered.
- The readers take a site: `getBackers` needs `scope` or an explicit `allSites: true`, and `myMembership` needs `scope`. Both throw otherwise, so a call can't list more than it asked for.
- Webhooks still record payments for a row with no site, so no payment is lost; the host gives such rows a site or cancels them (README upgrade steps).
- Hook records carry `scope`, so perks can follow the site.
- Single-site hosts are unchanged. This is breaking for multi-site hosts, so it belongs in a minor version (0.4.0).

## 2026-12-02: a manager's Where is judged on each collection, and a group is an object

- Design choice by the contributors, 2026-12-02: a failure to validate a manager's `Where` means no. The query now has to run on every collection it is used on, as well as on memberships.
- A `like` or `contains` with only whitespace counts as empty.
- `null` (or any non-object) for a group field is refused with a 400 before Payload's field hooks run, for every caller. This covers groups inside groups, in named tabs, in array rows and in host-added blocks rows. `undefined` counts as not sent.
- The parent rule for categories was already judged on the final value in 0.4.0. The new tests hold it on every route (REST, GraphQL, Local API, bulk, duplicate), and show a manager of one site never receives another site's parent or its Stripe product.

## 2026-12-03: a manager hides a wall entry from the admin form

- Design choice by the contributors, 2026-12-03. The owner decision of 2026-11-23 stands: only the member shows an entry or names it, and a manager may only hide it.
- One function, `wallShowChange`, holds that rule. The wall endpoint and the `wall.show` field's update access both call it, so the endpoint, REST, GraphQL, the Local API and the admin form can't drift apart. `membershipRole` gives the member or manager answer for a row, and the member endpoints use it too.
- Payload asks field access two different things. On a save it passes the incoming group as `siblingData`, and the new value is judged. When it works out what the admin form may edit it passes no `siblingData`. There the answer is whether flipping the stored value would be allowed, since that is all a checkbox can do. A manager gets the box while the entry is shown and loses it once hidden.
- The stored row is read for that answer. Payload can pass unsaved form values as the data at that point, and they must not open the box. A row that can't be read is no.
- No custom admin component was added. The plugin ships no client code, and Payload's own checkbox already follows field permissions.
- A manager's save that sets `show` to `true` is still dropped quietly by field access while the other fields save. Turning that into an error would also refuse a manager's notes edit made from a form that carries the stored `true`.

## 2026-12-19: opt-in renewal consent and a yearly reminder, in 0.6.0

- Asked for by a host site for EU, UK and California subscription rules (separate agreement, a record kept at least three years, a yearly reminder). Both options are off by default, so existing hosts see no change.
- The page sends back the SHA-256 of the wording it showed, and checkout refuses a version that isn't the current wording's (409). That way the stored hash is the wording the member actually saw, even if the host changes it mid-checkout.
- The exact text is stored next to the hash, so the record stands on its own if the host later changes or loses the wording.
- No built-in mailer and no worker: the host supplies `send` and calls `sendRenewalReminders` from its own schedule. The plugin ships no client code and stays free of an email dependency.
- Exactly once per membership year comes from a conditional database write that claims the year before `send` runs; a failed send gives it back. When giving it back fails too, that year is skipped rather than risk a second email.
- The record is two flat fields, `renewalReminderYear` and `renewalReminderSentAt`, stripped from every save. A group stripped the same way was written back empty by Payload, which would have reset the claim.
- The membership year counts from `startedAt` (or `createdAt`), so monthly members get a yearly reminder too. Memberships set to end get none.

## 2027-01-01: members are accounts in the members' collection, in 0.6.1

- From a security review, directed by the head of software. Payload ids are unique only within one collection, so the member check compares the account's collection with the `users` option (default `admin.user`) as well as its id.
- Managers are unchanged: `canManage` decides for any account, whatever its collection.
- `startCheckout` refuses a `user` that names another collection, and accepts one with no `collection`, because server code may pass a document that carries none. `myMembership` takes a bare id, so the README asks hosts to check `req.user.collection` first.
