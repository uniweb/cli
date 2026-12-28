# Guide: foundation

Lane guide — AGENTS.md procedure step 6 loads it before any foundation code is written. Signatures and props: the kit is on disk at `node_modules/@uniweb/kit`; full API in `reference/kit-reference.md`.

## Discovery and entry

PascalCase files and directories at the root of `sections/` are auto-discovered; nested levels need a `meta.js`; lowercase directories are organizational; `hidden: true` excludes a component entirely. Discovery accepts a `.js` component only without JSX — JSX compiles in `.jsx`/`.tsx` only, and the build stops on a `.js` file holding it.

**Source root.** The `src/` directory *is* the foundation; the build reads `package.json::main` (`./_entry.generated.js` for new scaffolds). Older foundations nest source in `foundation/src/` with `main` pointing at `./src/_entry.generated.js`; both work.

**`main.js`.** One `export default { … }`: identity (`name`, `description`) and capabilities (`defaultLayout`, `defaultSection`, `viewTransitions`, `defaultInsets`, `xref`, `outputs`, `handlers`, `data`), plus an optional named `vars` export. Section types and layouts are merged in by `@uniweb/build`; you never write that wrapper. The build carries into `dist/entry.js` only what a published page reads — code it calls and lean data (`defaultLayout`, each var's `default`/`type`/`applyTo`, each `data:` key's schema ref); `name`, `description`, labels stay out and reach the editor via the schema. The file is plain JavaScript: a component it declares lives in a `.jsx` it imports. When you import your **own** `main.js` from a component (e.g. `compileDocument(website, { foundation })`), you get the bare default object — pass it through.

## Rendering content with Kit

Content fields are HTML strings from markdown (`<strong>`, `<em>`, `<a>`). Kit's text components render them: `H1`–`H6`, `P`, `Span`, `Div`, `Text` (with `as`). They render their own tag — `<H2 text={…} />`, never `<h2><H2 /></h2>`.

**Full content rendering** for article/docs sections where the author controls the flow:

```jsx
import { Section, Prose, Article } from '@uniweb/kit'
<Section block={block} width="lg" padding="md" />   // the whole section, on its own; no insets
<Prose content={content} block={block} />           // or only its prose, in your own markup; pass block if the content has insets
```

`Prose` renders headings, paragraphs, images, snippets, lists with prose typography. Markdown footnotes (`[^1]` and a `[^1]: the note` paragraph in the same file) become numbered links with the notes listed at the end; a section drawing `content.paragraphs` itself sees them as the text they are. Tagged data blocks are skipped (read them from `content.data`). It also works as a typography wrapper: `<Prose>{children}</Prose>`. `Article` is `Prose` in a semantic `<article>`.

**Drawing an element your own way.** `components` on `Prose`, `Render`, `Article` or `Section` replaces how one element type is drawn, and kit keeps the rest. An entry receives `{ element, block, children }`: a `codeBlock` has `element.text` and `element.attrs.language`, a `dataBlock` (a tagged fence, drawn where the author put it) has `element.tag` and `element.data`, and a `concept_block` has `element.tag` and `children`. To use it across sections, wrap `Prose` once in a component of your own.

```jsx
import { Prose, Code, Mermaid } from '@uniweb/kit'

function CodeBlock({ element: { text, attrs } }) {
  return attrs?.language === 'mermaid'
    ? <Mermaid source={text} />
    : <Code content={text} language={attrs?.language} />
}

<Prose content={content} block={block} components={{ codeBlock: CodeBlock }} />
```

