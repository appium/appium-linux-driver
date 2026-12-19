import type {Probe} from '../../lib/doctor/probe.js';

export interface Host {
  env?: NodeJS.ProcessEnv;
  commands?: Record<string, string>;
  files?: Record<string, string>;
  directories?: string[];
  /** Links to files of `files`, by the real path they resolve to */
  links?: Record<string, string>;
}

/** A host that has only what the test gives it */
export function createProbe({env = {}, commands = {}, files = {}, directories = [], links = {}}: Host): Probe {
  return {
    env,
    uid: '1000',
    run: async (command, args) => commands[[command, ...args].join(' ')] ?? null,
    readText: async (path) => files[path] ?? null,
    isWritableDirectory: async (path) => directories.includes(path),
    exists: async (path) =>
      directories.includes(path) || path in files || Object.keys(files).some((file) => file.startsWith(`${path}/`)),
    resolveRealPath: async (path) => links[path] ?? (directories.includes(path) || path in files ? path : null),
    listDirectory: async (directory) => [
      ...new Set(
        Object.keys(files)
          .filter((file) => file.startsWith(`${directory}/`))
          .map((file) => file.slice(directory.length + 1).split('/')[0]),
      ),
    ],
    findDesktopFiles: async (directory) =>
      Object.keys(files).filter((file) => file.startsWith(`${directory}/`) && file.endsWith('.desktop')),
  };
}
