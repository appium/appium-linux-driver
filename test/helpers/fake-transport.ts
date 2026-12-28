import {createRef as createObjectRef} from '../../lib/atspi/transport.js';
import type {AtspiTransport, ObjectRef} from '../../lib/atspi/transport.js';

export interface FakeNode {
  path: string;
  role?: number;
  toolkitName?: string;
  name?: string;
  description?: string;
  id?: string;
  /** State bit indexes that are set */
  stateBits?: number[];
  interfaces?: string[];
  children?: string[];
  /** Text content; setting it through `EditableText` updates it */
  text?: string;
  /** Names of the `Action` interface; the interface is missing when unset */
  actions?: string[];
  /** DoAction answers false */
  failsActions?: boolean;
  /** GrabFocus answers false */
  refusesFocus?: boolean;
  /** Makes every call to this node fail with the given message */
  fail?: string;
}

export const BUS = ':1.42';
export const createRef = (path: string): ObjectRef => createObjectRef(BUS, path);

const createVariant = (type: string, value: unknown) => [[{type, child: []}], [value]];

/** An in-memory AT-SPI application, answering the calls that `walkTree` and the element operations make */
export class FakeTransport implements AtspiTransport {
  readonly calls: string[] = [];
  private readonly nodes = new Map<string, FakeNode>();
  private readonly parents = new Map<string, string>();

  /** `object` is what dbus-native 0.16 returns for a{sv}; `pairs` is the array-of-variants form of older versions */
  constructor(
    nodes: FakeNode[],
    private readonly getAllShape: 'object' | 'pairs' = 'object',
    /** Qt answers `Properties.Get` but refuses `GetAll` on the Accessible interface */
    private readonly refusesGetAll = false,
  ) {
    for (const n of nodes) {
      this.nodes.set(n.path, n);
      for (const child of n.children ?? []) {
        this.parents.set(child, n.path);
      }
    }
  }

  async call<T>(
    dest: string,
    path: string,
    iface: string,
    member: string,
    _sig?: string,
    body?: unknown[],
  ): Promise<T> {
    this.calls.push(`${iface}.${member}`);
    const node = this.nodes.get(path);
    if (!node) {
      throw new Error(`org.freedesktop.DBus.Error.UnknownObject: ${path}`);
    }
    if (node.fail) {
      throw new Error(node.fail);
    }
    switch (`${iface}.${member}`) {
      case 'org.a11y.atspi.Accessible.GetRole':
        return (node.role ?? 0) as T;
      case 'org.a11y.atspi.Accessible.GetState': {
        const words = [0, 0];
        for (const bit of node.stateBits ?? []) {
          words[bit >> 5] |= 1 << (bit & 31);
        }
        return words as T;
      }
      case 'org.a11y.atspi.Accessible.GetInterfaces':
        return (node.interfaces ?? ['org.a11y.atspi.Accessible']).map((i) =>
          i.includes('.') ? i : `org.a11y.atspi.${i}`,
        ) as T;
      case 'org.a11y.atspi.Accessible.GetChildren':
        return (node.children ?? []).map((c) => [dest, c]) as T;
      case 'org.freedesktop.DBus.Properties.Get': {
        if (body?.[0] === 'org.a11y.atspi.Application' && body[1] === 'ToolkitName') {
          return createVariant('s', node.toolkitName ?? 'gtk') as T;
        }
        if (body?.[0] === 'org.a11y.atspi.Text' && body[1] === 'CharacterCount') {
          return createVariant('i', Array.from(this.requireIface(node, 'text')).length) as T;
        }
        if (body?.[1] === 'Parent') {
          const parent = this.parents.get(path);
          return createVariant('(so)', parent ? [dest, parent] : ['', '/org/a11y/atspi/null']) as T;
        }
        const [name, value] = (
          {
            Name: ['Name', node.name ?? ''],
            Description: ['Description', node.description ?? ''],
            AccessibleId: ['AccessibleId', node.id ?? ''],
          } as Record<string, [string, string]>
        )[String(body?.[1])] ?? [null, ''];
        if (name === null) {
          throw new Error(`org.freedesktop.DBus.Error.UnknownProperty: ${String(body?.[1])}`);
        }
        return createVariant('s', value) as T;
      }
      case 'org.freedesktop.DBus.Properties.GetAll': {
        if (this.refusesGetAll) {
          throw Object.assign(new Error(`Interface org.a11y.atspi.Accessible was not found in object ${path}`), {
            dbusName: 'org.freedesktop.DBus.Error.UnknownInterface',
          });
        }
        const props = {
          Name: node.name ?? '',
          Description: node.description ?? '',
          AccessibleId: node.id ?? '',
          ChildCount: node.children?.length ?? 0,
        };
        return (
          this.getAllShape === 'object'
            ? props
            : Object.entries(props).map(([k, v]) => [k, createVariant(typeof v === 'number' ? 'i' : 's', v)])
        ) as T;
      }
      case 'org.a11y.atspi.Action.GetActions':
        return this.requireIface(node, 'actions').map((name) => [name, '', '']) as T;
      case 'org.a11y.atspi.Action.GetName':
        return this.requireIface(node, 'actions')[Number(body?.[0])] as T;
      case 'org.a11y.atspi.Action.DoAction':
        this.requireIface(node, 'actions');
        return !node.failsActions as T;
      case 'org.a11y.atspi.Text.GetText': {
        // GTK 4.18 clamps negative end offsets to zero. Offsets count characters, not UTF-16 units.
        const chars = Array.from(this.requireIface(node, 'text'));
        return chars.slice(Number(body?.[0]), Math.max(0, Number(body?.[1]))).join('') as T;
      }
      case 'org.a11y.atspi.EditableText.SetTextContents':
        this.requireIface(node, 'text');
        node.text = String(body?.[0]);
        return true as T;
      case 'org.a11y.atspi.Component.GrabFocus':
        return !node.refusesFocus as T;
      default:
        throw new Error(`FakeTransport: unsupported call ${iface}.${member} (${JSON.stringify(body)})`);
    }
  }

