import { describe, expect, it } from 'vitest';

import { shareSubstitutions } from '../src/share.ts';

import type { Lookup, Rule } from '../src/otl.ts';

const [FIRST, SECOND, THIRD, ONE, OTHER] = [1, 2, 3, 10, 11] as const;

function replace(name: string, entries: [number, number[]][]): Lookup {
	return { name, replace: new Map(entries) };
}

/** Shares what these rules call, and returns the lookups they call afterwards. */
function calledAfterSharing(rules: Rule[], alsoTopLevel: Lookup[] = []): Lookup[][] {
	const caller: Lookup = { name: 'caller', rules };
	const called = rules.flatMap(rule => rule.actions.map(([, lookup]) => lookup));
	const topLevel = [caller, ...alsoTopLevel];
	shareSubstitutions([...new Set([...topLevel, ...called])], topLevel);
	return rules.map(rule => rule.actions.map(([, lookup]) => lookup));
}

describe('sharing substitutions', () => {
	const firstToOne = (): Lookup => replace('first to one', [[FIRST, [ONE]]]);
	const secondToOther = (): Lookup => replace('second to other', [[SECOND, [OTHER]]]);

	it('combines ones for different glyphs, and keeps what each one does', () => {
		const [[first], [second]] = calledAfterSharing([
			{ input: [[FIRST]], actions: [[0, firstToOne()]] },
			{ input: [[SECOND]], actions: [[0, secondToOther()]] },
		]) as [Lookup[], Lookup[]];
		expect(first).toBe(second);
		expect(first!.replace).toEqual(new Map([[FIRST, [ONE]], [SECOND, [OTHER]]]));
	});

	it('keeps ones apart that replace the same glyph differently', () => {
		const [[first], [second]] = calledAfterSharing([
			{ input: [[FIRST]], actions: [[0, firstToOne()]] },
			{ input: [[FIRST]], actions: [[0, replace('first to other', [[FIRST, [OTHER]]])]] },
		]) as [Lookup[], Lookup[]];
		expect(first!.replace!.get(FIRST)).toEqual([ONE]);
		expect(second!.replace!.get(FIRST)).toEqual([OTHER]);
	});

	it('does not replace a glyph that a caller relies on being left alone', () => {
		const [[first]] = calledAfterSharing([
			{ input: [[FIRST, SECOND]], actions: [[0, firstToOne()]] },
			{ input: [[SECOND]], actions: [[0, secondToOther()]] },
		]) as [Lookup[], Lookup[]];
		expect(first!.replace!.has(SECOND)).toBe(false);
	});

	it('takes into account what an earlier action turned the glyph into', () => {
		const [[, second]] = calledAfterSharing([
			{ input: [[FIRST]], actions: [[0, replace('first to second', [[FIRST, [SECOND]]])], [0, replace('third to one', [[THIRD, [ONE]]])]] },
			{ input: [[SECOND]], actions: [[0, secondToOther()]] },
		]) as [Lookup[], Lookup[]];
		expect(second!.replace!.has(SECOND)).toBe(false);
	});

	it.each([
		['another procedure', { name: 'procedure', rules: [{ input: [[FIRST]], actions: [] }] }],
		['an insertion before it', replace('insert', [[FIRST, [FIRST, THIRD]]])],
		['a deletion before it', replace('delete', [[FIRST, []]])],
	])('leaves one alone that is called after %s, because it could be at any glyph', (_, earlier) => {
		const original = secondToOther();
		const [[, called]] = calledAfterSharing([
			{ input: [[FIRST], [SECOND]], actions: [[0, earlier], [1, original]] },
			{ input: [[FIRST]], actions: [[0, firstToOne()]] },
		]) as [Lookup[], Lookup[]];
		expect(called).toBe(original);
	});

	it('leaves top-level ones alone, because they see the whole line', () => {
		const original = firstToOne();
		const [[called]] = calledAfterSharing([
			{ input: [[FIRST]], actions: [[0, original]] },
			{ input: [[SECOND]], actions: [[0, secondToOther()]] },
		], [original]) as [Lookup[], Lookup[]];
		expect(called).toBe(original);
		expect(original.replace).toEqual(new Map([[FIRST, [ONE]]]));
	});
});
