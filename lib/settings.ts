import {errors} from 'appium/driver.js';

/** Name of the setting that chooses what a find does when it has more matches than the registry holds */
export const ELEMENTS_CACHE_OVERFLOW_POLICY_SETTING = 'elementsCacheOverflowPolicy';

/** Values of `elementsCacheOverflowPolicy`: fail the find, or return the first matches that fit */
export const ELEMENTS_CACHE_OVERFLOW_POLICIES = ['throw', 'truncate'] as const;

/** What a find does when it has more matches than the registry holds */
export type ElementsCacheOverflowPolicy = (typeof ELEMENTS_CACHE_OVERFLOW_POLICIES)[number];

/** The policy that returns the first matches that fit instead of failing the find */
export const TRUNCATE_POLICY: ElementsCacheOverflowPolicy = 'truncate';

/** Values that a session starts with */
export const DEFAULT_SETTINGS = {
  [ELEMENTS_CACHE_OVERFLOW_POLICY_SETTING]: 'throw' as ElementsCacheOverflowPolicy,
} satisfies Record<string, unknown>;

/**
 * Called before a setting changes; a rejected value leaves the previous one in place.
 *
 * @throws {errors.InvalidArgumentError} If the setting does not accept the value
 */
export function validateSetting(name: string, value: unknown): void {
  if (name === ELEMENTS_CACHE_OVERFLOW_POLICY_SETTING && !isOverflowPolicy(value)) {
    throw new errors.InvalidArgumentError(
      `'${name}' must be one of ${ELEMENTS_CACHE_OVERFLOW_POLICIES.map((p) => `'${p}'`).join(', ')}; got ${JSON.stringify(value)}`,
    );
  }
}

/** @returns The value of `elementsCacheOverflowPolicy` in the settings of a session */
export function readElementsCacheOverflowPolicy(settings: {
  getSettings(): Record<string, unknown>;
}): ElementsCacheOverflowPolicy {
  const value = settings.getSettings()[ELEMENTS_CACHE_OVERFLOW_POLICY_SETTING];
  return isOverflowPolicy(value) ? value : DEFAULT_SETTINGS[ELEMENTS_CACHE_OVERFLOW_POLICY_SETTING];
}

function isOverflowPolicy(value: unknown): value is ElementsCacheOverflowPolicy {
  return ELEMENTS_CACHE_OVERFLOW_POLICIES.includes(value as ElementsCacheOverflowPolicy);
}