**Diagrams.** `Mermaid` draws a ` ```mermaid ` fence, and only where a foundation passes it one like this: elsewhere the fence stays code. The prerendered page holds the source as code, and the diagram replaces it when it comes near the view, so expect the page to move by the difference in height. Its colors come from the section's tokens. It's an image, drawn by an engine in a sandboxed frame loaded from a CDN, so its nodes can't be clicked, its text can't be selected, and its labels use the system font. A foundation that doesn't import it carries none of it.

**Prose styling.** `<Prose>` and any container you put `<Render>` output in use kit's `prose` classes, supplied by one import in `styles.css`:

```css
@import "@uniweb/kit/prose-tokens.css";
```

Skip it and prose is unstyled (lists lose bullets) while the markup looks right; the build warns and `doctor` flags it. `size` picks a step (`prose-sm`…`prose-2xl`) of the site's reading size, which `theme.yml` sets under `vars:` — `prose-size`, `prose-leading`, `prose-measure`, `prose-flow`, `prose-h1`…`prose-h4`; spread `proseVars` from `@uniweb/kit/prose-vars` into `main.js vars` to declare them. `<Prose>`/`<Article>` fill their box (`max-w-none`); set width on the box around them. Utility classes and element variants (`prose-headings:tracking-tight`, `prose-a:no-underline`) override; there are no palette modifiers and no `prose-invert` — colors are already the theme's.

### The Kit, by use case

**Text:** `H1`–`H6`, `P`, `Span`, `Div`, `Text`, `PlainText`
**Dates:** `DateText`, `formatDate(value, options)`, `dayOf(moment?)` (below)
**Content:** `Section`, `Prose`, `Article`, `Render` (ProseMirror → React), `ChildBlocks`, `ChildGrid`, `splitContent()`
**Media:** `Visual` (a `content.media` item by kind; or first of inset/video/image), `Image`, `Media` (video), `Icon`, `Asset`, `SectionBackground`
**Navigation:** `Link`, `useActiveRoute()` (in a menu, `isActiveOrAncestor(page)` for the highlight and `isActive(page)` for `aria-current="page"`, which a screen reader reads), `useWebsite()`, `useRouting()`; a page's own addresses: `Subroutes`, `SubrouteLink`, `useSubroute()` (below)
**Header/layout:** `useScrolled(threshold)`, `useMobileMenu()`, `useAppearance()`
**Overlays:** `Overlay`
**Keyboard:** `useShortcut('mod+k', fn)`, `useShortcuts({…})`, `useShortcutLabel('mod+k')` — `mod` is Cmd on Apple, Ctrl elsewhere; the label renders per platform
**Documentation shells:** `useHeadings()` (the page's headings + the one being read, prerenderable), `website.getBranchHierarchy({ route, for })`, `useVersion()` — `versions` for a switcher (`version.href` is where each leads from this page, for `<Link>`), `isOlderVersion` and `latestVersion` for a notice, `hierarchy({ for: 'left' })` for a menu of one version (the whole tree on a site with none). Kit ships no ready-made layout; write yours in `layouts/`.
**Layout helpers:** `useGridLayout(columns, { gap })`, `useAccordion({ multiple, defaultOpen })`
**Theming data:** `useThemeData()`, `useColorContext(block)`
**Records:** `useRecords` (a visitor's filter, order, next page), `useWholeRecord`, `useQueryable`; an API of your own: `useFetched`, `useCacheEntry` (`uniweb guide data`)
**Code fetched when it is drawn:** `onDemand(load, { waiting, failed })` (*Packaging*)
**Forms:** `useFormValues`, `valueAt`, `useFormSubmit`, `submitForm`, `resolveSubmitTarget` (services guide)
**Utilities:** `cn()`, `SafeHtml`, `SocialIcon`, `filterSocialLinks(links)`, `getSocialPlatform(url)`, `getLocaleLabel(locale)`
**Other styled:** `Code`, `Mermaid`, `Enlargeable`, `Alert`, `Table`, `Details`, `Divider`, `Disclaimer`

Things you won't discover from exports:

- **`<Link>` takes `to` or `href`.** `to="page:about"` resolves a page id (survives moves) or a route, never a directory's name: the homepage is `page:/`, or `page:home` only when its `page.yml` says `id: home`. External URLs get `target="_blank"`; `reload` forces a full load.
- **A link back to a list is `<Link to="/store" back>`.** A link opens its page at the top, even the page the visitor just left, since the runtime restores a page's scroll only on back and forward. `back` steps back when the page before was that page (steps within this page don't count), so the list returns where they left it, and is an ordinary link otherwise. `useGoBack('/store')` does the same for a button. Keep the list's filter in `usePageState`, which stays with the page, so the view comes back too.
- **A modal needs `<Overlay>`, not a bigger z-index.** Each layout area's wrapper has its own layer, which makes it a stacking context; a `fixed` dialog inside one paints at its area's place in the stack, under the header/footer. `<Overlay onClose={close}>` renders into `document.body`, contains focus (moves it in, cycles Tab, marks the rest `inert`, returns it), handles Escape, scrim click, scroll lock; a dimmed scrim you override with `className` (`bg-transparent` removes it). `modal={false}` for a toast. Your dialog markup stays yours.
- **A reader can open a picture larger.** `components={{ image: EnlargeableImage }}` does it for an image in a page's body, and `Mermaid` does it on its own (`enlarge={false}` turns it off). `<Enlargeable>` goes around a picture a section draws itself. It's offered only when opening shows the picture noticeably larger, and the prerendered page doesn't change.
- **A record's date is a day, a month or a year, never a moment.** `<DateText value={article.date} />`, or `formatDate(value, options)` for a string, writes it in the page's language: `2026-05` as "May 2026", `2017` as "2017". `new Date(date)` reads each as midnight in UTC, so written with `toLocaleDateString()` it is the day before anywhere in the Americas, and nothing warns. Options, as props too: `Intl.DateTimeFormat`'s (`dateStyle: 'long'` with none), `until` for a run of dates, `timeZone`, `locale`. A date and time with an offset (`2026-05-28T16:00:00-04:00`) reads as written, 4:00 PM, and one in UTC (`…Z`) on the reader's clock. `dayOf()` is today as a date field holds it, so `event.date >= dayOf()` compares; `toISOString().slice(0, 10)` is UTC's day.
- **Kit brings no words.** What a reader or a screen reader meets comes from your foundation, so `Media` takes `playLabel`, `Asset` `downloadLabel`, `Disclaimer` `closeLabel` (it has a button at its foot only with one), `Prose` `footnoteBackLabel` and `DataPlaceholder` `label`. Without one it uses what the author wrote, a role or a symbol: a play button with no caption or alt is named `▶`. `<Link>`'s own tooltip is only a social service's name, an address or a number, so a link holding only an icon needs a `title` or `aria-label` from you. Words your own section draws are content: *A section's own words*, below.
- **A word wider than its box breaks**, so a long heading can't pan a phone's page (`overflow-wrap: break-word`, in kit's base). What must stay whole in a narrow box says `whitespace-nowrap`: a big numeral, a figure, a number with its unit. Without it, `10 min` in a tight box comes out as `10 mi / n`.
- **Headings balance their lines and a paragraph's last line keeps company**, inside prose and out (`text-wrap-style: balance` on `h1`–`h6`, `pretty` on `p`, in kit's base, at no weight). It sets only the style, so text in a `whitespace-nowrap` box stays on one line. A `text-wrap` or `text-*` class of your own wins; don't write the default again.
- **Kit hooks are SSR-safe.** "document is not defined" → use the hook, don't add guards.
- **`cn()` drops an earlier `leading-*` when a `text-<size>` follows**, since Tailwind's size classes set line height too: `cn('leading-[1.1] text-4xl')` → `text-4xl`. Put the size first, or fold the leading into it (`text-[clamp(2rem,5vw,4rem)]/[1.1]`).
- **"3 of 12 pages didn't render"** means the build stopped, exit 1, because a section threw while rendering a page, and `dist/` isn't complete. It names the error, the section type and the pages. A section that only fails here reads something only a browser has; `uniweb dev` won't show that one.

### Icon

**An icon your code draws is imported**, so it is in the page from the first render, with nothing to fetch:

```jsx
import { LuSend, LuMapPin } from '@uniweb/icons/lu'   // a dependency: npm install @uniweb/icons
<LuSend size={18} />                                  // size defaults to 1em
<LuMapPin className="text-link" />
```

`@uniweb/icons` holds Lucide (`/lu`), Heroicons (`/hi`, `/hi2`) and Feather (`/fi`), each icon a component under its react-icons name, so `react-icons/lu` becomes `@uniweb/icons/lu` with nothing else changed. They are the same drawings an author's names get, drawn by kit's `<Icon>`, and a build keeps only what you import. The path names the family because a prefix can name two (`HiArrowDown` is in Heroicons v1 and v2). The drawing as a string, for a map of icons: `import send from '@uniweb/icons/families/lu/send.js'`, then `<Icon svg={send} />`. For another family, use that family's own package. **An icon an author names arrives as a name**, and `<Icon>` fetches it, since a site has no build:

```jsx
{content.icons.map((icon, i) => <Icon key={i} {...icon} />)}   // the section's markdown
<Icon icon={record.icon} />                                    // a record's field or a param: `lu-baby`
<Icon name="close" />   // built-in, no network: check close menu chevronDown chevronRight externalLink download play …
```

A name written in your code (`<Icon name="search" />`) is fetched the same way: until the browser has it, a prerendered page can show an empty box in its place. Other props: `url`, `size` (default `'24'`), `className`.

## Structured data

The site's and the page's JSON-LD are framework's: every prerendered page's head states the site, its publisher (`site.yml` `seo.publisher`), the page and its breadcrumb trail. Write none of those. What a section shows, only its type knows, so it states that with kit, in its render, from the content it draws:

```jsx
import { StructuredData, useStructuredDataIds, stripTags } from '@uniweb/kit'
const ids = useStructuredDataIds(block)          // { site, publisher, page }: the head's @ids
<StructuredData data={{ '@type': 'FAQPage', '@id': ids.page, mainEntity: content.items.map((item) => ({
  '@type': 'Question', name: stripTags(item.title),
  acceptedAnswer: { '@type': 'Answer', text: stripTags(item.paragraphs.join(' ')) } })) }} />
