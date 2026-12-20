# appium-linux-helper

Native sidecar of the driver. It owns everything that needs file descriptors, which Node.js cannot receive:

- **input**: libei (via the EIS socket from Mutter's `RemoteDesktop.ConnectToEIS` or the portal) and KWin's `org_kde_kwin_fake_input` Wayland protocol;
- **window**: the geometry and state of the windows, through a script that KWin runs, and for Mutter through the GNOME Shell extension in `shell-extension/` (Mutter has no interface of its own for it);
- **capture**: screenshots, through the GNOME Shell extension and KWin's ScreenShot2, and ScreenShot3 on the development version of KWin, as PNG or JPEG (KWin's raw image goes to JPEG without a PNG in between);
- **clipboard**: the text of the clipboard, through the data-control Wayland protocol (KWin, wlroots) and for Mutter through the GNOME Shell extension.

The driver starts it on demand and talks to it with newline-delimited JSON-RPC over stdio, see `lib/helper/protocol.ts`.

## The streamer

`streamer/` is a second program, `appium-linux-streamer`, which streams the screen through PipeWire: a compositor makes a stream of an area of the screen (KWin through `zkde_screencast_unstable_v1`, Mutter through `org.gnome.Mutter.ScreenCast`), and the streamer encodes its pictures, several at a time, and sends them as units with the fields of the units of `appium:mediaStream` (`track`, `seq`, `ts`, `key`, `data`). It is separate so that the helper needs no libpipewire. The workspace builds the helper only by default (`cargo build`); the streamer needs `libpipewire-0.3-dev` (0.3.65 or newer: Debian 12, Ubuntu 24.04, not Ubuntu 22.04) and `libclang-dev` (`cargo build -p appium-linux-streamer`, `npm run build:streamer`). `common/` has the code that both share (RGB pictures, scaling, JPEG). The wire is in `streamer/src/protocol.rs`: `version`, `capabilities`, `start` (the stream id, the area and the tracks, now `video` with the codec `jpeg`), `pause`, `stop`, and the notifications `unit`, `format` and `ended`.
## Methods

|Method|Parameters|Notes|
|---|---|---|
|`ping`, `version`||`version` returns the helper and protocol versions|
|`input.info`||`{backend, region, layout, unicode}`: the backend in use (`libei` or `kwin`), the bounding box of the monitors in logical pixels (only a position on a monitor is accepted, so one in the gap beside a smaller monitor is rejected too), the keyboard layout of the session (`null` if unknown; an XKB id such as `us`, or, when the keymap has no layout name, `us`, the name of its first group or `other`), and which characters beyond the US layout it types by keysym: `any`, `layout` (only those on the layout) or `none`|
|`input.pointerMove`|`x`, `y`|Moves the pointer to absolute logical coordinates|
|`input.button`|`button`, `down`|`button` is 0 left, 1 middle, 2 right, 3 back, 4 forward. Returns `{changed}`: a press of a button that is down, and a release of one that is up, do nothing|
|`input.key`|`code` or `char`, `down`|`code` is a Linux evdev key code; `char` is one character, pressed with Shift when it needs it; one beyond the US layout is typed at the press by its keysym, and its release only ends it. Held keys are remembered: a release of a key that is not held, and a repeated press, do nothing. Answers `{changed}`, whether the key changed its state|
|`input.scroll`|`dx`, `dy`|Scrolls the window under the pointer by smooth deltas in pixels, positive to the right and down; at most 100,000 per axis and request. Needs protocol 5|
|`input.release`||Releases the buttons that `input.button` and the keys that `input.key` hold; does not connect to the compositor if there are none|
|`input.type`|`text`|Types the text: characters of the US layout by key codes (a Shift that `input.key` holds is left alone), the others by keysym as `unicode` of `input.info` allows. Nothing is typed if a character cannot be typed, or a key is held while a character beyond the layout would drop it; at most 10,000 characters|
|`window.list`|`pid` (optional)|`{backend, windows}`: the windows of the process, transient ones (menus, tooltips) too, each with `id`, `pid`, `title`, `frame` (with decorations), `client` (the content area), `popup`, `minimized`, `fullscreen`, `maximized`, `active` (it has the keyboard focus; needs protocol 9, and is left out if the GNOME extension that is loaded is older). Needs KWin 6 or the GNOME Shell extension of the driver, else error -32001|
|`window.update`|`id`, and any of `x`, `y`, `width`, `height`, `maximized`, `minimized`, `fullscreen`, `activate`|Changes the window (`activate: true` brings it back from minimized and gives it the focus; `false` and `true` with `minimized: true` are error -32602; needs protocol 9), waits until the application has followed or stopped changing (a size it refuses is not applied), and answers `{window}` as it is then. Error -32002 if the window is gone|
|`clipboard.getText`||`{backend, text}`: the text of the regular clipboard, empty if it holds none of the types `text/plain;charset=utf-8`, `UTF8_STRING`, `text/plain`, `STRING`; an owner that does not hand it over (in 8 s) or a text over 1 MiB is error -32603. Needs a compositor with `ext-data-control` or `wlr-data-control` (KWin 6.0 and later) or the GNOME Shell extension of the driver, else error -32001. Needs protocol 7|
|`clipboard.setText`|`text`|`{backend}`: sets the regular clipboard, which the helper serves until another program takes it (on KWin) or the shell does (GNOME). Answers after a new connection sees the text. At most 1 MiB, no NUL character. Needs protocol 7|
|`display.list`||`{displays}`: the monitors ordered by position, each `{id, name, rect: {x, y, width, height}, pixelWidth, pixelHeight, scale, primary}`: the connector (`output-<n>` if the compositor gives none), what the compositor says about the monitor, the logical position and size (`rect`), the size of the current mode turned like the monitor, pixels per logical pixel (a multiple of 1/120), and `primary`, which is true for exactly one monitor. Read from `wl_output` and `xdg_output`, which KWin and Mutter both offer; the primary one comes from KWin's `kde_output_order_v1` (the first output) or from Mutter's `org.gnome.Mutter.DisplayConfig` on the session bus, and is the first monitor by position if neither says; error -32001 without a Wayland display, -32603 if the compositor reports no monitor with a size. Needs protocol 8|
|`capture.screenshot`|`area` (`x`, `y`, `width`, `height`) or `window` (an id of `window.list`), or neither|`{backend, png}`: the screen, the area of it in logical pixels, or the window with its decorations, as base64 of a PNG. KWin takes the window itself; Mutter takes the part of the screen that it covers. Needs the GNOME Shell extension of the driver, or KWin that renders to an image (an OpenGL context, up to 6.8; and up to KWin 6.7 a desktop file that lists `org.kde.KWin.ScreenShot2`), else error -32001. Error -32002 if the window is gone, -32603 if the compositor fails, e.g. an area outside the screen on GNOME (KWin renders it padded). The picture is in logical pixels on KWin (a window at the scale of its output) and in logical pixels times the largest monitor scale on GNOME. An area is limited to 256 MiB of raw pixels. Needs protocol 6|

