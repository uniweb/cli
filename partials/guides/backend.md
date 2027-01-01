# Backend: when the site is also a web app

On-demand guide (`uniweb guide backend`); AGENTS.md is assumed read. For a site that is also a web app. Its own Application Engine, the `backend` service, gives it accounts, per-visitor data, the records its members create and edit, roles and a store, and components reach it through `@uniweb/sdk`, the SDK. Ask `isBackendEnabled()` before drawing anything that needs it, so the same foundation also serves a site without an engine. A new web app starts from the `app` template.

```bash
npx uniweb@latest create <name> --template app   # a web app that works, engine included: replace its subject, keep its shape
npm install @uniweb/sdk                          # in a FOUNDATION you already have, beside @uniweb/kit
```

`app` is a workshop's site whose members send in repairs and whose staff answer them; `src/app/README.md` maps its code. **To give a site you have an app**, take that one: `npx uniweb add project workshop --from app` puts it beside yours. From `workshop/src/`, copy `app/`, `sections/App/`, `schemas/` and the `components/` files they use into your foundation; from `workshop/site/`, `blueprint.yml` beside your `site.yml`; then delete `workshop/`. Add a page for the app (`subroutes: true`), a link to it in your header, which also passes the links the engine mails on to it (as the template's `Header` does), and `backend: true` under `services:`. Then `npx uniweb engine setup`.

**Two places hold a site's data, and they share nothing.** *The engine*, which this guide means by the backend, is the site's own: its members, the entries they and the site's staff create, its store. *Where the site is published*, the backend you are logged in to, keeps the site's content: its pages and its `records/` files. A `records/` file never reaches the engine, whatever its type and whatever `uniweb publish` reports: `@uniweb/sdk` never lists it, no member can edit it, and the store can't sell it. Anything the engine works with is an entry created through `@uniweb/sdk` (Writing, below) or by the owner.

## Ask before you draw

```jsx
import { isBackendEnabled } from '@uniweb/kit'
import { useSession, SignedIn, SignedOut } from '@uniweb/sdk'
if (!isBackendEnabled()) return <StaticVersion />   // synchronous
```

When the site has no backend, draw nothing — not a disabled control, not "sign-in unavailable". Render the version that never needed one. The app's own page is the exception, since nothing else is on it: show its title and text, and a line, in words the page can change, that signing in isn't open.

**A site that has a backend can still fail to reach it**, while it's being updated, say, or after it was stopped. `useSession()` is then `anonymous` with an `error` (`kind: 'unavailable'`), and signing in fails the same way; a read answers `absent`, as for any visitor, so nothing else says it. On the app's page, look at `useSession().error` before the sign-in form: say that it can't be reached right now, with a button that calls `refresh()` (the `app` template's `Entrance.jsx`). Your public sections need nothing.

## The app: one section type, on its page's addresses

A site's signed-in part is one app: a section type that is a React application, on a page the site chooses that owns the path below it (`subroutes: true`; foundation guide, *A page's own addresses*). On a board at `/board`, `/board/members/42` is the app's `/members/42`. Its params configure it, its content gives its name and its words, and its screens are its states. Nobody composes its parts, so a screen is never a section type or a page of its own.

```jsx
// sections/App/index.jsx: what an author places. It reads what they wrote and hands it on as ordinary props.
import { onDemand } from '@uniweb/kit'
const App = onDemand(() => import('../../app/App.jsx'), { waiting: Waiting, failed: DidntArrive })

export default function AppSection({ content }) {
  return <App title={content.title} words={content.data.words} />
}
```

```jsx
// app/App.jsx: the application, in plain components that know nothing of sections.
import { Subroutes } from '@uniweb/kit'
import { SignedIn, SignedOut } from '@uniweb/sdk'

export default function App({ title, words }) {
  return (
    <>
      <SignedOut><SignInForm title={title} words={words} /></SignedOut>
      <SignedIn>
        <Subroutes routes={{ '/': <Overview />, '/members': Members, '/members/:id': <Member words={words} /> }} />
      </SignedIn>
    </>
  )
}
```

Loaded on demand (foundation guide, *Packaging*), the app is out of your public pages: the browser fetches it when someone opens its page. Split again only where the people split, as between members and staff. The first view a host renders is `waiting`, so what a search engine should read stays in the section type or on another page.

## Reading

```jsx
const { status, entities } = useEntities({ schema: '@/track' })   // summaries: row.brief, no items
const { entity } = useEntity({ schema: '@/track', uuid: row.uuid })
const sessions = entity?.hydrated?.items.filter((item) => item.section === 'sessions')
```