```

Never a `<script type="application/ld+json">` of your own: `stripTags` gives back the literal `<` of `&lt;`, so an author's `</script>` ends a hand-written script on the prerendered page, and what follows runs. `StructuredData` escapes it, adds `@context` and drops empty values. A standard record states itself in one call, its type's mapping with the page's `@id`s: `<StructuredData data={recordStructuredData(block, '@std/location', place, { type: 'Dentist' })} />` (`{ main: true }` on the record's own page; `reference/kit-reference.md` § StructuredData lists the eight types). So business facts (address, hours, coordinates) belong in a record of `@std/location`, never a section's data block.

## Section wrapper and sticky

The runtime wraps every section in a bare `<section>` with its background, and a context class when the section pins `theme:` — no padding of its own to reset. `Type.className` adds classes to that wrapper; `Type.as` changes its tag. The built-in layout already wraps the header area in `<header>` and the footer area in `<footer>`, so `Header.as = 'header'` gives a header in a header. Use `as` to say something the layout doesn't:

```jsx
Header.className = 'border-b'
Header.as = 'div'
```

**Sticky is a setting.** `sticky: true` in the type's `meta.js` (an author turns it off with `sticky: false`); the runtime makes sticky the box that can stay in view. A body section sticks the same way and stays below the stuck header: the runtime publishes the header's reach as `--uw-sticky-top` (a type's `top` overrides: `sticky: { default: true, top: '4rem' }`). Section links land below the stuck header. Keep the bar in the flow: a bar made `absolute` or `fixed` leaves the runtime nothing to measure, and section links land under it.

**A header over the opening section is a setting too.** `underHeader: true` in a type's `meta.js` (a hero whose picture reaches the top of the window; an author turns it off with `underHeader: false`) has the runtime lay the header over that section when it opens a page: the header's box takes no room, the section starts at the top, and the header keeps its height, stuck if it sticks. The section pads its content by `var(--uw-header-height)`, which the page's stylesheet gives it: what the browser measures, before that the header type's `height` (`height: 'var(--header-height)'` in its `meta.js`), and `0px` where the layout draws no header. A layout that sets its body beside its header, such as one with a sidebar, says `underHeader: false` in its own `meta.js`, and no section lies under the header on its pages. The header reads `block.getNextBlockInfo()?.underHeader`, true only when it lies over that section, to paint itself see-through, and its box carries `data-uw-header="over"`. A header whose bar is ever see-through, there or frosted on scroll, says `background: 'self'` and paints its own bar (`bg-section` where solid): otherwise the theme paints its section's surface behind the bar. A child in `<ChildGrid>` sticks beside its column, and scrolls with the page at one column. A sticky section inside `overflow: hidden` can't stick — use `overflow: clip`. A layout that wraps an area in its own element makes it sticky when `page.isSticky('header')`. `uniweb dev` names a sticky element that cannot move in the console.

## meta.js in full

```js
export default {
  title: 'Feature Grid',
  description: 'Grid of feature cards with icons',
  family: 'features',
  content: {
    title: 'Section heading',
    paragraphs: 'Introduction [0-1]',
    items: { label: 'Feature cards [3-6]', content: { icon: 'Icon [1]', title: 'Feature', paragraphs: 'Description' } },
    media: 'Photo, video or diagram [1]',
    // sequence: 'Prose and media',    // renders content.sequence — the section as written
  },
  params: { … }, vars: { … }, data: { … }, presets: { … },
  context: {}, initialState: {},
  // sticky: true, underHeader: true, height: '4rem', background: 'self', area: 'header' — section settings and placement, below
}
```

**`content:`** names what the component reads, each as an author label with optional count: `title`, `pretitle`, `subtitle`, `paragraphs`, `links`, `lists`, `items`, `media`, `icons`, `documents`, `snippets`, `tables`, `math`, `quotes`, `sequence`. It is a description for the editor and for other agents, not a validation schema. Take what you expect — `content.paragraphs[0]` if you need one paragraph — and render every paragraph or every item only when showing them all is the point. A section may hold content the type never reads; don't enumerate it, validate it or react to it.

- **`media`** is an image, a video, or an embedded component. `media: { label, types: ['image'] }` narrows it; `image:`, `videos:`, `insets:` are the same slot narrowed to one type. Read `content.media` (author's order, each with `kind`) and render with `<Visual media={content.media} block={block} />`. `<Image>` would drop a diagram placed there; `<Media>` is a video player. An image's `width` and `height`, when it has them, reach the `<img>` as attributes, through `<Visual>`, `<Image value={image} />`, `<Render>`, `<Prose>` and `<Article>`. So a class or a stylesheet rule that limits only its height needs `w-auto` too (`h-8 w-auto`, `max-h-16 w-auto`), or the width stays the file's. A section that draws its own `<img>` passes them itself where nothing else gives the picture a box: `<img src={image.url} alt={image.alt} width={image.width} height={image.height} />`. A row of logos at `h-10 w-auto` needs them, or each logo opens sideways as it loads, and so does a picture at `w-full`, or what's under it jumps; `h-full w-full object-cover` in a parent with its own shape holds its place without them.
- **`sequence`** says the component renders the whole section as written. `{ label, except: ['table', 'math'] }` names kinds it leaves out; `placement` the placements it lays out — `true` (all four, what `<Render>`/`<Prose>`/`<Article>` do), a list, or a map per kind. An editor offers an author only those.
- **`items: { label, content: {…} }`** says what each entry holds.

**`family:`** — an editor's section picker needs to know what a type *is* for its illustration, icon and translatable label; the icon is the family's. Name the component for its family (`uniweb families`: `Hero`, `Footer`, `Pricing`, `FAQ`, `CardGrid`, …) or declare `family: 'hero'` for a variant (`HeroWithEstimate`). Leave it off when nothing fits; `uniweb doctor` shows what each section resolved to.

**`meta.js` is a user interface.** Published, every `meta.js` becomes the foundation's schema and the visual editor builds controls from it: a `select` with `options` is a dropdown, a `boolean` a toggle, `label`/`description` the words an author reads, each preset a one-click choice.

## Two worlds: section types and your own components

`{ content, params, block }` is how **section types** work — a public interface with authors, documented by `meta.js`. Everything under `components/` is a normal React project: any props, any composition, any library — install it and import it — no `meta.js`, no discovery, no author visibility. There is no expected shape for `components/`: presentational primitives shared across section types, a thin wrapper adapting parsed content to a third-party component's props, layout scaffolding, stateful widgets, legacy components carried in during a migration. The only packages a foundation doesn't install are a foundation, `@uniweb/runtime` (it arrives through `@uniweb/build`), font packages (`@fontsource/*` — families are the site's) and `@tailwindcss/typography` (prose comes from kit).

Two symptoms of getting it backwards: helper components with a `{ content, params }` signature (a card taking `title`, `price`, `features` is better than one digging through `content`), and helpers in `sections/` (a `Button` in the section picker is a bug in your interface).

A section type is usually a composite translating parsed content into your components' props:

```jsx
// sections/Pricing/index.jsx
import PricingCard from '#components/PricingCard'
import formatPrice from '#utils/formatPrice'
export default function Pricing({ content, params }) {
  return (
    <div className="grid grid-cols-1 md:grid-cols-3 gap-8 max-w-6xl mx-auto">
      {content.items.map((tier, i) => <PricingCard key={i} tier={tier} price={formatPrice(tier.data, params.currency || 'USD')} />)}
    </div>
  )
}
```

### Libraries: code that foundations share

A foundation is what a site is made with: the section types its authors choose from, and how they look. A **library** is what foundations are made with: a package of section types, workers, hooks, logic and data types, from which each foundation imports what it needs. No site names one and no author sees it; a section type in it reaches authors when a foundation passes it on, and its look is the foundation's. What a foundation doesn't import, code and classes alike, never reaches its sites, so a library can hold far more than any one of them needs, while a foundation offers only what its sites need. Being in a library is no reason to offer a type.

Take the first of these that holds what differs between two sites: the site's `theme.yml` (colors, fonts), foundation vars (radius, shadow, density), a param and the workers it picks, and only then a second foundation sharing a library with the first. A foundation is the vocabulary a kind of site is made with, so a second one is for another vocabulary, never for a smaller bundle.

`uniweb add library libraries/ui --foundation classic,modern` makes it and wires each foundation: `"ui": "file:../../libraries/ui"` in its dependencies, and `@import "ui/styles.css";` in its `styles.css`. The library's own stylesheet holds `@source "./**/*.{js,jsx}";`, as kit's does, so Tailwind reads its classes wherever it is installed; without the import they are in no CSS at all, and the build says which line to add. Run it again with another `--foundation` to wire one more. A library is any local package a foundation depends on: one made by hand, cloned, kept as a git submodule, or in a folder beside the workspace works the same, and `uniweb add library <its folder>` wires it.

