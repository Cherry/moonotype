/**
 * Compares the font with real Lua on random programs: node scripts/fuzz.ts [count] [first seed] [simple|calling|printing]
 *
 * `simple` makes programs that the fast tier can run, and `calling` ones with functions and lists that are easy to get
 * wrong. `printing` ones make strings grow and have loops with steps. The others need the slow machine. Programs that run
 * out of fuel, steps, stack, digits or room for arrays or strings are counted, not compared.
 */
import { buildFont } from '../src/build.ts';
import { ERRORS, OUT_OF_FUEL } from '../src/lua.ts';
import { Shaper } from '../src/shape.ts';
import {
	callingProgram,
	printingProgram,
	randomProgram,
	simpleProgram,
} from '../test/random-program.ts';
import { isSame, loadRealLua } from '../test/real-lua.ts';

const UNFINISHED = new Set([OUT_OF_FUEL, ERRORS.steps, ERRORS.deep, ERRORS.full, ERRORS.texts, ERRORS.range]);
const [count, firstSeed, kind] = process.argv.slice(2);
const first = Number(firstSeed ?? 0);
const shaper = new Shaper(buildFont());
const realLua = await loadRealLua();
const totals = { 'same': 0, 'same up to an error': 0, 'different': 0, 'unfinished': 0 };

function programFor(seed: number): string {
	if (kind === 'simple') {
		return simpleProgram(seed);
	}
	if (kind === 'calling') {
		return callingProgram(seed);
	}
	if (kind === 'printing') {
		return printingProgram(seed);
	}
	return randomProgram(seed, { hasFunction: seed % 2 === 1, hasArrays: seed % 4 > 1, hasStrings: seed % 8 > 3 });
}

for (let seed = first; seed < first + Number(count ?? 100); seed++) {
	const program = programFor(seed);
	const expected = await realLua(program);
	const result = shaper.run(program.padEnd(3000));
	const { output, error } = result;
	if (error && UNFINISHED.has(error)) {
		totals.unfinished++;
	} else if (!isSame(result, expected) || result.source.trimEnd() !== program) {
		totals.different++;
		console.log(`seed ${seed}: ${program}\n  lua:  ${JSON.stringify(expected)}\n  font: ${JSON.stringify({ output, error })}`);
	} else {
		totals[error ? 'same up to an error' : 'same']++;
	}
}
console.log(totals);
