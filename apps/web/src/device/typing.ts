/** What changed in a text field, as deletions from the end of `before` followed by an insertion. */
export function diffText(before: string, after: string): { deleted: number; inserted: string } {
  const a = Array.from(before);
  const b = Array.from(after);
  let same = 0;
  while (same < a.length && same < b.length && a[same] === b[same]) same++;
  return { deleted: a.length - same, inserted: b.slice(same).join('') };
}

const NAMED: Record<string, string> = {
  ' ': 'Space',
  '-': 'Minus',
  '=': 'Equal',
  '[': 'BracketLeft',
  ']': 'BracketRight',
  '\\': 'Backslash',
  ';': 'Semicolon',
  "'": 'Quote',
  '`': 'Backquote',
  ',': 'Comma',
  '.': 'Period',
  '/': 'Slash',
  '\n': 'Enter',
  '\t': 'Tab',
};

/** Key that types this character, for shortcuts such as Ctrl plus a letter from an on-screen keyboard. */
export function codeForChar(ch: string): string | null {
  if (/^[a-z]$/i.test(ch)) return `Key${ch.toUpperCase()}`;
  if (/^[0-9]$/.test(ch)) return `Digit${ch}`;
  return NAMED[ch] ?? null;
}
