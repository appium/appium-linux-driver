/** Entry point of the child process of `XPathRunner` */
import {InvalidLocatorError, collectRequestedAttributes} from '../locators/index.js';
import {selectNodes} from './locator.js';
import {buildDocument, listNodes} from './tree.js';
import type {TreeDocument} from './tree.js';
import type {NodeInfo} from './walker.js';
import type {XPathReply, XPathRequest} from './xpath-runner.js';

/** Messages can quote data that the expression built, which must not fill the memory of the server */
const MAX_REASON_LENGTH = 2000;

/** The last tree, kept so that lookups on an unchanged screen do not build it again */
let loaded: {document: TreeDocument; positions: Map<NodeInfo, number>} | null = null;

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
      loadTree(select.tree);
    }
    const {document, positions} = loaded as NonNullable<typeof loaded>;
    const selected = selectNodes(document, expression, select.excludeRoot);
    return {positions: selected.map((node) => positions.get(node) as number)};
  } catch (e) {
    return e instanceof InvalidLocatorError
      ? {invalid: e.reason.slice(0, MAX_REASON_LENGTH)}
      : {failure: (e as Error).message.slice(0, MAX_REASON_LENGTH)};
  }
}

function loadTree(json: string): void {
  // The old document is released before the new one takes its memory
  loaded = null;
  const tree = JSON.parse(json) as NodeInfo;
  const positions = new Map(listNodes(tree).map((node, position) => [node, position]));
  loaded = {document: buildDocument(tree), positions};
}