- Name your foundation's own types `@/track`, as `meta.js` and `queries.yml` do; a built foundation sends them in its registered scope (`@acme/track`), `uniweb dev` as written. Any other type in full (`@std/person`). Outside a Uniweb build `@/track` is refused (`kind: 'invalid'`).
- **What a member wrote is text.** `{row.brief.name}` or `<PlainText>`, never `<P text>`, `<H1>`–`<H6>`, `SafeHtml` — a member who typed `<img onerror=…>` would run it as whoever views the page. A rich-text field renders through kit's `Render`.
- **A listed row is a summary, not the entity.** `row.brief.name`, not `row.name`; no items — read one entity for them. Each item carries `section` (the word a write takes) and `id` (what update/move/remove take). `scope: 'mine'` lists only the viewer's own; without it, also what was shared with them and what a role reaches.
- **A person's name is on their account, never a type of yours.** `nameOf(viewer)` for the person signed in, `nameOf(row.owner)` or `nameOf(holder)` for anyone a row names: the name they gave, else their handle, never `username`, and `''` once the account is gone. Set it with `useSession().setName(name)`, which works however they signed up: a step after sign-up, or a "my account" screen. A profile type made to hold a name duplicates it.
- **`absent` ≠ empty `ready`.** `absent` = nothing this viewer may read (no backend, nobody signed in, or an entry not theirs to see) → render authored content. `ready` with `entities: []` = the service answered, nothing there → your empty state. Confusing them tells a visitor their content is gone when it was never requested.
- **Read again, an answer stays.** A list (`useEntities`, `useEntityQuery`, `useItemQuery`, holders, changes, payments) is read again when a component comes to show it, since other people add to it; one entry isn't. After a write, an elevation or `refresh()`, `useEntity`, `useEntities` and `useMayCreate` keep the answer they had, with `refreshing: true`, until the new one lands; they never go back to `loading`. A form that loads the latest version after a conflict waits for `refreshing` to turn false, or it reopens the copy it had. An entity the page deleted reads as `absent`, with no request.

## Writing

```jsx
const writer = useEntityWriter({ schema: '@/track', uuid: track.uuid })
await writer.create({ title: 'Keynote' }, { section: 'sessions', position: 'last' })
await writer.update(itemId, { ...item.data, room: 'Hall A' })   // whole-data replace — spread what you aren't editing
await writer.move(itemId, { after: previousItemId })            // 'first', 'last' or { after } — never an index
await writer.remove(itemId)
await writer.setDraft(true)                                      // off every public query; setDraft(false) shows it again
```

- `section` is required on `create`: an entity has several, and a rule declared on one (insert-only) doesn't reach an item that landed in another. A schema written with flat `fields:` has one section, named `brief`: `create(data, { section: 'brief' })`.
- Ordering is the server's; never compute an order number.
- A conflict (`error.kind === 'conflict'`: someone changed the item since it was shown) is reported, not retried — a retry would overwrite a change nobody looked at. Tell the person.
- **A draft is an entry kept off the public side.** `setDraft(true)`, or `setEntityDraft({ schema, uuid, draft })` outside a component, leaves it out of every public query, whatever `publicQueries` opens of its type; members who may read it still do, and its row says `disabled: true`. That one switch is how a member keeps an entry, of any type, off the public pages: members read what access gives them, and visitors read `publicQueries` less the drafts, so a type needs no field of its own saying who may see an entry. Whoever may delete it may make it a draft, its owner or someone given `admin` on it: draw the switch where `mayDo(entry, 'draft')` says so, since a share to edit is refused (`forbidden`).

## Rich text a member writes

```jsx
import { useRichTextEditor, RichTextContent } from '@uniweb/sdk/rich-text'   // TipTap 3.x, an optional peer: install it, load your editor with onDemand
const editor = useRichTextEditor({ value, onChange })                         // onChange(doc): each change as a backend stores it
<RichTextContent editor={editor} />                                           // your toolbar: editor.chain().focus().toggleBold().run()
```

Its document model is the stored vocabulary: it edits what TipTap's kit does, underline included, plus superscript and subscript (`toggleSuperscript()`, `toggleSubscript()`), with a divider for the rule, and keeps everything else a stored text holds. `richTextLength(doc)` counts a text as a field's `max_length` does (the characters a reader sees; a new line or paragraph is one), for a counter. Don't configure TipTap yourself for a rich-text field: what it makes beyond the vocabulary is left out when saved.

## Translated fields

A `localized` field holds `{ en: '…', fr: '…' }` or one plain value for every language; a read answers in the page's language. Never write that one value back as the whole field — it becomes every language's value.

```jsx
const { entity } = useEntity({ schema: '@/profile', uuid, languages: 'all' })        // every language, as stored
await writer.update(item.id, { ...item.data, bio: 'Bonjour' }, { language: 'fr' })   // one language, merged
```

`update` with `{ language }` merges the translated fields you name and keeps the ones you leave out. On a multilingual site, an update without it that writes a plain value over a translated field read in the page's language is refused. `languagesOf`, `inLanguage`, `withLanguage` read and set one language of a value, `@` metadata kept.

## Permissions are the server's; your UI is a courtesy

Gate controls on what the viewer may do — `mayDo(entry, 'edit' | 'delete' | 'share' | 'draft')` on an entry or a list row, `useMayCreate({ schemas })` for a type, each `'now'`, `'once-elevated'` (confirm it is them first, then act), `'no'` or `null` (not told: offer it) — but never rely on that for safety: a foundation runs with the viewer's authority, so hiding a button hides a button. Not on the viewer's roles: a session holds its roles as a reader's until elevated, so a gate on `system_admin` shows the operator nothing until then. Draw a role-acting control from `mayDo` and let the entry answer.

What protects content is the **entry**: a member writes their own entries and not another's, enforced by the store. **Every type starts closed**: the operator adds its entries, and anyone else only where the site's `blueprint.yml` opens it (below). A schema protects how an item changes and who reads an entry:

