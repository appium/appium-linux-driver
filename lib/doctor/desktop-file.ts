/** @returns The keys of the `[Desktop Entry]` group of a desktop file */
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
        entry[trimmed.slice(0, at).trim()] = trimmed.slice(at + 1).trim();
      }
    }
  }
  return entry;
}

/** @returns The program of an `Exec` value: its first word, with the quoting of the desktop entry specification undone */
export function parseExecProgram(exec: string | undefined): string | null {
  if (!exec) {
    return null;
  }
  if (!exec.startsWith('"')) {
    return exec.split(/\s/)[0].replace(/%%/g, '%') || null;
  }
  let program = '';
  for (let i = 1; i < exec.length && exec[i] !== '"'; i++) {
    program += exec[i] === '\\' && i + 1 < exec.length ? exec[++i] : exec[i];
  }
  return program.replace(/%%/g, '%');
}
