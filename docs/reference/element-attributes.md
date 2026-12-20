---
title: Element Attributes
---

Each accessible object is an XML element whose tag is its role (spaces become underscores). The same values
are returned by `getAttribute`.

| Attribute | Source |
|--|--|
| `name` | accessible name |
| `role` | role name derived from the role id |
| `description` | accessible description |
| `accessibility-id` | `AccessibleId` (empty if the toolkit has none); also `id` in `getAttribute` |
| `enabled`, `showing`, `visible`, `focused`, `selected`, `checked`, `editable` | `true`/`false` from the AT-SPI state set; `enabled` is true for the `enabled` or the `sensitive` state |
| `states` | space-separated names of all states, e.g. `enabled sensitive showing visible` |
| `interfaces` | space-separated AT-SPI interfaces, e.g. `Accessible Action Component` |

`getAttribute` additionally supports `text` (objects with the `Text` interface) and `value` (objects with
the `Value` interface), and returns `'true'` for any state name that is set. A state that is not set reads `'false'` for
the attributes above and `null` for other names (such as `checkable`).

To test a state that is not exposed as an attribute, match it in `states`:

```xpath
//*[contains(concat(' ', @states, ' '), ' checkable ')]
```

## Element rect

`getElementRect` returns the extents relative to the application window. AT-SPI has no usable global
coordinates under Wayland.

## Active element

`getActiveElement` returns the element with the `focused` state in the [scope of lookups](../guides/windows.md#scope-of-lookups):
the whole application until `switchToWindow`, then the current window (or the whole application with
`appium:searchAllWindows`). When a container and its descendant are both focused, the descendant is returned;
a table cell counts only when its table is focused too, since Qt marks the current cell of a view as focused even when
the focus is elsewhere. If several elements remain, the first one in the active window is returned. It fails with
`no such element` if nothing is focused.

Toolkits report `focused` only for the window that the compositor has activated, so a window that no one has focused
(such as a freshly started headless session) has no active element. Each call reads the whole tree of the scope, like an
XPath lookup.
