# Test audit

Newest first.

## 2027-01-01: which accounts are members

| Promise | Test |
|---|---|
| An account from another auth collection with a member's id is not the member: endpoints, reads, checkout | `auth-collections` |
| Managers keep what `canManage` gives, in any collection | `auth-collections` |

Gaps: GraphQL, Postgres and SQLite are not run.

## 2026-12-19: renewal consent and the yearly reminder

### Covered

| Promise | Test |
|---|---|
| Both options are off by default: checkout works without the box and stores nothing, the GET says no box, reminders refuse to run | `renewal-off` |
| Checkout is refused unless the box is ticked, with `renewal_consent_required`, before any save or Stripe call | `renewal > … refuses checkout when the box is not ticked…` |
| A missing or stale version is refused with `renewal_consent_outdated` | `renewal > … refuses a missing or stale version…` |
| A ticked box stores the time, exact text and SHA-256, and Stripe gets the hash | `renewal > … records the time, the exact wording and its hash…` |
| Unusable host wording fails closed with 503 | `renewal > … 503 when the host wording is unusable` |
| REST answers and error codes | `renewal > … answers the box over REST…` |
| The consent can't be changed through the API and a copy starts empty | `renewal > … keeps the recorded consent out of reach…` |
| One reminder per membership year, across runs and from two runs at once | `renewal > the yearly renewal reminder > sends once…`, `two runs at once…` |
| A whole-document save can't reset the reminder record | `… a whole-document save leaves the reminder record alone` |
| A failed send is retried next run | `… gives the claim back when sending fails…` |
| Ending, canceled and pending memberships get none; `limit` holds | `… skips memberships…`, `… at most limit…` |
| Members can't read the reminder record | `… keeps the reminder record from members` |
| Anniversaries from 29 February | `… works out the membership year…` |
| Bad option values stop the build | `renewal > configuration` |

### Gaps skipped (and why)

- A failure while giving a claim back: one log line and a skip, the same wrapper as the change hold.
- Postgres, SQLite and a real cron run: no harness here.

## 2026-12-04: log lines hold the error's name only, and never throw

### Covered

| Promise | Test |
|---|---|
| A throw while reading the error's name (a getter) still gives 200 with just the id after `change` or `cancel`, logged as `Error` | `change-same-moment > what change and cancel answer with > cancel/change: an error whose name getter throws…` |
| A logger that throws still gives 200 with just the id | `… > cancel/change: a logger that throws…` |
| A name longer than 60 characters is logged cut to 60 | `… > cancel/change: an error with a very long name…` |
| The re-read log call is one string with the id and the name, with no error object (raw arguments) | `… > cancel/change: a read access that throws on the re-read…` |
| A failed webhook logs the error's name and the event type, with no error object or message | `membership > webhook endpoint > when applying an event fails…` |

### Gaps added

- The seven tests above. The six new ones in `change-same-moment` and the webhook one fail on the earlier code and pass now.

### Round two

- Every logger call now uses the one wrapper (`src/log.ts`). Added for `change` and `cancel`: a logger that throws while a failed claim release is logged (200, same body shape as a working logger), and while a lost save is logged (the same 409 body), plus error names with control characters (line breaks, escape codes, a name of control characters only). The eight new tests fail on the code before this round (the two release tests and the two lost-save tests answer 500, the four name tests log the raw name) and pass now.

### Gaps skipped (and why)

- A logger that throws on the webhook path, on `scopeOf` and on the unavailable-plan line: the same helper serves them, and the cases above cover it.
- GraphQL, Postgres and SQLite: no harness for them here.

## 2026-12-04: a read that throws after change or cancel

### Covered

| Promise | Test |
|---|---|
| When the host's read access throws while the answer is built, `change` and `cancel` answer 200 with only the id, Stripe and the record are changed, and no hold is left | `change-same-moment > what change and cancel answer with > cancel/change: a read access that throws on the re-read…` |
| That throw is logged once with the membership id and the error's name, never the error's message | same tests (added later the same day; both fail with the old log line) |

### Gaps added

- The two tests above. Both fail on the earlier code (500) and pass now.

### Gaps skipped (and why)

- A throw before the change (the ownership check): unchanged, and still answers as before.
- The error log line: a message, not a promise.
- GraphQL, Postgres and SQLite: no harness for them here.

