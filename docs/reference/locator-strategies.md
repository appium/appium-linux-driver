---
title: Locator Strategies
---

`xpath` is evaluated against the XML form of the accessibility tree (see
[Element Attributes](./element-attributes.md)), which needs the whole tree. All other strategies are matched while the
tree is read: they only read the properties they look at, skip the branches that cannot match, and `findElement` stops
at the first match. Every lookup reads a fresh snapshot of the tree, and honours the implicit wait timeout.

See [Locator Performance](../guides/locator-performance.md) for how the strategies compare in speed.

| Strategy | Matches | Example |
|--|--|--|
| `id` | `accessibility-id` attribute | `calc_7_button` |
| `accessibility id` | `accessibility-id` attribute; the accessible name of elements that have no id | `calc_7_button`, `Seven` |
| `name` | accessible name | `7` |
| `class name` | role name | `button`, `text`, `frame` |
| `xpath` | any XPath 2.0+ expression (XPath 3.1 is supported) | `//button[@name="7"][@showing="true"]` |
| `-linux predicate string` | a [predicate](#predicate-string) over the element properties | `role == 'button' AND name BEGINSWITH 'Sub'` |
| `-linux class chain` | a [chain](#class-chain) of role names with predicates and indexes | `**/frame/panel[`name == "Main"`][2]/button` |

!!! info "Role names"

    Role names are derived from the numeric AT-SPI role, so a button is `button` in GTK and Qt alike
    (Qt sends `push button` itself). The `class name` locator also accepts the legacy `push button` spelling.
    In XPath, roles with spaces use underscores: `//toggle_button`.

!!! warning "Accessible ids differ by toolkit"

    GTK 4 reports the widget's buildable id (`calc_7_button`). Qt reports the object-name path
    (`QApplication.MainWindow#1.KCalculator.pb7`). Names are often more portable, and Qt names may be
    spelled out (`Seven`).

## Predicate string

A subset of the NSPredicate syntax of XCUITest. Properties are the attributes of the
[page source](./element-attributes.md):

| Property | Type |
|--|--|
| `role`, `name`, `description`, `accessibility-id` | text |
| `enabled`, `showing`, `visible`, `focused`, `selected`, `checked`, `editable` | `TRUE` / `FALSE` |
| `states`, `interfaces` | lists; only `CONTAINS` |

Text operators are `==` (or `=`), `!=`, `CONTAINS`, `BEGINSWITH`, `ENDSWITH`, `LIKE` (`*` and `?` wildcards),
`MATCHES` (a regular expression for the whole value) and `IN {'a', 'b'}`. Each accepts the modifiers `[c]`
(case-insensitive) and `[d]` (diacritic-insensitive), e.g. `name CONTAINS[cd] 'resume'`. Combine with `AND`, `OR`,
`NOT` and parentheses. Quote text with `'` or `"`, and escape quotes with a backslash.

```text
role == 'button' AND enabled == TRUE AND name MATCHES '[0-9]'
states CONTAINS 'checked' OR interfaces CONTAINS 'Action'
```

The application itself can match too, as with `//*` in XPath. A `role == '...'` comparison lets the search skip
reading the other properties of every element with a different role.

## Class chain

The syntax of the [class chain of the Mac2 driver](https://github.com/appium/appium-mac2-driver/blob/master/docs/guides/class-chain.md),
with role names instead of element types. Steps are separated by `/`. A step is a role name or `*`, followed by
predicates in backticks (the [predicate string](#predicate-string) syntax) and at most one position. The first step
is looked up among the children of the search root, which cannot match itself; a `**` step before a step lets it
match at any depth. A backtick inside a predicate is written twice (` `` `), as in Mac2.

| Chain | Matches |
|--|--|
| `frame/panel/button` | buttons directly in a panel directly in a frame |
| `**/button` | every button |
| ``**/button[`name == "7"`]`` | buttons named 7 |
| `**/panel/button[2]` | the second of all buttons that are directly in a panel |
| `**/panel/button[-1]` | the last of them |

Like in Mac2, a position counts among *all* matches of its step, not per parent: `**/panel/button[2]` is
`(//panel/button)[2]` in XPath. A position in the middle of the chain narrows it down to that one element.
Role names with spaces are written as they are (`menu item`) or with an underscore (`menu_item`).

### Axis indicators

An indicator in front of the role name selects other elements than the children:

| Indicator | Selects | XPath |
|--|--|--|
| none / `**/` | children / descendants | `child::` / `descendant::` |
| `..` | the parent (no role name, no position; predicates are fine) | `parent::*` |
| `^` | ancestors | `ancestor::` |
| `>` | following siblings | `following-sibling::` |
| `<` | preceding siblings | `preceding-sibling::` |
| `~` | all siblings | both of the above |

An indicator may follow any step except `**/`, and may start the chain, where it is relative to the element that the
lookup started from. Positions follow the axis: they count from the nearest element for `^` and `<`, in document
order for `>` and `~`, and from the opposite end when negative. Results are always returned in document order.

| Chain | XPath |
|--|--|
| ``**/button[`name == "7"`]/..`` | `//button[@name="7"]/..` |
| ``**/button[`name == "7"`]/^frame`` | `//button[@name="7"]/ancestor::frame` |
| ``**/button[`name == "7"`]/>button[1]`` | `//button[@name="7"]/following-sibling::button[1]` |

!!! note "Differences from Mac2"

    - Lookups from an element never leave that element: its parent, ancestors and siblings are not reachable, so an
      axis indicator at the start of a chain finds nothing. The element itself, or the application root of a
      lookup in the whole application, is never a result.
    - The `[$predicate$]` form (a descendant satisfies the predicate) is not supported, and says so.

## Errors

A locator that cannot be used (an unknown strategy, a malformed predicate or class chain, an XPath that fails to
evaluate or does not select elements) fails with the W3C `invalid selector` error right away, without waiting for the
implicit timeout. The message names the strategy and the selector, says what is wrong and, where it can tell, the
offset of the offending character (counted from 0):

```text
Invalid '-linux predicate string' locator 'colour == 'red'': Unknown property 'colour'; use one of: role, name, ... (at position 0)
```

A well-formed locator that matches nothing fails with `no such element`.

## Limits

- A lookup reads at most 50,000 elements, like the page source; a warning in the server log says when it stopped.
- Parentheses and `NOT` in a predicate may nest 50 levels deep.
- Regular expressions of `MATCHES` and XPath expressions run inside the Appium server and are not time-limited, so
  they are as trusted as the client that sends them.