- Export workers from its `index.js` and import them as from any package: `import { PlanCard } from 'ui'`.
- A worker takes ordinary props and reads every design decision from foundation vars and theme tokens (`var(--card-radius)`, `bg-card`), never a fixed radius or color. That is what lets one worker look classic in one foundation and modern in another.
- Import `@uniweb/core` by its bare name only, as kit does: a subpath bundles a second core.
- A section type the library holds stays each foundation's to offer: a directory in the foundation's `sections/` whose `index.jsx` is `export { default } from 'ui/sections/Banner/index.jsx'`, with a `meta.js` that re-exports the library's the same way, when both offer it alike. `uniweb add section Banner --library ui` writes the type into the library and those two files into each foundation that depends on it (`--foundation a,b` names them instead, wiring any that doesn't). When only the component is the same, the foundation keeps its own `meta.js` and re-exports `index.jsx` alone. When the components differ, the type stays the foundation's whole, even with the same `meta.js`: a shared `meta.js` over two components shows each foundation's params in the other's editor.
- Moving copies in: a file moves only with every file it imports by path (`./`, `#components/`), the same in each foundation holding it; a component that imports its foundation's own `Button` stays until `Button` moves. In the library it keeps its path, and foundations import it by name and path (`ui/components/Button.jsx`); give the library the foundations' `imports` map when the moved files use `#components/`. Build the workspace before and after and `diff -r -x '*.map'` each `dist/` (a sourcemap names source paths, which the move changes): the same files mean nothing a visitor sees or a publish sends changed. Steps: [Libraries](https://uniweb.io/docs/development/libraries.md) § *Moving copies into a library*.
- A library's size is no reason to split it: of a library, as of kit, a build has Tailwind read only the files the foundation bundles, so each foundation gets the code it imports and that code's classes. Write each class in full in the component that uses it or in a file it imports; a safelist in a file nothing imports isn't read (`@source inline("…")` in the library's `styles.css` is). Rules that `styles.css` writes itself go to every foundation that imports it, so write one only some components need as an `@utility`. `uniweb dev` reads the whole library, so a class only an unused component writes is there in dev and not in a build. The `"sideEffects": ["*.css"]` in its package.json lets a build drop the components a foundation didn't ask `index.js` for; list there too any file that does something as it's imported, or a build drops it. A library that uses another lists it in its own dependencies (`"ui": "file:../ui"`), and imports its stylesheet in its own where the foundation doesn't depend on that one itself.
- Data types: `uniweb add library libraries/data --schemas --scope @acme` gives it a `schemas/` folder and its scope (`"uniweb": { "scope": "@acme" }` in its package.json). Foundations name its types in full (`data: { plans: '@acme/plan' }`), with nothing to configure (`uniweb guide data`). On a synced site, `register` in a foundation registers the types it names from the library first, since a foundation is taken only once they are; `push` and `publish` release the foundation through `register`, so they do too, and a change to a type releases each foundation that names it on its site's next push. `uniweb register` in the library registers them alone.
- Each foundation bundles the library, so a build after a change in the library rebuilds every foundation that uses it, and `uniweb status` run in the library names those foundations and their sites. A registered foundation version keeps the library as it was built, as it keeps kit: a fix reaches a hosted site when that site's foundation releases again, which `uniweb publish` from the site does.
- A library beside the workspace (`uniweb add library ../acme-shared`, another repository's folder) is listed in the workspace by that path (`- '../acme-shared'` in `pnpm-workspace.yaml`), so npm and pnpm link it and `uniweb update` moves its ranges; under npm the build resolves its imports (React, kit, its own dependencies) as the foundation's. Depend on it with `file:`. One wired but not listed is a copy under pnpm, which the build warns about, naming the line to add.
- A library from npm: install it in the foundation (`pnpm --filter classic add @acme/components`), then `uniweb add section Hero --library @acme/components` writes the two files that pass a type on, and the import of its stylesheet. Name a type it lacks and it lists the ones it has. The installed files are nobody's to edit: give the foundation its own `meta.js` to offer a type differently, declare the vars its README names in `main.js`, and write a type of your own when that isn't enough. A build rebuilds the foundation after the package is updated.

### The Front Desk pattern

A section type is triage: it reads params, picks a worker, and translates author vocabulary into developer props — and that is all it does. The workers are ordinary components that know nothing about CCA, and they need not share an interface: a `Hero` might hand off to a `SplitHero` (the first image beside the text) or a `SliderHero` (every image in turn, on a timer) that want different props. The front desk declares the **union** of what they need, and unused content for a given variant is normal — params change behavior, and that includes not rendering some content. This is what lets an author (or an A/B test) flip `variant:` on a section without touching its markdown.

```js
// meta.js
params: {
  variant: { type: 'select', label: 'Layout', default: 'split', options: [
    { value: 'split', label: 'Image beside the text' },
    { value: 'slider', label: 'Images in turn' },
  ] },
  slideInterval: { type: 'number', default: 5 },
  density: { type: 'select', options: ['default', 'compact'], default: 'default' },
}
```

```jsx
const workers = { split: SplitHero, slider: SliderHero }
export default function Hero({ content, block, params }) {
  const Worker = workers[params.variant] || SplitHero
  return <Worker title={content.title} links={content.links} images={content.images} block={block}
                 interval={params.slideInterval} compact={params.density === 'compact'} />
}
```

**Design the options before the workers.** An author meets each option on a section about any subject, so name it for what it does to the section (**Image beside the text**, **Media on the right**, **Stacked**), and give each content slot one meaning under every option: the heading stays the heading, the media stays the media. The subject is the author's: the words, and whatever fills the media slot, whether an image, a video or an inset for a picture the design draws in code (`![](@ArchitectureDiagram)`, § Composition). A variant that brings a subject of its own, with its words in the type's data and its diagram in its worker (`entity-model`, `pricing-overview`), is one section's markup that no author can use again: its words belong in the section, its diagram in the media slot, and what it shares with the other variants becomes the option. A different job, such as a quote form with its fields and its submission, is a type of its own (`QuoteRequest`, family `contact`, where the editor's picker offers forms), whose worker can reuse the hero's layout component. To check a type, give one of its sections an unrelated heading and picture, switch each option, and see every field keep its meaning; `uniweb docs` lists each control with the words an author reads.

