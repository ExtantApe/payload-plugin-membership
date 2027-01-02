# Changelog

## Unreleased

**Security release: no. Host action: Postgres and SQLite sites: create and run a migration for the new hidden field on payments.**

- Concurrent `invoice.paid` deliveries are now also tested on SQLite with Payload 3.97.0. Postgres remains untried.

### Fixed

Paid invoices now keep numeric relationship IDs when recorded on Postgres and SQLite. Regression coverage uses SQLite with Payload 3.97.0. Postgres is untried.

Stripe webhooks retry transient MongoDB write conflicts with a short backoff. A retry can finish crediting a saved payment and deliver its callbacks once.

A paid invoice that arrives before the checkout webhook now links the subscription and records the payment. A repeated or delayed checkout keeps the paid membership active.

**Tested** on GitHub CI: typecheck, build and the full suite (261 passed, 1 skipped), with new tests for delivery order, retries, duplicate events and overlapping writes.

**Not-tested:** Postgres, real Stripe, and whether the new tests fail without the change.

## 0.6.1 (2027-01-01)

**Security release: yes. Host action: update, above all sites with more than one auth collection. Multi-tenant sites should also read [Multi-tenant setup](README.md#multi-tenant-setup).**

### Fixed

- Only accounts in the members' collection (the `users` option, `admin.user` unless you set it) count as members. The member endpoints, the wall name and show rules, and reads of memberships and payments now check the account's collection as well as its id. Accounts in other collections reach memberships only through `canManage`, as before.
- Checkout answers 403 to an account from another auth collection. `startCheckout` refuses a `user` whose `collection` names another collection; a user object without `collection` is taken as a member account, as before.

### Docs

- README: which accounts are members, and that `myMembership` takes an id in the members' collection.
- README: how to set up Payload's multi-tenant plugin so supporters can read their own memberships and list tiers, with the `canManage` change that must come with it.

### Tested

- New tests on a site with `users` and `admins` auth collections whose accounts share ids: the member endpoints, reads of memberships and payments, checkout from the endpoint and from `startCheckout`, a manager with a member's id, and a manager keeping what `canManage` gives. Members and single-collection sites behave as before in the existing tests; one existing test now passes `collection` on its user, as Payload does.
- The full suite, typecheck and leak check pass on MongoDB, and the new tests fail without the change. Postgres and SQLite remain untested.

## 0.6.0 (2026-12-30)

**Security release: no. Host action: none.** Both new options are off unless you set them.

### Added

- `renewalConsent`: an unticked box at checkout, with wording you set (`true` for the plugin's own). Checkout refuses with 400 and `code: "renewal_consent_required"` unless the member ticked it, and with 409 and `code: "renewal_consent_outdated"` unless the request carries the SHA-256 of the wording shown now. Nothing is saved or sent to Stripe on a refusal. `GET /api/memberships/renewal-consent?interval=month|year` gives the page the wording and its version.
- The membership records the agreement: `renewalConsent.agreedAt`, the exact `text` and its `textHash`. Nobody can change them through the API, and a copy starts without them. The hash also goes into the Stripe subscription's metadata.
- `renewalReminder: { send, daysBefore? }` and `sendRenewalReminders(payload, { now?, limit? })`: one reminder per membership year, `daysBefore` (default 30) days before each anniversary, sent through your own function. Each membership is claimed for its year with one conditional write before sending, so repeated or overlapping runs send once. A failed send gives the claim back. The README shows a Vercel cron route for hosts with no long-running process.
- Error bodies from the endpoints now carry `code` when the error has one.
- Exports: `renewalConsentFor`, `renewalTextVersion`, `defaultRenewalText`, `sendRenewalReminders`, `RENEWAL_CONSENT_REQUIRED`, `RENEWAL_CONSENT_OUTDATED`, and the types `RenewalConsentRecord`, `RenewalReminderArgs` and `RenewalReminderResult`.

### Tested

- With both options on: an unticked box (missing, `false`, `"true"`, `1`) and a missing or stale version are refused with their codes and create nothing; a ticked box stores the time, text and hash and puts the hash in Stripe's metadata; host wording that is empty, blank, too long, not a string or throws gives 503; the REST endpoints answer the same; an admin's API write to the consent is dropped and a copy starts empty. Reminders: none before the window, one per year over several runs, year 2 a year later, one from two runs at once, a whole-document save doesn't reset the record, a failed send is retried next run, ending, canceled and pending memberships get none, `limit` holds, the consent is passed to `send`, members can't read the record, and 29 February starts. With both off: checkout ignores an answer sent anyway and records nothing, the GET says no box, and `sendRenewalReminders` throws. Bad option values stop the build. The suite is 241 tests (222 before).
- Not tested: real email, a real Vercel cron run, Postgres and SQLite (the two reminder fields need a migration there, and the claim may not be atomic).

## 0.5.7 (2026-12-04)

The `v0.5.6` tag was pushed by mistake on a commit still versioned 0.5.5. Its release run stopped at the version check, so 0.5.6 was never published. This release carries the changes meant for it.

**Security release: no. Host action: none.**

### Fixed

- The log lines for a failed `scopeOf`, a failed re-read after `change` or `cancel`, and a failed webhook now hold the error's name only, cut to 60 characters. The webhook line used to carry the whole error.
- The two log lines in `change` and `cancel` that were still written directly now go through the same safe wrapper: the one for a claim that couldn't be given back, and the one for a save that lost to another save after Stripe took the change. A logger that throws no longer turns a 200 into a 500 or the 409 "went through with Stripe" into a 500. The line for a plan on the subscription that names a tier or category that isn't available is wrapped too. Every logger call in the plugin now goes through that wrapper.
- Control characters (line breaks, escape codes and the rest of C0, DEL and C1) are dropped from the error's name before it is cut to 60 characters, so a name can't fake a second log line.
- Reading the error's name or calling the logger can no longer make those paths throw. `change` and `cancel` always answer 200 with `{ "membership": { "id" } }` once Stripe and the record have changed, even when the error's `name` getter throws or the logger throws.

### Tested

- `change` and `cancel` with a re-read that throws an error whose `name` getter throws, with a logger that throws, and with a 500-character name: 200 with only the id, Stripe changed once, and the logged text has `Error` or the first 60 characters. The log assertions now check the raw logger arguments.
- A webhook whose handling throws: 500, and the raw logger arguments are the error's name and the event type, with no error object and no message. 
- `change` and `cancel` with a logger that throws while a failed claim release is logged, and while a lost save is logged: the same status and body as with a working logger, Stripe changed once, and the release is still tried. Error names with line breaks, escape codes and other control characters, with and without a long run after them. The suite is 222 tests (214 before). Not tested: GraphQL, Postgres and SQLite, a logger that throws on the webhook path and on `scopeOf` (same wrapper, no test of their own), and the log line for a plan that names an unavailable tier or category.

## 0.5.5 (2026-12-04)

**Security release: no. Host action: none.**

### Fixed

- When the re-read for a `change` or `cancel` answer throws, the log line now holds the membership's id and the error's name only, never the error itself. 0.5.4 logged the whole error, which can carry host data in its message.

### Tested

- `change` and `cancel` with a read access that throws on the re-read: the log line has the id and the error's name but not its message. The suite is 207 tests. Not tested: GraphQL, Postgres and SQLite. A host error whose `name` getter throws can still make the log call throw.

## 0.5.4 (2026-12-04)

**Security release: no. Host action: none.**

### Fixed

- `change` and `cancel` answered 500 when the host's read access threw while the answer was being built, although Stripe and the membership had already changed. They now answer 200 with `{ "membership": { "id" } }`, the same as when the membership can't be read. The throw is logged at error level with the membership's id. Failures before the change are passed on as before, and the hold is still given back.

### Tested

- `change` and `cancel` with a read access that throws on the re-read: 200, body exactly the id, Stripe changed once, the record changed, no hold left. Not tested: GraphQL, Postgres and SQLite.

## 0.5.3 (2026-12-04)

**Security release: no. Host action: none.** A host that passes its own `stripe` client gets a third argument (`{ idempotencyKey }`) on `subscriptions.update`, which Stripe's own client accepts.

### Fixed

- `change` and `cancel` no longer answer 500 when their save meets another save to the same membership at the same moment. Both call Stripe before they save, so at that point Stripe has taken the change. They now answer 409 with `Your change went through with Stripe. Your membership will update shortly.` Nothing of the lost save is stored. `changeMembership` and `cancelMembership` throw the same 409. The clash is logged at error level with the membership's id. Any other failure of the save is passed on as before.
- The membership then catches up from Stripe. `change` writes the new plan (kind, tier id, pledge amounts and the amount) into the subscription's metadata under `membershipPlan` in the same Stripe call, split across `membershipPlan1` and so on when it is longer than 500 characters. On `customer.subscription.updated` the webhook brings that plan into the membership, with its label, when the two differ. It reads the plan from the subscription as Stripe holds it at that moment, so an older event delivered late doesn't bring an older plan back. A plan that isn't in the shape the plugin writes, or that names a tier or category that is gone or belongs to another site, is left out, and the status and dates are still taken. `cancelAtPeriodEnd` was already taken from that event.
- `change` sends Stripe an idempotency key made from the membership id, the new plan and the subscription's current item ids. The same change sent to Stripe twice against the same items is one change there. `cancel` sends no key.
- Two changes of plan to one membership at the same moment could both reach Stripe, each swapping the same items, and leave the subscription billing both. `change` now holds the membership before it calls Stripe: one conditional database write sets a new hidden `changingUntil` date only when no hold is running. A second change meanwhile answers 409 with `Another change to this membership is in progress. Try again in a moment.`, with nothing sent to Stripe and nothing stored. The hold is given back when the change ends, whether it worked or failed, and runs out after two minutes if the process stops first. `changeMembership` throws the same 409.
- An older `customer.subscription.updated` event delivered late could undo a cancel, because the status and `cancel_at_period_end` were taken from the event. The webhook now reads the subscription from Stripe on that event and takes the status, the cancel flag, the period end and the plan from what Stripe holds at that moment. An update for a subscription Stripe no longer returns is ignored. `customer.subscription.deleted` is still taken as sent.
- A subscription event could reach a membership through `metadata.membership` when no membership held that subscription's id, and write its plan and status. A subscription event now reaches only the membership whose stored `stripe.subscription` equals the event's subscription id. Anything else is ignored.
- A cancel racing a change of plan was silently undone: the cancel took no hold, so a change already at Stripe then sent `cancel_at_period_end: false`, and Stripe and the record both ended up not cancelling while the cancel had answered 200. `cancel` now takes the same hold as `change`, with the same conditional write, the same two-minute limit and the same release when it ends. A cancel sent during a change, and a change sent during a cancel, answer 409 with `Another change to this membership is in progress. Try again in a moment.`, with nothing sent to Stripe and nothing stored. A staff cancel goes through the same endpoint and is held the same way. `cancelMembership` throws the same 409.

- `change` and `cancel` answered 200 with the membership as saved with full access, so a member got back the Stripe customer, subscription and checkout ids, the staff `notes` and the live `changingUntil`. They now read the membership again with the caller's own access, so the body is exactly what `GET /:id` gives that caller. A member's body leaves out those fields; staff get what staff can read. `changeMembership` and `cancelMembership` still return the saved document to server code. No other endpoint returns a membership.

### Changed

- Documented: changing plan after a cancel lifts the cancel, because `change` sends `cancel_at_period_end: false`. The behavior is unchanged and now pinned by a test.

- Once a subscription carries `membershipPlan`, the webhook makes the membership follow it. A plan field written straight to a membership by server code, without `changeMembership`, is replaced at the next subscription event. Subscriptions that have never been through `change` carry no plan and are untouched.
- The webhook makes one Stripe call (a subscription read) for every `customer.subscription.updated` event that matches a membership.
- A `customer.subscription.updated` event that arrives before `checkout.session.completed` is ignored. The checkout event already reads the subscription's status and period end from Stripe.
- Memberships have a new hidden date field, `changingUntil`. Nobody can read or set it through the API, and saves leave it alone. On Postgres or SQLite it needs a migration like any new field.

### Tested

- Answers of `change` and `cancel`: a member's 200 body has none of the fields whose read access is limited (taken from the collection's config, so a field added later is covered), shows no staff note or Stripe id, and equals the member's own `GET /:id`. A staff cancel answers with what staff can read, without `changingUntil`. A change after a cancel lifts the cancel in Stripe and the record, and a second cancel puts it back. Not tested: GraphQL, Postgres and SQLite.
- `test/change-same-moment.test.ts` (27 tests) on an in-memory MongoDB replica set with a fake Stripe that honors idempotency keys, through Payload's REST routing.
- Clash after Stripe: a change of plan paused inside its transaction while a staff note commits answers 409 with the message, makes one Stripe update with the plan and a key, leaves the record as the note left it and on the old plan, logs the clash with the membership's id and gives the hold back. The webhook then brings in the new plan and label and keeps the note. The same with the webhook arriving while the change is paused, for a pledge to 20 categories whose plan spans several metadata values, and for a cancel (one Stripe update, no key). A made-up failure that is no clash stays a 500 with no detail.
- One change at a time: with the first change held inside its call to Stripe, a second one (the same change, then a different one) answers 409 with the in-progress message, makes no Stripe call of any kind and leaves the record equal to what it was. Two different changes sent in parallel, eight rounds: one answers 200 and one 409, Stripe gets exactly one update, and the subscription's one item, the record and the record after the webhook all show the winner's plan. A hold still running refuses a change and isn't taken away by the refusal. A hold one second past its time doesn't block. The hold is given back after Stripe fails and isn't taken for a bad choice. Staff can't set the field over REST, it isn't shown to staff or the member, and a staff save leaves a running hold as it is. With the claim switched off these tests fail.
- Late events: after a cancel, an older event (with the cancel flag missing, then false) leaves the membership cancelling, with every stored field but `updatedAt` equal. An event that says active and not cancelling, while Stripe holds past due, cancelling and a later period end, stores what Stripe holds. An update for a subscription Stripe no longer returns is ignored and changes nothing. An older event after a newer change of plan leaves the newer plan.
- Another subscription: an updated and a deleted event for a different subscription, naming the membership in metadata and carrying a Gold plan and a canceled status, are ignored, and the record equals what it was. So is an event with no subscription id. The membership's own subscription still reaches it.
- Fourteen plans the plugin wouldn't have written, or that name a missing tier or category, change no plan while the status is still taken.
- `test/site-scope.test.ts`: on a two-site host the webhook leaves out a plan whose tier is on another site or on no site, with the tier, amount and label unchanged, and takes a plan whose tier is on the membership's own site.
- A cancel and a change of plan at the same moment: a cancel sent while a change is at Stripe answers 409 with nothing sent and the record unchanged, and the change then finishes with Stripe and the record both not cancelling. A staff cancel is refused the same way. A change sent while a cancel is at Stripe answers 409 and the cancel stands in Stripe and on the record. Ten parallel rounds of one cancel and one change, in both send orders: always one 200 and one 409, one Stripe update, the hold given back, and Stripe and the record agree, with a 200 cancel never undone, before and after the next subscription event. The cancel clash tests now also check the hold is given back. The new tests fail without the cancel hold.
- The full suite (205 tests in 13 files) passed three times in a row.

### Not tested

- Real Stripe: its idempotency replay, its metadata limits, and the order and timing of its events. The fake stands in for all three.
- The hold on Postgres or SQLite. It is one conditional update through Payload's database adapter, and only the MongoDB adapter was run. The `change` and `cancel` endpoints under a clash on those databases (their conflict codes aren't recognized), and a MongoDB server outside the in-memory one.
- A hold running out while its change is still inside a Stripe call that takes longer than two minutes.

