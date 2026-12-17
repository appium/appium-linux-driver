import type {ExecuteMethodMap} from '@appium/types';

export const executeMethodMap = {
  'linux: listApplications': {
    command: 'linuxListApplications',
    params: {},
  },
} as const satisfies ExecuteMethodMap<any>;
