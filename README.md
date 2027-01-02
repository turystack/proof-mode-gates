<div align="center">
  <a href="https://tury.dev"><img src="https://tury.dev/logo.svg" alt="Turystack" width="88" height="88" /></a>
  <h1>@turystack/proof-mode-gates</h1>
  <p>Runs the checks of a Turystack repository and computes the verdict of a delivery.</p>
  <p>
    <a href="https://www.npmjs.com/package/@turystack/proof-mode-gates"><img src="https://img.shields.io/npm/v/@turystack/proof-mode-gates" alt="npm version" /></a>
    <a href="https://github.com/turystack/proof-mode-gates/actions/workflows/typecheck.yml"><img src="https://github.com/turystack/proof-mode-gates/actions/workflows/typecheck.yml/badge.svg?branch=main" alt="Typecheck and Lint" /></a>
    <a href="https://github.com/turystack/proof-mode-gates/actions/workflows/tests.yml"><img src="https://github.com/turystack/proof-mode-gates/actions/workflows/tests.yml/badge.svg?branch=main" alt="Tests" /></a>
    <a href="https://github.com/turystack/proof-mode-gates/actions/workflows/build.yml"><img src="https://github.com/turystack/proof-mode-gates/actions/workflows/build.yml/badge.svg?branch=main" alt="Build" /></a>
    <a href="https://github.com/turystack/proof-mode-gates/actions/workflows/tests.yml"><img src="https://img.shields.io/badge/coverage-%E2%89%A585%25%20per%20file-brightgreen" alt="Coverage of at least 85% in every file" /></a>
    <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&amp;logoColor=white" alt="TypeScript" /></a>
    <a href="https://github.com/turystack/proof-mode-gates/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p>
    <a href="https://tury.dev/libs/proof-mode-gates">Documentation</a> ·
    <a href="https://www.npmjs.com/package/@turystack/proof-mode-gates">npm</a> ·
    <a href="https://github.com/turystack/proof-mode-gates/issues">Issues</a>
  </p>
</div>

## What it solves

The gate runner. It orchestrates the gate ladder, executes the structural checks the skills bind to, and emits a report whose verdict is **computed** from the gates and the evidence rather than declared in a payload.

- **Structural checks:** `turystack-proof structure` runs the gates the skills name.
- **A ladder of gates:** `turystack-proof run` runs each rung on what changed and on what depends on it, never on the whole project.
- **A computed report:** the verdict comes from the gates and the evidence, never from a field someone filled.
- **What is open:** `turystack-proof next` lists it, with no model involved.

## Installation

```bash
pnpm add -D @turystack/proof-mode-gates
```

## Usage

```bash
turystack-proof next               # what is open, and why - deterministic, no LLM
turystack-proof next --json        # the same rows, for a script or an agent
turystack-proof next --markdown    # the same, as a digest to paste or pipe
turystack-proof run --dry-run      # the files and packages of each rung - runs nothing
turystack-proof run --task T-14    # the ladder, on what the task changed, reported on it
turystack-proof structure          # the gate:* checks, with violations
turystack-proof structure --json   # machine-readable
turystack-proof report --out .     # gate-report.json + gate-report.html
turystack-proof skill .            # validate one skill package on its own
turystack-proof status             # who works now, and on what
```

## What a run reads

`run` starts at a base and reads what changed since it, committed or not: the
ref of `--base`, or the `base_sha` of the task's run, or where the branch left
`main`. With no base, or nothing changed, it refuses.

| Rung | Reads |
|---|---|
| Format, Lint | the changed files |
| Typecheck | the changed packages and every package that depends on them, what they import built first; a folder outside the packages by its own `tsconfig.json` |
| Structure | the repository: a check compares files with each other, and one file alone proves nothing |
| Unit Tests | what differs from the last green of each package: the changed tests, the test beside each changed module, the test beside each module that uses a value of it by name, the tests that import that value, and the nearest ones past a user that has none |
| Coverage | the floor of each changed business file, and of no other, on every test that reaches it (`vitest related`) |
| E2E | the changed suites, those the task's `cases` name, and those of the routes, handlers and pages the change reaches |
| Visual Evidence | the ones of the same pages tagged `@evidence` |

- A rung with nothing to read is `n/a`, with the reason. One with something to
  read and no script for it is `skipped`, which holds a part.
- A changed file no E2E is tied to is named in the report; the others do not run
  in its place.
- A lockfile, `biome.json` or the root `tsconfig` reaches everything. The run
  says so and stays on its scope: the whole project is read by the
  pipeline, every test of it at night.
- `run --part` reads the changes of its item: a piece, the files in its `places`
  (its side of the tree when it names none); the `e2e`, every change of the work.
  The typecheck is of the whole package, so two pieces in one package see each
  other's types.
- `--part T-48.2,T-48.3` proves several items of one task in one run, over the
  files of them all, and writes a report for each. Each answers for the structure
  findings in its own files and for the unit tests of the packages that hold them;
  a red typecheck is a red of every one of them. Items with other gates, as
  `contract` and a piece, are refused.

The report keeps the base, the changed files and what each rung read, in `scope`.
`--dry-run` prints the same.

### Which unit tests run

A test is chosen by the name of the value it is about, seen through barrels, the
`paths` of `tsconfig.json` and `export { a as b }`, never by the module graph:
through an index, a graph reaches nearly every test of a package from any file.

- A type, and a barrel that gained a line, choose no test. A name a barrel takes
  from another module than before chooses those of who uses it.
- A fixture, a test setup, a JSON and a file that only runs, with no exported
  value, are left to `vitest related`, for those files alone. The note names them.
- A user with no test beside it (a schema, a constant, a fixture that did not
  change) is seen through to its own users, in any package that depends on it, to
  the first step that finds a test. When more than 20 tests stand behind it, it is a
  list of everything, as a table of tables or the index of the texts: none of them
  is chosen for it, and the note names it with their number.
- A changed file with no test found is named in the note, every time: a module, and
  what no name ties to a test, as a migration or a package's configuration.
  Generated files are counted there and named in the report. Text, style, picture
  and font are left out.
- A user with a test of its own ends the way: with `a` used by `b`, `b` by `c` and
  each tested, a change of `a` runs the tests of `a` and `b`. The coverage rung of
  the delivery and the pipeline read further.
- Seen by nothing, and not said: a module loaded by a path built at run time or by
  a glob, an alias that only the `vite` configuration declares, a deleted file (the
  typecheck finds who still uses it), and a file outside every package.

Every package of the rung runs, whatever is red in another. In a run of several
items, a red package is red for the item that has the test that failed, for the one
whose change called for it and for one that left a file of it to `vitest related`.
When the output does not say for certain which test it was, it is red for every item
with files in that package.

### What was green already

When the tests of a package pass, the content of every changed file of that run is
kept for it, in `node_modules/.cache/turystack-proof`: on this disk, out of git. The
next run tests only what differs, and the report says which packages did not run
and since when they are green.

- A red run, one that found no test, one that skipped any (with no database to run
  on, say), one whose output does not count the files it ran, and one whose files
  were written while the tests ran keep nothing. The note says how many were skipped.
- A file that goes back to older content, or to the one of the base, differs and is
  tested. A part keeps only the files it answers for, and forgets the green of any
  other that is not what it was then.
- The lockfile, what is installed, the root's configuration, the files at the top of
  the package, its Vitest configuration and the setups it names, the major version
  of Node and another base put it all aside. So does a changed file no selection
  reads, as a migration in SQL, for its package and the ones that depend on it: the
  run says so.
- Missing or unreadable, everything that changed runs. To start over, delete the
  folder.

## The docs and the board

What a product does lives in `blueprint/content` — the Nextra site
`turystack create` generates, written per `turystack-blueprint`. The board every
task is taken from is `.board/`, at the repository's root and versioned with
it — `board.json` (schema `turystack.board/3`), a file per task in `tasks/T-n.json`, the captures of each in `evidence/T-n/`, each
delivery's report in `reports/T-n/`, and the run ledger beside them. The docs'
Board page reads the folder; it changes only through the harness.

Where the blueprint is comes from the root `package.json`:

```json
{ "turystack": { "blueprint": "blueprint" } }
```

Without the key it is `blueprint/`, at the repository's root — unless the
repository has no `blueprint/` and still has `apps/blueprint/`, where projects
made before the blueprint moved to the root keep it; then that one. Every gate,
the run commands and `next` resolve it the same way (`resolveBlueprint` for a
folder on disk, `blueprintOf` for a check's context). The paths below are the
default's. The board does not move with the blueprint: it is `.board/` always.

A task `covers` the docs' rule and criterion ids and nothing else (`DOC-6`):

| Id | Declared as | Where |
|---|---|---|
| `<P>-n` — a rule | the first cell of a table row, the id alone: `` | `SALES-4` | … | `` | an entity or flow page of the domain |
| `<P>-AC-n` — a criterion | a bullet that opens with it: `` - `SALES-AC-1` — dado …, quando …, então … `` | an entity or flow page of the domain |
| the prefix `P` | `` **Prefixo:** `SALES` `` | `content/domains/<d>/index.mdx` |

An id counts only when `P` is a prefix some domain declares — the docs also
cite laws (`ARC-DAT-3`, `DOC-6`), and those are not decisions of the product.
The pages show only what holds today: a retired id leaves its page and goes to
`blueprint/ids-retired.json` — `{ "ids": [{ "id", "replacedBy"?, "reason" }] }`,
outside `content/`, so it is never a page —, which only the gates read. Events and schedules have no id of their own: they enter a task
through the rule or criterion that needs them, and their names go in the
task's impact.

## The gates on the docs and the board

| Gate | Law | Reads |
|---|---|---|
| `docs-ids` | DOC-6 | every domain declares a well-formed prefix, unique across domains; every id carries its domain's prefix, is declared once, on an entity or flow page; `blueprint/ids-retired.json` readable, each entry a declared prefix, a reason and replacements the docs knows (live or retired), none twice; no retired id declared again or cited on any page (prose, tables, diagrams); no retirement left struck through on a page — a retired id absent from every page is the expected state; none of the old grammar (`<P>-R-n`, `<P>-EVN-n`, `<P>-JOB-n`, `XD-R-n`); kebab-case domain folders |
| `docs-glossary` | DOC-13 | every word on an `Evitar:` line of `overview/index.mdx` › `## Glossário` is refused on every docs page, frontmatter included: whole word (no letter, digit or `_` beside it), case-insensitive, accents as written, a phrase across any run of spaces; the `Evitar:` lines themselves, code blocks, inline code, MDX comments, `import`/`export` lines and link targets are not read; a glossary line that only looks like `Evitar:` (`_Evitar_:`, `**Evitar:**`) is a finding, and so is an `Evitar:` list joined by anything but commas (`;`, ` ou `, ` e `, a sentence after a period) and a heading of the page that looks like the glossary's and is not exactly `## Glossário` (`## Glossario`, `### Glossário`, `## Glossário {#glossario}`); skipped when nothing is avoided |
| `docs-unfilled` | DOC-8, DOC-3 | what `pnpm docs:check-unfilled` reads: the unfilled marker, a skeleton placeholder (`preencher`, `__ENTITY__`…) and an empty body (DOC-8); a missing `title`/`description`, a backtick or an unquoted `: ` in the frontmatter, and an H1 in the body (DOC-3) |
| `docs-reference-in-sync` | DOC-9 | what `pnpm api:generate` writes into the blueprint: each `apps/<api>/openapi/<audience>.json` copied byte for byte to `public/openapi/` and no audience the API does not write; every operation with its API Reference page and in `public/api-reference.json`, and no page of an operation that is gone; `public/asyncapi/events.json` present when `packages/events` exists, every channel with its event page, no page of a channel that is gone, and every event in the Events Overview's table |
| `write-operation-effects` | DOC-15 | every POST/PUT/PATCH/DELETE of each `apps/<api>/openapi/<audience>.json` (identity: audience + `operationId`) has one row, on any docs page, in a table headed exactly `\| Operação \| Audiences \| Auditoria \| Evento \|` (covered: backticked audit actions of the catalogue — `export const AUDIT_EVENT_ACTIONS = [ … ]` literals and `defineAuditAction('…')`/`defineAuditAction({ action: '…' })`, tests aside — and backticked events, `address` (else `title`) of a channel of `public/asyncapi/events.json`) or `\| Operação \| Audiences \| Motivo \| Evento \|` (out: a reason, and events or `—`); names may be link-wrapped and separated by ` · `; fenced code is not read. A write with no row, a row of no write or of an audience the write lacks, a pair declared twice, an unknown action or event, a covered row with no action or event, an out row with no reason, and — with writes present — no audit catalogue or no AsyncAPI document are findings; skipped with no write operation |
| `context-resolved` | DLV-1, DOC-8 | a docs page still unfilled warns; the marker spelled as an HTML comment, which MDX refuses, is a finding |
| `bootstrap-complete` | HRN-1 | a harness project has docs, none of it unfilled, and a board file |
| `board-covers-spec` | BRD-2 | every declared id is named by a live task — one by one or in a range, `ADV-1..ADV-24` — and every task names an id |
| `board-continuous` | BRD-9 | nothing deleted; history born `open`, ISO dates, a `by`, and only the legal moves (`done`, `superseded` are final); a successor that is not itself superseded; a task done at HEAD keeps its covers, impact and cases, and covers nothing its last delivery did not claim |
| `task-shape` | BRD-1, 2, 5, 7, HRN-59 | the board's project (the root `package.json`'s `name`), covers against declared ids, case ids/level/state/proves; under BRD-7 title, intent, a domain that is a folder under `content/domains/`, `impact.rules` naming declared rules, `dependsOn` (on the board, no cycle, not superseded, and done before the start: on a delivery, before each part it holds — never `contract` nor `frontend-draft`, `frontend` only until the contract of the dependency is `done`, `backend` until its code is, and `e2e` until the whole of it is), `blockedBy`, and every text field text — the Board page prints it |
| `plan-approved` | BRD-8, HRN-35 | the one approval of the list, on each started task: `approvedBy` a name, `approvedAt` no later than its first `doing` or `done`; the lists of its impact (`rules` may be left out: they are the rule ids it covers); a started task with a screen or an operation carries `designValidatedBy` and `designValidatedAt` |
| `task-cases` | BRD-5 | a live task has cases, each with an id, a level, and its text — or `from`, the file and id of the case on the review bar (`.review/cases/orders.json#refund-partial`), which is then where the text is read |
| `cases-approved` | BRD-6, HRN-35 | every `from` of a task not done yet, in the file it names: answered `right` for the text it has now, or a `default`; a task being built with a screen has cases from the bar, and no other decision is pending or wrong on the same `path` of that file |
| `delivery-parts` | BRD-11, BRD-12 | a delivery: exactly the parts its impact asks for, in order, `backend` and `frontend` with one item or more; `id`, `title` and `places` right, and owed where a part has several; each item started after the ones it waits for, never two `doing` with `places` that cross; `done` only with its own report green, newer than its start; a `mode` and a `size`. A medium or large task, flat or not, names in `discovery` a row of *Por que existe* with its four cells answered. Skipped on a board of only small or unsized flat tasks |
| `contract-frozen` | HRN-39 | for a task being built with a validated Design and no recorded run: the contract's files equal `designValidatedCommit` (without it, the merge-base with the default branch), unless `contractChangeApprovedBy` and `contractChangeApprovedAt` are on the task |
| `delivery-reviewed` | HRN-51 | a done task's last delivery names its `review`: the JSON `turystack-code-review` answers, with a `reviewed_commit`, `complete` and the verdict `clean` |
| `board-report-linked` | BRD-3 | a delivery only on a done task, dated on or after its start, pointing at a gate report whose `task.id` is that task |
| `phase-evidence` | BRD-10 | each phase the impact implies, with evidence: a file in the repository (never the root or a folder holding the board), a gate the report shows passed, a test its specs list that exists |
| `rule-id-coverage`, `case-test-link` | BRD-4, DLV-16, DLV-17 | every done task's last delivery, against that task — and the report being produced |