Input goes through the first backend that the session offers:

1. **libei** on the EIS socket of a Mutter RemoteDesktop session, opened on the first `input.*` call. That needs GNOME
   (Mutter) 45 or newer, where `ConnectToEIS` was added to the RemoteDesktop service.
   The `layout` is an XKB id (`us`, `de`) that comes from the name of the keymap of the keyboard (`us` of
   `pc+us+inet(evdev)`). A keymap without a layout name (`xkb_symbols "(unnamed)"` or a bare `xkb_symbols {`, as Mutter 49
   gives it) is read by its keys instead: `us` if they are those of the US layout, else the name of its first group
   (`French`), else `other`, so only `us` can be compared. libxkbcommon writes a keysym by its name where it has one
   (`q`, `exclam`, `Udiaeresis`) and as a number where it has none; both are read.
2. **KWin's `org_kde_kwin_fake_input`** Wayland protocol, on the display of `WAYLAND_DISPLAY`. KWin 6.0 to 6.7
   offers that interface only to a trusted client, so the bind fails elsewhere; the sessions that the tests start set
   `KWIN_WAYLAND_NO_PERMISSION_CHECKS=1` (see `.github/scripts/headless-kwin.sh`), and a desktop session needs a desktop file
   that lists the interface (`X-KDE-Wayland-Interfaces`; `appium driver run linux configure-kde-session` writes it). Later KWin versions restrict only sandboxed clients. The
   screen area comes from `xdg_output` and the keyboard layout from the keymap that `wl_keyboard` sends. A press waits
   until the pointer has rested for 150 ms, an empirical delay after which Qt clients do not miss it.
   A character beyond the layout goes by `keyboard_keysym` (interface version 6). KWin 6.5 serves that version but only
   types a keysym that a key has, so the helper reads the KWin version from `org.kde.KWin.supportInformation` and
   reports `layout` instead of `any` before 6.6 (the betas from 6.5.90 count) or when it cannot tell. KWin 6.6.0 to 6.6.5 and
   the 6.6 betas also replace the held modifiers for a keysym, which the helper treats as dropping them.

Without either, the helper answers with the error code `-32001` that names what was tried, and tries again after
5 seconds; a lost connection is opened again on the next call. A key or button that is held keeps its libei device
emulating until it is released, so that holding and dragging work across requests. A request line is limited to
8 MiB. Other platforms than Linux build the helper without the input backends. The RemoteDesktop portal (for a user's
Plasma or GNOME session) and screen recording (PipeWire) are planned.

## Prebuilt binaries

`.github/workflows/helper-prebuild.yml` builds the helper natively for `linux-x64` and `linux-arm64`, on
`ubuntu-22.04` runners, so the helper needs glibc 2.35 or newer. The streamer is built on `ubuntu-24.04` runners and needs
glibc 2.39 or newer, because the PipeWire bindings do not build against the libpipewire 0.3.48 of Ubuntu 22.04; on an older
host the screen is streamed as screenshots. The workflow fails if a binary needs more glibc than its floor.
Building from source needs Rust 1.89 or newer (`rust-version` in `Cargo.toml`).

`scripts/install.mjs` keeps the prebuilt binary if it answers a `version` request, and otherwise runs
`cargo build --release`. It never fails, and does nothing in a git checkout (use `npm run build:helper` there), on
other platforms, or when `APPIUM_LINUX_HELPER` or `APPIUM_LINUX_SKIP_HELPER_BUILD` is set. It runs as the `install`
hook of a plain `npm install`, but the release tooling strips `scripts` from the published package, so for installed
drivers the autofix of the optional helper check in `appium driver doctor linux` runs it instead
(`APPIUM_LINUX_FORCE_HELPER_BUILD=1`).
Pull requests run it as a smoke build; the release workflow downloads the artifacts into `prebuilds/` before
publishing. Keep the helper free of C dependencies that are not part of every desktop (for example link
`libpipewire` dynamically and optionally), because one binary has to run on every supported distribution.

