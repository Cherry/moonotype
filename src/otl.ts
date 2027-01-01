/** Serializes the OpenType layout tables (GSUB, GPOS, GDEF) from a small in-memory model of lookups. */
import { combineProcedures, shareSubstitutions } from './share.ts';

import type { Opcodes } from './share.ts';

export type GlyphSet = readonly number[];

export interface Rule {
	/** Glyphs before the match, nearest first. */
	back?: GlyphSet[];
	input: GlyphSet[];
	ahead?: GlyphSet[];
	/** Lookups to run at positions of `input`, in order. */
	actions: [position: number, lookup: Lookup][];
}

export type Substitution = Map<number, number[]>;

/** Glyphs that all move by the same distance, as ranges of the first and the last one. */
export interface Shift {
	by: number;
	ranges: [first: number, last: number][];
}

export interface Lookup {
	name: string;
	/** Glyph replacements. A lookup has these, `shifts`, `join`, `rules` or `backwards`. */
	replace?: Substitution;
	/** Replacements that only add to the number of the glyph, which take up next to no room however many there are. */
	shifts?: Shift[];
	/** Runs of neighbouring glyphs that turn into one. The longest run wins. */
	join?: [run: number[], result: number][];
	rules?: Rule[];
	/** The same rules in parts, for ones that would be slower if they were packed together. */
	sections?: Rule[][];
	/** One-for-one replacements of glyphs that come right before one of `ahead`, made from the end of the line backwards. */
	backwards?: { replace: Map<number, number>; ahead: GlyphSet; };
	/** When set, the lookup sees only these mark glyphs and skips everything else. */
	filter?: GlyphSet;
	/** What its rules look for is far away, so moving there and back costs more than it saves. */
	isFar?: boolean;
	/** Whether a lookup with a filter also sees every glyph that is not a mark. */
	seesText?: boolean;
}

/** Lookup headers are found through 16-bit offsets. */
export const HEADER_LIMIT = 0x01_00_00;
const IGNORE_BASES = 0x00_02;
const USE_MARK_FILTERING_SET = 0x00_10;
/** Class-based rules are quick to reject, but past this many per original rule separate subtables are quicker. */
const MAX_CLASS_EXPANSION = 8;
/** With more rules than this in a list, HarfBuzz looks at two glyphs before trying any of them, even if every rule needs only one. */
export const MAX_SLOW_RULES = 4;
/** It can skip rules of long lists together if the second glyph is part of the input, but then it moves there and back, which short ones are not worth. */
const MIN_SKIPPED_RULES = 64;
/** Leaves some room below what 16-bit offsets can reach. */
const MAX_SUBTABLE_SIZE = 60000;
/** Every glyph takes four bytes. */
const MAX_SINGLE_REPLACEMENTS = MAX_SUBTABLE_SIZE / 4;
/** Shifting takes a subtable for each distance, so it is only worth it for this many glyphs. */
const MIN_SHIFTED = 256;
const MIN_SHIFTED_PER_RANGE = 16;
/** Subtables with this many sequences each have offsets that are the same, and those take up next to nothing after the first time. */
const SEQUENCES_PER_SUBTABLE = 256;

export class Bytes {
	private data = new Uint8Array(256);
	length = 0;

	private reserve(count: number): void {
		if (this.length + count > this.data.length) {
			const grown = new Uint8Array(Math.max(this.data.length * 2, this.length + count));
			grown.set(this.data);
			this.data = grown;
		}
	}

	u8(value: number): this {
		this.reserve(1);
		this.data[this.length++] = value;
		return this;
	}

	u16(value: number): this {
		if (value < 0 || value > 0xFF_FF) {
			throw new RangeError(`${value} does not fit in 16 bits`);
		}
		return this.u8(value >> 8).u8(value & 0xFF);
	}

	i16(value: number): this {
		return this.u16(value & 0xFF_FF);
	}

	u32(value: number): this {
		return this.u16(value >>> 16).u16(value & 0xFF_FF);
	}

	tag(value: string): this {
		for (const char of value) {
			this.u8(char.codePointAt(0)!);
		}
		return this;
	}

	append(bytes: Uint8Array): this {
		this.reserve(bytes.length);
		this.data.set(bytes, this.length);
		this.length += bytes.length;
		return this;
	}

