import type {CompositorWindow} from '../helper/index.js';

/** The result of `matchWindow`: the window, or why none could be told */
export type WindowMatch = {window: CompositorWindow} | {problem: string; ambiguous: boolean};

/**
 * Finds the window of the compositor that an AT-SPI window stands for: they share the process and the title, and
 * the size tells apart windows with one title.
 *
 * @param windows - The windows of the application's process
 * @param name - The name of the AT-SPI window, which is its title
 * @param size - The size that AT-SPI reports for it, which is the size of the content area; null if unknown
 */
export function matchWindow(
  windows: CompositorWindow[],
  name: string,
  size: {width: number; height: number} | null,
): WindowMatch {
  const own = windows.filter((w) => !w.popup);
  const named = own.filter((w) => w.title === name);
  if (named.length === 1) {
    return {window: named[0]};
  }
  if (named.length === 0) {
    return own.length === 1
      ? {window: own[0]}
      : {
          problem: `The compositor has no window titled '${name}' among the ${own.length} of the application`,
          ambiguous: false,
        };
  }
  const sized = size ? named.filter((w) => w.client.width === size.width && w.client.height === size.height) : [];
  return sized.length === 1
    ? {window: sized[0]}
    : {
        problem: `${named.length} windows of the application are titled '${name}', which does not tell them apart`,
        ambiguous: size === null,
      };
}