## 2026-12-04: answers of change and cancel

### Covered

| Promise | Test |
|---|---|
| A member never reads Stripe ids, staff notes or `changingUntil`, including in the answer to `change` and `cancel` | `change-same-moment > what change and cancel answer with > cancel/change: a member's 200 body…` |
| The answer equals what the caller's own `GET /:id` returns | same tests |
| Staff get what staff can read from a cancel, and never `changingUntil` | `… > cancel: a staff caller gets what staff can read…` |
| The limited fields are taken from the collection's config, so a new limited field is covered | `… > reads the limited fields from the collection config…` |
| A change after a cancel lifts the cancel, and the member cancels again to stop it (documented) | `… > a later change of plan turns a cancel off…` |

### Gaps added

- The four tests above. The first three fail on the earlier code and pass now.

### Gaps skipped (and why)

- A staff `change`: staff get 404 on that endpoint, which an earlier test covers.
- GraphQL, Postgres and SQLite: no harness for them here.

## 2026-12-04: a cancel and a change of plan at the same moment

Suite: 196 tests in 13 files before, 200 in 13 after. The full suite and the new race tests passed three times in a row.

Promises: a cancel that answered 200 is never undone by a change of plan; a cancel and a change at the same moment give exactly one winner and one 409, with nothing sent to Stripe for the loser; Stripe and the record always agree afterward; the hold is given back every time.

Covered by `test/change-same-moment.test.ts`: a cancel sent while a change is held inside its call to Stripe, by the member and by staff, answers 409 with no Stripe call and the record equal to what it was, and the change then finishes with Stripe and the record both not cancelling; a change sent while a cancel is held at Stripe answers 409, and the cancel stands in Stripe and on the record; ten parallel rounds of one cancel and one change, in both send orders, check one 200 and one 409, one Stripe update, the billed item, the record, the hold and the state after the next subscription event. The two cancel clash tests also check that the hold is given back. All four new tests fail on the code before the cancel took the hold: both requests answered 200 and the cancel was undone.

Gaps added: the clash tests compared the record to one read while the hold was still set, so they now compare without the hold and the update time.

Gaps skipped: the hold on Postgres and SQLite, a Stripe call that outlasts the hold, and real Stripe. All three remain out of reach here.

## 2026-12-04: one change of plan at a time, and what a subscription event may write

Suite: 189 tests in 13 files before, 196 in 13 after. The full suite passed three times in a row.

Promises: two changes of plan to one membership never both reach Stripe; a refused change sends Stripe nothing and stores nothing; a hold can't outlive its two minutes; a late older event can't undo a cancel or bring back an older status; a subscription event writes only to the membership that holds that subscription.

Covered by `test/change-same-moment.test.ts`. The overlap is real in each case: the first change is held inside its call to Stripe while the second is sent, and two different changes are also sent in parallel for eight rounds. Each refusal checks the status, the message, that no Stripe call was made and that the record equals what it was. The parallel rounds check one Stripe update, the one item the subscription bills, and the record before and after the webhook. A running hold refuses and a lapsed one doesn't. The hold is given back after a clash and after a Stripe failure. The field can't be set or read over REST. After a cancel, an older event leaves the record equal apart from `updatedAt`. Status and period end come from Stripe when the event disagrees. An event for another subscription that names the membership, updated or deleted, changes nothing.

Gaps added: the earlier test of the same change sent twice at once expected two calls to Stripe with one applied. It now expects one call and a 409 for the second. `test/webhook-race.test.ts` sets the fake's subscription to what its events say, since updates are now read from Stripe.

Gaps skipped: the hold on Postgres and SQLite, a change and a cancel at the same moment, and a Stripe call that outlasts the hold. The idempotency key's replay is no longer reached by two requests, since the second is refused first; the key's format and that it differs per change are still checked. Real Stripe is out of reach here.

## 2026-12-04: a change of plan or a cancel that meets another save

Suite: 177 tests in 12 files before, 189 in 13 after. The full suite passed three times in a row.

Promises: after Stripe has taken a change of plan or a cancel, a save that loses to another save answers 409 and stores nothing; Stripe is changed once; the membership catches up from the subscription; the same change sent twice is one change to Stripe.