## 0.5.2 (2026-12-04)

Not a security release. Host action: none.

### Fixed

- Two REST saves to one record at the same moment no longer end in a 500. MongoDB keeps one save and refuses the other with a write conflict (code 112); the refused one now answers 409 with `Another change to this record was being saved at the same moment, so this one was not saved. Try again.` Nothing of the refused save is stored and its `afterChange` hooks don't run, so the caller can send it again. This holds on Payload's REST routes for tiers, categories, memberships and payments, and on `POST /api/<memberships>/:id/wall`. The plugin doesn't retry the save itself, because a host's hooks may already have run for it. A host's own `afterError` hook on these collections still runs after the plugin's and can answer differently. Payload still logs the database's error.
- The conflict is recognized by MongoDB's code 112 or its code name `WriteConflict` only, never by the text of a message, so another error that mentions a write conflict keeps its own answer.
- The 409 covers saves of a single record. A bulk PATCH (one with a `where`) that meets a conflict still answers 500, with nothing of it stored.
- Unchanged: GraphQL and the Local API pass on the database's error. The `change` and `cancel` endpoints catch their own errors and still answer 500 on a write conflict; they call Stripe before they save, so they need their own fix.

### Fixed (docs)

- The README said one check decides every way of hiding a wall entry. That check decides who may hide, but the wall endpoint also looks the membership up on the request's site first. With `scopeField`, a membership with no site gets a 404 from the wall endpoint on every site, while a manager of every row can hide it through the field (the admin form, REST or the Local API). The README now says so. The behavior is unchanged: the 404 is the rule that a membership with no site isn't found from any site, and the field stays open so a manager of every row can still take a name off a stray row.

