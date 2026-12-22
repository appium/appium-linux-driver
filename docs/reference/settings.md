---
title: Settings
---

Settings are changed during a session with `driver.updateSettings()` and read with `driver.getSettings()`. They
last until the session ends. To learn more, refer to the
[Appium documentation](https://appium.io/docs/en/latest/guides/settings/).

### elementsCacheOverflowPolicy

| Name | Type | Default |
| -- | -- | -- |
| `elementsCacheOverflowPolicy` | `'throw'` \| `'truncate'` | `'throw'` |

The driver remembers up to 10,000 elements per session. What a find that has more matches does:

- `throw`: fails with `invalid argument`, naming the number of matches, the limit and this setting.
- `truncate`: logs a warning and returns the first matches that fit.

Other values are rejected with `invalid argument`.