	setU16(position: number, value: number): void {
		if (value < 0 || value > 0xFF_FF) {
			throw new RangeError(`offset ${value} does not fit in 16 bits`);
		}
		this.data[position] = value >> 8;
		this.data[position + 1] = value & 0xFF;
	}

	setU32(position: number, value: number): void {
		this.setU16(position, value >>> 16);
		this.setU16(position + 2, value & 0xFF_FF);
	}

	done(): Uint8Array {
		return this.data.slice(0, this.length);
	}
}

function contentKey(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString('latin1');
}

/** A table whose 16-bit offsets point at child tables placed after it. Identical children are stored once. */
class Table {
	private children: { position: number; child: Uint8Array; }[] = [];
	readonly bytes = new Bytes();

	offset(child: Uint8Array): this {
		this.children.push({ position: this.bytes.length, child });
		this.bytes.u16(0);
		return this;
	}

	done(): Uint8Array {
		const placed = new Map<string, number>();
		for (const { position, child } of this.children) {
			const key = contentKey(child);
			let at = placed.get(key);
			if (at === undefined) {
				at = this.bytes.length;
				placed.set(key, at);
				this.bytes.append(child);
			}
			this.bytes.setU16(position, at);
		}
		return this.bytes.done();
	}
}

function sorted(set: Iterable<number>): number[] {
	return [...new Set(set)].toSorted((first, second) => first - second);
}

export function coverage(set: Iterable<number>): Uint8Array {
	const glyphs = sorted(set);
	const ranges: [first: number, last: number, index: number][] = [];
	for (const [index, glyph] of glyphs.entries()) {
		const last = ranges.at(-1);
		if (last && last[1] === glyph - 1) {
			last[1] = glyph;
		} else {
			ranges.push([glyph, glyph, index]);
		}
	}
	const bytes = new Bytes();
	if (ranges.length * 3 < glyphs.length) {
		bytes.u16(2).u16(ranges.length);
		for (const [first, last, index] of ranges) {
			bytes.u16(first).u16(last).u16(index);
		}
	} else {
		bytes.u16(1).u16(glyphs.length);
		for (const glyph of glyphs) {
			bytes.u16(glyph);
		}
	}
	return bytes.done();
}

function coverageOfRanges(ranges: Shift['ranges']): Uint8Array {
	const bytes = new Bytes().u16(2).u16(ranges.length);
	let index = 0;
	for (const [first, last] of ranges.toSorted(([one], [other]) => one - other)) {
		bytes.u16(first).u16(last).u16(index);
		index += last - first + 1;
	}
	return bytes.done();
}

/** Lists of classes can be large, but offsets still have to reach past them. */
const MAX_CLASS_LIST = 20000;

export function classDef(classes: Map<number, number>): Uint8Array {
	const ranges: [first: number, last: number, value: number][] = [];
	for (const glyph of sorted(classes.keys())) {
		const value = classes.get(glyph)!;
		const last = ranges.at(-1);
		if (last && last[1] === glyph - 1 && last[2] === value) {
			last[1] = glyph;
		} else {
			ranges.push([glyph, glyph, value]);
		}
	}
	const [start, end] = [ranges[0]?.[0] ?? 0, ranges.at(-1)?.[1] ?? 0];
	const size = end - start + 1;
	// a list of every glyph is quicker to search than ranges, and packs far better because the classes of numbers repeat
	if (size < MAX_CLASS_LIST && size < 12 * ranges.length) {
		const bytes = new Bytes().u16(1).u16(start)
			.u16(size);
		for (let glyph = start; glyph <= end; glyph++) {
			bytes.u16(classes.get(glyph) ?? 0);
		}
		return bytes.done();
	}
	const bytes = new Bytes().u16(2).u16(ranges.length);
	for (const [first, last, value] of ranges) {
		bytes.u16(first).u16(last).u16(value);
	}
	return bytes.done();
}

type IndexOf = (lookup: Lookup) => number;
/** How likely a glyph is to be in the place that it is for. Only how that compares to other glyphs there matters. */
export type Odds = (glyph: number) => number;

function writeActions(bytes: Bytes, rule: Rule, indexOf: IndexOf): void {
	for (const [position, lookup] of rule.actions) {
		bytes.u16(position).u16(indexOf(lookup));
	}
}