```yaml
# schemas/attendance.yml
sections:
  checkins: { many: true, append_only: true }    # added, never edited or removed, by anyone — holds against the author

# schemas/submission.yml
grantable: false                                 # never shared one at a time
fields:
  course: { ref: '@/course', readable_with: edit }   # the course's editors read it (read only), via: 'rbac'

# schemas/course.yml
fields:
  lessons: { ref: '@/lesson', many: true, sold_with: true }   # a buyer of the course reads its lessons (up to three steps)

# schemas/inquiry.yml
fields:
  email: { type: email, required: true, visitor_fills: true }   # a site's visitor may fill it, with no account
```

`readable_with` (`read` | `edit` | `admin`, only on a reference) is one step; a backend refuses adding it to a field entries already fill. `grantable: false` keeps entries from being shared with a person or team. `sold_with` only on a reference; an unmarked one carries nothing. `visitor_fills: true` marks a field a site's visitor may fill, and a type with one takes visitors' submissions, confirmed by email. Mark it per field, on a top-level section's fields only. The build refuses it on files, on a reference with `readable_with`/`sold_with`, and in a section that leaves a `required` field unmarked.

## Who adds and reads each type: `blueprint.yml`

Beside `site.yml`, in a site whose `services` names `backend`: how a backend started from the site begins.

```yaml
signup: invite_only          # or open, the default: who may create an account
teams:                       # founded empty; people join them in the backend's administration
  sales: { label: Sales }
  paid-members:              # …or the backend keeps them in: whoever holds a membership, bought or subscribed
    label: Paid members
    joins: { holds: ['@/membership'] }
access:
  '@/vehicle':
    add: [sales]             # who adds entries: open (every signed-in account) · [teams] · [] (the operator alone)
    all: { sales: edit }     # every entry of the type, not only one's own: <team> or members → read | edit; a team → admin
    payments: [sales]        # teams that read the card payments for its entries; `admin` doesn't include them
  '@/request': { add: open } # each member keeps their own
store:                       # the types the solution sells, listed first where the owner picks
  sells: ['@/membership']
  one_of: ['@/membership']   # a buyer holds one of each at a time: buying another changes their plan
publicQueries:               # what visitors who aren't signed in may read, drafts aside
  '@/vehicle': { whole: true, where: { status: { in: [available, pending] } } }   # whole is required; false = briefs
  '@/listing': { whole: false, owners_in: paid-members }   # only the entries whose owner is in that team now
integrations:                # by a mapping the foundation declares in src/mappings/<name>.yml
  meta-catalog: { mapping: '@/vehicle-to-meta', channel: feed, trigger: on_fetch, enabled: true }
```

