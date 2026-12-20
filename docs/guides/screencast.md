---
title: Screen stream
---

[`linux: startMediaStream`](../reference/execute-methods.md#linux-startmediastream) streams the screen live to the client
as JPEG pictures in [BiDi](https://w3c.github.io/webdriver-bidi/) events. The events are those of the
`appium:mediaStream` module of the Android drivers, so a client that reads one reads the other. There is no H.264 video
and no audio yet.

The session needs the `webSocketUrl: true` capability. To receive the pictures:

1. Open the BiDi connection that `webSocketUrl` of the session capabilities gives.
2. Send `session.subscribe` for `appium:mediaStream`, with no `contexts`: the units have no context, so a subscription
   for one context gets none.
3. Call `linux: startMediaStream`. Stop with `linux: stopMediaStream`, or with the end of the session.

| Event | Parameters |
| -- | -- |
| `appium:mediaStream.started` | The result of `linux: startMediaStream`: `streamId`, `kind`, `tracks`, `codec`, `event`, `capture`, `width`, `height` |
| `appium:mediaStream.units` | `streamId`, `units` (each `{track: "jpeg", seq, ts, key: true, data}`; `data` is the base64 of the JPEG, `ts` the microseconds since the start) and `dropped` |
| `appium:mediaStream.formatChanged` | `streamId`, `width`, `height`: with the first picture, and whenever the size changes |
| `appium:mediaStream.ended` | `streamId` and the `reason`: `stopped`, `session ended`, the reason that the compositor or the streamer gave, or `error: ...` |

## How the pictures are made

The driver takes the first way that works in the session; `capture` in the result tells which.

- **`pipewire`**: the compositor makes a PipeWire stream of the screen and the **streamer** (`appium-linux-streamer`,
  separate from the helper) encodes it. A screen that does not change costs nothing. Works on KDE and GNOME.
- **`screenshots`**: the helper takes one [screenshot](screenshots.md) after another, at most `fps` a second. It works
  wherever screenshots do, and is the fallback when the streamer is missing or cannot stream. It costs more, since each
  picture is a new render of the screen.

The stream through PipeWire needs:

- **The streamer.** The npm package ships it prebuilt, and it loads `libpipewire-0.3.so.0`. To build it, install the
  development files of PipeWire 0.3.65 or newer and libclang (`libpipewire-0.3-dev` and `libclang-dev` on Debian and
  Ubuntu, `pipewire-devel` and `clang-devel` on the RHEL family) and run `npm run build:streamer`.
  `APPIUM_LINUX_STREAMER` names a streamer of your own.
- **PipeWire and a session manager** (WirePlumber) in the session. A desktop session has both; a
  [headless session](headless-sessions.md) has to start them.
- **On KDE**, up to KWin 6.7, the desktop file of the streamer, which `appium driver run linux configure-kde-session`
  writes (see [Compositor Setup](compositor-setup.md#kde-desktop-file)). KWin has to render to an image, so a session
  without a GPU or a software renderer cannot be streamed.
- **On GNOME**, nothing.

`appium driver doctor linux` tells whether the streamer runs and which compositor it can stream.

## Options

`fps` is 15 by default and at most 60. `quality` sets the JPEG quality, and `scale` shrinks the pictures, which saves
bandwidth but not the work of the compositor. `displayId` streams one display instead of the whole screen. See
[`linux: startMediaStream`](../reference/execute-methods.md#linux-startmediastream).

## What is sent

- A picture that equals the last one is not sent again, except once per `idleHeartbeatMs` and to the first client that
  subscribes, so a screen that does not change costs no bandwidth.
- The units are droppable: a client that reads too slowly skips pictures. `dropped` counts them on a best-effort basis,
  and can come with a later unit or never, so use the gaps of `seq` to find the missing pictures.
- The stream ends with the session, when the compositor closes it, or, for `screenshots`, after five failed pictures in a row. Only one
  stream runs per session. It works in a web view context and on a [forwarded BiDi connection](hybrid.md#bidi) too.