Reach for it when a page type has consistent structural elements (header bars, nav footers, contextual sidebars) an author shouldn't add as separate sections. Don't solve that at the layout level: if only some page types need it, it's a section concern — the layout owns page-wide chrome, the section owns its internal structure.

## Params, component vars, foundation vars

| | Declared in | Reaches the component as | Author overrides in | CSS scope |
|---|---|---|---|---|
| Param | `meta.js params:` | a JS prop | section frontmatter | — |
| Component var | `meta.js vars:` | a CSS custom property | frontmatter `vars:` | `#section-{id}` |
| Foundation var | `main.js vars:` | a CSS custom property | `theme.yml vars:` | `:root` |

```js
// meta.js — same schema as foundation vars: default, label, type, options, group, description
vars: {
  'card-gap':    { default: '1.5rem', label: 'Card Gap', type: 'select', options: ['1rem', '1.5rem', '2rem'] },
  'card-radius': { default: 'var(--radius-md)' },
}
// usage: className="grid gap-[var(--card-gap)]"
```

Unknown var names in frontmatter are ignored; component vars are context-independent (foundation `color`/`gradient` vars resolve per light/dark context). A header height or sidebar width is a **layout param**, not a foundation var.

```js
// main.js
export const vars = {
  'radius-lg': { default: '1rem', description: 'Large border radius' },
  'section-padding-y': { default: 'clamp(4rem, 6vw, 7rem)' },
}
```

Each entry ships its default as a CSS custom property everywhere, in dev and production, bundled or runtime-loaded. A `styles.css` `@theme` block is different: it registers a token so **Tailwind generates utilities** (`@theme { --breakpoint-xs: 30rem }` → `xs:`). A var named after a Tailwind namespace (`radius-*`, `shadow-*`, `spacing`, `font-*`) redefines that scale wherever the utility appears — deliberate when you mean it.

**Standard look variables, if you want them.** `shape`, `depth`, `space`, `type-headings`, `type-lines`, `type-weight` and `type-letters` are names other foundations may share, so an author who knows them finds the same settings in yours; `@uniweb/schemas/looks` lists their steps and labels. To follow one, declare it as a number whose default is the standard's, where your design stays as it is. A size is multiplied, 1 being your design (`shape: { type: 'select', options: ['0', '0.5', '1', '2'], default: '1' }`, then `calc(1.25rem * var(--shape, 1))`); a heading's weight and letter-spacing are added to, 0 being your design (`calc(700 + var(--type-weight, 0))`, `calc(-0.01em + var(--type-letters, 0) * 1em)`). With Tailwind, `@import "@uniweb/kit/looks.css";` after `@import "tailwindcss";` makes Tailwind's own corners, shadows and line heights follow `shape`, `depth` and `type-lines`, and kit's prose headings' weights `type-weight`. A size you set in your own `@theme` stays yours (in `@theme inline`, `calc(10px * var(--shape, 1))` follows a section's own look too), and a variable of yours named after one of those scales (`radius-lg`) no longer moves its class; heading sizes, weights and letter-spacing (kit's prose headings' letter-spacing included) and spacing are yours to apply; and a base line height on `html` inside `@layer base` goes after the import. Those classes and kit's prose compute the look where they're used, so a section's `theme: { vars: { shape: 0 } }` reaches them. Declaring none, or variables of your own, is as valid, and nothing checks it.

