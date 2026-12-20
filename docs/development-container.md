---
hide:
  - navigation
  - toc

title: Developing in a container
---

The driver talks to the accessibility bus and the native helper to the compositor, so both need Linux. The TypeScript
unit tests (`npm test`) and the helper's unit tests (`cargo test`) run on macOS as they are, but everything that needs a
desktop session runs in a container: `docker/dev.sh` starts one with a headless GNOME session (GNOME Shell with the
window extension, AT-SPI, GNOME Calculator, KCalc, KWin, the GTK 4 demos, Node.js and Rust).

## Setup

1. Install a container runtime, for example [Colima](https://github.com/abiosoft/colima) with the Docker CLI
   (`brew install colima docker`), or Docker Desktop. Give the VM at least 4 CPUs, 6 GiB of memory and 40 GB of disk:
   `colima start --cpu 4 --memory 6 --disk 40`.
2. With Colima, point the Docker CLI at it: `export DOCKER_HOST=unix://$HOME/.colima/default/docker.sock`.
3. Keep the repository under your home directory. Colima shares only that with the VM, so a clone in `/tmp` is empty
   inside the container.

The image is Linux for the architecture of the Mac (arm64 on Apple Silicon), which is what CI builds too.

## Working in the container

```bash
docker/dev.sh                                 # a shell in a headless GNOME session; leave it with `exit`
docker/dev.sh npm install                     # once, and after a change of the dependencies
docker/dev.sh bash -c 'npm run build && npm test'
docker/dev.sh cargo test --manifest-path native/Cargo.toml
docker/dev.sh .github/scripts/run-e2e.sh      # builds the helper, starts Appium and runs the functional tests
E2E_TEST_FILES=build/test/functional/helper-input.test.js docker/dev.sh .github/scripts/run-e2e.sh   # only these files
```

The repository is mounted, so edits on macOS are seen at once. `node_modules`, `native/target` and the cargo cache live in
Docker volumes (`appium-linux-driver-dev-*`), so the Linux build does not mix with the macOS one. Inside the shell, apps
start in the session as on a desktop (`gnome-calculator &`), and `appium` and the helper
(`native/target/debug/appium-linux-helper`; set `APPIUM_LINUX_HELPER` to use it) can talk to them.

For a KDE session (KWin and KCalc are installed), set `DEV_SESSION=kwin`; the tests that need KWin run there:

```bash
DEV_SESSION=kwin docker/dev.sh .github/scripts/run-kde-e2e.sh
```

The images are built on the first run only. After a change of `docker/Dockerfile` or `docker/Dockerfile.dev`, or to get
newer packages, run `docker/dev.sh --build`. To start over, remove the volumes:
`docker volume rm $(docker volume ls -q --filter name=appium-linux-driver-dev)`.

## Troubleshooting

- `error getting credentials ... docker-credential-desktop`: the Docker config of the Mac refers to a credential helper
  that Colima does not have. Use an empty config for this shell: `export DOCKER_CONFIG=$(mktemp -d)`.
- `no space left on device`: remove what is unused (`docker image prune -f`, `docker builder prune -f`) or grow the disk
  with `colima start --disk 60`.
- A container sees an empty or missing directory: the path is not under your home directory.
- The first run builds two images and downloads the toolchains, which takes a few minutes.
