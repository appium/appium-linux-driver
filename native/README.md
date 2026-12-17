# appium-linux-helper

Native sidecar of the driver. It owns everything that needs file descriptors, which Node.js cannot receive:

- **input**: libei (via the EIS socket from Mutter's `RemoteDesktop.ConnectToEIS` or the portal) and KWin's `org_kde_kwin_fake_input` Wayland protocol;
- **capture**: PipeWire streams (Mutter ScreenCast, portals).

The driver starts it on demand and talks to it with newline-delimited JSON-RPC over stdio, see `lib/helper/protocol.ts`.
Only `ping` and `version` exist so far; `input.*` and `capture.*` are reserved.

```bash
npm run build:helper     # cargo build --release
cargo test --manifest-path native/Cargo.toml
```

The driver looks for the binary at `appium:helperPath`, `$APPIUM_LINUX_HELPER`, then `native/target/{release,debug}/`.
