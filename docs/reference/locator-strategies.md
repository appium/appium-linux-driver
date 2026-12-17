---
title: Locator Strategies
---

`xpath` is evaluated against the XML form of the accessibility tree (see
[Element Attributes](./element-attributes.md)), which needs the whole tree. All other strategies are matched while the
tree is read: they only read the properties they look at, skip the branches that cannot match, and `findElement` stops
at the first match. Every lookup reads a fresh snapshot of the tree, and honours the implicit wait timeout.

| Strategy | Matches | Example |
|--|--|--|
| `id` | `accessibility-id` attribute | `calc_7_button` |
| `accessibility id` | `accessibility-id` attribute, else the accessible name | `calc_7_button`, `Seven` |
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

Steps separated by `/`. A step is a role name or `*`, followed by predicates in backticks (the same syntax as above)
and at most one index. The first step is looked up among the children of the search root; a `**` step before it
searches at any depth.

| Chain | Matches |
|--|--|
| `frame/panel/button` | buttons directly in a panel directly in a frame |
| `**/button` | every button |
| `**/button[`name == "7"`]` | buttons named 7 |
| `**/panel/button[2]` | the second button of each panel |
| `**/panel/button[-1]` | the last button of each panel |

The index counts the matches of one parent: `**/button[2]` is the second of all buttons below the search root, not of
each panel. Role names with spaces are written as they are (`menu item`) or with an underscore (`menu_item`).
