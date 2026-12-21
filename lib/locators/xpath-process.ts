/** Entry point of the child process of `XPathRunner` */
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

process.on('message', (request: XPathRequest) => {
  process.send?.(answer(request));
});
process.send?.('ready');

function answer({expression, select}: XPathRequest): XPathReply {
  try {
    if (!select) {
      return {attributes: collectRequestedAttributes(expression)};
    }
    if (select.tree !== null) {
      // The old document is released before the new one takes its memory
      loaded = null;
      loaded = buildDocument(JSON.parse(select.tree) as XmlNode);
    }
    return {positions: selectElements(loaded as XmlDocument, expression, select.excludeRoot)};
  } catch (e) {
    return e instanceof InvalidLocatorError
      ? {invalid: e.reason.slice(0, MAX_REASON_LENGTH)}
      : {failure: (e as Error).message.slice(0, MAX_REASON_LENGTH)};
  }
}