### Tested

- `test/manager-scope.test.ts`: on a membership with no site, the wall endpoint answers 404 from two sites and from no site for a manager of every row and for the member, with the wall unchanged; a manager limited to one site can't hide it over REST; a manager of every row hides it over REST, the name stays as it was, and sending `show: true` leaves it hidden.
- `test/same-moment.test.ts` (8 tests): a 400 from a host hook whose message mentions `WriteConflict` stays a 400 with its own message and saves nothing; a bulk PATCH paused while a single edit commits answers 500 and the record equals what the single edit left.
- The other six tests in that file run against an in-memory MongoDB replica set, through Payload's REST routing: a staff edit paused inside its transaction while a second edit commits answers 409 with the message, the record equals what the second edit left (`updatedAt` included), no `afterChange` ran for it, the host's `afterError` hook saw the error, and the same edit sent again saves; the same for the wall endpoint and for a tier; ten edits at once, for 12 rounds, each answer 200 or 409, the record ends as one of the edits that answered 200, and `afterChange` ran once per 200; a made-up failure that is no conflict stays a 500 with no detail, a signed-out edit 403 and a bad value 400, with nothing saved. Without the fix a round gave one 200 and nine 500s. The full suite (177 tests in 12 files) passed three times in a row.

### Not tested

- Postgres and SQLite, which report a conflict with other codes and aren't recognized here. A MongoDB server outside the in-memory one, a sharded cluster, REST through a running web server, deletes at the same moment, two bulk edits at the same moment, GraphQL, the wall difference in the admin form in a browser, and the `change` and `cancel` endpoints under a conflict.

