// Install hook: keeps the prebuilt helper if it runs on this host, otherwise builds it with cargo. The same for the
// streamer, which needs libpipewire to run and to build. Never fails the install: both are optional (the helper is for
// pointer/keyboard input and capture, the streamer for the stream of the screen, which falls back to screenshots).
import {spawnSync} from 'node:child_process';
import {chmodSync, existsSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const BINARY = 'appium-linux-helper';
const STREAMER = 'appium-linux-streamer';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const prebuilt = path.join(root, 'prebuilds', `${process.platform}-${process.arch}`, BINARY);
const compiled = path.join(root, 'native', 'target', 'release', BINARY);
const prebuiltStreamer = path.join(root, 'prebuilds', `${process.platform}-${process.arch}`, STREAMER);
const compiledStreamer = path.join(root, 'native', 'target', 'release', STREAMER);

function log(message) {
  process.stderr.write(`@appium/linux-driver: ${message}\n`);
}

/** Runs the binary and checks that it answers the version request, which catches foreign architectures and glibc */
function isWorking(file) {
  if (!existsSync(file)) {
    return false;
  }
  try {
    chmodSync(file, 0o755);
  } catch {
    // read-only location; the run below decides
  }
  const result = spawnSync(file, [], {input: '{"id":1,"method":"version"}\n', encoding: 'utf8', timeout: 5000});
  return result.status === 0 && result.stdout.includes('"protocol"');
}

function runInstallHook() {
  if (process.platform !== 'linux' || process.env.APPIUM_LINUX_SKIP_HELPER_BUILD) {
    return;
  }
  // A git checkout is a development setup: `npm run build:helper` builds the helper there
  if (existsSync(path.join(root, '.git')) && !process.env.APPIUM_LINUX_FORCE_HELPER_BUILD) {
    return;
  }
  if (!process.env.APPIUM_LINUX_HELPER) {
    installHelper();
  }
  if (!process.env.APPIUM_LINUX_STREAMER) {
    installStreamer();
  }
}

function hasCargo() {
  return spawnSync('cargo', ['--version'], {stdio: 'ignore'}).status === 0;
}

function installHelper() {
  if (isWorking(prebuilt) || isWorking(compiled)) {
    return;
  }
  const hasPrebuilt = existsSync(prebuilt);
  log(
    hasPrebuilt
      ? `the prebuilt helper does not run on this host (${process.platform}-${process.arch}); building it from source`
      : `there is no prebuilt helper for ${process.platform}-${process.arch}; building it from source`,
  );
  if (!hasCargo()) {
    log('cargo (Rust 1.89 or newer) was not found, so the native helper is not available.');
    log('Pointer/keyboard input and screen capture will not work. Install Rust and run `npm run build:helper`.');
    return;
  }
  const build = spawnSync(
    'cargo',
    ['build', '--release', '--locked', '--manifest-path', path.join(root, 'native', 'Cargo.toml')],
    {
      stdio: 'inherit',
    },
  );
  if (build.status !== 0 || !isWorking(compiled)) {
    log('building the native helper failed; it will not be available. See the output above.');
  }
}

/** The streamer is checked only if one is shipped: without it the stream of the screen takes screenshots, as before */
function installStreamer() {
  if (!existsSync(prebuiltStreamer) || isWorking(prebuiltStreamer) || isWorking(compiledStreamer)) {
    return;
  }
  // A prebuilt streamer that does not start has no libpipewire to load: building it needs the development files of it
  const canBuild =
    hasCargo() &&
    spawnSync('pkg-config', ['--atleast-version=0.3.65', 'libpipewire-0.3'], {stdio: 'ignore'}).status === 0;
  if (!canBuild) {
    log(
      'the streamer does not run on this host (it needs glibc 2.39 and libpipewire); the screen is streamed as screenshots instead.',
    );
    return;
  }
  log('the prebuilt streamer does not run on this host; building it from source');
  const build = spawnSync(
    'cargo',
    ['build', '--release', '--locked', '-p', STREAMER, '--manifest-path', path.join(root, 'native', 'Cargo.toml')],
    {stdio: 'inherit'},
  );
  if (build.status !== 0 || !isWorking(compiledStreamer)) {
    log('building the streamer failed; the screen is streamed as screenshots instead. See the output above.');
  }
}

runInstallHook();