function replacementSubtable(glyphs: number[], map: Substitution): Uint8Array {
	const table = new Table();
	table.bytes.u16(2);
	table.offset(coverage(glyphs)).bytes.u16(glyphs.length);
	for (const glyph of glyphs) {
		const sequence = map.get(glyph)!;
		table.bytes.u16(sequence[0]!);
	}
	return table.done();
}

/** Replaces glyphs with as many glyphs each. The coverage goes last, so that subtables of the same size have the same offsets. */
function sequenceSubtable(glyphs: number[], map: Substitution): Uint8Array {
	const { length } = map.get(glyphs[0]!)!;
	const start = 6 + (2 * glyphs.length);
	const size = 2 + (2 * length);
	// deleting is the same for every glyph
	const count = length === 0 ? 1 : glyphs.length;
	const bytes = new Bytes().u16(1).u16(start + (count * size))
		.u16(glyphs.length);
	for (const index of glyphs.keys()) {
		bytes.u16(start + (length === 0 ? 0 : index * size));
	}
	for (const glyph of glyphs.slice(0, count)) {
		bytes.u16(length);
		for (const item of map.get(glyph)!) {
			bytes.u16(item);
		}
	}
	return bytes.append(coverage(glyphs)).done();
}

function chunks<T>(list: T[], size: number): T[][] {
	return Array.from({ length: Math.ceil(list.length / size) }, (_, index) => list.slice(index * size, (index + 1) * size));
}

function shiftSubtable({ by, ranges }: Shift): Uint8Array {
	const table = new Table();
	table.bytes.u16(1);
	table.offset(coverageOfRanges(ranges)).bytes.i16(by);
	return table.done();
}

/** Glyphs next to each other that move by the same distance take up next to no room, however many there are. */
function encodeSingles(glyphs: number[], map: Substitution): Uint8Array[] {
	const runs: Shift[] = [];
	for (const [by, alike] of Map.groupBy(glyphs, glyph => map.get(glyph)![0]! - glyph)) {
		const ranges: Shift['ranges'] = [];
		for (const glyph of alike) {
			const last = ranges.at(-1);
			if (last && last[1] === glyph - 1) {
				last[1] = glyph;
			} else {
				ranges.push([glyph, glyph]);
			}
		}
		if (alike.length >= Math.max(MIN_SHIFTED, MIN_SHIFTED_PER_RANGE * ranges.length)) {
			runs.push({ by, ranges });
		}
	}
	const shifted = new Set(runs.map(({ by }) => by));
	const others = glyphs.filter(glyph => !shifted.has(map.get(glyph)![0]! - glyph));
	return [...runs.map(run => shiftSubtable(run)), ...chunks(others, MAX_SINGLE_REPLACEMENTS).map(part => replacementSubtable(part, map))];
}

function encodeReplacements(map: Substitution): Encoded {
	const glyphs = sorted(map.keys());
	if (glyphs.every(glyph => map.get(glyph)!.length === 1)) {
		return { type: 1, subtables: encodeSingles(glyphs, map) };
	}
	const byLength = Map.groupBy(glyphs, glyph => map.get(glyph)!.length);
	return {
		type: 2,
		subtables: byLength.entries().flatMap(([length, alike]) => chunks(alike, length === 0 ? MAX_SINGLE_REPLACEMENTS : SEQUENCES_PER_SUBTABLE).map(part => sequenceSubtable(part, map))).toArray(),
	};
}

function joinSubtable(join: NonNullable<Lookup['join']>): Uint8Array {
	const byFirst = Map.groupBy(join, ([run]) => run[0]!);
	const glyphs = sorted(byFirst.keys());
	const table = new Table();
	table.bytes.u16(1);
	table.offset(coverage(glyphs)).bytes.u16(glyphs.length);
	for (const glyph of glyphs) {
		const runs = byFirst.get(glyph)!.toSorted(([first], [second]) => second.length - first.length);
		const set = new Table();
		set.bytes.u16(runs.length);
		for (const [run, result] of runs) {
			const bytes = new Bytes().u16(result).u16(run.length);
			for (const part of run.slice(1)) {
				bytes.u16(part);
			}
			set.offset(bytes.done());
		}
		table.offset(set.done());
	}
	return table.done();
}

