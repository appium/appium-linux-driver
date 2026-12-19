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

Takes a screenshot of each display, or of one, in the manner of `macos: screenshots` of the Mac2 driver. Needs the
native helper.

| Parameter | Meaning |
|--|--|
| `displayId` | The `id` of a display, as [`linux: listDisplays`](#linux-listdisplays) returns it. By default all displays are taken |

Returns an array ordered by position of `{id, primary, payload}`: the id of the display, whether it is the primary one,
and the picture as a base64 PNG. A `displayId` that no display has fails with `invalid argument` and names the
displays.

Differences from `macos: screenshots`: the `displayId` and the `id` are strings, the name of the connector such as
`DP-1`, not numbers, and the flag is `primary`, as in `linux: listDisplays`, not `isMain`.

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

## linux: listApplications

Lists the applications registered on the accessibility bus. Useful to see why attaching fails.

Returns an array of `{name, pid, ref: {bus, path}}`.
