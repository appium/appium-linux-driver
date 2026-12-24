---
title: Locator Strategies
---

`xpath` is evaluated against the XML form of the accessibility tree (see
[Element Attributes](./element-attributes.md)), which needs the whole tree. All other strategies are matched while the
tree is read: they only read the properties they look at, and `findElement` can stop at the first match. Every lookup reads a fresh snapshot of the tree, and honours the implicit wait timeout.

See [Locator Performance](../guides/locator-performance.md) for how the strategies compare in speed.

| Strategy | Matches | Example |
|--|--|--|
| `id` | `accessibility-id` attribute | `calc_7_button` |
| `accessibility id` | `accessibility-id` attribute; the accessible name of elements that have no id | `calc_7_button`, `Seven` |
| `name` | accessible name | `7` |
| `class name` | role name | `button`, `text`, `frame` |
| `xpath` | any XPath 2.0+ expression (XPath 3.1 is supported) | `//button[@name="7"][@showing="true"]` |
| `-linux predicate string` | a [predicate](predicate-and-class-chain.md#predicate-string) over the element properties | `role == 'button' AND name BEGINSWITH 'Sub'` |
| `-linux class chain` | a [chain](predicate-and-class-chain.md#class-chain) of role names with predicates and indexes | ``**/frame/panel[`name == "Main"`][2]/button`` |

!!! info "Role names"

    Role names are derived from the numeric AT-SPI role, so a button is `button` in GTK and Qt alike
    (Qt sends `push button` itself). The `class name` locator and class chains also accept the legacy `push button`
    spelling. Roles with spaces are written with underscores in XPath (`//toggle_button`) and with spaces in
    predicates (`role == 'toggle button'`).

!!! warning "Accessible ids differ by toolkit"

    GTK 4 reports the widget's buildable id (`calc_7_button`). Qt reports the object-name path
    (`QApplication.MainWindow#1.KCalculator.pb7`). Names are often more portable, and Qt names may be
    spelled out (`Seven`).

## Errors

A locator that cannot be used (an unknown strategy, a malformed predicate or class chain, an XPath that fails to
evaluate) fails at once with the W3C `invalid selector` error, without waiting for the
implicit timeout. The message names the strategy and the selector and says what is wrong, with the offset of the
offending character where it can tell. A well-formed locator that matches nothing fails with `no such element`. After the
selected window closed, lookups fail with `no such window` until `switchToWindow`; from an element that is gone, with
`stale element reference`.

An XPath result may hold items other than elements, as with `count(//*)` or `//@name`. They are skipped, so such an
expression matches nothing. The debug log says how many values that are not nodes were skipped.

## Limits

- A lookup and the page source read at most 50,000 elements; elements beyond that are not seen, and only a debug message
  says so.
- XPath expressions are parsed and evaluated in a child process, one per session, which ends after a minute without use.
  An evaluation that takes longer than 10 seconds or needs more than 512 MB of memory, the elements included, is stopped
  and fails with `invalid selector`. The limits do not cover reading the tree.
- Regular expressions of `MATCHES` run inside the Appium server and are not time-limited, so they are as trusted as the
  client that sends them.
