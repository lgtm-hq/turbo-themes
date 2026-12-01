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
  ])('splits %s', (_, text, expected) => {
    expect(commandSegments(text)).toEqual(expected);
  });

  test('keeps separators inside quotes', () => {
    expect(commandSegments("node x.mjs --grep 'a|b;c' \"d && e\"")).toEqual(["node x.mjs --grep 'a|b;c' \"d && e\""]);
  });

  test('drops comments, backticks in them included', () => {
    expect(commandSegments('# run `x` first\nbun run a # trailing `y`\n')).toEqual(['bun run a']);
  });

  test('refuses backtick command substitution', () => {
    expect(() => commandSegments('v=`./tools/gen.sh`')).toThrow('backtick command substitution cannot be analysed');
  });
});
