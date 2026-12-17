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
- `native/`: the Rust helper (input and capture; only the protocol skeleton exists yet).
- `prebuilds/`: the helper binaries per `<platform>-<arch>`. Not in git: CI builds them and the release ships them.
- `docker/`, `scripts/ci/`: headless test environment.

## Tests

```bash
npm test          # unit tests; the AT-SPI logic runs against a fake D-Bus transport, also on macOS
npm run lint && npm run format:check
cargo test --manifest-path native/Cargo.toml
```

Functional tests need a Linux session with AT-SPI and GNOME Calculator. The easiest way is the container:

```bash
export DOCKER_HOST=unix://$HOME/.colima/default/docker.sock   # Colima on macOS
docker/run-in-docker.sh 'npm install && dbus-run-session -- scripts/ci/headless-gnome.sh scripts/ci/run-e2e.sh'
```

## Regenerating the AT-SPI tables

`lib/atspi/roles.ts` and `states.ts` are generated from libatspi with `scripts/gen-atspi-tables.py`
(needs PyGObject). Roles added in newer libatspi releases show up as `role-<id>` until the tables are
regenerated.
