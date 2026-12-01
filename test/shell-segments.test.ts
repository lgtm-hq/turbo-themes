import { describe, expect, test } from 'vitest';
import { commandSegments } from './helpers/shell-segments';

// Issue #1526, review round 2: the walker finds a command wherever one can
// start in shell text, not only at the start of a line.

describe('commandSegments', () => {
  test.each([
    ['a chain', 'bun run a && cd pkg && bun run b', ['bun run a', 'cd pkg', 'bun run b']],
    ['alternatives, sequences and pipes', 'a || b; c | d & e', ['a', 'b', 'c', 'd', 'e']],
    ['command substitution inside double quotes', 'v="$(./tools/gen.sh --x)"', ['./tools/gen.sh --x']],
    ['a command around a substitution', 'echo "a $(./b.sh) c" ./d.sh', ['./b.sh', 'echo "a c" ./d.sh']],
    ['a condition', 'if ./tools/check.sh; then bun run a; fi', ['./tools/check.sh', 'bun run a']],
    ['a loop', 'for f in a b; do node x.mjs; done', ['for f in a b', 'node x.mjs']],
    ['wrappers', 'timeout -s KILL 300 bun run a; env -i FOO=1 node x.mjs; nice -n 10 ./x.sh', ['bun run a', 'node x.mjs', './x.sh']],
    ['arithmetic expansion', 'n=$((patch + 1)); echo "$(( n * 2 ))"', ['echo "$(())"']],
    ['a lookup and a wrapped command', 'command -v bun; command ./x.sh', ['command -v bun', './x.sh']],
    ['a subshell', '(cd pkg && ./build.sh)', ['cd pkg', './build.sh']],
    ['assignments and negation before a command', 'FOO=1 BAR=2 ! node x.mjs', ['node x.mjs']],
    ['a line continuation', 'bun run \\\n  build', ['bun run build']],
    ['a here-string, and the command after it', 'jq . <<< word\n./tools/check.sh', ['jq . <<< word', './tools/check.sh']],
    ['a quoted heredoc with substitutions in its body', "cat <<'EOF'\n$(./x.sh) \x60y\x60 ${z}\nEOF\nnode a.mjs", ["cat <<'EOF'", 'node a.mjs']],
    ['command -p and command -V', 'command -p ./x.sh; command -V bun', ['./x.sh', 'command -V bun']],
    ['a comment ending in a backslash, and the line after it', '# note \\\nbun run build', ['bun run build']],
    [
      'a quoted heredoc line ending in a backslash, and the command after it',
      "cat <<'EOF'\nliteral \\\nEOF\nnode a.mjs",
      ["cat <<'EOF'", 'node a.mjs'],
    ],
    ['[[ inside quotes, and the command after &&', "echo '[[a]' && ./x.sh", ["echo '[[a]'", './x.sh']],
    ['env and nice options with values', 'env -u FOO -- node x.js; nice -5 ./a.sh; nice --adjustment=5 ./b.sh; nice -n 2 ./c.sh', ['node x.js', './a.sh', './b.sh', './c.sh']],
    ['env -- ending options before a command that starts with a dash', 'env -- -i bash x.sh', ['-i bash x.sh']],
    ['an arithmetic command with a shift, and the command after it', '(( x = 1 << 3 ))\n./x.sh', ['(())', './x.sh']],
    ['nested parentheses in an arithmetic command and expansion', 'if ((a * (b + c) > 0)); then echo $(( (1 + 2) * 3 )); fi', ['(())', 'echo $(())']],
    ['a heredoc delimiter with a dash, and the command after it', "cat <<'END-X'\n$(./x.sh)\nEND-X\n./y.sh", ["cat <<'END-X'", './y.sh']],
    [
      'a substitution inside [[ ]], and the commands after it',
      "if [[ \"$(jq -r .draft f.json)\" != \"false\" ]]; then sudo true; fi",
      ['jq -r .draft f.json', '[[ "" != "false" ]]', 'sudo true'],
    ],
    [
      'a multi-line if on a [[ ]] test holding a substitution',
      'if [[ -n "$(git status --porcelain)" ]]; then\n  ./x.sh\nfi',
      ['git status --porcelain', '[[ -n "" ]]', './x.sh'],
    ],
    ['a line continuation joined with nothing between', 'echo x\\\n#$(sudo true)', ['sudo true', 'echo x#']],
  ])('splits %s', (_, text, expected) => {
    expect(commandSegments(text)).toEqual(expected);
  });

  test('keeps separators inside quotes', () => {
    expect(commandSegments("node x.mjs --grep 'a|b;c' \"d && e\"")).toEqual(["node x.mjs --grep 'a|b;c' \"d && e\""]);
  });

  test('drops comments, backticks in them included', () => {
    expect(commandSegments('# run `x` first\nbun run a # trailing `y`\n')).toEqual(['bun run a']);
  });

  test.each([
    ['an unquoted heredoc running a command', 'cat <<EOF\n$(./x.sh)\nEOF', 'a heredoc body with command or parameter substitutions'],
    ['an unquoted heredoc with a backtick', 'cat <<EOF\n\x60./x.sh\x60\nEOF', 'a heredoc body with command or parameter substitutions'],
    ['an unquoted heredoc with a parameter expansion', 'cat <<EOF\n${PATH}\nEOF', 'a heredoc body with command or parameter substitutions'],
    ['a command substitution in arithmetic', 'n=$(( $(./x.sh) + 1 ))', 'a command substitution inside $(( )) cannot be analysed'],
    ['a command substitution in an arithmetic command', 'if (($(./x.sh) > 0)); then true; fi', 'a command substitution inside $(( )) cannot be analysed'],
    ['an unquoted heredoc delimiter with a dash', 'cat <<END-X\n$(./x.sh)\nEND-X\n./y.sh', 'a heredoc body with command or parameter substitutions cannot be analysed: <<END-X'],
    ['a heredoc without its delimiter line', "cat <<'EOF'\nliteral\n./x.sh", 'a heredoc with no delimiter line cannot be analysed: <<EOF'],
    ['an env option it does not know', 'env -S "node x.js"', 'cannot analyse the env option "-S"'],
    ['env changing directory with -C', 'env -C pkg bash x.sh', 'cannot analyse the env option "-C"'],
    ['env changing directory with --chdir', 'env --chdir=pkg ./x.sh', 'cannot analyse the env option "--chdir=pkg"'],
    ['env changing directory with an attached -C', 'env -Cpkg ./x.sh', 'cannot analyse the env option "-Cpkg"'],
    ['a nice option it does not know', 'nice --frobnicate ./x.sh', 'cannot analyse the nice option "--frobnicate"'],
    [
      'an unquoted heredoc before a quoted one on the same line',
      "echo <<A <<'B'\n$(sudo true)\nA\nliteral\nB",
      'a heredoc body with command or parameter substitutions cannot be analysed: <<A',
    ],
  ])('refuses %s', (_, text, message) => {
    expect(() => commandSegments(text)).toThrow(message);
  });

  test('refuses backtick command substitution', () => {
    expect(() => commandSegments('v=`./tools/gen.sh`')).toThrow('backtick command substitution cannot be analysed');
  });
});
