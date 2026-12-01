/**
 * Splits shell text into the simple commands it runs, for the script walker
 * in ./script-graph.ts: at `&&`, `||`, `;`, `|`, `&` and newlines, with each
 * `$( ... )` (also inside double quotes) and `( ... )` subshell yielding its
 * own commands while the command around it continues. Single-quoted text is
 * never split; comments and line continuations are handled. Each command
 * loses leading keywords, `!`, braces, block terminators, variable
 * assignments and the wrappers `env`, `nice`, `timeout` and `nohup`, so a
 * runner is found wherever a command starts. Backtick substitution is
 * refused: write `$( ... )`.
 */

// Words that may precede a command, or end a block, without being one.
const PREFIXES = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'esac',
  'time', '!', '{', '}', 'exec', 'nohup',
]);
const ASSIGNMENT = /^[A-Za-z_]\w*=/;

/** Drops leading keywords, assignments and wrappers; '' when nothing runs. */
function normalise(segment: string): string {
  const words = segment.trim().split(/\s+/).filter(Boolean);
  for (;;) {
    const first = words[0];
    if (first === undefined) break;
    if (PREFIXES.has(first) || ASSIGNMENT.test(first)) {
      words.shift();
    } else if (first === 'command' && !words[1]?.startsWith('-')) {
      // `command x` runs x; `command -v x` only looks it up.
      words.shift();
    } else if (first === 'env') {
      words.shift();
      while (words[0]?.startsWith('-')) words.shift();
    } else if (first === 'nice') {
      words.shift();
      if (words[0] === '-n') words.splice(0, 2);
    } else if (first === 'timeout') {
      words.shift();
      while (words[0]?.startsWith('-')) {
        // -s/--signal and -k/--kill-after take a value.
        words.splice(0, ['-s', '-k', '--signal', '--kill-after'].includes(words[0]) ? 2 : 1);
      }
      words.shift(); // the duration
    } else {
      break;
    }
  }
  return words.join(' ');
}

export function commandSegments(text: string): string[] {
  const segments: string[] = [];
  // The command interrupted by each open `$(` or `(`, and its quote state.
  const outer: { current: string; quote: string }[] = [];
  let current = '';
  let quote = '';
  const flush = (): void => {
    const command = normalise(current);
    if (command !== '') segments.push(command);
    current = '';
  };
  const open = (): void => {
    outer.push({ current, quote });
    current = '';
    quote = '';
  };
  // Inside `[[ ... ]]`, `&&`, `||` and parentheses are test operators.
  const inTest = (): boolean => (current.match(/\[\[/g)?.length ?? 0) > (current.match(/\]\]/g)?.length ?? 0);
  // A heredoc's body (from the next line to its delimiter) is data, not commands.
  let heredoc: { delimiter: string } | undefined;
  const source = text.replace(/\\\n/g, ' ');
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const two = source.slice(i, i + 2);
    const heredocStart = quote === '' && two === '<<' && source[i + 2] !== '<' ? /^<<-?\s*(['"]?)(\w+)\1/.exec(source.slice(i)) : null;
    if (heredocStart) {
      heredoc = { delimiter: heredocStart[2] };
      current += heredocStart[0];
      i += heredocStart[0].length - 1;
    } else if (ch === '\n' && heredoc !== undefined) {
      flush();
      const body = source.slice(i + 1).split('\n');
      const end = body.findIndex((line) => line.trim() === heredoc?.delimiter);
      i = end === -1 ? source.length : i + 1 + body.slice(0, end + 1).join('\n').length;
      heredoc = undefined;
    } else if (quote === "'") {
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
    } else if (source.startsWith('$((', i)) {
      // Arithmetic expansion runs no command: an empty placeholder up to its `))`.
      const end = source.indexOf('))', i + 3);
      current += '$(())';
      i = (end === -1 ? source.length : end + 2) - 1;
    } else if (two === '$(') {
      open();
      i += 1;
    } else if (quote === '"') {
      if (ch === '"') quote = '';
      current += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
    } else if ((two === '&&' || two === '||') && inTest()) {
      current += two;
      i += 1;
    } else if ((ch === '(' || ch === ')') && inTest()) {
      current += ch;
    } else if (ch === '&' && (source[i - 1] === '>' || source[i - 1] === '<' || source[i + 1] === '>')) {
      current += ch; // a redirection such as >&2 or &>file
    } else if (ch === '(') {
      open();
    } else if (ch === ')') {
      flush();
      ({ current, quote } = outer.pop() ?? { current: '', quote: '' });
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
