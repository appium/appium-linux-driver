---
title: Screen stream
---

[`linux: startMediaStream`](../reference/execute-methods.md#linux-startmediastream) streams the screen live to the client
as JPEG pictures or H.264 video in [BiDi](https://w3c.github.io/webdriver-bidi/) events. The events are those of the
`appium:mediaStream` module of the Android drivers, so a client that reads one reads the other. There is no audio yet.

The session needs the `webSocketUrl: true` capability. To receive the stream:

1. Open the BiDi connection that `webSocketUrl` of the session capabilities gives.
2. Send `session.subscribe` for `appium:mediaStream`, with no `contexts`: the units have no context, so a subscription
   for one context gets none.
3. Call `linux: startMediaStream`, with `kind: 'video'` for H.264. Stop with `linux: stopMediaStream`, or with the end
   of the session.

| Event | Parameters |
| -- | -- |
| `appium:mediaStream.started` | The result of `linux: startMediaStream`: `streamId`, `kind`, `tracks`, `codec`, `event`, `capture`, `width`, `height` |
| `appium:mediaStream.units` | `streamId`, `units` (each `{track, seq, ts, key, data}`; `track` is `jpeg` or `video`, `data` the base64 of the JPEG or the H.264, `ts` the microseconds since the start) and `dropped` |
| `appium:mediaStream.formatChanged` | `streamId`, `width`, `height`: whenever the size changes, and for `jpeg` also with the first picture |
| `appium:mediaStream.ended` | `streamId` and the `reason`: `stopped`, `session ended`, the reason that the compositor or the streamer gave, or `error: ...` |

## Video

The units of a `video` stream are H.264 (Constrained Baseline) in the Annex-B format. Every keyframe (`key: true`)
starts with the parameter sets, so a decoder can begin at any of them; the first unit is one. A keyframe is also made
when a client subscribes and when Appium skips units for a slow client, at most once a second. A second client whose
subscription is the same as the first one's cannot be told apart, and waits for the next keyframe.

It needs:

- **The [stream through PipeWire](#how-the-pictures-are-made).** There is no video from screenshots.
- **[OpenH264](#openh264)** on the host.

`linux: getMediaStreamCapabilities` tells whether `video` works, and if not, why. The encoder runs on the CPU. A screen
larger than 3840x2160 is scaled down to fit, and `scale` shrinks it further.

The units have no container. To play or record them, join their `data` and give it to a decoder, for example
`ffmpeg -f h264 -i screen.h264 -c copy screen.mp4`; such a file has no timestamps of its own, `ts` has them.

### OpenH264

The driver ships no H.264 encoder: the streamer loads [OpenH264](https://www.openh264.org/) 2.3 to 2.7 from the host.

| Distribution | Command |
| -- | -- |
| Ubuntu 26.04, Debian 13 | `sudo apt install libopenh264-8` |
| Ubuntu 24.04, Debian 12 | `sudo apt install libopenh264-7` |
| Fedora | `sudo dnf install openh264`, from the `fedora-cisco-openh264` repository; `sudo dnf swap noopenh264 openh264` if the stand-in without a codec is installed |
| RHEL family | `openh264` from EPEL's Cisco repository, where it offers one |

To use another library, such as the [binary that Cisco provides](https://github.com/cisco/openh264/releases), set
`APPIUM_LINUX_OPENH264` to its path for the Appium server. H.264 is covered by patents, and Cisco pays the royalties only
for its own binary, not for a build of a distribution.

`appium driver doctor linux` tells whether the streamer finds the library.

## How the pictures are made

The driver takes the first way that works in the session; `capture` in the result tells which. Video needs the first.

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

`appium driver doctor linux` tells whether the streamer runs, which compositor it can stream and whether it can encode
video.

## Options

`fps` is 15 by default for `jpeg` and 30 for `video`, and at most 60. `quality` sets the JPEG quality, `bitrate` that of
the video (see below), and `scale` shrinks the pictures, which saves bandwidth but not the work of the compositor. `displayId` streams one display instead of the whole screen. See
[`linux: startMediaStream`](../reference/execute-methods.md#linux-startmediastream).

## What is sent

- A screen that does not change makes no video, except a keyframe that a client needs, the last picture if it was left
  out, and a few small pictures after each keyframe, until the encoder has made up for its size.
- The encoder holds `bitrate` roughly, by leaving out pictures: a screen that changes a lot gives fewer than `fps`. The
  default is a quarter of a bit per pixel per second, 4 to 50 Mbit/s (about 16 for 1920x1080 at 30 fps). A screen that
  changes little uses far less. With a `bitrate` much lower than the default, scrolling text may drop to one picture a
  second or fewer; a lower `scale` or `fps` helps there. A large screen may not reach `fps` either, as the encoder runs on the
  CPU.
- A picture of `jpeg` that equals the last one is not sent again, except once per `idleHeartbeatMs` and to the first client that
  subscribes, so a screen that does not change costs no bandwidth.
- The units are droppable: a client that reads too slowly skips pictures, or video up to the next keyframe. `dropped`
  counts the skipped `units` events (for video one holds the units of up to `batchMs`) on a best-effort basis, and can come
  with a later unit or never, so use the gaps of `seq` to find the missing units.
- The stream ends with the session, when the compositor closes it, or, for `screenshots`, after five failed pictures in a row. Only one
  stream runs per session. It works in a web view context and on a [forwarded BiDi connection](hybrid.md#bidi) too.
