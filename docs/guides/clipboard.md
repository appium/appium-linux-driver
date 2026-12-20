---
title: Clipboard
---

`linux: setClipboard` and `linux: getClipboard` set and read the text of the clipboard of the session (see
[execute methods](../reference/execute-methods.md#linux-setclipboard)). The content is base64 of UTF-8 text. Only the
regular clipboard is used, not the primary selection.

```python
driver.execute_script('linux: setClipboard', {'content': base64.b64encode('héllo'.encode()).decode()})
text = base64.b64decode(driver.execute_script('linux: getClipboard', {})).decode()
```

The commands need the [native helper](../getting-started/index.md#native-helper), which reaches the clipboard through:

- **KDE (KWin)** the data-control protocol, which KWin offers to every program. No setup is needed.
- **GNOME (Mutter)** the [driver's extension](compositor-setup.md#gnome-shell-extension), since Mutter has no such
  protocol. After an upgrade of the driver, run the extension script again and log in again.

## Behavior

- The text stays on the clipboard until another program takes over, and any program of the session can paste it. On KDE
  the helper serves it, so it is gone when the helper stops (it runs until the session is deleted).
- A text is at most 1 MiB and has no NUL character; base64 or UTF-8 that is invalid fails with `invalid argument`. A longer text fails to read with `unknown error`.
- Only the types `text/plain;charset=utf-8`, `UTF8_STRING`, `text/plain` and `STRING` count as text. A clipboard that
  holds anything else (an image, HTML, a file list) reads as an empty string.
- Reading asks the program that owns the clipboard. One that is stuck makes the command fail with `unknown error` after
  8 seconds.
