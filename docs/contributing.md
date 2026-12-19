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
- `native/`: the Rust helper (input injection through libei and KWin, window geometry through KWin and the GNOME Shell extension in `native/shell-extension`; capture is planned).
- `prebuilds/`: the helper binaries per `<platform>-<arch>`. Not in git: CI builds them and the release ships them.
- `docker/`, `.github/scripts/`: headless test environment and the development container.

## Tests

```bash
npm test          # unit tests; the AT-SPI logic runs against a fake D-Bus transport, also on macOS
npm run lint && npm run format:check
cargo test --manifest-path native/Cargo.toml
```

Functional tests need a Linux session with AT-SPI and GNOME Calculator. The easiest way is the container:

```bash
export DOCKER_HOST=unix://$HOME/.colima/default/docker.sock   # Colima on macOS
docker/run-in-docker.sh 'npm install && dbus-run-session -- .github/scripts/headless-gnome.sh .github/scripts/run-e2e.sh'
```

That command builds everything from a clean copy of the sources each time. To work on the driver or the helper, use the
development container below.

To test against a real session, with the compositor drawing on a GPU, use a Linux VM that has a KDE or a GNOME desktop
logged in (a VM of VirtualBox with 3D acceleration worked). Install Node.js, Rust, the GTK demos, KCalc and GNOME
Calculator, copy the sources over, and run the tests from an SSH shell with the environment of the session
(`XDG_RUNTIME_DIR`, `WAYLAND_DISPLAY`, `DBUS_SESSION_BUS_ADDRESS`, `XDG_CURRENT_DESKTOP`, `APPIUM_LINUX_HELPER`):

```bash
appium driver run linux configure-kde-session   # KDE: once, for the helper you test with
npm run kde-test                                # KDE
appium driver run linux configure-gnome-session # GNOME: then log in again
.github/scripts/run-e2e.sh                           # GNOME
```

The tests read the size of the screen from the session, so a VM window of any size works.

### New desktop versions

GNOME Shell loads the window extension only if `native/shell-extension/metadata.json` lists its major version, and GNOME
releases one in March and one in September. The images of the functional tests are not written down: the job
`prepare_matrix` of `functional-test.yml` runs `.github/scripts/test-matrix.mjs`, which reads the versions of GNOME Shell and
KWin from `ubuntu:devel`, `ubuntu:rolling` and `ubuntu:latest`. GNOME and KDE each run on `ubuntu:devel`, which has the
newest desktop that Ubuntu packages, without holding a pull request back, and on the newest Ubuntu image whose desktop
is older than that one, which a pull request needs to pass. GNOME also runs, without holding a pull request back, on
AlmaLinux (`docker/Dockerfile.rhel`) for the RHEL family; its `gnome-calculator` has no accessibility ids, so only the
tests that do not look them up run there (`RHEL_TESTS` of the script). A new Ubuntu release therefore needs no change.
When the `devel` run fails, or has a newer GNOME Shell than the metadata lists, check the extension against it and list
the version. Try an image locally with `BASE_IMAGE=ubuntu:devel docker/run-in-docker.sh '...'`, and
`DOCKERFILE=Dockerfile.rhel BASE_IMAGE=almalinux:latest` for AlmaLinux.

## Versions

The helper carries the version of the driver. Never edit `version` in `native/Cargo.toml` or `native/Cargo.lock`:
the release bumps `package.json`, and its `version` script (`.github/scripts/sync-helper-version.mjs`) copies the number
to both files, which the release commit includes.

## Developing on macOS

The driver talks to the accessibility bus and the native helper to the compositor, so both need Linux. The TypeScript
unit tests (`npm test`) and the helper's unit tests (`cargo test`) run on macOS as they are, but everything that
needs a desktop session runs in a container: `docker/dev.sh` starts one with a headless GNOME session (GNOME Shell with the window extension, AT-SPI,
GNOME Calculator, KCalc, KWin, the GTK 4 demos, Node.js, Rust with `rustfmt` and `clippy`).

### Setup

1. Install a container runtime, for example [Colima](https://github.com/abiosoft/colima) with the Docker CLI
   (`brew install colima docker`), or Docker Desktop. Give the VM at least 4 CPUs, 6 GiB of memory and 40 GB of disk:
   `colima start --cpu 4 --memory 6 --disk 40`.
2. With Colima, point the Docker CLI at it: `export DOCKER_HOST=unix://$HOME/.colima/default/docker.sock`.
3. Keep the repository under your home directory. Colima shares only that with the VM, so a clone in `/tmp` is empty
   inside the container.

The image is Linux for the architecture of the Mac (arm64 on Apple Silicon), which is what the helper's CI builds too.

### Working in the container

```bash
docker/dev.sh                                 # a shell in a headless GNOME session; leave it with `exit`
docker/dev.sh npm install                     # once, and after a change of the dependencies
docker/dev.sh bash -c 'npm run build && npm test'
docker/dev.sh cargo test --manifest-path native/Cargo.toml
docker/dev.sh cargo clippy --manifest-path native/Cargo.toml --all-targets
docker/dev.sh .github/scripts/run-e2e.sh           # builds the helper, starts Appium and runs the functional tests
E2E_TEST_FILES=build/test/functional/helper-input.test.js docker/dev.sh .github/scripts/run-e2e.sh   # only these files
```

The repository is mounted, so edits in your editor on macOS are seen at once. The Linux build output does not mix with
the macOS one: `node_modules`, `native/target` and the cargo cache live in Docker volumes
(`appium-linux-driver-dev-*`), so a rebuild only compiles what changed. Inside the shell, apps start in the
session as on a desktop, for example `gnome-calculator &` or `kcalc &`, and `appium` and the helper
(`native/target/debug/appium-linux-helper`; set `APPIUM_LINUX_HELPER` to use it) can talk to them. Format and lint on macOS as usual
(`npm run format:check`, `npm run lint`, `cargo fmt --check` in `native/`), or run them in the container.

To work in a KDE session instead (KWin and KCalc are installed), start it with `DEV_SESSION=kwin docker/dev.sh`. The
tests that need KWin run with `docker/dev.sh` too, in a KDE session:

```bash
DEV_SESSION=kwin docker/dev.sh .github/scripts/run-kde-e2e.sh
```

The images are built on the first run only. After a change of `docker/Dockerfile` or `docker/Dockerfile.dev`, or to get
newer packages, build them again with `docker/dev.sh --build`.

To start over, remove the volumes: `docker volume rm $(docker volume ls -q --filter name=appium-linux-driver-dev)`.

### Troubleshooting

- `error getting credentials ... docker-credential-desktop`: the Docker config of the Mac refers to a credential helper
  that Colima does not have. Use an empty config for this shell: `export DOCKER_CONFIG=$(mktemp -d)`.
- `no space left on device`: the images and volumes fill the VM disk. Remove what is unused (`docker image prune -f`,
  `docker builder prune -f`) or grow the disk with `colima start --disk 60`.
- A container sees an empty or missing directory: the path is not under your home directory, see the setup.
- The first run builds two images and downloads the toolchains, which takes a few minutes. Later runs start at once.

## Regenerating the AT-SPI tables

`lib/atspi/roles.ts` and `states.ts` are generated from libatspi with `scripts/gen-atspi-tables.py`
(needs PyGObject). Roles added in newer libatspi releases show up as `role-<id>` until the tables are
regenerated.
