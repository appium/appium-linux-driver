/** Entry point of the child process of `XPathRunner` */
import {Worker} from 'node:worker_threads';

import {InvalidLocatorError} from './errors.js';
import {buildDocument} from './xml-document.js';
import type {XmlDocument, XmlNode} from './xml-document.js';
import type {XPathReply, XPathRequest} from './xpath-runner.js';
import {selectElements} from './xpath-select.js';
import {collectRequestedAttributes} from './xpath.js';

/** Messages can quote data that the expression built, which must not fill the memory of the server */
const MAX_REASON_LENGTH = 2000;

/** The last tree, kept so that lookups on an unchanged screen do not build it again */
let loaded: XmlDocument | null = null;

new Worker(new URL('./xpath-watchdog.js', import.meta.url), {workerData: process.ppid}).unref();
process.on('message', async (request: XPathRequest) => {
  process.send?.(await answer(request));
});
process.send?.('ready');

async function answer({expression, select}: XPathRequest): Promise<XPathReply> {
  try {
    if (!select) {
      return {attributes: collectRequestedAttributes(expression)};
    }
    if (select.tree !== null) {
      // The old document is released before the new one takes its memory
      loaded = null;
      loaded = buildDocument(JSON.parse(select.tree) as XmlNode);
    }
    return {positions: await selectElements(loaded as XmlDocument, expression, select.options)};
  } catch (e) {
    return e instanceof InvalidLocatorError
      ? {invalid: clipReason(e.reason)}
      : {failure: clipReason((e as Error).message)};
  }
}

/** Keeps both ends: fontoxpath quotes the expression first and says what is wrong after it */
function clipReason(reason: string): string {
  const half = MAX_REASON_LENGTH / 2;
  return reason.length <= MAX_REASON_LENGTH ? reason : `${reason.slice(0, half)}\n...\n${reason.slice(-half)}`;
}
