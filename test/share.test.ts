import { describe, expect, it } from 'vitest';

import { combineProcedures, shareSubstitutions } from '../src/share.ts';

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
		['an insertion that only some glyphs before it get', replace('insert', [[FIRST, [FIRST, THIRD]]])],
		['a deletion before it', replace('delete', [[FIRST, []]])],
	])('leaves one alone that is called after %s, because it could be at any glyph', (_, earlier) => {
		const original = secondToOther();
		const [[, called]] = calledAfterSharing([
			{ input: [[FIRST, THIRD], [SECOND]], actions: [[0, earlier], [1, original]] },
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

describe('combining procedures', () => {
	const opcodes = [20, 21, 22, 23, 24, 25];
	const HEAD = opcodes[0]!;
	const setters = opcodes.map((glyph): Lookup => {
		return { name: `head to ${glyph}`, replace: new Map(opcodes.map(from => [from, [glyph]])) };
	});
	const procedure = (name: string, result: number, filter = [HEAD, FIRST]): Lookup => {
		return { name, filter, rules: [{ input: [[HEAD], [FIRST]], actions: [[1, replace(name, [[FIRST, [result]]])]] }] };
	};
	const fourAlike = (): Lookup[] => [30, 31, 32, 33].map(result => procedure(`to ${result}`, result));
	const callAtHead = (called: Lookup[]): Lookup => {
		return { name: 'caller', filter: [HEAD], rules: [{ input: [[HEAD]], actions: called.map(lookup => [0, lookup]) }] };
	};
	const combine = (caller: Lookup, called: Lookup[], alsoTopLevel: Lookup[] = []): Lookup[] => {
		const topLevel = [caller, ...alsoTopLevel];
		combineProcedures([...new Set([...topLevel, ...called])], topLevel, { glyphs: opcodes, setters, isCommon: ({ name }) => name === 'common' });
		return caller.rules!.flatMap(rule => rule.actions.map(([, lookup]) => lookup));
	};

	it('calls one lookup for all of them, with HEAD set to a different glyph for each', () => {
		const called = fourAlike();
		const after = combine(callAtHead(called), called);
		const combined = after[1]!;
		expect(after).toEqual([setters[1], combined, setters[2], combined, setters[3], combined, setters[4], combined]);
		// each one only runs for its own glyph, and turns that back into HEAD before it does anything else
		for (const [index, { rules }] of called.entries()) {
			const own = combined.rules!.find(({ input }) => input.length > 1 && input[0]!.includes(opcodes[index + 1]!))!;
			expect(own.input[0]).toEqual([opcodes[index + 1]]);
			expect(own.actions).toEqual([[0, setters[0]], ...rules![0]!.actions]);
		}
	});

	it('turns HEAD back when none of the rules match', () => {
		const called = fourAlike();
		const combined = combine(callAtHead(called), called)[1]!;
		expect(combined.rules!.at(-1)).toEqual({ input: [opcodes.slice(1, 5)], actions: [[0, setters[0]]] });
	});

	it('uses another lookup when there are more than there are glyphs for', () => {
		const called = [...fourAlike(), ...fourAlike(), ...fourAlike()];
		const after = combine(callAtHead(called), called);
		// five fit in each, and the two that are left are not worth combining
		const uses = Map.groupBy(after.filter(({ rules }) => rules), lookup => lookup).values().map(({ length }) => length);
		expect(uses.toArray()).toEqual([5, 5, 1, 1]);
		expect(after.slice(-2)).toEqual(called.slice(-2));
	});

	it.each([
		['sees other glyphs', (odd: Lookup) => [callAtHead([...fourAlike(), odd]), [HEAD, FIRST, SECOND], []] as const],
		['is called at another glyph', (odd: Lookup) => {
			const caller = callAtHead([...fourAlike(), odd]);
			caller.rules!.push({ input: [[HEAD], [FIRST]], actions: [[1, odd]] });
			return [caller, [HEAD, FIRST], []] as const;
		}],
		['is common', (odd: Lookup) => {
			odd.name = 'common';
			return [callAtHead([...fourAlike(), odd]), [HEAD, FIRST], []] as const;
		}],
		['is a top-level lookup', (odd: Lookup) => [callAtHead([...fourAlike(), odd]), [HEAD, FIRST], [odd]] as const],
	])('leaves one alone that %s', (_, setUp) => {
		const odd = procedure('odd', 40);
		const [caller, filter, alsoTopLevel] = setUp(odd);
		odd.filter = [...filter];
		const after = combine(caller, caller.rules!.flatMap(rule => rule.actions.map(([, lookup]) => lookup)), [...alsoTopLevel]);
		expect(after).toContain(odd);
		expect(after).toContain(setters[4]);
	});
});
