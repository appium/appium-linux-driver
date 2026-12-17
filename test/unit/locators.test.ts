import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {InvalidLocatorError, parseClassChain, parsePredicate} from '../../lib/locators/index.js';
import type {PropertyKind, PropertyReader} from '../../lib/locators/index.js';

const SCHEMA = new Map<string, PropertyKind>([
  ['role', 'string'],
  ['name', 'string'],
  ['accessibility-id', 'string'],
  ['enabled', 'boolean'],
  ['checked', 'boolean'],
  ['states', 'list'],
]);
const parse = (text: string) => parsePredicate(text, SCHEMA);
const parseChain = (text: string) => parseClassChain(text, SCHEMA);

const reader =
  (values: Record<string, string | boolean | string[]>): PropertyReader =>
  (property) =>
    values[property] ?? '';

const button = reader({role: 'button', name: 'Sübmit', 'accessibility-id': 'ok', enabled: true, states: ['enabled']});

describe('parsePredicate', () => {
  it('compares strings', () => {
    assert.ok(parse("name == 'Sübmit'").test(button));
    assert.ok(parse('name = "Sübmit"').test(button));
    assert.ok(parse("name != 'x'").test(button));
    assert.ok(!parse("name == 'sübmit'").test(button));
  });

  it('supports the string operators', () => {
    for (const text of [
      "name CONTAINS 'üb'",
      "name BEGINSWITH 'Sü'",
      "name ENDSWITH 'mit'",
      "name LIKE 'S?bm*'",
      "name MATCHES 'S.+t'",
      "name IN {'a', 'Sübmit'}",
    ]) {
      assert.ok(parse(text).test(button), text);
    }
    assert.ok(!parse("name MATCHES 'S'").test(button), 'MATCHES covers the whole value');
  });

  it('applies the case and diacritic modifiers', () => {
    assert.ok(parse("name ==[c] 'SÜBMIT'").test(button));
    assert.ok(parse("name CONTAINS[cd] 'SUB'").test(button));
    assert.ok(!parse("name CONTAINS[c] 'SUB'").test(button));
    assert.ok(parse("name MATCHES[c] 's.*'").test(button));
  });

  it('combines with AND, OR, NOT and parentheses', () => {
    assert.ok(parse("role == 'button' AND (name == 'x' OR enabled == TRUE)").test(button));
    assert.ok(parse("role == 'label' || name == 'Sübmit'").test(button));
    assert.ok(parse("NOT role == 'label' && !(name == 'x')").test(button));
    assert.ok(!parse("role == 'button' AND name == 'x'").test(button));
  });

  it('tests states, interfaces and booleans', () => {
    assert.ok(parse("states CONTAINS 'enabled'").test(button));
    assert.ok(!parse("states CONTAINS 'checked'").test(button));
    assert.ok(parse('enabled == true').test(button));
    assert.ok(parse('enabled != FALSE').test(button));
  });

  it('leaves the pattern of MATCHES as it was written', () => {
    // The predicate has `\\S`: its strings treat a backslash as the escape character
    assert.ok(parse("name MATCHES[c] 'S\\\\S+t'").test(button));
    assert.ok(!parse("name MATCHES[c] '\\\\s+'").test(reader({name: 'abc'})));
    assert.ok(parse("name MATCHES[c] 'SÜBMIT'").test(button));
  });

  it('keeps a pattern from leaving its group', () => {
    assert.throws(() => parse("name MATCHES 'x)|(y'"), /Invalid regular expression/);
    assert.ok(!parse("name MATCHES 'S|x'").test(button));
  });

  it('limits the nesting', () => {
    const deep = (n: number) => `${'('.repeat(n)}name == 'a'${')'.repeat(n)}`;
    assert.ok(parse(deep(40)).test(reader({name: 'a'})));
    assert.throws(() => parse(deep(5000)), /Nested more than 50 levels deep/);
    assert.throws(() => parse(`${'NOT '.repeat(5000)}name == 'a'`), /Nested more than 50 levels deep/);
  });

  it('matches the wildcards of LIKE without backtracking blow-up', () => {
    assert.ok(parse("name LIKE '***Sü***it'").test(button));
    assert.ok(parse("name LIKE '?übmit'").test(button));
    assert.ok(!parse("name LIKE 'Sübmi'").test(button));
    assert.ok(!parse(`name LIKE '${'*a'.repeat(30)}b'`).test(reader({name: 'a'.repeat(5000)})));
  });

  it('reports the properties that it reads', () => {
    assert.deepEqual([...parse("role == 'a' AND (name == 'b' OR NOT checked == TRUE)").properties].sort(), [
      'checked',
      'name',
      'role',
    ]);
  });

  it('derives the roles that can match', () => {
    assert.deepEqual([...(parse("role == 'button' AND name == 'x'").constraints.get('role') ?? [])], ['button']);
    assert.deepEqual([...(parse("role IN {'a', 'b'}").constraints.get('role') ?? [])].sort(), ['a', 'b']);
    assert.deepEqual([...(parse("role == 'a' OR role == 'b'").constraints.get('role') ?? [])].sort(), ['a', 'b']);
    assert.equal(parse("role == 'a' OR name == 'b'").constraints.get('role'), undefined);
    assert.equal(parse("NOT role == 'a'").constraints.get('role'), undefined);
    assert.equal(parse("role ==[c] 'a'").constraints.get('role'), undefined);
  });

  it('rejects malformed predicates with a useful message', () => {
    const rejected = (text: string, reason: RegExp, position: number) =>
      assert.throws(
        () => parse(text),
        (e: unknown) => {
          assert.ok(e instanceof InvalidLocatorError, `${text}: ${e}`);
          assert.match(e.reason, reason, text);
          assert.equal(e.position, position, text);
          assert.equal(e.selector, text);
          return true;
        },
      );
    rejected("color == 'red'", /Unknown property 'color'; use one of: role, name/, 0);
    rejected("name ~ 'x'", /Unexpected character '~'/, 5);
    rejected("name == 'x", /not closed/, 8);
    rejected("name == 'x' AND", /ends too early/, 15);
    rejected("name == 'x' name", /Unexpected 'name'/, 12);
    rejected('enabled == 1', /TRUE or FALSE/, 11);
    rejected("states == 'x'", /only supports CONTAINS/, 7);
    rejected("enabled CONTAINS 'x'", /only supports == and !=/, 8);
    rejected("name MATCHES '('", /Invalid regular expression/, 13);
    rejected("name CONTAINS[x] 'a'", /Unknown modifier '\[x\]'/, 14);
    rejected("name IN 'a'", /IN expects a list/, 8);
    rejected("name FOO 'a'", /Unknown operator 'FOO'/, 5);
    rejected("(name == 'a'", /Expected '\)'/, 12);
    rejected('', /ends too early/, 0);
  });
});

