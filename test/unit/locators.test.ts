import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {InvalidLocatorError, buildLazyQuery, parseClassChain, parsePredicate} from '../../lib/locators/index.js';
import type {PropertyReader} from '../../lib/locators/index.js';

const reader =
  (values: Record<string, string | boolean | string[]>): PropertyReader =>
  (property) =>
    values[property] ?? '';

const button = reader({role: 'button', name: 'Sübmit', 'accessibility-id': 'ok', enabled: true, states: ['enabled']});

describe('parsePredicate', () => {
  it('compares strings', () => {
    assert.ok(parsePredicate("name == 'Sübmit'").test(button));
    assert.ok(parsePredicate('name = "Sübmit"').test(button));
    assert.ok(parsePredicate("name != 'x'").test(button));
    assert.ok(!parsePredicate("name == 'sübmit'").test(button));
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
      assert.ok(parsePredicate(text).test(button), text);
    }
    assert.ok(!parsePredicate("name MATCHES 'S'").test(button), 'MATCHES covers the whole value');
  });

  it('applies the case and diacritic modifiers', () => {
    assert.ok(parsePredicate("name ==[c] 'SÜBMIT'").test(button));
    assert.ok(parsePredicate("name CONTAINS[cd] 'SUB'").test(button));
    assert.ok(!parsePredicate("name CONTAINS[c] 'SUB'").test(button));
    assert.ok(parsePredicate("name MATCHES[c] 's.*'").test(button));
  });

  it('combines with AND, OR, NOT and parentheses', () => {
    assert.ok(parsePredicate("role == 'button' AND (name == 'x' OR enabled == TRUE)").test(button));
    assert.ok(parsePredicate("role == 'label' || name == 'Sübmit'").test(button));
    assert.ok(parsePredicate("NOT role == 'label' && !(name == 'x')").test(button));
    assert.ok(!parsePredicate("role == 'button' AND name == 'x'").test(button));
  });

  it('tests states, interfaces and booleans', () => {
    assert.ok(parsePredicate("states CONTAINS 'enabled'").test(button));
    assert.ok(!parsePredicate("states CONTAINS 'checked'").test(button));
    assert.ok(parsePredicate('enabled == true').test(button));
    assert.ok(parsePredicate('enabled != FALSE').test(button));
  });

  it('reports the properties that it reads', () => {
    assert.deepEqual([...parsePredicate("role == 'a' AND (name == 'b' OR NOT checked == TRUE)").properties].sort(), [
      'checked',
      'name',
      'role',
    ]);
  });

  it('derives the roles that can match', () => {
    assert.deepEqual([...(parsePredicate("role == 'button' AND name == 'x'").roles ?? [])], ['button']);
    assert.deepEqual([...(parsePredicate("role IN {'a', 'b'}").roles ?? [])].sort(), ['a', 'b']);
    assert.deepEqual([...(parsePredicate("role == 'a' OR role == 'b'").roles ?? [])].sort(), ['a', 'b']);
    assert.equal(parsePredicate("role == 'a' OR name == 'b'").roles, null);
    assert.equal(parsePredicate("NOT role == 'a'").roles, null);
    assert.equal(parsePredicate("role ==[c] 'a'").roles, null);
  });

  it('rejects malformed predicates with a useful message', () => {
    const rejected = (text: string, reason: RegExp, position: number) =>
      assert.throws(
        () => parsePredicate(text),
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
    const steps = parseClassChain('**/frame/*/button');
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
    const [step] = parseClassChain('panel[`name == "a]b/c"`][`enabled == TRUE`][-1]');
    assert.equal(step.index, -1);
    assert.ok(step.predicate?.test(reader({name: 'a]b/c', enabled: true})));
    assert.ok(!step.predicate?.test(reader({name: 'a]b/c', enabled: false})));
  });

  it('parses axis indicators and `..`', () => {
    const steps = parseClassChain('button/../^panel[1]/>*/<label/~*');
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
    assert.ok(parseClassChain('..[`name == "a"`]')[0].predicate);
  });

  it('keeps role names with spaces', () => {
    assert.equal(parseClassChain('**/menu item')[0].role, 'menu item');
  });

  it('rejects malformed chains and says where', () => {
    const rejected = (text: string, reason: RegExp, position: number) =>
      assert.throws(
        () => parseClassChain(text),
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
      () => parseClassChain('frame/button[`name == "a" AND colour == "b"`]'),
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

describe('buildLazyQuery', () => {
  it('maps the strategies', () => {
    const predicate = buildLazyQuery('-linux predicate string', "role == 'button'");
    assert.equal(predicate?.includesRoot, true);
    assert.equal(predicate?.steps.length, 1);
    assert.equal(buildLazyQuery('-linux class chain', 'button')?.includesRoot, false);
    assert.equal(buildLazyQuery('xpath', '//a'), null);
    assert.equal(buildLazyQuery('css selector', 'a'), null);
  });

  it('names the strategy in the errors', () => {
    assert.throws(
      () => buildLazyQuery('-linux predicate string', 'colour == 1'),
      /^InvalidLocatorError: Invalid '-linux predicate string' locator 'colour == 1': Unknown property 'colour'; use one of: .* \(at position 0\)$/,
    );
    assert.throws(
      () => buildLazyQuery('-linux class chain', 'a//b'),
      /^InvalidLocatorError: Invalid '-linux class chain' locator 'a\/\/b': Missing role name \(at position 2\)$/,
    );
  });
});
