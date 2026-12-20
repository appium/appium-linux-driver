---
title: Accessibility Setup
---

An app is only visible to the driver if its toolkit publishes an accessibility tree. The driver prepares
the environment of apps it launches; apps that it only attaches to must have been started with the same
settings.

The driver sets the bus-level flag `org.a11y.Status.IsEnabled` at session start if it is off, and does not reset it
afterwards: it stays on in the settings of the user. For launched apps it sets these variables, which
`appium:environment` can override:

| Variable | Toolkit |
|--|--|
| `GTK_A11Y=atspi` | GTK 4 |
| `QT_ACCESSIBILITY=1`, `QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1` | Qt |
| `ACCESSIBILITY_ENABLED=1` | misc. |

## Electron and Chromium

Chromium publishes the web content only when **both** the bus-level flag is set and the process was started
with `--force-renderer-accessibility`. The driver handles the flag, but the command line is yours:

```json
{
  "appium:appPath": "/opt/MyApp/myapp",
  "appium:arguments": ["--force-renderer-accessibility"]
}
```

Without it, the app shows up with a window but no content. This cannot be fixed for an already running
app or one that is started through a wrapper script.

## Qt

Qt starts its bridge only if the accessibility flag was already set when the app started, which is why
the driver sets it before launching.
