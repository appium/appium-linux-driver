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
  'linux: screenshots': {
    command: 'linuxTakeScreenshots',
    params: {optional: ['displayId']},
  },
  'linux: getClipboard': {
    command: 'linuxGetClipboard',
    params: {},
  },
  'linux: setClipboard': {
    command: 'linuxSetClipboard',
    params: {required: ['content']},
  },
  'linux: listDisplays': {
    command: 'linuxListDisplays',
    params: {},
  },
  'linux: listApplications': {
    command: 'linuxListApplications',
    params: {},
  },
} as const satisfies ExecuteMethodMap<any>;
