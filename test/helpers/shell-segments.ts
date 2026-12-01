/**
 * Splits shell text into the simple commands it runs, for the script walker
 * in ./script-graph.ts: at `&&`, `||`, `;`, `|`, `&` and newlines, with each
 * `$( ... )` (also inside double quotes) and `( ... )` subshell yielding its
 * own commands while the command around it continues. Single-quoted text is
 * never split; comments and line continuations (removed with nothing in their
 * place, as bash does) are handled. Each command
 * loses leading keywords, `!`, braces, block terminators, variable
 * assignments and the wrappers `env`, `nice`, `timeout` and `nohup`, so a
 * runner is found wherever a command starts. Backtick substitution is
 * refused: write `$( ... )`.
 */

// Words that may precede a command, or end a block, without being one.
const PREFIXES = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until',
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
    } else if (first === 'command' && words[1] !== '-v' && words[1] !== '-V') {
      // `command [-p] x` runs x; only `command -v x` / `-V x` look it up.
      words.shift();
      while (words[0]?.startsWith('-')) words.shift();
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
  // The command interrupted by each open `$(` or `(`, its quote state and `[[` depth.
  const outer: { current: string; quote: string; testDepth: number }[] = [];
  let current = '';
  let quote = '';
  // Depth of unquoted `[[ ... ]]`: inside, `&&`, `||` and parentheses are test operators.
  let testDepth = 0;
  const flush = (): void => {
    const command = normalise(current);
    if (command !== '') segments.push(command);
    current = '';
    testDepth = 0;
  };
  const open = (): void => {
    outer.push({ current, quote, testDepth });
    current = '';
    quote = '';
    testDepth = 0;
  };
  // A heredoc's body (from the next line to its delimiter) is data, not commands.
  // An unquoted heredoc expands `$(...)`, backticks and `${...}` in its body,
  // which would run commands; such a body is refused rather than skipped.
  // Bash reads the bodies of all heredocs on a line one after another.
  const heredocs: { delimiter: string; expands: boolean }[] = [];
  // Line continuations are joined where bash joins them (in code and double
  // quotes), not inside comments, single quotes or heredoc bodies.
  const source = text;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const two = source.slice(i, i + 2);
    const heredocStart = quote === '' && two === '<<' ? /^<<-?\s*(['"]?)(\w+)\1/.exec(source.slice(i)) : null;
    if (quote === '' && source.startsWith('<<<', i)) {
      // A here-string feeds a word to stdin; the line goes on as usual.
      current += '<<<';
      i += 2;
    } else if (heredocStart) {
      heredocs.push({ delimiter: heredocStart[2], expands: heredocStart[1] === '' });
      current += heredocStart[0];
      i += heredocStart[0].length - 1;
    } else if (ch === '\n' && heredocs.length > 0) {
      flush();
      for (const heredoc of heredocs.splice(0)) {
        const body = source.slice(i + 1).split('\n');
        const end = body.findIndex((line) => line.trim() === heredoc.delimiter);
        const lines = end === -1 ? body : body.slice(0, end);
        if (heredoc.expands && lines.some((line) => /\$\(|`|\$\{/.test(line))) {
          throw new Error(`a heredoc body with command or parameter substitutions cannot be analysed: <<${heredoc.delimiter}`);
        }
        // i lands on the newline ending the delimiter line, where the next body starts.
        i = end === -1 ? source.length : i + 1 + body.slice(0, end + 1).join('\n').length;
      }
    } else if (quote === "'") {
      if (ch === "'") quote = '';
      current += ch;
    } else if (ch === '\\') {
      if (source[i + 1] !== '\n') current += two;
      i += 1;
    } else if (ch === '#' && quote === '' && /(^|\s)$/.test(current)) {
      const end = source.indexOf('\n', i);
      i = end === -1 ? source.length : end - 1;
    } else if (ch === '`') {
      throw new Error(`backtick command substitution cannot be analysed: ${text.trim()}`);
    } else if (source.startsWith('$((', i)) {
      // Arithmetic expansion runs no command unless it holds a substitution:
      // refused then, an empty placeholder up to its `))` otherwise.
      const end = source.indexOf('))', i + 3);
      const expression = source.slice(i + 3, end === -1 ? source.length : end);
      if (/\$\(|`/.test(expression)) throw new Error(`a command substitution inside $(( )) cannot be analysed: ${expression.trim()}`);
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
    } else if (two === '[[' && /(^|\s)$/.test(current)) {
      testDepth += 1;
      current += two;
      i += 1;
    } else if (two === ']]' && testDepth > 0) {
      testDepth -= 1;
      current += two;
      i += 1;
    } else if ((two === '&&' || two === '||') && testDepth > 0) {
      current += two;
      i += 1;
    } else if ((ch === '(' || ch === ')') && testDepth > 0) {
      current += ch;
    } else if (ch === '&' && (source[i - 1] === '>' || source[i - 1] === '<' || source[i + 1] === '>')) {
      current += ch; // a redirection such as >&2 or &>file
    } else if (ch === '(') {
      open();
    } else if (ch === ')') {
      flush();
      ({ current, quote, testDepth } = outer.pop() ?? { current: '', quote: '', testDepth: 0 });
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
