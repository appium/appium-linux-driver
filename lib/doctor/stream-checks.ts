import type {AppiumLogger, DoctorCheckResult, IDoctorCheck} from '@appium/types';
import {doctor} from 'appium/support.js';

import {HelperClient, STREAMER_PROTOCOL, resolveStreamerPath} from '../helper/index.js';

/** What a streamer process does for the check */
export interface CheckedStreamer {
  request<T = unknown>(method: string): Promise<T>;
  stop(): Promise<void>;
}

/**
 * Checks that the streamer, which streams the screen through PipeWire, runs and has a way to stream in this session.
 * It is optional: without it the screen is streamed as screenshots, which are taken one after the other.
 */
export class OptionalScreenStreamCheck implements IDoctorCheck {
  log!: AppiumLogger;

  /** @param startStreamer - Starts the streamer; null if it is not installed. Tests replace it. */
  constructor(
    private readonly startStreamer: (log: AppiumLogger) => {path: string; process: CheckedStreamer} | null = (log) => {
      const path = resolveStreamerPath();
      return path ? {path, process: HelperClient.start(path, log, [], 'streamer')} : null;
    },
  ) {}

  /** Runs the check */
  async diagnose(): Promise<DoctorCheckResult> {
    const started = this.startStreamer(this.log);
    if (!started) {
      return doctor.okOptional(
        'There is no streamer (appium-linux-streamer), so the screen is streamed as screenshots, which is slower',
      );
    }
    const {path, process} = started;
    try {
      const info = await process.request<{version: string; protocol: number}>('version');
      if (!(info.protocol >= STREAMER_PROTOCOL)) {
        return doctor.nokOptional(
          `The streamer ${info.version} at '${path}' speaks protocol ${info.protocol}, but the driver needs ${STREAMER_PROTOCOL}. Update or rebuild it`,
        );
      }
      const capabilities = await process.request<{source?: string | null; unavailable?: string | null}>('capabilities');
      return capabilities.source
        ? doctor.okOptional(
            `The streamer ${info.version} (protocol ${info.protocol}) can stream the screen of ${capabilities.source} at '${path}'`,
          )
        : doctor.nokOptional(
            `The streamer ${info.version} at '${path}' runs, but this session cannot be streamed: ${capabilities.unavailable ?? 'no reason was given'}. The screen is streamed as screenshots`,
          );
    } catch (e) {
      return doctor.nokOptional(
        `The streamer at '${path}' does not run: ${(e as Error).message}. It needs libpipewire; the screen is streamed as screenshots`,
      );
    } finally {
      await process.stop();
    }
  }

  /** The streamer cannot be repaired from here: it needs libpipewire, or a permission of the compositor */
  hasAutofix(): boolean {
    return false;
  }

  /** @throws {Error} Always: there is nothing to fix automatically */
  async fix(): Promise<string | null> {
    throw new Error('There is nothing to fix automatically');
  }

  /** Whether a failure only degrades the driver */
  isOptional(): boolean {
    return true;
  }
}

/** Instance registered in the driver's doctor checks; its name puts it before the channels, which show the result of the rest */
export const optionalScreenStreamCheck = new OptionalScreenStreamCheck();