Covered by `test/change-same-moment.test.ts`, each with a real overlap made by pausing the save inside its transaction: a clash on a change of plan and on a cancel, checking the status, the message, the single Stripe update and the record compared whole with what the other save left; the webhook arriving after the clash and during it; a pledge to 20 categories, for the plan split across metadata values; a double submit held until both requests have read the subscription, for the shared idempotency key; separate keys for other changes; a failure that is no clash staying a 500; an older event delivered late; fourteen plans that must be left out, each with the plan unchanged and the status still taken; a subscription with no plan.

Gaps added: the fake Stripe now swaps subscription items, merges metadata and replays an idempotency key, so the tests above can count what Stripe applied.

Also covered, in `test/site-scope.test.ts`: on a two-site host the webhook leaves out a plan whose tier is on another site or on none, and takes one on the membership's own site.

Gaps skipped: two different changes at the same moment aren't covered. Real Stripe and other databases are out of reach here.

## 2026-12-04: the conflict check, bulk edits, and hiding on a row with no site

Suite: 174 tests in 12 files after the merge with 0.5.1, 177 after this change. The full suite passed three times in a row.

Covered: `isDatabaseWriteConflict` answers by code 112 or code name only, and a 400 from a host hook whose message mentions `WriteConflict` stays a 400 with its own message and saves nothing. The README's line that a bulk PATCH still answers 500 on a conflict is held by a test that pauses a bulk edit while a single edit commits, and checks the record equals what the single edit left. The README's line on a membership with no site is held in `test/manager-scope.test.ts`: the wall endpoint answers 404 from each site and from none, for a manager of every row and for the member, with the wall unchanged; a manager limited to one site can't hide it over REST; a manager of every row hides it over REST and can't show it again or rename it.

Gaps skipped: the behavior for a row with no site was documented and left as it is, since the 404 is the site rule from 2026-11-28 and closing the field would stop a manager of every row taking a name off a stray row. Two bulk edits at the same moment, and the admin form in a browser for that row, aren't covered.

## 2026-12-03: two saves to one record at the same moment

Suite: 162 tests in 11 files before, 168 in 12 after.

Promise: a REST save the database refuses with a write conflict answers 409, with nothing of it stored.

Covered by `test/same-moment.test.ts`: a real overlap made with a test hook that pauses one save inside its transaction while another commits, for a membership edit, the wall endpoint and a tier, each checking the status, the message and that the record is unchanged; ten edits at once for 12 rounds, with every answer 200 or 409, the stored record one of the edits that answered 200 and `afterChange` run once per 200; the conflict check itself against other database errors; and another failure staying a 500, a signed-out edit 403 and a bad value 400.

Gaps skipped: categories and payments get the same hook from the same function as tiers and memberships, so one more collection would repeat the tier test. Deletes at the same moment aren’t covered. The `change` and `cancel` endpoints still answer 500 on a conflict, after Stripe was called; that needs its own change and tests. Other databases are out of reach here.

## 2026-12-03: the show box in the admin form

Suite: 162 tests in 11 files before, 168 after; `test/manager-scope.test.ts` has 30 tests.

The promise: a manager of a membership can hide its wall entry from the admin form, by the rule the wall endpoint uses, and nobody else can change it.

Covered by the six new tests in `test/manager-scope.test.ts`: the permissions Payload gives the admin form (`/access/:id`) for a manager of the row, a manager of another site, a manager whose answer stops counting, a manager of every row, another member, the member and a signed-out caller; the form's multipart save hiding an entry and keeping the name; the same over a REST PATCH and the Local API; unsaved form values leaving the answer alone in both directions; a manager's `show: true` left unsaved while notes save; each refusal with its status, its message and the row compared before and after; a manager who is the member treated as the member. The older wall tests in this file and in `test/membership.test.ts` and `test/site-routes.test.ts` pass unchanged, which holds the endpoint's behavior through the move to the shared check.

Mutation: letting a manager set any value in `wallShowChange` fails five tests, two older ones and three new ones, across the endpoint and the field. The change was put back.

Gaps skipped: the admin screen in a browser, since the suite has no browser. The tests check the permissions and the save the form uses. GraphQL wasn't called for this change: it runs the same field access as REST, and `test/site-routes.test.ts` already covers GraphQL saves of the wall group. `wall.name` access is unchanged and already covered.

