/** Where an invalid locator went wrong; see `InvalidLocatorError` */
export interface LocatorErrorDetails {
  /** The locator value that was rejected */
  selector?: string;
  /** Offset of the offending character in the selector, counted from 0 */
  position?: number | null;
  /** The locator strategy that the selector was given for */
  strategy?: string | null;
}

/** A locator that cannot be used: unknown strategy, malformed selector, or an expression that fails to evaluate */
export class InvalidLocatorError extends Error {
  readonly reason: string;
  readonly selector: string | null;
  readonly position: number | null;
  readonly strategy: string | null;

  /**
   * @param reason - What is wrong, without the selector
   * @param details - The rejected selector, where in it, and the strategy
   */
  constructor(reason: string, details: LocatorErrorDetails = {}) {
    const {selector = null, position = null, strategy = null} = details;
    super(formatMessage(reason, selector, position, strategy));
    this.name = 'InvalidLocatorError';
    this.reason = reason;
    this.selector = selector;
    this.position = position;
    this.strategy = strategy;
  }

  /** @returns The same error with the strategy that the selector was given for */
  withStrategy(strategy: string): InvalidLocatorError {
    return new InvalidLocatorError(this.reason, {
      selector: this.selector ?? undefined,
      position: this.position,
      strategy,
    });
  }

  /**
   * @param selector - The whole selector that this error's selector is a part of, e.g. a class chain around a predicate
   * @param offset - Where the part starts in the whole selector
   * @returns The same error, located in the whole selector
   */
  rebase(selector: string, offset: number): InvalidLocatorError {
    return new InvalidLocatorError(this.reason, {
      selector,
      position: this.position === null ? null : this.position + offset,
      strategy: this.strategy,
    });
  }
}

function formatMessage(
  reason: string,
  selector: string | null,
  position: number | null,
  strategy: string | null,
): string {
  const subject = ['Invalid', strategy ? `'${strategy}'` : null, 'locator', selector === null ? null : `'${selector}'`];
  const where = position === null ? '' : ` (at position ${position})`;
  return `${subject.filter(Boolean).join(' ')}: ${reason}${where}`;
}
