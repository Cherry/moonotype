/** Measures the programs in the README's fuel table, and prints that table: node scripts/fuel.ts */
import { buildFont } from '../src/build.ts';
import { Shaper } from '../src/shape.ts';
import { loadMeter } from '../test/harfbuzz/index.ts';

const PROGRAMS = {
	'squares of 1 to 5': 'for i=1,5 do print(i, i*i) end',
	'FizzBuzz to 15': 'for i=1,15 do if i%15==0 then print("FizzBuzz") elseif i%3==0 then print("Fizz") elseif i%5==0 then print("Buzz") else print(i) end end',
	'Fibonacci below 1,000': 'local a, b = 0, 1 while a < 1000 do print(a) a, b = b, a+b end',
	'primes up to 20': 'for n=2,20 do local p=true for d=2,n-1 do if n%d==0 then p=false break end end if p then print(n) end end',
	'factorial of 10, recursive': 'local function f(n) if n < 2 then return 1 end return n * f(n-1) end print(f(10))',
	'sorting 5 numbers': 'local t = {5, 3, 9, 1, 7} for i=1,#t do for j=1,#t-i do if t[j] > t[j+1] then t[j], t[j+1] = t[j+1], t[j] end end end for i=1,#t do print(t[i]) end',
	'Collatz steps from 27 (111 of them)': 'local n,s=27,0 while n~=1 do if n%2==0 then n=n//2 else n=3*n+1 end s=s+1 end print(s)',
};
/** More than any of the programs need. */
const LONGEST_LINE = 1000;

const font = buildFont();
const shaper = new Shaper(font);
const measure = await loadMeter(font);

// the released HarfBuzz does not say how much it used, so this looks for the shortest line that still gives the output
function shortestLine(program: string): string {
	const outputAt = (length: number): string => shaper.glyphs(program.padEnd(length)).filter(name => name.startsWith('output ')).join('');
	const expected = outputAt(LONGEST_LINE);
	if (!expected) {
		throw new Error(`does not finish in ${LONGEST_LINE} characters: ${program}`);
	}
	if (outputAt(program.length) === expected) {
		return `${program.length} or less`;
	}
	let tooShort = program.length;
	let enough = LONGEST_LINE;
	while (enough - tooShort > 1) {
		const middle = Math.floor((tooShort + enough) / 2);
		if (outputAt(middle) === expected) {
			enough = middle;
		} else {
			tooShort = middle;
		}
	}
	return String(enough);
}

console.log('| Program | Line length | Needs, HarfBuzz 15.0 | Needs, Chromium main |');
console.log('| --- | --- | --- | --- |');
for (const [name, program] of Object.entries(PROGRAMS)) {
	console.log(`| ${name} | ${program.length} | ${shortestLine(program)} | ${measure(program).length} |`);
}
