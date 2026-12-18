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
