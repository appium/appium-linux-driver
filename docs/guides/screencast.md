---
title: Screen stream
---

[`linux: startMediaStream`](../reference/execute-methods.md#linux-startmediastream) shows the screen live: it takes
pictures of it and sends them to the client as [BiDi](https://w3c.github.io/webdriver-bidi/) events. The events and
their payloads are those of the `appium:mediaStream` module of the Android drivers, so a client that reads one reads the
other, with the JPEG track only: there is no H.264 video and no audio.

The session needs the `webSocketUrl: true` capability. To receive the pictures:

1. Open the BiDi connection that `webSocketUrl` of the session capabilities gives.
2. Send `session.subscribe` for `appium:mediaStream`.
3. Call `linux: startMediaStream`. Stop with `linux: stopMediaStream`, or with the end of the session.

| Event | Parameters |
| -- | -- |
| `appium:mediaStream.started` | The result of `linux: startMediaStream`: `streamId`, `kind`, `tracks`, `codec`, `event`, `width`, `height` |
| `appium:mediaStream.units` | `streamId`, `units` (each `{track: "jpeg", seq, ts, key: true, data}`, `data` being the base64 of the JPEG, `ts` the microseconds since the start), and `dropped`, an advisory count of the units that the client missed: it can come with a later unit, and be split across several (use the gaps of `seq` to find the missing units) |
| `appium:mediaStream.formatChanged` | `streamId`, `width`, `height`: with the first picture, as the Android drivers do, and whenever the size changes (a rotated or resized screen) |
| `appium:mediaStream.ended` | `streamId` and the `reason`: `stopped`, `session ended`, or `error: ...` if the screen could no longer be taken |

## How the pictures are taken

The driver asks the native helper for one JPEG after another, at most `fps` per second, through the same channel as the
[screenshots](screenshots.md): the extension on GNOME, the screenshot service of KWin on KDE. On KDE the pictures are made from the raw image that KWin gives, and on GNOME from the PNG that the extension gives, which the helper has to decode first: the extension has no other way to hand the screen over. It takes none while no
client is subscribed. A picture that equals the last one that was sent is not sent again, except once per
`idleHeartbeatMs` and to the first client that subscribes (Appium tells the driver the contexts that are subscribed for, not the clients, so a client that comes later waits for the next change or heartbeat), so a screen that does not change costs no bandwidth. It does cost the capture: the helper takes, encodes and hands over each picture before the driver can tell that it is the same, so lower `fps` or `scale` for a long stream of a screen that rarely changes.
The units are droppable: a client that reads too slowly skips pictures, and learns it from `dropped`. `dropped` is best effort: Appium reports the skipped units while it handles a later one, so the count can come with a later unit, or never if the skipped ones were the last. The `seq` of the units shows every gap. While Appium skips the units the loop is at least four times slower (also if a picture takes longer than four intervals), and sends an unchanged picture once per second, as the last one may be one that was skipped and Appium finds out that the client reads again only from a unit that it is offered.

A larger `fps` than 60 is lowered to 60, as on the Android drivers, but the default is 5, not 60, as every picture costs a capture. The helper takes the pictures on a thread of its own, so the other commands (input, windows, the clipboard) are answered while a picture is taken; it rests for at least a fifth of the time after each picture. The compositor is still busy while it takes a picture: on a 4K screen in a virtual machine a picture took about 120 ms, which is the lowest the pictures can be spaced. Only one picture is taken at a time.

The picture is the screen, or the display of `displayId`; `scale` shrinks it, `quality` sets the JPEG quality. The frame
rate that is reached depends on the compositor and on the size of the screen. The driver takes a picture, waits for it, and
only then plans the next, so a slow compositor lowers the frame rate and does not pile pictures up.

The units have no context, so they reach the clients that subscribed for all contexts, which is what a subscription without `contexts` is; a subscription for one context gets none, and does not make the driver take pictures.

The stream ends with the session, and by itself if five pictures in a row fail. Only one stream runs per session. The
stream works in a web view context too, and on a [forwarded BiDi connection](hybrid.md#bidi).
