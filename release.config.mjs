import releaseConfig from '@appium/semantic-release-config';

// Publishing is handled by a separate CI step against a staged, bundled package (see
// appium/appium-workflows's publish-npm-bundle action), so the npm plugin only bumps
// package.json's version here and does not itself publish. Its `npm version` also runs the `version` script,
// which copies that version to the native helper and streamer; the changed files are committed with the release.
const config = releaseConfig({
  extraGitAssets: ['native/helper/Cargo.toml', 'native/streamer/Cargo.toml', 'native/Cargo.lock'],
});
config.plugins = config.plugins.map((plugin) =>
  plugin === '@semantic-release/npm' ? ['@semantic-release/npm', {npmPublish: false}] : plugin,
);

export default config;