  private requireIface<K extends 'actions' | 'text'>(node: FakeNode, key: K): NonNullable<FakeNode[K]> {
    const value = node[key];
    if (value === undefined) {
      throw new Error('org.freedesktop.DBus.Error.UnknownMethod: no such interface');
    }
    return value as NonNullable<FakeNode[K]>;
  }

  close(): void {}
}

// Role ids and state bits used by the tests (see lib/atspi/roles.ts and states.ts)
export const ROLE = {
  application: 75,
  frame: 23,
  panel: 39,
  pushButton: 43,
  label: 29,
  listItem: 32,
  filler: 20,
  list: 31,
  table: 55,
  tableCell: 56,
  tree: 65,
  treeItem: 91,
  passwordText: 40,
  text: 61,
} as const;
export const STATE = {
  active: 1,
  enabled: 8,
  focused: 12,
  iconified: 15,
  sensitive: 24,
  showing: 25,
  visible: 30,
  selected: 23,
} as const;

/** A small calculator-like app: frame > panel > [7, +] buttons and a display label */
export function createCalculatorApp(): FakeNode[] {
  const shown = [STATE.enabled, STATE.sensitive, STATE.showing, STATE.visible];
  return [
    {path: '/root', role: ROLE.application, name: 'calc', children: ['/frame']},
    {path: '/frame', role: ROLE.frame, name: 'Calculator', id: 'MathWindow', stateBits: shown, children: ['/panel']},
    {path: '/panel', role: ROLE.panel, stateBits: shown, children: ['/b7', '/bplus', '/display']},
    {path: '/b7', role: ROLE.pushButton, name: '7', id: 'calc_7_button', stateBits: shown, interfaces: ['Action']},
    {path: '/bplus', role: ROLE.pushButton, name: '+', id: 'calc_add_button', stateBits: [STATE.enabled]},
    {path: '/display', role: ROLE.label, name: '42', description: 'result', stateBits: shown, interfaces: ['Text']},
  ];
}
