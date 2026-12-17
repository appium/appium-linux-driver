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
