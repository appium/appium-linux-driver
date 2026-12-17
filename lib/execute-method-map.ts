import type {ExecuteMethodMap} from '@appium/types';

/** The `linux:` extension commands and the driver methods that implement them */
export const executeMethodMap = {
  'linux: listApplications': {
    command: 'linuxListApplications',
    params: {},
  },
} as const satisfies ExecuteMethodMap<any>;
