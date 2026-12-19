import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';

import {getDataDirectories} from '../../lib/doctor/data-directories.js';

describe('getDataDirectories', () => {
  it('gives the directory of the user, then the defaults of the specification', () => {
    assert.deepEqual(getDataDirectories({HOME: '/home/u'}), ['/home/u/.local/share', '/usr/local/share', '/usr/share']);
  });

  it('takes the variables as they are set', () => {
    assert.deepEqual(getDataDirectories({XDG_DATA_HOME: '/data', XDG_DATA_DIRS: '/a:/b'}), ['/data', '/a', '/b']);
  });

  it('treats a variable that is set but empty as unset', () => {
    const [home, ...rest] = getDataDirectories({XDG_DATA_HOME: '', XDG_DATA_DIRS: '', HOME: '/home/u'});
    assert.equal(home, '/home/u/.local/share');
    assert.deepEqual(rest, ['/usr/local/share', '/usr/share']);
  });

  it('ignores relative entries', () => {
    assert.deepEqual(getDataDirectories({XDG_DATA_HOME: 'rel', XDG_DATA_DIRS: 'x:/a::y/z', HOME: '/h'}), [
      '/h/.local/share',
      '/a',
    ]);
  });

  it('falls back to the home directory of the account without HOME', () => {
    assert.equal(getDataDirectories({})[0], path.join(os.homedir(), '.local', 'share'));
  });
});
