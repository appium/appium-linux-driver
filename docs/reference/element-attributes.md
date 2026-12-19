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
| `enabled`, `showing`, `visible`, `focused`, `selected`, `checked`, `editable` | `true`/`false` from the AT-SPI state set |
| `states` | space-separated names of all states, e.g. `enabled sensitive showing visible` |
| `interfaces` | space-separated AT-SPI interfaces, e.g. `Accessible Action Component` |

`getAttribute` additionally supports `text` (objects with the `Text` interface) and `value` (objects with
the `Value` interface), and returns `'true'` for any state name that is set.

To test a state that is not exposed as an attribute, match it in `states`:

```xpath
//*[contains(concat(' ', @states, ' '), ' checkable ')]
```

## Element rect

`getElementRect` returns the extents relative to the application window. AT-SPI has no usable global
coordinates under Wayland.

## Active element

`getActiveElement` returns the element with the `focused` state in the current window, or in the whole application
when `appium:searchAllWindows` is set. Only the innermost focused elements count: when a container and its
descendant are both focused, the descendant is returned. A table cell counts only when its table is focused too,
because Qt marks the current cell of a view as focused even when the focus is in another widget. If several elements
remain, the first one in the active window is returned, else the first one in document order. It fails with
`no such element` if nothing is focused.

Toolkits report `focused` only for the window that the compositor has activated, so a window of a session that no
one has focused (for instance a freshly started headless session) has no active element, even after `grabFocus`.
Each call reads the accessibility tree of the scope, like a lookup with XPath.
