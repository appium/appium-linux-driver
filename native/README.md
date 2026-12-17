# appium-linux-helper

Native sidecar of the driver. It owns everything that needs file descriptors, which Node.js cannot receive:

- **input**: libei (via the EIS socket from Mutter's `RemoteDesktop.ConnectToEIS` or the portal) and KWin's `org_kde_kwin_fake_input` Wayland protocol;
- **capture**: PipeWire streams (Mutter ScreenCast, portals).

The driver starts it on demand and talks to it with newline-delimited JSON-RPC over stdio, see `lib/helper/protocol.ts`.
## Methods

|Method|Parameters|Notes|
|---|---|---|
|`ping`, `version`||`version` returns the helper and protocol versions|
|`input.info`||`{backend, region, layout}`: the backend in use (`libei`), the logical screen area that pointer coordinates refer to (a position outside it is rejected), and the keyboard layout of the session (`null` if unknown)|
|`input.pointerMove`|`x`, `y`|Moves the pointer to absolute logical coordinates|
|`input.button`|`button`, `down`|`button` is 0 left, 1 middle, 2 right, 3 back, 4 forward|
|`input.key`|`code`, `down`|`code` is a Linux evdev key code|
|`input.type`|`text`|Types characters of the US keyboard layout, and nothing if one of them is not on it or the session has another layout; at most 10,000 characters. Use `input.key` with key codes for other layouts|

Input goes through libei, on the EIS socket of a Mutter RemoteDesktop session that is opened on the first `input.*`
call. That needs GNOME (Mutter) 45 or newer, where `ConnectToEIS` was added to the RemoteDesktop service. Without a
compositor that offers it, the helper answers with the error code `-32001` and tries again after 5 seconds; a lost
connection is opened again on the next call. A key or button that is held keeps its device emulating until it is
released, so that holding and dragging work across requests. A request line is limited to 1 MiB. Other platforms than
Linux build the helper without the input backend. KWin's `fake_input` and `capture.*` (PipeWire) are planned.

```bash
npm run build:helper     # cargo build --release
cargo test --manifest-path native/Cargo.toml
```

The driver looks for the binary at `appium:helperPath`, `$APPIUM_LINUX_HELPER`, `native/target/{release,debug}/`,
then `prebuilds/<platform>-<arch>/` (shipped in the npm package).

## Prebuilt binaries

`.github/workflows/helper-prebuild.yml` builds the helper natively for `linux-x64` and `linux-arm64`, on
`ubuntu-22.04` runners, so the binaries need glibc 2.35 or newer (the workflow fails if they need more).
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

