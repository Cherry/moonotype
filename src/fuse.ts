/**
 * Whole statements as one token.
 *
 * Going from HEAD to the program counter and back is what a program spends most of its budget on, and each token takes a
 * trip. So statements that loops are full of, like `s = s + 1` and `if n % 2 == 0 then`, become one instruction, which
 * says which variables and small numbers it works on. There is one for each combination that is not rare.
 */

/** An operator and its right side, which is a token: `int5` or `id2`. */
export type Step = readonly [op: string, operand: string];

export interface Instruction {
	name: string;
	/** The variable or value that it starts with. */
	first: string;
	/** What to do with that, in order. */
	steps: readonly Step[];
	/** The variable the result goes to. Without one it decides whether to run a block. */
	target?: number;
	/** For the start of a loop that counts up by one: how deep it is nested. */
	loop?: number;
	/** For `a, b = b, a + b`: the variable that gets what the target was. */
	moved?: number;
	/** The tokens that it replaces. */
	parts: string[];
}

/** Compares two items that are next to each other, or swaps them: `if t[j] > t[j + 1] then`. */
export interface ItemInstruction {
	name: string;
	/** The variables with the array and the index, by number. */
	array: number;
	index: number;
	/** How far the first item is from the index: 0, or -1 for `t[j - 1]` and `t[j]`. */
	from: number;
	/** The comparison. Without one it swaps them. */
	op?: string;
	/** The tokens that it replaces. */
	parts: string[];
}

/** Every combination takes up glyphs, of which a font can only have 65,535. */
const MAX_RARITY = { compare: 48, remainder: 40, inPlace: 120, elsewhere: 24, constant: 100, two: 60, loop: 40, round: 24, items: 12 };

const COMPARISONS = ['<', '>', '<=', '>=', '==', '~='];
const ARITHMETIC = ['+', '-', '*', '//', '%'];
/** Dividing by zero is an error, and these have quick ways to do nothing. */
const needsValue = (op: string): boolean => op !== '+' && op !== '-';

/** Literals with more than two digits, by the tokens they are made of. */
const ROUND = { int100: ['int10', 'digit0'], int1000: ['int10', 'digit0', 'digit0'], int10000: ['int10', 'digit0', 'digit0', 'digit0'] };
export const ROUND_NUMBERS = new Set(Object.keys(ROUND));

const joined = ([op, operand]: Step): string => `${op}! ${operand}`;
const inName = ([op, operand]: Step): string => `${op} ${operand}`;

