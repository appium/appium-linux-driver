import type {AppiumLogger, DoctorCheckResult} from '@appium/types';
import {doctor} from 'appium/support.js';

import {HelperClient, STREAMER_PROTOCOL, resolveStreamerPath} from '../helper/index.js';
import {CONFIGURE_KDE} from './constants.js';
import {OptionalSessionCheck} from './session-check.js';

/** What a streamer process does for the check */
export interface CheckedStreamer {
  request<T = unknown>(method: string): Promise<T>;
  stop(): Promise<void>;
}

/** Starts a streamer for a check; null if it is not installed. Tests replace it. */
export type StartCheckedStreamer = (log: AppiumLogger) => {path: string; process: CheckedStreamer} | null;

/** What a session needs to be streamed */
const STREAM_SCREEN =
  'To stream the screen instead of taking screenshots, run Appium in a desktop session with PipeWire and WirePlumber; ' +
  `on KDE up to KWin 6.7 also run ${CONFIGURE_KDE}. The prebuilt streamer needs libpipewire 0.3 and glibc 2.39`;

/** What to install for H.264 video */
const INSTALL_OPENH264 =
  'For H.264 video install OpenH264 2.3 to 2.7: libopenh264-8 (Ubuntu 26.04, Debian 13) or libopenh264-7 ' +
  '(Ubuntu 24.04, Debian 12) with apt; openh264 from the fedora-cisco-openh264 repository with dnf on Fedora (swap ' +
  'it for noopenh264, if that is installed). Or set APPIUM_LINUX_OPENH264, also for the Appium server, to the path of ' +
  'a library';

/** What to install for the audio track */
const INSTALL_FDK_AAC =
  'For audio in video streams install FDK AAC: libfdk-aac2 with apt (in universe on Ubuntu, in non-free on Debian), ' +
  'or fdk-aac-free with dnf on Fedora and the RHEL family. Or set APPIUM_LINUX_FDK_AAC, also for the Appium server, ' +
  'to the path of a library';

/**
 * Checks that the streamer, which streams the screen through PipeWire, runs and has a way to stream in this session.
 * It is optional: without it the screen is streamed as screenshots, which are taken one after the other.
 */
export class OptionalScreenStreamCheck extends OptionalSessionCheck {
  constructor(private readonly startStreamer: StartCheckedStreamer = startBundledStreamer) {
    super();
  }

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

  /** @returns What the user should do to make the check pass */
  async fix(): Promise<string> {
    return STREAM_SCREEN;
  }
}

/** Instance registered in the driver's doctor checks; its name puts it before the channels, which show the result of the rest */
export const optionalScreenStreamCheck = new OptionalScreenStreamCheck();

/**
 * Checks that the streamer can encode H.264 video, which needs the OpenH264 library of the host. Whether the session can
 * be streamed at all, and whether the streamer runs, is what the screen stream check tells.
 */
export class OptionalScreenVideoCheck extends OptionalSessionCheck {
  constructor(private readonly startStreamer: StartCheckedStreamer = startBundledStreamer) {
    super();
  }

  /** Runs the check */
  async diagnose(): Promise<DoctorCheckResult> {
    const started = this.startStreamer(this.log);
    if (!started) {
      return doctor.okOptional('Skipped: there is no streamer, which H.264 video needs (see the screen stream check)');
    }
    try {
      const {video} = await started.process.request<{
        video?: {h264?: {encoder: string} | null; h264Unavailable?: string | null};
      }>('capabilities');
      return video?.h264
        ? doctor.okOptional(`The streamer can encode H.264 video with ${video.h264.encoder}`)
        : doctor.nokOptional(
            `No H.264 video stream: ${video?.h264Unavailable ?? 'this streamer cannot encode it; update or rebuild it'}`,
          );
    } catch {
      return doctor.okOptional('Skipped: the streamer does not run (see the screen stream check)');
    } finally {
      await started.process.stop();
    }
  }

  /** @returns What the user should do to make the check pass */
  async fix(): Promise<string> {
    return INSTALL_OPENH264;
  }
}

/** Instance registered in the driver's doctor checks; its name puts it right after the screen stream check */
export const optionalScreenVideoCheck = new OptionalScreenVideoCheck();

/**
 * Checks that the streamer can add audio to H.264 video, which needs the FDK AAC library of the host. Whether there is an
 * audio output to record shows only when a stream starts.
 */
export class OptionalScreenVideoSoundCheck extends OptionalSessionCheck {
  constructor(private readonly startStreamer: StartCheckedStreamer = startBundledStreamer) {
    super();
  }

  /** Runs the check */
  async diagnose(): Promise<DoctorCheckResult> {
    const started = this.startStreamer(this.log);
    if (!started) {
      return doctor.okOptional('Skipped: there is no streamer, which audio needs (see the screen stream check)');
    }
    try {
      const {video, audio, audioUnavailable} = await started.process.request<{
        video?: {h264?: object | null};
        audio?: object | false | null;
        audioUnavailable?: string | null;
      }>('capabilities');
      if (!audio) {
        return doctor.nokOptional(
          `No audio in video streams: ${audioUnavailable ?? 'this streamer cannot encode it; update or rebuild it'}`,
        );
      }
      return video?.h264
        ? doctor.okOptional('The streamer can add AAC audio to video, with FDK AAC')
        : doctor.okOptional('Skipped: audio comes with H.264 video, which is missing (see the screen video check)');
    } catch {
      return doctor.okOptional('Skipped: the streamer does not run (see the screen stream check)');
    } finally {
      await started.process.stop();
    }
  }

  /** @returns What the user should do to make the check pass */
  async fix(): Promise<string> {
    return INSTALL_FDK_AAC;
  }
}

/** Instance registered in the driver's doctor checks; its name puts it right after the screen video check */
export const optionalScreenVideoSoundCheck = new OptionalScreenVideoSoundCheck();

function startBundledStreamer(log: AppiumLogger): ReturnType<StartCheckedStreamer> {
  const path = resolveStreamerPath();
  return path ? {path, process: HelperClient.start(path, log, [], 'streamer')} : null;
}