**Site values.** A value each site sets once and your code reads, such as a shop's currency, is a placeholder. Declare it in `main.js` `placeholders:` (`type`, `label`, `description`), and the site sets it in `site.yml` `placeholders:` or in the app's site settings. Read it as `website.config.placeholders.<name>`, with a fallback of your own, since nothing fills a `default` in.

**Keys.** A key made for the browser, such as a map provider's, is a site value too. It's public by design: what protects it is the limits set where it's issued (the addresses allowed to use it, the APIs it may call, a daily cap), so every address the page is shown at needs allowing, the app's preview and `localhost` included. With no key, draw no map; never a broken one. Load the provider's script in an effect, since the page is prerendered. A secret, such as a model provider's API key, never reaches a page: the person sets it with `uniweb site secret`, for the host's service that uses it, and no file holds its value. Neither comes from `.env`: no build runs for a site on Uniweb hosting, and its foundation's `import.meta.env` was fixed when that version was built, the same for every site that uses it.

Colors, tokens, light and dark, fonts and `styles.css` are in `uniweb guide theme`.

## A section's own words

The words a section draws itself — a search box's placeholder, an "All" filter, "No results", a menu button's `aria-label` — are content, not params: an author may change them, and a site in several languages translates them with the page. Their home is a tagged data block the type declares with an inline field map. The editor shows its fields, filled in from each `default:`, and `uniweb i18n` and a push translate it like the rest of the page, on a static site and a synced one alike. These are the words of the type's own controls, which every section of it draws; what one section says about its subject is written in that section, never in the type's data. A param is a choice (a variant, a count) and is never translated.

```js
// sections/Catalog/labels.js — the type's own words, in the foundation's language
export default { search: 'Search…', all: 'All', empty: 'No results' }

// sections/Catalog/meta.js
import LABELS from './labels.js'
export default {
  data: { labels: Object.fromEntries(Object.entries(LABELS).map(([key, text]) => [key, { type: 'string', default: text }])) },
}

// sections/Catalog/index.jsx — what the section wrote, else the type's words
import LABELS from './labels.js'
const labels = { ...LABELS, ...content.data.labels }
```

````markdown
```yaml:labels
search: Search solutions…
empty: No solutions found
```
````

The block is the section's when it comes before the section's first item heading; written after one, it is that item's (`uniweb guide content`), and the section reads none of it. The runtime fills no default into a data block (`uniweb guide data`), so the component falls back to the same `labels.js` for a section written without the block. A later release that changes a default changes only the sections that never wrote their own. Only words a section holds are translated, so on a site with other languages, such a section shows the defaults on every language's page, and the build says nothing: write the block in each section of a type whose words a visitor reads. `uniweb i18n words` names the sections that hold none (`extract` and `status` say how many), and `--write` writes their type's words in.

### Words over a picture

A diagram, a screenshot or a map often holds words. Drawn over it as text, they are translated with the page, and one picture serves every language: a block of the standard type `@std/overlay`, which kit's `LabeledImage` draws.

```js
// meta.js: a block holds one overlay
data: { overlay: { schema: '@std/overlay', single: true } }

// index.jsx
<LabeledImage overlay={content.data.overlay} width={image.width} height={image.height}>
  <Image value={image} />
</LabeledImage>
```

Each label is `text` (the words), `x` and `y` (the center of its box) and `w` and `h` (its size), in percent of the picture's width and height. It has a `role` from a short list: `title`, `label` (the default), `text` (words in a frame, which wrap within `w`) or `note` (small print). `align` (`left`, `center`, `right`) names the side it keeps as a longer translation grows it. `sizes` gives each role's size, in percent of the picture's width, since how large a picture's words are is the picture's. `baked: [en]` lists the languages whose picture shows its words itself: those show it as drawn, and the others cover its words with the labels. A picture made without words has no `baked` and shows its labels in every language. Style each role by its class, `labeled-image__label--<role>`, with `--label-ink` and `--label-ground`. A picture made elsewhere has colors no foundation knows, so the overlay may give them as hex: `color` and `ground` for every label or one, and `dark: { color, ground }` for its dark version, applied where the page is dark from the first paint (rules in kit's `theme-tokens.css`). Kit places the labels and brings no looks. It opens larger with its words (`enlarge`, on by default). `uniweb label <section file>` places the labels in a browser, fitting a box drawn loosely around a picture's words to them.

## Composition

| Pattern | Authored | Rendered by |
|---|---|---|
| Items | heading groups | `content.items.map(…)` |
| Concept blocks | ` ```md:tag ` | `content.data.tag.items` / `.sequence` |
| Child sections | `@file.md` + `nest:` | `<ChildBlocks from={block} />`, `<ChildGrid from={block} />` |
| Insets | `![](@Component)` | `<Visual media={content.media} block={block} />`; `block.insets`, `block.getInset(refId)` |
| Block insets | ` ```@Component ` fence | the component, receiving parsed `content` |

**Concept blocks.** Declare as the author writes the fence: `data: { 'md:faq': 'Questions and answers [3+]' }` (or `{ label, hint, content: { title: 'Question', paragraphs: 'Answer' } }`; `faq: {}` declares with no description). Read `content.data.faq` — `items` for row-shaped rendering, `sequence` to render faithfully when you don't recognise the tag. The shape is fixed by the fence, not the tag; the framework never learns what `faq` means.

**A data block whose value is a schema** — an author-designed form at `content.data.form` — is the inverse of every other component: declare the key, receive the fields, draw what you're given. You may declare a schema of the *envelope* (`title`, `description`, `fields`) for validation, never of the form's own fields.

