import fs from 'node:fs';

import { describe, expect, it } from 'vitest';

import { buildFont } from '../src/build.ts';
import { ERRORS, OUT_OF_FUEL } from '../src/lua.ts';
import { Shaper } from '../src/shape.ts';
import { loadMeter } from './harfbuzz/index.ts';
import { randomProgram } from './random-program.ts';
import { hasRealLua, isSame, loadRealLua } from './real-lua.ts';

const font = buildFont();
const shaper = new Shaper(font);

/** Trailing spaces buy a program more fuel. */
function run(program: string, length = 1500): ReturnType<Shaper['run']> {
	return shaper.run(program.padEnd(length));
}

const UNFINISHED = new Set([OUT_OF_FUEL, ERRORS.steps, ERRORS.deep]);
const FIZZBUZZ = 'for i=1,15 do if i%15==0 then print("FizzBuzz") elseif i%3==0 then print("Fizz") elseif i%5==0 then print("Buzz") else print(i) end end';

describe('programs', () => {
	it.each([
		['precedence', 'print(1+2*3, (1+2)*3, -2*3, 7-2-1)', '7 9 -6 4\n'],
		['division rounds down', 'print(7//2, -7//2, 7//-2, -7//-2)', '3 -4 -4 3\n'],
		['the remainder has the divisor\'s sign', 'print(7%3, -7%3, 7%-3, -7%-3)', '1 2 -2 -1\n'],
		['numbers of ten digits', 'print(9999999999, 99999 * -99999, 9999999999 // 7)', '9999999999 -9999800001 1428571428\n'],
		['big products', 'print(7000*7000, -4999*9999)', '49000000 -49985001\n'],
		['and/or return an operand', 'print(nil or 5, false and 1, 3 and 4, nil and x)', '5 false 4 nil\n'],
		['a skipped error is not an error', 'local x = 0 print(x ~= 0 and 1//x)', 'false\n'],
		['unset names are nil', 'print(nope)', 'nil\n'],
		['names that start with a keyword or another name', 'local end_, a, ab = 1, 2, 3 print(end_, a, ab)', '1 2 3\n'],
		['swapping', 'local a, b = 1, 2 a, b = b, a print(a, b)', '2 1\n'],
		['quotes inside strings', 'print("it\'s", \'say "hi"\')', 'it\'s say "hi"\n'],
		['a string in a variable', 'local s = "moon" for i=1,2 do print(s) end', 'moon\nmoon\n'],
		['joining in print', 'print("a" .. 1 .. "b", 2)', 'a1b 2\n'],
		['comments', 'print(1) -- print("2")', '1\n'],
		['loop steps', 'for i=5,1,-2 do print(i) end for i=2,1 do print("never") end', '5\n3\n1\n'],
		['break leaves only the innermost loop', 'for i=1,2 do while true do break end print(i) end', '1\n2\n'],
		['output wider than the page', `print("${'0123456789'.repeat(9)}")`, `${'0123456789'.repeat(9)}\n`],
		['an empty print', 'print() print(1)', '\n1\n'],
		['a string printed often enough to pass HarfBuzz\'s limits', 'for i=1,100 do print("moon") end', 'moon\n'.repeat(100)],
		['repeat runs its body before the condition', 'local i=5 repeat print(i) i=i+1 until i>3 print("end", i)', '5\nend 6\n'],
		['repeat inside repeat', 'local i=0 repeat i=i+1 local j=0 repeat j=j+1 print(i, j) until j>=i until i>=2', '1 1\n2 1\n2 2\n'],
		['break out of repeat does not evaluate its condition', 'local i=0 repeat i=i+1 if i==1 then break end until i+nil print(i)', '1\n'],
		['a loop soon after a repeat', 'local i=0 repeat i=i+1 until i>2 while i>0 do i=i-1 if i==1 then break end end print(i)', '1\n'],
		['break after skipping a loop', 'for i=1,3 do if false then while true do end end if i==2 then break end print(i) end print(5)', '1\n5\n'],
		['comments in the middle', 'print(1 --[[ "one ] ]] + 2) --[[]] print(4)--[[ last ]]', '3\n4\n'],
		['a line comment with brackets in it', 'print(1) -- [[ x ]] print(2)', '1\n'],
		['strings without parentheses', 'print "a" for i=1,2 do print \'b\' end', 'a\nb\nb\n'],
		['a loop right after another one', 'for i=1,2 do print(i) end while true do print(3) break end', '1\n2\n3\n'],
	])('%s', (_, program, output) => {
		expect(run(program)).toEqual({ source: program.padEnd(1500), output });
	});

	it.each([
		['recursion', 'local function f(n) if n < 2 then return 1 end return n * f(n-1) end print(f(10))', '3628800\n'],
		['calls inside arguments', 'local function f(a, b) return a * 10 + b end print(f(f(1, 2), f(3, 4)))', '154\n'],
		['parameters get their old values back', 'local a, b = 1, 2 local function f(a) a = a + 5 return a end print(f(b), a)', '7 1\n'],
		['missing arguments are nil and extra ones are dropped', 'local function f(a, b) return b end print(f(1), f(1, 2, 3))', 'nil 2\n'],
		['returning out of a loop', 'local function f(n) for i=1,9 do if i > n then return i end end end for k=1,2 do print(f(k)) end', '2\n3\n'],
		['a call as a statement', 'local function f(x) print(x) return end f(1) f("two")', '1\ntwo\n'],
		['and/or do not call what they do not need', 'local x = 0 local function f() x = x + 1 return x end print(false and f(), 1 or 2 + f(), true and f())', 'false 1 1\n'],
		['a string argument without parentheses', 'local function f(s) return s end print(f "x")', 'x\n'],
		['break out of repeat does not call what is in its condition', 'local function f(n) print("called") return n > 2 end local i = 0 repeat i = i + 1 if i == 2 then break end until f(i) print(i)', 'called\n2\n'],
		['returning out of repeat', 'local function f(n) repeat n = n - 1 if n == 2 then return 7 end until n < 0 return n end print(f(4), f(1))', '7 -1\n'],
		['functions with longer names', 'local function add(first, second) return first + second end print(add(1, 2))', '3\n'],
	])('functions: %s', (_, program, output) => {
		expect(run(program, 3000)).toEqual({ source: program.padEnd(3000), output });
	});

	it('runs FizzBuzz without needing extra fuel', () => {
		expect(shaper.run(FIZZBUZZ)).toEqual({
			source: FIZZBUZZ,
			output: '1\n2\nFizz\n4\nBuzz\nFizz\n7\n8\nFizz\nBuzz\n11\nFizz\n13\n14\nFizzBuzz\n',
		});
	});
});

