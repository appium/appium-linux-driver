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
  'linux: startMediaStream': {
    command: 'linuxStartMediaStream',
    params: {
      optional: [
        'kind',
        'fps',
        'quality',
        'scale',
        'displayId',
        'idleHeartbeatMs',
        'codec',
        'bitrate',
        'batchMs',
        'audio',
      ],
    },
  },
  'linux: stopMediaStream': {
    command: 'linuxStopMediaStream',
    params: {required: ['streamId']},
  },
  'linux: getMediaStreamCapabilities': {
    command: 'linuxGetMediaStreamCapabilities',
    params: {},
  },
  'linux: getContexts': {
    command: 'linuxGetContexts',
    params: {optional: ['waitForWebviewMs']},
  },
  'linux: launchApp': {
    command: 'linuxLaunchApp',
    params: {optional: ['appPath', 'processId', 'arguments', 'environment']},
  },
  'linux: activateApp': {
    command: 'linuxActivateApp',
    params: {optional: ['appPath', 'processId']},
  },
  'linux: terminateApp': {
    command: 'linuxTerminateApp',
    params: {optional: ['appPath', 'processId']},
  },
  'linux: queryAppState': {
    command: 'linuxQueryAppState',
    params: {optional: ['appPath', 'processId']},
  },
  'linux: listApplications': {
    command: 'linuxListApplications',
    params: {},
  },
} as const satisfies ExecuteMethodMap<any>;