## 2026-12-02: manager Where on every collection, null groups

Suite: 162 tests in 11 files after; `test/site-routes.test.ts` has 14 tests.

Covered: a manager of one site refused on another site's rows on every route; whitespace-only `like` and `contains`; a Where that runs only on memberships; `wall: null` on four routes; a null or non-object in a group inside a group and in a named-tab group, over REST and the Local API, with the row unchanged and an object still saving; `wall: undefined` treated as not sent.

Gap added: a group inside a host-added blocks row is now refused by the null check too. The test sends `null`, `[]`, `'x'` and `0` for the blocks value, the row and the group: a bad group gives 400 `style must be an object.` over REST and the Local API with nothing written, the other two levels give no 500, and a valid row saves. Without the fix the `null` group gave a 500.

Gaps skipped: Payload's own answer to a bad blocks value or row (200, or 400 for a string) is left as Payload gives it. The admin form's read-only `show` box for managers needs a browser; the README says to hide through the wall endpoint. A leftover debug line was removed from the test file.

## 2026-11-28: sites with `scopeField`

Suite: 131 tests in 9 files before, 148 in 10 after.

Covered by `test/site-scope.test.ts`: the build refusal for each half of `scopeField`/`scopeOf`; checkout with no site, an empty or blank string, a number or an object, over REST and the Local API, answering 404 with no row and no Stripe call (a tier without a product shows no product was made); only the site's own tiers offered, never one with no site; the site on memberships, payments and both hook records; `changeMembership` refusing a row with no site and staying within its site; `getBackers` refusing every unclear option set and listing one site or all; `myMembership` refusing a missing or bad scope; the README's query, the member endpoints, cancelling and giving a site for a row with no site; a single-site host with no scope anywhere. `membership.test.ts` stays the main single-site check and passes unchanged.

Also covered: a webhook payment for a row with no site is still recorded, with `scope: null` in the hook.

Gaps skipped: numeric site ids are refused by the same check as other non-strings, which the test covers with a number. Real Stripe and other databases are out of reach here.

## 2026-11-28: the Node range

Suite: 129 tests in 8 files before, 131 in 9 after.

Covered: `test/engines.test.ts` checks that `engines.node` equals the installed Payload's while that Payload is the peer minimum (it skips when a later Payload is installed), and that the lockfile's root `engines` matches `package.json`. The full suite passed twice on Node 26.13.0, which is below the new range. CI uses Node 24 through `setup-node`; the last run on main before this change used 24.22.3, which is inside it.

Gaps skipped: how package managers enforce `engines` is theirs to test. Node 22 and Node 26.13.1 or newer haven't run the suite. The README status note is prose, checked by reading it against the tests.

## 2026-11-28: the 0.3.0 release and the Payload 3.94.2 floor

Suite: 129 tests in 8 files. The release commit changed the version, the peer range, the development dependencies, the lockfile, the CHANGELOG and the README. It changed no source or test file.

Covered: the full suite twice on Payload 3.94.2 with Node 26.13.0, in an engineer's run and again in an independent review, plus typecheck, build, the leak check and `npm pack --dry-run`. CI passed on Node 24. The tests use an in-memory MongoDB and a fake Stripe.

Gaps skipped: no test checks the peer range itself, which the package manager reads from `package.json`. Also not tested: Payload versions after 3.94.2, GraphQL over HTTP, the admin UI in a browser, real Stripe, other database adapters, and an upgrade of a real 0.2.0 database (`upgrade.test.ts` uses made-up rows in the 0.2.0 shape).

## 2026-11-27: version reads, localized parents, membership copies

Covered: saved versions of all four collections read only by managers in scope, through REST list and by id, GraphQL list and by id and the Local API, for members, signed-out callers, a limited manager of each site and an all-site manager, on a host that turns versions on through `overrides` and on one whose override rebuilds `access`; restores refused for a member and a signed-out caller; a limited manager reads full versions inside their scope; a localized category parent judged in every locale on duplicate (Local API and REST), update (one locale and all), restore, after a locale is cleared, and left alone for server code acting for a manager; a server copy of a membership without staff notes or the wall choice. Mutations, each restored and checked by SHA: no rule after `overrides` (2 fail), no version query rewrite (2 fail), no per-locale check (1 fails), no server-code mark (1 fails), no duplicate reset for notes and wall (1 fails).

