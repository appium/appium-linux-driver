# appium-linux-helper

Native sidecar of the driver. It owns everything that needs file descriptors, which Node.js cannot receive:

- **input**: libei (via the EIS socket from Mutter's `RemoteDesktop.ConnectToEIS`) and KWin's `org_kde_kwin_fake_input` Wayland protocol;
- **window**: geometry and state of the windows, through a script that KWin runs, and for Mutter through the GNOME Shell extension in `shell-extension/`;
- **capture**: screenshots, through the GNOME Shell extension and KWin's ScreenShot2 (ScreenShot3 on the development KWin), as PNG or JPEG;
- **clipboard**: text, through the data-control Wayland protocol (KWin, wlroots) and for Mutter through the extension.

The driver starts it on demand and talks to it with newline-delimited JSON-RPC over stdio (`lib/helper/protocol.ts` has
the minimum protocol version of each group of methods). What each feature needs from the user's session is in the
[documentation](../docs/guides/compositor-setup.md).

## Methods

| Method | Parameters | Result and notes |
|--|--|--|
| `ping`, `version` | | `version` returns the helper and protocol versions |
| `input.info` | | `{backend, region, layout, unicode}`: `libei` or `kwin`; the bounding box of the monitors in logical pixels (a position in the gap beside a smaller monitor is rejected); the XKB keyboard layout (`null` if unknown); which characters beyond the US layout are typed by keysym: `any`, `layout` or `none` |
| `input.pointerMove` | `x`, `y` | Moves to absolute logical coordinates |
| `input.button` | `button`, `down` | 0 left, 1 middle, 2 right, 3 back, 4 forward. `{changed}`: a press of a held button or a release of a free one does nothing |
| `input.key` | `code` or `char`, `down` | `code` is a Linux evdev key code; `char` is one character, with Shift when needed, and one beyond the US layout is typed by keysym. `{changed}` likewise |
| `input.scroll` | `dx`, `dy` | Smooth scroll in pixels under the pointer, at most 100,000 per axis |
| `input.type` | `text` | At most 10,000 characters: US layout by key codes, the others by keysym as `unicode` allows. Nothing is typed if a character cannot be, or a key is held where a keysym would drop it |
| `input.release` | | Releases the held buttons and keys |
| `window.list` | `pid` (optional) | `{backend, windows}`, each with `id`, `pid`, `title`, `frame` (with decorations), `client` (content area), `popup`, `minimized`, `fullscreen`, `maximized`, `active`. Needs KWin 6 or the extension |
| `window.update` | `id`, and any of `x`, `y`, `width`, `height`, `maximized`, `minimized`, `fullscreen`, `activate` | Waits until the application followed or stopped changing, then answers `{window}`. `activate` restores a minimized window and focuses it |
| `window.close` | `id` | Asks the window to close and waits up to 3 s for it to go away, then answers `{closed}`, false if the application kept it |
| `clipboard.getText` | | `{backend, text}`, empty if there is no text type; an owner that does not answer in 8 s or a text over 1 MiB is -32603. Needs data-control or the extension |
| `clipboard.setText` | `text` | `{backend}`; at most 1 MiB, no NUL character. The helper serves it until another program takes the clipboard (KWin) |
| `display.list` | | `{displays}`: `{id, name, rect, pixelWidth, pixelHeight, scale, primary}` from `wl_output` and `xdg_output`; the primary one from `kde_output_order_v1` or Mutter's `DisplayConfig`, else the first by position |
| `capture.screenshot` | `area` (`x`, `y`, `width`, `height`) or `window` (an id of `window.list`), or neither; `format` (`png` or `jpeg`), `quality` and `scale` for JPEG | `{backend, png}` (`jpeg` for JPEG): base64 picture of the screen, the area in logical pixels, or the window with decorations. An area is limited to 256 MiB of raw pixels. The size on a scaled monitor differs by compositor, see the [screenshots guide](../docs/guides/screenshots.md#scale) |

Errors: -32001 the compositor does not offer the feature, -32002 the window is gone, -32601 unknown method, -32602
invalid parameters, -32603 a compositor failure (such as an area outside the screen on GNOME) or a capture that is
already running, -32700 a request that does not parse. A request line is at most 8 MiB.

## Input backends

Input goes through the first backend that the session offers; without any, the helper answers -32001 and tries again
after 5 seconds. A lost connection is opened again on the next call, and a held key or button keeps its device
emulating until it is released.

1. **libei** on the EIS socket of a Mutter RemoteDesktop session, opened on the first `input.*` call. Needs Mutter 45 or
   newer. The keyboard `layout` is the XKB id read from the keymap name (`us` of `pc+us+inet(evdev)`); a keymap without
   a layout name (Mutter 49) is read by its keys: `us` if they match, else the name of its first group, else `other`.
2. **KWin's `org_kde_kwin_fake_input`**, on `WAYLAND_DISPLAY`. KWin 6.0 to 6.7 offers it only to a trusted client (see
   the [compositor setup](../docs/guides/compositor-setup.md#kde-desktop-file)). The screen area comes from
   `xdg_output` and the layout from the keymap that `wl_keyboard` sends. A press waits until the pointer has rested for
   150 ms, after which Qt clients do not miss it. A character beyond the layout goes by `keyboard_keysym` (interface
   version 6), which KWin 6.5 serves only for keysyms that a key has; the helper reads the KWin version from
   `org.kde.KWin.supportInformation` and reports `layout` instead of `any` before 6.6 or when it cannot tell. KWin 6.6.0
   to 6.6.5 also replaces the held modifiers for a keysym, which the helper treats as dropping them.

## The streamer

`streamer/` is a second program, `appium-linux-streamer`, which streams the screen through PipeWire. A compositor makes a
stream of an area of the screen (KWin through `zkde_screencast_unstable_v1`, Mutter through
`org.gnome.Mutter.ScreenCast`), and the streamer encodes the pictures (JPEG, or H.264 video) and sends them as units with
the fields of `appium:mediaStream`. It is separate so that the helper needs no libpipewire. The wire is in
`streamer/src/protocol.rs`; `common/` has the code that both programs share (RGB pictures, scaling, JPEG).

The H.264 encoder is OpenH264, which `streamer/src/openh264.rs` loads at run time: nothing of it is linked or shipped, and
it needs no development files to build. `APPIUM_LINUX_OPENH264` names the library to load.

The workspace builds the helper only by default (`cargo build`). The streamer needs `libpipewire-0.3-dev` (0.3.65 or
newer, so not Ubuntu 22.04) and `libclang-dev`: `cargo build -p appium-linux-streamer` or `npm run build:streamer`.
Install `libopenh264-dev` too to test it: without OpenH264 the H.264 tests pass without running.

## Prebuilt binaries

`.github/workflows/helper-prebuild.yml` builds the helper for `linux-x64` and `linux-arm64` on `ubuntu-22.04` runners,
so it needs glibc 2.35 or newer. The streamer is built on `ubuntu-24.04` and needs glibc 2.39 or newer, because the
PipeWire bindings do not build against the libpipewire of Ubuntu 22.04. The workflow fails if a binary needs more glibc
than its floor. Building from source needs Rust 1.89 or newer (`rust-version` in `helper/Cargo.toml`). Keep the helper free of
C dependencies that are not part of every desktop (link `libpipewire` dynamically and optionally), because one binary has
to run on every supported distribution.

`scripts/install.mjs` keeps the prebuilt binary if it answers a `version` request, and otherwise runs
`cargo build --release`. It never fails, and does nothing in a git checkout (use `npm run build:helper`) or on other
platforms. `APPIUM_LINUX_SKIP_HELPER_BUILD` skips it entirely, and `APPIUM_LINUX_HELPER` and `APPIUM_LINUX_STREAMER`
skip the helper and the streamer, respectively. It runs as the `install` hook of a
plain `npm install`; the release tooling strips `scripts` from the published package, so for installed drivers the
autofix of the helper check in `appium driver doctor linux` runs it instead (`APPIUM_LINUX_FORCE_HELPER_BUILD=1`). Pull
requests run it as a smoke build, and the release workflow downloads the artifacts into `prebuilds/` before publishing.
