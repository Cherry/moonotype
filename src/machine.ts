/**
 * A small machine built out of glyphs.
 *
 * Its memory is a row of invisible marks at the start of the line: HEAD, then one glyph per cell. A cell's glyph is its
 * value. A procedure is a contextual lookup that starts at HEAD and sees only the cells it names, so it can match their
 * values, replace them, and call other procedures by running their lookups at HEAD.
 *
 * HarfBuzz charges for every glyph a lookup looks past, so cells that are close together are cheap to use together.
 */
import { MAX_SLOW_RULES } from './otl.ts';

import type { GlyphSet, Lookup, Rule } from './otl.ts';

export interface Cell {
	name: string;
	values: readonly string[];
	glyphs: number[];
	/** Position in memory. Rules match cells in this order. */
	order: number;
}

export type Match = Record<string, string | readonly string[]>;

export interface ProcRule {
	/** Cell values that must match. */
	when?: Match;
	/** One glyph that must come after every cell in the rule, for finding things in the program. */
	find?: GlyphSet;
	/** New cell values. */
	set?: Record<string, string>;
	/** Lookups to run at a matched cell, or at `find` under the name FOUND. These may insert and delete glyphs. */
	at?: Record<string, Lookup | Rule['actions']>;
	/** Procedures to run afterwards, in order. */
	call?: Lookup[];
}

export const FOUND = 'found';

/** HarfBuzz only looks at which block of this many glyphs something is in, modulo 64 blocks. */
const BLOCK = 64;
/**
 * HarfBuzz skips a pass at once if nothing on the line is in the same block as the glyphs that the pass starts at. Most
 * passes start at these, so they are in blocks that programs in the fast tier hardly ever use.
 */
export const QUIET = { head: 21, line: 917, strings: 442 };
type Quiet = keyof typeof QUIET;

/** Cells with more values than this are set in two steps. One step needs a lookup for each value. */
const MAX_DIRECT_VALUES = 64;
/** How many procedures can be combined into one lookup. The lookups that set cells also set these, so more would need new ones. */
const OPCODES = MAX_DIRECT_VALUES;

/**
 * HarfBuzz charges for the distance from the start to the end of each match, unless the end has a lower number than the
 * start. The start is counted in the new line and the end in the old one, so a pass that adds this much first is exempt.
 */
const PADDING = 128;

/** A glyph at the start of the line, and what it takes for a pass to add a lot of glyphs there. */
export interface Padding {
	seed: number;
	glyph: number;
	/** For the pass that needs padding, which has to see the seed. */
	rule: Rule;
	/** The same, for a pass that looks further ahead. */
	ruleFor: (length: number, from?: number) => Rule;
	/** For right after that pass. */
	remove: Lookup;
}

interface Grid {
	/** How many rows there are, and how many values are in each. */
	size: number;
	/** What the cell is after the first step. */
	rows: GlyphSet;
	toRow: (row: number) => Lookup;
	toColumn: (column: number) => Lookup;
}

export class Machine {
	private readonly cells = new Map<string, Cell>();
	/** Cells that take turns in one place in memory, by the name that stands for whichever is there. */
	private readonly groups = new Map<string, Cell[]>();
	private readonly setters: Lookup[] = [];
	/** The next glyph that is free. */
	private next: number;
	private readonly quiet = new Map(Object.entries(QUIET).map(([kind, block]) => [kind, block * BLOCK]));
	/** The lookups that set a cell in two steps, and the glyphs in between. */
	private readonly placers = new Map<string, Lookup>();
	private readonly rows = new Map<string, number[]>();
	private optional = new Set<string>();
	readonly names: string[] = [];
	readonly marks = new Set<number>();
	readonly head: number;
	/** HEAD, and what it turns into to say which of the procedures in a combined lookup should run. */
	readonly opcodes: readonly number[];
	/** The lookups that turn HEAD into each of those, and back. */
	readonly opcodeSetters: readonly Lookup[];

	constructor(baseGlyphs: number) {
		this.next = baseGlyphs;
		this.opcodes = Array.from({ length: OPCODES }, (_, index) => this.quietMark('head', index === 0 ? 'HEAD' : `HEAD for ${index}`));
		this.head = this.opcodes[0]!;
		this.opcodeSetters = this.opcodes.map((_, index) => this.setter(index));
	}

	/** The lookups that set a cell to a value when they run at the cell. */
	private change(name: string, value: string): Lookup[] {
		const { values } = this.cell(name);
		const index = values.indexOf(value);
		if (index === -1) {
			throw new Error(`${name} cannot be set to ${value}`);
		}
		if (values.length <= MAX_DIRECT_VALUES) {
			return [this.setter(index)];
		}
		const { size, toRow, toColumn } = this.grid(name);
		return [toRow(Math.floor(index / size)), toColumn(index % size)];
	}

