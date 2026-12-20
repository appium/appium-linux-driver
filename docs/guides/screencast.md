---
title: Screen stream
---

[`linux: startMediaStream`](../reference/execute-methods.md#linux-startmediastream) shows the screen live and sends it to
the client as [BiDi](https://w3c.github.io/webdriver-bidi/) events. The events and their payloads are those of the
`appium:mediaStream` module of the Android drivers, so a client that reads one reads the other. The pictures are JPEG
(the `jpeg` track); there is no H.264 video and no audio yet, see [What is not there](#what-is-not-there).

The session needs the `webSocketUrl: true` capability. To receive the pictures:

1. Open the BiDi connection that `webSocketUrl` of the session capabilities gives.
2. Send `session.subscribe` for `appium:mediaStream`.
3. Call `linux: startMediaStream`. Stop with `linux: stopMediaStream`, or with the end of the session.

| Event | Parameters |
| -- | -- |
| `appium:mediaStream.started` | The result of `linux: startMediaStream`: `streamId`, `kind`, `tracks`, `codec`, `event`, `capture` (`pipewire` or `screenshots`, see below), `width`, `height` |
| `appium:mediaStream.units` | `streamId`, `units` (each `{track: "jpeg", seq, ts, key: true, data}`, `data` being the base64 of the JPEG, `ts` the microseconds since the start), and `dropped`, an advisory count of the units that the client missed: it can come with a later unit, and be split across several (use the gaps of `seq` to find the missing units) |
| `appium:mediaStream.formatChanged` | `streamId`, `width`, `height`: with the first picture, as the Android drivers do, and whenever the size changes (a rotated or resized screen) |
| `appium:mediaStream.ended` | `streamId` and the `reason`: `stopped`, `session ended`, the reason that the compositor or the streamer gave, or `error: ...` if the screen could no longer be taken |

## How the pictures are made

There are two ways, and the driver takes the first that works in the session. The `capture` of the result and of the
`started` event tells which one it is.

**The stream of the compositor (`pipewire`).** The compositor makes a PipeWire stream of the screen, and the
**streamer** (`appium-linux-streamer`, a program of the driver that is separate from the helper) encodes its pictures. The
compositor sends a picture when the screen changes, so a screen that does not change costs nothing, and a stream that
nobody receives is paused. It works on KDE (KWin) and on GNOME (Mutter).

**Screenshots (`screenshots`).** The helper takes a screenshot after another, as fast as the compositor allows and at
most `fps` a second, through the same channel as the [screenshots](screenshots.md), and only while somebody receives
them. It works wherever screenshots do, and is what the stream falls back to if the streamer is missing or cannot
stream in the session. It costs more: each picture is a new render of the screen by the compositor.

### What the stream of the compositor needs

* **The streamer.** The npm package ships it prebuilt, next to the helper, for `linux-x64` and `linux-arm64`. It loads
  `libpipewire-0.3.so.0`, which every desktop with PipeWire has; without it the streamer does not start, and the screen is
  streamed as screenshots. To build it, install the development files of PipeWire 0.3.65 or newer (so not those of Ubuntu 22.04) and libclang
  (`libpipewire-0.3-dev` and `libclang-dev` on Debian and Ubuntu, `pipewire-devel` and `clang-devel` on the RHEL family) and run
  `npm run build:streamer`. `APPIUM_LINUX_STREAMER` names a streamer of your own.
* **PipeWire running in the session,** with a session manager (WirePlumber) that links its streams. A desktop session
  has both. A [headless session](headless-sessions.md) has to start them.
* **On KDE, a permission.** Up to KWin 6.7, KWin offers its screen cast interface only to a program whose desktop file
  lists it, as it does for input and screenshots. `appium driver run linux configure-kde-session` writes the file of the streamer next to
  that of the helper (and `-- --restore` removes both); without it, or without a permission, the stream falls back to
  screenshots. KWin has to render to an image, which needs an OpenGL context: a session without a GPU or a software
  renderer cannot be streamed.
* **On GNOME, nothing:** Mutter lets any program of the session make a screen cast.

`appium driver doctor linux` tells whether the streamer runs and which compositor it can stream.

## The pace

The default `fps` is 15; a larger `fps` than 60 is lowered to 60, as on the Android drivers. The stream of the compositor
reaches what is asked for if the screen changes that often and the machine keeps up. In a virtual machine with a software
renderer, at 2560x1600 and with a video playing full screen, 15, 25 and 30 pictures a second were reached, each second
within one picture of the rate (the longest gap between two pictures was 48 ms at 30). The compositor is asked for twice the
pictures that the stream is to give, as KWin was seen to give 18 a second when asked for 30, and the stream keeps the newest
picture of each interval. Several pictures are encoded at once, so a large screen does not hold the stream back.

A picture is the screen (all displays), or the display of `displayId`; `scale` shrinks it and `quality` sets the JPEG
quality. The streamer takes `scale` after the compositor has made the picture, so it saves bandwidth but not the work of
the compositor.

## What is sent, and to whom

A picture that equals the last one that was sent is not sent again, except once per `idleHeartbeatMs` and to the first
client that subscribes (Appium tells the driver the contexts that are subscribed for, not the clients, so a client that
comes later waits for the next change or heartbeat), so a screen that does not change costs no bandwidth.

The units are droppable: a client that reads too slowly skips pictures, and learns it from `dropped`. `dropped` is best
effort: Appium reports the skipped units while it handles a later one, so the count can come with a later unit, or never
if the skipped ones were the last. The `seq` of the units shows every gap. While Appium skips the units, the driver
offers a picture every four intervals, and an unchanged picture once per second, as the last one may be one that was
skipped and Appium finds out that the client reads again only from a unit that it is offered. The streamer of the
compositor is paused meanwhile, and runs each second until it has made a picture for these probes, so
that a slow client does not make it encode and send what is thrown away.

The units have no context, so they reach the clients that subscribed for all contexts, which is what a subscription
without `contexts` is; a subscription for one context gets none, and does not make the driver stream.

The stream ends with the session, and by itself if the compositor closes it or five pictures in a row fail. Only one
stream runs per session. It works in a web view context too, and on a [forwarded BiDi connection](hybrid.md#bidi).

## What is not there

There is no H.264 video and no audio. The pieces are made for them: a stream has *tracks*, and every unit names its track
and has the fields that video and audio units have in the Android drivers (`seq`, `ts` on one clock for all tracks,
`key`), the streamer asks for the codec of a track and refuses what it does not have, and the driver already treats the
units of a video track as the BiDi flow control needs (dropped from a keyframe on) and those of audio as never dropped. A
codec comes as one more encoder of the streamer, and audio as a second PipeWire stream, with no change of the events.
