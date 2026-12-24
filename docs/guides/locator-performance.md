---
title: Locator Performance
---

How long a lookup takes depends on the strategy, on the size of the accessibility tree, and on where the element is in
it. This page ranks the [locator strategies](../reference/locator-strategies.md) by speed and gives general advice.
The ranking is relative: absolute times depend on the application, the toolkit and the machine.

## Speed Ranking

|Name|Speed Ranking|Why|
|---|---|---|
|`id`, `accessibility id`|⭐⭐⭐⭐⭐|Reads the name and id of each element (one D-Bus call), and `findElement` stops at the first match|
|`name`|⭐⭐⭐⭐⭐|Same|
|`class name`|⭐⭐⭐⭐⭐|Reads only the role of each element|
|`-linux predicate string`|⭐⭐⭐⭐⭐|Same as `name`; the cost is that of the properties it looks at|
|`-linux class chain`|⭐⭐⭐⭐⭐|Same as the predicate for `**/*[...]`|
|Predicate or class chain with a `role` condition|⭐⭐⭐⭐|Reads the role of every element first, which does not always pay off, see below|
|`xpath`|⭐⭐|Builds the XML of the whole tree before it evaluates anything, in a separate process|

## What decides the time

- **The position of the match.** Strategies other than `xpath` read the tree in document order, and `findElement` stops
  at the first match, so the cost grows with the number of elements before it. `findElements`, an element that does not
  exist, and a class chain that ends in a position other than 1, a backward axis (`^`, `<`) or `..` read the whole tree.
- **The size of the tree.** Every element read costs D-Bus round trips. `xpath` reads every element, whatever the
  position of the match, and then evaluates the expression. In small trees none of this matters.
- **The first match is cheap.** Looking up the first element of a role, or an element near the start of the tree,
  reads only a small part of the tree. `xpath` reads all of it for the same lookup. `xpath` builds only the attributes that the expression names, so `//button`
  reads just the roles, while `@*` reads everything.

`findElement` with `xpath` stops evaluating at the first match. `/descendant::button` gets there almost at once,
while `//button` still visits every element before it returns the first one. Both mean the same as long as no
predicate counts positions, such as `[1]` or `[last()]`. What comes after the first
match is not checked, so an error or a non-element item there is not reported.

## Guidance

- Prefer `id`, `accessibility id` or `name` for a single element. The predicate and the class chain do not make it
  faster.
- Prefer a class chain over `xpath` in large trees, for example long lists or web content. Looking up the parent of an
  element with `/..` is also cheaper with a class chain.
- Use `xpath` for what the other strategies cannot express, and expect a time that depends on the size of the tree, not
  on the position of the match.
- Add a role to a predicate or class chain only after measuring. The role is read for every element before its name,
  which can cost more than it saves. It paid off on Qt applications but not on GTK or Chromium.
- Narrow the search by looking up from a container element instead of from the window, when you have one.

## Related

- [Locator Strategies](../reference/locator-strategies.md) for the syntax of each strategy
- [Element Attributes](../reference/element-attributes.md) for the XML that `xpath` is evaluated against