## 0.5.1 (2026-12-04)

### Changed (the backers wall in the admin form)

- A manager of a membership can hide its backers wall entry in the admin form: while the entry is shown, the `show` box is open to them, and clearing it and saving hides the entry. Before, the box was read-only for a manager whenever the entry was shown, and hiding took the wall endpoint, REST or the Local API. Once an entry is hidden the box is read-only for a manager. Only the member shows it again, through the wall endpoint.
- The permission rule is unchanged: the member sets anything, a manager who reaches the row may only set `show` to `false`, and nobody else changes it. The wall endpoint and the field's access now call one function for it (`wallShowChange` in `src/access.ts`). The admin form's answer comes from the stored row, so unsaved form values can't open or close the box.
- A save from a manager that sets `show` to `true` still leaves the entry hidden and saves the other fields, as before. `wall.name` stays the member's alone.
- The field's description in the admin says who can clear the box and who can show an entry again.

### Fixed (docs)

- The 0.5.0 entry gave two counts for `test/site-routes.test.ts`. It has 14 tests.
- The 2026-12-02 entry in `docs/decisions.md` reads as a design choice by the contributors. It had no deciding party.

### Tested

- `test/manager-scope.test.ts` (6 new tests, 30 in the file), on a two-site host with no tenant plugin, an in-memory MongoDB and a fake Stripe. The admin form's two steps run in-process: Payload's document permissions (`POST /api/memberships/access/:id`) and the multipart save with `_payload`. A manager of the row gets the box while the entry is shown, hides it with a form save, a REST PATCH and the Local API, and loses the box once it is hidden, whatever the unsaved form values say. A manager's save with `show: true` leaves the entry hidden, and the wall endpoint answers 403 `Only the member can do that.` A manager of another site, a manager whose `canManage` answer stops counting, a signed-out caller and another member are refused (403 `You are not allowed to perform this action.` on a save, 404 `Not found.` on the wall endpoint) with the row unchanged. A member gets no admin save on their own row. A manager of every row hides and can't show, as before. A manager who is the member counts as the member. Loosening the shared rule by hand made five tests fail, in the endpoint tests and the field tests alike.
- Full suite (168 tests in 11 files), typecheck, build and the leak check, on Payload 3.94.2 with Node 26.13.0.

