/**
 * How the fast tier (see fast.ts) keeps values, and what it can do with them.
 *
 * A number from -100 to 999 is a single glyph, and each register has glyphs of its own for them, so that a lookup can
 * see one register without looking at any other. The accumulator goes further in both directions, which leaves room for
 * a result before it is checked. Larger numbers have five more glyphs, each with two decimal digits.
 *
 * Lookups can change what comes after the glyph that they start at, but not what comes before. So the register that an
 * operator reads from comes first, and its value picks the rule right away.
 */
import type { Machine } from './machine.ts';
import type {
	GlyphSet,
	Lookup,
	Rule,
	Shift,
} from './otl.ts';

export type Value = number | string;

/** What a register can hold as one glyph, and what the accumulator can hold on the way there. */
export const [SMALL_FIRST, SMALL_LAST] = [-100, 999];
export const [ACC_FIRST, ACC_LAST] = [-1100, 1999];
export const HUNDRED = 100;
/** Factors and divisors up to these have tables. */
export const MAX_FACTOR = 31;
/** Factors that have a table for small numbers. The others are products of these. */
const DIRECT_FACTORS = [10, 2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31];
export const MAX_DIVISOR = 20;
export const MAX_MODULUS = 100;
/** Larger numbers have this many digits, which go up to 99. The last one can be below zero, and then the number is too. */
const DIGITS = 5;
/** What a digit of the accumulator can be before it is carried, and what the last one can be when there is no room left. */
const [DIGIT_FIRST, DIGIT_LAST] = [-200, 299];
/** A product that is too large adds up to 100 to its last digit 24 times, and that must not reach the glyphs after these. */
const [TOP_FIRST, TOP_LAST] = [-400, 3099];
/** Dividing a larger number takes a table for each remainder of these. */
const MAX_BIG_DIVISOR = 10;

/** The accumulator, the right side of an operator, and left sides that wait for their right side. */
export const [ACC, OPERAND, WAITING] = ['acc', 'operand', 'waiting'];
/** Digits of one side of a product, whose glyphs are in front of the ones of all registers. */
export const FACTOR = 'factor';
/** Values that a function call has to put back, and the items of each array. These have no room for larger numbers. */
export const STACK = 'stack';
export const ITEMS = ['item0', 'item1'];
/** What a variable with one of the arrays has. */
export const TABLES = ITEMS.map((_, index) => `table ${index}`);

export const range = (count: number, first = 0): number[] => Array.from({ length: count }, (_, index) => first + index);
export const between = (first: number, last: number): number[] => range(last - first + 1, first);
export const modulo = (value: number, by: number): number => value - (by * Math.floor(value / by));

export const COMPARE: Record<string, (value: number, other: number) => boolean> = {
	'<': (value, other) => value < other,
	'>': (value, other) => value > other,
	'<=': (value, other) => value <= other,
	'>=': (value, other) => value >= other,
	'==': (value, other) => value === other,
	'~=': (value, other) => value !== other,
};

export type Tools = ReturnType<typeof createTools>;

/** Ways to write lookups that reuse what is there already. */
export function createTools(machine: Machine) {
	const mark = (name: string): number => machine.mark(name);
	const replace = (name: string, entries: Iterable<[number, number[]]>): Lookup => {
		return { name, replace: new Map(entries) };
	};
	const become = (name: string, from: number, to: number): Lookup => replace(name, [[from, [to]]]);
	const see = (name: string, filter: GlyphSet, ...sections: Rule[][]): Lookup => {
		const filled = sections.filter(rules => rules.length > 0);
		return { name, filter, isFar: true, sections: filled, rules: filled.flat() };
	};
	/** For lookups that call something that needs to call them. */
	const fill = (lookup: Lookup, ...sections: Rule[][]): void => {
		Object.assign(lookup, see(lookup.name, lookup.filter!, ...sections));
	};
	const inOrder = (lookups: Lookup[], position = 0): Rule['actions'] => lookups.map(lookup => [position, lookup]);
	const seen = new Map<string, Lookup>();
	const once = (name: string, make: () => Lookup): Lookup => {
		const found = seen.get(name) ?? make();
		seen.set(name, found);
		return found;
	};
	const sets = new Map<string, number[]>();
	/** Rules are packed by comparing their glyph sets by reference, so the same set has to be the same array. */
	const shared = (key: string, make: () => number[]): number[] => {
		const found = sets.get(key) ?? make();
		sets.set(key, found);
		return found;
	};
	return { mark, replace, become, see, fill, inOrder, once, shared };
}

export type Arithmetic = ReturnType<typeof buildArithmetic>;