**Insets** are full section types: `{ content, params, block }`, alt text → `content.title`, attributes → `params`. `inset: true` in `meta.js`; add `section: true` for a component placed both ways. A component meant for a layout area names it, `area: 'header'` (a list for several, `true` for any, names as the layouts' `areas:` call them), and an editor offers it there, never among a page's sections; `section: true` again for both. The hosting section declares a `media` slot and renders `<Visual>`, so one type works whether the author supplies an image, a video or an interactive component. Don't use `hidden: true` on insets — that means "never export".

**Block insets** get their whole body parsed (`title`, `paragraphs`, `items`, `sequence`); render with `<Prose content={content} block={block} />` or read fields. Prefer a child section when the author needs their own type and independent editing; a block inset when the wrapper is presentational and inline.

**Child sections.** The parent decides *how*, the author decides *what*:

```jsx
import { ChildBlocks } from '@uniweb/kit'
export default function Grid({ block, params }) {
  return <div className={`grid grid-cols-${params.columns || 2} gap-6`}><ChildBlocks from={block} /></div>
}
```

`ChildBlocks` renders each child bare by default — no wrapper, no context class, no background (right for grid cells, tabs, slides); `wrapAs="div"` makes them independent sections with their own theming. You're in the middle: wrap, filter by type, reorder (`<ChildBlocks blocks={…} />` draws the ones it is given, in that order). A section type offering column layouts declares `children: { grid: [3, 2, '40/60'] }` and renders `<ChildGrid from={block} fallback={3} />`; the author picks with `grid:`, and `fallback` is the default (with none, one column). Don't declare a param named `grid`.

Page-level `query:`/`fetch:` reaches children too; each child resolves data through page → parent page → site, or declares its own in frontmatter. SSG: insets, `<ChildBlocks>` and `<Visual>` prerender; hook-using insets produce harmless prerender warnings.

**Dividers.** `---` is a boundary; `splitContent(content)` from kit splits `sequence` at dividers for different UI treatment (`const [lesson, challenge] = splitContent(content)`) and leaves the grouped fields whole, so draw each region from its sequence: `<Prose content={lesson} block={block} />`. Different *data* contexts per region → Loom's pre-parse split (data guide). A foundation can use both.

## Custom layouts

```jsx
// layouts/DocsLayout/index.jsx
export default function DocsLayout({ header, body, footer, left, right, params }) {
  return (
    <div className="min-h-screen flex flex-col">
      {header && <header>{header}</header>}
      <div className="flex-1 flex">
        {left && <aside className="w-64">{left}</aside>}
        <main className="flex-1">{body}</main>
        {right && <aside className="w-64">{right}</aside>}
      </div>
      {footer && <footer>{footer}</footer>}
    </div>
  )
}
```

Layouts are auto-discovered in `layouts/`. Set `defaultLayout` in `main.js` or name one `Default`; with neither, a page gets the built-in layout: header, page, footer and nothing else, so `layout/left.md` isn't drawn. A `defaultLayout` naming no layout stops the build. Layouts have their own `params` in `meta.js` (header height, sidebar width).

**Layout `meta.js`:** `{ areas: ['header', 'footer', 'left'], scroll: 'self' }`. Area names are arbitrary; a page renders the areas its site's `layout/` directory fills. `scroll`: unset = runtime manages `window`; `'self'` = the layout scrolls itself; a selector (`'main'`) = runtime manages that element. `transitions` names an area for a move of its own (`{ left: 'sidebar' }`). With no names the page crossfades, and chrome that stays in place stays steady, so name one only to morph it: the name moves its box from where it was on screen to where it lands, so anything `fixed` in a box that scrolls drops through the page. Naming the body (`{ body: 'main' }`) freezes Safari on long pages. `layers` sets which area paints on top (`{ header: 2, left: 1 }`); every area is above the body by default, and a sticky area above non-sticky ones. A `z-index` inside an area cannot lift it past another — use `layers`, or `<Overlay>` to escape entirely.

**Layout content** lives in `site/layout/`: `header.md`, `footer.md` for the default layout, or a named subdirectory (`site/layout/marketing/`) for named layouts — self-contained, no inheritance; the name matches regardless of case and a trailing `Layout` (`layout/docs/` serves `DocsLayout`). An area with several sections is a directory inside a layout's directory (`layout/default/header/1-topbar.md`); areas have no `page.yml` and render in filename order. Cascade: `page.yml → folder.yml → site.yml → defaultLayout → "default"`.

Layout sections are regular section types; each content category takes a role:

````markdown
---
type: Header
---
# Acme Inc                              ← content.title — the logo
- ![](lu-search) [How It Works](/how)   ← content.lists[0] — the nav
[Get Started](/docs/quickstart)         ← content.links[0] — the CTA
```yaml:config
github: https://github.com/acme         ← content.data.config (declare data: { config: {} })
```
````

```jsx
function Footer({ content }) {
  const tagline = content.paragraphs[0]
  const columns = (content.lists[0] || []).map(g => ({ label: g.paragraphs[0], links: g.lists[0]?.map(i => i.links[0]) }))
}
```

## Cross-block communication

A Header adapting to the section below it, a light logo over a photograph: the section that **owns** a fact declares it, the one that **adapts** reads it, via `getNextBlockInfo()` / `getPrevBlockInfo()` / `page.getFirstBodyBlockInfo()`. (Whether the header lies over that section at all is `underHeader`, above.)

- **`context`** — static, from `meta.js`.
- **`state`** — dynamic, via `block.useBlockState()`, initial value from `initialState`.

```js
// Hero/meta.js
export default { context: { tone: 'photo' }, initialState: { tone: 'photo' } }
```

```jsx
const [state, setState] = block.useBlockState(useState)               // Hero
const info = block.getNextBlockInfo()                                 // Header
const overPhoto = (info?.state?.tone ?? info?.context?.tone) === 'photo'
```

Key names are yours.

## A page's own addresses: subroutes

An address has two parts: the site's, which names a page, and the page's, which is its state. The query and the fragment are always the page's, and on a page that says `subroutes: true` the path below its own address is too: every address below it that reaches no page below it is that page, and the code on it draws the state the rest names, its **subroute**. A members' area at `/board` shows `/board/members/42` as its `/members/42`, a document viewer a document's path, a map a place. Each is a state of one page, with its title, its head and its one entry in the sitemap; a page for each record is a parametric page instead (`[slug]`, data guide).

```yaml
# pages/board/page.yml, beside board.md (type: Board). A page that is one .md file says it in its frontmatter.
title: Board
subroutes: true
```

```js
// sections/Board/meta.js: the type reads the path below its page
export default { title: 'Board', subroutes: true }
```

```jsx
import { Subroutes, SubrouteLink, Text } from '@uniweb/kit'

export default function Board({ content }) {
  return (
    <>
      <nav>
        <SubrouteLink to="/"><Text as="span" text={content.title} /></SubrouteLink>
        <SubrouteLink to="/members"><Text as="span" text={content.items[0]?.title} /></SubrouteLink>
      </nav>
      <Subroutes
        routes={{ '/': <Overview />, '/members': Members, '/members/:id': <Member words={content} /> }}
        notFound={<NoSuchScreen words={content} />}
      />
    </>
  )
}
```

- `Subroutes` draws the state whose pattern matches the subroute, in the site's route syntax written from the page's own address: `:id` takes one segment, a final `:path*` the rest. A static pattern wins over one with a parameter, then the order written. What a pattern captures reaches the state as props, a component's or an element's (`<Member id="42" words={content} />`).
- `notFound` shows for a subroute none of them names, and a host whose first view draws the `Subroutes` answers that address as not found (behind a sign-in, or loaded on demand, the browser draws them, and the address is answered as found). The page's own address is the site's, so it is never not found.
- `useSubroute()` gives `path` (`/members/42`, decoded; `/` at the page itself), `navigate(to, { replace })`, and `href(to)`, the whole address with the site's base, for a copied link or `window.open`. Write every `to` from the page's own address, a query or a fragment included: kit adds the page's route in the reader's language, so the code works wherever the site puts the page. A subroute is never translated, and the current query and fragment are `useRouting().useLocation()`'s.
- `<SubrouteLink to="/members">` is the site's own `Link` to a subroute, with `aria-current="page"` on the one it names.
- Add no router of your own: the site's router owns the address, and these give the page its part of it.
- A page below it keeps its own address, and what is below that page is its own to own: `pages/board/help/` is the site's page at `/board/help`, and `/board/help/x` is not found unless it says `subroutes: true` too. A parametric page may own the path below it (`/projects/7/files/a` is project 7's page at `/files/a`); a catch-all (`[...path]`) owns none, since its parameter takes the rest.
- The first view a host renders is the page at the address asked, so it shows the state the browser will. A static build writes each page at its own address only; on a static host an address below it reaches the browser through the site's not-found page, with the host's not-found status, and the browser draws its state.
- A build notes a type that declares `subroutes: true` on a page that doesn't, a page that says it with no section reading it, and a catch-all that says it. On a page that owns no path below it, `useSubroute().path` is `/`.