### Not tested

- The admin screens in a browser. Whether the box renders as open or read-only was checked only through the permissions Payload hands the form. GraphQL for this change (it runs the same field access). Real Stripe, and databases other than MongoDB.

## 0.5.0 (2026-12-03)

### Fixed (access rules)

- A `like` or `contains` in a manager's `Where` that holds only whitespace (or zero-width characters) is refused like an empty one, since it matches nearly every row. The manager is then no manager.
- A manager's `Where` must run on each collection it is used on (tiers, categories, memberships, payments), not only on memberships. A query that can't run on one of them, for example a field only memberships have, gives no manager rights there and a clean refusal, never a 500.
- A save that sends `null` (or any non-object) for a group field, such as `wall: null` on a membership, is refused with a 400 instead of failing with a 500, through every route, and nothing is saved. This covers every group field: nested groups, groups in named tabs, groups in array rows and groups in a host-added blocks row (found through the block's `blockType`, listed on the field or by reference). A key set to `undefined` counts as not sent, on the Local API too.
- The memberships admin description no longer says a manager can edit the wall name. In the admin form a manager's `wall.show` box is read-only, since field access can't know the new value at display time; the README says to hide through the wall endpoint.

### Tested

- `test/site-routes.test.ts` (14 tests) on a two-site host: a category's `parent` from another site refused on create, update, bulk update, duplicate and a stray stored parent, over the Local API, REST and GraphQL, with row counts and the stored parent unchanged; a manager of site A refused on site B's memberships, payments, tiers and categories for read, edit, delete (single and bulk), fields and the plugin's endpoints, with no Stripe call; whitespace-only `like` and `contains`; a Where that runs only on memberships; `wall: null` over REST, GraphQL, the Local API and the wall endpoint; `null` in a nested group and in a tab group (400, row unchanged, objects still save); `wall: undefined` as not sent; and, in a host-added blocks field, `null`, `[]`, `'x'` and `0` for the blocks value, the row and the group (a bad group gives 400 `style must be an object.` over REST and the Local API with nothing written; a bad blocks value or row gets no 500; a valid row saves). Not tested for blocks: Payload's own handling of a bad blocks value or row (it answers 200 for `null`, `[]`, `0` and a non-object row, and 400 for `'x'`), which the guard leaves alone. Not tested: real Stripe, databases other than MongoDB, and the admin screens in a browser.

## 0.4.0 (2026-11-28)

### Changed (breaking for hosts that set `scopeField`)

Single-site hosts (no `scopeField`) need no changes. Hosts with several sites should upgrade and then follow the steps below.

- The plugin refuses to build when only one of `scopeField` and `scopeOf` is set. Set both or neither.
- `scopeOf` returns the site id as a non-empty string. Anything else (`null`, an empty string, a number, a throw) is no site. Return `String(id)` if your ids are numbers.
- With no site, `POST /api/<memberships>/checkout` and `startCheckout` answer 404 (`Not found.`) before they read anything or call Stripe. Server code must pass `scope` to `startCheckout`.
- Only tiers and categories of the membership's own site can be chosen, at checkout and on a change of plan. A tier or category with no site is not offered. `changeMembership` answers 404 for a membership with no site.
- `getBackers` takes `{ scope }` for one site or `{ allSites: true }` for every site, and throws for anything else. `myMembership` throws without a `scope`.

### Added

- `scope` on the `membership` and `payment` that `onPayment` and `onStatusChange` receive: the membership's site, or `null` on a single site and for a membership with no site.

**Upgrade steps for hosts with `scopeField`.** Set `scopeOf` if you hadn't. Pass a `scope` to every `startCheckout` and `myMembership` call, and `scope` or `allSites: true` to every `getBackers` call. Then, from server code, find memberships with no site (the README has the query), and give each its site (and its payments, if you added the field there). Where you can't, `cancelMembership` ends a membership at the close of the paid period, with no refund. To stop one now or refund, do that in Stripe. A member who joins again before then pays for both. Run the query again a day later, because a Checkout opened before the upgrade can still finish. Give a site to any tier or category without one. To check: a checkout with no site answers 404 and saves nothing, a checkout on a site works, and the query finds nothing. The README's Sites section and upgrade steps have the details.

### Tested

- `test/site-scope.test.ts` (17 tests) against an in-memory MongoDB and a fake Stripe, on a host with `scopeField` and `scopeOf` and no tenant plugin: the build refusals; checkout over REST and the Local API with no site, an empty or blank string, a number or an object, answering 404 with no row saved and no Stripe call; only the site's own tiers offered; the site on memberships, payments and hook records; `changeMembership` on a row with no site; `getBackers` and `myMembership` with and without a site; the README's query for rows with no site, the member endpoints on such a row, cancelling it and giving it a site, and a webhook payment for it. A single-site host checks out, reads and changes plans with no scope, and the existing single-site tests pass unchanged. `test/upgrade.test.ts` and `test/stripe-product.test.ts` now set `scopeOf` and pass a scope. The tests' MongoDB now binds to 127.0.0.1 without a Unix socket. Full suite (148 tests in 10 files) twice, typecheck, build and the leak check, on Payload 3.94.2 with Node 26.13.0. Not tested: real Stripe, databases other than MongoDB, a host whose site ids are numbers, and an upgrade of a real database with rows that have no site.

## 0.3.1 (2026-11-28)

### Changed (Node versions)

- `engines.node` is now `^22.23.5 || ^24.22.3 || >=26.13.1` (it was `>=20.9`), the same range as Payload 3.94.2, the oldest Payload this plugin allows. A host must run one of those Node versions: 22.23.5 or a later 22, 24.22.3 or a later 24, or 26.13.1 or newer. On any other version a package manager warns, or refuses to install if it enforces `engines`.
- The README has a status note near the top: what has and hasn't been tested, and the Payload and Node versions you need. The Install section names the Node range too.
- Tested: `test/engines.test.ts` (2 tests) checks that the range matches the installed Payload's while that Payload is the peer minimum (skipped otherwise), and that the lockfile's matches. `npm ci`, typecheck, 131 tests in 9 files run twice, build and the leak check, on Payload 3.94.2 with Node 26.13.0, which is just below the new range (npm warned). Not tested: this change on a Node version inside the range (CI uses Node 24), Node 22, Node 26.13.1 or newer, and an install with `engines` enforced.

## 0.3.0 (2026-11-28)

### Requires Payload 3.94.2 or later (breaking for hosts on older Payload)

- The `payload` peer range is now `^3.94.2` (it was `^3.80.0`). A host on an older Payload must upgrade Payload to 3.94.2 or later before installing this version.

### Changed (breaking for hosts that write `stripeProduct` outside server code)

- `stripeProduct` on tiers and categories is set only by server code (`overrideAccess`): the plugin's checkout, and the host's own seeds and imports. A create or update that doesn't override access ignores it. Managers still read it within their scope.
- A duplicate of a tier or category starts without `stripeProduct`, in every locale, whoever makes the copy, the host's server code included. The copy gets its own product at its first checkout. A value passed in the `data` of a duplicate that overrides access is kept.

**Upgrade note.** If your site writes `stripeProduct` through the REST or GraphQL API, or the Local API with `overrideAccess: false`, move that write to server code with `overrideAccess`, after your own permission check. If your server code duplicates a tier or category and expects the copy to keep the value, pass it in `data`. The upgrade doesn't change stored rows, and checkout uses what they hold, so check that each value is used by one row only. A product the plugin created names its row in its Stripe metadata (`payloadCollection`, `payloadId`). Where a value belongs to another row, set it to `null` from server code (in each locale, if you localize the field), and the next checkout creates the row's own product.

### Changed (access rules)

- Saves to the plugin's collections send plain field names. A field name that starts with a dollar sign or contains a dot is refused (400) on create, update (single, bulk and draft) and duplicate, through every API, server code with `overrideAccess` included (breaking for server code that saved dotted paths; send nested objects). JSON and rich text values are left alone. The plugin adds the check at the front of each collection's `beforeOperation` hooks, after `overrides`; a plugin that runs after this one can still add a hook in front of it.
- A category's `parent` is judged on the value the row ends up with, on create, update, duplicate and restore, and a save whose final parent is outside a limited manager's scope is refused with a message. Behavior change: a limited manager can't save a category whose stored parent is outside their scope until the parent is cleared or moved.
- When a host localizes a category's `parent`, every locale's final parent must be in a limited manager's scope.
- A limited manager may restore a version only when the version matches their scope. A version that can't be read is refused.
- With drafts turned on for tiers or categories through `overrides`, anyone who isn't a manager reads only published rows; limited managers also read drafts in their scope.
- Saved versions of all four collections are read by managers, a limited manager only within their `Where` (REST `versions` routes, GraphQL version queries, `findVersions` and `findVersionByID`). Versions a host turns on through `overrides` are covered, and if `overrides` replace `access` without `readVersions`, the plugin's rule is put back. A host that sets `readVersions` keeps its own.
- A server duplicate of a membership starts as `pending` with no Stripe ids, dates or cancel flags, no staff `notes`, and off the backers wall. Server code can pass any of them in `data`.

**Upgrade from 0.2.0.** Run once from server code: clear any stored `stripeProduct` that more than one row holds or whose Stripe metadata doesn't name its own row, and find categories whose parent is outside their own scope, in each locale if you localize it, and fix them. Make sure saves send plain field names. Upgrade Payload to 3.94.2 or later first, since this version requires it. The README has the steps.

### Tested

- `test/write-guard.test.ts` (15 tests) on a host with drafts on tiers and categories and versions on memberships: field names with a dollar sign, a dot or a NUL refused on create, update (single, bulk, draft) and duplicate through the Local API with access on and off, REST JSON and REST form data, with stored rows unchanged; GraphQL in-process through `@payloadcms/graphql` (now a dev dependency); ordinary saves, webhooks, server code and cancel still work; a category's parent on duplicate, update and restore; restore scope for tiers, categories and memberships, and a missing version; draft reads for anonymous users, members and managers; a server duplicate of a membership. The field-name tests use names of fields the collections don't define.
- `test/upgrade.test.ts` (3 tests): rows written straight to the database in the 0.2.0 shape, read and edited with this version, plus the README's product clean-up (against a fake Stripe product list) and the parent fix.
- `test/stripe-product.test.ts` against an in-memory MongoDB and a fake Stripe, on a plain host and on one with localization (the field localized too) and drafts turned on through `overrides`: create, update (single and bulk) and duplicate through the Local API with access on and REST, by a site manager and an all-rows manager, with and without data, with per-locale values; duplicate by server code; server create, update and a value passed to duplicate; checkout giving a copy its own product once and reusing it.
- `test/version-reads.test.ts` (6 tests) on a host with two locales, versions on all four collections, a localized category parent, and a payments override that rebuilds `access`: version reads through REST (list and by id), GraphQL (list and by id) and the Local API for two members, a signed-out caller, a limited manager of each site and an all-site manager; restores by a member and a signed-out caller; the localized parent on duplicate (Local API and REST), update (one locale and all), restore, after clearing a locale, and by server code. Removing each part of the change (the rule put back after `overrides`, the version query rewrite, the per-locale check, the server-code mark) makes at least one test fail.
- 129 tests in 8 files, run twice, plus typecheck, build, the leak check and `npm pack --dry-run`, on Payload 3.94.2 (with `@payloadcms/db-mongodb`, `@payloadcms/graphql` and `@payloadcms/plugin-multi-tenant` 3.94.2) and Node 26.13.0.

### Not tested

- GraphQL over HTTP (only in-process), the admin UI in a browser (including its version history view for managers), real Stripe, database adapters other than MongoDB, Payload versions other than 3.94.2, Node versions other than 26.13.0, a host that sets `readVersions` itself, an upgrade of a real 0.2.0 database (only rows written in its shape), and restoring a membership by a manager (it fails validation, unchanged).

## 0.2.0 (2026-11-26)

### Changed (breaking for hosts that return an object from `canManage`)

- `canManage` can now return a `Where` as well as `true` or `false`. A `Where` limits the manager to the rows it matches, on memberships, payments (through each payment's `membership`), tiers, categories, the `notes`, `stripe` and `stripeProduct` fields, and the `cancel` and `wall` endpoints. Before, a manager of one site who was a plain member of another site got manager rights on the other site's memberships and payments, Stripe ids and notes included. An object that used to count as no is now used as a query, so a host returning one should return `false`.
- Only an exact `true` or a usable `Where` counts. `null`, `0`, `''`, `{}`, `{ and: [] }`, arrays, a field with no operator, a throw and a rejection are all no. An empty `{}` is no because it would match every row; return `true` to mean all.
- A new tier or category from a limited manager must match their `Where` in its own data (`equals`, `not_equals`, `in`, `not_in`, `exists`, `and`, `or`; any other operator is a no).
- An update by a limited manager is matched in memory against the stored row with the new data merged in, so a row can't be moved out of scope or into another site (memberships, tiers, categories; payments aren't writable).
- Only known operators count in a `Where` (`equals`, `not_equals`, `in`, `not_in`, `all`, `exists`, the four comparisons, `like`, `contains`). A typo such as `equal` used to be ignored by Payload on writes, so a manager could write across sites; it is now a no. Values that match every row (`like: ''`, `contains: ''`, `not_in: []`, `all: []`) are refused, and a Where must run against the memberships collection once (a throw is a no), so a bad answer is a clean refusal, never a 500.
- Managers can no longer write a membership's `user`, `kind`, `status`, `interval`, `tier`, `pledges`, `amount`, `currency`, `label`, period dates or `stripe` group (field access), which closed a way around member-only `portal` and `change` and a way to reach another site's Stripe objects. A manager can set a category's `parent` only to a category in their scope.
- Wall (owner decision, 2026-11-23: member only, managers may hide): only the member sets `wall.show` to true or changes `wall.name`; a manager may only set `show: false`. Field access and the `wall` endpoint both enforce it.
- Field access for `notes`, `stripe` and `stripeProduct` is judged on the row, not on a bare yes.
- `change` and `portal` are for the member only. A manager now gets a 404 on both; `cancel` stays. Owner decision, 2026-11-23.
- The `cancel` and `wall` endpoints still go through the collection's own read access for a manager, so rules the host added there also apply.

### Tested

- New `test/manager-scope.test.ts` against an in-memory MongoDB with no tenant plugin and a fake Stripe: a manager limited to site A is refused on site B for read, find, update, delete and create, on memberships, payments, tiers and notes and Stripe fields, through the Local API (access on) and REST (list, read, PATCH, DELETE); is served on site A; the `cancel` and `wall` endpoints refuse across sites; `change` and `portal` are member only, for a site manager and for an all-rows manager; `true`, a matching `Where`, a `Where` that matches nothing, an `or` query and an unsupported create operator; all the no answers listed above.
- Existing suites updated for member-only `change` and `portal`. 69 tests, run three times, plus typecheck and the leak check.

### Not tested

- GraphQL over HTTP. `@payloadcms/graphql` is not installed here, so the GraphQL route was not called. GraphQL runs the same collection and field access functions as the Local API and REST cases above.
- A real Stripe account, the admin UI in a browser, and Postgres or SQLite (only MongoDB).