- **Applied once**, when a backend is started from the site: its own, a clone's of a template, or one started again after it was destroyed. So it has to be sent before the site's owner buys the backend: a first `publish` does that, and one bought in the app before any push starts without the file. Then the operator changes these in the backend's administration. An edited file is pushed and pulled with the site, and reaches no backend already running: once the site's has started, a push or publish that sends a change says so, and so does `uniweb status`.
- A type not listed stays closed. Name types as `queries.yml` does: `@/vehicle` for the foundation's own, sent in its scope.
- A build, a push and `uniweb doctor` refuse a malformed file, naming the key; a push refuses whole. A type none of the site's foundations declares only warns: a backend started from the site leaves that line out, and the publish says so. `where`, `sort` and `limit` are the backend's to judge, and one it refuses is left out the same way.
- **Running one from a page**, one that runs `manual`: `useIntegrations()` lists those the member may run (`mayDo(integration, 'run')`: `now`, `once-elevated` or `no`); `useImport(integration)` previews a file, `preview(file)`, then `apply({ withdraw })`; `exportFile({ integration, entities })` answers the file; `useSendEntry(integration).send(entry.uuid)` mails or posts one entry now, refused `kind: 'rule'` until the address it mails accepts, which that address's holder does on the site in `useRecipients()`.
- An integration's `channel`/`trigger` pairs: `file`+`manual`, `feed`+`on_fetch`, `email` or `http` + `on_create`/`on_match`/`on_change`/`manual`, `hook`+`on_event` (the other system posts its events to the integration's own address, each written through the mapping). The mapping fits its channel: a `feed` takes an outbound `list` mapping, `email` or `http` an outbound `document`, a `hook` an inbound `list`, a `file` line any. A push and a build refuse one that doesn't fit, naming the line. `enabled: true` only on `file` or `feed` (or an `http` line naming a `vendor`); a `hook` takes no `enabled`, since it starts off until its owner sets its signing key, and says in `settings` how the other system signs when not as Standard Webhooks do (`settings: { signature: hmac_sha256, signature_header: X-Shopify-Hmac-Sha256, id_header: X-Shopify-Webhook-Id }`; no other line takes them, and a push refuses a setting the backend doesn't read); a line a person runs (`file`, or `email` or `http` on `manual`) may name `requires_role`, the role a member needs to run it, such as `content_editor`; an address, URL or key is never the file's (the owner gives it in the administration). An `http` line may name a `reply` mapping (named as `mapping` is, and fitting as an inbound `document` or `list`) and, with it, `reply_about: section.field`. A mapping (`src/mappings/`, one per file, `model: '@/vehicle'` plus its rules) registers with the foundation; the build refuses one naming no `model`, or an `@/x` type (its `model`, or a `follow` line's `model`) or `keys_from` the foundation does not define. Its body, which `register` checks against the type: **in every rule the left side is written and the right side read**, so inbound `- listing.vin: VIN` (your field: their path) and outbound `- vin: listing.vin`. `fields` is a list of one-entry maps for `single` Sections only. A `multi` Section goes under `sections: [{ section, path, key, fields }]`, its fields by bare key, and inbound it needs `key`. An inbound `list` needs `key`, the path that identifies an entry. CSV and XML values are text, so an `int`/`decimal` field takes `number: {}` and a boolean takes a `lookup`. Outbound, `follow` reaches other entries: forward along a reference (`- quiz: { field: identity.quiz_ref }`), or in reverse to the one entry of a type whose field names one above (`- key: { model: '@/quiz-key', field: identity.quiz, names: quiz }`). A rule reads a followed entry as `quiz:identity.slug`. `reference/mappings.md` in the docs holds every key, conversion and refusal: read it before writing one. A library's mappings (its `mappings/`, named in its scope) are carried by `mappings: ['@acme/x']` in the foundation's `main.js`; `register` sends them from the library first, and the site names them in full. An `http` line may name `vendor: '@/courses#grade'` in place of an address: a function in a compute file (`src/compute/<name>.js`, or a library's `compute/` carried by `compute: ['@acme/x']` in `main.js`), run by the platform; only such a line may also take `enabled: true`. A compute file is one plain module of named function exports with no imports, sent as written; a call takes `input` (what `mapping` wrote), returns a JSON object read by `reply`, and changes nothing outside itself. `uniweb compute run courses#grade --input in.json` runs one under the rules it runs by (no Node globals, no network, frozen built-ins), which a test in Node doesn't. The full rules are in `web-apps/compute-functions.md`.
- A team's `all: edit` reaches the entries once the member confirms it is them (below); a team's `add` and `members: edit` need no confirming. Who is put in a team, and roles, are never the file's.
- **`members` is everyone with an account, never the people who paid.** A paying group is a team that `joins: { holds: [types] }`: the backend puts in whoever holds a record of a type listed, bought or by a live subscription, and takes them out when it lapses or is refunded (a gift doesn't count; the owner adds that person by hand, and either reason keeps them in). The file names types only; a condition on one record, and which teams may buy an offering, are set in the Solution Owner Console. Name the team in `access` like any other: `'@/photo': { add: [paid-members] }`.
- **A site never learns which teams the viewer is in.** Show a member-only screen by what they may do: `useMayCreate`, `mayDo`, and for buying `offeringState`.
- A static build carries none of it. A pull writes it back here, never into `site.yml`.

## Your admin area, and the Solution Owner Console

A site with an engine is a solution: public pages, and its signed-in part, the app (above), with screens for each role, the people who run it included: its staff, its instructors. Those screens are its **admin area**, which you build, branded and in the solution's own words, with what follows. The **Solution Owner Console** is the engine's own administration, the same for every solution: the payment account, the teams and who is in them, roles, an integration's address and keys, the store's offerings and coupons. Never rebuild those; link to it (`adminHref`, below). `web-apps/building-a-solution.md` in the docs walks the whole path.

From a terminal, once the site is published and its engine is running, `uniweb site admin` opens the Solution Owner Console in the browser, signed in as the site's owner, and `uniweb site visit` opens the site signed in the same way. Only the owner can use them. The address they open signs the person in, so they never print it: where no browser can open, they say so and stop, and the person runs the command where one can.

## Selling

```jsx
import { useStore, useCoupon, couponReason, useEntitlements, STORE_REASON, COUPON_REASON } from '@uniweb/sdk'
const { status, offerings, stateOf, buy, working } = useStore({ entity: course.uuid })   // 'none': the site sells nothing
stateOf(offering)   // 'owned' · 'change' (another of a one_of set: change(offering)) · 'holds-another' (of a set they hold, can't switch) · 'not-eligible' (sold to some teams, not this person's) · 'take' (a free one-off) · 'not-ready' (payments not connected) · 'buy'
await buy(offering) // sends the buyer to pay; a free one-off is held at once
```

- **What the store sells is an entry of the engine**: a course or a membership your admin area creates with `useEntityWriter` or `useEntityForm`, or one the owner adds. Never a `records/` file: that is the site's content, which the engine never holds, so the owner finds nothing to put on sale.
- The owner sets prices in the Solution Owner Console, under **Store catalog**: create a catalog first, then add each entry with its price. They also connect their own Stripe account there. `price` is in the currency's smallest unit. Nobody signed in → `absent`: the store is a signed-in member's to read.
- Write an amount with `formatMoney(offering.price, offering.currency)`: "$49", "¥4,900", in the page's language. Dividing by 100, or by what `Intl` says of the currency, is wrong for some. Options are `Intl.NumberFormat`'s; "/ year" is your words.
- After paying, the buyer lands on `successUrl` (this page by default). The purchase is written when the payment's notice arrives, so the page there calls `refresh()` until the offering reads `owned`.
- A purchase lets the buyer read the record, and through it what its `sold_with` references point to: `useEntity({ schema: '@/lesson', uuid, via: course.uuid })`.
- **Only buyers act on what's inside a sold thing** when the engine checks it, not your UI. An entry can point only at records its creator can read or reach through a purchase, so: (1) don't open the sold type to `members` in `blueprint.yml` (signed-in people see its card in the store, and visitors through a public query); (2) the sold type lists its parts with `sold_with: true`; (3) what a buyer creates points at a part through a **`required`** reference (a submission's `quiz: { ref: '@/quiz', required: true }`). Then a non-buyer's create is `403`. A reference that isn't required, or that names the sold type itself, lets anyone create one. So does a plain reference to a part that `publicQueries` serves, its card alone included: leave the parts out of it, or declare `readable_with` on the reference, which keeps it to what its creator can read or reach through a purchase. The store shows the sold thing's card and the cards its card lists, so keep private data out of briefs.
- A member cancels a subscription on the site, never by writing to the owner: `const { entitlements, cancel, resume } = useEntitlements()`. A row held by subscription carries `subscriptions` (`{ id, status, current_period_end, cancel_at_period_end }`), and `ends_at` once every way it is held is ending, the date to show ("ends on …"). `cancel(id)` ends it when the period paid for ends, and access stays until then; `resume(id)` takes that back while the period runs.
- **A set held one at a time** (`store.one_of` in `blueprint.yml`, such as membership levels): `change(offering)` from `useStore()` switches the member's subscription to another of the set when its period ends (`offering.change.effective_at`), and `undoChange(subscription)` takes it back, as does `useEntitlements()`'s `undoChange(id)`, where a waiting subscription carries `change: { offering, effective_at }`. A checkout of one they hold another of is refused, `reason: 'holds_another'`.
- `useEntitlements()` — what the viewer holds, for "My courses". Who else holds an entry is the next section.
- Why a checkout was refused: `error.reason`. `STORE_REASON` names `no_store`, `not_eligible`, `coupon_not_applicable` (its cause in `error.extensions.cause`) `already_owned` (the buyer holds it) and `holds_another` (they hold another of a `one_of` set: offer `change` instead); the engine may name others, so word a fallback.
- **An offering the owner sells only to some teams** reads `can_buy: false` for anyone in none of them, and `stateOf` answers `'not-eligible'`: draw no Buy button, and show `offering.who_may_buy` when the owner wrote one ("Members only"). It never says which team. The same words reach visitors on the public catalog's offering.
- A coupon code: `const { check, coupon, applied, status, clear } = useCoupon()`. `check(code)` previews it with the checkout's rules: `coupon.discount` (`{ type: 'percent'|'amount', value, currency?, duration }`), or `valid: false` with `coupon.reason`, one of `COUPON_REASON`. `couponReason(coupon, offering)` adds `wrong_currency` (an amount off in another currency); a free offering ignores a code. Word each reason in your foundation, with a fallback for a new one. Then `buy(offering, { coupon: applied })`. It checks again, and a refusal's `cause` is the same set.
- Paying in the page: `buy(offering, { coupon: applied, inPage: true })` opens the provider's form in the page, and nothing navigates. `useStore()`'s `payment` is that form until it is paid or cancelled: `<Overlay onClose={payment.cancel}><div ref={payment.mount} /></Overlay>`. `payment.quote` is what it will charge, and `settling` names the offering while the store is read until it says `owned`. An engine with no payment account answers a page to pay on, and the buyer is sent there instead.

**Prices for visitors who aren't signed in** come as records, so the first page a visit lands on already shows them, to people and to search engines. A section type declares the store's catalog, a site query reads it, the section, its page or the whole site asks for that query, and the site's `blueprint.yml` opens it to visitors. All four are needed. Without `query: store` nothing fetches it, and the section gets no data, with no warning. The engine leaves the `publicQueries` line out (`not_a_site_type`) while no section's `data:` reads `@uniweb/catalog`.

```yaml
# queries.yml
store: { schema: '@uniweb/catalog' }
# site.yml, for the top-level pages and the layout areas; or a page.yml, or a section's frontmatter
query: store
# blueprint.yml
publicQueries:
  '@uniweb/catalog': { whole: true }
```

```jsx
// meta.js: data: { store: { schema: '@uniweb/catalog', whole: true } }
const catalogs = content.data.store   // [{ info: { name, currency }, offering: [{ entry: { schema, entity, brief }, price, currency?, charge_kind, recurring_interval?, on_sale? }] }]
```

- Join each record to the offering whose `entry.entity` is its uuid. This `entry` is records' reference, `{ schema, entity, brief }`; the signed-in store's offering (`useStore()`) names the same record `{ uuid, model_name, brief }`, so its `uuid` is this `entity`. `price` is in the currency's smallest unit, and `currency` is the offering's own or else `info.currency`.
- **Leave out an offering with `on_sale: false`.** The catalog lists what the owner has switched off, and a new offering starts off unless they chose to sell it at once, so a price still being decided is among them. The signed-in store leaves these out itself.
- More than one catalog means none is the store, and a buyer can't pay: show no price.
- It needs the site's backend and Live Records (`records: true`). Buying, and anything that is one member's own, is `useStore()` after sign-in.
- A price the owner changes reaches visitors within a few minutes, with no publish: the host keeps each answer for about five, and a page it has rendered until something the page shows has changed. Checkout charges the store's current price.
- The catalog is the backend's, written by the owner in the app, so a build and a push refuse `records/uniweb/catalog/` files.

## Who holds an entry, gifts, and the staff's records

```jsx
const { status, holders, counts, give, end } = useHolders({ schema: '@/level', uuid, all: true })   // or entries: [levels], several read together
holders[0]   // { entry: { uuid, model_name }, account: { uuid, handle, brief } | null, email | null, sources, since, ends_at?, ended_at?, subscription? }
nameOf(holders[0])                                       // what to call them; '' once their account is gone
await give('ada@example.com', { until: '2027-12-31' })   // a handle, an address, or a row that carries their account; the last day they hold it, or none for good
await end(holders[0])                                    // ends the gift; what they bought stays theirs
```

- For whoever administers the entry: its owner, an `admin` on it, or a team with `admin` over the type once its member confirms who they are (below). Everyone else, a buyer included, reads `forbidden`: draw nothing.
- `sources` holds `purchase`, `subscription` and `comp` (a gift). `endedSince: '2027-01-01'` lists too whoever stopped holding it since, `sources: []`, with `ended_at`. Without `all`, a page at a time: `more()` while `next`.
- Giving again replaces when it ends: given for good, then until a day, it ends that day. An import of members skips the holders with no `ends_at`.
- A gift to an address nobody has signed up with holds nothing yet: `give` answers `offered`, `useGiftOffers({ schema, uuid })` lists it, `withdraw(offer)` takes it back, and whoever signs up with the address holds the entry. The engine mails nobody about a gift.
- `messageHolders({ entries, subject, body, accounts? })` writes to everyone who holds one of the entries, in their inbox (`kind: 'holder_message'`) and by email, once each, and answers `recipients`. `accounts` narrows it to some, by their rows.
- `useChanges({ schema?, uuid?, since?, until? })` — who added, edited, deleted, drafted or gave what: `{ act, at, actor, entry: { uuid, model_name, title }, subject?, detail? }`, for whoever administers the type. `usePayments({ schema?, since?, until? })` — the payments the store took, for the owner and the teams `payments:` names: `{ kind, paid_at, amount, currency, person, records, refund? }`, `amount` in the currency's smallest unit (`formatMoney`). Both come newest first, a page at a time or `all: true`, and read `forbidden` until the viewer confirms who they are, so offer that where `useElevation()` says `available`.
- `since`, `until`, `endedSince` and a gift's `until` are days where the reader is, `'2027-06-30'` or a `Date`, and the last one is whole. Never build the moment yourself.
- Outside React: `listHolders`, `giveGift`, `endGift`, `listGiftOffers`, `withdrawGiftOffer`, `listChanges`, `listPayments`.

## The inbox

```jsx
const { unread } = useNotifications({ every: 60_000, list: false })              // a badge, polled lightly
const { notifications, markRead, dismiss, markAllRead } = useNotifications()   // the rows, when opened
```

Each row is as the backend sends it (`kind`, `payload`, `read_at`, …). For `kind: 'entity_shared'`, `payload` is `{ entity_uuid, entity_model, permission, actor_handle }`. The kinds grow: draw those you know, pass over the rest. There is no push: poll the count, and read the list when it is opened.

## Signing in and up

```jsx
const { options } = useSignInOptions()   // signup, email_sign_in; password: { min_length } and email_code: { length, lifetime_minutes }, each present only while offered
const { signIn, challenge, completeChallenge, resendVerification, withProvider, returned } = useSignIn()   // username, @handle or address
const code = useEmailSignIn()            // where options.email_code: requestCode({ email }) → confirmCode(code); one door for new and returning members
```

Draw each way only where `options` states it. `withProvider(id)`, for each of `options.providers` (`google`, `microsoft`), leaves for the provider and comes back to the page, where `returned` is `{ outcome: 'signed-in' }`, `{ outcome: 'link', provider }` (an account here already has that address: it signs in by password or code) or `{ outcome: 'error', reason }` (`oauth_provider_refused` when the person turned the provider down). `signInReturnPath()` reads a sign-in page's `?next=`, a path on the site only. For an account with a second factor, `signIn` and `confirmCode` answer `challenge: { kind: 'totp' }` and no session: ask for the authenticator's code and finish with `completeChallenge(code)`; a wrong code ends the attempt. `useFeedback().send({ message, kind, rating })` sends a member's feedback to the site's administrators. The backend answers an emailed code's request alike for every address, and the confirming code makes the account of an address that has none. Every refusal names `error.reason`, with the values a message needs in `error.extensions` (`password_too_short` and `min_length`, `email_code_wrong` and `tries_left`, …); `ACCOUNT_REASON` lists them, and too many codes is `kind: 'rate-limited'`. The words are the foundation's, from content.

## Acting as an administrator

An administrator's session reads what their role reaches and changes nothing through the role until they confirm it is them; their own records they edit as always.

```jsx
const { run, asking, cancel, available, elevated, until, ways, elevate, requestCode, elevateWithCode, lower, error } = useElevation()
// onClick={() => run(() => deleteEntity({ uuid }), t.remove)}: does it at once for someone confirmed; else keeps it, and does it
//   when they confirm. While it is kept, asking is what you passed second (true with nothing): draw your dialog on it, cancel() to close.
//   One useElevation() at the top of the app, its run handed down, serves every screen
//   run asks whoever holds a role, whatever the work is. An entry that may be their own: mayDo(entry, 'delete') === 'now' ? remove() : run(remove)
// available: the account holds a role that does more than read — offer it only then
// a session asked for no confirmation (the Solution Owner Console's, for the owner) acts in full: elevated true,
//   available false; on the site's own pages the owner confirms, as every member does
// ways.password: elevate({ password }); refusal: error.kind === 'auth'
// ways.emailCode (an account made by an emailed code): requestCode(), then elevateWithCode({ code })
// an account with a second factor: elevate({ password, code }); one that signs in through a provider: withProvider(id),
//   which comes back to the page confirmed, or with error.reason === 'oauth_step_up_not_linked'
// elevated turns false at `until`; lower() ends early
```

After each change, every entry and list read before is read again. It does not open the backend's administration — the Admin link does:

```jsx
const { adminHref } = useSession()
{adminHref && <a href={adminHref}>Admin</a>}    // navigate, never fetch: the answer is a redirect with a one-time credential
```

`adminHref` is set only for an account the backend's administration admits; `null` otherwise.

## Mailed links, access, units

**Mailed links** (sign-up confirmation `?verify=`, password reset `?reset=`, an emailed code's sign-in `?signin=`, a visitor's request `?request=`, an offer `?offer=`) arrive at the site's root; the landing page finishes the step:

```jsx
const { step, status, error, confirm } = useMailedLink()
// step: null | 'verify' | 'reset' | 'signin' | 'request' | 'offer'   status: 'idle' | 'working' | 'done' | 'error'
```

`verify` finishes by itself on the page it lands on, confirming the address without signing the person in, so its next step is a sign-in. `signin` waits for `confirm()`, the person's click: whatever opens a link first, a mail scanner's prefetch included, would spend it. `reset` waits for `confirm(password)` (`error.reason === 'password_too_short'`; the link works again), and `request` for `confirm()`, the visitor's own click. `offer` is what was sent to an address before it had an account here (an invitation, an entry shared with it, an integration's mail): it is claimed once someone is signed in, whatever their own address. The token leaves the page's address once its step is done. Render it where the root renders (a header or layout). Never copy the token anywhere. `from` is the page the person asked for the link on, to take them back to: `null` in another browser than the one they asked in, or after an hour.

**Invitations** a unit's administrator sends wait for the member in `useInvitations()` (`invitations`, `accept(id)`, `decline(id)`); draw it where a signed-in member lands, since an invitation to an account comes with no link.

**Access to an entry** — whoever administers it grants `read` | `edit` | `admin` and revokes it:

```jsx
const { status, owner, grants, grant, revoke, leave, working } = useAccess({ schema: '@/course', uuid: course.uuid })
// status 'ready' for whoever administers it; 'forbidden' → draw nothing
await grant({ handle: 'sam' }, 'read')     // or { email }, or an account id
await revoke(grants[0])                    // or an offer among `pending`
```

By `{ email }` it reaches the account that verified that address on the engine. An organization's entry (what a member creates lands in the organization) refuses an address nobody there verified, `error.reason === ACCESS_REASON.emailReachesNoAccount`, and their handle still works; someone outside the organization is refused by address or handle, `ACCESS_REASON.notAnOrgMember`, with the organization in `error.extensions.unit`. For an entry of no organization, an address with no account is emailed an offer instead (`outcome: 'offer'`, not `'grant'`), listed in `pending` until claimed through `useMailedLink`'s `offer` step or revoked; revoking one claimed meanwhile is refused, `ACCESS_REASON.offerClaimed`, and its claimant is among the grants.

Giving access is a person's decision through your UI — not a grant per entry from code; for "the course's staff read every submission" declare `readable_with` on the schema. Giving again replaces (`read` after `edit` lowers). An entry given to the viewer lists with `via: 'grant'`; `leave()` gives it up.

**Where a create lands:** the root of the organization the backend is founded with, unless the create names a unit the viewer is placed in:

```jsx
const { units } = useUnits()   // [{ unit, id, handle?, name?, parent?, depth, primary }]
await createEntity({ schema: '@/submission', unit: course.unit, items: [...] })
```

**A unit's administration**, for its administrator once they confirm who they are (`absent` until then): `useUnitStaff({ unit })` gives `roles` with `grant({ account, role })` and `revoke(row)` (`content_reader`, `content_editor`, `unit_admin`; the last only to someone placed in the unit, with a second factor, else `reason: 'not_an_org_member'`), and `archive()` / `restore()`, which takes the unit and those below it out of use (a write there is refused `unit_archived`). `useUnitEntryGrants({ unit, schema })` gives `read` | `edit` | `admin` on a type's entries there: `grant({ account } | { team } | { members: true }, permission)`, `revoke(to)`.

Nested items in one create: give an item `uuid: uuidv7()` and a later item names it as `parent` (`{ section: 'degrees/thesis', parent: degree, data }`); those uuids serve the write alone.

**Sent twice, made once:** give a create the new entry's own `uuid`, made once when the person starts adding it (`const [uuid] = useState(uuidv7)`), and a second click or a retry answers with the entry the first one made. Without it, each call makes an entry.

**A member's form for an entry** comes from its type: `const { form, save, errors } = useEntityForm({ schema: '@/course', uuid })` (no `uuid`: a new entry), held by kit's `useFormValues(form)` and drawn with the component that draws every `@std/form`; `save(values)`. Each control carries its field's kind and rules; `save` checks them first, and `errors` holds each problem by control path (`head.title` → `{ rule: 'max_length', max_length: 20 }`) for the foundation to word. A `File` in a `file` control is uploaded on save. List sections are written with `useEntityWriter`.

**A member's uploads:** `const { upload } = useUpload({ entity })`, then `await upload(input.files)` → `[{ url, assetId, assetExt, name, type, size, prepared, note?, video? }]`; store `url` in the entry. Each goes up under the member's own name, its extension what goes up. Each file is prepared in the browser first, by the rule for uploaded media: a picture becomes a WebP when that makes it 10% smaller or turns it upright, and whatever is kept in its own format loses its location and camera data. Tell the member a `note`: `unconverted` (a TIFF or HEIC the browser couldn't convert) or `unreduced` (a video outside the rule: `video.outside` says which of `codec`, `size` and `bitrate`). Upload through `useUpload`: it is what keeps a photo's location from going up with it.

## The engine on your machine

A web app's template, such as `app` (its site asks for `backend` and has a `blueprint.yml`), gets its own Application Engine at `uniweb create`: Apple's `container` (macOS 26+) or Docker runs it from `~/.uniweb/engines/<name>/`, and `site.yml` names it, `$devBackend: { backend: …/api, records: …/{locale} }`. `uniweb engine setup` does the same for a project that already exists. **Read `uniweb engine guide` before you build on it**: the engine's own guide, printed from the engine running here, says what its members are, how a setting changes, and what exists only once live. The person signs in to Uniweb in their browser; relay the link and wait. The engine's licence is theirs to accept, never yours: when setup stops on it, show them `uniweb engine licence`, and with their yes run `uniweb engine licence --accept <version>`, then `uniweb engine setup` again. Setup also gets the engine's check-in from Uniweb: the engine checks in at each start and about once a day, and works offline until its lease ends. Its organizations are the person's on Uniweb, their handle and each org they belong to (one they join later is founded at the next check-in; `uniweb engine status` lists them), so a foundation's types register under the names they will have live, `@acme/…`, and one scoped to an org the person isn't in can't register until they join it on Uniweb and the engine checks in again (`uniweb engine stop`, then `start`); renaming the engine's handle in its files only hides that until publish. While it can't serve (a licence to accept, a lease that ended), it serves nothing, and `uniweb dev`, `uniweb engine start` and `uniweb engine status` say why and what to do. `uniweb dev` registers nothing on it until it serves. A newer engine release is said as a notice and changes nothing until `uniweb engine update` moves the engine to it. That keeps its data when the release opens it, and otherwise asks, or takes `--yes`, before wiping it.

`uniweb dev` then starts the engine if it's stopped and registers the foundation's data schemas on it with the engine's own key, again whenever `src/schemas` changes (`uniweb engine register` does that on its own). Each registration raises `uniweb.engine` in the foundation's `package.json` to the engine's release, such as `"1.5"`, and never lowers it: leave it, since `uniweb publish` sends it and a live engine older than that refuses the foundation rather than run it. After the first registration it sends `blueprint.yml` once. While a line names a type, mapping or compute file none of the foundations declares yet, which the engine would leave out for good, it waits and says which lines. It sends the blueprint once they do: a section type that reads `@uniweb/catalog`, for instance, registers again when its `meta.js` is saved. A script that seeds test data talks to the engine as a page does, at `/_api` on `uniweb dev`'s address (`uniweb dev --status`), since what the engine answers, an upload's address among it, is a path on the site's origin; test accounts sign up and confirm from the mail the engine keeps, and `uniweb engine guide` says where. The page talks to the engine through the dev server, so cookies behave as in production, and queries are answered from `records/` and the engine's public entries together. The engine calls the foundation's compute functions from your working copy, so an edited function answers its next call. A setting changed after the blueprint was taken changes in the engine's Solution Owner Console (`uniweb engine status` prints where it is, and the owner's sign-in link). `uniweb engine reset --yes` wipes the engine and starts it over, so the next `uniweb dev` registers the data schemas and sends the blueprint again. Run it when the engine refuses a type change its entries can't take (it upgrades a type in place, adding to it), and before going live: the live engine starts from `blueprint.yml` and the types, never from the local one's data. The CLI never signs in to the engine, and `uniweb login` refuses it: registering data schemas there is a registration, not a publish. The CLI stays signed in to Uniweb, and going live is `uniweb publish`, as for any site.

## Against the site as published

Once the site is published, `uniweb dev --published` serves this copy (its foundation and pages, with live reload) against the published site's services. Members sign in to its real backend and may do what it enforces, and pages show the records its visitors see, the entries its public queries open included. The dev server reads the service addresses from the published page and forwards each request, so the page talks to one origin and sign-in cookies behave as on the published site; `$devBackend` is not mounted. Under `--published` the copy sends its own types in full (`@acme/track`), as a build does, so the backend answers for the types it holds: one you add reaches it when you publish again. Record files reach the page through `uniweb push`, which a published site serves at once. It is the published site's real data, members' entries included, and the output says so.