	private compile(rule: ProcRule, visible: Cell[]): Rule {
		const { when = {}, set = {}, at = {}, call = [] } = rule;
		const isUsed = (cell: Cell): boolean => cell.name in when || cell.name in set || cell.name in at;
		const count = rule.find ? visible.length : visible.findLastIndex(cell => isUsed(cell)) + 1;
		const matched = visible.slice(0, count);
		const input: GlyphSet[] = [[this.head], ...matched.map(cell => (cell.name in when ? this.valueGlyphs(cell.name, when[cell.name]!) : cell.glyphs))];
		if (rule.find) {
			input.push(rule.find);
		}
		const position = (name: string): number => ((name === FOUND ? count : matched.findIndex(cell => cell.name === name)) + 1);

		const actions: Rule['actions'] = Object.entries(set)
			.flatMap(([name, value]) => this.change(name, value).map((lookup): [number, Lookup] => [position(name), lookup]));
		// a lookup that changes the number of glyphs shifts the positions after it, so these run last to first
		actions.push(...Object.entries(at)
			.map(([name, own]) => {
				return { at: position(name), own: Array.isArray(own) ? own : [[0, own]] as Rule['actions'] };
			})
			.toSorted((first, second) => second.at - first.at)
			.flatMap(({ at: start, own }) => own.map(([index, lookup]): [number, Lookup] => [start + index, lookup])));
		actions.push(...call.map((lookup): [number, Lookup] => [0, lookup]));
		return { input, actions };
	}

	/** Whether something is always in memory under this name. */
	private isAlwaysThere(name: string): boolean {
		return !this.optional.has(name) && !this.groups.values().some(members => members.some(member => member.name === name));
	}

	/**
	 * The next cell that is always there after this one. A lookup that sees it stops looking at that point, instead of
	 * paying to search the rest of the line.
	 */
	private stopAfter(last: Cell): GlyphSet {
		const later = this.cells.values().filter(cell => cell.order > last.order && this.isAlwaysThere(cell.name)).toArray();
		return later.toSorted((first, second) => first.order - second.order)[0]?.glyphs ?? [];
	}

	/**
	 * How to set a cell with many values. One lookup picks the row and the next picks the column, so it takes far fewer of
	 * them than there are values.
	 */
	grid(name: string): Grid {
		const { values, glyphs } = this.cell(name);
		const size = Math.ceil(Math.sqrt(values.length));
		const rows = this.rows.get(name) ?? Array.from({ length: size }, (_, row) => this.mark(`${name} row ${row}`));
		this.rows.set(name, rows);
		const place = (key: string, entries: () => [number, number[]][]): Lookup => {
			const lookup = this.placers.get(key) ?? { name: key, replace: new Map(entries()) };
			this.placers.set(key, lookup);
			return lookup;
		};
		return {
			size,
			rows,
			toRow: row => place(`${name} row ${row}`, () => glyphs.map(glyph => [glyph, [rows[row]!]])),
			toColumn: column => place(`${name} column ${column}`, () => rows
				.map((glyph, at): [number, number[]] => [glyph, [glyphs[(at * size) + column]!]])
				.filter(([, [target]]) => target !== undefined)),
		};
	}

	/** Adds a visible glyph. */
	glyph(name: string): number {
		if (Object.values(QUIET).includes(this.next / BLOCK)) {
			this.next += BLOCK;
		}
		this.names[this.next] = name;
		return this.next++;
	}

	/** Adds an invisible glyph that procedures can see. */
	mark(name: string): number {
		const id = this.glyph(name);
		this.marks.add(id);
		return id;
	}

	/** Adds an invisible glyph to one of the blocks that are kept for this. */
	quietMark(kind: Quiet, name: string): number {
		const id = this.quiet.get(kind)!;
		this.quiet.set(kind, id + 1);
		if (id >= (QUIET[kind] + 1) * BLOCK) {
			throw new Error(`no room for ${name}`);
		}
		this.names[id] = name;
		this.marks.add(id);
		return id;
	}

	padding(name: string, mark = (name_: string): number => this.mark(name_)): Padding {
		const [seed, glyph] = [mark(`seed of ${name}`), mark(`padding of ${name}`)];
		const ruleFor = (length: number, from = seed): Rule => {
			return { input: [[from]], actions: [[0, { name: `add ${length} padding of ${name}`, replace: new Map([[from, [seed, ...Array.from({ length }, () => glyph)]]]) }]] };
		};
		return {
			seed,
			glyph,
			rule: ruleFor(PADDING),
			ruleFor,
			remove: { name: `remove padding of ${name}`, replace: new Map([[glyph, []]]) },
		};
	}

