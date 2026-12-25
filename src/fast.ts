/**
 * A quicker way to run programs that only use the common parts of Lua.
 *
 * The machine in lua.ts can run everything, but each of its steps goes from HEAD to the program counter and back. Here
 * the tokens run where they are. The one that is next is hot, which means that it is replaced by a copy of itself that
 * has rules, and those look ahead to the variables and change them. So a step costs little more than getting there:
 *
 *     start, output, ANCHOR, new output, ROOT, tokens, accumulator, variables, items, text
 *
 * Lookups can only change what comes after them, so ROOT takes over for whatever has to go back: jumps and printing.
 *
 * A number is three glyphs: its lowest two digits, the next two, and the rest. Negative numbers have only that last part
 * below zero. Each variable has glyphs of its own, so that a lookup can see one without looking at any of the others.
 *
 * Tokens that are not supported here keep the program from starting. If something else goes wrong on the way, like an
 * error or a number that is too big, then nothing is hot any more, everything is put back, and the machine runs the
 * program from the start. So this never has to report anything.
 */
import type { Instruction, ItemInstruction } from './fuse.ts';
import type { Machine } from './machine.ts';
import type {
	GlyphSet,
	Lookup,
	Rule,
	Shift,
} from './otl.ts';

/** How many variables have glyphs here. */
const SLOTS = 6;
/** Functions that start again collect their result in the last variable. */
const FOLD_SLOT = SLOTS - 1;
/** The machine's registers: the accumulator, the variables, the items of the array, and the item in use. */
const [ACC, ITEM, CHOSEN] = ['acc', 'item', 'chosen'];
/** The lower parts of a number are below 100. The rest is for sums that still have to carry. */
const [LOW_MIN, LOW_MAX] = [-100, 199];
/** What the highest part can be, and what it can be on the way there. */
const [HIGH_FIRST, HIGH_LAST] = [-10, 369];
const [HIGH_MIN, HIGH_MAX] = [-380, 739];
const HUNDRED = 100;
/** Most numbers in programs are below this. */
const FEW = 20;
const MAX_FACTOR = 20;
const MAX_DIVISOR = 10;
const MAX_MODULUS = 20;
/** Comparing a calculated value to a larger number has to be rare, because each of these needs a glyph. */
const MAX_COMPARED = 20;
/** Multiplying and dividing look at the highest part only if it is in this range. */
const [SMALL_HIGH_FIRST, SMALL_HIGH_LAST] = [-10, 99];
const MAX_ITEMS = 24;
const MAX_ROUNDS = 999;
/** How many tokens run before going back to ROOT. HarfBuzz gives up on the line if lookups nest 64 deep. */
const CHAIN = 24;
/** How many rounds of a loop run before going back to ROOT. */
const ROUNDS_AT_ONCE = 12;
/** How often ROOT carries on without going back to ANCHOR. */
const BURST = 8;
/**
 * HarfBuzz abandons a rule once it has added about 60 glyphs, so output has to be split over passes. More than this only
 * makes a program that never ends take longer, because the slow machine then runs it from the start.
 */
const PASSES = 4;

const range = (count: number, first = 0): number[] => Array.from({ length: count }, (_, index) => first + index);
const between = (first: number, last: number): number[] => range(last - first + 1, first);
const modulo = (value: number, by: number): number => value - (by * Math.floor(value / by));

const COMPARE: Record<string, (value: number, other: number) => boolean> = {
	'<': (value, other) => value < other,
	'>': (value, other) => value > other,
	'<=': (value, other) => value <= other,
	'>=': (value, other) => value >= other,
	'==': (value, other) => value === other,
	'~=': (value, other) => value !== other,
};

/**
 * What can come before and after a token. Each letter is a situation: a statement, a test, a block after a test, an
 * operand, an operator or the end of a value, an index, the names and the body of a function, a loop, a return point, a
 * result that nothing uses, a number that goes on, the variable that a condition starts with, what follows a condition,
 * or the first of two variables that are set and what follows that.
 */
type Position = 'S' | 'T' | 'B' | 'O' | 'A' | 'I' | 'N' | 'F' | 'L' | 'R' | 'D' | 'G' | 'C' | 'K' | 'M' | 'P';

export interface FastToken {
	before: Position[];
	after: Position[];
}

const slotOf = (name: string): number => Number(/\d+/.exec(name)![0]);
const isSlot = (name: string): boolean => name.startsWith('id') && slotOf(name) < SLOTS;

function canApply(op: string, operand: string): boolean {
	if (operand.startsWith('id')) {
		return isSlot(operand);
	}
	if (!operand.startsWith('int')) {
		return false;
	}
	const value = slotOf(operand);
	switch (op) {
		case '+':
		case '-': {
			return true;
		}
		case '*': {
			return value <= MAX_FACTOR;
		}
		case '==':
		case '~=':
		case '<':
		case '>':
		case '<=':
		case '>=': {
			return value <= MAX_COMPARED;
		}
		case '//': {
			return value > 0 && value <= MAX_DIVISOR;
		}
		case '%': {
			return value > 0 && value <= MAX_MODULUS;
		}
		default: {
			return false;
		}
	}
}

const at = (before: string, after: string): FastToken => {
	return { before: [...before] as Position[], after: [...after] as Position[] };
};

function describeInstruction({ first, steps, target, loop }: Instruction): FastToken | undefined {
	const names = [first, ...steps.map(([, operand]) => operand)].filter(name => name.startsWith('id'));
	if (!names.every(name => isSlot(name)) || (target !== undefined && target >= SLOTS)) {
		return undefined;
	}
	if (loop !== undefined) {
		return at('S', 'O');
	}
	if (target === undefined) {
		return steps.length < 2 || steps[0]![1].startsWith('id') || slotOf(steps[0]![1]) <= MAX_MODULUS ? at('ST', 'B') : undefined;
	}
	return steps.every(([op, operand]) => canApply(op, operand)) ? at('S', 'S') : undefined;
}