function backwardsSubtable({ replace, ahead }: NonNullable<Lookup['backwards']>): Uint8Array {
	const glyphs = sorted(replace.keys());
	const table = new Table();
	table.bytes.u16(1);
	table.offset(coverage(glyphs)).bytes.u16(0).u16(1);
	table.offset(coverage(ahead)).bytes.u16(glyphs.length);
	for (const glyph of glyphs) {
		table.bytes.u16(replace.get(glyph)!);
	}
	return table.done();
}

function chainSubtable(rule: Rule, indexOf: IndexOf): Uint8Array {
	const table = new Table();
	table.bytes.u16(3);
	for (const sets of [rule.back ?? [], rule.input, rule.ahead ?? []]) {
		table.bytes.u16(sets.length);
		for (const set of sets) {
			table.offset(coverage(set));
		}
	}
	table.bytes.u16(rule.actions.length);
	writeActions(table.bytes, rule, indexOf);
	return table.done();
}

function contextSubtable(rule: Rule, indexOf: IndexOf): Uint8Array {
	const table = new Table();
	table.bytes.u16(3).u16(rule.input.length).u16(rule.actions.length);
	for (const set of rule.input) {
		table.offset(coverage(set));
	}
	writeActions(table.bytes, rule, indexOf);
	return table.done();
}

/** A rule of a class-based subtable: the classes it needs, one for each position before and after the first. */
interface Entry {
	back: number[];
	ids: number[];
	rule: Rule;
}

const isStartOf = (first: number[], second: number[]): boolean => first.length <= second.length && first.every((id, index) => id === second[index]);

/** Whether the first one matches everywhere that the second one does. */
const covers = (first: Entry, second: Entry): boolean => isStartOf(first.back, second.back) && isStartOf(first.ids, second.ids);

/**
 * HarfBuzz tries the rules one by one, so the likeliest go first. But it skips a run of rules that need the same second
 * glyph all at once, so those stay together. Rules that can match the same glyphs keep their order.
 */
function likeliestFirst(entries: Entry[], oddsOf: (id: number) => number): Entry[] {
	const rest = entries.filter((entry, index) => !entries.slice(0, index).some(earlier => covers(earlier, entry)))
		.map((entry) => {
			return { entry, waitsFor: new Set<Entry>() };
		});
	for (const [index, { entry, waitsFor }] of rest.entries()) {
		for (const { entry: earlier } of rest.slice(0, index)) {
			if (covers(entry, earlier)) {
				waitsFor.add(earlier);
			}
		}
	}
	const ordered: Entry[] = [];
	const queue = rest.toSorted(({ entry: { ids: first } }, { entry: { ids: second } }) => {
		const at = first.findIndex((id, index) => id !== second[index]);
		return at === -1 || second[at] === undefined ? 0 : (oddsOf(second[at]) - oddsOf(first[at]!)) || first[at]! - second[at];
	});
	while (queue.length > 0) {
		const [{ entry }] = queue.splice(queue.findIndex(({ waitsFor }) => waitsFor.size === 0), 1) as [typeof queue[number]];
		ordered.push(entry);
		for (const { waitsFor } of queue) {
			waitsFor.delete(entry);
		}
	}
	return ordered;
}

/** More than any glyph. */
const AHEAD = 65536;
const setsAhead = new WeakMap<GlyphSet, GlyphSet>();
/** Rules whose lookahead has glyphs of its own, so that it can have other classes than the same glyphs in the input. */
const setAhead = (rule: Rule): Rule => {
	return {
		...rule,
		ahead: rule.ahead?.map((set) => {
			const found = setsAhead.get(set) ?? set.map(glyph => glyph + AHEAD);
			setsAhead.set(set, found);
			return found;
		}),
	};
};

/**
 * Packs many rules into one class-based subtable. Overlapping glyph sets are split into disjoint classes first, so a
 * rule becomes one entry per combination. Returns undefined when that expansion is too big to be worth it.
 */