/** Lists the instructions there are, for this many variables. `rarity` says how rarely programs need one with these numbers. */
export function listInstructions(variables: number, depths: number, rarity: (name: string) => number): Instruction[] {
	const slots = Array.from({ length: variables }, (_, slot) => slot);
	const names = slots.map(slot => `id${slot}`);
	const literals = Array.from({ length: 100 }, (_, value) => `int${value}`);
	const digits = literals.slice(0, 10);
	const isCommon = (kind: keyof typeof MAX_RARITY, ...operands: string[]): boolean => rarity(operands.join(' ')) <= MAX_RARITY[kind];

	const test = (first: string, steps: Step[]): Instruction => {
		return { name: ['test', first, ...steps.map(step => inName(step))].join(' '), first, steps, parts: [first, ...steps.map(step => joined(step))] };
	};
	const assign = (target: number, first: string, steps: Step[], isInPlace: boolean): Instruction => {
		const from = isInPlace ? `id${target} :=` : `id${target} = ${first}`;
		return { name: [from, ...steps.map(step => inName(step))].join(' '), first, steps, target, parts: [`set${target}`, first, ...steps.map(step => joined(step))] };
	};

	const compared = names.flatMap(first => COMPARISONS.flatMap(op => [
		...literals.filter(value => isCommon('compare', first, value)),
		...names.filter(name => name !== first),
	].map(operand => test(first, [[op, operand]]))));
	const divisible = names.flatMap(first => [...literals.slice(2, 21), ...names]
		.filter(divisor => divisor !== first && isCommon('remainder', first, divisor))
		.flatMap(divisor => ([['==', 'int0'], ['~=', 'int0'], ['==', 'int1']] as const).map(step => test(first, [['%', divisor], step]))));
	const constants = slots.flatMap(slot => [...literals.filter(value => isCommon('constant', `id${slot}`, value)), 'true', 'false', 'nil']
		.map(value => assign(slot, value, [], false)));
	const calculated = slots.flatMap(target => names.flatMap((first, slot) => {
		const isInPlace = slot === target;
		return ARITHMETIC.flatMap(op => [...digits.slice(needsValue(op) ? 1 : 0), ...names]
			.filter(operand => (isInPlace ? isCommon('inPlace', first, operand) : isCommon('elsewhere', `id${target}`, first, operand)))
			.map(operand => assign(target, first, [[op, operand]], isInPlace)));
	}));
	const copied = slots.flatMap(target => names.filter((_, slot) => slot !== target).map(first => assign(target, first, [], false)));
	// `n = 3 * n + 1`, where the order does not matter to numbers, or to the error for anything else
	const scaled = slots.flatMap(slot => digits.slice(2).flatMap(factor => digits.slice(1)
		.filter(added => isCommon('two', `id${slot}`, factor, added))
		.map((added): Instruction => {
			const { name, steps } = assign(slot, `id${slot}`, [['*', factor], ['+', added]], true);
			return { name, first: `id${slot}`, steps, target: slot, parts: [`set${slot}`, factor, `*! id${slot}`, `+! ${added}`] };
		})));
	const round = names.flatMap(first => Object.entries(ROUND).filter(([, { length }]) => isCommon('round', first, `int${length}`))
		.flatMap(([value, [start, ...zeros]]) => ['<', '>='].map((op): Instruction => {
			return { ...test(first, [[op, value]]), parts: [first, joined([op, start!]), ...zeros] };
		})));
	const moves = names.flatMap((first, moved) => names.flatMap((second, target): Instruction[] => {
		const steps: Step[] = [['+', second]];
		return first === second || !isCommon('elsewhere', first, second)
			? []
			: [{ name: `${first}, ${second} = ${second}, ${first} + ${second}`, first, steps, target, moved, parts: [first, ',', `set${target}`, second, ',', first, joined(steps[0]!)] }];
	}));
	const loops = Array.from({ length: depths }, (_, loop) => slots.flatMap(target => digits.slice(0, 3)
		.filter(start => isCommon('loop', `for${loop} id${target}`, start))
		.map((first): Instruction => {
			return { name: `count${loop} id${target} = ${first}`, first, steps: [], target, loop, parts: [`for${loop} id${target}`, first, ','] };
		}))).flat();
	return [
		...round,
		...moves,
		...loops,
		...names.map(first => test(first, [])),
		...compared,
		...divisible,
		...constants,
		...calculated,
		...copied,
		...scaled,
	];
}

export function listItemInstructions(variables: number, rarity: (name: string) => number): ItemInstruction[] {
	const slots = Array.from({ length: variables }, (_, slot) => slot);
	const pairs = slots.flatMap(array => slots.filter(index => index !== array && rarity(`id${array} id${index}`) <= MAX_RARITY.items)
		.map((index) => {
			return { array, index };
		}));
	return pairs.flatMap(({ array, index }) => [0, -1].flatMap((from): ItemInstruction[] => {
		const name = `id${array} id${index} ${from === 0 ? 'and after' : 'and before'}`;
		const open = [`index id${array}`, `id${index}`];
		const read = [`item id${array}`, `id${index}`];
		const other = [...open, from === 0 ? '+! int1' : '-! int1'];
		const [first, second] = from === 0 ? [read, [...other, ']']] : [[...other, ']'], read];
		return [
			...COMPARISONS.slice(0, 4).map((op): ItemInstruction => {
				return { name: `items ${op} ${name}`, array, index, from, op, parts: [...first, op, ...second] };
			}),
			{ name: `swap ${name}`, array, index, from, parts: [...first, ',', ...(from === 0 ? other : open), ']=', ...second, ',', ...first] },
		];
	}));
}
