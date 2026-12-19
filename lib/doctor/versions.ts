import path from 'node:path';

import type {Probe} from './probe.js';

/** @returns The major version of a `gnome-shell --version` output such as `GNOME Shell 50.1`, or null */
export function parseGnomeShellVersion(output: string | null): number | null {
  const major = /GNOME Shell (\d+)/.exec(output ?? '')?.[1];
  return major ? Number(major) : null;
}

/** @returns The version of a `kwin_wayland --version` output such as `kwin 6.5.2` as [major, minor, patch], or null */
export function parseKWinVersion(output: string | null): [number, number, number] | null {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(output ?? '');
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : null;
}

/** @returns Whether the version is the same as or newer than the other, compared part by part */
export function isSameOrNewer(version: number[], other: number[]): boolean {
  for (let i = 0; i < other.length; i++) {
    if (version[i] !== other[i]) {
      return version[i] > other[i];
    }
  }
  return true;
}

/** @returns The versions of GNOME Shell that the content of a `metadata.json` lists, or null if it has none */
export function parseShellVersions(metadata: string | null): number[] | null {
  try {
    const versions = (JSON.parse(metadata ?? '')['shell-version'] as unknown[]).map((v) =>
      Number.parseInt(String(v), 10),
    );
    return versions.every(Number.isInteger) ? versions : null;
  } catch {
    return null;
  }
}

/** @returns The versions of GNOME Shell that the `metadata.json` in the directory lists, or null if it cannot be read */
export async function readShellVersions(probe: Probe, directory: string): Promise<number[] | null> {
  return parseShellVersions(await probe.readText(path.join(directory, 'metadata.json')));
}