describe('errors', () => {
	it.each([
		['nil + 1', 'print(nil + 1)', ERRORS.arithmetic],
		['1 < nil', 'print(1 < nil)', ERRORS.comparison],
		['dividing by zero', 'print(1 // 0)', ERRORS.division],
		['a loop that never steps', 'for i=1,2,0 do end', ERRORS.loop],
		['break outside a loop', 'break', ERRORS.syntax],
		['an unfinished expression', 'print(1 +)', ERRORS.syntax],
		['a missing end', 'if true then print(1)', ERRORS.blocks],
		['repeat closed with end', 'repeat print(1) end', ERRORS.blocks],
		['until without repeat', 'if true then print(1) until true', ERRORS.blocks],
		['an unfinished comment', 'print(1) --[[ open ]', ERRORS.blocks],
		['blocks nested too deep', `${'do '.repeat(6)}${'end '.repeat(6)}`, ERRORS.blocks],
		['functions as values', 'local f = function() end', ERRORS.unsupported],
		['functions in blocks', 'do local function f() end end', ERRORS.unsupported],
		['calling something that is not a function', 'print(f(1))', ERRORS.call],
		['endless recursion', 'local function f(n) return 1 + f(n) end f(1)', ERRORS.deep],
		['break out of a function', 'local function f() break end while true do f() end', ERRORS.syntax],
		['recursion inside a loop', 'local function f(n) for i=1,2 do f(n) end end f(1)', ERRORS.reentry],
		['too many arguments', 'local function f(a) end f(1, 2, 3, 4)', ERRORS.arguments],
		['tables', 'local t = {}', ERRORS.unsupported],
		['too many names', 'local a = 1 b = 1 c = 1 d = 1 e = 1 f = 1 g = 1 h = 1 i = 1 j = 1 k = 1', ERRORS.variables],
		['a literal with too many digits', 'print(12345678901)', ERRORS.range],
		['a result with too many digits', 'print(9999999999 + 1)', ERRORS.range],
	])('%s', (_, program, error) => {
		expect(run(program).error).toBe(error);
	});

	it('an unfinished string, which takes in any trailing spaces', () => {
		expect(shaper.run('print("a').error).toBe(ERRORS.syntax);
	});

	it('reports only the first error, and then stops', () => {
		expect(run('print(9999999999 * 9999999999) print(1)')).toMatchObject({ output: '', error: ERRORS.range });
		expect(run('for i=9999999990,9999999999,5 do print(i) end')).toMatchObject({ output: '9999999990\n9999999995\n', error: ERRORS.range });
	});

	it('keeps what was printed before the error', () => {
		expect(run('print(1) print(nil + 1)')).toMatchObject({ output: '1\n', error: ERRORS.arithmetic });
	});
});

describe('limits', () => {
	it('says so when HarfBuzz runs out of budget', () => {
		expect(shaper.run('while true do end').error).toBe(OUT_OF_FUEL);
	});

	it('gets more budget from trailing spaces', () => {
		const program = 'local x = 0 for i=1,200 do x = x + i end print(x)';
		expect(shaper.run(program).error).toBe(OUT_OF_FUEL);
		expect(run(program).output).toBe('20100\n');
	});

	it('finishes every program on the website within the budget that Chrome gives its line', async () => {
		const measure = await loadMeter(font);
		const page = fs.readFileSync(new URL('../site/index.html', import.meta.url), 'utf8');
		const programs = page.matchAll(/<pre class="program[^>]*>([^<]*)<\/pre>/g).map(([, code]) => code!.replaceAll('&lt;', '<')).toArray();
		expect(programs.length).toBeGreaterThan(5);
		expect(programs.filter(program => measure(program).length > program.length)).toEqual([]);
	});

	it('stops an endless loop however much budget there is', () => {
		expect(run('while true do end', 5000).error).toBe(ERRORS.steps);
	});

	it('leaves text without a program alone', () => {
		expect(shaper.run(' '.repeat(3))).toEqual({ source: ' '.repeat(3), output: '' });
	});
});

// scripts/fuzz.ts compares many more
describe.skipIf(!hasRealLua)('random programs', () => {
	it('do the same as in real Lua', { timeout: 60000 }, async () => {
		const realLua = await loadRealLua();
		const different: unknown[] = [];
		let compared = 0;
		for (let seed = 0; seed < 100; seed++) {
			const program = randomProgram(seed, seed % 2 === 1);
			const font = run(program);
			if (font.error && UNFINISHED.has(font.error)) {
				continue;
			}
			compared++;
			const lua = await realLua(program);
			if (!isSame(font, lua)) {
				different.push({ seed, program, font, lua });
			}
		}
		expect(different).toEqual([]);
		expect(compared).toBeGreaterThan(80);
	});
});
