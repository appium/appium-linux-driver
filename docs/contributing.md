---
hide:
  - navigation
  - toc

title: Contributing
---

Contributions to this project are welcome! Clone the repository and run:

```bash
npm install
npm run build
```

## Layout

- `lib/atspi/`: AT-SPI client over D-Bus (transport, tree walker, XML tree, element operations).
- `lib/commands/`: Appium commands, attached to `LinuxDriver`.
- `lib/helper/`: client of the native helper process.
- `native/`: the Rust helper and streamer, and the GNOME Shell extension in `native/shell-extension`, see its [README](https://github.com/appium/appium-linux-driver/blob/main/native/README.md).
- `prebuilds/`: the helper binaries per `<platform>-<arch>`. Not in git: CI builds them and the release ships them.
- `docker/`, `.github/scripts/`: headless test environment and the development container.

The component boundaries of `lib/` are described in `architecture/*.c4` and checked with `npm run arch:check`, see
`AGENTS.md`.

## Tests

```bash
npm test          # unit tests; the AT-SPI logic runs against a fake D-Bus transport, also on macOS
npm run lint && npm run format:check
cargo test --workspace --manifest-path native/Cargo.toml   # the streamer needs libpipewire-0.3-dev and libclang-dev
```

The codec tests of the streamer need OpenH264 (`libopenh264-dev`) and FDK AAC (`libfdk-aac2`), and pass without running
if there is none.

Functional tests need a Linux session with AT-SPI and GNOME Calculator. The easiest way is a container, which also works
on macOS (see [Developing in a container](development-container.md) for the setup):

```bash
docker/run-in-docker.sh 'npm install && dbus-run-session -- .github/scripts/headless-gnome.sh .github/scripts/run-e2e.sh'
```

That builds everything from a clean copy of the sources each time. To work on the driver or the helper, use the
[development container](development-container.md) instead.

To test against a real session with a GPU, use a Linux VM with a KDE or GNOME desktop logged in. Install Node.js, Rust,
the GTK demos, KCalc and GNOME Calculator, copy the sources over, and run the tests from an SSH shell with the
environment of the session (`XDG_RUNTIME_DIR`, `WAYLAND_DISPLAY`, `DBUS_SESSION_BUS_ADDRESS`, `XDG_CURRENT_DESKTOP`,
`APPIUM_LINUX_HELPER`):

```bash
appium driver run linux configure-kde-session   # KDE: once, for the helper you test with
npm run kde-test                                # KDE
appium driver run linux configure-gnome-session # GNOME: then log in again
.github/scripts/run-e2e.sh                      # GNOME
```

## New desktop versions

GNOME Shell loads the window extension only if `native/shell-extension/metadata.json` lists its major version, and GNOME
releases one in March and one in September. The functional test images are not written down: the job `prepare_matrix`
of `functional-test.yml` runs `.github/scripts/test-matrix.mjs`, which reads the GNOME Shell and KWin versions from
`ubuntu:devel`, `ubuntu:rolling` and `ubuntu:latest`.

- GNOME and KDE each run on `ubuntu:devel` (the newest desktop, without holding a pull request back) and on the newest
  Ubuntu image whose desktop is older than that, which a pull request has to pass.
- GNOME also runs on AlmaLinux (`docker/Dockerfile.rhel`) for the RHEL family, without holding a pull request back. Its
  `gnome-calculator` has no accessibility ids, so only the tests in `RHEL_TESTS` of the script run there.

A new Ubuntu release needs no change. When the `devel` run fails, or has a newer GNOME Shell than the metadata lists,
check the extension against it and list the version. Try an image locally with
`BASE_IMAGE=ubuntu:devel docker/run-in-docker.sh '...'`, and `DOCKERFILE=Dockerfile.rhel BASE_IMAGE=almalinux:latest`
for AlmaLinux.

## Versions

The helper and the streamer carry the version of the driver. Never edit `version` in `native/helper/Cargo.toml`,
`native/streamer/Cargo.toml` or `native/Cargo.lock`: the release bumps `package.json`, and its `version` script
(`.github/scripts/sync-helper-version.mjs`) copies the number to them.

## Regenerating the AT-SPI tables

`lib/atspi/roles.ts` and `states.ts` are generated from libatspi with `scripts/gen-atspi-tables.py` (needs PyGObject).
Roles added in newer libatspi releases show up as `role-<id>` until the tables are regenerated.