const PATTERNS: [pattern: RegExp, token: FastToken][] = [
	[/^id\d+$/, at('OIN', 'A')],
	[/^int\d+$/, at('O', 'AG')],
	[/^digit\d$/, at('G', 'AG')],
	[/^(?:str\d+|true|false|nil)$/, at('O', 'A')],
	[/^(?:[+\-*%]|\/\/)! (?:id|int)\d+$/, at('A', 'A')],
	[/^(?:\*|\/\/|%)! e1$/, at('A', 'A')],
	[/^(?:[=~<>]=|[<>])! (?:id|int)\d+$/, at('A', 'A')],
	[/^(?:if|elseif|while)\d$/, at('S', 'O')],
	[/^(?:if|elseif|while)\d id\d+$/, at('S', 'C')],
	[/^(?:then|whiledo\d)$/, at('A', 'K')],
	[/^local$/, at('S', 'M')],
	[/^print\($/, at('S', 'O')],
	[/^,$/, at('A', 'O')],
	[/^\)$/, at('A', 'S')],
	[/^(?:print (?:id|str)|write str)\d+$/, at('S', 'S')],
	[/^\{$/, at('O', 'O')],
	[/^\}$/, at('A', 'A')],
	[/^# id\d+$/, at('O', 'A')],
	[/^item id\d+$/, at('O', 'I')],
	[/^set\d+$/, at('S', 'O')],
	[/^(?:branch|exit)\d$/, at('B', 'S')],
	[/^elif\d$/, at('S', 'T')],
	[/^(?:else|end|endwhile)\d$/, at('S', 'S')],
	[/^endcount\d id\d+$/, at('S', 'S')],
	[/^fordo\d$/, at('A', 'L')],
	[/^(?:break|;|endfunction|again\d|fold [+*] id\d+)$/, at('S', 'S')],
	[/^return$/, at('S', 'O')],
	[/^define\d+$/, at('S', 'N')],
	[/^body\d$/, at('F', 'S')],
	[/^call\d+$/, at('SO', 'O')],
	[/^resume$/, at('R', 'AD')],
	[/^eof$/, at('S', '')],
];

/** The tokens that can run here. */
export function listFastTokens(names: string[], instructions: Instruction[], items: ItemInstruction[]): Map<string, FastToken> {
	const tokens = new Map<string, FastToken>();
	const byName = new Map(instructions.map(instruction => [instruction.name, instruction]));
	const itemsByName = new Map(items.map(instruction => [instruction.name, instruction]));
	for (const name of names) {
		const instruction = byName.get(name);
		const item = itemsByName.get(name);
		let token: FastToken | undefined;
		if (instruction) {
			token = describeInstruction(instruction);
		} else if (item) {
			if (item.array < SLOTS && item.index < SLOTS) {
				token = item.op ? at('ST', 'B') : at('S', 'S');
			}
		} else {
			token = PATTERNS.find(([pattern]) => pattern.test(name))?.[1];
			const [, op, operand] = /^(\S+)! ((?:id|int)\d+)$/.exec(name) ?? [];
			const slot = /(?:id|define|call|again|body|set)(\d+)$/.exec(name)?.[1];
			const isFold = name.startsWith('fold');
			if ((op && !canApply(op, operand!)) || (slot && Number(slot) >= (isFold ? FOLD_SLOT : SLOTS))) {
				token = undefined;
			}
		}
		if (token) {
			tokens.set(name, token);
		}
	}
	return tokens;
}

/** What the fast tier shares with the machine. */
export interface Surroundings {
	machine: Machine;
	/** All tokens. The ones that can run here come first, and their glyphs are next to each other. */
	names: string[];
	tokens: Map<string, FastToken>;
	token: (name: string) => number;
	instructions: Instruction[];
	items: ItemInstruction[];
	depths: number[];
	pointsOff: number[];
	pointsOn: number[];
	/** What is at the start of the line before and after this runs. */
	gathered: number;
	finished: number;
	finishedWithoutStrings: number;
	/** What goes at the end of the output. */
	line: number;
	newline: number;
	characters: Map<string, number>;
	references: number[];
}

const PARTS = ['low', 'mid', 'high'] as const;
export function buildFast(surroundings: Surroundings): { lookups: Lookup[]; starts: number[]; } {
	type Part = 'low' | 'mid' | 'high';
	/** The same lookup for each register. */
	type Family = Map<string, Lookup>;
	const { machine, names, tokens, token, instructions, items, depths, pointsOff, pointsOn, gathered, finished, finishedWithoutStrings, line, newline, characters, references } = surroundings;
	const mark = (name: string): number => machine.mark(name);
	const replace = (name: string, entries: Iterable<[number, number[]]>): Lookup => {
		return { name, replace: new Map(entries) };
	};
	const see = (name: string, filter: GlyphSet, ...sections: Rule[][]): Lookup => {
		return { name, filter, sections, rules: sections.flat() };
	};
	/** For lookups that call something that needs to call them. */
	const fill = (lookup: Lookup, ...sections: Rule[][]): void => {
		lookup.sections = sections;
		lookup.rules = sections.flat();
	};
	const inOrder = (lookups: Lookup[], position = 0): Rule['actions'] => lookups.map(lookup => [position, lookup]);
	const slots = range(SLOTS);

	// ---- numbers ----------------------------------------------------------------------------------------------------

	const strings = references.map((_, index) => `str${index}`);
	/** Values that are not numbers go in the lowest part, and leave the others at zero. `unknown` is a number that did not fit. */
	const others = ['nil', 'false', 'true', 'array', 'function', 'unknown', ...strings];
	const variables = slots.map(slot => `var${slot}`);
	const registers = [ACC, ...variables, ITEM, CHOSEN];
	const lowCount = LOW_MAX - LOW_MIN + 1;
	/** The first glyph of each register. They all have theirs in the same order. */
	const firstOf = new Map(registers.map((register) => {
		const glyphs = [
			...between(LOW_MIN, LOW_MAX).map(value => mark(`${register} low=${value}`)),
			...others.map(other => mark(`${register} low=${other}`)),
			...between(LOW_MIN, LOW_MAX).map(value => mark(`${register} mid=${value}`)),
			...between(HIGH_MIN, HIGH_MAX).map(value => mark(`${register} high=${value}`)),
		];
		return [register, glyphs[0]!];
	}));
	const registerSize = (2 * lowCount) + others.length + HIGH_MAX - HIGH_MIN + 1;
	const zeroAt: Record<Part, number> = { low: -LOW_MIN, mid: lowCount + others.length - LOW_MIN, high: (2 * lowCount) + others.length - HIGH_MIN };
	const cell = (register: string, part: Part, value: number): number => firstOf.get(register)! + zeroAt[part] + value;
	const otherCell = (register: string, other: string): number => firstOf.get(register)! + lowCount + others.indexOf(other);
	const sets = new Map<string, number[]>();
	/** Rules are packed by comparing their glyph sets by reference, so the same set has to be the same array. */
	const shared = (key: string, make: () => number[]): number[] => {
		const found = sets.get(key) ?? make();
		sets.set(key, found);
		return found;
	};
	const cells = (of: string[], part: Part, values: number[]): number[] => shared(`${of.join(',')} ${part} ${values.join(',')}`, () => of.flatMap(register => values.map(value => cell(register, part, value))));
	const otherCells = (of: string[], wanted: string[]): number[] => shared(`${of.join(',')} ${wanted.join(',')}`, () => of.flatMap(register => wanted.map(other => otherCell(register, other))));
	/** What each part can be once everything is carried. */
	const settled: Record<Part, number[]> = { low: range(HUNDRED), mid: range(HUNDRED), high: between(HIGH_FIRST, HIGH_LAST) };
	const possible: Record<Part, number[]> = { low: between(LOW_MIN, LOW_MAX), mid: between(LOW_MIN, LOW_MAX), high: between(HIGH_MIN, HIGH_MAX) };
	const numbers = (of: string[]): number[] => cells(of, 'low', settled.low);
	const whole = (of: string[], part: Part): number[] => shared(`${of.join(',')} whole ${part}`, () => [
		...cells(of, part, possible[part]),
		...(part === 'low' ? otherCells(of, others) : []),
	]);
	const everything = (of: string[]): number[] => PARTS.flatMap(part => whole(of, part));
	const small = (of: string[], value: number): GlyphSet[] => [cells(of, 'low', [value]), cells(of, 'mid', [0]), cells(of, 'high', [0])];

	/** How many rounds of a loop are left. It starts at minus what the variable starts with, and the limit is added to that. */
	const roundValues = between(-2, MAX_ROUNDS);
	const rounds = roundValues.map(value => mark(`rounds=${value}`));
	const roundsAt = (value: number): number => rounds[value - roundValues[0]!]!;
	const roundsWhere = (matches: (value: number) => boolean): number[] => rounds.filter((_, index) => matches(roundValues[index]!));
	/** A copy of a value, right next to the test that needs it. */
	const near = range(HUNDRED).map(value => mark(`near=${value}`));
	const [nearNegative, nearBig, nearFalse, nearOther] = ['negative', 'big', 'false', 'other'].map(name => mark(`near=${name}`)) as [number, number, number, number];
	const nears = [...near, nearNegative, nearBig, nearFalse, nearOther];

	const sums = new Map<number, Lookup>();
	/** Adds to whichever part of a number it runs at. */
	const add = (by: number): Lookup => {
		const move = (values: number[], glyphOf: (value: number) => number): Shift['ranges'] => {
			const [first, last] = [Math.max(values[0]!, values[0]! - by), Math.min(values.at(-1)!, values.at(-1)! - by)];
			return first <= last ? [[glyphOf(first), glyphOf(last)]] : [];
		};
		const found = sums.get(by) ?? {
			name: `add ${by}`,
			shifts: [{
				by,
				ranges: [
					...registers.flatMap(register => PARTS.flatMap(part => move(possible[part], value => cell(register, part, value)))),
					...move(roundValues, roundsAt),
					...move(range(HUNDRED), value => near[value]!),
				],
			}],
		};
		sums.set(by, found);
		return found;
	};
	/** Adds digit by digit, because a lookup for each number would be too many. */
	const adding = (value: number): Lookup[] => {
		const size = Math.abs(value);
		const ones = size % 10;
		const upToTens = size % HUNDRED;
		return [ones, upToTens - ones, size - upToTens].filter(part => part > 0).map(part => add(Math.sign(value) * part));
	};
	const clear = replace('clear', registers.flatMap(register => PARTS.flatMap(part => whole([register], part).map((glyph): [number, number[]] => [glyph, [cell(register, part, 0)]]))));
	const become = new Map(others.map(other => [other, replace(`become ${other}`, registers.map(register => [cell(register, 'low', 0), [otherCell(register, other)]]))]));

	const anyCell = everything(registers);
	const [anyLow, anyMid, anyHigh] = PARTS.map(part => whole(registers, part)) as [number[], number[], number[]];
	const reset = see('reset', anyCell, [
		// most numbers only use the lowest part
		{ input: [anyLow, cells(registers, 'mid', [0]), cells(registers, 'high', [0])], actions: [[0, clear]] },
		{ input: [anyLow, anyMid, anyHigh], actions: [[0, clear], [1, clear], [2, clear]] },
	]);
	const setTo = (value: number | string): Lookup[] => [reset, ...(typeof value === 'number' ? adding(value) : [become.get(value)!])];
	const outside = possible.high.filter(value => !settled.high.includes(value));
	const checkSize = see('check size', anyCell, [{ input: [anyLow, anyMid, cells(registers, 'high', outside)], actions: inOrder(setTo('unknown')) }]);
	const [over, under] = [between(HUNDRED, LOW_MAX), between(LOW_MIN, -1)];
	const carryMid = see('carry from the middle', anyCell, [
		{ input: [anyLow, cells(registers, 'mid', over), anyHigh], actions: [[1, add(-HUNDRED)], [2, add(1)], [0, checkSize]] },
		{ input: [anyLow, cells(registers, 'mid', under), anyHigh], actions: [[1, add(HUNDRED)], [2, add(-1)], [0, checkSize]] },
	]);
	const carryLow = see('carry from the bottom', anyCell, [
		{ input: [cells(registers, 'low', over), anyMid], actions: [[0, add(-HUNDRED)], [1, add(1)], [0, carryMid]] },
		{ input: [cells(registers, 'low', under), anyMid], actions: [[0, add(HUNDRED)], [1, add(-1)], [0, carryMid]] },
	]);
	const settle = [carryLow, carryMid, checkSize];

	// ---- arithmetic -------------------------------------------------------------------------------------------------

	/** Goes in front of the accumulator when something is wrong, and no rule gets past it. */
	const failed = mark('failed');
	const acc = [ACC];
	const [accLow, accMid, accHigh] = PARTS.map(part => whole(acc, part)) as [number[], number[], number[]];
	const accCells = everything(acc);
	const fail = replace('fail', accLow.map(glyph => [glyph, [failed, glyph]]));
	const failure: Rule = { input: [accLow], actions: [[0, fail]] };
	/** What the accumulator works with. Lookups for one of them only see that one, and share most of their rules. */
	const partners = [...variables, CHOSEN];
	const family = (name: string, own: GlyphSet, parts: readonly Part[], sectionsFor: (partner: string) => Rule[][], members = partners): Family => new Map(members.map(partner => [partner, see(`${name} ${partner}`, [...own, ...parts.flatMap(part => whole([partner], part))], ...sectionsFor(partner))]));
	const partnerLow = whole(partners, 'low');
	const itemsEnd = mark('end of items');
	const partnerNumber = numbers(partners);
	/**
	 * Small numbers are looked up at once. HarfBuzz tries the rules one by one, so this finds out early whether a number
	 * is too big for that, and only looks for the less likely ones after that.
	 */
	const bySize = (forSmall: (value: number) => Rule, forBig: Rule): Rule[][] => [
		range(FEW).map(value => forSmall(value)),
		[{ ...forBig, ahead: [partnerNumber, cells(partners, 'mid', range(HUNDRED).slice(1))] }],
		range(HUNDRED - FEW, FEW).map(value => forSmall(value)),
		[forBig],
	];

	/** Adds a part of a register to the one that it starts at in the accumulator, or takes it off. */
	const partsToAcc = (sign: number): Family[] => PARTS.map((part) => {
		const rules = settled[part].map((value): Rule => {
			return { input: [whole(acc, part)], ahead: [cells(partners, part, [value])], actions: inOrder(adding(sign * value)) };
		});
		// HarfBuzz looks for two glyphs before it tries any rule, so there has to be something after the first one
		return family(`${sign} ${part} of`, [...whole(acc, part), itemsEnd], [part], () => [rules]);
	});
	/** The same, but from the accumulator to the register. */
	const partsFromAcc = (sign: number): Family[] => PARTS.map((part) => {
		const target = whole(partners, part);
		const rules = settled[part].filter(value => value !== 0).map((value): Rule => {
			return { input: [cells(acc, part, [value]), target], actions: inOrder(adding(sign * value), 1) };
		});
		return family(`${sign} ${part} to`, whole(acc, part), [part], () => [rules]);
	});
	/** Each part of the accumulator is at a position of its own. */
	const callParts = (families: Family[], partner: string): Rule['actions'] => families.map((lookups, index) => [index, lookups.get(partner)!]);
	const allParts = (families: Family[], partner: string): Lookup => see(`all parts of ${partner}`, accCells, [{ input: [accLow, accMid, accHigh], actions: callParts(families, partner) }]);
	const [plusParts, minusParts] = [partsToAcc(1), partsToAcc(-1)];
	const [plusInto, minusInto] = [partsFromAcc(1), partsFromAcc(-1)];

	const combine = (name: string, sign: number, parts: Family[]): Family => family(name, accLow, PARTS, partner => [
		...bySize((value): Rule => {
			return { input: [numbers(acc)], ahead: small(partners, value), actions: value === 0 ? [] : inOrder([...adding(sign * value), carryLow]) };
		}, { input: [numbers(acc)], ahead: [partnerNumber], actions: inOrder([allParts(parts, partner), ...settle]) }),
		[failure],
	]);
	const [plus, minus] = [combine('plus', 1, plusParts), combine('minus', -1, minusParts)];
	const loadBySize = (partner: string): Rule[][] => bySize((value): Rule => {
		return { input: [accLow], ahead: small(partners, value), actions: inOrder(setTo(value)) };
	}, { input: [accLow], ahead: [partnerNumber], actions: inOrder([reset, allParts(plusParts, partner)]) });
	const loadNumber = family('load number', accLow, PARTS, partner => [...loadBySize(partner), [failure]]);
	const loadOther = others.filter(other => other !== 'function').map((other): Rule => {
		return { input: [accLow], ahead: [otherCells(partners, [other])], actions: inOrder(setTo(other)) };
	});
	const load = family('load', accLow, PARTS, partner => [...loadBySize(partner), loadOther, [failure]]);
	const storeSmall = range(HUNDRED).map((value): Rule => {
		return { input: [...small(acc, value), partnerLow], actions: inOrder(setTo(value), 3) };
	});
	const storeOther = others.map((other): Rule => {
		return { input: [otherCells(acc, [other]), accMid, accHigh, partnerLow], actions: inOrder(setTo(other), 3) };
	});
	const store = family('store', accCells, PARTS, partner => [
		storeSmall,
		storeOther,
		[{ input: [accLow, accMid, accHigh, partnerLow], actions: [[3, reset], ...callParts(plusInto, partner)] }],
	]);
	const change = (name: string, sign: number, parts: Family[]): Family => family(name, accCells, PARTS, partner => [
		range(HUNDRED).map((value): Rule => {
			return { input: [...small(acc, value), partnerNumber], actions: value === 0 ? [] : inOrder([...adding(sign * value), carryLow], 3) };
		}),
		[{ input: [numbers(acc), accMid, accHigh, partnerNumber], actions: [...callParts(parts, partner), ...inOrder(settle, 3)] }, failure],
	]);
	const [addTo, takeFrom] = [change('add to', 1, plusInto), change('take from', -1, minusInto)];

	const groupBy = (values: number[], keyOf: (value: number) => number): [key: number, values: number[]][] => [...Map.groupBy(values, keyOf)];
	/** Changes parts of the accumulator. */
	const table = (name: string, entries: [part: Part, value: number, result: number][]): Lookup => replace(name, entries.map(([part, value, result]) => [cell(ACC, part, value), [cell(ACC, part, result)]]));
	const lowParts = ['low', 'mid'] as const;

	const multiplyBy = range(MAX_FACTOR + 1).map((factor): Lookup[] => {
		if (factor < 2) {
			return factor === 0 ? setTo(0) : [];
		}
		const fits = settled.high.filter(value => value !== 0 && settled.high.includes(value * factor));
		const multiply = table(`multiply by ${factor}`, [
			...lowParts.flatMap(part => range(HUNDRED).map((value): [Part, number, number] => [part, value, (value * factor) % HUNDRED])),
			...fits.map((value): [Part, number, number] => ['high', value, value * factor]),
		]);
		const carried = groupBy(range(HUNDRED).slice(1), value => Math.floor(value * factor / HUNDRED));
		return [
			see(`highest part times ${factor}`, [...accLow, ...accHigh], [
				{ input: [accLow, cells(acc, 'high', fits)], actions: [[1, multiply]] },
				{ input: [accLow, cells(acc, 'high', settled.high.filter(value => value !== 0 && !fits.includes(value)))], actions: inOrder(setTo('unknown')) },
			]),
			see(`middle part times ${factor}`, accCells, carried.map(([carry, values]): Rule => {
				return { input: [accLow, cells(acc, 'mid', values), accHigh], actions: [...inOrder(adding(carry), 2), [1, multiply]] };
			})),
			see(`lowest part times ${factor}`, accCells, carried.map(([carry, values]): Rule => {
				return { input: [cells(acc, 'low', values), accMid], actions: [...inOrder(adding(carry), 1), [0, multiply]] };
			})),
			carryMid,
			checkSize,
		];
	});
	const highRange = between(SMALL_HIGH_FIRST, SMALL_HIGH_LAST);
	const divideBy = range(MAX_DIVISOR + 1).map((divisor): Lookup[] => {
		if (divisor < 2) {
			return [];
		}
		// what is left of the part before goes in front of this one
		const after = range(divisor).map((rest) => {
			const quotients = lowParts.flatMap(part => range(HUNDRED).map((value): [Part, number, number] => [part, value, Math.floor(((rest * HUNDRED) + value) / divisor)]));
			if (rest === 0) {
				quotients.push(...highRange.map((value): [Part, number, number] => ['high', value, Math.floor(value / divisor)]));
			}
			return table(`${rest} and this by ${divisor}`, quotients);
		});
		const rests = groupBy(range(HUNDRED), value => value % divisor);
		return [see(`divide by ${divisor}`, accCells, [
			...rests.map(([rest, values]): Rule => {
				return { input: [accLow, cells(acc, 'mid', values), cells(acc, 'high', [0])], actions: [[0, after[rest]!], [1, after[0]!]] };
			}),
			...groupBy(highRange.filter(value => value !== 0), value => modulo(value, divisor)).flatMap(([highRest, highValues]) => rests.map(([, values]): Rule => {
				const rest = ((highRest * HUNDRED) + values[0]!) % divisor;
				return { input: [accLow, cells(acc, 'mid', values), cells(acc, 'high', highValues)], actions: [[0, after[rest]!], [1, after[highRest]!], [2, after[0]!]] };
			})),
			{ input: [accLow], actions: inOrder(setTo('unknown')) },
		])];
	});
	const remainderBy = range(MAX_MODULUS + 1).map((divisor): Lookup[] => {
		if (divisor < 2) {
			return divisor === 0 ? [] : setTo(0);
		}
		const worth = (value: number, unit: number): number => modulo(value * unit, divisor);
		return [
			see(`highest part in remainder by ${divisor}`, [...accLow, ...accHigh], [
				...groupBy(highRange.filter(value => value !== 0), value => worth(value, HUNDRED * HUNDRED)).map(([amount, values]): Rule => {
					return { input: [accLow, cells(acc, 'high', values)], actions: [[1, clear], ...inOrder(adding(amount))] };
				}),
				{ input: [accLow, cells(acc, 'high', settled.high.filter(value => !highRange.includes(value)))], actions: inOrder(setTo('unknown')) },
			]),
			see(`middle part in remainder by ${divisor}`, [...accLow, ...accMid], groupBy(range(HUNDRED).slice(1), value => worth(value, HUNDRED)).map(([amount, values]): Rule => {
				return { input: [accLow, cells(acc, 'mid', values)], actions: [[1, clear], ...inOrder(adding(amount))] };
			})),
			table(`remainder by ${divisor}`, range(LOW_MAX + 1).map(value => ['low', value, value % divisor])),
		];
	});
	/** Works with a small number in another register, by looking up what to do for that number. */
	const bySmall = (name: string, calls: Lookup[][], more: (partner: string) => Rule[] = () => []): Family => family(name, accLow, PARTS, partner => [
		calls.map((lookups, value): Rule => {
			return { input: [numbers(acc)], ahead: small(partners, value), actions: inOrder(lookups) };
		}),
		[...more(partner), { input: [numbers(acc)], ahead: [partnerNumber], actions: inOrder(setTo('unknown')) }, failure],
	]);
	const times = bySmall('times', multiplyBy, partner => [{
		input: [numbers(acc)],
		ahead: [partnerNumber],
		actions: [[0, see(`the other way around with ${partner}`, accCells, [
			...multiplyBy.map((lookups, value): Rule => {
				const [first, ...rest] = small(acc, value) as [GlyphSet, GlyphSet, GlyphSet];
				return { input: [first], ahead: rest, actions: inOrder([loadNumber.get(partner)!, ...lookups]) };
			}),
			{ input: [accLow], actions: inOrder(setTo('unknown')) },
		])]],
	}]);
	const withRegister: Record<string, Family> = {
		'+': plus,
		'-': minus,
		'*': times,
		// dividing by zero is an error
		'//': bySmall('divided by', [[fail], ...divideBy.slice(1)]),
		'%': bySmall('remainder by', [[fail], ...remainderBy.slice(1)]),
	};
	const withNumber = (op: string, value: number): Lookup[] => {
		switch (op) {
			case '*': {
				return multiplyBy[value]!;
			}
			case '//': {
				return divideBy[value]!;
			}
			case '%': {
				return remainderBy[value]!;
			}
			default: {
				return value === 0 ? [] : [...adding(op === '+' ? value : -value), carryLow];
			}
		}
	};
	const registerOf = (name: string): string => variables[slotOf(name)]!;
	const apply = (op: string, operand: string): Lookup[] => {
		if (operand === 'e1') {
			return withNumber(op, 10);
		}
		return operand.startsWith('id') ? [withRegister[op]!.get(registerOf(operand))!] : withNumber(op, slotOf(operand));
	};

	// ---- tokens -----------------------------------------------------------------------------------------------------

	const fastNames = names.filter(name => tokens.has(name));
	const namesLike = (pattern: RegExp): string[] => fastNames.filter(name => pattern.test(name));
	/** What some tokens become before the program starts, because of what is around them, and the tokens that they were. */
	const added = new Map<string, FastToken & { from?: string; }>();
	const addToken = (name: string, from: string | undefined, before: string, after: string): void => {
		added.set(name, { ...at(before, after), from });
	};
	const parameters = slots.map(slot => `param id${slot}`);
	const callEnds = slots.map(slot => `)call${slot}`);
	const stores = slots.map(slot => `store id${slot}`);
	addToken('item,', ',', 'A', 'O');
	addToken('params end', ')', 'F', 'S');
	addToken('not a return point', 'resume', 'S', 'S');
	addToken('unused value', undefined, 'D', 'S');
	addToken('return value', undefined, 'A', 'S');
	addToken('target,', ',', 'P', 'S');
	for (const depth of depths) {
		addToken(`then branch${depth}`, undefined, 'K', 'S');
		addToken(`whiledo exit${depth}`, undefined, 'K', 'S');
	}
	for (const slot of slots) {
		addToken(`at id${slot}`, `id${slot}`, 'I', 'A');
		addToken(parameters[slot]!, `id${slot}`, 'N', 'F');
		addToken(stores[slot]!, undefined, 'A', 'S');
		addToken(`first id${slot}`, `id${slot}`, 'SM', 'P');
		addToken(`early store id${slot}`, ',', 'A', 'O');
		addToken(`condition id${slot}`, undefined, 'C', 'A');
		addToken(callEnds[slot]!, ')', 'A', 'R');
	}
	const addedGlyphs = new Map(added.keys().map(name => [name, mark(name)]));
	const runnable = [...fastNames, ...added.keys()];
	const behaviour = (name: string): FastToken => tokens.get(name) ?? added.get(name)!;
	const cold = (name: string): number => addedGlyphs.get(name) ?? token(name);
	const coldOf = (list: string[]): number[] => shared(`cold ${list.join(',')}`, () => list.map(name => cold(name)));
	const blocks = [fastNames.map(name => token(name)), addedGlyphs.values().toArray(), pointsOff].map((glyphs) => {
		if (glyphs.some((glyph, index) => glyph !== glyphs[0]! + index)) {
			throw new Error('the glyphs of tokens have to be next to each other to heat them');
		}
		return { glyphs, copies: glyphs.map(glyph => mark(`hot ${machine.names[glyph]}`)) };
	});
	const hotCopies = new Map(blocks.flatMap(({ glyphs, copies }) => glyphs.map((glyph, index) => [glyph, copies[index]!] as const)));
	const hot = (name: string): number => hotCopies.get(cold(name))!;
	const hotOf = (list: string[]): number[] => shared(`hot ${list.join(',')}`, () => list.map(name => hot(name)));
	const allHot = hotCopies.values().toArray();
	const heat: Lookup = { name: 'heat', shifts: blocks.map(({ glyphs, copies }) => {
		return { by: copies[0]! - glyphs[0]!, ranges: [[glyphs[0]!, glyphs.at(-1)!]] };
	}) };
	const cool: Lookup = { name: 'cool', shifts: blocks.map(({ glyphs, copies }) => {
		return { by: glyphs[0]! - copies[0]!, ranges: [[copies[0]!, copies.at(-1)!]] };
	}) };
	/** Blocks that are not taken, and tokens that have done what they can and wait for ROOT to do the rest. */
	const [branches, exits] = [['branch', 'then branch'], ['exit', 'whiledo exit']].map(words => depths.map(depth => words.map(word => `${word}${depth}`))) as [string[][], string[][]];
	const waiting = new Map([...branches.flat(), ...exits.flat(), 'endfunction', 'return value', ...callEnds].map(name => [name, mark(`waiting ${name}`)]));
	const allWaiting = waiting.values().toArray();
	const heatFalse = replace('heat for skipping', waiting.entries().map(([name, glyph]) => [cold(name), [glyph]]));
	const wait = replace('wait', waiting.entries().map(([name, glyph]) => [hot(name), [glyph]]));
	const stopWaiting = replace('stop waiting', waiting.entries().map(([name, glyph]) => [glyph, [cold(name)]]));

	/** The point of a loop that counts, during its last round. */
	const pointsLast = depths.map(depth => mark(`point last ${depth}`));
	const definedNames = slots.map(slot => mark(`defined ${slot}`));
	const activeParameters = slots.map(slot => mark(`active parameter ${slot}`));
	const returnPoint = mark('return point in use');
	const states = [...pointsOn, ...pointsLast, ...definedNames, ...activeParameters, returnPoint];
	const switching = (name: string, from: number[], to: number[]): Lookup => replace(name, from.map((glyph, index) => [glyph, [to[index]!]]));
	const heatable = hotCopies.keys().toArray();
	const places = [...heatable, ...states];
	const code = [...places, ...allHot, ...allWaiting];

	const advance = see('advance', code, [{ input: [allHot, heatable], actions: [[1, heat], [0, cool]] }]);
	const waitingOf = (list: string[]): number[] => list.map(name => waiting.get(name)!);
	const blockStarts = coldOf([...branches.flat(), ...exits.flat()]);
	const advanceFalse = see('advance to skip', code, [{ input: [allHot, blockStarts], actions: [[1, heatFalse], [0, cool]] }]);
	const heatNext = see('heat the next', code, [{ input: [places, heatable], actions: [[1, heat]] }]);

	// ---- steps ------------------------------------------------------------------------------------------------------

	// With nothing hot, nothing runs any more.
	const stop: Rule = { input: [allHot], actions: [[0, cool]] };
	const work = see('work', [...allHot, failed, ...accLow]);
	const workRules: Rule[] = [];
	/** Has a token do something to the accumulator, or to what is after it. */
	const works = (name: string, calls: Lookup[], needsNumber = false): void => {
		workRules.push({ input: [hotOf([name]), needsNumber ? numbers(acc) : accLow], actions: inOrder(calls, 1) });
	};
	const steps: Rule[] = [];
	const runs = (list: string[], calls: Lookup[]): void => {
		if (list.length > 0) {
			steps.push({ input: [hotOf(list)], actions: inOrder(calls) });
		}
	};
	/** Tokens that only need `work`. */
	const working: string[] = [];
	const worksAlone = (name: string, calls: Lookup[], needsNumber = false): void => {
		works(name, calls, needsNumber);
		working.push(name);
	};

	/** Setting variables to constants, or adding those: which tokens do it, by what they do. */
	const changes = new Map<string, string[]>();
	const constantRules: Rule[] = [];
	const changesTo = (name: string, what: string): void => {
		changes.set(what, [...(changes.get(what) ?? []), name]);
	};
	const inPlace = slots.map((): string[] => []);

	/** Tests, by what they ask about the value that is brought near them. */
	const questions = new Map<string, string[]>();
	const asks = (name: string, question: string): void => {
		questions.set(question, [...(questions.get(question) ?? []), name]);
	};
	const readable = [ACC, ...variables];
	/** Tests by the register they look at. For the accumulator, `work` comes first. */
	const testsOf = new Map(readable.map(register => [register, [] as string[]]));
	const testsOfTwo = slots.map(() => slots.map((): string[] => []));
	/** Tests that can be answered by the last two digits. */
	const lowTests: string[] = [];
	/** Tests that can be answered by the last digit. */
	const digitTests: string[] = [];
	const roundTests: { name: string; op: string; limit: number; }[] = [];

	const describeTest = ({ name, first, steps }: Instruction): void => {
		const [step, result] = steps;
		const register = registerOf(first);
		if (!step) {
			asks(name, 'true');
			testsOf.get(register)!.push(name);
			return;
		}
		const [op, operand] = step;
		if (op !== '%') {
			if (operand.startsWith('id')) {
				works(name, [loadNumber.get(register)!, minus.get(registerOf(operand))!]);
				asks(name, `${op} 0`);
				testsOf.get(ACC)!.push(name);
				return;
			}
			if (slotOf(operand) < HUNDRED) {
				asks(name, `${op} ${slotOf(operand)}`);
			} else {
				roundTests.push({ name, op, limit: slotOf(operand) });
			}
			testsOf.get(register)!.push(name);
			return;
		}
		const [compared, value] = [result![0], slotOf(result![1])];
		works(name, [loadNumber.get(register)!, ...apply(op, operand)]);
		if (!operand.startsWith('id')) {
			asks(name, `${compared} ${value} ${slotOf(operand)}`);
			testsOf.get(register)!.push(name);
			if (10 % slotOf(operand) === 0) {
				digitTests.push(name);
			} else if (HUNDRED % slotOf(operand) === 0) {
				lowTests.push(name);
			}
		} else if (value === 0) {
			asks(name, `divides ${compared}`);
			testsOfTwo[slotOf(first)]![slotOf(operand)]!.push(name);
		} else {
			asks(name, `${compared} ${value}`);
			testsOf.get(ACC)!.push(name);
		}
	};
	const fastInstructions = instructions.filter(({ name }) => tokens.has(name));
	for (const instruction of fastInstructions) {
		const { name, first, steps: parts, target, loop, moved } = instruction;
		if (target === undefined) {
			describeTest(instruction);
			continue;
		}
		const to = variables[target]!;
		if (loop !== undefined) {
			changesTo(name, `= ${first}`);
		} else if (moved !== undefined) {
			const from = variables[moved]!;
			// the target gets the sum, and what it was before that is the sum without the other one
			worksAlone(name, [loadNumber.get(from)!, addTo.get(to)!, load.get(to)!, minus.get(from)!, store.get(from)!]);
		} else if (!first.startsWith('id')) {
			changesTo(name, `= ${first}`);
			inPlace[target]!.push(name);
		} else if (first === `id${target}` && parts.length === 1 && /^[+-] int/.test(parts[0]!.join(' '))) {
			changesTo(name, parts[0]!.join(' '));
			inPlace[target]!.push(name);
		} else {
			const start = parts.length === 0 ? load : loadNumber;
			worksAlone(name, [start.get(registerOf(first))!, ...parts.flatMap(([op, operand]) => apply(op, operand)), store.get(to)!]);
		}
	}
	for (const name of namesLike(/^(?:then|whiledo\d)$/)) {
		works(name, []);
		asks(name, 'true');
		testsOf.get(ACC)!.push(name);
	}
	const loopEnds = namesLike(/^endcount/);
	const defines = namesLike(/^define/);
	for (const name of loopEnds) {
		changesTo(name, '+ int1');
	}
	for (const name of defines) {
		changesTo(name, '= function');
	}
	for (const [what, list] of changes) {
		const [op, value] = what.split(' ') as [string, string];
		const isNumber = value.startsWith('int');
		if (op === '=') {
			constantRules.push({ input: [hotOf(list), accLow, whole(variables, 'low')], actions: inOrder(setTo(isNumber ? slotOf(value) : value), 2) });
		} else {
			constantRules.push({ input: [hotOf(list), accLow, numbers(variables)], actions: inOrder(withNumber(op, slotOf(value)), 2) });
		}
	}
	constantRules.push({ input: [allHot, accLow], actions: [[1, fail]] });
	const constants = family('constant', [...allHot, failed, ...accLow], ['low'], () => [constantRules], variables);

	// expressions
	for (const name of namesLike(/^id\d+$/)) {
		worksAlone(name, [load.get(registerOf(name))!]);
	}
	for (const name of namesLike(/^(?:int\d+|str\d+|true|false|nil)$/)) {
		worksAlone(name, setTo(name.startsWith('int') ? slotOf(name) : name));
	}
	const isNegative = cells(acc, 'high', between(HIGH_FIRST, -1));
	/** What a comparison leaves, from the difference between the two values. */
	const signs = new Map(Object.entries(COMPARE).map(([op, compare]) => [op, see(`difference ${op} 0`, accCells, [
		{ input: small(acc, 0), actions: inOrder(setTo(String(compare(0, 0)))) },
		{ input: [numbers(acc), accMid, isNegative], actions: inOrder(setTo(String(compare(-1, 0)))) },
		{ input: [numbers(acc), accMid, accHigh], actions: inOrder(setTo(String(compare(1, 0)))) },
		failure,
	])]));
	for (const name of namesLike(/^\S+! /)) {
		const [op, operand] = name.split('! ') as [string, string];
		if (signs.has(op)) {
			worksAlone(name, [...apply('-', operand), signs.get(op)!], !operand.startsWith('id'));
			continue;
		}
		worksAlone(name, apply(op, operand), !operand.startsWith('id'));
	}
	for (const name of namesLike(/^digit\d$/)) {
		worksAlone(name, [...withNumber('*', 10), ...withNumber('+', slotOf(name))]);
	}
	for (const slot of slots) {
		worksAlone(`condition id${slot}`, [load.get(variables[slot]!)!]);
		worksAlone(`early store id${slot}`, [store.get(variables[slot]!)!]);
	}
	for (const name of stores) {
		worksAlone(name, [store.get(registerOf(name))!]);
	}

	// ---- the array --------------------------------------------------------------------------------------------------

	const itemLow = whole([ITEM], 'low');
	const convert = (name: string, from: string, to: string, before: GlyphSet[]): Lookup => {
		const first = firstOf.get(from)!;
		const move: Lookup = { name: `${from} to ${to}`, shifts: [{ by: firstOf.get(to)! - first, ranges: [[first, first + registerSize - 1]] }] };
		return see(name, [...before.flat(), ...everything([from])], [{
			input: [...before, ...PARTS.map(part => whole([from], part))],
			actions: PARTS.map((_, index) => [before.length + index, move]),
		}]);
	};
	/** The item in use is a register of its own until it is put back. */
	const choose = convert('choose item', ITEM, CHOSEN, []);
	const release = convert('put item back', CHOSEN, ITEM, [accLow]);
	const chosen = (lookups: Family): Lookup => lookups.get(CHOSEN)!;
	const isArray = family('is an array', accLow, ['low'], () => [[
		{ input: [accLow], ahead: [otherCells(partners, ['array'])], actions: [] },
		failure,
	]], variables);
	/** Finds the item at the index in a variable, or next to that. */
	const find = new Map([-1, 0, 1].map(offset => [offset, family(`item at ${offset} from`, [...accLow, ...itemLow], PARTS, () => [[
		...between(1, MAX_ITEMS).filter(position => position >= offset).map((position): Rule => {
			return { input: [accLow, ...small(partners, position - offset), ...range(position).map(() => itemLow)], actions: [[3 + position, choose]] };
		}),
		failure,
	]], variables)]));
	const findBy = (index: number, offset: number): Lookup => find.get(offset)!.get(variables[index]!)!;
	const MIRRORED: Record<string, string> = { '<': '>', '>': '<', '<=': '>=', '>=': '<=' };
	const fastItems = items.filter(({ name }) => tokens.has(name));
	for (const { name, array, index, from, op } of fastItems) {
		// the second item without the first one
		const difference = [isArray.get(variables[array]!)!, findBy(index, from + 1), chosen(loadNumber), release, findBy(index, from), chosen(minus)];
		if (op) {
			works(name, [...difference, release]);
			asks(name, `${MIRRORED[op]} 0`);
			testsOf.get(ACC)!.push(name);
		} else {
			worksAlone(name, [...difference, chosen(addTo), release, findBy(index, from + 1), chosen(takeFrom), release]);
		}
	}
	const countItems = see('count items', [...accLow, ...itemLow, itemsEnd], range(MAX_ITEMS + 1).map((count): Rule => {
		return { input: [accLow], ahead: [...range(count).map(() => itemLow), [itemsEnd]], actions: inOrder(setTo(count)) };
	}));
	for (const name of namesLike(/^item id/)) {
		worksAlone(name, [isArray.get(registerOf(name))!]);
	}
	for (const slot of slots) {
		worksAlone(`at id${slot}`, [findBy(slot, 0), chosen(load), release]);
	}
	for (const name of namesLike(/^# id/)) {
		worksAlone(name, [isArray.get(registerOf(name))!, countItems]);
	}
	const nothingIn = (register: string): number[] => [otherCell(register, 'nil'), cell(register, 'mid', 0), cell(register, 'high', 0)];
	const addItem = replace('add item', [[itemsEnd, [...nothingIn(CHOSEN), itemsEnd]]]);
	const append = [
		see('make room for an item', [...accLow, ...itemLow, itemsEnd], [
			{ input: [otherCells(acc, ['nil'])], actions: [[0, fail]] },
			...range(MAX_ITEMS).map((count): Rule => {
				return { input: [accLow, ...range(count).map(() => itemLow), [itemsEnd]], actions: [[count + 1, addItem]] };
			}),
			failure,
		]),
		chosen(store),
		release,
	];
	worksAlone('item,', append);
	worksAlone('}', [...append, ...setTo('array')]);
	// there is only room for one array
	worksAlone('{', [see('is the first array', [...accLow, ...itemLow, itemsEnd], [{ input: [accLow], ahead: [itemLow], actions: [[0, fail]] }])]);

	const passing = [...branches.flat(), ...exits.flat(), ...slots.map(slot => `first id${slot}`), 'target,', ...namesLike(/^(?:end\d|(?:if|while)\d(?: id\d+)?|local$|set\d+|call\d+|body\d|;$|print\($|return$)/), 'params end', 'not a return point', 'unused value'];
	/** The most common steps. These are part of the chain, because each lookup that is called takes time. */
	const commonSteps: [tokens: string[], calls: Lookup[]][] = [
		[passing, []],
		[working, [work]],
		...inPlace.map((list, slot): [string[], Lookup[]] => [list, [constants.get(variables[slot]!)!]]),
	];

	// ---- tests ------------------------------------------------------------------------------------------------------

	const removing = replace('remove', []);
	const allTests = [...questions.values().toArray().flat(), ...roundTests.map(({ name }) => name)];
	const putNear = replace('put near', hotOf(allTests).map(glyph => [glyph, [glyph, near[0]!]]));
	const putSpecial = (glyph: number): Rule['actions'] => [[0, putNear], [1, replace(`to ${machine.names[glyph]}`, [[near[0]!, [glyph]]])]];
	const [yes, no] = [advance, advanceFalse];
	const isExcluded = new Set([...digitTests, ...lowTests, ...roundTests.map(({ name }) => name)]);
	const otherTests = allTests.filter(name => !isExcluded.has(name));
	const bringSmall = (list: string[], values: number[], after: GlyphSet[]): Rule[] => values.map((value): Rule => {
		return { input: [hotOf(list)], ahead: [cells(readable, 'low', [value]), ...after], actions: [[0, putNear], ...inOrder(adding(value), 1)] };
	});
	const upToHundred = [cells(readable, 'mid', [0]), cells(readable, 'high', [0])];
	const isBig: Rule = { input: [hotOf(otherTests)], ahead: [numbers(readable), cells(readable, 'mid', range(HUNDRED).slice(1)), cells(readable, 'high', range(HIGH_LAST + 1))], actions: putSpecial(nearBig) };
	const belowZero = cells(readable, 'high', between(HIGH_FIRST, -1));
	const bringRules = [
		range(10).map((digit): Rule => {
			const same = cells(readable, 'low', range(HUNDRED).filter(value => value % 10 === digit));
			return { input: [hotOf(digitTests)], ahead: [same], actions: [[0, putNear], ...inOrder(adding(digit), 1)] };
		}),
		bringSmall(otherTests, range(FEW), upToHundred),
		[isBig],
		[...bringSmall(lowTests, range(HUNDRED), []), ...bringSmall(otherTests, range(HUNDRED - FEW, FEW), upToHundred)],
		[
			...roundTests.flatMap(({ name, op, limit }): Rule[] => {
				const [isBelow, isNot] = op === '<' ? [yes, no] : [no, yes];
				return [
					{ input: [hotOf([name])], ahead: [numbers(readable), cells(readable, 'mid', range(limit / HUNDRED)), cells(readable, 'high', [0])], actions: [[0, isBelow]] },
					{ input: [hotOf([name])], ahead: [numbers(readable), whole(readable, 'mid'), belowZero], actions: [[0, isBelow]] },
					{ input: [hotOf([name])], ahead: [numbers(readable)], actions: [[0, isNot]] },
				];
			}),
			{ input: [hotOf(otherTests)], ahead: [numbers(readable), whole(readable, 'mid'), belowZero], actions: putSpecial(nearNegative) },
			{ input: [hotOf(otherTests)], ahead: [numbers(readable)], actions: putSpecial(nearBig) },
			{ input: [hotOf(otherTests)], ahead: [otherCells(readable, ['nil', 'false'])], actions: putSpecial(nearFalse) },
			{ input: [hotOf(otherTests)], ahead: [otherCells(readable, ['true', 'array', ...strings])], actions: putSpecial(nearOther) },
			stop,
		],
	];
	const bring = family('bring near', [...hotOf(allTests), failed], PARTS, () => bringRules, readable);

	const decideRules: Rule[] = [];
	// rules for any number are not in one table with rules for single numbers, because that would split them up
	const divideRules: Rule[] = [];
	// with the code in the filter, looking for more than one value ends at the next token instead of the end of the line
	const decideFilter = [...code, ...nears];
	const decide = see('decide', decideFilter);
	const removeNear = (count: number): Rule['actions'] => range(count, 1).toReversed().map(position => [position, removing]);
	const answer = (isYes: boolean, count = 1): Rule['actions'] => [...removeNear(count), [0, isYes ? yes : no]];
	const [otherwiseYes, otherwiseNo] = [true, false].map(isYes => see(`otherwise ${isYes}`, decideFilter, [{ input: [allHot, nears], actions: answer(isYes) }])) as [Lookup, Lookup];
	/** Numbers that are not below 100 are divided in the accumulator. */
	const calculate = (count: number): Rule['actions'] => [...removeNear(count), ...inOrder([work, bring.get(ACC)!, decide])];
	/** Leaves a remainder that is only right about being zero. Starting at the divisor means that HarfBuzz tries few rules. */
	const [toZero, toOne] = [0, 1].map(value => replace(`near to ${value}`, near.map(glyph => [glyph, [near[value]!]]))) as [Lookup, Lookup];
	const divide = see('divide', nears, range(HUNDRED).slice(1).flatMap(by => range(HUNDRED).filter(value => value % by === 0).map((value): Rule => {
		return { input: [[near[by]!], [near[value]!]], actions: [[1, removing], [0, toZero]] };
	})), [{ input: [near, near], actions: [[1, removing], [0, toOne]] }]);
	const notNumbers = [nearFalse, nearOther];
	const notSmall = [nearNegative, nearBig];
	for (const [question, list] of questions) {
		const asking = hotOf(list);
		const [kind, value, divisor] = question.split(' ') as [string, string?, string?];
		if (kind === 'true') {
			decideRules.push({ input: [asking, [nearFalse]], actions: answer(false) }, { input: [asking], actions: [[0, otherwiseYes]] });
			continue;
		}
		if (kind === 'divides') {
			const isYes = value === '==';
			// the divisor comes first, because it was brought last
			divideRules.push(
				{ input: [asking, [near[0]!], nears], actions: [[0, cool]] },
				{ input: [asking, nears, notNumbers], actions: [[0, cool]] },
				{ input: [asking, notNumbers, nears], actions: [[0, cool]] },
				{ input: [asking, notSmall, nears], actions: calculate(2) },
				{ input: [asking, nears, notSmall], actions: calculate(2) },
				{ input: [asking, near, near], actions: [[1, divide], [0, decide]] },
				{ input: [asking, [near[0]!]], actions: answer(isYes) },
				{ input: [asking, near], actions: answer(!isYes) },
				{ input: [asking], actions: [[0, cool]] },
			);
			continue;
		}
		const compare = COMPARE[kind]!;
		const limit = Number(value);
		if (divisor === undefined) {
			decideRules.push(
				{ input: [asking, [nearNegative]], actions: answer(compare(-1, limit)) },
				{ input: [asking, [nearBig]], actions: answer(compare(HUNDRED, limit)) },
				// anything can be compared for being the same, but the rest only works on numbers
				{ input: [asking, notNumbers], actions: kind === '==' || kind === '~=' ? answer(kind === '~=') : [[0, cool]] },
			);
		} else {
			decideRules.push({ input: [asking, notSmall], actions: calculate(1) }, { input: [asking, notNumbers], actions: [[0, cool]] });
		}
		const values = range(10 % Number(divisor) === 0 ? 10 : HUNDRED);
		const holds = (number: number): boolean => compare(divisor === undefined ? number : number % Number(divisor), limit);
		const isMostlyTrue = values.filter(number => holds(number)).length > values.length / 2;
		decideRules.push(
			...values.filter(number => holds(number) !== isMostlyTrue).map((number): Rule => {
				return { input: [asking, [near[number]!]], actions: answer(!isMostlyTrue) };
			}),
			{ input: [asking], actions: [[0, isMostlyTrue ? otherwiseYes : otherwiseNo]] },
		);
	}
	fill(decide, divideRules, decideRules);
	for (const [register, list] of testsOf) {
		runs(list, [...(register === ACC ? [work] : []), bring.get(register)!, decide]);
	}
	for (const [first, byDivisor] of testsOfTwo.entries()) {
		for (const [divisor, list] of byDivisor.entries()) {
			runs(list, [bring.get(variables[first]!)!, bring.get(variables[divisor]!)!, decide]);
		}
	}

	// ---- blocks and loops -------------------------------------------------------------------------------------------

	const chain = see('chain', code);
	const skippedBranches = waitingOf(branches.flat());
	const canStep = [...allHot, ...skippedBranches];
	/** Looking for the next token never has to go past the program. */
	const untilMemory = [...allHot, ...allWaiting, failed, ...accLow];
	const seek = see('find what is next', untilMemory, [{ input: [places, canStep], actions: [[1, chain]] }]);
	const goOn = see('go on after', code, [{ input: [places, heatable], actions: [[1, heat], [1, chain]] }]);
	/** Goes on after the nearest of these tokens. */
	const skipTo = (name: string, from: GlyphSet, to: GlyphSet, leave: Lookup): Lookup => see(name, [...from, ...to], [{ input: [from, to], actions: [[1, heatNext], [0, leave]] }]);
	const switchOn = switching('switch on', pointsOff, pointsOn);
	const switchOnLast = switching('switch on for one round', pointsOff, pointsLast);
	const switchOff = switching('switch off', [...pointsOn, ...pointsLast], [...pointsOff, ...pointsOff]);
	const toLast = switching('to the last round', pointsOn, pointsLast);
	steps.push({ input: [pointsOff.map(glyph => hotCopies.get(glyph)!)], actions: inOrder([advance, switchOn]) });

	const counts = instructions.filter(({ name, loop }) => loop !== undefined && tokens.has(name));
	const prepare = see('prepare to count', [...hotOf(counts.map(({ name }) => name)), ...pointsOff], [...Map.groupBy(counts, ({ first }) => slotOf(first))].map(([start, list]): Rule => {
		const addRounds = replace(`rounds from ${start}`, pointsOff.map(glyph => [glyph, [glyph, roundsAt(-start)]]));
		return { input: [hotOf(list.map(({ name }) => name)), pointsOff], actions: [[1, addRounds]] };
	}));
	for (const [slot, variable] of variables.entries()) {
		runs(counts.filter(({ target }) => target === slot).map(({ name }) => name), [constants.get(variable)!, prepare, advance]);
	}
	const loopStarts = hotOf(namesLike(/^fordo/));
	const roundsToSet = roundsWhere(value => value <= 0);
	const addLowRounds = see('rounds from the lowest part', [...loopStarts, ...rounds, ...accLow], range(HUNDRED).slice(1).map((value): Rule => {
		return { input: [loopStarts, rounds], ahead: [cells(acc, 'low', [value])], actions: inOrder(adding(value), 1) };
	}));
	const noRounds = replace('no rounds', roundsToSet.map(glyph => [glyph, [roundsAt(-1)]]));
	const countRounds = see('count rounds', [...loopStarts, failed, ...rounds, ...accCells], [
		...range(10).map((hundreds): Rule => {
			const ahead = [numbers(acc), cells(acc, 'mid', [hundreds]), cells(acc, 'high', [0])];
			return { input: [loopStarts, roundsToSet], ahead, actions: [...inOrder(adding(hundreds * HUNDRED), 1), [0, addLowRounds]] };
		}),
		{ input: [loopStarts, roundsToSet], ahead: [numbers(acc), accMid, cells(acc, 'high', between(HIGH_FIRST, -1))], actions: [[1, noRounds]] },
		stop,
	]);
	const [begin, beginLast] = [switchOn, switchOnLast].map(lookup => see(`begin and ${lookup.name}`, code, [{ input: [loopStarts, pointsOff, heatable], actions: [[2, heat], [1, lookup], [0, cool]] }])) as [Lookup, Lookup];

	/** Whatever has to go back or prints something starts from ROOT, because lookups cannot change what is before them. */
	const root = mark('root');
	const rootRules: Rule[] = [];
	const fromRoot = (next: number[], actions: Rule['actions']): void => {
		rootRules.push({ input: [[root], next], actions });
	};
	const leaveLoop = depths.map((depth) => {
		const [on, last] = [pointsOn[depth]!, pointsLast[depth]!];
		const [whileEnd, countEnds] = [coldOf([`endwhile${depth}`]), coldOf(loopEnds.filter(name => name.startsWith(`endcount${depth} `)))];
		return see(`leave loop ${depth}`, [on, last, ...rounds, ...whileEnd, ...countEnds], [
			{ input: [[on], whileEnd], actions: [[1, heatNext], [0, switchOff]] },
			{ input: [[on, last], rounds, countEnds], actions: [[2, heatNext], [1, removing], [0, switchOff]] },
		]);
	});
	for (const depth of depths) {
		const [on, last, leave] = [pointsOn[depth]!, pointsLast[depth]!, leaveLoop[depth]!];
		const countEnds = loopEnds.filter(name => name.startsWith(`endcount${depth} `));
		const [whileEnd, exit] = [`endwhile${depth}`, waitingOf(exits[depth]!)];
		runs([`fordo${depth}`], [countRounds, see(`start loop ${depth}`, [...loopStarts, ...rounds], [
			{ input: [loopStarts, roundsWhere(value => value > 0)], actions: [[0, begin]] },
			{ input: [loopStarts, [roundsAt(0)]], actions: [[0, beginLast]] },
			{ input: [loopStarts, roundsWhere(value => value < 0)], actions: [[1, removing], [0, skipTo(`skip loop ${depth}`, loopStarts, coldOf(countEnds), cool)]] },
		])]);
		const leaveAndGoOn: Rule['actions'] = [[0, leave], [0, seek]];
		// Running the body from the point of the loop saves going back to ROOT for each round.
		let again: Rule['actions'] = [];
		for (const level of range(ROUNDS_AT_ONCE)) {
			again = [[0, see(`round ${level} of loop ${depth}`, [on, last, ...rounds, ...untilMemory], [
				{ input: [[on], hotOf([whileEnd])], ahead: [accLow], actions: [[1, cool], [0, goOn], ...again] },
				{ input: [[on], exit], actions: [[1, stopWaiting], ...leaveAndGoOn] },
				...countEnds.flatMap((name): Rule[] => {
					const count: Rule['actions'] = [[2, constants.get(registerOf(name.split(' ', 2)[1]!))!], [2, cool], [1, add(-1)]];
					return [
						{ input: [[on], [roundsAt(1)], hotOf([name])], ahead: [accLow], actions: [...count, [0, toLast], [0, goOn], ...again] },
						{ input: [[on], roundsWhere(value => value > 1), hotOf([name])], ahead: [accLow], actions: [...count, [0, goOn], ...again] },
					];
				}),
				{ input: [[last], rounds, hotOf(countEnds)], actions: [[2, cool], ...leaveAndGoOn] },
			])]];
		}
		const back = see(`back to loop ${depth}`, [root, on, last], [{ input: [[root], [on, last]], actions: again.map(([, lookup]) => [1, lookup]) }]);
		fromRoot([...hotOf([whileEnd, ...countEnds]), ...exit], [[0, back]]);

		const branch = waitingOf(branches[depth]!);
		const alternatives = namesLike(new RegExp(`^(?:else|elif|elseif)${depth}`));
		steps.push({ input: [branch], actions: [[0, skipTo(`skip block ${depth}`, branch, coldOf([...alternatives, `end${depth}`]), stopWaiting)]] });
		runs(alternatives, [skipTo(`skip to end ${depth}`, hotOf(alternatives), coldOf([`end${depth}`]), cool)]);
	}
	const running = [...pointsOn, ...pointsLast];
	const breaks = hotOf(['break']);
	const leaveInnermost = see('leave innermost loop', running, depths.map((depth): Rule => {
		return { input: [[pointsOn[depth]!, pointsLast[depth]!]], actions: [[0, leaveLoop[depth]!]] };
	}));
	fromRoot(breaks, [[0, see('break', [root, ...running, ...breaks], depths.map((index): Rule => {
		const count = index + 1;
		return { input: [[root], ...range(count).map(() => running), breaks], actions: [[count + 1, cool], [count, leaveInnermost]] };
	}))]]);

	// ---- functions --------------------------------------------------------------------------------------------------

	const functionEnd = coldOf(['endfunction']);
	const define = replace('define', defines.map(name => [cold(name), [definedNames[slotOf(name)]!]]));
	// a function inside another one would end first
	const passFunction = see('go on after function', [...hotOf(defines), ...coldOf(defines), ...definedNames, ...functionEnd], [
		{ input: [hotOf(defines), functionEnd], actions: [[1, heatNext], [0, cool], [0, define]] },
		stop,
	]);
	for (const name of defines) {
		runs([name], [constants.get(registerOf(name))!, passFunction]);
	}
	const activate = switching('activate parameter', coldOf(parameters), activeParameters);
	const deactivate = switching('deactivate parameter', activeParameters, coldOf(parameters));
	// what the parameter was before the call would have to come back, so it cannot have been anything
	const enter = family('enter with', [...hotOf(parameters), failed, ...accLow], ['low'], partner => [[
		{ input: [hotOf(parameters), accLow], ahead: [otherCells(variables, ['nil'])], actions: [[1, store.get(partner)!], [0, advance], [0, activate]] },
		stop,
	]], variables);
	const resume = [token('resume')];
	const useReturnPoint = replace('use return point', [[resume[0]!, [returnPoint]]]);
	const freeReturnPoint = replace('free return point', [[returnPoint, resume]]);
	const markReturn = see('mark where to return', code, [{ input: [hotOf(callEnds), resume], actions: [[1, useReturnPoint], [0, wait]] }]);
	// there is only room for one call, and a return point that is in use gets in the way of this
	const call = family('call', [...hotOf(callEnds), returnPoint, failed, ...accLow], ['low'], () => [[
		{ input: [hotOf(callEnds)], ahead: [accLow, otherCells(variables, ['function'])], actions: [[0, markReturn]] },
		stop,
	]], variables);
	for (const slot of slots) {
		const [start, end] = [definedNames[slot]!, waiting.get(callEnds[slot]!)!];
		runs([parameters[slot]!], [enter.get(variables[slot]!)!]);
		runs([callEnds[slot]!], [call.get(variables[slot]!)!]);
		fromRoot([end], [[0, see(`to function ${slot}`, [root, start, end], [{ input: [[root], [start], [end]], actions: [[2, stopWaiting], [1, goOn]] }])]]);
	}
	for (const name of namesLike(/^again/)) {
		const body = coldOf([`body${slotOf(name)}`]);
		fromRoot(hotOf([name]), [[0, see(`start ${name}`, [root, ...body, ...hotOf([name])], [{ input: [[root], body, hotOf([name])], actions: [[2, cool], [1, goOn]] }])]]);
	}

	// A function that starts again instead of calling itself collects its result in the last variable.
	const folds = namesLike(/^fold/);
	const noFold = mark('fold none');
	const foldMarks = new Map(['+', '*'].map(op => [op, mark(`fold ${op}`)]));
	const foldFlags = [noFold, ...foldMarks.values()];
	const collected = variables[FOLD_SLOT]!;
	const foldRules = folds.flatMap((name): Rule[] => {
		const [, op, parameter] = name.split(' ') as [string, string, string];
		const startFold = replace(`start fold ${op}`, [[noFold, [foldMarks.get(op)!]]]);
		return [
			{ input: [hotOf([name]), accLow, [noFold]], actions: [[2, startFold], ...inOrder([loadNumber.get(registerOf(parameter))!, store.get(collected)!], 1)] },
			{ input: [hotOf([name]), accLow, [foldMarks.get(op)!]], actions: inOrder([loadNumber.get(collected)!, ...apply(op, parameter), store.get(collected)!], 1) },
		];
	});
	runs(folds, [see('fold', [...hotOf(folds), failed, ...accLow, ...foldFlags], [...foldRules, stop]), advance]);
	const returns = ['return value', 'endfunction'];
	const endFold = replace('end fold', foldMarks.values().map(glyph => [glyph, [noFold]]));
	const finishFold = see('finish fold', [...hotOf(returns), failed, ...accLow, ...foldFlags, itemsEnd], [
		...[...foldMarks].map(([op, glyph]): Rule => {
			return { input: [hotOf(returns), accLow, [glyph]], actions: [[2, endFold], [1, withRegister[op]!.get(collected)!], [0, wait]] };
		}),
		{ input: [hotOf(returns)], ahead: [accLow, [noFold, itemsEnd]], actions: [[0, wait]] },
		stop,
	]);
	works('endfunction', setTo('nil'));
	runs(['return value'], [finishFold]);
	runs(['endfunction'], [work, finishFold]);
	const returning = returns.map(name => waiting.get(name)!);
	const returnTo = see('return to', [...returning, returnPoint], [{ input: [returning, [returnPoint]], actions: [[1, heatNext], [1, freeReturnPoint], [0, stopWaiting]] }]);
	fromRoot(returning, [[0, see('leave function', [root, ...activeParameters, ...running, ...returning], slots.flatMap((slot) => {
		const forget = see(`forget parameter ${slot}`, [activeParameters[slot]!, ...whole([variables[slot]!], 'low')], [{
			input: [[activeParameters[slot]!], whole(variables, 'low')],
			actions: [...inOrder(setTo('nil'), 1), [0, deactivate]],
		}]);
		// loops can be running around the function, but not in it
		return depths.map((count): Rule => {
			return { input: [[root], ...range(count).map(() => running), [activeParameters[slot]!], returning], actions: [[count + 2, returnTo], [count + 1, forget]] };
		});
	}))]]);

	// ---- output -----------------------------------------------------------------------------------------------------

	// What ends a value goes in first, and then the value in front of that.
	const ends = [newline, characters.get(' ')!];
	const insert = (name: string, glyphs: number[], before = ends): Lookup => replace(`write ${name}`, before.map(glyph => [glyph, [...glyphs, glyph]]));
	const [writeNewline, writeSpace] = [insert('newline', [ends[0]!], [root]), insert('space', [ends[1]!], [root])];
	const writeText = (text: string): Lookup => insert(text, [...text].map(char => characters.get(char)!));
	const digits = range(10).map(digit => writeText(String(digit)));
	const writeReference = references.map((glyph, index) => insert(strings[index]!, [glyph], [...ends, root]));
	const writeMinus = writeText('-');
	const unprintable = mark('unprintable');
	const giveUp = insert('unprintable', [unprintable]);
	const write = (value: number, width = 1): Rule['actions'] => [...String(value).padStart(width, '0')].map((digit, index) => [index, digits[Number(digit)]!]);
	const [writeLow, writeMid] = lowParts.map(part => family(`write ${part}`, ends, [part], () => [range(HUNDRED).map((value): Rule => {
		return { input: [ends], ahead: [cells(readable, part, [value])], actions: write(value, 2) };
	})], readable)) as [Family, Family];
	const negate = table('negate', [
		...lowParts.flatMap(part => range(HUNDRED).map((value): [Part, number, number] => [part, value, -value])),
		...between(HIGH_FIRST, -1).map((value): [Part, number, number] => ['high', value, -value]),
	]);
	const writeWords = [
		...['nil', 'false', 'true'].map((word): Rule => {
			return { input: [ends], ahead: [otherCells(readable, [word])], actions: [[0, writeText(word)]] };
		}),
		...strings.map((name, index): Rule => {
			return { input: [ends], ahead: [otherCells(readable, [name])], actions: [[0, writeReference[index]!]] };
		}),
	];
	const show: Family = new Map(readable.map(register => [register, see(`write ${register}`, [...ends, failed, ...everything([register])])]));
	const showAcc = show.get(ACC)!;
	for (const [register, lookup] of show) {
		let negative: Rule['actions'] = [[1, negate], [2, negate], [3, negate], [1, carryLow], [1, carryMid], [0, writeMinus], [1, showAcc]];
		if (register !== ACC) {
			negative = [[0, see(`write negative ${register}`, [...ends, ...accLow], [{ input: [ends, accLow], actions: [[1, load.get(register)!], [0, showAcc]] }])]];
		}
		fill(
			lookup,
			range(HUNDRED).map((value): Rule => {
				return { input: [ends], ahead: small(readable, value), actions: write(value) };
			}),
			writeWords,
			range(HUNDRED).slice(1).map((value): Rule => {
				const actions = write(value);
				return { input: [ends], ahead: [numbers(readable), cells(readable, 'mid', [value]), cells(readable, 'high', [0])], actions: [...actions, [actions.length, writeLow.get(register)!]] };
			}),
			between(1, HIGH_LAST).map((value): Rule => {
				const actions = write(value);
				const { length } = actions;
				return { input: [ends], ahead: [numbers(readable), whole(readable, 'mid'), cells(readable, 'high', [value])], actions: [...actions, [length, writeMid.get(register)!], [length + 2, writeLow.get(register)!]] };
			}),
			[
				{ input: [ends, whole(readable, 'low'), whole(readable, 'mid'), belowZero], actions: negative },
				{ input: [ends], actions: [[0, giveUp]] },
			],
		);
	}
	fromRoot(hotOf([',']), [[1, advance], [0, writeSpace], [0, showAcc]]);
	fromRoot(hotOf([')']), [[1, advance], [0, writeNewline], [0, showAcc]]);
	for (const name of namesLike(/^print id/)) {
		fromRoot(hotOf([name]), [[1, advance], [0, writeNewline], [0, show.get(registerOf(name))!]]);
	}
	for (const name of namesLike(/^(?:print|write) str/)) {
		const newlineAfter: Rule['actions'] = name.startsWith('print') ? [[0, writeNewline]] : [];
		fromRoot(hotOf([name]), [[1, advance], ...newlineAfter, [0, writeReference[slotOf(name)]!]]);
	}

	// ---- running ----------------------------------------------------------------------------------------------------

	fill(work, workRules, [{ input: [allHot, accLow], actions: [[1, fail]] }]);
	const step = see('step', [...allHot, ...allWaiting], steps);
	/** What runs after these is not next to them. */
	const jumps = [...skippedBranches, ...hotOf([...namesLike(/^(?:else|elif|elseif|fordo)\d/), ...defines])];
	const common = new Set(commonSteps.flatMap(([list]) => hotOf(list)));
	const neighbours = canStep.filter(glyph => !jumps.includes(glyph) && !common.has(glyph));
	let next: Rule['actions'] = [];
	let nextAfterJump: Rule['actions'] = [];
	for (const level of range(CHAIN)) {
		const link = level === CHAIN - 1 ? chain : see(`chain ${level}`, code);
		fill(link, [
			...commonSteps.filter(([list]) => list.length > 0).map(([list, calls]): Rule => {
				return { input: [hotOf(list), heatable], actions: [...inOrder(calls), [1, heat], [0, cool], ...next] };
			}),
			{ input: [neighbours, places], actions: [[0, step], ...next] },
			{ input: [jumps, places], actions: [[0, step], ...nextAfterJump] },
		]);
		next = [[1, link]];
		nextAfterJump = [[0, see(`find what is next ${level}`, untilMemory, [{ input: [places, canStep], actions: [[1, link]] }])]];
	}

	const [halted, done, end] = [mark('halted'), mark('done'), token('eof')];
	fromRoot(hotOf(['eof']), [[0, see('finish', [root, ...hotOf(['eof']), failed, ...accLow], [
		{ input: [[root], hotOf(['eof'])], ahead: [accLow], actions: [[1, replace('done', [[hot('eof'), [done]]])], [0, replace('end output', [[root, [line]]])]] },
	])]]);
	const isForRoot = new Set(rootRules.flatMap(({ input }) => input[1]!));
	const haltNow = replace('halt', [[root, [halted]]]);
	const fromHere = see('from root', [root, ...untilMemory], [
		{ input: [[root], [...allHot, ...allWaiting]], ahead: [[failed]], actions: [[0, haltNow]] },
		...rootRules,
		{ input: [[root], canStep.filter(glyph => !isForRoot.has(glyph))], actions: [[1, chain]] },
		{ input: [[root]], ahead: [[failed, ...accLow]], actions: [[0, haltNow]] },
	]);
	// ROOT is behind what it prints, so finding it again takes something that stays in front
	const [anchor, spent] = [mark('anchor'), mark('spent anchor')];
	const fromAnchor = see('from anchor', [anchor, root, halted, line], [
		{ input: [[anchor], [root]], actions: range(BURST).map(() => [1, fromHere]) },
		{ input: [[anchor], [halted, line]], actions: [[0, replace('spend anchor', [[anchor, [spent]]])]] },
	]);
	const several = see('several', [anchor], [{ input: [[anchor]], actions: range(8).map(() => [0, fromAnchor]) }]);
	const run = see('run fast', [anchor], [{ input: [[anchor]], actions: range(8).map(() => [0, several]) }]);
	const commit = replace('commit fast output', [[anchor, []], [root, [anchor, root]]]);

	// ---- before and after -------------------------------------------------------------------------------------------

	// A token that is hot before anything runs keeps the program from starting, which says that it does not fit here.
	const reject = heat;
	const rename = (from: string, to: string): Lookup => replace(`${from} to ${to}`, [[cold(from), [cold(to)]]]);
	const callNames = namesLike(/^call/);
	const [inPrint, inArray] = [coldOf(['print(', ',']), coldOf(['{', 'item,'])];
	const afterCall = [coldOf(callEnds), coldOf(callNames), inPrint];
	const listEnds = coldOf([',', ')']);
	const everyFast = [...coldOf(runnable), ...pointsOff];
	const tails = coldOf(runnable.filter(name => behaviour(name).after.includes('A')));
	const startsStatement = (name: string): boolean => behaviour(name).before.includes('S');
	const valueEnd = 'unused value';
	const setNames = namesLike(/^set/);
	const pairs = [...Map.groupBy(runnable, name => behaviour(name).after.join(''))].map(([after, list]): Rule => {
		const wrong = coldOf(runnable.filter(name => !behaviour(name).before.some(position => after.includes(position))));
		return { input: [coldOf(list)], ahead: [/[SL]/.test(after) ? wrong : [...wrong, ...pointsOff]], actions: [[0, reject]] };
	});
	const notStarts = coldOf(runnable.filter(name => !startsStatement(name)));
	const mentions = slots.map((slot) => {
		const pattern = new RegExp(String.raw`(?:\bid|^set|^define|^\)?call)${slot}(?!\d)`);
		return runnable.filter(name => pattern.test(name));
	});
	const usesLast = coldOf(mentions[FOLD_SLOT]!);
	const settleTokens = [
		replace('split conditions', [
			...namesLike(/^(?:if|elseif|while)\d id/).map((name): [number, number[]] => [cold(name), [cold(name), cold(`condition ${name.split(' ', 2)[1]!}`)]]),
			...depths.map((depth): [number, number[]] => [cold(`whiledo${depth}`), [cold(`whiledo${depth}`), cold(`whiledo exit${depth}`)]]),
		]),
		see('blocks after conditions', coldOf(namesLike(/^(?:if\d|elseif\d|then)/)), depths.map((depth): Rule => {
			const start = replace(`block ${depth} after condition`, [[cold('then'), [cold('then'), cold(`then branch${depth}`)]]]);
			return { back: [coldOf(namesLike(new RegExp(`^(?:if|elseif)${depth}`)))], input: [coldOf(['then'])], actions: [[0, start]] };
		})),
		see('several targets', everyFast, slots.map((slot): Rule => {
			const name = `id${slot}`;
			return { input: [coldOf([name]), coldOf([','])], ahead: [coldOf(setNames)], actions: [[1, rename(',', 'target,')], [0, rename(name, `first ${name}`)]] };
		})),
		see('which list a token is in', [...inPrint, ...inArray, ...listEnds, ...coldOf(['}', 'params end', 'target,', ...slots.map(slot => `first id${slot}`), ...setNames, ...callNames, ...callEnds, ...defines])], ...[
			{ back: [inArray], input: [coldOf([','])], actions: [[0, rename(',', 'item,')]] },
			{ back: [inPrint], input: [listEnds], actions: [] },
			{ back: afterCall, input: [listEnds], actions: [] },
			...callNames.map((name): Rule => {
				return { back: [coldOf([name])], input: [coldOf([')'])], actions: [[0, rename(')', `)${name}`)]] };
			}),
			{ back: [coldOf(defines)], input: [coldOf([')'])], actions: [[0, rename(')', 'params end')]] },
			...slots.map((slot): Rule => {
				return { back: [coldOf(setNames), coldOf(['target,']), coldOf([`first id${slot}`])], input: [coldOf([','])], actions: [[0, rename(',', `early store id${slot}`)]] };
			}),
			{ back: [inArray], input: [coldOf(['}'])], actions: [] },
			{ input: [[...listEnds, ...coldOf(['}'])]], actions: [[0, reject]] },
			{ back: [inArray], input: [coldOf(callNames)], actions: [[0, reject]] },
		].map((rule): Rule[] => [rule as Rule])),
		see('names after others', everyFast, ...slots.map((slot): Rule[] => [
			{ back: [coldOf(defines)], input: [coldOf([`id${slot}`])], actions: [[0, rename(`id${slot}`, `param id${slot}`)]] },
			{ back: [coldOf(namesLike(/^item id/))], input: [coldOf([`id${slot}`])], actions: [[0, rename(`id${slot}`, `at id${slot}`)]] },
		]), [{ back: [coldOf([')'])], input: [resume], actions: [[0, rename('resume', 'not a return point')]] }]),
		see('where values end', everyFast, [{
			input: [tails],
			ahead: [[...coldOf(runnable.filter(name => startsStatement(name))), ...pointsOff]],
			actions: [[0, replace('end value', tails.map(glyph => [glyph, [glyph, cold(valueEnd)]]))]],
		}]),
		see('what values are for', coldOf([...setNames, 'return', valueEnd, 'return value', ...stores]), ...setNames.map((name): Rule[] => [
			{ back: [coldOf([name])], input: [coldOf([valueEnd])], actions: [[0, rename(valueEnd, `store id${slotOf(name)}`)]] },
		]), [{ back: [coldOf(['return'])], input: [coldOf([valueEnd])], actions: [[0, rename(valueEnd, 'return value')]] }]),
		see('first token', [...everyFast, gathered], [{ back: [[gathered]], input: [notStarts], actions: [[0, reject]] }]),
		see('tokens that do not go together', everyFast, [...pairs, { input: [pointsOff], ahead: [notStarts], actions: [[0, reject]] }]),
		// the first variable is set before the second value is calculated
		...slots.map(slot => see(`${slot} in second value`, coldOf([...new Set([...mentions[slot]!, ...stores])]), [
			{ input: [coldOf([`early store id${slot}`])], ahead: [coldOf(mentions[slot]!)], actions: [[0, reject]] },
		])),
		see('last variable in use', [...coldOf(folds), ...usesLast], [
			{ input: [coldOf(folds)], ahead: [usesLast], actions: [[0, reject]] },
			{ input: [usesLast], ahead: [coldOf(folds)], actions: [[0, reject]] },
		]),
	];

	const addMemory = (name: string, glyphs: number[]): Lookup => replace(`add ${name}`, [[end, [end, ...glyphs]]]);
	const memory = [
		addMemory('end of items', [itemsEnd]),
		...slots.toReversed().map((slot): Lookup => {
			const isLast = slot === FOLD_SLOT;
			const users = coldOf(isLast ? [...mentions[slot]!, ...folds] : mentions[slot]!);
			const addVariable = addMemory(variables[slot]!, [...nothingIn(variables[slot]!), ...(isLast ? [noFold] : [])]);
			return see(`needs ${slot}`, [end, ...users], [{ back: [users], input: [[end]], actions: [[0, addVariable]] }]);
		}),
		addMemory(ACC, nothingIn(ACC)),
	];
	const [started, abandoned] = [mark('start fast'), mark('start abandoned')];
	const putRoot = replace('put root', [[gathered, [started, newline, anchor, root]]]);
	const heatFirst = see('heat the first', [gathered, ...code], [{ input: [[gathered], heatable], actions: [[1, heat], [0, putRoot]] }]);
	const slowTokens = names.filter(name => !tokens.has(name)).map(name => token(name));
	const start = see('start fast', [gathered, end, ...slowTokens, ...allHot], [{ input: [[gathered], [end]], actions: [...inOrder(memory, 1), [0, heatFirst]] }]);
	const finish = see('finish strings', [started, ...references, done], [
		{ input: [[started]], ahead: [references], actions: [[0, replace('finished', [[started, [finished]]])]] },
		{ input: [[started]], actions: [[0, replace('finished without strings', [[started, [finishedWithoutStrings]]])]] },
	]);
	const judge = see('judge', [started, unprintable, root, halted, done], [
		{ input: [[started], [done]], actions: [[0, finish]] },
		{ input: [[started]], actions: [[0, replace('abandon', [[started, [abandoned]]])]] },
	]);
	const output = [newline, ...characters.values(), ...references, line, anchor, spent, root, halted, unprintable];
	const dropOutput: Lookup = { name: 'drop output', rules: [{ back: [[abandoned]], input: [output], actions: [[0, removing]] }] };
	removing.replace = new Map([...rounds, ...nears, ...output].map(glyph => [glyph, []]));
	const original = (name: string): number[] => {
		const from = added.has(name) ? added.get(name)!.from : name;
		return from === undefined ? [] : [token(from)];
	};
	// part of `put back` would make HarfBuzz go through the line again for every program that did finish
	const putEndBack = see('put end back', [abandoned, done], [{ input: [[abandoned], [done]], actions: [[1, replace('done to end', [[done, [end]]])]] }]);
	const putBack = replace('put back', [
		...[...anyCell, ...rounds, ...nears, failed, itemsEnd, ...foldFlags, anchor, spent, halted, unprintable].map((glyph): [number, number[]] => [glyph, []]),
		...pointsOff.map((glyph): [number, number[]] => [hotCopies.get(glyph)!, [glyph]]),
		...runnable.map((name): [number, number[]] => [hot(name), original(name)]),
		...added.keys().map((name): [number, number[]] => [cold(name), original(name)]),
		...waiting.entries().map(([name, glyph]): [number, number[]] => [glyph, original(name)]),
		...running.map((glyph, index): [number, number[]] => [glyph, [pointsOff[index % pointsOff.length]!]]),
		...definedNames.map((glyph, slot): [number, number[]] => [glyph, [token(`define${slot}`)]]),
		...activeParameters.map((glyph, slot): [number, number[]] => [glyph, [token(`id${slot}`)]]),
		[returnPoint, resume],
		[abandoned, [gathered]],
	]);
	return {
		lookups: [
			...settleTokens,
			start,
			// each pass needs a lookup of its own, because a lookup only runs once however often it is listed
			...range(PASSES).flatMap(() => [{ ...commit }, { ...run }]),
			judge,
			dropOutput,
			putEndBack,
			putBack,
		],
		starts: [started, abandoned],
	};
}
