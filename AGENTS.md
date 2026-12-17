# Agent guide

## Architecture

`architecture/*.c4` is the source of truth for the component boundaries of `lib/`. CI runs
`npm run arch:check` ([`@appium/archward`](https://www.npmjs.com/package/@appium/archward)).

- Before adding or moving code, find the owning component (`metadata.paths`) and respect its
  allowed dependencies. New files must be covered by a component's `paths`.
- Fix a failing check by changing the code. Do not add edges to the model or entries to
  `baseline.json` to make it pass, unless the new dependency is intended; then update the `.c4`
  files in the same change and explain why in the PR description.
- Remove `baseline.json` entries when you fix the violation they cover
  (`npm run arch:baseline` rewrites the baseline).
- Keep component descriptions and the paths they own in sync with the code.
- Runtime import cycles are not tolerated. The only tolerated type-only cycles are the baselined two-file
  mixin cycles with `lib/driver.ts` (a command module types `this` as the driver class that attaches it); each
  carries a `reason`. A new command module adds such an entry: run `npm run arch:baseline` and give it that
  `reason`. A longer cycle is a bug: a helper that other modules import must not import the driver.
- Other components import `lib/atspi` and `lib/utils` through their `index.ts` barrel only; files inside a
  component import their siblings directly, never the barrel (that would create a cycle).
- Preview the diagrams with `npx likec4 start architecture`.

## Code style

- Function and method names start with a verb (`getRefKey`, `buildXPath`, `isGoneError`), also in tests and helpers.
  Names that Appium dictates (`elementDisplayed`, `findElOrEls`) are the exception.
- A domain (`lib/atspi`, `lib/locators`) is used through its `index.ts` only, which exports what other domains need and
  nothing else (lint enforces it). Reading the tree, building the XML document or running a query stay inside the
  domain; callers hold an `AtspiSession` and opaque `ObjectRef`s, and ask it for results (`prepareLookup`, `readPageSource`,
  `readElementAttribute`); the D-Bus transport and the contents of a reference are never visible to them.
- In a module, exported members come first and private helpers after them, never in between.