export function buildArithmetic(tools: Tools, variables: string[], strings: string[]) {
	const { mark, replace, see, inOrder, once, shared } = tools;

	// ---- values -----------------------------------------------------------------------------------------------------

	/** Values that are not small numbers. `big` is a number that does not fit in one glyph, and `lost` is what an error leaves. */
	const words = ['nil', 'false', 'true', ...strings, ...TABLES];
	const others = [...words, 'big', 'lost'];
	const operands = [OPERAND!, WAITING!];
	const sources = [...variables, ...operands];
	const withDigits = [...sources, FACTOR, ACC!];
	// lists of classes start at the first glyph that they need, so the largest register goes last
	const registers = [...sources, STACK, ...ITEMS, ACC!];
	const boundsOf = (register: string): [first: number, last: number] => (register === ACC ? [ACC_FIRST!, ACC_LAST!] : [SMALL_FIRST!, SMALL_LAST!]);
	/** The glyph for zero in each register. */
	const zeroOf = new Map(registers.map((register) => {
		const [first, last] = boundsOf(register);
		const glyphs = between(first, last).map(value => mark(`${register}=${value}`));
		return [register, glyphs[0]! - first];
	}));
	const otherGlyphs = new Map(registers.map(register => [register, new Map(others.map(other => [other, mark(`${register}=${other}`)]))]));
	const cell = (register: string, value: Value): number => (typeof value === 'number' ? zeroOf.get(register)! + value : otherGlyphs.get(register)!.get(value)!);
	const cells = (of: string[], values: Value[]): number[] => shared(`${of.join(',')} ${values.join(',')}`, () => of.flatMap(register => values.map(value => cell(register, value))));
	const small = (first = SMALL_FIRST!, last = SMALL_LAST!): number[] => between(first, last);
	/** What cells are while nothing uses them. */
	const [idleOperand, idle, idleStack] = ['operand', 'acc', 'stack'].map(name => mark(`${name}=idle`)) as [number, number, number];
	/** What items are after the last one, while something else goes there, and the room for swapping two of them. */
	const [idleItems, holes, spares] = ['idle', 'hole', 'spare'].map(word => ITEMS.map(name => mark(`${name}=${word}`))) as [number[], number[], number[]];
	const smallIn = (of: string[]): number[] => cells(of, small());
	const wholeOf = (register: string): number[] => cells([register], [...between(...boundsOf(register)), ...others]);
	const everyValue = (of: string[]): number[] => cells(of, [...small(), ...others]);
	const [accAny, accSmall, accBig, accOther] = [wholeOf(ACC!), smallIn([ACC!]), cells([ACC!], ['big']), cells([ACC!], [...words, 'lost'])];

	const digitBounds = (register: string, index: number): [first: number, last: number] => {
		const isTop = index === DIGITS - 1;
		if (register === ACC) {
			return isTop ? [TOP_FIRST!, TOP_LAST!] : [DIGIT_FIRST!, DIGIT_LAST!];
		}
		return [isTop ? -HUNDRED : 0, HUNDRED - 1];
	};
	const places = range(DIGITS);
	const lower = places.slice(0, -1);
	const top = DIGITS - 1;
	const digitZeros = new Map(withDigits.map(register => [register, places.map((index) => {
		const [first, last] = digitBounds(register, index);
		return between(first, last).map(value => mark(`${register} digit ${index}=${value}`))[0]! - first;
	})]));
	const digit = (register: string, index: number, value: number): number => digitZeros.get(register)![index]! + value;
	const digits = (register: string, index: number, matches: (value: number) => boolean = () => true): number[] => between(...digitBounds(register, index)).filter(value => matches(value)).map(value => digit(register, index, value));
	const allDigits = (register: string): number[][] => places.map(index => shared(`${register} digits ${index}`, () => digits(register, index)));
	const accDigits = allDigits(ACC!);
	/** What is left while dividing goes from digit to digit. */
	const rests = range(MAX_BIG_DIVISOR).map(value => mark(`rest=${value}`));
	/** HarfBuzz often looks for one more glyph than it needs, and without this it would do that until the end of the line. */
	const digitWall = mark('wall after digits');
	const seesDigits = (...of: number[][]): number[] => [...of.flat(), digitWall];
	/** The digit after this one stops HarfBuzz sooner than the wall does. */
	const seesDigit = (register: string, index: number): number[] => seesDigits(...allDigits(register).slice(index, index + 2));
	const isDigit = (value: number): boolean => value >= 0 && value < HUNDRED;
	const isTopDigit = (value: number): boolean => value >= -HUNDRED && value < HUNDRED;

	const sums = new Map<number, Lookup>();
	const everyNumber = [
		...registers.map(register => cells([register], between(...boundsOf(register)))),
		...withDigits.flatMap(register => allDigits(register)),
	].map((glyphs): Shift['ranges'][number] => [glyphs[0]!, glyphs.at(-1)!]);
	/**
	 * Adds to whatever number it runs at, which has to have room for the result. Leaving out the numbers that do not would
	 * make the list of glyphs different for each lookup, and those would take up more of the font than anything else here.
	 */
	const add = (by: number): Lookup => {
		const found = sums.get(by) ?? { name: `add ${by}`, shifts: [{ by, ranges: everyNumber }] };
		sums.set(by, found);
		return found;
	};
	/** Adds in two parts, because a lookup for each number would be too many. */
	const adding = (value: number): Lookup[] => {
		const upToHundred = value % HUNDRED;
		return [upToHundred, value - upToHundred].filter(part => part !== 0).map(part => add(part));
	};
	const setAny = (name: string, value: Value): Lookup => replace(name, [
		...registers.flatMap(register => wholeOf(register).map((glyph): [number, number[]] => [glyph, [cell(register, value)]])),
		[idleOperand, [cell(OPERAND!, value)]],
		[idle, [cell(ACC!, value)]],
		[idleStack, [cell(STACK, value)]],
		...ITEMS.flatMap((name, index): [number, number[]][] => [
			[idleItems[index]!, [cell(name, value)]],
			[holes[index]!, [cell(name, value)]],
			[spares[index]!, [cell(WAITING!, value)]],
		]),
	]);
	const clear = setAny('clear', 0);
	const become = new Map<Value, Lookup>(['nil', 'false', 'true', 'lost', 'big'].map(value => [value, setAny(`become ${value}`, value)]));
	const [lose, becomeBig] = [become.get('lost')!, become.get('big')!];
	// there are a lot of strings, so these only know what a cell looks like after it was cleared
	const becomeWord = new Map(words.filter(word => !become.has(word)).map(word => [word, replace(`zero to ${word}`, registers.map(register => [cell(register, 0), [cell(register, word)]]))]));
	const setTo = (value: Value): Lookup[] => {
		if (become.has(value)) {
			return [become.get(value)!];
		}
		return [clear, ...(typeof value === 'number' ? adding(value) : [becomeWord.get(value)!])];
	};

	/** Numbers below this have a rule each, and others are taken apart. That is slower, but there are far more of them. */
	const few = range(HUNDRED);
	const many = small().filter(value => !few.includes(value));
	const lastTwo = (value: number): number => modulo(value, HUNDRED);
	/** The rules for each part of a number that has to be added somewhere. */
	const byParts = (of: string[], ruleFor: (glyphs: GlyphSet, part: number) => Rule): { few: Rule[]; low: Rule[]; high: Rule[]; } => {
		return {
			few: few.map(value => ruleFor(cells(of, [value]), value)),
			low: few.slice(1).map(value => ruleFor(cells(of, many.filter(number => lastTwo(number) === value)), value)),
			high: [-1, ...range(9, 1)].map(value => ruleFor(cells(of, many.filter(number => Math.floor(number / HUNDRED) === value)), HUNDRED * value)),
		};
	};
	const manyIn = (of: string[]): number[] => cells(of, many);

	// ---- larger numbers ---------------------------------------------------------------------------------------------

	const clearDigit = replace('clear digit', withDigits.flatMap(register => allDigits(register).flatMap((all, index) => all.map((glyph): [number, number[]] => [glyph, [digit(register, index, 0)]]))));
	const wide = between(ACC_FIRST!, ACC_LAST!);
	/** Turns the accumulator into a larger number. */
	const expand = see('expand', seesDigits(...accDigits), [{
		input: [accAny, ...accDigits],
		actions: [
			...places.map((index): [number, Lookup] => [index + 1, clearDigit]),
			[0, see('expand lowest digit', seesDigit(ACC!, 0), few.slice(1).map((value): Rule => {
				return { input: [cells([ACC!], wide.filter(number => lastTwo(number) === value)), accDigits[0]!], actions: inOrder(adding(value), 1) };
			}))],
			[0, see('expand higher digits', seesDigits(...accDigits), between(Math.floor(ACC_FIRST! / HUNDRED), Math.floor(ACC_LAST! / HUNDRED)).filter(value => value !== 0).map((value): Rule => {
				const input = [cells([ACC!], wide.filter(number => Math.floor(number / HUNDRED) === value)), ...accDigits];
				if (value > 0) {
					return { input: input.slice(0, 3), actions: inOrder(adding(value), 2) };
				}
				return { input, actions: [...inOrder(adding(HUNDRED + value), 2), ...places.slice(2).flatMap(index => inOrder(adding(index === top ? -1 : HUNDRED - 1), index + 1))] };
			}))],
			[0, becomeBig],
		],
	}]);
	/** Turns the accumulator into a larger number if it does not fit in the glyphs of other registers. */
	const promote = see('promote', [], [{ input: [cells([ACC!], wide.filter(value => value < SMALL_FIRST! || value > SMALL_LAST!))], actions: [[0, expand]] }]);
	const carry = see('carry', accDigits.flat(), lower.flatMap(index => [1, 2, -1, -2].map((amount): Rule => {
		const isWithin = (value: number): boolean => Math.floor(value / HUNDRED) === amount;
		return { input: [digits(ACC!, index, value => isWithin(value)), accDigits[index + 1]!], actions: [...range(Math.abs(amount)).map((): [number, Lookup] => [0, add(-HUNDRED * Math.sign(amount))]), [1, add(amount)]] };
	})));
	const shrinkLow = see('shrink low', seesDigit(ACC!, 0), few.slice(1).map((value): Rule => {
		return { input: [accAny, [digit(ACC!, 0, value)]], actions: inOrder(adding(value)) };
	}));
	const shrinkHigh = see('shrink high', seesDigit(ACC!, 1), range(9, 1).map((value): Rule => {
		return { input: [accAny, [digit(ACC!, 1, value)]], actions: inOrder(adding(HUNDRED * value)) };
	}));
	const zerosFrom = (first: number): number[][] => places.slice(first).map(index => [digit(ACC!, index, 0)]);
	const isItSmall = see('is it small', seesDigits(...accDigits), [
		{ input: [accBig, accDigits[0]!, digits(ACC!, 1, value => value >= 0 && value < 10), ...zerosFrom(2)], actions: inOrder([clear, shrinkLow, shrinkHigh]) },
		{ input: [accBig, accDigits[0]!, ...places.slice(1).map(index => [digit(ACC!, index, index === top ? -1 : HUNDRED - 1)])], actions: inOrder([clear, shrinkLow, add(-HUNDRED)]) },
		{ input: [accBig, ...accDigits.slice(0, -1), digits(ACC!, top, value => !isTopDigit(value))], actions: [[0, lose]] },
	]);
	/** Carries, and goes back to one glyph if that is enough. */
	const carries = lower.map((index): [number, Lookup] => [index + 1, carry]);
	const normalize = see('normalize', seesDigits(...accDigits), [
		// a lot of results have nothing to carry
		{ input: [accBig, ...lower.map(index => digits(ACC!, index, isDigit)), accDigits[top]!], actions: [[0, isItSmall]] },
		// numbers with a digit like this stay too large for one glyph whatever is carried to it
		...lower.slice(1).map((index): Rule => {
			const input = accDigits.map((all, other) => (other === index ? digits(ACC!, index, value => value >= 12 && value < HUNDRED - 2) : all));
			return { input: [accBig, ...input.slice(0, -1), digits(ACC!, top, value => Math.abs(value) < HUNDRED - 2)], actions: carries };
		}),
		{ input: [accBig, ...accDigits], actions: [...carries, [0, isItSmall]] },
	]);
	/** Rules that set a digit to another one. Most numbers do not need all of their digits, so many of these are zero already. */
	const copyDigit = (index: number, targets: string[], value: number, isAfter: boolean, from: number[]): Rule[] => {
		const zero = targets.map(target => digit(target, index, 0));
		const others_ = targets.flatMap(target => digits(target, index, other => other !== 0));
		const ruleFor = (target: number[], lookups: Lookup[]): Rule => {
			return { input: isAfter ? [from, target] : [target, from], actions: inOrder(lookups, isAfter ? 1 : 0) };
		};
		return [...(value === 0 ? [] : [ruleFor(zero, adding(value))]), ruleFor(others_, [clearDigit, ...adding(value)])];
	};

	/** Copies a digit to a register that comes after it. */
	const copyTo = new Map([OPERAND!, ACC!].map(target => [target, places.map(index => see(`copy digit ${index} to ${target}`, seesDigit(target, index), between(...digitBounds(OPERAND!, index)).flatMap(value => copyDigit(index, [target], value, true, sources.filter(source => source !== target).map(source => digit(source, index, value))))))]));
	/** Copies a digit to a register that comes before it. */
	const copyFrom = new Map([OPERAND!, ACC!].map(source => [source, places.map(index => see(`copy digit ${index} from ${source}`, seesDigit(source, index), between(...digitBounds(OPERAND!, index)).flatMap(value => copyDigit(index, [...sources, FACTOR].filter(target => target !== source), value, false, [digit(source, index, value)]))))]));
	/** Runs something for each digit of a register, from anywhere before them. */
	const eachDigit = (name: string, before: GlyphSet, register: string, lookups: Lookup[]): Lookup => once(`${name} ${register}`, () => see(`${name} ${register}`, seesDigits(...allDigits(register)), [{
		input: [before, ...allDigits(register)],
		actions: lookups.map((lookup, index): [number, Lookup] => [index + 1, lookup]),
	}]));
	const digitsTo = (from: string, to: string): Lookup => eachDigit(`digits to ${to} of`, cells([from], ['big']), from, copyTo.get(to)!);
	const digitsBack = (from: string, to: string, before: GlyphSet = cells([to], ['big'])): Lookup => eachDigit(`digits from ${from} to`, before, to, copyFrom.get(from)!);

	const addDigits = (sign: number): Lookup[] => places.map(index => see(`digit ${index} times ${sign}`, seesDigit(ACC!, index), between(...digitBounds(OPERAND!, index)).map((value): Rule => {
		return { input: [operands.map(operand => digit(operand, index, value)), accDigits[index]!], actions: inOrder(adding(sign * value), 1) };
	})));
	const bigSums = new Map([1, -1].map((sign) => {
		const lookups = addDigits(sign);
		return [sign, new Map(operands.map(operand => [operand, eachDigit(`add ${sign} times`, cells([operand], ['big']), operand, lookups)]))];
	}));
	/** Adds a small number to a larger one. */
	const smallSums = new Map([1, -1].map((sign) => {
		const seesLow = seesDigits(accDigits[0]!, accDigits[1]!);
		const toLowest = byParts(operands, (glyphs, part) => {
			return { input: [glyphs, accDigits[0]!], actions: inOrder(adding(sign * part), 1) };
		});
		const toSecond = byParts(operands, (glyphs, part) => {
			return { input: [glyphs, accDigits[0]!, accDigits[1]!], actions: inOrder(adding(sign * part / HUNDRED), 2) };
		});
		return [sign, see(`small times ${sign} to digits`, seesLow, toLowest.few, [{
			input: [manyIn(operands), accDigits[0]!, accDigits[1]!],
			actions: [[0, see(`low times ${sign} to digits`, seesLow, toLowest.low)], [0, see(`high times ${sign} to digits`, seesLow, toSecond.high)]],
		}])];
	}));

	/**
	 * Adds a small number to a variable that does not fit in one glyph, or no longer does. Most of what loops do is count,
	 * so that does not take the accumulator.
	 */
	const countLarge = (register: string, by: number): Lookup => once(`larger ${register} + ${by}`, () => {
		const isUp = by > 0;
		const size = Math.abs(by);
		const step = isUp ? 1 : -1;
		const own = (index: number, matches: (value: number) => boolean): number[] => shared(`variable digits ${index} ${digits(OPERAND!, index, matches).join(',')}`, () => variables.flatMap(variable => digits(variable, index, matches)));
		const any = (first: number): number[][] => places.slice(first).map(index => own(index, () => true));
		const isBig = cells(variables, ['big']);
		const [stays, wraps] = [own(0, value => isDigit(value + by)), own(0, value => !isDigit(value + by))];
		// the smallest and the largest numbers with one glyph are next to these
		const edge = isUp ? [HUNDRED - 2, HUNDRED - 1, HUNDRED - 1, -1] : [10, 0, 0, 0];
		const isLast = (index: number, value: number): boolean => value === (isUp && index < top ? HUNDRED - 1 : 0) && index < top;
		return see(`larger ${register} + ${by}`, seesDigits(...allDigits(register)), [
			{ input: [isBig, stays, ...any(1)], actions: inOrder(adding(by), 1) },
			...range(size).map((offset): Rule => {
				const [lowest, result] = isUp ? [HUNDRED - size + offset, SMALL_FIRST! + offset] : [offset, SMALL_LAST! + 1 - size + offset];
				return { input: [isBig, own(0, value => value === lowest), ...edge.map((value, index) => own(index + 1, other => other === value))], actions: inOrder(setTo(result)) };
			}),
			...places.slice(1).map((carried): Rule => {
				const between_ = places.slice(1, carried);
				const input = [isBig, wraps, ...between_.map(index => own(index, value => isLast(index, value))), own(carried, value => !isLast(carried, value) && (carried < top || isTopDigit(value + step)))];
				return {
					input,
					actions: [...inOrder(adding(by - (step * HUNDRED)), 1), ...between_.flatMap(index => inOrder(adding(-step * (HUNDRED - 1)), index + 1)), ...inOrder(adding(step), carried + 1)],
				};
			}),
		], [{ input: [isBig], actions: [[0, lose]] }]);
	});
	/** For the numbers that are as far as one glyph goes. */
	const startDigits = (register: string): Lookup => once(`digits of ${register}`, () => see(`digits of ${register}`, seesDigits(...allDigits(register)), [SMALL_FIRST!, SMALL_LAST!].map((value): Rule => {
		const rest = value < 0 ? [HUNDRED - 1, HUNDRED - 1, HUNDRED - 1, -1] : [9, 0, 0, 0];
		return {
			input: [cells(variables, [value]), ...places.map(index => shared(`every variable digit ${index}`, () => variables.flatMap(variable => allDigits(variable)[index]!)))],
			actions: [lastTwo(value), ...rest].flatMap((part, index) => inOrder([clearDigit, ...adding(part)], index + 1)),
		};
	})));
	/** Rules that add 1 or -1 to a variable, from any of these glyphs. */
	const count = (from: GlyphSet, register: string, by: number, giveUp: Lookup): Rule[] => {
		const last = by > 0 ? SMALL_LAST! : SMALL_FIRST!;
		return [
			{ input: [from, cells([register], small().filter(value => value !== last))], actions: [[1, add(by)]] },
			{ input: [from, cells([register], ['big'])], actions: [[1, countLarge(register, by)]] },
			{ input: [from, cells([register], [last])], actions: inOrder([startDigits(register), becomeBig, countLarge(register, by)], 1) },
			{ input: [from], actions: [[0, giveUp]] },
		];
	};

	const digitTable = (name: string, results: (index: number, value: number) => number | undefined, indexes = places): Lookup => replace(name, indexes.flatMap(index => between(...digitBounds(ACC!, index)).flatMap((value): [number, number[]][] => {
		const result = results(index, value);
		return result === undefined ? [] : [[digit(ACC!, index, value), [digit(ACC!, index, result)]]];
	})));
	/** Factors that have tables. Others are made of these. */
	const baseFactors = range(MAX_FACTOR - 1, 2).filter(factor => factor <= 10 || range(8, 2).every(by => factor % by !== 0));
	const factorsOf = (value: number, base: number[]): number[] | undefined => {
		if (value === 1 || base.includes(value)) {
			return value === 1 ? [] : [value];
		}
		for (const factor of base.toReversed()) {
			const rest = value % factor === 0 ? factorsOf(value / factor, base) : undefined;
			if (rest) {
				return [factor, ...rest];
			}
		}
		return undefined;
	};
	const timesBase = new Map(baseFactors.map((factor) => {
		const multiply = digitTable(`digit times ${factor}`, (_, value) => (isDigit(value) ? (value * factor) % HUNDRED : undefined), lower);
		const fits = (value: number): boolean => value * factor >= TOP_FIRST! && value * factor <= TOP_LAST!;
		const last = digitTable(`last digit times ${factor}`, (_, value) => (isTopDigit(value) ? (fits(value) ? value * factor : TOP_LAST) : undefined), [top]);
		const low = see(`digit and carry times ${factor}`, accDigits.flat(), range(factor).map((carried): Rule => {
			const input = lower.flatMap(index => digits(ACC!, index, value => isDigit(value) && Math.floor(value * factor / HUNDRED) === carried));
			return carried === 0
				? { input: [input], actions: [[0, multiply]] }
				: { input: [input, accDigits.slice(1).flat()], actions: [...inOrder(adding(carried), 1), [0, multiply]] };
		}));
		return [factor, see(`larger times ${factor}`, seesDigits(...accDigits), [{
			input: [accBig, ...accDigits],
			actions: [[DIGITS, last], ...lower.toReversed().map((index): [number, Lookup] => [index + 1, low]), [0, normalize]],
		}])];
	}));
	const setRest = rests.map((glyph, value) => replace(`rest ${value}`, rests.map(other => [other, [glyph]])));
	/** Leaves what is left in the cell for that. */
	const divideLarge = new Map(range(MAX_BIG_DIVISOR - 1, 2).map((divisor) => {
		const tables = range(divisor).map(rest => digitTable(`digit after ${rest} by ${divisor}`, (index, value) => {
			if (index === top) {
				return rest === 0 && isTopDigit(value) ? Math.floor(value / divisor) : undefined;
			}
			return isDigit(value) ? Math.floor(((rest * HUNDRED) + value) / divisor) : undefined;
		}));
		// the digits after the one that it works on would be in the way of what is left
		const step = see(`digit by ${divisor}`, seesDigits(rests), range(divisor).flatMap(rest => range(divisor).map((left): Rule => {
			const input = shared(`digits ${rest} ${left} by ${divisor}`, () => lower.flatMap(index => digits(ACC!, index, value => isDigit(value) && ((rest * HUNDRED) + value) % divisor === left)));
			return { input: [input, [rests[rest]!]], actions: [[1, setRest[left]!], [0, tables[rest]!]] };
		})));
		const last = see(`last digit by ${divisor}`, seesDigits(rests), range(divisor).map((left): Rule => {
			return { input: [digits(ACC!, top, value => isTopDigit(value) && modulo(value, divisor) === left), rests], actions: [[1, setRest[left]!], [0, tables[0]!]] };
		}));
		return [divisor, see(`larger by ${divisor}`, seesDigits(...accDigits), [{
			input: [accBig, ...accDigits],
			actions: [[DIGITS, last], ...places.slice(1).toReversed().map((position): [number, Lookup] => [position, step])],
		}])];
	}));
	const restToAcc = see('rest to acc', seesDigits(rests), rests.map((glyph, value): Rule => {
		return { input: [accBig, [glyph]], actions: inOrder(setTo(value)) };
	}));
	/** Adds a number to a larger one in the accumulator, from any of these glyphs. */
	const addToLarge = (from: GlyphSet, value: number): Rule => {
		const size = Math.abs(value);
		const parts = places.filter(index => size >= HUNDRED ** index);
		return {
			input: [from, accBig, ...accDigits.slice(0, parts.length)],
			actions: [...parts.flatMap(index => inOrder(adding(Math.sign(value) * (Math.floor(size / (HUNDRED ** index)) % HUNDRED)), index + 2)), [1, normalize]],
		};
	};
	const seesLarge = [...accBig, ...accDigits.flat(), digitWall];

	// ---- products and remainders of larger numbers ------------------------------------------------------------------

	const onDigits = (name: string, each: Lookup, after: Lookup[]): Lookup => see(name, seesDigits(...accDigits), [{
		input: [accAny, ...accDigits],
		actions: [...places.map((index): [number, Lookup] => [index + 1, each]), ...inOrder(after)],
	}]);
	const negate = digitTable('negate digit', (_, value) => (value <= HUNDRED && value >= -HUNDRED ? -value : undefined));
	const negateDigits = onDigits('negate digits', negate, []);
	const clearDigits = see('clear digits', seesDigits(...accDigits), [
		{ input: [accAny, ...zerosFrom(0)], actions: [] },
		{ input: [accAny, ...accDigits], actions: places.map(index => [index + 1, clearDigit]) },
	]);
	const carryAll = see('carry all', seesDigits(...accDigits), [{ input: [accAny, ...accDigits], actions: lower.map(index => [index + 1, carry]) }]);
	const operandDigits = allDigits(OPERAND!);
	const powers = [64, 32, 16, 8, 4, 2, 1];
	/** Adds a digit of the operand to the accumulator that many times, from any place to any other. These only differ in what they see. */
	const timesDigit = new Map([1, -1].flatMap(sign => powers.map((power) => {
		const from = few.slice(1).map(value => shared(`operand digits of ${value}`, () => places.map(index => digit(OPERAND!, index, value))));
		const [toLower, toHigher] = [shared('acc digits that carry', () => accDigits.slice(0, -1).flat()), shared('acc digits after others', () => accDigits.slice(1).flat())];
		const usual = see('', [], from.map((glyphs, index): Rule => {
			const amount = (index + 1) * power;
			const [low, high] = [amount % HUNDRED, Math.floor(amount / HUNDRED)];
			return { input: [glyphs, toLower, toHigher], actions: [...inOrder(adding(sign * low), 1), ...inOrder(adding(sign * high), 2)] };
		}));
		// what does not fit in the last digit has to stay too large, so that the result is not used
		const last = see('', [], from.map((glyphs, index): Rule => {
			return { input: [glyphs, accDigits[top]!], actions: inOrder(adding(sign * Math.min((index + 1) * power, HUNDRED)), 1) };
		}));
		// only products can get as far as the last digit
		return [sign * power, places.slice(0, sign > 0 ? DIGITS : top).map((place): Lookup => {
			const name = `operand digit times ${sign * power} to ${place}`;
			return place === top ? { ...last, name, filter: accDigits[top]! } : { ...usual, name, filter: seesDigits(accDigits[place]!, accDigits[place + 1]!) };
		})] as const;
	})));
	const bothDigits = places.flatMap(index => [operandDigits[index]!, accDigits[index]!]);
	/** Adds the operand to the accumulator that many times, moved by some places. This starts at the first digit of the operand. */
	const moved = (times: number, by: number, size = places.length): Rule['actions'] => [
		...timesDigit.get(times)!.slice(by).slice(0, size).map((lookup, index): [number, Lookup] => [2 * index, lookup]),
		...lower.slice(by).map((index): [number, Lookup] => [(2 * index) + 1, carry]),
	];
	const addMoved = (times: number, by: number): Lookup => once(`add ${times} times moved by ${by}`, () => see(`add ${times} times moved by ${by}`, seesDigits(...bothDigits), [{ input: bothDigits, actions: moved(times, by) }]));
	const factorDigits = allDigits(FACTOR);
	const tooLarge = see('too large', accDigits[top]!, [{ input: [operandDigits.flat(), accDigits[top]!], actions: inOrder([add(HUNDRED), add(HUNDRED)], 1) }]);
	/** Adds the operand as often as this digit of the factor says. The last digit of the factor is for its sign. */
	const byFactorDigit = lower.map(index => see(`times factor digit ${index}`, seesDigit(OPERAND!, 0), few.slice(1).map((value): Rule => {
		return { input: [[digit(FACTOR, index, value)], operandDigits[0]!], actions: inOrder(powers.filter(power => Math.floor(value / power) % 2 === 1).map(power => addMoved(power, index)), 1) };
	})));
	const fitsFactor = lower.slice(1).map((index) => {
		const far = places.slice(DIGITS - index).map(place => digits(OPERAND!, place, value => value !== 0));
		return see(`is it too far for factor digit ${index}`, seesDigits(...far), [{ input: [digits(FACTOR, index, value => value !== 0), far.flat()], actions: [[1, tooLarge]] }]);
	});
	const multiply = eachDigit('multiply by', accAny, FACTOR, byFactorDigit.map((lookup, index) => (index === 0 ? lookup : see(`factor digit ${index}`, [], [{ input: [factorDigits[index]!], actions: [[0, lookup], [0, fitsFactor[index - 1]!]] }]))));
	const accNumber = cells([ACC!], [...small(), 'big']);
	const expandSmall = see('expand small', [], [{ input: [accSmall], actions: [[0, expand]] }]);
	const flagSign = see('other sign', factorDigits[top]!, [{ input: [accAny, factorDigits[top]!], actions: [[1, add(1)]] }]);
	const tooLargeFactor = see('factor is too large', factorDigits[top]!, [{ input: [accAny, factorDigits[top]!], actions: [[1, add(HUNDRED / 2)]] }]);
	/** These would look like how many of the factors are below zero. */
	const tooLargeForSign: Rule[] = [{ input: [accAny, digits(ACC!, top, value => value === 1 || value === 2)], actions: inOrder([digitsBack(ACC!, FACTOR, accAny), tooLargeFactor]) }];
	/** Moves the size of the accumulator to the digits of a register, and counts how many of them were below zero. */
	const sizeTo = (register: string): Lookup => see(`size to ${register}`, seesDigits(accDigits[top]!), [
		{ input: [accAny, digits(ACC!, top, value => value === 0 || (value > 0 && register !== FACTOR))], actions: [[0, digitsBack(ACC!, register, accAny)]] },
		{ input: [accAny, digits(ACC!, top, value => value === -1)], actions: inOrder([negateDigits, carryAll, digitsBack(ACC!, register, accAny), flagSign]) },
	], register === FACTOR ? tooLargeForSign : [], [{ input: [accAny], actions: [[0, digitsBack(ACC!, register, accAny)]] }]);
	const signOfProduct = see('sign of product', factorDigits[top]!, [
		{ input: [accAny, [digit(FACTOR, top, 1)]], actions: [[0, negateDigits]] },
		{ input: [accAny, digits(FACTOR, top, value => value < 0 || value > 2)], actions: [[0, lose]] },
	]);
	const multiplyLarge = [clearDigits, multiply, becomeBig, signOfProduct, normalize];
	/** What is left of the accumulator after taking away the digits of the operand as often as possible, from anywhere before them. */
	const remainderSteps = lower.map(by => powers.map(power => see(`take away ${power} moved by ${by}`, seesDigits(...bothDigits), [2, places.length].flatMap(size => [-1, 1].map((sign): Rule => {
		const operand = places.map(index => (index < size ? operandDigits[index]! : [digit(OPERAND!, index, 0)]));
		const both = places.flatMap(index => [operand[index]!, index === top ? digits(ACC!, top, value => (value < 0) === (sign > 0)) : accDigits[index]!]);
		return { input: both, actions: moved(sign * power, by, size) };
	})))));
	const addBack = see('add back', seesDigits(accDigits[top]!), [{ input: [operandDigits[0]!, digits(ACC!, top, value => value < 0)], actions: [[0, addMoved(1, 0)]] }]);
	const remainderFrom = lower.map(by => powers.map((power, index) => see(`remainder from ${power} moved by ${by}`, [], [{
		input: [operandDigits[0]!],
		actions: inOrder([...remainderSteps[by]!.slice(index), ...remainderSteps.slice(0, by).toReversed().flat(), addBack]),
	}])));
	/** Compares the first digits that matter, because most of the powers are far too large for most divisors. */
	const remainderAt = lower.map(divisorEnd => lower.map(end => (end < divisorEnd
		? undefined
		: see(`remainder of digit ${end} by ${divisorEnd}`, seesDigits(operandDigits[divisorEnd]!, accDigits[end]!), powers.flatMap(right => powers.map((left): Rule => {
			const near = (register: string, index: number, power: number): number[] => digits(register, index, value => value >= power && value < 2 * power && isDigit(value));
			const input = [near(OPERAND!, divisorEnd, right), near(ACC!, end, left)];
			const by = end - divisorEnd;
			let start = remainderFrom[by]![powers.length - 1]!;
			if (left >= right) {
				start = remainderFrom[by]![powers.indexOf(left / right)]!;
			} else if (by > 0) {
				start = remainderFrom[by - 1]![0]!;
			}
			return { input: divisorEnd === 0 ? input : [operandDigits[0]!, ...input], actions: [[0, start]] };
		}))))));
	/** The digits of a number whose first one that matters is at that index. Below zero the ones before that are 99 instead. */
	const digitsUpTo = (register: string, last: number, isNegative: boolean): number[][] => places.map((index) => {
		if (index === top) {
			return [digit(register, top, isNegative ? -1 : 0)];
		}
		const empty = isNegative ? HUNDRED - 1 : 0;
		return digits(register, index, value => isDigit(value) && (index < last || (index === last ? value !== empty || index === 0 : value === empty)));
	});
	const startRemainder = see('start remainder', seesDigits(...bothDigits), ...[false, true].map(isNegative => lower.flatMap(divisorEnd => lower.map((end): Rule => {
		const [right, left] = [digitsUpTo(OPERAND!, divisorEnd, false), digitsUpTo(ACC!, end, isNegative)];
		let actions: Rule['actions'] = [];
		if (isNegative) {
			actions = [[0, remainderFrom[Math.max(0, end - divisorEnd)]![0]!]];
		} else if (end >= divisorEnd) {
			actions = [[0, remainderAt[divisorEnd]![end]!]];
		}
		return { input: places.flatMap(index => [right[index]!, left[index]!]), actions };
	}))), [{ input: [operandDigits[0]!], actions: [[0, tooLarge]] }]);
	const remainderOfDigits = [expandSmall, see('remainder of digits', seesDigits(operandDigits[0]!), [{ input: [accBig, operandDigits[0]!], actions: [[1, startRemainder], [0, normalize]] }])];
	const clearOperandDigits = see('clear operand digits', seesDigits(...operandDigits), [{ input: [accAny, ...operandDigits], actions: places.map(index => [index + 1, clearDigit]) }]);
	const addToOperand = (by: number): Lookup => once(`operand digit + ${by}`, () => see(`operand digit + ${by}`, operandDigits[0]!, [{ input: [accAny, operandDigits[0]!], actions: [[1, add(by)]] }]));
	const setOperandDigits = (value: number): Lookup[] => [clearOperandDigits, ...[value % 10, value - (value % 10)].filter(part => part > 0).map(part => addToOperand(part))];
	const operandToDigits = see('operand to digits', seesDigits(...operandDigits), [{
		input: [cells([OPERAND!], small(1)), ...operandDigits],
		actions: [
			...places.map((index): [number, Lookup] => [index + 1, clearDigit]),
			[0, see('low operand to digits', seesDigit(OPERAND!, 0), few.slice(1).map((value): Rule => {
				return { input: [cells([OPERAND!], small(1).filter(number => lastTwo(number) === value)), operandDigits[0]!], actions: inOrder(adding(value), 1) };
			}))],
			[0, see('high operand to digits', seesDigit(OPERAND!, 1), range(9, 1).map((value): Rule => {
				return { input: [cells([OPERAND!], small(1).filter(number => Math.floor(number / HUNDRED) === value)), operandDigits[1]!], actions: inOrder(adding(value), 1) };
			}))],
		],
	}]);

	/** What to do to a larger number in the accumulator, if that is possible. */
	const workOnBig = (op: string, value: number): Lookup[] | undefined => {
		if (op === '%') {
			if (value === 1) {
				return setTo(0);
			}
			if (HUNDRED % value === 0) {
				return [see(`larger remainder by ${value}`, seesDigit(ACC!, 0), range(value).map((left): Rule => {
					return { input: [accBig, digits(ACC!, 0, number => isDigit(number) && number % value === left)], actions: inOrder(setTo(left)) };
				}))];
			}
			return divideLarge.has(value) ? [divideLarge.get(value)!, restToAcc] : [...setOperandDigits(value), ...remainderOfDigits];
		}
		if (op === '*' && value === 0) {
			return setTo(0);
		}
		const factors = value > 0 ? factorsOf(value, op === '*' ? baseFactors : divideLarge.keys().toArray()) : undefined;
		if (!factors) {
			return undefined;
		}
		if (op === '*') {
			// the first of two factors can leave a number that fits in one glyph again
			return factors.flatMap((factor, index) => [...(index > 0 ? [expandSmall] : []), timesBase.get(factor)!]);
		}
		return [...factors.map(factor => divideLarge.get(factor)!), normalize];
	};

	// ---- operators --------------------------------------------------------------------------------------------------

	const accTable = (name: string, values: number[], result: (value: number) => number): Lookup => replace(name, values.map(value => [cell(ACC!, value), [cell(ACC!, result(value))]]));
	/** What to do to a small number in the accumulator, and for which numbers that works. */
	interface Work { domain: number[]; calls: Lookup[]; }
	/** Products that fit in one glyph, as long as nothing else has to be done before that gets checked. */
	const products = range(MAX_FACTOR + 1).map((factor): Work => {
		const fits = (value: number, by: number): boolean => value * by >= ACC_FIRST! && value * by <= ACC_LAST!;
		// most factors take one step for each of their primes, because these tables hardly get smaller when the font is compressed
		const parts = factor < 2 ? [factor].filter(part => part === 0) : factorsOf(factor, DIRECT_FACTORS)!;
		return {
			domain: small().filter(value => fits(value, factor)),
			calls: parts.map(part => once(`times ${part}`, () => accTable(`times ${part}`, wide.filter(value => fits(value, part)), value => value * part))),
		};
	});
	const multiplyBy = products.map(({ domain, calls }, factor): Work => {
		if (calls.length === 0) {
			return { domain, calls };
		}
		return { domain: small(), calls: [factor < 3 ? calls[0]! : see(`small times ${factor}`, [], [
			{ input: [cells([ACC!], domain)], actions: inOrder([...calls, promote]) },
			{ input: [accSmall], actions: inOrder([expand, ...workOnBig('*', factor)!]) },
		]), ...(factor === 2 ? [promote] : [])] };
	});
	const divideBy = range(MAX_DIVISOR + 1).map((divisor): Work => {
		return { domain: small(), calls: divisor < 2 ? [] : [accTable(`divided by ${divisor}`, small(), value => Math.floor(value / divisor))] };
	});
	const remainderBy = range(MAX_MODULUS + 1).map((divisor): Work => {
		return { domain: small(), calls: divisor < 1 ? [] : [accTable(`remainder by ${divisor}`, small().filter(value => value < 0 || value >= divisor), value => modulo(value, divisor))] };
	});
	const workWith = (op: string, value: number): Work => {
		const none: Work = { domain: [], calls: [] };
		switch (op) {
			case '*': {
				return multiplyBy[value] ?? none;
			}
			case '//': {
				return divideBy[value] ?? none;
			}
			case '%': {
				return remainderBy[value] ?? { domain: small(0), calls: [] };
			}
			default: {
				return value <= SMALL_LAST! ? { domain: small(), calls: value === 0 ? [] : [...adding(op === '+' ? value : -value), promote] } : none;
			}
		}
	};
	/** Rules that work on whatever is in the accumulator with one number, from any of these glyphs. There are few enough for HarfBuzz to try them one by one. */
	const workOn = (from: GlyphSet, op: string, value: number): Rule[] => {
		const large = workOnBig(op, value) ?? [lose];
		const { domain, calls } = workWith(op, value);
		return [
			{ input: [from, accSmall], actions: inOrder(domain.length > 0 ? calls : [expand, ...large], 1) },
			{ input: [from, accBig], actions: inOrder(large, 1) },
			{ input: [from, accOther], actions: [[1, lose]] },
		];
	};

	/** From an operand to the accumulator, which is after it. */
	const copy = ((): Lookup => {
		const { few: direct, low, high } = byParts(operands, (glyphs, part) => {
			return { input: [glyphs, accAny], actions: inOrder(adding(part), 1) };
		});
		return see('copy to acc', accAny, [
			...direct.map(({ input, actions }): Rule => {
				return { input, actions: [[1, clear], ...actions] };
			}),
			...[...words, 'lost'].map((value): Rule => {
				return { input: [cells(operands, [value]), accAny], actions: inOrder(setTo(value), 1) };
			}),
			...operands.map((operand): Rule => {
				return { input: [cells([operand], ['big']), accAny], actions: [[1, becomeBig], [0, digitsTo(operand, ACC!)]] };
			}),
		], [{ input: [manyIn(operands), accAny], actions: [[1, clear], [0, see('copy low to acc', accAny, low)], [0, see('copy high to acc', accAny, high)]] }]);
	})();
	const everyOperand = everyValue(operands);
	const orLose: Rule = { input: [everyOperand, accAny], actions: [[1, lose]] };
	const sum = (name: string, sign: number, after: Lookup[], domain = accSmall): Lookup => {
		const { few: direct, low, high } = byParts(operands, (glyphs, part) => {
			return { input: [glyphs, accAny], actions: inOrder(adding(sign * part), 1) };
		});
		return see(name, accAny, direct.map(({ input, actions }): Rule => {
			return { input: [input[0]!, domain], actions: [...actions, ...inOrder(after, 1)] };
		}), [
			{ input: [manyIn(operands), domain], actions: [[0, see(`low times ${sign} to acc`, accAny, low)], [0, see(`high times ${sign} to acc`, accAny, high)], ...inOrder(after, 1)] },
			{ input: [smallIn(operands), accBig], actions: [[0, smallSums.get(sign)!], [1, normalize]] },
			...operands.flatMap((operand): Rule[] => {
				const isBig = cells([operand], ['big']);
				const calls: Rule['actions'] = [[0, bigSums.get(sign)!.get(operand)!], [1, normalize]];
				return [{ input: [isBig, accSmall], actions: [[1, expand], ...calls] }, { input: [isBig, accBig], actions: calls }];
			}),
			orLose,
		]);
	};
	const [plus, minus, difference] = [sum('plus', 1, [promote]), sum('minus', -1, [promote]), sum('difference', -1, [])];
	/** Leaves zero if both are the same, whatever they are. Two strings can have the same text, which only the machine can see. */
	const unlike = see('unlike', accAny, words.flatMap((value): Rule[] => {
		const others = strings.includes(value) ? words.filter(word => !strings.includes(word)) : words;
		return [
			{ input: [cells(operands, [value]), cells([ACC!], [value])], actions: inOrder(setTo(0), 1) },
			{ input: [cells(operands, [value]), cells([ACC!], [...small(), ...others, 'big'])], actions: inOrder(setTo(1), 1) },
		];
	}), [
		{ input: [cells(operands, strings), cells([ACC!], strings)], actions: inOrder([lose], 1) },
		{ input: [everyOperand, cells([ACC!], words)], actions: inOrder(setTo(1), 1) },
		{ input: [everyOperand, accAny], actions: [[0, difference]] },
	]);

	const rawSum = sum('sum', 1, [], cells([ACC!], wide));
	/** Adds a quarter of the square of the accumulator to its digits, rounded down. */
	const squareDigit = (value: number, index: number): number => Math.floor(Math.floor(value * value / 4) / (HUNDRED ** index)) % HUNDRED;
	const addSquareOfSize = range(3).map((index): [number, Lookup] => [0, see(`add digit ${index} of square`, seesDigits(accDigits[index]!), range(HUNDRED).slice(1).map((digit_): Rule => {
		return { input: [cells([ACC!], wide.filter(value => value >= 0 && squareDigit(value, index) === digit_)), accDigits[index]!], actions: inOrder(adding(digit_), 1) };
	}))]);
	const flipSign = accTable('negate', between(ACC_FIRST!, -ACC_FIRST!), value => -value);
	const addSquare = see('add square', seesDigits(...accDigits.slice(0, 3)), [
		{ input: [cells([ACC!], between(0, ACC_LAST!)), ...accDigits.slice(0, 3)], actions: addSquareOfSize },
		{ input: [cells([ACC!], between(ACC_FIRST!, -1)), ...accDigits.slice(0, 3)], actions: [[0, flipSign], ...addSquareOfSize, [0, flipSign]] },
	]);
	const startProduct = onDigits('start product', clearDigit, [addSquare]);
	/** x * y is the difference between a quarter of the squares of x + y and x - y. */
	const product: Rule['actions'] = [[0, difference], [1, startProduct], [1, negateDigits], [0, rawSum], [0, rawSum], [1, addSquare], [1, becomeBig], [1, normalize]];
	const roots = small().filter(value => value * value <= ACC_LAST!);
	/** Squares are quarters of the square of twice as much. */
	const square = see('square', [], [
		{ input: [cells([ACC!], roots)], actions: [[0, accTable('squared', roots, value => value * value)], [0, promote]] },
		{ input: [accSmall], actions: inOrder([accTable('doubled', small(), value => 2 * value), startProduct, becomeBig, normalize]) },
		{ input: [accBig], actions: inOrder([sizeTo(FACTOR), digitsBack(ACC!, OPERAND!, accAny), clearDigits, multiply, becomeBig, normalize]) },
		{ input: [accAny], actions: [[0, lose]] },
	]);
	const factors = range(MAX_FACTOR + 1);
	const times = see('times', accAny, factors.flatMap(factor => workOn(cells(operands, [factor]), '*', factor)), [
		// the other way around if only the accumulator is small enough
		...factors.flatMap((factor): Rule[] => [
			{ input: [smallIn(operands), cells([ACC!], [factor])], actions: [[0, copy], ...inOrder(workWith('*', factor).calls, 1)] },
			{ input: [cells(operands, ['big']), cells([ACC!], [factor])], actions: [[0, copy], ...inOrder(workOnBig('*', factor)!, 1)] },
		]),
		{ input: [smallIn(operands), accSmall], actions: product },
		{ input: [cells(operands, [...small(), 'big']), accNumber], actions: [...inOrder([expandSmall, sizeTo(FACTOR)], 1), [0, copy], ...inOrder([expandSmall, sizeTo(OPERAND!), ...multiplyLarge], 1)] },
		orLose,
	]);
	const quotient = see('divided by', accAny, range(MAX_DIVISOR, 1).flatMap(divisor => workOn(cells(operands, [divisor]), '//', divisor)), [orLose]);
	const takeAway = see('take away', accAny, [{ input: [smallIn(operands), cells([ACC!], range(SMALL_LAST! + 1))], actions: [[0, difference]] }]);
	const putBack = see('put back what is below zero', accAny, [{ input: [smallIn(operands), cells([ACC!], wide.filter(value => value < 0))], actions: [[0, rawSum]] }]);
	const remainder = see('remainder by', accAny, range(MAX_MODULUS, 1).flatMap(divisor => workOn(cells(operands, [divisor]), '%', divisor)), [
		{ input: [cells(operands, small(MAX_MODULUS + 1)), cells([ACC!], range(MAX_MODULUS + 1))], actions: [] },
		{ input: [cells(operands, small(MAX_MODULUS + 1)), accSmall], actions: inOrder([...range(Math.floor(SMALL_LAST! / MAX_MODULUS)).map(() => takeAway), putBack]) },
		{ input: [cells([OPERAND!], small(1)), accBig], actions: [[0, operandToDigits], ...inOrder(remainderOfDigits, 1)] },
		{ input: [cells([OPERAND!], ['big']), accNumber], actions: inOrder(remainderOfDigits, 1) },
		orLose,
	]);
	const operations: Record<string, Lookup> = { '+': plus, '-': minus, '*': times, '//': quotient, '%': remainder };
	const negateAcc = see('negate acc', [], [
		{ input: [accSmall], actions: [[0, flipSign], [0, promote]] },
		{ input: [accBig], actions: [[0, negateDigits], [0, normalize]] },
	]);

	return {
		words,
		others,
		operands,
		registers,
		withDigits,
		idle,
		idleOperand,
		idleStack,
		idleItems,
		holes,
		spares,
		cell,
		cells,
		small,
		wholeOf,
		accAny,
		accSmall,
		accBig,
		accOther,
		digit,
		digits,
		allDigits,
		accDigits,
		seesDigits,
		isTopDigit,
		places,
		top,
		rests,
		digitWall,
		add,
		adding,
		clear,
		becomeBig,
		setTo,
		lose,
		byParts,
		many,
		manyIn,
		normalize,
		promote,
		negateDigits,
		digitsTo,
		digitsBack,
		products,
		workOn,
		workWith,
		addToLarge,
		seesLarge,
		expandSmall,
		clearDigits,
		copyFromAcc: (register: string) => digitsBack(ACC!, register, accAny),
		copy,
		difference,
		unlike,
		operations,
		negateAcc,
		square,
		count,
	};
}
