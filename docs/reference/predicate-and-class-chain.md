---
title: Predicate String and Class Chain
---

The syntax of the two `-linux` [locator strategies](locator-strategies.md), which follow the iOS and macOS drivers.

## Predicate string

A subset of the NSPredicate syntax of XCUITest. Properties are the attributes of the
[page source](./element-attributes.md):

| Property | Type |
|--|--|
| `role`, `name`, `description`, `accessibility-id` | text |
| `enabled`, `showing`, `visible`, `focused`, `selected`, `checked`, `editable` | `TRUE` / `FALSE` |
| `states`, `interfaces` | lists; only `CONTAINS` |

Text operators are `==` (or `=`), `!=`, `CONTAINS`, `BEGINSWITH`, `ENDSWITH`, `LIKE` (`*` and `?` wildcards),
`MATCHES` (a JavaScript regular expression for the whole value) and `IN {'a', 'b'}`. Each accepts the modifiers `[c]`
(case-insensitive) and `[d]` (diacritic-insensitive; no effect on `MATCHES`), e.g. `name CONTAINS[cd] 'resume'`.
Combine with `AND`, `OR`, `NOT` and parentheses. Quote text with `'` or `"`, and escape quotes with a backslash. The
left side of a comparison is a property and the right side a literal. `role` has the role name with spaces
(`toggle button`).

```text
role == 'button' AND enabled == TRUE AND name MATCHES '[0-9]'
states CONTAINS 'checked' OR interfaces CONTAINS 'Action'
```

The application itself can match too, as with `//*` in XPath. A `role == '...'` comparison lets the search skip
reading the other properties of every element with a different role.

## Class chain

The syntax of the [class chain of the Mac2 driver](https://github.com/appium/appium-mac2-driver/blob/master/docs/guides/class-chain.md),
with role names instead of element types. Steps are separated by `/`. A step is a role name or `*`, followed by
predicates in backticks (the [predicate string](#predicate-string) syntax) and at most one position, which comes after the
predicates. The first step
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
order for `>` and `~`, and from the opposite end when negative. Results are always returned in document order. A position counts across the matches of all the context elements, so
`>button[1]` is `following-sibling::button[1]` only when one element is the context.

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