describe('parseClassChain', () => {
  it('parses steps, wildcards and the deep marker', () => {
    const steps = parseChain('**/frame/*/button');
    assert.deepEqual(
      steps.map((s) => [s.axis, s.role]),
      [
        ['descendant', 'frame'],
        ['child', null],
        ['child', 'button'],
      ],
    );
  });

  it('parses predicates and indexes', () => {
    const [step] = parseChain('panel[`name == "a]b/c"`][`enabled == TRUE`][-1]');
    assert.equal(step.index, -1);
    assert.ok(step.predicate?.test(reader({name: 'a]b/c', enabled: true})));
    assert.ok(!step.predicate?.test(reader({name: 'a]b/c', enabled: false})));
  });

  it('parses axis indicators and `..`', () => {
    const steps = parseChain('button/../^panel[1]/>*/<label/~*');
    assert.deepEqual(
      steps.map((s) => [s.axis, s.role]),
      [
        ['child', 'button'],
        ['parent', null],
        ['ancestor', 'panel'],
        ['following-sibling', null],
        ['preceding-sibling', 'label'],
        ['sibling', null],
      ],
    );
    assert.ok(parseChain('..[`name == "a"`]')[0].predicate);
  });

  it('reads a doubled backtick in a predicate as one', () => {
    const [step] = parseChain("*[`name == 'a``]b'`]");
    assert.ok(step.predicate?.test(reader({name: 'a`]b'})));
    assert.ok(!step.predicate?.test(reader({name: 'a``]b'})));
  });

  it('says that a containing predicate is not supported', () => {
    assert.throws(() => parseChain("cell[$name == 'x'$]"), /containing predicate '\[\$\.\.\.\$\]' is not supported/);
  });

  it('keeps role names with spaces', () => {
    assert.equal(parseChain('**/menu item')[0].role, 'menu item');
  });

  it('rejects malformed chains and says where', () => {
    const rejected = (text: string, reason: RegExp, position: number) =>
      assert.throws(
        () => parseChain(text),
        (e: unknown) => {
          assert.ok(e instanceof InvalidLocatorError, `${text}: ${e}`);
          assert.match(e.reason, reason, text);
          assert.equal(e.position, position, text);
          assert.equal(e.selector, text);
          return true;
        },
      );
    rejected('', /Missing role name/, 0);
    rejected('**', /Missing role name/, 2);
    rejected('a/', /Trailing '\/'/, 2);
    rejected('/a', /Missing role name/, 0);
    rejected('a//b', /Missing role name/, 2);
    rejected('a[0]', /non-zero index/, 1);
    rejected('a[2][3]', /non-zero index/, 4);
    rejected('a[x]', /non-zero index/, 1);
    rejected('a[2][`name == "x"`]', /before the index/, 4);
    rejected('a[`name == "x"]', /Unterminated predicate/, 1);
    rejected('**/**/a', /Repeated '\*\*'/, 3);
    rejected('**/^a', /cannot be followed by an axis/, 3);
    rejected('**/..', /cannot be followed by an axis/, 3);
    rejected('^', /Missing role name/, 0);
    rejected('..[1]', /cannot have an index/, 2);
    rejected('..a', /cannot have a role name/, 0);
  });

  it('reports errors of a predicate at their place in the chain', () => {
    assert.throws(
      () => parseChain('frame/button[`name == "a" AND colour == "b"`]'),
      (e: unknown) => {
        assert.ok(e instanceof InvalidLocatorError);
        assert.equal(e.position, 'frame/button[`name == "a" AND '.length);
        assert.equal(e.selector, 'frame/button[`name == "a" AND colour == "b"`]');
        assert.match(e.reason, /Unknown property 'colour'/);
        return true;
      },
    );
  });
});