A capture is versioned with its task, in `.board/evidence/T-n/` (`HRN-60`), so
the board shows it to everyone after the merge.

An exception of `turystack.exceptions` that keeps nothing is a finding, unless
the gate read only what changed (`no-bypass`, `contract-delta`,
`generated-untouched`) and a file under its path was not among it.

The `BRD-n` laws are written in `turystack-harness` › `04-board.md`; `DOC-n`
in `turystack-blueprint`. A check that throws reports itself failed and the others
still run.

## The gates on the contract

| Gate | Law | Reads |
|---|---|---|
| `contract-schema-placement` | PRJ-6 | under `domains/`, outside an aggregate's entity schema (`src/<entity>.schema.ts` or `src/entities/<entity>/<entity>.schema.ts`): a `*.schema.ts` or `*.schemas.ts`, a value import of `zod`, or a `z.object(`; `import type { z }` is what a domain needs. Any domain file importing the API (`apps/api`, `@scope/api`) or `@scope/contract`. Every file of a leftover `packages/contract` |
| `contract-client-boundary` | ARC-CTR-9 | in an `apps/*` that has a `vite.config` or `next.config`, in `packages/web-ui` and in the workspace packages it depends on: an `import` or `require()` of a file of the API (`../api/src/…`, a `*.controller.contract.ts`, `contract.ts`), `@scope/api`, a leftover `@scope/contract` or `packages/contract`, or a `domains/*` package; a `fetch`, `axios` or `XMLHttpRequest` in a file holding an `api/v1` literal, outside `~sdk`. `packages/oauth-clients` may call `/api/v1/auth` raw: that is the OAuth flow |
| `contract-response-pick` | ARC-CTR-10 | `.omit(` in a `*.controller.contract.ts`, in the API's `contract.ts`, in a domain's entity schema or in a controller; a rest destructured from a `.shape`; a `response:` that holds a whole entity of a domain's `*.schema.ts` or names a field the runtime blacklists, at any depth, through constants too |
| `contract-drift` | ARC-CTR-11 | with `apps/<api>/src/contract/contract.ts` (or `src/contract.ts`): its `vitest.e2e.config.ts` exists, and it and the API's `vitest.smoke.config.ts` / `vitest.e2e.full.config.ts` pass that path (`contract: './src/contract/contract.ts'`) to `e2eConfig`; every `defineRoute` states method and path as literals; every `@Route` of an `apps/<app>/src/**/*.controller.ts` is declared by the contract in its audience; a controller's `prefix` is a literal |
| `e2e-wiring-only` | TST-24 | the E2E of each controller (`apps/<api>/e2e/<audience>/<domain>/<resource>.e2e.test.ts`) holds at most 6 `it`, `test` or `smoke` and writes neither `access.forbidden` nor `auth.unauthorized`, which are the audience's `access.e2e.test.ts`; journeys, webhooks and handlers are not read |
| `scenario-coverage` | HRN-44 | runs `apps/<api>/src/contract.ts` (or `src/contract/contract.ts`) through the API's `tsx` and asks each scenario of its own level: a `default` is `@<audience>.<operationId>:default` in the title of an `it` or `smoke` that runs in `apps/<api>/e2e/**/*.e2e.test.ts`, or an exemption with its reason in `apps/<api>/e2e/scenarios.exempt.ts`; a refusal by a rule has its code written in some `*.test.ts(x)` of the repository; a refusal of access has the sweep `apps/<api>/e2e/<audience>/access.e2e.test.ts`; any other state is not asked. An exemption of what is not a `default`, one nobody needs, and the contract exporting `unreproducibleScenarios` are findings. It reads that a test names the code, not that the scene is the right one |
| `contract-mocks` | ARC-CTR-13 | the same run: `verifyContract(contract)` is `[]` — every static mock answers what its route's schema accepts; a contract `defineRoute` refuses (for one, a mock that repeats what it derives, `ARC-CTR-14`) does not load, and that is the finding |
| `contract-derived-mocks` | ARC-CTR-14 | every `defineRoute` of a `*.controller.contract.ts`, its `mocks` as written in place: no `failure(…)` spelling a declared exception (`<module>Exceptions.<name>` declares `<module>.<snake name>`), no `failure(403, 'access.forbidden', …)` on a route with a `kind` outside `auth`, no `default: undefined` on a route without a `response`; a constant, a function and a `default` the examples build are left to `defineRoute` (`gate:contract-mocks`) |
| `contract-route-exceptions` | ARC-CTR-12 | every `defineRoute` of a `*.controller.contract.ts` whose `mocks` hold a `failure(` (written in place or through a constant of a route contract) declares `exceptions`, an array written in place of `<catalogue>.<class>`, each catalogue a value imported from a `domains/*` package; `[]` is a decision; a mock a function builds is not read |

| `action-impact` | ARC-CON-11, CTL-9 | every literal `defineRoute` of a `*.controller.contract.ts` that is an action route (a `DELETE` on `…/{id}`, a `POST` on `…/{id}:verb`) declares `impact: 'read' \| 'none'`; `'read'` has `GET …/{id}/impact` in its audience whose `action` enum holds the verb (snake_case), followed through `const`s of the route contracts; a query it cannot follow is counted, not judged |
| `entity-can` | ENT-9, ARC-ERR-9 | the same action routes declare `can: 'guarded' \| 'none'`; `'guarded'` has `GET …/{id}` in its audience whose response, followed through `const`s of the package, holds a `can` key naming the verb — and, when the collection's list `GET …` exists, each item of its page (`PaginatedResponseSchema(<item>)` or `data: z.array(<item>)`) holds it too; a response it cannot follow is counted, not judged |

`action-impact` and `entity-can` say statically what `defineRoute` and
`defineContract` of `@turystack/nestjs-server/contract` refuse when the contract
loads. `route-shape` also reports `CTL-9` for an `impact` segment that is not a
`GET` or not the last segment.

`contract-drift` is static on purpose, and that is its limit: it proves the
comparison is wired up, never that the API equals the contract. The comparison
runs in the E2E setup (`e2eConfig({ contract })` of
`@turystack/nestjs-testing/e2e/vitest`), before any case, against the API the
run reaches — the one a pull request starts, or a stage.

`scenario-coverage`, `contract-mocks` and `messages-match-base` run the
project's code instead of reading it, through the app's own
`node_modules/.bin/tsx` from its folder, so the contract resolves its aliases
and the built domains as `pnpm api:generate` does. Without an install or a
build they fail, naming what could not run. `uncoveredScenarios` runs the
contract, so the mocks a helper builds are listed too; a scenario only a third
party can produce (a social sign-in needs an ID token the provider signed) is
exempted in `unreproducibleScenarios` of `apps/<api>/e2e/scenarios.exempt.ts`,
by name, with the reason — a file of the suite, since the contract ships to
production, and a contract still exporting `unreproducibleScenarios` is a
finding; an exemption the contract no longer declares, or that a test does
reproduce, fails like an uncovered scenario. The titles read are those of
`apps/<api>/e2e/**/*.e2e.test.ts`; the contract is `src/contract.ts` or, laid
out by role, `src/contract/contract.ts`. What they check was a test file in
every project once (`contract.test.ts`, `scenarios.e2e.test.ts`,
`src/i18n/messages.test.ts`); a check of structure is a gate (`TST-14`).

## The gates on how a test is written

| Gate | Law | Reads |
|---|---|---|
| `no-structure-test` | TST-14 | every test file under `apps/`, `domains/`, `packages/` (an API, a web app, a workers app alike; `.test`/`.spec`, `.ts`/`.tsx`, any level) named for structure — `config.schema`, `config`, `contract`, `scenarios`, `<x>.schema`, `<x>.contract`, `<x>.config`, `<x>.types`, `<x>.constants`, `<x>.module`, `<x>.exceptions`, `<x>.permissions`, `<x>.providers` — or a `src/i18n/messages.test.ts` of any of them |
| `messages-match-base` | TST-14 | runs a backend app's `src/i18n/index.ts`, and each web app's and package's namespaces, through the API's `tsx`: `checkMessages(base, locale)` of `@turystack/i18n` is empty for every locale, and no message of any locale — the base's included — is empty (`''` or blanks, which neither `tsc` nor `checkMessages` refuses) |
| `test-name-behaviour` | TST-15 | the literal title of every `it`, `test` and `smoke` of a test file under `apps/`, `domains/`, `packages/` — behind any modifier, its arguments nested to any depth (`smoke.runIf(outsideProduction())(…)`, `it.each([…])(…)`): none opens on `should`, `calls`, `invokes`, `triggers` — a title names the product's behaviour, not the code |
| `test-names-english` | ARC-TST-10 | the literal name of every `describe`, `it`, `test`, `smoke`, `step`, `suite` and `localOnly` of a `*.test.*`, a `*.spec.*`, a `*.e2e.ts` and a file of an `e2e/` folder, wherever it is; the `@Test`, `@Suite`, `runActivity(named:)` and test function of a `*Test(s).swift`; the fun `…`, `@DisplayName` and `@Test` function of a `*Test(s).kt`. A name fails on one word no English name has (`não`, `quando`, `sem`, `uma`, `cuando`, a lowercase word with an accent that English did not borrow, a word in another alphabet), or on two different ones that alone could be English or a name (`com`, `de`, `por`, `los`). Set aside: what is between quotes or backticks, `${…}`, ids, tags, domains and paths, acronyms, and a capitalised word past the first, so `Grátis` and `São Paulo` pass. Not read: a name built at run time, the rows of an `it.each`, and a sentence with none of those words (`manual`) |
| `e2e-no-sleep` | TST-16 | every test file and test helper under `apps/`, `domains/`, `packages/` (a file of an `e2e/`, `test/` or `testing/` folder, an `e2e.<name>.ts`, a setup or global setup): no `setTimeout(`, `sleep(`, `delay(`, `waitForTimeout(`, bare or as a member (`page.waitForTimeout`, `timers.setTimeout`), and no import of `node:timers/promises`; in E2E code also no fake clock (`vi.useFakeTimers`, `vi.advanceTimers…`, `vi.runAllTimers`, `vi.setSystemTime`), which a unit test may use — an effect is awaited by reading it (`eventually`, `findBy`, a web-first assertion) |
| `e2e-no-direct-call` | TST-20 | every file of an app's `e2e/` that holds a generated `~sdk/` (a suite with none is not applicable), helpers included: no request of `apiClient()`, no `fetch` of an `/api/v1/…` address, no helper that takes the path (`requestAs(…, path)`) nor the client a helper returns (`as(session).get(path)`), local or imported — the call goes through the audience's SDK (`createMember(e2eSdk(session))`). Left alone: the test audience (`/api/v1/test/…`), the webhooks, a body sent as its bytes (`sendRaw`), `~sdk/` itself. While the suite moves, the root `package.json` declares how many are left, `"turystack": { "e2eDirectCallCeiling": 812 }`: over it fails with every call, at it passes, under it warns with the number to write, and a ceiling above the last commit's fails; without the key the ceiling is zero |

