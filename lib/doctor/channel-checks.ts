import type {AppiumLogger, DoctorCheckResult} from '@appium/types';
import {console as cliConsole, doctor} from 'appium/support.js';

import {HelperClient, HelperRequestError, resolveHelperPath} from '../helper/index.js';
import {CONFIGURE_GNOME} from './constants.js';
import {systemProbe} from './probe.js';
import type {Probe} from './probe.js';
import {OptionalSessionCheck} from './session-check.js';

/** Above the longest that the helper itself waits for the compositor (20 s), so that its own error comes first */
const CHANNEL_TIMEOUT_MS = 25_000;

/** What a helper request answers; the part that the channel check reads */
export interface ChannelHelper {
  readonly running: boolean;
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  stop(): Promise<void>;
}

/**
 * Asks the helper for each channel to the compositor, which tells what works end to end in this session. It reads the
 * clipboard (without showing it), takes a one-pixel screenshot and opens the input channel of the compositor.
 */
export class OptionalSessionChannelsCheck extends OptionalSessionCheck {
  constructor(
    probe: Probe = systemProbe,
    private readonly startHelper: (log: AppiumLogger) => ChannelHelper | null = (log) => {
      const helper = resolveHelperPath();
      return helper ? HelperClient.start(helper, log) : null;
    },
    private readonly timeoutMs = CHANNEL_TIMEOUT_MS,
  ) {
    super(probe);
  }

  /** Runs the check */
  async diagnose(): Promise<DoctorCheckResult> {
    const helper = this.startHelper(this.log);
    if (!helper) {
      return doctor.okOptional('Skipped: there is no native helper to ask');
    }
    if (!helper.running) {
      await helper.stop();
      return doctor.nokOptional('The native helper did not start, so the channels were not asked');
    }
    const works: string[] = [];
    const fails: string[] = [];
    const notAsked: string[] = [];
    try {
      for (const {name, method, params} of CHANNELS) {
        if (!helper.running) {
          notAsked.push(name);
          continue;
        }
        try {
          const answer = await this.ask(helper, method, params);
          works.push(`${name} (${answer?.backend ?? 'ok'})`);
        } catch (e) {
          fails.push(`${name}: ${describeFailure(e)}`);
          if (!(e instanceof HelperRequestError)) {
            // The helper did not start, died or did not answer: the rest would only repeat it
            await helper.stop();
          }
        }
      }
    } finally {
      await helper.stop();
    }
    const summary = `Working: ${works.join(', ') || 'none'}`;
    return fails.length === 0
      ? doctor.okOptional(summary)
      : doctor.nokOptional(
          `${summary}. Not working: ${fails.join('; ')}` +
            (notAsked.length > 0 ? `. Not checked, since the helper stopped: ${notAsked.join(', ')}` : ''),
        );
  }

  /** @returns What the user should do to make the check pass */
  async fix(): Promise<string> {
    return (
      'Run Appium in the desktop session that the apps run in. On GNOME install the extension with ' +
      `${cliConsole.styleText('bold', CONFIGURE_GNOME)} and log out and in (it also switches off hot corners and ` +
      `animations; ${cliConsole.styleText('bold', '-- --keep-settings')} leaves those alone); see the guides of the ` +
      'driver for the rest'
    );
  }

  private async ask(
    helper: ChannelHelper,
    method: string,
    params: Record<string, unknown>,
  ): Promise<{backend?: string}> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        helper.request<{backend?: string}>(method, params),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer in ${this.timeoutMs / 1000} s`)), this.timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
/** Instance registered in the driver's doctor checks */
export const optionalSessionChannelsCheck = new OptionalSessionChannelsCheck();

/** The requests that show which compositor channel works: its name, the request and the parameters */
const CHANNELS: {name: string; method: string; params: Record<string, unknown>}[] = [
  {name: 'input', method: 'input.info', params: {}},
  {name: 'windows', method: 'window.list', params: {}},
  // A single pixel is enough to show that the compositor takes pictures
  {name: 'screenshots', method: 'capture.screenshot', params: {area: {x: 0, y: 0, width: 1, height: 1}}},
  {name: 'clipboard', method: 'clipboard.getText', params: {}},
];

function describeFailure(e: unknown): string {
  const message =
    e instanceof HelperRequestError ? e.message.replace(/ \(helper error -?\d+\)$/, '') : (e as Error).message;
  return message.length > 300 ? `${message.slice(0, 300)}...` : message;
}