function classSubtable(rules: Rule[], isChained: boolean, indexOf: IndexOf, odds?: Odds, isFar = false, isApart = false): Uint8Array | undefined {
	const sequenceOf = ({ back = [], input, ahead = [] }: Rule): GlyphSet[] => [...back, ...input, ...ahead];
	const sets = [...new Set(rules.flatMap(rule => sequenceOf(rule)))];
	// which sets a glyph is in, as a number for each combination, because joining lists of them took most of the build
	const signatures = new Map<number, number>();
	const combinations = new Map<number, number>();
	for (const [index, set] of sets.entries()) {
		for (const glyph of new Set(set)) {
			const key = ((signatures.get(glyph) ?? 0) * sets.length) + index;
			const signature = combinations.get(key) ?? combinations.size + 1;
			combinations.set(key, signature);
			signatures.set(glyph, signature);
		}
	}
	const alike = Map.groupBy(signatures.keys(), glyph => signatures.get(glyph)!).values()
		.map((glyphs) => {
			return { glyphs, odds: Math.max(...glyphs.map(glyph => odds?.(glyph) ?? 0)) };
		})
		.toArray()
		// HarfBuzz only remembers the class of a glyph if it is below 255, so the likeliest get the lowest numbers
		.toSorted((first, second) => second.odds - first.odds);
	const classes = new Map(alike.flatMap(({ glyphs }, index) => glyphs.map(glyph => [glyph, index + 1] as const)));
	const classesOf = new Map(sets.map(set => [set, sorted(set.map(glyph => classes.get(glyph)!))]));

	let total = 0;
	for (const rule of rules) {
		total += sequenceOf(rule).reduce((product, set) => product * classesOf.get(set)!.length, 1);
	}
	if (total > MAX_CLASS_EXPANSION * rules.length) {
		return undefined;
	}

	const byFirst = new Map<number, Entry[]>();
	for (const rule of rules) {
		let sequences: number[][] = [[]];
		for (const set of sequenceOf(rule)) {
			sequences = sequences.flatMap(prefix => classesOf.get(set)!.map(id => [...prefix, id]));
		}
		const backLength = rule.back?.length ?? 0;
		for (const combination of sequences) {
			const first = combination[backLength]!;
			const entries = byFirst.get(first) ?? [];
			entries.push({ back: combination.slice(0, backLength), ids: combination.slice(backLength + 1), rule });
			byFirst.set(first, entries);
		}
	}

	const write = ({ back, ids, rule }: Entry, minInput: number): Uint8Array => {
		const bytes = new Bytes();
		const writeClasses = (part: number[]): void => {
			for (const id of part) {
				bytes.u16(id);
			}
		};
		if (isChained) {
			const inputEnd = isApart ? rule.input.length - 1 : Math.min(ids.length, Math.max(rule.input.length - 1, minInput));
			bytes.u16(back.length);
			writeClasses(back);
			bytes.u16(inputEnd + 1);
			writeClasses(ids.slice(0, inputEnd));
			bytes.u16(ids.length - inputEnd);
			writeClasses(ids.slice(inputEnd));
			bytes.u16(rule.actions.length);
		} else {
			bytes.u16(rule.input.length).u16(rule.actions.length);
			writeClasses(ids);
		}
		writeActions(bytes, rule, indexOf);
		return bytes.done();
	};

	try {
		const table = new Table();
		table.bytes.u16(2);
		table.offset(coverage(rules.flatMap(rule => rule.input[0]!)));
		const classBytes = classDef(new Map(classes.entries().filter(([glyph]) => glyph < AHEAD)));
		table.offset(classBytes);
		if (isApart) {
			table.offset(classBytes).offset(classDef(new Map(classes.entries().filter(([glyph]) => glyph >= AHEAD).map(([glyph, id]) => [glyph - AHEAD, id]))));
		} else if (isChained) {
			table.offset(classBytes).offset(classBytes);
		}
		table.bytes.u16(alike.length + 1);
		for (let id = 0; id <= alike.length; id++) {
			const entries = byFirst.get(id);
			if (!entries) {
				table.bytes.u16(0);
				continue;
			}
			const ruleSet = new Table();
			const ordered = odds ? likeliestFirst(entries, other => alike[other - 1]!.odds) : entries;
			// it would look for the next two glyphs, and rules that look back are not close to those
			if (odds && ordered.length > MAX_SLOW_RULES && ordered.some(({ back }) => back.length > 0)) {
				return undefined;
			}
			// nor is there a second glyph nearby if no rule needs one, so a few rules should not turn into many
			const isSpread = ordered.length > MAX_SLOW_RULES && new Set(ordered.map(({ rule }) => rule)).size <= MAX_SLOW_RULES;
			if (odds && isSpread && ordered.every(({ ids }) => ids.length < 2)) {
				return undefined;
			}
			// it can only skip runs, or the whole list, if the second glyph is part of the input
			const minInput = odds && !isFar && ordered.length > MIN_SKIPPED_RULES ? 1 : 0;
			ruleSet.bytes.u16(ordered.length);
			for (const entry of ordered) {
				ruleSet.offset(write(entry, minInput));
			}
			table.offset(ruleSet.done());
		}
		return table.done();
	} catch (error) {
		if (error instanceof RangeError) {
			return undefined;
		}
		throw error;
	}
}