A test asserting only that a mock was called is left to the reviewer
(`TST-15`, `manual`): `not.toHaveBeenCalled()` on a write port is how a unit
test says *nothing was written*, and a reading cannot tell it from the dumb one.

The gates that read a schema — `file-roles`, `schema-metadata`, `schema-strict`,
`contract-delta`, `soft-delete-filter`, `model-field-case`, `model-enum-case`,
`model-key-naming`, `model-key-prefix`, `entity-id-prefix` and
`model-field-order` — read every entity schema of a
domain (`domains/<domain>/src/<entity>.schema.ts`, or under `entities/<entity>/`)
and every `*.controller.contract.ts`, through `isSchemaSource`.
`model-field-case` also reads the type of each column of a Drizzle table and an
entity schema: an instant (`timestamp(…)`, `z.date()`, `z.iso.datetime()`) not
named `_at` fails `TAB-5`. `model-key-naming` and `model-field-order` also read
each domain's `database.tables.ts`: a table whose entity folder under
`entities/` is not the table's short name is a weak entity's
(`billing_catalog_price` of `product-price/`, `shipping_label_sequence` of
`shipping-label-sequence/`), keyed by the entity's whole name + `_id`
(`product_price_id`, `shipping_label_sequence_id`). Its short key, the
`<table>_id` form, or a foreign key still named for either (`price_id`,
`scheduled_price_id`) fails `TAB-2`, each finding naming the key it should
carry. The one exception is a 1:1 extension of one parent, read from its
structure: a table whose single primary key is
`schema.idRef('<p>').primaryKey()` and is also, alone, a foreign key to the
parent's `schema.id('<p>')` key (same prefix) shares that key and may carry
its name (`account_settings.account_id` → `account.account_id`); an `idRef`
key with no such foreign key, or another prefix, is still a finding. The skill's model tables get the same reading from
`validate-skill`, on a `timestamptz` row.

