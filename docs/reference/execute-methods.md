---
title: Execute Methods
---

Extension commands are called with `driver.execute_script('linux: <name>', [{...}])`.

## linux: scroll

Scrolls the window under a position with the mouse wheel, like a [wheel source](../guides/keyboard-input.md#wheel) with
one `scroll` action. Needs the native helper.

| Parameter | Meaning |
|--|--|
| `elementId` | An element that the position counts from. Without it the position counts from the content area of the current window |
| `x`, `y` | The offset from that origin in pixels. Default `0` |
| `deltaX`, `deltaY` | Pixels to scroll to the right and down; negative values scroll left and up. Default `0` |
| `duration` | How long the scroll takes, in milliseconds. Default `0`: at once |

## linux: windowScreenshot

Takes a screenshot of the current window with its decorations and returns it as a base64 PNG. See
[Screenshots](../guides/screenshots.md#window-screenshots) for what is in the picture on each compositor. Takes no
parameters. Needs the native helper and a window that the driver can tell from the others of the application, as the
window commands do.

## linux: screenshots

Takes a screenshot of each display, or of one. Needs the native helper.

| Parameter | Meaning |
|--|--|
| `displayId` | The `id` of a display, as [`linux: listDisplays`](#linux-listdisplays) returns it. By default all displays are taken |

Returns an array ordered by position of `{id, primary, payload}`: the id of the display (a string, the name of the
connector such as `DP-1`, as in `linux: listDisplays`), whether it is the primary one, and the picture as a base64 PNG. A `displayId` that no display has fails with `invalid argument` and names the
displays.

The picture of a display is the area that its `rect` covers, so its size depends on the compositor when the monitor has
a scale. For a 1280x720 (logical) monitor of 1600x900 pixels at 125%, GNOME gives 1600x900, the pixels of the monitor,
and KDE gives 1280x720, the logical size; see [Screenshots](../guides/screenshots.md). At scale 1 both give the size
of the `rect`.

The displays are taken one after the other, so the pictures are not a snapshot of one moment, and a display that fails
(such as a monitor that was unplugged since the listing) fails the whole command, whose other pictures are lost. A
compositor can take several seconds for a picture, so with many displays the command may pass the
`newCommandTimeout` of the session: take them one by one with `displayId` then.

## linux: setClipboard

Sets the text of the clipboard. Needs the native helper. See [Clipboard](../guides/clipboard.md).

| Parameter | Meaning |
|--|--|
| `content` | The text as base64 of UTF-8, at most 1 MiB once decoded. Required |

## linux: getClipboard

Returns the text of the clipboard as base64 of UTF-8, an empty string if it holds no text. Takes no parameters. Needs
the native helper.

## linux: listDisplays

Lists the monitors of the session. Takes no parameters. Needs the native helper; KDE (KWin) and GNOME (Mutter) both
tell the monitors to it, so GNOME needs no extension for this.

Returns an array of monitors ordered by position, each with:

| Field | Meaning |
|--|--|
| `id` | The name of the connector, such as `DP-1` or `Virtual-2`; `output-<n>` if the compositor gives none |
| `name` | What the compositor says about the monitor; the `id` if it says nothing |
| `rect` | The position and size as `{x, y, width, height}` in logical pixels, which pointer, window and screenshot coordinates use; the same shape as a window rect |
| `pixelWidth`, `pixelHeight` | The size of the current mode in pixels, turned like the monitor |
| `scale` | Pixels per logical pixel, such as `1.25` |
| `primary` | `true` for the main monitor, which is exactly one. KWin and Mutter say which; if the compositor does not, it is the first by position |

For example `[{"id": "DP-1", "rect": {"x": 0, "y": 0, "width": 2048, "height": 1152}, "scale": 1, ...}, {"id": "DP-2",
"rect": {"x": 2048, "y": 0, "width": 1280, "height": 720}, "scale": 1.25, ...}]`, the first being `primary`. A smaller monitor leaves a gap in the bounding box that
is on no monitor; a pointer move into it is refused.

## Applications

These commands change or query the [application under test](../guides/app-under-test.md). An app is named by
`appPath` (an executable: an absolute path, or a name resolved through `PATH`) or by `processId`, never both.

The windows that they report are named by the handles that `getWindowHandles` returns, so that the result goes
straight into `switchToWindow` and the other [window commands](../guides/windows.md). The handles of an app are valid
for these commands once it is the application under test; `linux: launchApp` and `linux: activateApp` make it so.

## linux: launchApp

Starts the app and makes it the application under test. If the app is already running, it is activated and used
instead, and `arguments` and `environment` do not apply. The app that was under test before keeps running.

| Parameter | Meaning |
|--|--|
| `appPath` | The executable to start. Required if `processId` is not set |
| `processId` | A running process, or the parent of one, to attach to. Required if `appPath` is not set |
| `arguments` | An array of command line arguments. Like [`appium:arguments`](capabilities.md#application) |
| `environment` | An object of environment variables. Like [`appium:environment`](capabilities.md#application) |

Fails if the app does not show up on the accessibility bus within `appium:launchTimeout`. A running app is
activated where the compositor allows (see [`linux: activateApp`](#linux-activateapp)); if not, it is used as it is
and the driver logs a warning.

Returns `{windows}`: the handles of the windows of the app. No window is selected for an app that was not the application
under test, so lookups cover all of them until `switchToWindow`. If the app already is the application under test, the
selected window and the elements that were found stay.

## linux: activateApp

Brings a window of the app to the front with the keyboard focus, restoring it if it is minimized, and makes the app
the application under test. Starts the app if it is not running and `appPath` names it. The application under test changes only if the
activation worked; the current window is activated if the app is the application under test and one is selected,
else the active or first one.

The app is started only if `appPath` names it. A `processId` that is not on the accessibility bus (the process has exited, or it
exposes no accessibility) fails at once with `invalid argument`.

| Parameter | Meaning |
|--|--|
| `appPath`, `processId` | The app. Without both, the application under test |

Wayland does not let a client take the focus, so this goes through the compositor, as the window commands do: KDE
(KWin), or GNOME with the [extension](../guides/windows.md#gnome-shell-extension), and the [native helper](../getting-started/index.md)
from protocol 9. Elsewhere it fails with `unsupported operation`, and so it does if the compositor does not give the
window the focus.

Returns `{windows}`: the handles of the windows of the app, as for [`linux: launchApp`](#linux-launchapp).

## linux: terminateApp

Terminates the app: its whole process group if the driver launched it, else the process that owns it. If it is the
application under test, there is none afterwards.

| Parameter | Meaning |
|--|--|
| `appPath`, `processId` | The app. Without both, the application under test |

With `processId`, the process must be the app itself, or the leader of an app that the driver launched. The driver
refuses (`invalid argument`) to terminate an app that is only a descendant of the process, such as a shell or a
session manager that started several apps. The same goes for an application under test that a session found through
such a process (`appium:processId` of a shell, say): name its own process to terminate it. Fails with `unsupported operation` if the process of the app is not known.

Returns `{terminated, windows}`: whether the app was running (an app under test that has exited counts as not running),
and the handles of the windows that it had, which went away with it; `windows` is empty if it was not running. Fails
with `invalid argument` if `appPath` is not an executable file.

## linux: queryAppState

Tells whether the app runs and whether it has the focus, and lists its windows. An app counts as running if it is on
the accessibility bus. An `appPath` that is no executable file is an app that does not run, so a test can wait for an
app to be installed.

| Parameter | Meaning |
|--|--|
| `appPath`, `processId` | The app. Without both, the application under test |

Returns `{state, windows}`. `state` is a number, with the values of `XCUIApplicationState` that the Mac2 driver returns:

| Value | Meaning |
|--|--|
| `1` | Not running |
| `3` | Running, and none of its windows is active |
| `4` | Running, and one of its windows is active |

`windows` has an entry for each window, empty if the app is not running:

| Field | Meaning |
|--|--|
| `handle` | The window handle |
| `name` | The title |
| `active` | Whether it is the active window, as the toolkit or the compositor reports it |
| `minimized` | Whether it is minimized; the compositor's answer where there is one, else the toolkit's |
| `maximized`, `fullscreen` | Only where the compositor tells, and the window can be told from the others of the app by its title; see [Windows](../guides/windows.md#window-size-and-position) |
| `displayId` | The `id` of the monitor that shows most of the window, as [`linux: listDisplays`](#linux-listdisplays) has it. Present where `maximized` is; missing for a window that is on no monitor |

The compositor is asked when it can be, so GTK 4 apps in a headless session, which do not report an active window
themselves, still have the state `4` once they have the focus (for instance after
[`linux: activateApp`](#linux-activateapp)).

## linux: startMediaStream

Streams the screen as JPEG pictures in the `appium:mediaStream.*` BiDi events, see [Screen stream](../guides/screencast.md).
Subscribe to `appium:mediaStream` before the call. Needs the native helper of protocol 10, which lists the displays and takes the screenshots; with the streamer installed the stream is made through PipeWire instead of screenshots.

| Parameter | Meaning |
| -- | -- |
| `kind` | `jpeg`, which is the default and the only one |
| `fps` | The most pictures per second, `1` or more; more than `60` is lowered to `60`. `15` by default |
| `quality` | The JPEG quality, 1 to 100. `80` by default |
| `scale` | The size of the pictures in percent of the display, 1 to 100. `100` by default |
| `displayId` | The display to stream, as [`linux: listDisplays`](#linux-listdisplays) has it. The whole screen by default |
| `idleHeartbeatMs` | Send the last picture again after this much time without a change: `0` (never), or 100 to 60000. `1000` by default |

Returns `{streamId, kind, tracks, codec, event, capture, width, height}`; `capture` is `pipewire` if the stream of the compositor is used and `screenshots` if the screen is taken one picture after the other. Only one stream runs per session.

## linux: stopMediaStream

Stops a stream and returns once its loop has ended; the `ended` event follows. A picture that is being taken is given up on, so the helper may still be at it, and a command that takes a screenshot right after waits for it. Stopping a stream that has ended
does nothing.

| Parameter | Meaning |
| -- | -- |
| `streamId` | The id that `linux: startMediaStream` returned |

## linux: getContexts

Lists the contexts with the details of each web view (title, URL and so on), like the standard `getContexts` command
with more. Requires [`appium:webviewEnabled`](capabilities.md#web-context).

| Parameter | Meaning |
| -- | -- |
| `waitForWebviewMs` | How long to wait for a web view to appear, in milliseconds. `0` by default |

Returns the list of objects. The `id` of each is `NATIVE_APP` or `WEBVIEW_<id>`. A web view that the app does not expose
(it was started without the debugging port) is not listed.

## linux: listApplications

Lists the applications registered on the accessibility bus. Useful to see why attaching fails.

Returns an array of `{name, pid, ref: {bus, path}}`.
