import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import * as checks from '../../lib/doctor/index.js';

describe('doctor checks', () => {
  // Appium runs the checks in the order of the export names of the module that package.json lists
  it('runs the required checks first and the channels, which show the result of the rest, last', () => {
    const names = Object.values(checks)
      .filter((x) => typeof (x as {diagnose?: unknown})?.diagnose === 'function')
      .map((x) => x.constructor.name);
    assert.deepEqual(names, [
      'AtspiBusCheck',
      'LinuxPlatformCheck',
      'OptionalAtspiPackageCheck',
      'OptionalCompositorCheck',
      'OptionalDisplaySessionCheck',
      'OptionalEnvironmentCheck',
      'OptionalGnomeExtensionCheck',
      'OptionalGnomeSessionCheck',
      'OptionalHelperCheck',
      'OptionalKdeAuthorizationCheck',
      'OptionalKdeDecorationCheck',
      'OptionalScreenStreamCheck',
      'OptionalScreenVideoCheck',
      'OptionalScreenVideoSoundCheck',
      'OptionalSessionChannelsCheck',
    ]);
  });

  it('has the required checks only for the host and the accessibility bus', () => {
    const required = Object.values(checks)
      .filter((x) => typeof (x as {isOptional?: unknown})?.isOptional === 'function')
      .filter((x) => !(x as {isOptional(): boolean}).isOptional())
      .map((x) => x.constructor.name);
    assert.deepEqual(required, ['AtspiBusCheck', 'LinuxPlatformCheck']);
  });
});
