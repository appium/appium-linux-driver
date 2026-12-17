import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {buildLazyQuery, parseClassChain, parsePredicate} from '../../lib/locators/index.js';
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
    assert.throws(() => parsePredicate("color == 'red'"), /Unknown property 'color'/);
    assert.throws(() => parsePredicate("name ~ 'x'"), /Unexpected character '~'/);
    assert.throws(() => parsePredicate("name == 'x"), /Unterminated string/);
    assert.throws(() => parsePredicate("name == 'x' AND"), /ends too early/);
    assert.throws(() => parsePredicate("name == 'x' name"), /Unexpected 'name'/);
    assert.throws(() => parsePredicate('enabled == 1'), /TRUE or FALSE/);
    assert.throws(() => parsePredicate("states == 'x'"), /only supports CONTAINS/);
    assert.throws(() => parsePredicate("name MATCHES '('"), /Invalid regular expression/);
    assert.throws(() => parsePredicate("name CONTAINS[x] 'a'"), /Unknown modifier/);
    assert.throws(() => parsePredicate("name IN 'a'"), /IN expects a list/);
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

  it('rejects malformed chains', () => {
    for (const text of [
      '',
      '**',
      'a/',
      '/a',
      'a//b',
      'a[0]',
      'a[2][3]',
      'a[1][`name == "x"`]',
      'a[`name == "x"]',
      'a[x]',
      '**/**/a',
      '^',
      '**/^a',
      '**/..',
      '..[1]',
      '..a',
    ]) {
      assert.throws(() => parseClassChain(text), /class chain/, text);
    }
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
});
