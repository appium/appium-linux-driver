---
title: Execute Methods
---

Extension commands are called with `driver.execute_script('linux: <name>', [{...}])`. Commands that say "needs the
helper" use the [native helper](../getting-started/index.md#native-helper).

## Applications

These commands change or query the [application under test](../guides/app-under-test.md). An app is named by
`appPath` (an executable: an absolute path, or a name resolved through `PATH`) or by `processId`, never both. The
windows that they report are named by the handles of `getWindowHandles`, so the result goes straight into
`switchToWindow`.

### linux: launchApp

Starts the app and makes it the application under test. If the app is already running, it is activated and used
instead, and `arguments` and `environment` do not apply. The app that was under test before keeps running.

| Parameter | Meaning |
|--|--|
| `appPath` | The executable to start. Required if `processId` is not set |
| `processId` | A running process, or the parent of one, to attach to. Required if `appPath` is not set |
| `arguments` | An array of command line arguments. Like [`appium:arguments`](capabilities.md#application) |
| `environment` | An object of environment variables. Like [`appium:environment`](capabilities.md#application) |

Fails if the app does not show up on the accessibility bus within `appium:launchTimeout`, and terminates it then. If the
app already is the application under test, the selected window and the found elements stay. Returns `{windows}`, the
handles of the windows of the app. A running app is activated where the compositor allows, else used as it is with a
warning in the log. No window is selected for a newly chosen app, so lookups cover all of them until `switchToWindow`.

### linux: activateApp

Brings a window of the app to the front with the keyboard focus, restoring it if it is minimized, and makes the app the
application under test. Starts the app if it is not running and `appPath` names it. Without parameters it activates the
application under test: its current window if one is selected, else the active or first one that is not hidden. A
hidden window cannot be activated (`no such window`).

| Parameter | Meaning |
|--|--|
| `appPath`, `processId` | The app. Without both, the application under test |

Needs the helper and a compositor that gives focus: KDE, or GNOME with the [extension](../guides/compositor-setup.md#gnome-shell-extension).
Elsewhere it fails with `unsupported operation`. A `processId` that is not on the accessibility bus, or an `appPath` that
is no executable, fails with `invalid argument`; an app without a window fails with `no such window`. Returns `{windows}`.

### linux: terminateApp

Terminates the app: its whole process group if the driver launched it, else the process that owns it. If it is the
application under test, there is none afterwards.

| Parameter | Meaning |
|--|--|
| `appPath`, `processId` | The app. Without both, the application under test |

The driver refuses (`invalid argument`) to terminate an app that is only a descendant of the given process, such as a
shell that started several apps; name the app's own process. Returns `{terminated, windows}`: whether the app was
running, and the handles of the windows that went away with it. The process group gets SIGTERM, and SIGKILL after 3
seconds. Without parameters it is refused (`invalid argument`) for an app that was attached through a `processId` of an
ancestor, unless the driver launched it.

### linux: queryAppState

Tells whether the app runs and has the focus, and lists its windows. An app runs if it is on the accessibility bus (for
the application under test: while its process runs). An
`appPath` that is no executable file is an app that does not run, so a test can wait for an app to be installed.

| Parameter | Meaning |
|--|--|
| `appPath`, `processId` | The app. Without both, the application under test |

Returns `{state, windows}`. `state` has the values of `XCUIApplicationState` of the Mac2 driver: `1` not running, `3`
running with no active window, `4` running with an active window. Each of `windows` has:

| Field | Meaning |
|--|--|
| `handle`, `name` | The window handle and the title |
| `active` | Whether it is the active window |
| `minimized` | Whether it is minimized |
| `maximized`, `fullscreen` | Only where the compositor tells, see [Windows](../guides/windows.md#window-size-and-position) |
| `displayId` | The `id` of the monitor that shows most of the window, as in [`linux: listDisplays`](#linux-listdisplays). Missing for a window that is on no monitor |

### linux: listApplications

Lists the applications registered on the accessibility bus, which helps to see why attaching fails. Returns an array of
`{name, pid}`.

## Input

### linux: scroll

Scrolls the window under a position with the mouse wheel, like a [wheel action](../guides/pointer-input.md#wheel). Needs
the helper.

| Parameter | Meaning |
|--|--|
| `elementId` | An element that the position counts from. Without it, the content area of the current window |
| `x`, `y` | The offset from that origin in pixels. Default `0` |
| `deltaX`, `deltaY` | Pixels to scroll to the right and down; negative values scroll left and up. Default `0` |
| `duration` | How long the scroll takes, in milliseconds. Default `0`: at once |

### linux: setClipboard

Sets the text of the clipboard, see [Clipboard](../guides/clipboard.md). Needs the helper.

| Parameter | Meaning |
|--|--|
| `content` | The text as base64 of UTF-8, at most 1 MiB once decoded. Required |

### linux: getClipboard

Returns the text of the clipboard as base64 of UTF-8, an empty string if it holds no text. Needs the helper.

## Screen

### linux: listDisplays

Lists the monitors of the session ordered by position. Needs the helper; no GNOME extension is needed.

| Field | Meaning |
|--|--|
| `id` | The name of the connector, such as `DP-1`; `output-<n>` if the compositor gives none |
| `name` | What the compositor says about the monitor; the `id` if it says nothing |
| `rect` | `{x, y, width, height}` in logical pixels, which pointer, window and screenshot coordinates use |
| `pixelWidth`, `pixelHeight` | The size of the current mode in pixels, turned like the monitor |
| `scale` | Pixels per logical pixel, such as `1.25` |
| `primary` | `true` for exactly one monitor; the first by position if the compositor does not say |

### linux: screenshots

Takes a screenshot of each display, or of one. Needs the helper, see [Screenshots](../guides/screenshots.md).

| Parameter | Meaning |
|--|--|
| `displayId` | The `id` of a display, as `linux: listDisplays` returns it. By default all displays |

Returns an array ordered by position of `{id, primary, payload}`, the `payload` being a base64 PNG of the area that the
display's `rect` covers. An unknown `displayId` fails with `invalid argument` and names the displays.

The displays are taken one after the other, and one that fails (such as a monitor that was unplugged) fails the whole
command. With many displays, a slow compositor can pass the `newCommandTimeout` of the session: take them one by one
with `displayId` then.

### linux: windowScreenshot

Takes a screenshot of the current window with its decorations, as a base64 PNG. Takes no parameters. Needs the helper and
a window that the driver can tell from the others of the application, as the window commands do. See
[Screenshots](../guides/screenshots.md#commands).

### linux: startMediaStream

Starts the [screen stream](../guides/screencast.md). Subscribe to `appium:mediaStream` before the call. Needs the helper.

| Parameter | Meaning |
| -- | -- |
| `kind` | `jpeg`, which is the default, or `video` ([H.264](../guides/screencast.md#video)) |
| `fps` | The most pictures per second, `1` or more; more than `60` is lowered to `60`. `15` by default, `30` for video |
| `scale` | The size of the pictures in percent of the display, 1 to 100. `100` by default |
| `displayId` | The display to stream, as in `linux: listDisplays`. The whole screen by default |
| `quality` | `jpeg` only: the quality, 1 to 100. `80` by default |
| `idleHeartbeatMs` | `jpeg` only: send the last picture again after this much time without a change: `0` (never), or 100 to 60000. `1000` by default |
| `codec` | `video` only: `h264`, which is the default and the only one |
| `bitrate` | `video` only: the target in bits per second, moved into 100000 to 50000000. By default it goes by the size and `fps` of the video, see the [guide](../guides/screencast.md#what-is-sent) |
| `batchMs` | `video` only: the units that come within this time are sent in one event, `0` (each at once) to `1000`. `40` by default |
| `audio` | `video` only: `true` adds an [audio track](../guides/screencast.md#audio) of what the default audio output plays. `false` by default |

Returns `{streamId, kind, tracks, codec, event, capture, width, height}`, and `audio` (`{sampleRate, channels}`) with an
audio track. Only one stream runs per session.

### linux: getMediaStreamCapabilities

Tells what `linux: startMediaStream` can stream. Takes no parameters.

Returns `{supported, kinds, audio, codecs: {h264, hevc}, videoUnavailable, audioUnavailable}`. `kinds` always has `jpeg`,
and has `video` if the [video stream](../guides/screencast.md#video) works; `videoUnavailable` says why it does not.
`audio` is whether video can have an [audio track](../guides/screencast.md#audio), and `audioUnavailable` says why it
cannot. `codecs.h264` lists the encoder as `{name, codec, softwareOnly, maxWidth, maxHeight}`; `hevc` is empty.

### linux: stopMediaStream

Stops a stream and returns once its loop has ended, after the `ended` event is sent. Stopping a stream that has ended
does nothing.

| Parameter | Meaning |
| -- | -- |
| `streamId` | The id that `linux: startMediaStream` returned |

## Web views

### linux: getContexts

Lists the contexts with the details of each web view (title, URL and so on), like the standard `getContexts` with more.
Requires [`appium:webviewEnabled`](capabilities.md#web-context). The `id` of each is `NATIVE_APP` or `WEBVIEW_<id>`. A web
view that the app does not expose is not listed.

| Parameter | Meaning |
| -- | -- |
| `waitForWebviewMs` | How long to wait for a web view to appear, in milliseconds. `0` by default |
