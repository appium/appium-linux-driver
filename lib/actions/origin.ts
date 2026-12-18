import {util} from 'appium/support.js';

/**
 * @param origin - The `origin` of a pointer move or a wheel scroll as the client sent it
 * @returns The id of the element that it refers to, or null if it is not an element reference
 */
export function readElementOrigin(origin: unknown): {element: string} | null {
  const element = typeof origin === 'object' && origin !== null ? util.unwrapElement(origin as never) : null;
  return typeof element === 'string' && element ? {element} : null;
}