interface Encoded {
	type: number;
	subtables: Uint8Array[];
}

/**
 * Matches glyphs after the last one a rule changes as lookahead instead of input. The result is the same, but HarfBuzz
 * moves to the end of the input after a match, and that movement is what programs spend most of their budget on.
 */
function readAhead(rule: Rule): Rule {
	if (rule.ahead) {
		return rule;
	}
	const used = Math.max(0, ...rule.actions.map(([position]) => position)) + 1;
	return { ...rule, input: rule.input.slice(0, used), ahead: rule.input.slice(used) };
}

function encodeRules(rules: Rule[], isChained: boolean, indexOf: IndexOf, odds?: Odds, isFar?: boolean): Uint8Array[] {
	const single = isChained ? chainSubtable : contextSubtable;
	const pack = (part: Rule[]): Uint8Array | undefined => {
		if (part.length === 1) {
			return single(part[0]!, indexOf);
		}
		const packed = classSubtable(part, isChained, indexOf, odds, isFar);
		// rules that can match the same glyphs have to keep their order, and these classes only show that for rules of one length
		if (packed || !isChained || part.some(({ input }) => input.length !== part[0]!.input.length)) {
			return packed;
		}
		return classSubtable(part.map(rule => setAhead(rule)), isChained, indexOf, odds && (glyph => odds(glyph % AHEAD)), isFar, true);
	};
	// One broad rule can keep a whole list from packing. HarfBuzz searches the line again for each subtable, so each one
	// takes as many of the rules that are left as it can.
	const subtables: Uint8Array[] = [];
	let start = 0;
	while (start < rules.length) {
		let count = 1;
		let packed = pack(rules.slice(start, start + 1))!;
		let tooMany = rules.length - start + 1;
		while (tooMany - count > 1) {
			const middle = Math.floor((count + tooMany) / 2);
			const attempt = pack(rules.slice(start, start + middle));
			if (attempt) {
				count = middle;
				packed = attempt;
			} else {
				tooMany = middle;
			}
		}
		subtables.push(packed);
		start += count;
	}
	return subtables;
}

interface FeatureLookups {
	tag: string;
	lookups: number[];
}

function layoutTable(features: FeatureLookups[], lookupList: Uint8Array): Uint8Array {
	const language = new Bytes().u16(0).u16(0xFF_FF)
		.u16(features.length);
	for (const index of features.keys()) {
		language.u16(index);
	}
	const script = new Table();
	script.offset(language.done()).bytes.u16(0);
	const scriptBytes = script.done();
	const scriptList = new Table();
	scriptList.bytes.u16(2);
	for (const tag of ['DFLT', 'latn']) {
		scriptList.bytes.tag(tag);
		scriptList.offset(scriptBytes);
	}
	const featureList = new Table();
	featureList.bytes.u16(features.length);
	for (const { tag, lookups } of features) {
		const feature = new Bytes().u16(0).u16(lookups.length);
		for (const index of lookups) {
			feature.u16(index);
		}
		featureList.bytes.tag(tag);
		featureList.offset(feature.done());
	}
	const scripts = scriptList.done();
	const featureBytes = featureList.done();
	const header = 10;
	return new Bytes()
		.u32(0x00_01_00_00)
		.u16(header)
		.u16(header + scripts.length)
		.u16(header + scripts.length + featureBytes.length)
		.append(scripts)
		.append(featureBytes)
		.append(lookupList)
		.done();
}

export interface LayoutStats {
	lookups: number;
	subtables: number;
	filters: number;
	/** How much of HEADER_LIMIT is used. */
	headerBytes: number;
}

/** Everything reachable from the top-level lookups, which come first and keep their order. */
function reachable(topLevel: Lookup[]): Map<Lookup, number> {
	const lookups = [...topLevel];
	const indexes = new Map(lookups.map((lookup, index) => [lookup, index]));
	// lookups grows while it is walked
	for (let at = 0; at < lookups.length; at++) {
		for (const [, called] of lookups[at]!.rules?.flatMap(rule => rule.actions) ?? []) {
			if (indexes.has(called)) {
				continue;
			}

			indexes.set(called, lookups.length);
			lookups.push(called);
		}
	}
	return indexes;
}