## block, website, page

| `block` | |
|---|---|
| `block.page` / `block.website` | parent page / site data and navigation |
| `block.type` | component type name |
| `block.childBlocks` / `block.insets` / `block.getInset(refId)` | nesting |
| `block.properties` | the section's params (frontmatter without the reserved keys) |
| `block.rawContent` | the section's ProseMirror document before parsing |
| `block.themeName` | `"light"`, `"medium"`, `"dark"`, or `""` for a section that follows the scheme |
| `block.stableId` / `block.key` | stable id from filename or `id:` / unique key across pages — React key |
| `block.path` | page route |
| `block.sticky` | whether it sticks |
| `block.dataLoading` / `block.dataError` | data state (AGENTS.md contract card) |
| `block.track(name, fields)` | tracking (services guide) |

```js
const { website } = useWebsite(); const page = website.activePage
website.getPageHierarchy({ for: 'header' })   // = getHeaderPages(); options: for, nested (default true), includeHidden, under: route, filter, sort
website.getPageHierarchy({ nested: false })   // = getAllPages()
// nodes: { id, route, navigableRoute, translatedRoute, title, label, description, hasContent, children }
website.name, website.basePath
website.hasMultipleLocales(), website.getLocales(), website.getActiveLocale(), website.getLocaleUrl('es'), website.switchLocale('es')
page.title, page.getLabel() /* page.label is null unless set */, page.route, page.description
page.isHidden(), page.showInHeader(), page.showInFooter(), page.hasContent(), page.hasChildren(), page.children, page.parent
page.getNavigableRoute()    // first descendant route with content
```

Content-less containers appear as group nodes (`hasContent: false`); link with `navigableRoute`.

## Packaging

**A heavy library used on demand.** `import('some-package')` where you use it keeps the package out of the page's first load and out of `dist/entry-ssr.js`, the file a host loads to render a page. A dynamic import of your own module only splits the browser's load: `entry-ssr.js` folds that module in, with every package it imports statically, and runs them when the file loads. So put the `import()` on the package, not on a component of yours that imports it. The build is green either way; the size of `entry-ssr.js` shows which you have.

**A component loaded on demand.** Kit's `onDemand` keeps a part most visitors never open, such as the app behind a sign-in, out of the pages that don't draw it: `const App = onDemand(() => import('../../app/App.jsx'), { waiting: Waiting, failed: DidntArrive })`, then `<App />` like any other. `waiting` is drawn until the file is here, and `failed` when it doesn't arrive, given `retry`, which fetches it again in place; both are given the component's own props. The page's HTML holds `waiting`, never the component, on a static build and a host alike, so what a search engine should read stays outside it. React's `lazy` in its place shows the component 300 ms after its fallback at the soonest, and without a `catch` a file that doesn't arrive puts an error in place of the whole page, only on a reader's bad connection.

**`package.json` `uniweb` block** (all optional): `runtimePolicy` — a statement of how far past the recorded runtime version a host may move a site. `engine` — the oldest Application Engine release the foundation works with, a MAJOR.MINOR string (`"1.6"`): `uniweb dev` raises it to the release of the engine on your machine each time it registers there, never lowering it, and `register` sends it, so a backend on an older engine refuses the foundation, saying so. The foundation's name and scope are `name` in `main.js` (`'@acme/marketing'`), not here; a name with no scope has its scope written in by the first `uniweb register` (from `--scope` or the Uniweb workspace you are logged in to). A foundation's own schemas register under the same scope (`@/article` → `@acme/article`). `uniweb.supports` and `uniweb.requires` are covered in the services guide.

**Runtime floor.** Your code externalizes `react`, `react-dom`, both JSX runtimes and `@uniweb/core`; the runtime supplies them. At build time the foundation records the `@uniweb/runtime` version it linked against into `dist/runtime-pin.json`, and `uniweb register` sends that version as its floor. `{ "uniweb": { "runtimePolicy": "exact" } }` asks for no movement past it, for a foundation that reaches into undocumented internals: it is recorded in that file and not sent at register, so whether anything acts on it is the host's to say. `@uniweb/runtime` arrives transitively through `@uniweb/build`; don't add it to the foundation's dependencies — bump `@uniweb/build` instead.
