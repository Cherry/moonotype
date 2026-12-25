/**
 * Compares the font with real Lua on random programs: node scripts/fuzz.ts [count] [first seed]
 *
 * Programs that run out of fuel, steps, stack or room for arrays or strings are counted, not compared.
 */
import { buildFont } from '../src/build.ts';
import { ERRORS, OUT_OF_FUEL } from '../src/lua.ts';
import { Shaper } from '../src/shape.ts';
import { randomProgram } from '../test/random-program.ts';
import { isSame, loadRealLua } from '../test/real-lua.ts';

const UNFINISHED = new Set([OUT_OF_FUEL, ERRORS.steps, ERRORS.deep, ERRORS.full, ERRORS.texts]);
const [count = 100, firstSeed = 0] = process.argv.slice(2).map(Number);
const shaper = new Shaper(buildFont());
const realLua = await loadRealLua();
const totals = { 'same': 0, 'same up to an error': 0, 'different': 0, 'unfinished': 0 };

for (let seed = firstSeed; seed < firstSeed + count; seed++) {
	const program = randomProgram(seed, { hasFunction: seed % 2 === 1, hasArrays: seed % 4 > 1, hasStrings: seed % 8 > 3 });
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