/** Marks are the machine, and bases are what gets drawn. */
function lookupFlag({ filter, seesText }: Lookup): number {
	if (!filter) {
		return 0;
	}
	return seesText ? USE_MARK_FILTERING_SET : USE_MARK_FILTERING_SET | IGNORE_BASES;
}

/** Builds GSUB from the lookups that run in order on every line, plus whatever they call. */
export function buildGsub(topLevel: Lookup[], feature: string, opcodes: Opcodes, odds: Odds): { gsub: Uint8Array; markSets: GlyphSet[]; stats: LayoutStats; lookupNames: string[]; } {
	combineProcedures(reachable(topLevel).keys().toArray(), topLevel, opcodes);
	shareSubstitutions(reachable(topLevel).keys().toArray(), topLevel);
	const indexes = reachable(topLevel);
	const indexOf: IndexOf = lookup => indexes.get(lookup)!;

	const markSets: GlyphSet[] = [];
	const markSetIds = new Map<string, number>();
	const encodedRules = new Map<Rule[], Encoded>();
	const subtableIds = new Map<string, number>();
	const subtables: { type: number; bytes: Uint8Array; }[] = [];

	function encode(lookup: Lookup): Encoded {
		if (lookup.replace) {
			return encodeReplacements(lookup.replace);
		}
		if (lookup.shifts) {
			return { type: 1, subtables: lookup.shifts.map(shift => shiftSubtable(shift)) };
		}
		if (lookup.join) {
			return { type: 4, subtables: [joinSubtable(lookup.join)] };
		}
		if (lookup.backwards) {
			return { type: 8, subtables: [backwardsSubtable(lookup.backwards)] };
		}
		if (!lookup.rules?.length) {
			throw new Error(`lookup ${lookup.name} has no rules`);
		}
		// lookups that differ only in their filter share one rules array, and so one copy of the subtables
		let shared = encodedRules.get(lookup.rules);
		if (!shared) {
			// a lookup without a filter is part of the lexer, where the end of a match decides what is lexed next
			const isCalled = !topLevel.includes(lookup);
			const sections = (lookup.sections ?? [lookup.rules]).map(rules => (lookup.filter ? rules.map(rule => readAhead(rule)) : rules));
			// A lookup can only have one type of subtable. HarfBuzz does not charge the chained one for the distance to the end of
			// the match in a pass with padding.
			const isChained = sections.flat().some(rule => rule.back?.length || rule.ahead?.length || rule.input.length > 1);
			shared = { type: isChained ? 6 : 5, subtables: sections.flatMap(rules => encodeRules(rules, isChained, indexOf, isCalled ? odds : undefined, lookup.isFar)) };
			encodedRules.set(lookup.rules, shared);
		}
		return shared;
	}

	function subtableId(type: number, bytes: Uint8Array): number {
		const key = `${type}:${contentKey(bytes)}`;
		let id = subtableIds.get(key);
		if (id === undefined) {
			id = subtables.length;
			subtableIds.set(key, id);
			subtables.push({ type, bytes });
		}
		return id;
	}

	function markSetId(filter: GlyphSet): number {
		const glyphs = sorted(filter);
		const key = glyphs.join(',');
		let id = markSetIds.get(key);
		if (id === undefined) {
			id = markSets.length;
			markSetIds.set(key, id);
			markSets.push(glyphs);
		}
		return id;
	}

	const headers = indexes.keys().map((lookup) => {
		const { type, subtables: parts } = encode(lookup);
		const ids = parts.map(bytes => subtableId(type, bytes));
		const markSet = lookup.filter ? markSetId(lookup.filter) : undefined;
		const flag = lookupFlag(lookup);
		return { key: [flag, markSet, ...ids].join(','), ids, markSet, flag, size: 6 + (2 * ids.length) + (markSet === undefined ? 0 : 2) };
	}).toArray();

	const list = new Bytes().u16(headers.length);
	let headerBytes = 2 + (2 * headers.length);
	// passes that repeat need an entry in the list each, but those can all point at one header
	const distinct = new Map(headers.map(header => [header.key, header])).values().toArray()
		// a header can only point 64 KiB ahead, so the ones that take up the most room after the headers go last
		.toSorted((first, second) => first.ids.length - second.ids.length);
	const headerAt = new Map<string, number>();
	for (const { key, size } of distinct) {
		headerAt.set(key, headerBytes);
		headerBytes += size;
	}
	for (const { key } of headers) {
		list.u16(headerAt.get(key)!);
	}
	const extensionOrder = new Map([...new Set(distinct.flatMap(({ ids }) => ids))].map((id, index) => [id, index]));
	const extensionAt = (id: number): number => headerBytes + (8 * extensionOrder.get(id)!);
	for (const { ids, markSet, flag } of distinct) {
		const start = list.length;
		list.u16(7).u16(flag).u16(ids.length);
		for (const id of ids) {
			list.u16(extensionAt(id) - start);
		}
		if (markSet !== undefined) {
			list.u16(markSet);
		}
	}
	let dataAt = headerBytes + (8 * subtables.length);
	// any order works, and the font packs a little better with the last ones first
	const stored = extensionOrder.keys().toArray().toReversed();
	const dataStarts = new Map<number, number>();
	for (const id of stored) {
		dataStarts.set(id, dataAt);
		dataAt += subtables[id]!.bytes.length;
	}
	for (const id of extensionOrder.keys()) {
		list.u16(1).u16(subtables[id]!.type).u32(dataStarts.get(id)! - extensionAt(id));
	}
	for (const id of stored) {
		list.append(subtables[id]!.bytes);
	}

	return {
		gsub: layoutTable([{ tag: feature, lookups: topLevel.keys().toArray() }], list.done()),
		markSets,
		lookupNames: indexes.keys().map(lookup => lookup.name).toArray(),
		stats: { lookups: headers.length, subtables: subtables.length, filters: markSets.length, headerBytes },
	};
}