Keys are prefixed ids, the default of `@turystack/nestjs-database`
(`inv_` + 24 base62 characters, sortable by creation, generated by the
table's repository on insert). Three gates hold it before the boot does:

| Gate | Law | Reads |
|---|---|---|
| `model-key-prefix` | TAB-20 | every table of a Drizzle schema (`defineDatabaseSchema`, `pgTable`): a primary key named `_id` not declared `schema.id('<prefix>')` (`schema.uuid().primaryKey()`, `schema.text().primaryKey()`); a foreign key — a column `model-key-naming` reads as pointing at a table of the schema, `provider_<object>_id` aside — not declared `schema.idRef(…)`, or holding another prefix than its table's (the finding names both); a prefix not `/^[a-z]{2,4}$/`; one prefix on two tables (naming both); a prefix the stack keeps for its own table (`obx`, `tre`, `idk`); a `schema.idRef('<prefix>')` no table owns. A 1:1 extension — key `schema.idRef('<p>').primaryKey()` with a `schema.foreignKey(…)` from it to the parent's `schema.id('<p>')` key — holds its parent's id and prefix and is no finding. A key not named `_id` is `model-key-naming`'s |
| `entity-id-prefix` | SCH-3 | every entity schema and route contract, against the `schema.id('<prefix>')` of each table: the row's own id (the table read from the domain's `database.tables.ts`, or the schema's name) written in place other than `PrefixedIdSchema('<its table's prefix>')` (`z.uuid()`, `z.string()`, `IdSchema()`), and any `PrefixedIdSchema('<prefix>')` on an `_id` field holding another prefix than the table it points at; a reference to the owner's field carries its prefix and is not read; skipped while no table declares `schema.id` |
| `no-hand-made-id` | TAB-20 | the backend's own source: `generateId(` anywhere, and `randomUUID()` (`crypto.` too), `uuidv7()`, `uuid()`, `v7()`, `nanoid()`, `ulid()`, `cuid()`, `createId()` as the value of an `id` or `<x>_id` key or binding. Tests, mocks (`*.mock.ts`, `mocks/`, `__mocks__/`), fixtures, `e2e/`, `testing/`, `test(s)/` and route contracts (their `mocks`) make ids by hand on purpose and are not read; comments and strings are not read |

`generateId` is also a value generated per attempt for
`event-identifier-from-fact`, `stream-handler-idempotent` (a run key) and
`idempotency-fingerprint`, beside `randomUUID` and `uuidv7`.

## The gates on names, places and derivations

Each one is the mechanical half of a law that was `manual` and was broken in
the first generated project (owner review, 2026-11-08). A law written in both
the backend and the frontend skill is one check: the finding is filed under the
id of the skill that governs the file's package — frontend when the package
holds a `.tsx` or a Vite/Next config, backend otherwise.

| Gate | Law | Reads |
|---|---|---|
| `call-in-condition` | PRJ-7, STR-5 | an awaited call inside an `if`/`while` or a ternary's test; a question asked in place (`user.isActive()`) and a call an `&&` only spares (`const paid = open && (await charge())`) are not; a `for` header and a `switch` discriminant are not on the law's list and are not read; one finding per condition |
| `full-names` | PRJ-8, STR-6 | a forbidden abbreviation as a word of any declared name (variable, function, parameter — destructured too —, catch, class member, type, interface, class, enum) or of the file's path: `tx`, `ctx`, `req`, `res`, `msg`, `cfg`, `conf`, `err`, `e`, `i`, `j`, `k`, `idx`, `opts`, `val`, `obj`, `arr`, `str`, `num`, `fn`, `cb`, `el`, `evt`, `ev`, `btn`, `usr`, `pwd`, `repo`, `svc`, `mgr`, `tmp`, `db`, `ms` (`timeoutMs`), `deps`, `cwd`, `char` (`reqId`, `user.repo.ts`); the same list as a word of a key the file writes in an object literal or an object type (`opts?:`, `pageBtn:` — a literal handed to a call is the callee's contract and is not read) and of a kebab-case CSS class in a string (`pagination-page-btn`; single letters and `ms` are Tailwind's sides and pass); a type, interface or class named with the `I` prefix (`IPaymentAdapter`; `IPv4…` passes) or the word `Param`/`Params` (`ParamStyle`); a single capital letter inside a compound name is a letter (`stemEndsWithE`), and a name imported (`import { type INestApplication }`) is not this file's declaration; a collaborator injected in a constructor or a decorated field, or typed `Mocked<…>`, not named after its type (`Repository<'user'>` or `@InjectRepository('user')` → `userRepository`, `ClockService` → `clockService`; a qualified `auditLogger: Logger` passes). A collaborator is a type ending in `Service`, `Repository`, `UseCase`, `Adapter`, `Client`, `Port`, `Provider`, `Logger`…; a wrapper such as `ConfigType<typeof x>` is not judged. `t`, `_` and `z` stay |
| `variables-camel-case` | PRJ-20 | a name with a `_` inside (`store_id`, `store_ID`) bound by `const`, `let`, `var`, a parameter (function, method, constructor, callback, a signature inside a type) or a `catch`, and a snake_case key taken by a destructuring, renamed or not, beside a rest or not, at any depth (`const { store_id: storeId } = order`, `({ user_id }: Input) =>`, `{ partner_id: partnerId, ...review }` — `omit(input, ['partner_id'])` drops a key) — in production code and tests of both layers; `UPPER_CASE`, `PascalCase` and `_unused` pass; a key counts when it is lower snake_case; an object key, a type's member and a property access are never read; an assignment pattern is not read; filed under `PRJ-20` in both layers |
| `component-subject` | COM-11 | a component folder of an app or of `packages/web-ui` (`src/features/*/components`, `src/ui`, `src/layouts`) whose name ends in a generic noun (`List`, `Setting`, `Menu`, `Form`, `Sheet`, `Switcher`…) and does not open with an exported `z.object` entity of the contract (singular or plural) or `Application`; skipped without a contract. Which entity owns the piece stays review |
| `project-name-case` | PRJ-10, TXT-7 | a string literal with a space, or the text of an app's `index.html`, writing the root manifest's slug in lowercase as a word of its own (`acme is healthy`); `@acme/x`, `acme.localhost`, `ana@acme.test` are identifiers |
| `config-at-root` | PRJ-9, STR-7 | a `*.config.*`, `*.setup.*` or `*.global.*` below its package root; a `src/test/` or `src/tests/` folder (a Gradle module's own `src/test/` is accepted) |
| `api-source-shape` | PRJ-23 | the `src/` of every `apps/<api>` with an `app.module.ts`: a file at its root other than `main.ts`, `app.module.ts` and `serverless.ts`; in `app.module.ts`, a `controllers` key or a `<Name>Module.<method>(…)` call that takes options (comments and strings aside); a file straight in `modules/`, or a folder there other than `domains/`, `platform/` and `audiences/`; a file straight in `contract/` other than `contract.ts`, `design.ts` and `openapi.ts`, or a folder there other than `impact/`, `fields/`, `routes/`, `document/`, `mocks/` and `tests/`; a test of `contract/tests/` whose file is elsewhere in `src/`. A folder that is not there passes, and the other folders of `src/` are not judged |
| `env-example-versioned` | PRJ-24 | every `apps/<app>` with a `config.schema.ts` has a `.env.example`, its own or the root's, on the list of files git versions or is about to; one that is only on the disk is named with the `.gitignore` line it lacks. Presence alone: no `.env*` is ever opened |
| `proof-not-versioned` | HRN-60 | a file under `evidence/` at the root (`.board/evidence/` passes), and a `COBERTURA.md`, `COVERAGE.md` or `FORA.md` anywhere, that git versions or is about to; one finding for the whole folder. Outside a repository, what the root `.gitignore` covers passes |
| `controller-folder` | CTL-10, TST-9 | a `*.controller.ts` under a `controllers/` tree not in a folder of its own name; any other file of an `apps/*/src/controllers/` tree — a controller folder holds only `<resource>.controller.ts` and `<resource>.controller.contract.ts` (the E2E is the app's `e2e/`, an audience helper the domain's); a controller unit test (`.controller.test.ts`, `.controller.unit.test.ts`, `.spec.ts`) |
| `controller-contract-mirror` | CTL-11, CTL-12 | `z.` or a `zod` import in an `apps/*/src/controllers/**` controller; a controller with no `<resource>.controller.contract.ts` beside it, and a route contract with no controller beside it |
| `audience-imports` | CTL-16 | a file of `apps/*/src/controllers/<audience>/` reaching a file of another audience's folder of the same app — `import … from`, `export … from`, `import()`, `require()`, through the `@/` alias or a relative path; a comment or a string naming one is not read |
| `id-schema-owner` | SCH-11 | a `*_id` key of a `z.object(`/`.extend(` of the contract written in place with `z.…`, `PrefixedIdSchema(…)` or `IdSchema(…)` (a `z.array(` of a reference and a filter factory such as `IdsSchema()` aside) outside its owner (`organization_id` → `organizationSchema`); an id whose owner the contract does not declare is not judged |
| `entity-schema-prefix` | SCH-5 | every `…Schema` that `domains/*/src/entities/<entity>/<entity>.schema.ts` exports (`export const`, or a name of an `export { … }` list) is `<entity>Schema` or opens with the entity's camelCase name followed by a capital (`user-social-identity` → `userSocialIdentityProviderSchema`, `productServiceTypeSchema`, `organizationIdentitySchema`); a schema re-exported from another entity's folder (`@/entities/<x>/…`, `../<x>/…`) carries that entity's name. Types and constants are not read |
| `contract-entity-name` | CTL-7, CTL-10 | a controller folder under `apps/*/src/controllers/<audience>/<domain>/`, or a path segment of its `defineRoute`s, that is a weak entity's short name — a tail of an entity folder of `domains/<domain>/src/entities/` (`shipping-label-sequence` → `label-sequence`) or its plural, and no entity of that domain (`label-sequence/`, `GET label-sequence`, `prices`, `stores/{store_id}/locations`); a folder or segment naming no entity (`session`, `profile`) is not judged, and neither is one of the owner's named resources of `route-tag-entity` (`profile` where the path starts with it; `otp`, `platform-plans`, `payment-methods`, `storage`). With the domain's `database.tables.ts`, the id after a weak entity's collection that is not its whole name + `_id` (`shipping-label-sequences/{label_sequence_id}` → `{shipping_label_sequence_id}`), or, for a 1:1 extension keyed by its parent's key, that key (`account-settings/{account_id}`); a strong aggregate's id stays review. The operationIds and exports stay review (`CTL-15`) |
| `derived-internal-type` | SCH-1, COM-2 | a member of a non-`*Props` type of a `*.types.ts` typed as a bare `string`/`number`/`boolean` (array, `\| null` included) whose name is a field the file can derive: a domain is read against its own entity schemas, `~orchestration` against every one, an app against the whole contract; one common word (`amount`, `label`) counts only where the entity is the type's subject (the type's name carries it: `CreateRoleInput`), never in a port; an adapter's types are the provider's wire and are not read |
| `no-local-test-helper` | TST-L5 | a `*.test-utils.ts`; in test code (a spec, a helpers file, `support/test/`) a local `fake…` function, a clock built by hand (`as`/`satisfies`/`: ClockService = {`), a local `readQuery` — not judged in a `@turystack/*` package |
| `no-api-folder` | API-9 | a file under `apps/*/src/api/` of a frontend app, one finding per app |
| `no-feature-screen` | RTE-10 | a `*-screen` folder or `.tsx` under `src/features/` or `src/ui/` of an app or of `packages/web-ui` (a `use-…-screen` hook aside) |
| `direct-imports` | STR-2, STR-3 | in every web app (`apps/*` with a Vite or Next config; `~sdk/`, `*.gen.ts` and `*.d.ts` aside): an `index.ts`/`index.tsx` under `src/`, whatever it holds — `src/routes/` (the name is the URL) and `src/i18n/` (the catalogue of `TXT-1`) aside; an `export … from` in any file; a local path of an `import`, `export`, `import()`, `require()` or `vi.mock`/`vi.importActual` that lands on a folder instead of a file; and, in a file of `features/<a>/` that is not a test, a path into `features/<b>/` other than `components/<name>/<name>`, `hooks/<name>/<name>` and their `.types`. With it, `barrel-shape` and `barrel-internals` read packages alone, `feature-root-shape` accepts `index.ts` in a package alone, and `shared-artifact-placement` (PRJ-3) leaves the web apps out |
| `no-duplicate-across-apps` | STR-8 | a file of `apps/*/src` identical in two or more apps, line endings and the final newline aside; generated files, `*.d.ts`, files of fewer than three non-blank lines, a barrel whose every statement is an `export … from` (read statement by statement, so one spread over several lines counts) and what each app owns by nature (`main.tsx`, `router.tsx`, `styles.css`, every file under `routes/`, and the `i18n/` wiring: `i18n/index.ts`, `i18n/<locale>/index.ts`, `i18n/messages.test.ts`) are not judged |
| `props-in-types-file` | STR-9 | a `type`/`interface …Props` declared outside a `.types.ts`, under `apps/*/src` or `packages/*/src` (tests aside; not in react-ui) |
| `bundle-budget` | PRF-4 | in every folder with a `vite.config.*`: `webBuild({ budget })` of `@turystack/frontend-config/vite` in that config, or a size-limit/bundlesize file beside it; once one app of the project uses `webBuild`, every app does |
| `package-tree-shaking` | PRF-1 | a workspace package with TypeScript under `src/`, in the `dependencies` of an app with a `vite.config.*`, whose `package.json` declares no `sideEffects` |
| `theme-package` | STR-10 | a `theme.css` outside `packages/theme/` (build output and `node_modules` aside) — the theme is its own package and each app's `styles.css` imports it |
| `web-ui-no-request` | STR-10 | in `packages/web-ui/**` outside `src/client/` (tests and configuration included; `node_modules` and build output aside): an `import … from`, bare `import`, `export … from`, `import()` or `require()` of a specifier holding `~sdk`, or equal to or under `axios`, `@tanstack/react-query`, `@tanstack/query-core`, `@tanstack/react-router`, `@tanstack/router-core`, `react-router`, `react-router-dom`, `ky`, `ofetch`, `superagent`, `got`, `graphql-request`, `socket.io-client`, `swr`, `@apollo/client`, `urql`, or one that lands in `src/client/` (`@/client/…`, a relative path, `@<scope>/web-ui/client`); a call to the global `fetch`, or the name `XMLHttpRequest`, `WebSocket`, `EventSource` or `navigator.sendBeacon` — the package fetches nothing, props in and events out, and only `@<scope>/web-ui/client` talks to the API. Comments and strings are not read |
| `mobile-ui-no-request` | STR-10 | in every `.swift` and `.kt` under a `Components/` or `components/` folder of `packages/mobile-ui` (both platforms; build output aside): an import of `MoldaRuntime`, `MoldaQuery`, a `<Name>Api` module, Alamofire, `com.turystack.molda…`, Ktor, OkHttp, Retrofit, `java.net.http` or a package with an `api` segment (the generated SDK; never one under a platform or library root such as `com.google.android.gms.common.api`); in Kotlin, a door package written by its full name in code (`okhttp3.OkHttpClient()`); the name `URLSession`, `HttpURLConnection`, an HTTP client or transport (`HttpClient`, `URLSessionTransport`, `KtorHttpTransport`), or a URL read in one expression (`URL(…).readText()`, `openStream()`, `Data(contentsOf:)`) — a component takes plain fields and returns `async` events, and the screen runs the request. The rest of the package, where the generated clients and the session live, is not read; comments and strings are not either |
| `one-native-package` | STR-15 | every file of `packages/mobile-*`, of an `android/` or `ios/` at the root, and of an app's own: a `packages/mobile-<x>` other than `packages/mobile-ui` and an `android/` or `ios/` at the root of the repository are findings, one per folder; an app's `apps/<app>/android` and `ios` pass |
| `screen-model-no-request` | COM-12 | in every `ScreenModels/**/*.swift` and `features/<subject>/models/**/*.kt`, apps and packages, tests aside: an import of `MoldaQuery` / `com.turystack.molda.query` or of an HTTP client (its package matched before any `api` segment, so `io.ktor.client.plugins.api` is Ktor), every request door of `mobile-ui-no-request`, or the name `QueryClient`, an HTTP client or transport (`HTTPClient`/`HttpClient`, `HTTPTransport`, `URLSessionTransport`, `KtorHttpTransport`), `ClientConfiguration`, or a `<Name>Api` held (`: CustomerApi`) or constructed and reached (`CustomerApi(configuration:)`, `CustomerApi.shared`) — a screen model holds state and derivation, the screen requests through MoldaQuery; native-molda's runtime types and the generated types (`CustomerApi.Profile`) stay allowed |
| `page-permissions-complete` | PRM-8 | web: the import graph of each `apps/<app>/src/routes/**` (dynamic imports and re-exports in, `import type` out). Every write named there from `~sdk/` asks for a permission the page's list must hold: `export const PAGE_PERMISSIONS = { '<address>': … }` in `src/support/page-permissions/page-permissions.constants.ts`, literal keys, the longest address of the list the route's own starts with. A page under no address that runs such a write is a page the list forgot, one finding per address (`__root`, `_app` and other frames are no page); an app with no list whose routes run a gated write is one finding. The key of an operation is the `@ACL` of the controller that serves its method and path — `apps/api/openapi/<app>.json` names the operation and not the key. Native, each system that has code: an app with no `enum AccessPage` whose audience has a gated write; a write the app runs whose permission no page lists; and the map `ReadAccess.permissions` (path of a read → its one `PermissionKey`): each row is a `GET` of the document, spelled as there, with the permission of its `@ACL`, a read several permissions open has no row, every read the app makes that asks for one permission has its row, and iOS and Android hold the same rows (the map in neither system is not judged). Both: a key that is not in the document's `PermissionKey`; and an entry locked by the list — an object with `label` and `to` under `src/layouts/**` carrying `deniedReason`, a single `permission` or a `disabledReason` made of a permission; a native `disabledReason` fed by the `denial` of an `AccessPage`. Not judged: `quote…`/`preview…` and the `reads` of `react-query-sdk.config.ts`, `<audience>:profile.*` and `session.*`, the write of an owed step (`x-required-actions` names it), a namespace of `turystack.selfServiceNamespaces`, an operation whose key is not readable in `apps/api`. Not read: which native page runs a write (Swift imports no file, so a graph of names reaches the whole app from any page), the reads of a web page (the home and the notifications read what is gated and are everyone's), and the lists that are no page (a settings window) beyond the catalogue |
| `harness-from-react-testing` | TST-8 | a file of a frontend app (`apps/*/src`) or of `packages/web-ui/src` importing `render`/`renderHook`, or the whole module as a namespace (`import * as rtl`), from `@testing-library/react` or a subpath of it (`/pure`) — specs mount through `renderWithProviders` of `@turystack/react-testing`; and an app or `packages/web-ui` with a `.test.tsx` whose root `vitest.setup.ts` does not import `configureTestHarness` from `@turystack/react-testing`. Other packages' own tests (`packages/oauth-clients`) are not read |
| `no-hand-written-form-schema` | FRM-1 | `z.object(` in an app's `features/`, `ui/`, `layouts/` or anywhere in `packages/web-ui/src` (tests aside); in web-ui the finding points to the field schemas of `@turystack/fields`, since the package has no SDK |
| `field-placeholder` | FRM-12 | a react-ui field (`Input`, `PasswordInput`, `Select`, `Textarea`, `OTPInput`…) with no `placeholder` attribute or an empty one (`type="hidden"` aside); a field whose props arrive through a spread other than the form binding (`{...field}`, `{...register(…)}`) is not judged |
| `action-outcome` | CTL-17 | in the route contracts (`*.controller.contract.ts`) and the domains' schemas (`domains/*/src/**/*.schema.ts`): a `redirect_to:` key whatever its value — a schema, a mock's data or, in a controller, the answer (`redirect_to: await oauth.completeAuthorization(…)`) — and any `redirectResponseSchema` (removed in `@turystack/nestjs-oauth` 2): the next step is `next_action`, the variants the route can answer (`NextActionSchema([RedirectNextActionSchema(), …], { id })` of `@turystack/fields`), the sign-in's `nextActionResponseSchema` of `@turystack/nestjs-oauth/contract`, and a mock answers `next_action: { type: 'redirect', url }`; a `next_action:` whose value is made nullable on its own chain (`X.nullable()`, `.nullish()`, `z.nullable(X)`; a `.nullable()` inside the value is not read) — the key is optional, never null; in the contracts (their mocks included), the controllers and the domains' sources (`domains/*/src/**`: use-cases, orchestrators) an answer writing `next_action: null` or `required_actions: []` — the key is left out when the flow ends or nothing is pending; a property read (`body.redirect_to`) is not read; in the route contracts only, a `sent: z.boolean()`/`z.literal(true)` key — a code sent is `CodeDispatchSchema()` (a domain entity's `sent` may be data, a notification's delivery, and is not read); a `defineRoute` with `status: 202` whose `response` is not `AsyncOperationSchema(…)` (followed one definition deep in the same file); in a controller, `@HttpCode(202)`/`HttpStatus.ACCEPTED` or a `responses: { 202: … }` when neither it nor its contract calls `AsyncOperationSchema(`. Tests, mocks, `e2e/`, `testing/`, comments and strings are not read |
| `next-action-variants` | CTL-17 | in the route contracts, the domains' schemas (`domains/*/src/**/*.schema.ts`) and `packages/**` sources (tests, mocks, `e2e/`, `testing/`, `~sdk/` aside): `NextActionSchema()` with no argument or an object first — the old generic union, gone from `@turystack/fields`; a `NextActionSchema([…])` listing `RedirectNextActionSchema(`, `ExternalLinkNextActionSchema(` and `ChallengeNextActionSchema(` together — a route lists only the steps it can answer; `NextActionVariantSchema(type, shape, { id })`, `RequiredActionSchema(kind, { id })` or `RequiredActionsSchema([…], { id })` with no `id` key in its options object (an `id` inside `shape` does not count; options that are a name or hold a spread are not judged); a `z.object({ type: z.literal(…) })` / `{ kind: z.literal(…) }` written in place inside `NextActionSchema([…])` / `RequiredActionsSchema([…])` with no `.meta({ id })`. Comments and strings are not read |
| `inline-resource` | CTL-19 | every `defineRoute({ … })` of `apps/api/src/controllers/**/*.controller.contract.ts` (tests, mocks, `e2e/` aside) whose `response` — inline `z.object({ … })` or a name declared in the same file as `z.object({ … })` / `<name>.extend({ … })` (its base resolved the same way, a few levels deep) with `.meta`/`.strict`/`.describe` chained — has at least one key outside `required_actions`/`next_action`/`warnings` and every such key is an entity: a name (`.nullable()`, `.optional()`, `.meta()`, `.pick()`, `.omit()`, `.extend()`, `.partial()` chained, or in `z.array(…)`/`.array()`) whose stem without `Response`/`Schema`/`Item`/`Result` ends with the key in camelCase (`store` ↔ `storeItem`, `location` ↔ `storeLocationSchema.pick(…)`, plural in an array: `locations` ↔ `z.array(storeLocationResponse)`; a `…Schema` counts only when its stem is an entity folder of `domains/*/src/entities/` — `status: orderStatusSchema` is a field —, every name when the project has none) — a response is the resource at the root, its relations nested by name. `GET profile` is the one composite; `data` is never an entity (`{ data, meta }`, `{ data }`); a key named after something else (`to_do: z.array(cardResponse)`, `store_id: …`) or written in place (`store: z.object(…)`) makes it a resource. Not resolved, so not judged: an imported name, a factory (`PaginatedResponseSchema(…)`), an `.extend` over an unresolved base or with a non-literal argument, a `.pick`/`.omit` on the root, a spread in the root |
| `route-tag-entity` | CTL-2 | the `tag` of every `defineRoute({ … })` of `apps/*/src/controllers/**/*.controller.contract.ts` (tests aside) — only the options object's own key, a `tag:` inside a mock is data. The owning domain is the controller's folder, `controllers/<audience>/<domain>/…` (`controllers/<domain>/…` for a route with no `audience`; a non-literal `audience` still counts as one), so `webhooks/billing/stripe/` belongs to `billing`. The tag must be the PascalCase name of an entity of that domain: a class `domains/<domain>/src/database.tables.ts` registers (`entity: Invoice` or `entity: ns.Invoice`, imported by the file, read with comments blanked and at any depth of the table's options; a trailing `Entity` dropped), or — for a domain with no such file (DynamoDB) — a `domains/<domain>/src/entities/<kebab>/` folder in PascalCase. The owner's named exceptions, one list (`NAMED_RESOURCES`): `Profile` when the route's path starts with `profile` (`profile`, `profile/impact`, `profile:change-password`); `Otp`, `PlatformPlan`, `PaymentMethod` and `Storage` anywhere; `Term` — the term of a kind, derived from its versions — only where the owning domain has `TermVersion`. A tag that is not a literal, an absent tag, a screen, a provider or another domain's entity is a finding that names the operationId, the tag and the domain's accepted entities |
| `list-paginated` | REP-L1 | every operation (any method) of every `apps/<api>/openapi/<audience>.json` the API writes (the blueprint's copy aside), each `2xx` response and media type, `$ref`s resolved: a schema that is an array at the top ("array at the top"), or an object whose `data` is an array and whose `meta` is absent or no page meta of `@turystack/query-dsl` — in every variant, `limit` with `mode` (the `PaginationMeta` union of `PaginatedResponseSchema`), with `page` and `total_items` (`PagePaginatedResponseSchema`) or with `has_more` (`CursorPaginatedResponseSchema`) ("data without meta"). A union at the top is judged variant by variant, a `data` whose non-null variant is an array counts as an array, and a `$ref` that leads nowhere is a finding; an array inside an item (`invoice.lines`, `product.photos`) is the item's small join and is not read. A document that is not JSON is a finding. The finding names the audience, the operationId, the method and path and the reason; the documents are generated, so before judging, every route of `apps/<api>/src/controllers/**` with a literal `audience` and `operationId` (`V<n>` above version 1) must be in its audience's document — one that is not is a finding asking for `pnpm api:generate`, on the contract's line; an operation only the document has (a library's own route) is not judged stale |
| `contract-text` | CTL-6, SCH-4 | every operation of every `apps/<api>/openapi/<audience>.json` the API writes (the blueprint's copy aside): a `summary` missing, not in Title Case or longer than 6 words; a `description` missing, of more than one sentence or longer than 100 characters; every description of a schema the bodies carry or the components hold (properties, items, variants) longer than 60 characters; any of them saying the scope in words (`of the organization`, `for operators`) or naming an error code (`billing.plan_feature_missing`). Parameters are not judged: their text is the query DSL's grammar. Each finding points to the route contract or entity schema holding the text, once for every audience |
| `retry-after` | ERR-L2 | in `apps/`, `domains/` and `packages/` sources (tests, mocks, `e2e/`, `testing/`, `~sdk/` aside): `new TooManyRequestsError(…)` whose arguments never call `retryAfter(`, and a code of a catalogue's `tooManyRequests: [...]` group (`export const <name> = createExceptions(…)`, one module or a record of modules) thrown as `new <name>.<camelCode>(…)` without `retryAfter(` in its arguments. `RateLimitExceededError` of `@turystack/nestjs-rate-limit` computes its own wait and is not read; a wait built into a variable before the throw reads as missing — the wait is written at the throw; a catalogue class named without `new` (a route's `exceptions`, a mock) is not a throw |

`handler-placement` (PRJ-16) asks every handler of `apps/workers/src` for
`domains/<domain>/consumers/<name>.handler.ts` or
`domains/<domain>/schedulers/<name>.handler.ts`, `<domain>` a package of
`domains/`, or a library consumer directly under `notifications/` or
`database-translation/`; a handler straight in its domain, under another
folder, a `@Handler('schedule')` outside `schedulers/` or another trigger
inside it, and a unit test beside a handler are findings.

`shared-setup`/`shared-harness` take `vitest.setup.ts` and `src/support/test/`
for the shared module — no longer `src/test/` or a `*.test-utils.ts`.

## The gates of roadmap 31

Where each level of test lives, how the domain's operations are grouped, and
how the code reads on the page. The finding is filed under the law of the
skill that governs the file: backend for `domains/*` and a package with no
`.tsx` or bundler config, frontend for an SPA, primitives for an SPA's
`src/ui/` and `packages/web-ui/src/`.

| Gate | Law | Reads |
|---|---|---|
| `use-case-folder-context` | PRJ-5 | every file under a domain's `use-cases/` sits at `use-cases/<context>/<operation>/<file>`; only the barrels of `use-cases/` and of a context sit higher; a file one level up is an operation with no context, one level down a second operation inside the first |
| `use-case-own-context` | UC-8 | every `@InjectRepository('<table>')` in code (never a comment or a string) of a use-case names a table its context owns: context `c` (kebab folder read as snake_case) owns `c`, `c_<x>` and `<x>_c` — `role` owns `role_permission`, `social-identity` owns `user_social_identity`, and so does `user`: a relation table belongs to both sides it joins. Nothing to declare; tests are not read |
| `support-no-repository` | PRJ-11 | a `Repository<…>` or an `@InjectRepository(` in the code of a domain's `support/**` (tests aside); the seed (`*.seed.ts`) is the one writer kept there |
| `constants-file` | PRJ-12 | an `export const UPPER_SNAKE` in an app, domain or package `src/` file that is not a `*.constants.ts` or a `*.enums.ts` (`database.enums.ts` or `schema/<domain>.enums.ts`, item 6); a route contract (`*.contract.ts`) is exempt — its named mock rows (`SIGNED_IN`, `EXPIRED`) are contract data; tests, `src/support/test/` and generated code aside |
| `email-template-jsx` | PRJ-15 | each domain declares its own notifications in `domains/<domain>/src/notifications/`: its topics (`<name>.topic.ts`, listed by `<domain>.topics.ts`) and, beside them, `emails/` — only `<name>.email.tsx` and its render test `<name>.email.test.tsx` — and `whatsapp/` — only `<name>.whatsapp.ts` and its test `<name>.whatsapp.test.ts`; a list, a barrel or any other file in a channel folder, a template with no render test beside it and a template anywhere else in a domain's source are findings. A domain reaching into another domain's notifications (an import naming its package or path whose target is its `notifications/`, a topic, an alert or a template) and an import of the shared `messaging-templates` package are findings. The old places are findings, not warnings — one per folder of `packages/messaging-templates/`, `domains/<domain>/src/messaging-templates/<channel>/` or `domains/<domain>/src/<channel>/`, naming how many files are left to move. No `createElement(` in a domain's source (tests aside) |
| `relations-typed` | REP-L3 | every `export const <ENTITY>_RELATIONS` in a domain or package `src/` closes with `} as const satisfies RepositoryWith<'<table>'>`, so a relation or column the schema lacks fails the build (roadmap 33, item 35) |
| `no-law-id-in-code` | PRJ-13, STR-12, CMP-7 | a law id (`TST-9`, `FRM-4`, `TST-L1`, `ARC-LAY-9`) in a comment of any app, domain or package file — strings are not read; standards (`UTF-8`, `SHA-256`, `ISO-…`, `RFC-…`), a criterion (`<P>-AC-n`) and a rule of a prefix the docs declares (`SALES-4`) are not laws. In a feature, route or controller file of an app and a use-case or entity file of a domain (tests and route contracts aside — a `*.controller.contract.ts` is the contract, its doc comments describe the wire): a doc comment (`/**`) or a comment of more than one line — tool directives (`biome-ignore`, `@ts-expect-error`) are not prose. Whether the one-line why was needed stays review |
| `section-spacing` | PRJ-14, STR-13 | a blank line between two members of a class (a member's leading comment is its own; two single-line undecorated fields, and an overload on its implementation, may touch), between leading imports of different kinds — Node's modules, the packages, the project's own paths (`./`, `@/`, `#`, `~`) — and after the last import. The finer groups inside packages are Biome's: `organizeImports` writes those blank lines, and this gate never asks for one Biome would remove |
| `route-no-unit-test` | TST-9 | any `.test`/`.spec` under an app's `src/routes/`, the `-` prefix included — a page is proved by its E2E |
| `route-e2e` | TST-9 | each page route of an SPA has `e2e/<path>.e2e.test.ts`: the file's path under `src/routes/` with pathless segments (`_app`) and groups (`(public)`) dropped, a flat name (`settings.members`) nested, `.lazy` folded; `__root`, a `_` layout, a `route.tsx`, a file beside a folder of its own name (a layout) and `callback` have none; an E2E under `e2e/` (outside `e2e/support/`) that mirrors no page is a finding |
| `e2e-outside-src` | TST-18 (backend), TST-17 | a `*.e2e.test.ts(x)` under the `src/` of an app, domain or package, and any file of an app's `src/e2e/`; a package's exported helpers (`packages/oauth-clients/src/e2e/`) and a library repository's own E2E are not read |
| `business-file-tested` | TST-19 (backend), TST-18, primitives TST-9 · TST-5 | every business file has exactly one `<name>.test.ts(x)` beside it, its unit and database cases together; the scope is the business scope below — the one list the coverage config reads. A backend file that only declares — types, or one `define*(…)` over data — owes none. It replaced `util-tested` |

The tests' own placement changed with them: `controller-e2e` (TST-7) asks
`apps/api/src/controllers/<audience>/<domain>/<resource>/<resource>.controller.ts`
for `apps/api/e2e/<audience>/<domain>/<resource>.e2e.test.ts`, never the file
beside it, and `handler-e2e` (TST-8) the same way:
`apps/workers/src/handlers/<domain>/<handler>/<handler>.handler.ts` →
`apps/workers/e2e/<domain>/<handler>.e2e.test.ts`; `test-file-placement` reads only the parallel test tree (TST-L1),
since a route carries no test at all; and `render-smoke` (TST-2) asks each
component of an app's `features/`, `ui/` and `layouts/` and of
`packages/web-ui/src` for its `.test.tsx` — a page is its route's, proved by
the E2E. `use-case-shape`, `operation-composition` and `domain-anatomy` read
operations at `use-cases/<context>/<operation>/` (the flat layout still read),
a context's barrel being no operation, and a relative import `../../<x>` from
a context's operation reaching another context. `no-integration-test-file`
(TST-L1) refuses any `*.integration.test.ts` and `vitest.integration.*`, and
`domain-database-tests` (TST-10) asks a domain with a repository for database
cases and the global setup that creates their database. The ladder runs
Coverage right after the one test run: unit and database cases together.

### The business scope, shared with the coverage config

`@turystack/proof-mode-gates/business-scope` is pure data and one matcher, with
no import, so a config loads it without loading the runner:

| Package | Business files (package-relative) |
|---|---|
| `domains/*` | `src/**/*.{ts,tsx}` |
| `apps/api`, `apps/workers` | `src/**/*.ts` |
| `blueprint` | none |
| `apps/blueprint` (where an older project keeps the blueprint) | none |
| `apps/*` (an SPA) | `src/{features,ui,hooks,support}/**/*.{ts,tsx}` |
| `packages/web-ui`, `packages/*` | `src/**/*.{ts,tsx}` |

On top of each, `NOT_BUSINESS` leaves out tests, `*.d.ts`, barrels, mocks,
types, schemas, contracts, constants, ports (`*.port.ts`), enums, tables, migrations, modules,
configs, exceptions, permissions, providers, generated files (`*.gen.ts`,
`src/~sdk/**`), controllers, handlers, `src/main.ts(x)`, `src/config/**`,
`src/contract/**` (and the assembly at `src/`: `contract.ts`, `design.ts`,
`openapi.ts`), `src/e2e/**`, `src/i18n/**`, `src/routes/**` and
`src/support/test/**`.
`@turystack/config/vitest` reads the same list:

```js
import { coverageScopeOf } from '@turystack/proof-mode-gates/business-scope'

// the package's folder relative to the workspace root, e.g. 'domains/iam'
const { include, exclude } = coverageScopeOf(packagePath)
// coverage({ include, exclude }) — the floor, per file, on what the list names
```

`packagePath` is the folder of the package Vitest runs in, relative to the
folder holding `pnpm-workspace.yaml` (found by walking up from
`process.cwd()`); a package the scope does not name gets `include: []`.

## The gates on permissions, options and readers

Who may run an action, how an operation is called, and who a row is read for
(owner decisions, 2026-12-13 and 2026-12-14). The laws `UC-14`, `REP-13` and
`ENT-11` are the backend skill's.

| Gate | Law | Reads |
|---|---|---|
| `action-permission` | CTL-14 | every route of `apps/api/src/controllers/**/*.controller.ts`, read by the class reader (each method's `@ACL` and `@Route`, the controller's own `path` joined in front). An action — a `DELETE` or a custom method `<target>::<verb>` — gated by the resource's `read`, `update` or `write`, or by a key another route of the controller asks for (its own `<target>/impact` aside). An action whose key is named for another action of the same target, and a plain write (`POST`, `PATCH`, `PUT`) gated by a `read` or `list` key. The impact read `GET <target>/impact`: a fixed key must be the key of an action route of the same target (the custom methods, the `DELETE`, the `PATCH`/`PUT`) — the resource's read, or another target's action key, is a finding; a map `@ACL({ byQuery: 'action', keys: { <verb>: <key> } })` names, per verb, the action it previews — `delete` the `DELETE <target>`, `update` the `PATCH`/`PUT <target>`, any other verb `<target>::<verb>` (`change_offer` is `change-offer`) — and its key must be that route's; a verb with no such route is a dead verb. A key is `PERMISSION.<audience>.<resource>.<verb>` or a string literal (`'console:product.delete'`); anything else is not judged, and neither is `<audience>:profile.*`. Not read: whether the query's `action` enum equals the map's verbs |
| `route-access` | CTL-20 | the `defineContract` of each `apps/*/src/contract/contract.ts` (or `src/contract.ts`), the `AccessModule.register` of that API and every `@Route` of its controllers. A route with a session and no 401, or with a permission and no 403: `defineContract` with no `access`, or given another identifier than `audiences` of the module; and a `defineRoute` whose `access` — written, or its audience's when it writes none — is not what the controller's `@ACL` (`permission`), `@Auth` (`session`) or neither (`public`) enforce, on the method or on the class. Public audiences are the `public: true` ones of the object named. Not read: a computed path or `access`, a route its contract does not declare (`contract-drift`), one a library mounts, and a guard inherited from a base class — the E2E setup compares those with the document the API serves |
| `use-case-options` | UC-14 | every operation (`use-cases/…`, `orchestrators/…`): the type of `execute`'s first parameter — in place, destructured or named, followed through the operation's file, its `<op>.types.ts` and what they import by `./…`/`@/…` (barrels included, three imports deep; `Pick`, `Omit`, `&` and `\|` resolved) — declaring `lock` or `reader`; and every `.execute({ … })` in `apps/*/src`, `domains/*/src` and `packages/*/src` whose first argument is an object literal with a `lock` or `reader` key. The options are the second argument: `execute(input, options?: { lock?: 'update'; reader })`. Tests, `e2e/`, `testing/`, `support/test/` and mocks are not read |
| `publish-in-transaction` | UC-11 | every use-case that both writes a table it injects (`insert…`, `update…`, `upsert…`, `delete…`, `softDelete…`, `purge…`, `restore…`) and calls `publisherService.publish`: each publish runs under a `@Transactional()` method that also reaches a write, its own or one that calls it, or hands it over (`rows.forEach(this.announce, this)`), through `this.`. A publish in an `if` of `execute` that ends in a `return` or a `throw` with no write before it announces no write and passes. A use-case with none of its own passes only when every call to it (`this.<field>.execute(…)` in an orchestrator, a flow, a step, a handler, a controller) already runs in a transaction, followed through any number of compositions; no caller, or a class taken from the container (`app.get(X)`), counts as none. A publish or a call handed to `outsideTransaction(…)` or `onAfterCommit(…)` is outside. Tests, `support/test/` and `testing/` are no callers. A DynamoDB table is not read: that engine has no outbox. Not read either: a second write left outside the transaction, a publish done by a base class (`manual`) |
| `find-by-id-or-throw` | UC-18 | every use-case, orchestrator, flow and step of `domains/`: a `findById`, or a `findFirst` whose `where` is only the table's key (read from the database schema, `schema.id`), kept in a variable the same block then throws on when absent, and a `findFirstOrThrow` whose `where` is only that key, wherever it is — `findByIdOrThrow(id, notFound, options)`. In what composes use-cases, `find<Entity>UseCase.execute({ <entity>_id })` followed by the throw, when that use-case reads by the id alone — `get<Entity>UseCase`. An id plus another condition, a guard that asks something else too and an absence treated before the throw pass. A find in a `Promise.all`, a ternary or a private method is not followed to its throw |
| `delete-returns-record` | UC-19 | every use-case, orchestrator and flow of `domains/` that deletes one record and answers `void`, `boolean` or `true`, or returns the `const` it read before the delete, instead of what the repository answered. A use-case is a delete when it is named `Delete…`/`Remove…` after the table of the row it deletes (`DeleteProduct`, `billing_catalog_product`; `softDeleteById`, `deleteById`, `softDeleteMany`, `deleteMany`), or when its last write, in the body of `execute`, deletes one row of the only table it writes and creates none in; an orchestrator or a flow, when it is named after the same resource as a delete it calls. Children deleted as a step of another write pass, and so does a delete that touches no repository (a file, a provider). Not read: a delete of many rows or inside a loop, `purge…` and `deleteManyByIds` (a count), a deletion written as an `update`, a composition named after another word than the delete it calls (`RemoveMember` → `deleteMembershipUseCase`), and a row read before that is returned through a method, a spread, a private method or another block (`manual`) |
| `write-result-names` | PRJ-21 | every use-case, orchestrator, flow and step of `domains/`: the variable that takes the result of `this.<x>Repository.insert`, `update`, `updateById`, `upsert`, `softDeleteById`, `deleteById`, `restoreById` or a `…Many` of them ends in a past participle (`ed`, or a listed irregular: `paid`, `sent`, `withdrawn`; with a prefix: `prepaid`, `resent`; with its particle: `unitHandedOver`; before an `As…`: `cardSetAsDefault`) and carries the last word of `<x>` — the table's prefix may stay out, a qualifier may come in; the rows of a `…Many` are plural, one element of them singular. A name that is the event the file publishes passes. The result of `this.<verb><Resource>UseCase.execute` is read when the verb writes and the use-case proves to answer that resource: it writes, and declares `Promise<Resource>` or returns only rows of the resource's repository. Not read: `purge…` and `deleteManyByIds` (a count), a result with no variable, one that a comparison or a condition turns into another value, one that arrives through a ternary, `&&`, an index, `Promise.all`, a callback or an object pattern, a use-case that answers a list, a token or parts, the result of an orchestrator, a flow or a step, and tests. Manual: whether the participle is the right one, a read's plain name and the context of a loose value |
| `record-predicate-names` | PRJ-21 | every use-case, orchestrator, flow and step of `domains/`: a variable whose whole value is `<record>.is…()`, `.has…()` or `.can…()` — negated, awaited, optional or with a `?? false` too — carries the last word of the record (`productDirty = product.isDirty()`, never `dirty`); of a record named after a write (`orderPaid`), any of its words. The record is the last name before the question (`membership.role.isOwner()` → `role`). Not read: `this.…`, a receiver that is imported, capitalized (`Array`, a static of an entity) or a collaborator or a setting (`…Service`, `…Repository`, `config`, `features`, `access`, `schema`), the language's own questions (`isSubsetOf`, `hasOwnProperty`), and an answer that is only part of the value (`order.isPaid() && …`, a ternary's test) |
| `utils-hand-made` | PRJ-22 | the production code of `apps/`, `domains/` and `packages/`, both layers, for what `@turystack/utils` already has: `[...new Set(x)]`, `Array.from(new Set(x))` and a `.filter` by `indexOf(item) === index` (`unique`); `.filter(Boolean)`, `!!item` and `Boolean(item)` too, and a `.filter` whose whole test is `item !== null`/`undefined`, `!=` too (`compact`, which keeps `0`, `''` and `false`); a `.reduce` from `0` that only adds (`sumBy`, `sum`); `Object.fromEntries(Object.entries(x).map(…))` that keeps the key (`mapValues`) or `.filter(…)` that drops `undefined` (`omitUndefined`); `new Map(x.map((item) => [item.key, item]))` (`keyBy`; with `.values()`, `uniqueBy`); and a function named as a helper — `debounce`, `clamp`, `isEqual`, `isRecord`, `mapValues`, `omitUndefined`, `assertNever`, `mapWithConcurrency` always, the list ones only when generic or given a list, `pick`, `toggle` and `once` only when generic. A package that does not declare the library is refused too, and the message names its manifest. Not read: `.filter(Boolean)` on the pieces of a `split` (only `''` leaves, and `compact` keeps it), a callback with a block body, a loop that groups or counts, a sort, a method of a class; nor tests, mocks, fixtures, `e2e/`, `testing/` and the blueprint |
| `child-entity` | ENT-12 | `domains/<domain>/src/entities/<parent>/`: in `<parent>.entity.ts`, every entity class (`extends EntityOf(…)`/`TrackedEntity`, or `@Entity(…)`) besides the folder's own (`Order` or `OrderEntity` in `order/`) opens with the parent's name, takes its schema from `<parent>.schema.ts` or the folder's barrel, is registered in no `database.tables.ts` of the domain and is named by no `@InjectRepository('…')`/`Repository<'…'>` of it; and an entity class in another file of the folder. A second `*.entity.ts` there is `domain-anatomy`'s finding. A file whose one entity is spelled unlike its folder is not judged. Manual: whether the group of methods needed a child, a limit the use-case decides by itself, a child handed to another table's write |
| `controller-reader` | UC-14 | `systemReader` and `readerSchema` (the whole word: `externalReaderSchema` passes) in the code of `apps/<app>/src/controllers/**`, import statements, comments, strings and tests aside — a controller reads as its session, `readerFromContext(context, '<audience>')`, and parses a reader from outside with `externalReaderSchema` |
| `table-readers` | REP-13, ENT-11 | each table of `defineDatabaseTables(…, { … })` in `domains/<domain>/src/database.tables.ts` with no `readers` key, reached by controllers of two or more audiences (`apps/<app>/src/controllers/<audience>/…`). The reach is traced: what a controller injects, resolved to an operation class by its import (the domain package's name when it names one), an orchestrator to the operations it injects, a `*_PORT` to the operations its binding names (`useExisting`, a `useFactory`'s `inject`), and a use-case to its `@InjectRepository('<table>')`. Not followed, so the finding is a floor: a table named by a constant, `ModuleRef`, a string token, an adapter port, a worker handler. And `checkIfReadableBy` in the code of a `domains/*/src/entities/**/*.entity.ts` (ENT-11) — the reader is the repository's option |

The gate on an orchestrator that injects anything but use-cases — a `*_PORT`,
a repository, an adapter, a publisher — is `operation-composition`
(`ARC-LAY-9`), an allow-list: use-cases and `@turystack/saga` only.

## The gates on adapters and ports

An integration no library covers has a port in the domain that needs it and
an adapter quarantined beside it (owner decision, 2026-12-05): the port in
`domains/<domain>/src/ports/`, the adapter in `domains/<domain>/src/adapters/<name>/`,
the domain's module binding one to the other with the options each app hands
it. Only `apps/`, `packages/` and `domains/` are read, so a library's own adapters are not.
A port stands for a provider outside the system and for nothing else: another
domain's operation is called by a flow of `domains/~orchestration` (owner
decision, 2026-12-21).

| Gate | Law | Reads |
|---|---|---|
| `adapter-structure` | ADP-L1 | every `*.adapter.ts` (tests and doubles under `e2e/`, `testing/`, `support/test/` aside) sits at `domains/<domain>/src/adapters/<name>/<provider>/<provider>.adapter.ts`, beside `adapters/<name>/<name>.module.ts`, in a domain with `src/ports/<name>.port.ts`; a `*.port.ts` anywhere else, an `apps/<app>/src/adapters/` folder, a domain's `src/support/ports/` folder (one finding each), an adapter in an app or a package, and a `*.interface.ts` inside a domain's `adapters/` are findings — the interface by file name only: one written in a `.types.ts` is review |
| `adapter-imports` | ARC-LAY-2, ADP-3 | in every file of a domain's `src/` but its `src/<domain>.module.ts`, and of `apps/*` (tests included), each `import`, `export … from`, `import()` and `require()` that reaches a domain's `src/adapters/` — a relative path landing there, the domain's own `@/adapters` alias, or a subpath through `adapters` of a package under `domains/` (ARC-LAY-2); inside `adapters/<name>/`, a path of the domain outside `ports/` and that folder, or any domain package (ADP-3) |
| `port-external` | ADP-7 | every `domains/<domain>/src/ports/<name>/<name>.port.ts` has an adapter of its own domain in `src/adapters/<name>/`, and no provider of a `*_PORT` names an operation (`*UseCase`, `*Orchestrator`, `*Flow`, `*Step`) — tests, `e2e/`, `testing/` and `support/test/` aside |
| `required-port` | ADP-9 | every `@Optional()` written next to an `@Inject(<TOKEN>_PORT)` on the same constructor parameter — before or after it, across the parameter's other decorators, a namespaced `ns.TOKEN_PORT` too — in the source of a domain's `src/` or an app's `src/` (tests, `e2e/`, `testing/`, `support/test/`, `dist/`, comments and strings aside) is a finding on the decorator's line: a port is never optional, so a missing binding fails the boot of the API and of every worker instead of the operation answering as if the other domain had nothing (owner decision, 2026-12-15); an `@Optional()` on what is not a port (a library's marker) is not read; skipped when nothing injects a port |

`constants-file` (PRJ-12) lets a port's token through in its own
`domains/<domain>/src/ports/<name>.port.ts` — an `export const NAME = Symbol(…)` only; any other
constant there is still a finding — and `domain-anatomy` (PRJ-4) does not read a
`*.types.ts` under `ports/` or `adapters/` as an aggregate. It asks every
aggregate for its folder under `entities/`, the only one of a domain included:
an `<entity>.schema.ts`, `.types.ts`, `.entity.ts`, `.mock.ts` or
`.constants.ts` at the root of `src/` is a finding.

## The gates on what crosses domains

An operation of a domain calls only its own; what takes two domains is a flow
of `domains/~orchestration`, and a step is what two flows repeat (owner
decision, 2026-12-21).

| Gate | Law | Reads |
|---|---|---|
| `domain-no-other-operation` | ARC-LAY-4 | every source of a domain that takes an operation of another domain — or anything of `~orchestration` — from its package; a type and an entity schema pass |
| `orchestration-only-composes` | UC-16 | everything under `domains/~orchestration/src` that is not a flow, a step, the providers or a barrel; a flow or step that injects a repository, a port, a flow, or (a step) another step |
| `step-reused` | UC-15 | a `*.step.ts` fewer than two flows inject |
| `operation-called` | UC-17 | a use-case, orchestrator, flow or step nothing reaches: no controller, handler, script, app module, test audience or other operation. Barrels, `*.providers.ts`, a domain's module and tests are no caller |
| `support-no-operation` | PRJ-11 | a file of a domain's `support/` that takes an operation (tests and the seed aside) |

## The gates on what a library already does

| Gate | Law | Reads |
|---|---|---|
| `workers-one-module` | BGH-7 | a handler of `apps/workers/src` that registers an app-wide module itself, instead of importing the one of `workers.module.ts` |
| `event-actor-from-publisher` | EVT-16 | a `*.event-actor.ts`, and a `publish` payload whose `actor` is a call (`actor: this.eventActorOf(…)`): the publisher reads it off the context; a literal — a webhook's provider — passes |
| `event-identifier-from-fact` | EVT-7 | the `identifier` a `defineEvent` declares in its options, and the one written at a `publish` or a `notificationService.send`: a clock, a random value, a literal or a hand-made join is a finding |
| `day-from-units` | PRJ-19 | `.formatToParts(` and `Intl.DateTimeFormat` in a locale that writes `YYYY-MM-DD` in backend source: the day comes from `dateInZone`, `addDaysToDate`, `dayInZone` |
| `notification-group-over-list` | EVT-17 | warns: `recipient_user_ids` mapped from a list read in the operation, where a group on the topic would resolve it in the worker |
| `webhook-signature` | ARC-SEC-8 | a webhook route whose path to its effect — controller, operation, port, adapter — verifies no signature |

## The gates on the catalogue of libraries

The catalogue of the harness (`turystack-harness` › `06-catalog.md`) says which
library answers a need, and is generated from the card each library carries in
its `package.json`, under `turystack.catalog`. The rules of a card are in
`src/library-card.ts`, which `scripts/library-catalog.mjs` of the Turystack
repository loads too.

| Gate | Law | Reads |
|---|---|---|
| `library-card` | HRN-53 | in the repository of a `@turystack/*` library, its `package.json`: `turystack.catalog` with `level` (`always`, `when-needed`, `with-approval`), `area`, `purpose`, `useWhen`, `instead`, `requires` and, when a part of it brings a service, an account or a cost, `approval` by infrastructure. A `useWhen` that imagines a need (`might`, `useful`, `future`) is a finding. A product, a private package and a skill have nothing to read; `config` and `testing-client` are internal and carry no card |
| `infrastructure-approved` | HRN-54 | in a project with `apps/`: Redis, OpenSearch, Elasticsearch, WhatsApp, push, realtime, translation by an AI and the publishing on AWS, by their sign in `config.schema.ts` (`REDIS_URL`, `TRANSLATION_MODEL`…), `infra/infra.ts` (`redis(`, `realtime(`, `repository:`), `pipeline/pipeline.ts`, `docker-compose.yml`, a `package.json` or the source (comments, type imports and tests aside). Each needs a `## D-n` in force on `<blueprint>/content/overview/decisions.mdx` with `**Infraestrutura:** <name>`; a decision `proposta` or `substituída` approves nothing |

## The gates on reads that grow with the list

A read costs one statement and answers complete, whatever the number of rows.
These four **fail** a run: a loop of reads works with ten rows and stops the
screen with ten thousand.

| Gate | Law | Reads |
|---|---|---|
| `no-read-in-loop` | UC-9 | every use-case, orchestrator, flow, step and `*.handler.ts` (tests aside): a repository's `find…`, `exists`, `count…`, `aggregate` or `query`, or the `execute` of an injected operation whose class starts with Get, Find, List, Count, Search or Resolve, inside a `for`, a `while`, a `do`, or the callback of `map`, `forEach`, `flatMap`, `reduce`, `Array.from` or a helper that runs over a list (`mapWithConcurrency`, `inBatchesOf`) — written there, or reached through a method of the class or a function of the file. A `while` or a `for (;;)` counts when the read asks by something the turn changes (`page`, a cursor, `ids[index]`): a poll and an optimistic retry pass. What a `for…of` walks is read once and passes. **Writes loop freely**, over few records in a transaction, and the reads of a turn that writes (or locks its row) pass with it; a set that grows with the customer is the reviewer's to refuse. Not read: ports and provider clients, a library's service, and what an operation does inside its own `execute` |
| `no-memory-page` | REP-L1 | every backend source of `apps/*`, `domains/*` and `packages/*`, entities and `support/` included (route contracts, mocks, fixtures and test helpers aside), one finding per answer: a `total_items` or `total_pages` made of an array's `.length`, its variables followed; an answer with a `meta` whose `data` is `x.slice(<a start that moves>, …)`. Passes: a total from `count` or `findPage`, the `slice(0, limit)` of a read of one row more, a set the code fixes (`PLANS.length`), a total that arrives as a parameter. Not read: a count under another name (`total`, `by`) |
| `no-rows-to-count` | REP-L1 | the same sources: `const rows = await xRepository.findMany({ … })` with no `limit`, or its place in a `const [a, rows] = await Promise.all([…])`, when **every** use of `rows` only measures it — `.length`, `.filter(…).length`, a `reduce` that starts from a number, `sumBy`, `Math.max(...rows.map(…))`, `new Set(rows.map(…)).size`. Passes, because a wrong finding costs more here than a missed one: any other use of the variable, a read with `lock` or with a spread in its options, rows chosen by a method of the entity, and rows that came from an operation |
| `no-whole-list` | API-13 | web, in the frontend sources of `apps/*` and `packages/*` (tests and `~sdk/` aside): an effect that calls `onLoadMore`, `fetchNextPage` or the like with no sign of the person reaching the end; a `for`, `while` or `do` that asks for page after page, a ceiling or not; `Promise.all` or `useQueries` over the number of pages; a function that calls itself for the page after. Swift and Kotlin, in the `ios/` and `android/` of an app or a package: the same loops (`repeat` too) and recursion, an effect keyed on how many arrived (`.task(id: items.count)`, `LaunchedEffect(items.size)`) and one that watches the list's state (`state.collect { … fetchNextPage() }`), the project's own helpers followed. Passes: `onEndReached`, a click, an `IntersectionObserver`, a virtual list's last row, an effect of what is drawn only while there is more, the scroll of a `LazyColumn`, `useInfiniteQuery` itself |

A case the law did not foresee — each read counts what the write before it
changed, a provider that answers one at a time — is an entry of
[`turystack.exceptions`](#a-declared-exception), with its reason. There is no
comment that silences a line.

## The gates on what a screen asks and shows

They **warn** and never fail a run: they are new, and read products written
before them. The first five hold in every product. The last three hold what one
product decided about its own interface, and are `skipped` until it says so in
the root `package.json` — a taste is never the platform's:

```json
{
	"turystack": {
		"interface": {
			"buttonIcon": true,
			"forbiddenCopy": ["Acme Payments"],
			"wrappedPrimitives": [
				{ "name": "ActionImpact", "use": "ActionConfirm", "owner": "apps/console/src/ui/action-confirm" }
			],
			"exceptions": [
				{ "gates": ["no-self-refetch"], "path": "apps/console/src/features/alert", "reason": "an alert nobody can miss watches by itself" }
			]
		}
	}
}
```

An exception is a file or a folder, holds for any gate of this section, and is
counted in the summary. One with no reason, or whose path no file answers to, is
a finding on `package.json`.

| Gate | Law | Reads |
|---|---|---|
| `no-read-per-item` | API-12 | warns: in the source of `apps/*` and `packages/*` (tests and generated code aside), `useQueries` with one query per row, a `get…`/`list…` of `~sdk/clients` called inside a `.map`, and a component rendered once per item — in a `.map`, a `renderItem`/`renderRow`, a column's `selector` — whose own file reads by what it received (`useGet…(id)`, `get…QueryOptions(id)`), one component deep, found by name. Not read: a read with `enabled`, one with no argument or a constant one, a set the code fixes (`STATUSES.map`), a component two files answer to |
| `no-self-refetch` | PRF-5 | warns: a `refetchInterval` with no `false` in it (a poll that never ends) and a `refetchOnWindowFocus` or `refetchOnReconnect` that is not `false` |
| `row-action-in-menu` | TBL-5 | warns: a `Button`, `Switch` or `Toggle` in a column's `selector`, written there or in the component drawn there (one level). Not read: one that only navigates (`href`, `variant="link"`), a component with a `Modal`, `Sheet` or `Popover` of its own, the menu column |
| `impact-kind-named` | TXT-9 | warns: an `<ActionImpact>` with no `kindLabel`, or one whose `kindLabel` — a function of the same file — can answer `undefined` or the kind: the API's key reaches the screen |
| `none-is-a-switch` | FRM-15 | warns: a catalogue text that explains what a blank field means ("deixe em branco para…", "leave it blank for…"), in pt, en, es, fr and de; the refusal of a blank ("não deixe em branco") is not one |
| `button-icon` | COM-13 | warns, with `buttonIcon`: a react-ui `Button` with no `leftSection`; an icon-only size and one with a spread are not judged |
| `forbidden-copy` | COM-13 | warns, with `forbiddenCopy`: a listed word, whole and in any case, in a catalogue's text — never its keys |
| `wrapped-primitive` | COM-13 | warns, with `wrappedPrimitives`: a listed react-ui component imported outside its `owner` folder; a type import is not a use |

## The gates on what a test proves

| Gate | Law | Reads |
|---|---|---|
| `no-silent-skip` | TST-21 | `skipIf`/`runIf` on a `describe`, `it` or `test`, unless its condition is the machine's own kind (`process.platform`, `process.arch`); `smoke.runIf(outsideProduction())` is the stage's rule and passes |
| `failure-spy-used` | TST-22 | warns: a case that makes a call fail and asserts neither that call nor the refusal it becomes, so it stays green when the call is renamed |
| `no-private-in-test` | TST-23 | a member that starts with `_` read or written by a test (zod's own aside) |
| `no-infra-defense` | ARC-RES-9 | in `domains`, `packages`, `apps/api` and `apps/workers`: a `catch` around a repository, a lib's service or an operation that names no refusal (a class other than `Error`, `violates…`, `is…`, `.code ===`) or does not rethrow the rest, a `retry(` over them, and a connection code outside an adapter. An external port and a saga's `rollback` pass |
| `no-raw-sql-filter` | REP-L6 | in the production code of `domains` (tests, adapters and migrations out): an `sql` filter that writes `exists (select 1 from …)`, a condition that never matches (`false`, `1 = 0`), minutes added to a column, or an `ilike`/`escapeLike` by hand; and a table or column of the project's Drizzle schema written as text in any `sql`. A whole statement, an `orderBy`, a lock, an aggregation and `escapeLike` beside a plain `like` pass, with typed names |

## The gate on the audit trail

`@turystack/nestjs-audit` writes who acted from the envelope's actor block,
which `@turystack/nestjs-events` fills on every publish from the authenticated
context: the guarantee is structural. The gate checks what would break or
bypass it, in a project that declares an audit catalogue.

| Gate | Law | Reads |
|---|---|---|
| `audit-actor-from-envelope` | ADT-6 | with a `defineAuditAction(` in source (tests aside; skipped otherwise, and in `@turystack/nestjs-audit` and `@turystack/nestjs-events` themselves): some `package.json` outside `node_modules` has `@turystack/nestjs-context` in `dependencies` (the publisher reads the actor there at runtime); the `defineEvent` of each fact an action names in `from` — the call, the same-file `const` schema it names and the same-file schemas those `.extend`/`.merge`/spread — declares none of `actor_kind`, `actor_user_id`, `ip_address`, `user_agent`; in the files `event-identifier-from-fact` reads, a `publish(<audited fact>, payload)` — inline or a same-file `const` — writes none of those keys (`key:`, quoted, or shorthand) nor calls `auditActor(`/`actorOfContext(`, and nothing calls `encodePayload(` or `wrapEnvelope(`. An event no action audits is not judged (a sign-in alert may carry the address), nor `session_id`/`client`. A fact declared in another package and a schema imported from another file are counted in the summary, not passed in silence |

## Who is working, and on what

A run is recorded whenever work is handed to an agent, so a person can always
see who is working. Its state is one file, `.board/runs/<id>/run.json` (schema
`turystack.run/1`), written only by these commands, whole or not at all.

```bash
turystack-proof status                # who works now, who waits, who finished, what is next
turystack-proof status --task T-14    # the same for one, with its questions
turystack-proof run-start --task T-14 --branch feature/cancel-order [--base <ref>] [--pr <url>]
turystack-proof run-start --title 'the button is blue' --branch fix/button   # no task: prints W-1
turystack-proof run-event --task T-14 --agent mason --kind start --doing 'adding cancelled_at' --files 'domains/sales/**'
turystack-proof run-event --task T-14 --agent mason --kind rung --rung test -- pnpm vitest run src/order.test.ts
turystack-proof run-event --task T-12 --agent framer --kind start --part backend --doing 'cancel an order'   # a delivery
turystack-proof run --task T-12 --part backend   # only that part's gates; its lead can then finish
turystack-proof run --task T-12,T-13 --part contract   # the gates once, a report for each task
turystack-proof run --task T-12 --part backend --dry-run   # lists its rungs and gates; runs and writes nothing
turystack-proof run-event --task T-48 --agent finisher --kind start --part T-48.4 --doing 'the order on the phone'   # one piece of several
turystack-proof run --task T-48 --part T-48.4   # reads only its places, into reports/T-48/4.json
turystack-proof run --task T-48 --part T-48.2,T-48.3,T-48.4   # the gates once, a report for each item
```

```text
━━━ 🏗  acme ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  Deliveries  ████░░░░░░░░░░░░░░░░  2 of 13
  🔵 4 working   🟡 0 wait for you   🔴 0 failed   ✅ 2 done

🔵 T-12  Cancelar um pedido pago                   ████░░░░░░  2/6 · talk · Pedidos
   ✅ T-12.1  O contrato              🔨 Framer        done · took 20m
   API  1/2
      ✅ T-12.2  Cancelar o pedido    🔨 Framer        done · took 41m
      🔵 T-12.5  Avisar quem comprou  🔨 Framer        the e-mail · for 12m
   console  0/1
      🔵 T-12.3  O pedido no console  🎨 Finisher      the cancel dialog · for 32m
   iPhone  0/1
      🔵 T-12.4  O pedido no celular  🎨 Finisher      the cancel sheet · for 9m
   🔒 T-12.6  E2E and proofs          🧪 Commissioner  3 pieces left

👷 Working now
   🎨 Finisher  W-1 the button is blue  painting the button · for 3m

⏳ Waiting
   🔧 Plumber  T-14  after Framer

🏁 Finished
   ✅ 🧱 Mason  T-14  passed · checks 2 · evidence 1 · took 9m

📋 Next
   ⚪ T-15  Extrato do mês    contract ready to start
   ⚪ T-13  Plano pela loja   contract ready to start · backend after T-12 code
   ⚪ T-16  Limpar rascunhos  after T-12
```

A section with no line is left out. `Deliveries` counts the tasks with `subtasks`,
without the superseded; `Next` lists the approved ones nobody started, eight at
most, first the ones whose contract may start. 🔵 at work · ✅ done · ⚪ open ·
🟡 waits for the person, or blocked · 🔒 the proof, while a piece is left ·
🔴 failed, or stopped at the third failure. `--task` adds each agent's part and
what the run decided.

The icons carry the state, so the panel reads the same pasted in a chat. Colour is
added only in a terminal, and never with `NO_COLOR`.

A small change, a task with no parts, is start, pass, review, close:

```bash
turystack-proof run-start --task T-14 --branch fix/order-total --base main
turystack-proof run-event --task T-14 --agent framer --kind start --doing 'the total of a paid order'
turystack-proof run-event --task T-14 --agent framer --kind rung --rung test -- pnpm vitest run src/order.test.ts
turystack-proof run-event --task T-14 --agent framer --kind evidence --evidence-kind test --ref src/order.test.ts
turystack-proof run-event --task T-14 --agent framer --kind finish
turystack-proof run-event --task T-14 --agent certifier --kind start --doing 'the closing review'
turystack-proof run-event --task T-14 --agent certifier --kind rung --rung structure -- turystack-proof structure
turystack-proof run-event --task T-14 --agent certifier --kind evidence --evidence-kind report --ref .board/reports/T-14/review.json
turystack-proof run-event --task T-14 --agent certifier --kind finish
turystack-proof run-event --task T-14 --agent foreman --kind close --pr <url>
```

`run-start` marks `n/a` who the impact gives no work, with the reason: `mason`
works on `data`; `framer` on rules, `operations` and `effects`; `plumber` and
`inspector` on `operations`, `effects` and `scheduled`; `surveyor` on
`operations` and `screens`; `finisher` and `commissioner` on `screens`. An impact
that says nothing decides nothing, `certifier` is never marked, and an impact that
grows during the work brings its agent back. Who the impact calls for and still
has nothing to do is `na`, with a reason.

An approved scope is one task, and its `subtasks` are the items of the work: the
contract, whole; the pieces of the code, `backend` and `frontend`, as many as the
work has; and the proof, `e2e`, last. `contract`, `frontend-draft` and `e2e` have
one item at most, the pieces are side by side in any order, and the impact says
which parts there are: `frontend-draft` only in `together`, and `e2e` when it has screens, operations, effects or a schedule.

```json
"subtasks": [
  { "id": "T-48.1", "part": "contract", "title": "O contrato", "status": "done", "startedAt": "…", "doneAt": "…" },
  { "id": "T-48.2", "part": "backend", "title": "Cancelar o pedido", "places": ["domains/sales", "apps/api/src/controllers/order"], "status": "doing", "startedAt": "…" },
  { "id": "T-48.3", "part": "frontend", "title": "O pedido no console", "places": ["apps/console"], "status": "open" },
  { "id": "T-48.4", "part": "frontend", "title": "O pedido no celular", "places": ["apps/store/ios"], "status": "open" },
  { "id": "T-48.5", "part": "e2e", "title": "E2E and proofs", "status": "open" }
]
```

`id` is the task and the place in the list, `title` is in the product's words, and
`places` are the folders only that piece writes while others are at work. The three
are owed when the part has several items; a part with one may leave them out, and is
then `{ "part": "backend", "status": "open" }`. A new piece goes after the others:
in the middle it would change their ids.

`--part` is the part's name when it has one item, and the item's id when it has
several. A piece waits for the contract, and for a piece at work in the same place;
the proof waits for every piece. A task in `dependsOn` never holds `contract` nor
`frontend-draft`; it holds `frontend` until its contract is `done`, `backend` until
all its code is, and `e2e` until the whole of it is.

An agent has one record per item, so two `finisher` work at once. A move names its
item with `--part` when the agent has several at work, and `--route-to` and
`--blocks` take an item's id in the place of an agent's name.

The lead's `start` and `finish` move the item on the board, and
`finish` asks for the green report of the item instead of rungs and evidence. An
item that starts again opens the ones built on it. `certifier` starts when every
item is `done`, and `close` needs it `passed`. An item's report,
`reports/T-48/backend.json` or `reports/T-48/2.json` for one of several, has its
own rungs alone, all of them `pass`, and only the structure findings in its files:
`typecheck` and `structure` for the contract and the draft, `test` with them for a
piece, and `e2e` for the proof alone, with the suites of the API and of the screens
that everything the work changed reaches. No E2E closes a piece.

The agents, by part: `architect` product, `mason` data, `framer` domain,
`plumber` routes and events, `inspector` security, `surveyor` contract,
`finisher` screens, `commissioner` e2e, `certifier` review; and `foreman`, the
session, which hands the work out. The backend goes in that order, `finisher`
beside it, then `commissioner` and `certifier`. On a task the `architect` is
already `n/a`, and so is, on a task with no parts, whoever its impact gives no
work (below). In work with no task only who is started is part of the run, and
it closes with no pull request. The base is the task's `designValidatedCommit`,
or `--base`: what committed work is measured from. Where HEAD left it is kept as
`base_sha`, so a deleted branch does not stop the run.

| `--kind` | What it records |
|---|---|
| `start --doing <text> [--part <part\|T-n.m>] [--files <glob>…] [--covers <name>…]` | the agent runs, doing that (one line, up to 100 characters), on its slice; `--covers` is `framer`'s, on a small change: it takes `mason`, `plumber` or `surveyor` and owes their proof; refused before its upstream is passed or n/a, or when the slice overlaps a running agent's |
| `rung --rung <name> -- <cmd…>` | runs the command (no shell, outside the lock) and records its exit; files the branch changed since the base, committed or not, outside every slice become `out_of_scope`. Refused, without running, when neither the base nor `base_sha` resolves |
| `evidence --evidence-kind test\|gate\|report\|capture --ref <file[:line]>` | what proves the work; a file inside the project |
| `finish` | `passed` only on this attempt's rungs and evidence: every latest exit 0, and what the part owes — `test` (`mason`, `framer`), `test` and a `capture` (`finisher`), `e2e` and `typecheck` (`plumber`), `e2e` (`surveyor`, where the real OpenAPI is compared with the contract, and `commissioner`), `structure` and a `report` (`architect`, `inspector`, `certifier`). Who helps on an item of a delivery owes only the rungs that prove the item |
| `fail --reason <r> --route-to <id\|T-n.m>` | back to the owner of the root cause, or to who leads that item; cycle + 1, every agent downstream back to pending; the third routed failure stops the run at `pending-hitl` |
| `resume --by <person> --reason <decision> --route-to <id>` | the only way out of `pending-hitl`; records the person named (it cannot prove who typed it) |
| `na --reason <r>` | the part does not apply; `--agent plumber surveyor` marks several with one reason, all or none |
| `block --reason <r>` | the part cannot go on |
| `question` · `answer` | a decision the docs does not make; only the agents, or the items, it `--blocks` stop |
| `gap --symbol <s> [--close]` · `scope --file <f> --decision accepted\|reverted` | a missing contract symbol; the decision on an out-of-scope file |
| `rebase --base <ref>` | `foreman` only: a new base, verified as a commit |
| `close` | `done` only with every agent passed or n/a, a PR, and no open question, gap or undecided file |

A run that names an agent the harness does not have, such as
`joiner`, is refused: delete the file and start the run again.

| Gate | Law | Reads |
|---|---|---|
| `run-consistent` | HRN-30, HRN-33, HRN-34, HRN-39 | every `runs/*/run.json` as it stands: the schema, the agents, a task on the board (or `W-n`, work with none), `passed` backed by this attempt's green rungs and owed evidence, a reason on `failed`/`blocked`/`n/a`, a cycle of 1…3 unless `pending-hitl`, a `done` run complete, the frozen contract, and a task done on the board whose run is done. It reads the state, not the history |

The laws are written in `turystack-harness` › `05-implementation.md`.

## What is open, before anything is run

`next` says what is waiting - what to build, what moved, what is held - from the
board, the docs and the reports rather than from memory. It reads files and nothing else, so it is free to run on every commit.
A harness project with no readable board exits 1 and says so; one whose docs is
still unfilled, or declares no id, with an empty board says it is not
written yet (exit 1) instead of "nothing open". Among the ones of a kind, a delivery
whose contract may start comes first.

```text
  ! SALES-AC-7  uncovered  declared in blueprint/content/domains/sales/order.mdx and no task names it
  ~ T-1         stale      SALES-AC-1 moved in the docs since the report proved it
  → T-2         ready      approved by ana · covers SALES-AC-3
  · T-3         waiting    its list has not been approved by a person
```

`stale` is the one that needs the other half. A report of a task, or one
emitted with `--covers SALES-AC-1,SALES-AC-2`, carries `task.specHash`: the digest of each decision's text
**as the runner read it from disk**, never as the payload declares it. A later
`next` compares that against the docs now, so a task whose decisions have not
moved produces no line at all - and one whose report recorded no digest is
`unproven` rather than quietly counted as fresh.

```bash
turystack-proof report --covers SALES-AC-1,SALES-AC-2 --out .
```

## Red that survives the session

`run --task T-4,T-5` runs the ladder once for tasks delivered together, writes
one report for each in `.board/reports/<task>/`, claiming the
ids the board says it covers, and records the outcome in `ledger.json`, beside
the board. Green clears the entry; red increments a count and names **the rung that
failed** - which the ladder already knows, so nothing has to guess it from a log.

After three failures a task enters a six-hour backoff and stops being offered by
`next`, with a line saying when it comes back. A task that fails three runs is
not a hard task; it is a task whose docs, cases or environment is wrong, and
offering it again forty minutes later teaches people to stop reading the list.

```text
  · T-1   waiting   3 failed run(s), last on structure — backing off until 2026-08-26T03:23:38Z
```

The file is committed on purpose: the point is that the history outlives the
session that produced it. Entries nothing has touched in 90 days are pruned on
every save, so it stays a file people open.

## The ladder before the ladder

Nothing here schedules itself, and nothing should be pointed at a real project
for the first time in anger. In order:

```bash
turystack-proof next                       # read the rows; do they describe reality?
turystack-proof run --dry-run --task T-4   # what would run, what would be written
turystack-proof run --task T-4             # one supervised task
turystack-proof next                       # it should have gone quiet, or said why not
```

The last step is the one that matters: a task that stays on the list after a
green run means the digests never landed, and finding that out on one task is
cheaper than finding it out on forty.

## What the report keeps

`emit` writes the six things the runner computes - `ladder`, `scope`,
`structure`, `provenance`, `schema` and the recomputed `verdict` - over whatever payload is
already there, and **keeps** the blocks it did not produce: `backend`,
`frontend`, `law`, `contractDelta`, `context`. The `task` block is merged key by
key, so a runner stamping `covers` and `specHash` does not erase the `id` and
`title` somebody else wrote.

The verdict is never carried across. It is recomputed over the merged object,
which is the only reading of `DLV-14` that survives a merge: a report that kept
a `verdict` key would keep a green it no longer earns. Pass `--no-merge` to
overwrite outright.

## A declared exception

A law has cases it did not foresee. The project names each one in the root
`package.json`, under `turystack`:

```json
{
  "exceptions": [
    {
      "gates": ["use-case-publishes"],
      "path": "domains/billing/src/use-cases/seller/take-seller-numbers",
      "reason": "A number sequence: nobody reacts to it."
    }
  ]
}
```

The path is one file or one folder. The gate's summary counts what the entry
kept, and the entry itself becomes a finding when it keeps nothing any more,
misses its reason, or names `secret-scan`, `no-storage-credential` or
`webhook-signature`, which accept none.

## What it is, and what it is not

| | |
|---|---|
| **This package** | runs the ladder, the `gate:*` checks, and emits the report |
| `@turystack/backend-config` / `-frontend-config` | ship the Biome config and the `grit:*` plugins |
| `turystack-proof-mode` | the skill that says when to run it and what must be proven |
| `turystack-harness` | the skill that says whether the project is ready to be coded in at all |

The `grit:*` rules do **not** live here: a GritQL plugin is loaded by Biome, and
a plugin path does not resolve through `extends` from `node_modules` — so the
`.grit` files ship with the config packages and the project declares them in its
own `biome.json`.

## Pending is not passing

A skill declares more `gate:` bindings than this runner implements. The
unimplemented ones are carried into the report as **`pending`**, never dropped
and never counted as green. A report that silently omits what it could not check
is a report claiming coverage it does not have.

## Documentation

**https://tury.dev/libs/proof-mode-gates**

## Development

```bash
pnpm install
pnpm typecheck
pnpm check
pnpm test
pnpm build
```

## License

[MIT](https://github.com/turystack/proof-mode-gates/blob/main/LICENSE) © Turystack
