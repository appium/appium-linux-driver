/** @returns The keys of the `[Desktop Entry]` group of a desktop file, with the escapes of the values undone */
export function parseDesktopEntry(text: string | null): Record<string, string> {
  const entry: Record<string, string> = {};
  let inEntry = false;
  for (const line of (text ?? '').split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) {
      inEntry = trimmed === '[Desktop Entry]';
    } else if (inEntry && !trimmed.startsWith('#')) {
      const at = trimmed.indexOf('=');
      if (at > 0) {
        entry[trimmed.slice(0, at).trim()] = unescapeValue(trimmed.slice(at + 1).trim());
      }
    }
  }
  return entry;
}

/**
 * @param exec - An `Exec` value as parsed by `parseDesktopEntry`
 * @returns Its program, the first word, split as KWin does (QProcess::splitCommand): whitespace separates words, and
 *   double quotes group them; a backslash and a percent sign mean nothing there
 */
export function parseExecProgram(exec: string | undefined): string | null {
  if (!exec) {
    return null;
  }
  let program = '';
  let quoted = false;
  for (const char of exec.trimStart()) {
    if (char === '"') {
      quoted = !quoted;
    } else if (!quoted && /\s/.test(char)) {
      break;
    } else {
      program += char;
    }
  }
  return program || null;
}

/** The escapes of a value of a desktop file, as KConfig reads them: `\\`, `\s`, `\n`, `\t` and `\r` */
function unescapeValue(value: string): string {
  const escapes: Record<string, string> = {'\\': '\\', s: ' ', n: '\n', t: '\t', r: '\r'};
  return value.replace(/\\(.)/g, (whole, char: string) => escapes[char] ?? whole);
}

/** @returns The items of a list of a desktop file, which is separated by `;` (`OnlyShowIn`, `NotShowIn`) */
function parseSemicolonList(value: string | undefined): string[] {
  return (value ?? '').split(';').filter(Boolean);
}

/**
 * Whether KDE lists the entry as an application, as `KApplicationTrader` does: it is of the type Application, not
 * hidden, and shown in the current desktop.
 *
 * @param entry - The keys of the entry, from `parseDesktopEntry`
 * @param desktops - The names of the current desktop (`XDG_CURRENT_DESKTOP` separated at its colons)
 */
export function isListedByKde(entry: Record<string, string>, desktops: string[]): boolean {
  if (entry.Type !== 'Application' || entry.Hidden === 'true') {
    return false;
  }
  const only = parseSemicolonList(entry.OnlyShowIn);
  const not = parseSemicolonList(entry.NotShowIn);
  return (only.length === 0 || desktops.some((d) => only.includes(d))) && !desktops.some((d) => not.includes(d));
}

/** @returns The items of a list that KWin reads as a `QStringList` (`X-KDE-Wayland-Interfaces`), separated by `,` */
export function parseCommaList(value: string | undefined): string[] {
  return (value ?? '').split(',').map((item) => item.trim());
}