	/** Adds cells that share one list of values. The first value is the one a cell starts with. */
	addCells(names: string[], values: readonly string[], mark = (name: string): number => this.mark(name)): void {
		const added = names.map((name): Cell => {
			return { name, values, glyphs: [], order: 0 };
		});
		// ids run value by value so that "this value in any cell" is one range in the font
		for (const value of values) {
			for (const cell of added) {
				cell.glyphs.push(mark(`${cell.name}=${value}`));
			}
		}
		for (const cell of added) {
			this.cells.set(cell.name, cell);
		}
	}

	/** Gives one name to cells that take turns in one place, so that rules can match whichever is there. */
	addGroup(name: string, members: string[]): void {
		const cells = members.map(member => this.cell(member));
		this.groups.set(name, cells);
		this.cells.set(name, { name, values: cells[0]!.values, glyphs: cells.flatMap(cell => cell.glyphs), order: 0 });
	}

	/**
	 * Fixes the order of cells in memory. The `optional` ones start out missing, and rules that name a missing cell do not
	 * match. They have to be inserted at their place in the order, except that they can be in any order among themselves
	 * as long as no rule names two of them.
	 */
	layout(names: string[], optional: string[] = []): void {
		for (const [index, name] of names.entries()) {
			this.cell(name).order = index;
		}
		for (const [name, members] of this.groups) {
			this.cell(name).order = Math.max(...members.map(({ order }) => order));
		}
		const missing = this.cells.keys().filter(name => !names.includes(name) && !this.groups.has(name)).toArray();
		if (missing.length > 0) {
			throw new Error(`the layout must name every cell; missing ${missing.join(', ')}`);
		}
		this.optional = new Set(optional);
	}

	/** The glyphs memory starts as. */
	initial(): number[] {
		const cells = this.cells.values().filter(({ name }) => !this.optional.has(name) && !this.groups.has(name)).toArray()
			.toSorted((first, second) => first.order - second.order);
		return [this.head, ...cells.map(cell => cell.glyphs[0]!)];
	}

	cell(name: string): Cell {
		const cell = this.cells.get(name);
		if (!cell) {
			throw new Error(`no cell named ${name}`);
		}
		return cell;
	}

	valueGlyphs(name: string, values: string | readonly string[]): GlyphSet {
		const members = this.groups.get(name) ?? [this.cell(name)];
		return [values].flat().flatMap(value => members.map((member) => {
			const index = member.values.indexOf(value);
			if (index === -1) {
				throw new Error(`${name} cannot be ${value}`);
			}
			return member.glyphs[index]!;
		}));
	}

	/** The lookup that changes any cell to its nth value. Cells share these, so there are only as many as values. */
	setter(index: number): Lookup {
		this.setters[index] ??= { name: `set ${index}`, replace: new Map() };
		return this.setters[index];
	}

	/** Fills in the setters. Call once every cell exists. */
	finish(): void {
		const directCells = this.cells.values().filter(({ name, values }) => !this.groups.has(name) && values.length <= MAX_DIRECT_VALUES);
		const direct = directCells.map(({ glyphs }) => glyphs).toArray();
		for (const [index, setter] of this.setters.entries()) {
			for (const glyphs of [this.opcodes, ...direct]) {
				if (setter && index < glyphs.length) {
					for (const glyph of glyphs) {
						setter.replace!.set(glyph, [glyphs[index]!]);
					}
				}
			}
		}
	}

	/** Defines a procedure. The first rule that matches runs, and if none do then nothing happens. */
	proc(name: string, rules: ProcRule[], stops?: GlyphSet): Lookup {
		return this.define({ name }, rules, stops);
	}

	/**
	 * Fills in a procedure that was declared earlier, so procedures can call each other. `stops` are glyphs that come after
	 * whatever the rules `find`, to end the search when it is not there.
	 */
	define(lookup: Lookup, rules: ProcRule[], stops: GlyphSet = []): Lookup {
		const names = new Set(rules.flatMap(rule => [
			...Object.keys(rule.when ?? {}),
			...Object.keys(rule.set ?? {}),
			...Object.keys(rule.at ?? {}).filter(key => key !== FOUND),
		]));
		const visible = [...names].map(key => this.cell(key)).toSorted((first, second) => first.order - second.order);
		const found = rules.flatMap(rule => rule.find ?? []);
		const last = visible.at(-1);
		let ends = stops;
		if (stops.length === 0 && found.length === 0 && last && (!this.isAlwaysThere(last.name) || (visible.length === 1 && rules.length > MAX_SLOW_RULES))) {
			ends = this.stopAfter(last);
		}
		lookup.filter = [this.head, ...visible.flatMap(cell => cell.glyphs), ...found, ...ends];
		lookup.rules = rules.map(rule => this.compile(rule, visible));
		return lookup;
	}
}
