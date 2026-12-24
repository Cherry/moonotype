/** Shows where a program spends its shaping budget: node scripts/profile.ts "print(1+2)" */
import { buildFont } from '../src/build.ts';
import { loadMeter } from '../test/harfbuzz/index.ts';

const measure = await loadMeter(buildFont());

for (const program of process.argv.slice(2)) {
	const { operations, length, lookups } = measure(program);
	console.log(`${program}\n  ${operations} operations; the line has ${program.length} characters and needs ${length}`);

	// lookups that only differ in a number do the same job for another cell
	const groups = new Map<string, { calls: number; self: number; total: number; }>();
	for (const { name, calls, self, total } of lookups) {
		const key = name.replaceAll(/\d+/g, '#');
		const group = groups.get(key) ?? { calls: 0, self: 0, total: 0 };
		group.calls += calls;
		group.self += self;
		group.total += total;
		groups.set(key, group);
	}
	console.table(Object.fromEntries([...groups].toSorted(([, first], [, second]) => second.self - first.self).slice(0, 20)));
}
