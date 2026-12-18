import type {ExecuteMethodMap} from '@appium/types';

/** The `linux:` extension commands and the driver methods that implement them */
export const executeMethodMap = {
  'linux: scroll': {
    command: 'linuxScroll',
    params: {optional: ['elementId', 'x', 'y', 'deltaX', 'deltaY', 'duration']},
  },
  'linux: windowScreenshot': {
    command: 'linuxTakeWindowScreenshot',
    params: {},
  },
  'linux: getClipboard': {
    command: 'linuxGetClipboard',
    params: {optional: ['contentType']},
  },
  'linux: setClipboard': {
    command: 'linuxSetClipboard',
    params: {required: ['content'], optional: ['contentType']},
  },
  'linux: listApplications': {
    command: 'linuxListApplications',
    params: {},
  },
} as const satisfies ExecuteMethodMap<any>;
