/**
 * Splits shell text into the simple commands it runs, for the script walker
 * in ./script-graph.ts: at `&&`, `||`, `;`, `|`, `&`, newlines, and into and
 * out of `$( ... )` (also inside double quotes) and `( ... )` subshells.
 * Single-quoted text is never split; comments and line continuations are
 * handled. Each command loses leading keywords, `!`, braces and variable
 * assignments, so a runner is found wherever a command starts, not only at
 * the start of a line. Backtick substitution is refused: write `$( ... )`.
 */

// Words that may precede a command without being one.
const PREFIXES = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', 'time', '!', '{', '}', 'exec', 'command']);
const ASSIGNMENT = /^[A-Za-z_]\w*=/;

/** Drops leading keywords and assignments; '' when nothing runs. */
function normalise(segment: string): string {
  const words = segment.trim().split(/\s+/);
  while (words.length > 0 && (PREFIXES.has(words[0]) || ASSIGNMENT.test(words[0]))) words.shift();
  return words.join(' ');
}

export function commandSegments(text: string): string[] {
  const segments: string[] = [];
  const quotes: string[] = [];
  let current = '';
  let quote = '';
  const flush = (): void => {
    const command = normalise(current);
    if (command !== '') segments.push(command);
    current = '';
  };
  const source = text.replace(/\\\n/g, ' ');
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const two = source.slice(i, i + 2);
    if (quote === "'") {
      if (ch === "'") quote = '';
      current += ch;
    } else if (ch === '\\') {
      current += two;
      i += 1;
    } else if (ch === '#' && quote === '' && /(^|\s)$/.test(current)) {
      const end = source.indexOf('\n', i);
      i = end === -1 ? source.length : end - 1;
    } else if (ch === '`') {
      throw new Error(`backtick command substitution cannot be analysed: ${text.trim()}`);
    } else if (two === '$(') {
      flush();
      quotes.push(quote);
      quote = '';
      i += 1;
    } else if (quote === '"') {
      if (ch === '"') quote = '';
      current += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
    } else if (ch === '(') {
      flush();
      quotes.push('');
    } else if (ch === ')') {
      flush();
      quote = quotes.pop() ?? '';
    } else if (two === '&&' || two === '||') {
      flush();
      i += 1;
    } else if (ch === ';' || ch === '|' || ch === '&' || ch === '\n') {
      flush();
    } else {
      current += ch;
    }
  }
  flush();
  return segments;
}
