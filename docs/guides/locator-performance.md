---
title: Locator Performance
---

How long a lookup takes depends on the strategy, on the size of the accessibility tree, and on where the element is in
it. This page ranks the [locator strategies](../reference/locator-strategies.md) by speed and lists what was measured.

Every number here is a D-Bus round trip count or a time in a headless container (see [Method](#method)). Call counts
are exact and repeat from run to run. Times are not: the same lookup took up to 40% longer or shorter in separate runs,
so differences below about 1.3x are not meaningful.

## Speed Ranking

|Name|Speed Ranking|Why|
|---|---|---|
|`id`, `accessibility id`|⭐⭐⭐⭐⭐|Reads one property of each element, and stops at the first match|
|`name`|⭐⭐⭐⭐⭐|Same|
|`class name`|⭐⭐⭐⭐⭐|Reads only the role of each element|
|`-linux predicate string`|⭐⭐⭐⭐⭐|Same as `name`; the cost is that of the properties it looks at|
|`-linux class chain`|⭐⭐⭐⭐⭐|Same as the predicate for `**/*[...]`; a chain with several steps was not measured|
|Predicate or class chain with a `role` condition|⭐⭐⭐⭐|Reads the role of every element first. That costs 12% to 35% more calls on GTK and Chromium, and saved 13% to 41% on Qt|
|`xpath`|⭐⭐|Builds the XML of the whole tree before it evaluates anything: 3 calls per element on GTK and Chromium|

In the measurements below, the five-star strategies are within the run-to-run variation of each other, with a similar
number of D-Bus calls. `xpath` was slower than them in all but one lookup of a single element (the first element of a
role in KCalc, where the two were equal), by 1.3 to 16 times. When every element of a role is wanted it was about
equal on GTK, and 1.4 to 4 times slower on KCalc and Chromium.

## What decides the time

- **The position of the match.** Strategies other than `xpath` read the tree in document order and stop at the first
  match, so the cost grows with the number of elements before it. In the 25,000-element GTK tree, a name early in the
  tree took 141 ms and 2,654 calls, one in the middle 930 ms and 25,143 calls, and one near the end 1.77 s and 47,654
  calls. An element that does not exist reads the whole tree: 1.96 s and 50,034 calls.
- **The size of the tree.** A full read costs about 2 calls per element on GTK and Chromium (50,034 calls for 25,017
  elements). `xpath` always costs about 3 calls per element (75,051), whatever the position of the match, plus the
  XPath evaluation. In small trees none of this matters: every lookup in GNOME Calculator (107 elements) took under
  12 ms.
- **The first match is cheap.** `class name`, a predicate or a class chain for the first element of a role found it
  with 219 to 221 calls and 54 to 58 ms in the 25,000-element GTK tree. `xpath` took 2.0 s and 50,034 calls for the same
  element, 34 to 37 times as long.

## Guidance

- Prefer `id`, `accessibility id` or `name` for a single element. The predicate and the class chain do not make it
  faster, and cost the same as `name`.
- Prefer a class chain over `xpath` in large trees, for example the 25,000-element GTK tree or the 12,000-element
  Chromium page. A single element by name was 1.3 to 15 times faster with the class chain on these two, the most
  for a name early in the tree. Looking up the parent of an element with `/..` was 1.4 to 1.5 times faster on every
  target. A late match costs the same with a class chain as with `name`.
- Use `xpath` for what the other strategies cannot express, and expect a time that depends on the size of the tree, not
  on the position of the match. On the Chromium page it was also 4 times slower than the class chain when every element
  of a role was wanted (1,162 ms against 289 ms).
- Add a role to a predicate or class chain after measuring. The role is read for every element before its name, so on
  GTK and Chromium it added 12% to 35% more calls to the lookups of one element by name, and did not make them faster.
  On Qt it saved calls: 536 instead of 916 for a late name in KCalc, and 665 instead of 916 for a name that is missing.

## Method

- **What was timed.** The lookup engine of the driver, called in-process from the built driver code
  (`build/lib/atspi/index.js`), without the HTTP server and the Appium client. The time of one lookup includes reading
  the tree over D-Bus, matching, and (for `xpath`) building and evaluating the XML. It does not include a session
  start, an app launch, or the HTTP round trip.
- **D-Bus calls.** Counted by wrapping `session.a11y.call`, so a call is one method call on the AT-SPI bus.
- **Runs.** One warm-up run, then 5 measured runs; the table shows the median.
- **Lookups.** `Name, early/middle/late` look up the element at 5%, 50% and 95% of the elements that have a unique
  name, by `name`, a predicate (`name == "..."`), a class chain (`**/*[`name == "..."`]`) and `xpath`
  (`//*[@name="..."]`). The `+ role` variants add the role of the element (`role == "label" AND ...`,
  `**/label[...]`, `//label[...]`). `Name, missing` looks up a name that does not exist. The other lookups are in the
  collapsed blocks: an accessibility id in the middle of the tree, every element and the first element of the commonest
  role (`label` in the GTK rows, `static` in Chromium, `button` in KCalc, `panel` in GNOME Calculator), and the
  parent of a late element (`**/*[`name == "..."`]/..` against `//*[@name="..."]/..`).
- **Apps.**
    - GNOME Calculator 50.0 (GTK 4.22.4) and KCalc 25.12.3 (Qt 6.10.2, Wayland): real apps.
    - GTK rows: a GTK 4 window with a list of 100, 1,000 or 5,000 rows, each a box with a label (`Row 0`) and a button
      (`Open 0`): 4 elements per row.
    - Chromium rows: an Electron 45.8.1 page with a list of 500 or 3,000 rows, each a text and a button, started with
      `--force-renderer-accessibility`: 4 elements per row.
- **Environment.** Ubuntu 26.04.1 in a Docker container on a Colima VM on Apple Silicon (aarch64, 4 CPUs), Mutter 50.1
  in headless mode (see [Headless Sessions](./headless-sessions.md)), Node.js 24.15.0.
- **Not covered.** LibreOffice (Calc) could not be measured: in this setup it exposed a single accessible element, so
  there is no tree to search. Other toolkits, real GPUs and hardware, and trees that change while they are read were
  not measured either. Numbers on other machines will be different; the call counts and the ratios should hold better
  than the times.

## Measurements

Each cell is the median time and the number of D-Bus calls.

### GNOME Calculator (GTK 4)

107 nodes; reading the whole page source takes 17.1 ms and 535 D-Bus calls.

| Strategy | Name, early | Name, middle | Name, late | Name, missing |
|--|--|--|--|--|
| name | 0.34 ms / 4 | 6.31 ms / 198 | 8.98 ms / 214 | 6.30 ms / 214 |
| predicate | 0.30 ms / 4 | 5.91 ms / 198 | 6.35 ms / 214 | 6.34 ms / 214 |
| predicate + role | 0.40 ms / 5 | 5.81 ms / 233 | 6.12 ms / 244 | 6.59 ms / 246 |
| class chain | 0.25 ms / 3 | 5.90 ms / 197 | 6.76 ms / 213 | 6.66 ms / 213 |
| class chain + role | 0.37 ms / 4 | 5.80 ms / 230 | 6.16 ms / 243 | 6.48 ms / 245 |
| xpath | 11.0 ms / 321 | 8.65 ms / 321 | 8.59 ms / 321 | 8.84 ms / 321 |
| xpath + role | 8.36 ms / 321 | 8.32 ms / 321 | 8.36 ms / 321 | 8.63 ms / 321 |

??? note "Other lookups"

    | Lookup | Strategy | Time / D-Bus calls |
    |--|--|--|
    | Accessibility id, middle | id | 4.47 ms / 140 |
    | Accessibility id, middle | accessibility id | 4.49 ms / 140 |
    | Accessibility id, middle | predicate | 4.32 ms / 140 |
    | Accessibility id, middle | class chain | 4.33 ms / 139 |
    | Accessibility id, middle | xpath | 8.49 ms / 321 |
    | Every element of a role | class name | 5.53 ms / 214 |
    | Every element of a role | predicate | 7.19 ms / 214 |
    | Every element of a role | class chain | 5.45 ms / 213 |
    | Every element of a role | xpath | 5.96 ms / 214 |
    | First element of a role | class name | 0.40 ms / 6 |
    | First element of a role | predicate | 0.38 ms / 6 |
    | First element of a role | class chain | 0.39 ms / 5 |
    | First element of a role | xpath | 5.32 ms / 214 |
    | Parent of a late element | class chain | 6.23 ms / 213 |
    | Parent of a late element | xpath | 9.34 ms / 321 |

### KCalc (Qt 6)

229 nodes; reading the whole page source takes 33.6 ms and 1,603 D-Bus calls.

| Strategy | Name, early | Name, middle | Name, late | Name, missing |
|--|--|--|--|--|
| name | 7.65 ms / 383 | 8.88 ms / 730 | 7.26 ms / 916 | 7.30 ms / 916 |
| predicate | 7.85 ms / 408 | 8.89 ms / 702 | 7.92 ms / 916 | 7.00 ms / 916 |
| predicate + role | 5.89 ms / 326 | 6.15 ms / 594 | 5.77 ms / 536 | 7.06 ms / 665 |
| class chain | 8.22 ms / 388 | 7.46 ms / 708 | 7.17 ms / 913 | 8.62 ms / 913 |
| class chain + role | 4.00 ms / 333 | 7.08 ms / 619 | 4.43 ms / 535 | 4.99 ms / 664 |
| xpath | 14.1 ms / 1,145 | 11.0 ms / 1,145 | 10.0 ms / 1,145 | 12.1 ms / 1,145 |
| xpath + role | 12.8 ms / 1,145 | 9.18 ms / 1,145 | 8.56 ms / 1,145 | 9.66 ms / 1,145 |

??? note "Other lookups"

    | Lookup | Strategy | Time / D-Bus calls |
    |--|--|--|
    | Accessibility id, middle | id | 5.85 ms / 720 |
    | Accessibility id, middle | accessibility id | 5.89 ms / 708 |
    | Accessibility id, middle | predicate | 6.25 ms / 732 |
    | Accessibility id, middle | class chain | 5.81 ms / 705 |
    | Accessibility id, middle | xpath | 11.4 ms / 1,145 |
    | Every element of a role | class name | 4.37 ms / 458 |
    | Every element of a role | predicate | 4.15 ms / 458 |
    | Every element of a role | class chain | 4.74 ms / 457 |
    | Every element of a role | xpath | 6.24 ms / 458 |
    | First element of a role | class name | 4.37 ms / 318 |
    | First element of a role | predicate | 4.05 ms / 324 |
    | First element of a role | class chain | 4.29 ms / 310 |
    | First element of a role | xpath | 3.96 ms / 458 |
    | Parent of a late element | class chain | 8.03 ms / 913 |
    | Parent of a late element | xpath | 11.2 ms / 1,145 |

### GTK rows, 100

517 nodes; reading the whole page source takes 81.2 ms and 2,585 D-Bus calls.

| Strategy | Name, early | Name, middle | Name, late | Name, missing |
|--|--|--|--|--|
| name | 8.55 ms / 249 | 20.3 ms / 603 | 27.8 ms / 1,022 | 29.5 ms / 1,034 |
| predicate | 8.24 ms / 241 | 17.4 ms / 613 | 27.9 ms / 1,018 | 28.4 ms / 1,034 |
| predicate + role | 7.50 ms / 309 | 20.3 ms / 789 | 30.1 ms / 1,232 | 30.4 ms / 1,235 |
| class chain | 7.45 ms / 252 | 16.9 ms / 602 | 28.1 ms / 1,017 | 28.4 ms / 1,033 |
| class chain + role | 7.99 ms / 317 | 18.8 ms / 792 | 29.4 ms / 1,231 | 29.9 ms / 1,234 |
| xpath | 41.2 ms / 1,551 | 44.6 ms / 1,551 | 44.3 ms / 1,551 | 45.2 ms / 1,551 |
| xpath + role | 40.2 ms / 1,551 | 40.5 ms / 1,551 | 42.3 ms / 1,551 | 42.0 ms / 1,551 |

??? note "Other lookups"

    | Lookup | Strategy | Time / D-Bus calls |
    |--|--|--|
    | Every element of a role | class name | 22.9 ms / 1,034 |
    | Every element of a role | predicate | 23.9 ms / 1,034 |
    | Every element of a role | class chain | 23.2 ms / 1,033 |
    | Every element of a role | xpath | 24.1 ms / 1,034 |
    | First element of a role | class name | 5.29 ms / 222 |
    | First element of a role | predicate | 6.22 ms / 231 |
    | First element of a role | class chain | 6.95 ms / 230 |
    | First element of a role | xpath | 24.2 ms / 1,034 |
    | Parent of a late element | class chain | 28.5 ms / 1,033 |
    | Parent of a late element | xpath | 41.6 ms / 1,551 |

### GTK rows, 1,000

5,017 nodes; reading the whole page source takes 814 ms and 25,085 D-Bus calls.

| Strategy | Name, early | Name, middle | Name, late | Name, missing |
|--|--|--|--|--|
| name | 39.7 ms / 605 | 158 ms / 5,140 | 287 ms / 9,639 | 291 ms / 10,034 |
| predicate | 31.1 ms / 598 | 167 ms / 5,117 | 284 ms / 9,653 | 292 ms / 10,034 |
| predicate + role | 28.5 ms / 778 | 182 ms / 6,170 | 300 ms / 11,632 | 312 ms / 12,035 |
| class chain | 30.0 ms / 596 | 159 ms / 5,119 | 281 ms / 9,641 | 294 ms / 10,033 |
| class chain + role | 37.4 ms / 718 | 174 ms / 6,181 | 297 ms / 11,593 | 311 ms / 12,034 |
| xpath | 474 ms / 15,051 | 439 ms / 15,051 | 424 ms / 15,051 | 449 ms / 15,051 |
| xpath + role | 430 ms / 15,051 | 439 ms / 15,051 | 427 ms / 15,051 | 446 ms / 15,051 |

??? note "Other lookups"

    | Lookup | Strategy | Time / D-Bus calls |
    |--|--|--|
    | Every element of a role | class name | 244 ms / 10,034 |
    | Every element of a role | predicate | 246 ms / 10,034 |
    | Every element of a role | class chain | 247 ms / 10,033 |
    | Every element of a role | xpath | 262 ms / 10,034 |
    | First element of a role | class name | 14.2 ms / 223 |
    | First element of a role | predicate | 14.2 ms / 224 |
    | First element of a role | class chain | 14.2 ms / 222 |
    | First element of a role | xpath | 272 ms / 10,034 |
    | Parent of a late element | class chain | 302 ms / 10,033 |
    | Parent of a late element | xpath | 433 ms / 15,051 |

### GTK rows, 5,000

25,017 nodes; reading the whole page source takes 4,065 ms and 125,085 D-Bus calls.

| Strategy | Name, early | Name, middle | Name, late | Name, missing |
|--|--|--|--|--|
| name | 141 ms / 2,654 | 930 ms / 25,143 | 1,768 ms / 47,654 | 1,956 ms / 50,034 |
| predicate | 143 ms / 2,614 | 868 ms / 25,094 | 1,738 ms / 47,670 | 1,794 ms / 50,034 |
| predicate + role | 143 ms / 3,126 | 951 ms / 30,184 | 1,820 ms / 57,230 | 1,895 ms / 60,035 |
| class chain | 149 ms / 2,617 | 885 ms / 25,119 | 1,806 ms / 47,663 | 1,790 ms / 50,033 |
| class chain + role | 170 ms / 3,194 | 955 ms / 30,155 | 1,735 ms / 57,142 | 1,858 ms / 60,034 |
| xpath | 2,264 ms / 75,051 | 2,663 ms / 75,051 | 3,340 ms / 75,051 | 2,966 ms / 75,051 |
| xpath + role | 2,819 ms / 75,051 | 2,701 ms / 75,051 | 2,620 ms / 75,051 | 3,120 ms / 75,051 |

??? note "Other lookups"

    | Lookup | Strategy | Time / D-Bus calls |
    |--|--|--|
    | Every element of a role | class name | 1,524 ms / 50,034 |
    | Every element of a role | predicate | 1,514 ms / 50,034 |
    | Every element of a role | class chain | 1,583 ms / 50,033 |
    | Every element of a role | xpath | 1,876 ms / 50,034 |
    | First element of a role | class name | 58.4 ms / 219 |
    | First element of a role | predicate | 54.4 ms / 221 |
    | First element of a role | class chain | 54.0 ms / 220 |
    | First element of a role | xpath | 2,012 ms / 50,034 |
    | Parent of a late element | class chain | 2,113 ms / 50,033 |
    | Parent of a late element | xpath | 3,177 ms / 75,051 |

### Chromium rows, 500

2,024 nodes; reading the whole page source takes 139 ms and 10,120 D-Bus calls.

| Strategy | Name, early | Name, middle | Name, late | Name, missing |
|--|--|--|--|--|
| name | 12.6 ms / 311 | 25.5 ms / 2,160 | 41.2 ms / 3,929 | 38.9 ms / 4,048 |
| predicate | 9.29 ms / 314 | 24.7 ms / 2,152 | 45.5 ms / 3,910 | 39.7 ms / 4,048 |
| predicate + role | 8.98 ms / 420 | 23.8 ms / 2,682 | 36.5 ms / 4,457 | 39.8 ms / 5,049 |
| class chain | 8.97 ms / 325 | 25.2 ms / 2,151 | 42.7 ms / 3,921 | 42.4 ms / 4,047 |
| class chain + role | 8.76 ms / 408 | 26.8 ms / 2,712 | 38.1 ms / 4,524 | 41.4 ms / 5,048 |
| xpath | 62.3 ms / 6,072 | 58.9 ms / 6,072 | 58.1 ms / 6,072 | 59.5 ms / 6,072 |
| xpath + role | 55.3 ms / 6,072 | 54.6 ms / 6,072 | 54.0 ms / 6,072 | 56.4 ms / 6,072 |

??? note "Other lookups"

    | Lookup | Strategy | Time / D-Bus calls |
    |--|--|--|
    | Every element of a role | class name | 31.2 ms / 4,048 |
    | Every element of a role | predicate | 30.9 ms / 4,048 |
    | Every element of a role | class chain | 30.9 ms / 4,047 |
    | Every element of a role | xpath | 54.3 ms / 4,048 |
    | First element of a role | class name | 6.81 ms / 112 |
    | First element of a role | predicate | 6.72 ms / 112 |
    | First element of a role | class chain | 6.60 ms / 111 |
    | First element of a role | xpath | 54.5 ms / 4,048 |
    | Parent of a late element | class chain | 45.1 ms / 4,047 |
    | Parent of a late element | xpath | 61.2 ms / 6,072 |

### Chromium rows, 3,000

12,024 nodes; reading the whole page source takes 916 ms and 60,120 D-Bus calls.

| Strategy | Name, early | Name, middle | Name, late | Name, missing |
|--|--|--|--|--|
| name | 100 ms / 1,343 | 212 ms / 12,109 | 316 ms / 22,941 | 310 ms / 24,048 |
| predicate | 98.5 ms / 1,341 | 210 ms / 12,132 | 321 ms / 22,920 | 325 ms / 24,048 |
| predicate + role | 89.0 ms / 1,660 | 218 ms / 15,217 | 276 ms / 25,854 | 344 ms / 30,049 |
| class chain | 101 ms / 1,334 | 203 ms / 12,147 | 313 ms / 22,985 | 343 ms / 24,047 |
| class chain + role | 103 ms / 1,709 | 214 ms / 15,217 | 275 ms / 25,842 | 330 ms / 30,048 |
| xpath | 520 ms / 36,072 | 488 ms / 36,072 | 477 ms / 36,072 | 446 ms / 36,072 |
| xpath + role | 513 ms / 36,072 | 456 ms / 36,072 | 466 ms / 36,072 | 445 ms / 36,072 |

??? note "Other lookups"

    | Lookup | Strategy | Time / D-Bus calls |
    |--|--|--|
    | Every element of a role | class name | 281 ms / 24,048 |
    | Every element of a role | predicate | 297 ms / 24,048 |
    | Every element of a role | class chain | 289 ms / 24,047 |
    | Every element of a role | xpath | 1,162 ms / 24,048 |
    | First element of a role | class name | 94.2 ms / 112 |
    | First element of a role | predicate | 88.0 ms / 112 |
    | First element of a role | class chain | 88.6 ms / 111 |
    | First element of a role | xpath | 1,169 ms / 24,048 |
    | Parent of a late element | class chain | 321 ms / 24,047 |
    | Parent of a late element | xpath | 453 ms / 36,072 |


## Related

- [Locator Strategies](../reference/locator-strategies.md) for the syntax of each strategy
- [Element Attributes](../reference/element-attributes.md) for the XML that `xpath` is evaluated against