export function buildGdef(classes: Map<number, number>, markSets: GlyphSet[]): Uint8Array {
	const glyphClasses = classDef(classes);
	const header = 14;
	const sets = new Bytes().u16(1).u16(markSets.length);
	sets.append(new Uint8Array(4 * markSets.length));
	// sets that start with the same glyphs pack better next to each other
	const stored = markSets.map((set, index) => {
		return { index, bytes: coverage(set) };
	}).toSorted((first, second) => Buffer.compare(second.bytes, first.bytes));
	for (const { index, bytes } of stored) {
		sets.setU32(4 + (4 * index), sets.length);
		sets.append(bytes);
	}
	return new Bytes()
		.u16(1).u16(2)
		.u16(header)
		.u16(0)
		.u16(0)
		.u16(0)
		.u16(header + glyphClasses.length)
		.append(glyphClasses)
		.append(sets.done())
		.done();
}

/** Where a glyph puts the origin of the glyph after it. */
export type Exit = [x: number, y: number];

/**
 * Positions output text. `advances` overrides glyph advances, which can be negative, and each glyph in `exits` hangs
 * the next one off its exit point. That is how a newline moves everything after it down.
 */
export function buildGpos(advances: Map<number, number>, exits: Map<number, Exit>): Uint8Array {
	const glyphs = sorted(advances.keys());
	const single = new Table();
	single.bytes.u16(2);
	single.offset(coverage(glyphs)).bytes.u16(0x00_04).u16(glyphs.length);
	for (const glyph of glyphs) {
		single.bytes.i16(advances.get(glyph)!);
	}

	const joined = sorted(exits.keys());
	const cursive = new Table();
	cursive.bytes.u16(1);
	cursive.offset(coverage(joined)).bytes.u16(joined.length);
	const entry = new Bytes().u16(1).i16(0)
		.i16(0)
		.done();
	for (const glyph of joined) {
		const [x, y] = exits.get(glyph)!;
		cursive.offset(entry).offset(new Bytes().u16(1).i16(x)
			.i16(y)
			.done());
	}

	const list = new Table();
	list.bytes.u16(2);
	for (const { type, subtable } of [{ type: 1, subtable: single.done() }, { type: 3, subtable: cursive.done() }]) {
		const lookup = new Table();
		lookup.bytes.u16(type).u16(0).u16(1);
		list.offset(lookup.offset(subtable).done());
	}
	return layoutTable([{ tag: 'curs', lookups: [0, 1] }], list.done());
}
