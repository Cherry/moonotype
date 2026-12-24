/** Runs programs from the command line: node scripts/try.ts "print(1+2)" */
import { buildFont } from '../src/build.ts';
import { Shaper } from '../src/shape.ts';

const shaper = new Shaper(buildFont());
for (const program of process.argv.slice(2)) {
	const start = performance.now();
	const result = shaper.run(program);
	console.log(program, result, `${(performance.now() - start).toFixed(1)} ms`);
}
