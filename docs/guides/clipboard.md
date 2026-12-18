---
title: Clipboard
---

`linux: setClipboard` and `linux: getClipboard` set and read the text of the clipboard of the session, with the same
parameters as the `macos:` methods of the Mac2 driver (see [execute methods](../reference/execute-methods.md#linux-setclipboard)).
The content is base64 of UTF-8 text. Only the regular clipboard is used, not the primary selection of the mouse.

```python
driver.execute_script('linux: setClipboard', {'content': base64.b64encode('héllo'.encode()).decode()})
text = base64.b64decode(driver.execute_script('linux: getClipboard', {})).decode()
```

- The text stays on the clipboard after the command, until another program takes over, and any program of the session can
  paste it. On KDE it is served by the native helper, so it is gone when the session ends and the helper stops (the
  helper starts on demand and runs until the session is deleted).
- A text is at most 1 MiB and has no NUL character. A clipboard that holds a longer text fails to read with
  `unknown error`; one that holds no text (an image, for example) reads as an empty string.
- Only these text types count as text, on both compositors: `text/plain;charset=utf-8`, `UTF8_STRING`, `text/plain`
  and `STRING`. A clipboard that offers HTML or a file list (`text/uri-list`) but none of them reads as empty.
- `image` and `url` are content types of other drivers that are not supported yet; they fail with
  `unsupported operation`, and any other type with `invalid argument`.
- Reading asks the program that owns the clipboard, which hands it over only when it runs and answers. A program that is
  stuck makes the command fail with `unknown error`, after 20 seconds on KDE and 8 on GNOME.

How the helper reaches the clipboard differs by compositor, since a Wayland client may read it only while it has the
focus, unless the compositor lets it do so:

- **KDE (KWin)** through the data-control protocol (`ext-data-control-v1` since KWin 6.4, `wlr-data-control-v1` in 6.0
  to 6.3), which KWin offers to every program (from KWin 6.8 on not to sandboxed ones). No setup is needed.
- **GNOME (Mutter)** has no such protocol, so the clipboard goes through the [extension of the driver](windows.md#gnome-shell-extension),
  which reads and sets it inside GNOME Shell. An extension that was installed before the clipboard was added does not
  have the methods: install it again and restart the shell, or the command fails with `unsupported operation` and says so.

The clipboard needs the [native helper](../getting-started/index.md) in a version that has it (protocol 7).