The field-name tests use names of fields the collections don't define, and cover every write path.

Gaps skipped: a host that sets its own `readVersions` (the plugin keeps it, by a one-line `??`), the admin UI's version view, GraphQL over HTTP, and real Stripe.

## 2026-11-27: field names, parents on copies, restores, drafts

Covered: field names with a dollar sign, a dot or a NUL refused for every write path, server code with `overrideAccess` included (Local single, bulk and draft; REST JSON and form data, single and bulk; create; duplicate), with a unit test for nesting, JSON and rich text values and the depth limit; GraphQL shown unable to send them; ordinary saves and server code unaffected; parent judged on the final value for duplicate, update and restore; restore scope for tiers, categories and memberships and a missing version; draft reads by role; membership duplicates reset; an upgrade from rows in the 0.2.0 shape with the README's clean-up steps. The guard was checked by removing it: its tests fail.

Gaps skipped: real Stripe (fake only), the admin UI, GraphQL over HTTP, and a manager restoring a membership (it already fails validation; unchanged).

## 2026-11-27: `stripeProduct` is set only by server code

Suite: 69 tests before, 107 after.

- **The promise.** `stripeProduct` on tiers and categories is written only by server code, and a duplicate starts without it.
- **The change.** In `src/collections.ts` the two fields share one definition: create and update access are no, and a `beforeDuplicate` hook returns `null`.
- **Tests.** `test/stripe-product.test.ts`, run on a plain host and on a host with localization (field localized) and drafts: manager create and update (single and bulk) and duplicate through the Local API and REST, with per-locale values and with and without data; server duplicate; server create, update and an explicit value on duplicate; checkout after a duplicate; managers still read the value in scope. Memberships and payments: a manager can't create or duplicate them. The checks read the stored record and, with drafts, the latest version. Without the duplicate hook alone, 8 fail.
- **Skipped.** GraphQL over HTTP (`@payloadcms/graphql` isn't installed), the admin UI, real Stripe and other database adapters.

## 2026-11-23: managers limited to a set of rows

Suite: 45 tests before, 69 after. Prompted by a security sweep: a manager of one site who was a member of another got manager rights there.

- **The gap.** `canManage` was a yes or no, so a host with several sites couldn't limit managers per site (decisions entry of the same date).
- **The change.** `canManage` may return a `Where`. `src/access.ts` resolves it (`managerScope`, `managerReaches`, `matchesWhere`, `viaMembership`) and every manager path uses it.
- **Tests.** `test/manager-scope.test.ts` (no tenant plugin, so the answer is the only thing keeping a manager to a site): cross-site refusals on read, update, delete and create for memberships, payments, tiers; notes and Stripe fields per row; REST list, read, PATCH, DELETE; `cancel`, `wall`, `change`, `portal` across sites; member-only `change` and `portal`; the no answers; `true`; a Where that matches nothing. `membership.test.ts` and `multi-tenant.test.ts` updated for member-only `change` and `portal`, and the old "query-shaped object is a no" case became a Where.
- **Review round (same day).** Tests for: misspelled and unknown operators and unknown fields on every write path; values that match every row; managers unable to write user, Stripe, plan, status, amounts or dates (and so unable to get around member-only portal and change); wall show and name; a category's parent in another site; clean 403 or 404, never 500.
- **Skipped.** GraphQL over HTTP (`@payloadcms/graphql` isn't installed; same access functions as the Local API and REST cases).

## 2026-11-11: a throw from `scopeOf` is no site

Suite: 43 tests before, 45 after. Closes the gap the entry below left for the lead.

- **The gap.** In the member endpoints (change, cancel, portal, wall), a throw from the host's `scopeOf` escaped as a 500. In checkout it became a 500 through the catch-all.
- **The change.** `siteOf` in `src/endpoints.ts` calls `scopeOf`; a throw or rejection counts as no site, so the member endpoints answer 404 "Not found." (as for an unknown site, which doesn't reveal that the membership exists) and checkout refuses as it does for an unknown site. Only the error's name is logged, never its message.
- **Tests.** `multi-tenant.test.ts > member endpoints > treat a throw or rejection from scopeOf as no site…` (owner and manager, all four actions, a throwing and a rejecting `scopeOf`: 404 each, no Stripe call, membership unchanged, the log has the error's name and none of its message) and `> checkout treats a throw from scopeOf as no site…` (4xx, nothing created, no Stripe checkout).
- **Mutation checks.** 4 mutations, restored byte for byte (SHA-256): member endpoints calling `scopeOf` directly, checkout calling it directly, `siteOf` rethrowing, and logging the message instead of the name. All 4 fail the suite.

## 2026-11-11: only an exact `true` passes, everywhere

Suite: 40 tests before, 43 after (`npx vitest run`, real Payload, in-memory MongoDB, fake Stripe). Prompted by an access-control sweep across the plugins; the fix follows payload-plugin-sponsors.

- **The gap.** Every manager check was `Boolean(req.user) && await canManage(...)`, which handed `canManage`'s answer straight to Payload as collection and field access (tiers, categories, memberships and payments writes; `stripeProduct`, `stripe` and `notes`). An object answer is read by Payload as a query, and a truthy value like `1` as a yes. Memberships' and payments' `ownOrManager`, the member endpoints' manager check and `canCheckout` all accepted any truthy answer. A throw from `canManage` in the member endpoints escaped as a 500.
- **The change.** One helper, `src/access.ts`: `exactlyTrue` (only `true` passes; a throw or rejection is `false`), `isManager` (signed in, and `canManage` answered exactly `true`) and `checkoutAllowed` (no `canCheckout`, or exactly `true`). Every check uses them. Members' reads still get the plugin's own `{ user: { equals: id } }` query.
- **Tests.** "only an exact yes from canManage or canCheckout": each of `1`, `'yes'`, `{}`, a query-shaped object (`{ user: { exists: true } }`, which matches every row), a thrown error and a rejected promise, then `true`. Collection and field access (no writes, no `stripeProduct`, `stripe` or `notes`, a member reads only their own rows and a manager none, nothing changed; signed out is a no even with `true`). Member endpoints (404 for each, never a 500, no Stripe call; with `true`, 200). Checkout (503 "not available", never a 500, no Stripe call, no membership created; with `true`, 200).
- **Mutation checks.** 15 mutations, each a Python string replace on the file, restored byte for byte (checked by SHA-256). All 15 fail the suite: truthy passing in `exactlyTrue`; errors rethrown; `isManager` without its sign-in check; truthy `canCheckout` passing; the old truthy check put back at each of the four `manager`, three `managerField` and two `ownOrManager` guards, the member endpoints and `startCheckout`.
- **Skipped.** Access set by a host through `overrides` is the host's own rule. A throw from `scopeOf` in the member endpoints still escapes as a 500; it's a site lookup, not an access answer, and is left for the lead.

## 2026-11-10: the two gaps left for the lead

Suite before: 19 tests. After: 40. The fake Stripe moved to `test/fake-stripe.ts` so all three files share it. `@payloadcms/plugin-multi-tenant` is an exact-pinned devDependency at 3.92.1, the same as `payload`. No real Stripe calls.

| Promise | Test |
| --- | --- |
| With `scopeField` under the real tenant plugin, every Membership collection gets the `tenant` field, and memberships and payments are stored on the site they were bought on | `multi-tenant.test.ts > set-up…` |
| Local API (`overrideAccess: false`): a site's manager reads, changes, deletes or moves only their own site's memberships and payments; a member reads only their own | `multi-tenant.test.ts > the Local API…` |
| REST through `handleEndpoints`: lists, reads, writes and deletes stay on the caller's site; signed-out reads refused | `multi-tenant.test.ts > REST…` |
| Member endpoints (change, cancel, portal, wall) refuse another site's manager from either site, and a member's own membership asked for from another or an unknown site, without calling Stripe; the owner and their own site's manager still get through | `multi-tenant.test.ts > member endpoints…` |
| Checkout refuses another site's tiers and categories, and an unknown site, creating nothing | `multi-tenant.test.ts > member endpoints > checkout refuses…` |
| The backers wall lists only the asked site | `multi-tenant.test.ts > the backers wall…` |
| Under the tenant plugin, each paid invoice is recorded on its first delivery | `multi-tenant.test.ts > payments under the tenant plugin…` |
| The same signed `invoice.paid` delivered 2 or 4 times at once (`Promise.all`, REST, replica set): one payment, one `totalPaid`, one period, one `onPayment`, one status change; a later retry changes nothing | `webhook-race.test.ts > counts one payment…`, `> holds with four copies…` |
| A payment that fails to save for any reason other than a repeat answers 500, so Stripe retries, and the retry counts it once | `webhook-race.test.ts > a payment that fails to save…` |

### Bugs found and fixed

- **Member endpoints crossed sites.** `ownMembership` let any `canManage` user act on any membership, and ignored `scopeOf`. A manager of site A could cancel, change, open the portal for, or edit the wall entry of a site B member. Now, with `scopeField` and `scopeOf`, a membership from another site, or asked for from a site `scopeOf` returns null for, is a 404. Managers also need the collection's read access (`overrideAccess: false`), so the tenant plugin's rules apply.
- **A failed payment save was dropped.** The catch around the payment create returned `ignored` for any error, so Stripe got a 200 and never retried. Now it returns `ignored` only if the invoice is already recorded, and rethrows otherwise (500, and Stripe retries).
- **Payments under the tenant plugin failed about half the time.** Inside a Mongo transaction, the tenant plugin's relationship checks run in parallel, and Mongo aborts them (`TransientTransactionError` on `tier`). Together with the bug above, this silently lost the payment. The payment create now runs without a transaction (`disableTransaction: true`). It is one document, and the unique `invoiceId` index still keeps it to one.

The race itself was not a bug: the unique `invoiceId` index already kept it to one. No schema or index changes.

Mutation checks (back up, string replace, run, restore byte for byte): the site check removed, unknown sites allowed, managers skipping collection access, the failed save swallowed again, and the unique `invoiceId` removed were each caught on every run. Putting the transaction back was caught 5 times in 5 runs after the ten-invoice test was added, and 2 in 6 before it.

### Gaps skipped (and why)

- Anonymous reads of tiers and categories still list every site. They're public catalog data with Stripe ids hidden, and the host filters by site. This is the tenant plugin's behavior for signed-out readers, not member data.
- `startCheckout` reuses the member's newest Stripe customer from any site. It is the same person and the same Stripe account, so nobody else's data is involved. Left as is.

### Later the same day: two different invoices at once

- **Fixed:** `totalPaid` was read-modify-write. With two different invoices paid at once, one delivery lost a Mongo write conflict and got a 500. Its payment was already recorded, so Stripe's retry was ignored, and the total, period and `onPayment` for that invoice never landed. Now `invoice.paid` adds with `$inc` through `payload.db.updateOne`, outside a transaction. Only the delivery whose conditional write flips the status fires `onStatusChange`. Test: `webhook-race.test.ts > two different invoices paid at once…` (five rounds; total 1200, both `onPayment`, one status change). Mutations caught 2 of 2: a plain set instead of `$inc`, and an unconditional status write.
- **Fixed, same day:** `payload.update` saves the whole document, `totalPaid` included, so any other save (a subscription or checkout event, cancel, a staff edit or a hook) could write back an older total. The window is the moment between that save reading the document and writing it. Now a field `beforeChange` hook drops `totalPaid` from every update (it is 0 on create), and field access refuses API and admin writes. Only `invoice.paid`'s `$inc` changes it. Tests: `webhook-race.test.ts > a whole-document write held across an invoice…` (deterministic: a staff save without a transaction is held while an invoice lands) and `> only invoice.paid changes totalPaid…`. A third test sends subscription events and staff edits at the same moment as invoices (8 rounds). It passed before the fix too, because on a Mongo replica set the transaction turns the stale write into a write conflict. The held test is what proves the fix. Mutation: keeping `totalPaid` in saves was caught by 2 tests. Removing the field access was not caught, because the hook already drops the value; the access rule is a second guard.

## 2026-11-10: first audit

Suite before: 10 tests. After: 19. Sources: the README, the option docs in `src/types.ts` and the comments in `src/api.ts`, `src/endpoints.ts` and `src/collections.ts`. There is no `docs/decisions.md`. Stripe is a recording fake throughout; no real Stripe calls.

| Promise | Test |
| --- | --- |
| Tier checkout as a Stripe subscription at the tier's price; pending until Stripe confirms | `checkout > starts a tier membership…` |
| Pledges: minimums (×12 yearly, at least 0.50), each category once, at least one | `checkout > validates pledges…`, `access and refusals > refuses closed or unpriced tiers…` |
| Closed tiers, a missing interval price, bad intervals and inactive categories refused | `access and refusals > refuses closed or unpriced tiers…` |
| `canCheckout` switches checkout off | `access and refusals > refuses closed or unpriced tiers…` |
| One Stripe product per tier and category, reused | `checkout > reuses each Stripe product…` |
| One running membership per member | `webhooks > allows one running membership…` |
| Change swaps the subscription items, from the next invoice; only a running membership | `webhooks > allows one running membership…`, `access and refusals > only a running membership…` |
| Cancel at the end of the paid period, then canceled by Stripe | `webhooks > cancels at period end…` |
| Every paid invoice recorded once; `onPayment` once; free invoices and unknown subscriptions ignored | `webhooks > activates on checkout…`, `access and refusals > ignores free invoices…` |
| Pledge payments split across categories; newer invoice shape | `webhooks > splits a pledge payment…` |
| `onStatusChange` on status changes | `webhooks > activates on checkout…`, `webhooks > cancels at period end…` |
| Webhook: signature checked; refused when not configured | `webhook endpoint > refuses unsigned events…`, `access and refusals > ignores free invoices…` |
| Member endpoints: signed in; own membership or a manager's; others get 404 | `access and refusals > member endpoints refuse anyone but the owner…` |
| Return links stay on this site | `access and refusals > return links stay on this site` |
| Backers wall: opt-in, with the member's chosen name (max 80), active only, A–Z under tier or each category | `backers wall and privacy > lists opted-in…`, `access and refusals > the wall endpoint…`, `access and refusals > the backers wall leaves out…` |
| Members read only their own memberships and payments, never Stripe references; anonymous reads refused | `backers wall and privacy > members read only their own…`, `access and refusals > nobody creates memberships or payments…` |
| Tiers and categories: public read, manager-only writes, Stripe product ids hidden from the public | `access and refusals > tiers and categories…` |
| Nobody creates memberships or payments directly; payments can't be edited; members can't edit memberships | `access and refusals > nobody creates memberships or payments…` |

### Gaps added

- Endpoint access: checkout signed out (401); change, cancel, portal and wall for signed-out people and other members (404); a manager can open the portal.
- Open-redirect guard: `//host` and absolute URLs fall back to `/` for success, cancel and portal return links.
- Wall endpoint: no name means not shown; names capped at 80.
- Checkout refusals: closed tier, no price for the interval, bad interval, inactive category, the 0.50 floor, `canCheckout` off.
- Change refused on a canceled membership.
- Collection access: tiers and categories write refusals and hidden Stripe products; nobody creates memberships or payments; payments can't be edited; members can't edit memberships; payments read own only.
- Webhook: free invoices, unknown subscriptions, not configured (503).
- Backers wall: active but not opted in, and opted in but past due, both left out.

### Gaps skipped (and why)

- `currency`, `publicURL`, `slugs`, `users` and `overrides`: value pass-through, and the defaults are already exercised.
- Payload's own access enforcement and Stripe's signature maths: framework and vendor internals; the fake checks the plugin passes the signature on.
- The more-than-20-categories refusal: a simple bound next to the tested "each category once".

### For the lead

- Multi-site scoping (`scopeField`, `scopeOf`) is untested. It keeps one site's tiers, memberships and backers out of another's, so it is a data-leak boundary. It needs a second Payload instance configured with a scope field.
- The two-webhooks-at-once race (the unique `invoiceId` catch) is untested. It protects money from being counted twice, and needs concurrent event delivery against a real replica set.

## 2026-12-31: multi-tenant setup for supporters

Covered by `test/multi-tenant-supporters.test.ts`: the tenant plugin's defaults, then the README setup (own rows only, a manager held to one site, signed-out reads held to the request's site).

Skipped: GraphQL (same access rules as REST).
