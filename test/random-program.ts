/**
 * Writes random programs that finish and stay inside what the font supports. Every variable is kept under a bound, so
 * that no sum or product gets past the largest number the font can hold.
 */
type Random = () => number;

interface Expression {
	text: string;
	/** The largest the value can be, ignoring its sign. */
	max: number;
	/** Whether something is multiplied outside any parentheses, where the operators around it could change what. */
	isBareProduct?: boolean;
}

const ALL_NAMES = ['a', 'b', 'n1', 'sum', 'x_y'];
const LOOP_NAMES = ['i', 'j', 'k'];
const ARRAY_NAMES = ['t', 'u'];
const STRING_NAMES = ['s', 'r'];
const WORDS = ['moon', 'a', '', 'b', 'ab', '-1', '10', 'x y', 'B', 'moo'];
/** The font has room for 30 strings in a program, and some of those are used elsewhere. */
const WORDS_MAX = 18;
/** Strings only grow while they are shorter than this, so that loops do not run out of fuel. */
const LENGTH_MAX = 12;
/** Two arrays that start with 3 items can both grow to this without running out of room. */
const ITEMS_MAX = 6;
/** The recursion this allows is well inside what the font can do. */
const FIRST_ARGUMENT_MAX = 4;
const VARIABLE_MAX = 999;
const NUMBER_MAX = 49_999_999;

/** A small seeded generator (mulberry32), so a failure can be run again. */
function seeded(seed: number): Random {
	let state = seed;
	return () => {
		state = Math.imul(state + 0x6D_2B_79_F5, 1);
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed);
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
	};
}

/**
 * With `hasFunction` it defines and calls `f`, and has fewer variables, because names in the function must not be used
 * outside it: the font does not give them a scope of their own. `hasArrays` and `hasStrings` leave out variables too, to
 * stay under the limit on names. `hasStrings` also uses the library, and lets `f` return two values.
 */
export function randomProgram(seed: number, { hasFunction = false, hasArrays = false, hasStrings = false } = {}): string {
	const random = seeded(seed);
	const below = (count: number): number => Math.floor(random() * count);
	const pick = <T>(items: readonly T[]): T => items[below(items.length)]!;
	const chance = (odds: number): boolean => random() < odds;
	const repeat = <T>(count: number, make: () => T): T[] => Array.from({ length: count }, make);
	const loopNames: string[] = [];
	let variables = ALL_NAMES;
	if (hasArrays || hasStrings) {
		variables = ALL_NAMES.slice(0, 2);
	} else if (hasFunction) {
		variables = ALL_NAMES.slice(0, 3);
	}
	let arrays: string[] = [];
	if (hasArrays) {
		arrays = hasFunction ? ARRAY_NAMES.slice(0, 1) : ARRAY_NAMES;
	}
	let names = variables;
	/** A function that prints cannot be used as a value. */
	let canCall = false;
	let words = 0;

	/** A string that can go anywhere, also next to `..`. */
	function textAtom(): string {
		const roll = random();
		if (roll < 0.45 && words < WORDS_MAX) {
			words++;
			return `"${pick(WORDS)}"`;
		}
		if (roll < 0.8) {
			return pick(STRING_NAMES);
		}
		// eslint-disable-next-line @typescript-eslint/no-use-before-define -- strings are made of numbers, which can be lengths
		const value = pick([() => number(1).text, () => `${number(0).text} < 9`, () => 'nil', () => pick(STRING_NAMES)])();
		return `${pick(['tostring', 'type'])}(${value})`;
	}

	function text(): string {
		if (chance(0.5)) {
			return textAtom();
		}
		// eslint-disable-next-line @typescript-eslint/no-use-before-define -- numbers can be joined too
		const parts = [textAtom(), chance(0.4) ? atom().text : textAtom(), ...(chance(0.3) ? [textAtom()] : [])];
		return `(${parts.join(' .. ')})`;
	}

	/** A number from a string or from a function of the library. */
	function libraryNumber(): Expression {
		// eslint-disable-next-line @typescript-eslint/no-use-before-define -- arguments can be numbers of any kind
		const values = repeat(1 + below(3), () => number(0));
		const largest = Math.max(...values.map(({ max }) => max));
		return pick([
			() => {
				return { text: `#${text()}`, max: VARIABLE_MAX };
			},
			() => {
				return { text: `math.abs(${values[0]!.text})`, max: values[0]!.max };
			},
			() => {
				return { text: `((${text()}):byte(${below(LENGTH_MAX + 1)}) or 0)`, max: VARIABLE_MAX };
			},
			() => {
				return { text: `math.${pick(['max', 'min'])}(${values.map(value => value.text).join(', ')})`, max: Math.max(largest, VARIABLE_MAX) };
			},
		])();
	}

	function call(): string {
		const first = chance(0.5) ? String(below(FIRST_ARGUMENT_MAX)) : `${pick(names)} % ${FIRST_ARGUMENT_MAX}`;
		// eslint-disable-next-line @typescript-eslint/no-use-before-define -- arguments can be calls
		const { text, max } = number(1);
		return `f(${first}, ${max > VARIABLE_MAX ? `(${text}) % 997` : text})`;
	}

	/** An item that is always there, because no array is ever empty. */
	function item(depth: number): string {
		const array = pick(arrays);
		if (chance(0.3)) {
			return `${array}[${pick(['1', `#${array}`])}]`;
		}
		// eslint-disable-next-line @typescript-eslint/no-use-before-define -- an index can have items in it
		return `${array}[(${number(depth).text}) % #${array} + 1]`;
	}

	function atom(): Expression {
		if (hasStrings && chance(0.2)) {
			return libraryNumber();
		}
		if (hasArrays && chance(0.4)) {
			return { text: chance(0.25) ? `#${pick(arrays)}` : item(0), max: VARIABLE_MAX };
		}
		if (canCall && chance(0.25)) {
			return { text: call(), max: VARIABLE_MAX };
		}
		if (chance(0.5)) {
			return { text: pick([...names, ...loopNames]), max: VARIABLE_MAX };
		}
		const max = pick([3, 10, 100, 1000]);
		// the font has shortcuts for powers of ten
		return { text: String(chance(0.2) ? max : below(max)), max };
	}

	function number(depth: number): Expression {
		if (depth === 0 || chance(0.25)) {
			return atom();
		}
		if (chance(0.1)) {
			const { text, max } = number(depth - 1);
			// two minus signs in a row would start a comment
			return { text: `-(${text})`, max };
		}
		const left = number(depth - 1);
		const right = number(depth - 1);
		let operator = pick(['+', '-', '*', '//', '%']);
		if (operator === '*' && left.max * right.max > NUMBER_MAX) {
			operator = '-';
		}
		const max = operator === '*' ? left.max * right.max : left.max + right.max;
		const isSum = operator === '+' || operator === '-';
		const operands = [left, right].map(operand => (operand.isBareProduct && !isSum ? `(${operand.text})` : operand.text));
		const text = operands.join(` ${operator} `);
		if (chance(0.6)) {
			return { text: `(${text})`, max };
		}
		return { text, max, isBareProduct: operator === '*' || (isSum && Boolean(left.isBareProduct || right.isBareProduct)) };
	}

	function condition(depth: number): string {
		if (hasStrings && chance(0.35)) {
			return `${text()} ${pick(['<', '>', '<=', '>=', '==', '~='])} ${text()}`;
		}
		const roll = random();
		if (depth > 0 && roll < 0.3) {
			return `${condition(depth - 1)} ${pick(['and', 'or'])} ${condition(depth - 1)}`;
		}
		if (depth > 0 && roll < 0.4) {
			return `not (${condition(depth - 1)})`;
		}
		if (roll < 0.45) {
			return pick(['true', 'false', 'nil']);
		}
		return `${number(1).text} ${pick(['<', '>', '<=', '>=', '==', '~='])} ${number(1).text}`;
	}

	/** An expression that keeps a variable under its bound. */
	function bounded(): string {
		const { text, max } = number(2);
		return max > VARIABLE_MAX ? `(${text}) % ${1 + below(VARIABLE_MAX)}` : text;
	}

	function printed(): string {
		if (hasStrings && chance(0.4)) {
			return text();
		}
		const roll = random();
		if (roll < 0.6) {
			return number(2).text;
		}
		if (roll < 0.75) {
			return condition(1);
		}
		if (roll < 0.9) {
			return pick(['"hi"', '\'it"s\'', '""', '"a, b"']);
		}
		return `"v=" .. ${atom().text} .. '.'`;
	}

	function block(depth: number, isInLoop: boolean): string {
		// eslint-disable-next-line @typescript-eslint/no-use-before-define -- statements and blocks contain each other
		return repeat(1 + below(3), () => statement(depth, isInLoop)).join(chance(0.2) ? '; ' : ' ');
	}

	function ifStatement(depth: number, isInLoop: boolean): string {
		const parts = [`if ${condition(1)} then ${block(depth - 1, isInLoop)}`];
		if (chance(0.4)) {
			parts.push(`elseif ${condition(1)} then ${block(depth - 1, isInLoop)}`);
		}
		if (chance(0.5)) {
			parts.push(`else ${block(depth - 1, isInLoop)}`);
		}
		return [...parts, 'end'].join(' ');
	}

	function forStatement(depth: number): string {
		const name = LOOP_NAMES[loopNames.length]!;
		const range = pick([
			`1, ${1 + below(5)}`,
			`${below(9)}, ${below(9)}`,
			`${below(9)}, ${-below(9)}, -${1 + below(4)}`,
			`-3, 6, ${1 + below(4)}`,
		]);
		loopNames.push(name);
		const body = block(depth - 1, true);
		loopNames.pop();
		return `for ${name} = ${range} do ${body} end`;
	}

	/** Loops over an array, sometimes the same way as a loop around it, and sometimes adding to it on the way. */
	function eachStatement(depth: number): string {
		const array = pick(arrays);
		const value = `v${loopNames.length}`;
		const outer = loopNames.length;
		const index = chance(0.5) ? '_' : LOOP_NAMES[outer]!;
		loopNames.push(value);
		if (index !== '_') {
			loopNames.push(index);
		}
		const body = block(depth - 1, true);
		loopNames.length = outer;
		const grow = chance(0.3) ? `if #${array} < ${ITEMS_MAX} then table.insert(${array}, ${value}) end ` : '';
		return `for ${index}, ${value} in ipairs(${array}) do ${grow}${body} end`;
	}

	/** Uses an item whose index is a variable, or a sum with one, because the font has shortcuts for those. */
	function shortIndexStatement(array: string): string {
		const variable = pick(names);
		const offset = pick([-1, 0, 1]);
		const target = `${array}[${variable}${['-1', '', ' + 1'][offset + 1]!}]`;
		const use = pick([
			`${target} = ${bounded()}`,
			`${target} = -${target}`,
			`${target}, ${item(0)} = ${item(0)}, ${target}`,
			`${item(0)}, ${target} = ${target}, ${item(0)}`,
			`print(${target}, ${target} - 1, #${array} * ${target})`,
		]);
		return `${variable} = (${number(1).text}) % #${array} + ${1 - offset} ${use}`;
	}

	function arrayStatement(depth: number, isInLoop: boolean): string {
		if (depth > 0 && chance(0.25)) {
			return eachStatement(depth);
		}
		const array = pick(arrays);
		if (chance(0.35)) {
			return shortIndexStatement(array);
		}
		const roll = random();
		if (roll < 0.35) {
			return `${item(1)} = ${bounded()}`;
		}
		if (roll < 0.55) {
			return `if #${array} < ${ITEMS_MAX} then ${chance(0.5) ? `table.insert(${array}, (${bounded()}))` : `${array}[#${array} + 1] = ${bounded()}`} end`;
		}
		if (roll < 0.7) {
			return `if #${array} > 1 then ${hasStrings ? `print(table.remove(${array}))` : `${array}[#${array}] = nil`} end`;
		}
		if (roll < 0.85) {
			return `${item(1)}, ${item(0)} = ${chance(0.5) ? item(0) : bounded()}, ${item(1)}`;
		}
		if (roll < 0.9 && !isInLoop) {
			return `${array} = {${repeat(1 + below(3), bounded).join(', ')}}`;
		}
		if (roll < 0.95) {
			return `${pick(arrays)} = ${pick(arrays)}`;
		}
		return `print(${pick(arrays)} == ${pick(arrays)}, ${array}[#${array} + 1], #{${bounded()}, 2} + 1)`;
	}

	function stringStatement(): string {
		const name = pick(STRING_NAMES);
		return pick([
			() => `${name} = ${text()}${chance(0.3) ? ` if #${name} > ${2 * LENGTH_MAX} then ${name} = "" end` : ''}`,
			() => `if #${name} < ${LENGTH_MAX} then ${name} = ${name} .. ${textAtom()} end`,
			() => `if #${name} < ${LENGTH_MAX} then ${name} = ${textAtom()} .. ${name} end`,
			() => `s, r = r, ${text()}`,
			() => `print(${pick(['s, r', 's == r, s < r', '#s, r', 's .. r', 's .. "!", r'])})`,
		])();
	}

	/** Changes a variable by a little, or makes it smaller, because the font does that without fetching it first. */
	function shortStatement(): string {
		const [first, second] = [pick(names), pick(names)];
		return pick([
			`${first} = ${first} ${pick(['+', '-'])} ${below(12)}`,
			`${first} = ${first} ${pick(['//', '%'])} ${1 + below(12)}`,
			`${first} = ${first} % ${VARIABLE_MAX} - ${second} % ${VARIABLE_MAX}`,
			`if ${first} % 2 == 0 then ${first} = ${first} // 2 else ${first} = 3 * ${first} + 1 ${first} = ${first} % ${VARIABLE_MAX} end`,
			`if ${first} ${pick(['<', '>', '==', '~='])} ${second} then ${first} = ${second} end`,
		]);
	}

	function statement(depth: number, isInLoop: boolean): string {
		if (chance(0.15)) {
			return shortStatement();
		}
		if (hasStrings && chance(0.3)) {
			return stringStatement();
		}
		if (hasStrings && canCall && chance(0.15)) {
			return `${pick(['a, b', 'b, a', 'a'])} = ${call()}`;
		}
		if (hasArrays && chance(0.35)) {
			return arrayStatement(depth, isInLoop);
		}
		const roll = random();
		if (depth > 0 && roll < 0.2) {
			return ifStatement(depth, isInLoop);
		}
		if (depth > 0 && roll < 0.35) {
			return forStatement(depth);
		}
		if (depth > 0 && roll < 0.42) {
			// counts down a variable of its own, so nothing in the body can keep the loop going
			const counter = `w${loopNames.length}`;
			// right after another loop is where it is easiest to get wrong
			const between = chance(0.3) ? 'for z=1,2 do end ' : '';
			const setup = `${counter} = ${1 + below(4)} ${hasFunction ? between : ''}`;
			const body = `${counter} = ${counter} - 1 ${block(0, true)}`;
			if (chance(0.5)) {
				return `${setup}repeat ${body} until ${counter} < 1${chance(0.3) ? ` or ${condition(0)}` : ''}`;
			}
			return `${setup}while ${counter} > 0 do ${body} end`;
		}
		if (isInLoop && roll < 0.47) {
			return `if ${condition(0)} then break end`;
		}
		if (roll < 0.6) {
			const [first, second] = [pick(names), pick(names)];
			if (first !== second) {
				return `${first}, ${second} = ${bounded()}, ${bounded()}`;
			}
		}
		if (roll < 0.75) {
			return `${pick(names)} = ${bounded()}`;
		}
		if (roll < 0.78) {
			return pick(['print "s"', '--[[ print(1) ]]', 'print(--[[ x ]] 2)']);
		}
		if (hasStrings && chance(0.25)) {
			return `io.write(${text()}, ${number(1).text}${pick(['', ' .. " "'])})`;
		}
		return `print(${repeat(1 + below(3), printed).join(', ')})`;
	}

	/** A function of `p` and `q`, and whether it returns something. */
	function functionDefinition(): { text: string; hasValue: boolean; } {
		if (chance(0.2)) {
			// the font turns these into loops
			const last = pick(['p + f(p - 1)', 'f(p - 1) + p', 'p * f(p - 1)', 'f(p - 1)']);
			return { text: `local function f(p) if p < 1 then return ${below(9)}${pick(['', ', 2'])} end return ${last} end`, hasValue: true };
		}
		names = ['p', 'q'];
		const returned = (): string => `return ${bounded()}${hasStrings ? `, ${bounded()}` : ''}`;
		const kinds = [
			() => {
				return { text: returned(), hasValue: true };
			},
			() => {
				return { text: `if ${condition(1)} then ${returned()} end ${returned()}`, hasValue: true };
			},
			() => {
				return { text: `for k = 1, ${1 + below(3)} do if ${condition(1)} then ${returned()} end q = ${bounded()} end ${returned()}`, hasValue: true };
			},
			() => {
				return { text: `if p < 1 then ${returned()} end return (f(p - 1, ${bounded()}) ${pick(['+', '-'])} ${bounded()}) % 997`, hasValue: true };
			},
			() => {
				return { text: `return p < 1 and ${below(100)} or (${atom().text} + f(p - 1, ${atom().text})) % 991`, hasValue: true };
			},
			() => {
				return { text: `if p < 1 then return end f(p - 1, ${bounded()}) print(p, ${printed()})`, hasValue: false };
			},
		];
		const { text: body, hasValue } = pick(kinds)();
		names = variables;
		return { text: `local function f(p, q) ${body} end`, hasValue };
	}

	const declareArrays = arrays.map(name => `local ${name} = {${repeat(3, () => String(below(1000))).join(', ')}}`);
	const declareStrings = hasStrings ? ['local s, r = "moon", ""'] : [];
	const printStrings = hasStrings ? ['print(s, r)'] : [];
	const printArrays = arrays.map((name, index) => (index === 0 ? `for i = 1, #${name} do print(${name}[i]) end` : `for i, v in ipairs(${name}) do print(i, v) end`));
	if (hasFunction) {
		const { text: definition, hasValue } = functionDefinition();
		canCall = hasValue;
		return [
			...declareArrays,
			...declareStrings,
			definition,
			`local ${variables.join(', ')} = ${variables.map(() => String(below(1000))).join(', ')}`,
			...repeat(2 + below(2), () => (chance(0.3) ? call() : statement(1, false))),
			// a call right after a value would be read as calling that value
		].join('; ').concat(...[...printArrays, ...printStrings].map(last => `; ${last}`), `; print(${names.join(', ')})`);
	}
	if (hasArrays) {
		return [
			`local a, b = ${below(1000)}, ${below(1000)}`,
			...declareArrays,
			...declareStrings,
			...repeat(2 + below(3), () => statement(2, false)),
			...printArrays,
			...printStrings,
			'print(a, b)',
		].join(' ');
	}

	if (hasStrings) {
		return [
			`local a, b = ${below(1000)}, ${below(1000)}`,
			...declareStrings,
			...repeat(2 + below(3), () => statement(2, false)),
			...printStrings,
			'print(a, b)',
		].join(' ');
	}
	return [
		`local a, b, n1 = ${repeat(3, () => String(below(1000))).join(', ')}`,
		`local sum, x_y = ${repeat(2, () => String(below(20))).join(', ')}`,
		...repeat(2 + below(3), () => statement(2, false)),
		`print(${names.join(', ')})`,
	].join(' ');
}

/** Writes random programs that mostly use what the font's fast tier runs, although some do things that make it give up. */
export function simpleProgram(seed: number): string {
	const random = seeded(seed);
	const below = (count: number): number => Math.floor(random() * count);
	const pick = <T>(items: readonly T[]): T => items[below(items.length)]!;
	const chance = (odds: number): boolean => random() < odds;
	const repeat = <T>(count: number, make: () => T): T[] => Array.from({ length: count }, make);
	const hasFunction = chance(0.3);
	const hasArray = !hasFunction && chance(0.4);
	const names = ['a', 'b'];
	const loopNames: string[] = [];
	const literal = (): string => String(below(pick([3, 10, 21, 100, 1000, 100000])));
	const name = (): string => pick([...names, ...loopNames]);
	const comparison = (): string => pick(['<', '>', '<=', '>=', '==', '~=']);

	const step = (): string => pick([
		() => `${pick(['+', '-'])} ${below(100)}`,
		() => `${pick(['+', '-', '*'])} ${name()}`,
		() => `* ${below(21)}`,
		() => `// ${below(11)}`,
		() => `% ${below(21)}`,
		() => `${pick(['//', '%'])} ${name()}`,
	])();

	const value = (): string => pick([
		literal,
		name,
		() => `${name()} ${step()}`,
		() => `${name()} ${step()}`,
		() => `${below(12)} * ${name()} ${pick(['+', '-'])} ${below(12)}`,
	])();

	const test = (): string => pick([
		() => `${name()} ${comparison()} ${pick([below(12), below(100), 100, 1000])}`,
		() => `${name()} ${comparison()} ${name()}`,
		() => `${name()} % ${1 + below(20)} ${pick(['==', '~='])} ${below(4)}`,
		() => `${name()} % ${name()} == 0`,
		name,
	])();

	function block(depth: number): string {
		// eslint-disable-next-line @typescript-eslint/no-use-before-define -- statements and blocks contain each other
		return repeat(1 + below(3), () => statement(depth)).join(' ');
	}

	function ifStatement(depth: number): string {
		const parts = [`if ${test()} then ${block(depth - 1)}`];
		if (chance(0.4)) {
			parts.push(`elseif ${test()} then ${block(depth - 1)}`);
		}
		if (chance(0.5)) {
			parts.push(`else ${block(depth - 1)}`);
		}
		return [...parts, 'end'].join(' ');
	}

	function loop(depth: number): string {
		const counter = LOOP_NAMES[loopNames.length]!;
		const limit = pick([String(below(9)), String(below(9)), `${name()} % 7`, name()]);
		const isWhile = chance(0.3);
		loopNames.push(counter);
		const leave = chance(0.3) ? ` if ${test()} then ${chance(0.5) ? `${pick(names)} = ${literal()} ` : ''}break end` : '';
		const body = `${block(depth - 1)}${leave}`;
		loopNames.pop();
		if (isWhile) {
			return `${counter} = ${below(5)} while ${counter} < ${5 + below(5)} do ${counter} = ${counter} + 1 ${body} end`;
		}
		return `for ${counter} = ${below(3)}, ${limit} do ${body} end`;
	}

	const arrayStatement = (): string => pick([
		'for x = 1, #t do print(t[x]) end',
		'for x = 1, #t do for y = 1, #t - x do if t[y] > t[y+1] then t[y], t[y+1] = t[y+1], t[y] end end end',
		`a = ${1 + below(6)} print(t[a], #t)`,
		`for x = 2, #t do if t[x-1] ${pick(['<', '>', '<=', '>='])} t[x] then t[x-1], t[x] = t[x], t[x-1] end end`,
		'b = 0 for x = 1, #t do a = t[x] b = b + a end print(b)',
	]);

	const shortStatement = (): string => pick([
		() => `${pick(names)} = ${value()}`,
		() => `${pick(names)} = ${value()}`,
		() => {
			const changed = pick(names);
			return `${changed} = ${changed} ${pick(['+', '-'])} ${below(12)}`;
		},
		() => 'a, b = b, a + b',
		() => `${pick(names)} = ${pick(['true', 'false', 'nil', '"x"'])}`,
		() => `print(${repeat(1 + below(3), value).join(', ')})`,
		() => `print(${name()})`,
		() => `print("${pick(WORDS)}")`,
	])();

	function statement(depth: number): string {
		const roll = random();
		if (depth > 0 && roll < 0.2) {
			return ifStatement(depth);
		}
		if (depth > 0 && roll < 0.4) {
			return loop(depth);
		}
		if (hasArray && roll < 0.55) {
			return arrayStatement();
		}
		if (hasFunction && roll < 0.55) {
			return pick([`print(f(${value()}))`, `a = f(${below(9)})`, `f(${name()})`]);
		}
		return shortStatement();
	}

	const returned = (): string => pick(['n', `n * ${below(9)}`, `n + ${below(99)}`]);
	const definition = pick([
		`local function f(n) return ${returned()} end`,
		`local function f(n) if n < ${below(5)} then return ${below(9)} end return n ${pick(['*', '+'])} f(n - 1) end`,
		`local function f(n) if n % ${1 + below(5)} == 0 then print(n) return 0 end return ${returned()} end`,
	]);
	return [
		...(hasFunction ? [definition] : []),
		...(hasArray ? [`local t = {${repeat(1 + below(6), literal).join(', ')}}`] : []),
		`local a, b = ${literal()}, ${literal()}`,
		...repeat(1 + below(4), () => statement(2)),
		'print(a, b)',
	].join(' ');
}

/** Writes random programs about what is easiest to get wrong: leaving loops in functions, deep recursion, lists of different lengths, and items that go away. */
export function callingProgram(seed: number): string {
	const random = seeded(seed);
	const below = (count: number): number => Math.floor(random() * count);
	const pick = <T>(items: readonly T[]): T => items[below(items.length)]!;
	const repeat = <T>(count: number, make: () => T): T[] => Array.from({ length: count }, make);
	const comparison = (): string => pick(['<', '>', '<=', '>=', '==', '~=']);
	const small = (): string => String(below(9));
	const value = (names: string[]): string => pick([
		small,
		() => pick(names),
		() => `${pick(names)} ${pick(['+', '-', '*'])} ${pick([small(), ...names])}`,
		() => `${pick(names)} ${pick(['//', '%'])} ${1 + below(12)}`,
	])();
	const test = (names: string[]): string => `${value(names)} ${comparison()} ${pick([small(), ...names])}`;
	const change = (): string => pick([() => `m = ${value(['m', 'n'])} % 100`, () => 'print(m)', () => `if ${test(['m', 'n'])} then break end`, () => `if ${test(['m', 'n'])} then return ${value(['m', 'n'])} end`])();
	const changes = (): string => repeat(1 + below(2), change).join(' ');

	const loop = (): string => pick([
		() => `for i = ${below(3)}, ${pick(['n', String(1 + below(6))])} do if ${test(['i', 'm', 'n'])} then return ${pick(['i', 'm', 'i + n', ''])} end ${changes()} end`,
		() => `for i = 1, ${1 + below(4)} do for j = 1, 3 do if i * j ${comparison()} n then ${pick(['return i * 10 + j', 'break'])} end ${changes()} end end`,
		() => `local i = 0 while i < ${1 + below(6)} do i = i + 1 ${changes()} end`,
		() => `local i = 0 repeat i = i + 1 ${changes()} until i > ${below(6)}`,
	])();
	const last = (): string => pick(['return m', 'return n', 'return n + m', 'print(m)', '']);
	const recursion = (): string => pick([
		`if n < 1 then return m end return ${pick(['n + f(n - 1, m)', 'f(n - 1, m) + n', 'f(n - 1, m + 1)', 'f(n - 1, n) - m', 'f(n // 2, m) + 1'])}`,
		`if n < 1 then return m end m = m + f(n - ${1 + below(3)}, 1) return m`,
		'if n > 0 then f(n - 1, m) print(n, m) end',
	]);
	const isRecursive = random() < 0.4;
	const body = isRecursive ? recursion() : `${loop()} ${last()}`;
	const argument = (): string => (pick(isRecursive ? [small(), 'a % 12', '19', '40'] : [small(), 'a % 12']));
	const call = (): string => `f(${argument()}, ${pick([small(), 'b'])})`;
	const list = (count: number): string => repeat(count, () => value(['a', 'b'])).join(', ');
	const statement = (): string => pick([
		// without parentheses, a call that returns nothing would print nothing, which the font does not support
		() => `print((${call()}))`,
		() => `print(${call()} ${pick(['+', '-', '*'])} 2, ${small()})`,
		call,
		() => `for k = 1, ${1 + below(4)} do print((f(k, b))) end`,
		() => `a = ${pick(['nil', small()])} b = a or ${small()} a = b`,
		() => `a, b, c = ${list(1 + below(4))} print(a, b, c) a, b, c = 1, 2, 3`,
		() => `t[#t] = nil print(#t, t[1], t[3]) t[#t + 1] = ${small()}`,
		() => `t[#t + 1] = ${pick(['nil', small(), 'a'])} t[1] = a print(#t, t[#t])`,
		() => `for k = 1, ${pick([3, 57, 70])} do print("ab") end`,
		() => `for k = 1, 9 do if k ${comparison()} ${small()} then break end t[1] = k end print(t[1])`,
	])();
	return `local t = {${list(1 + below(4)).replaceAll(/[ab]/g, '7')}} local a, b, c = ${list(3).replaceAll(/[ab]/g, '5')} local function f(n, m) ${body} end ${repeat(1 + below(4), statement).join(' ')} print(a, b, c)`;
}

/** Writes random programs about strings that grow, joined values, steps of loops, and what loops only look at once. */
export function printingProgram(seed: number): string {
	const random = seeded(seed);
	const below = (count: number): number => Math.floor(random() * count);
	const pick = <T>(items: readonly T[]): T => items[below(items.length)]!;
	const chance = (odds: number): boolean => random() < odds;
	const repeat = <T>(count: number, make: () => T): T[] => Array.from({ length: count }, make);
	// the fast tier has room for 6 names, so each program only has some of these: a word, a condition, a step, a list or a function
	const extras = new Set(repeat(1 + below(2), () => pick(['w', 'p', 'k', 't', 'f'])));
	const has = <T>(extra: string, items: T[]): T[] => (extras.has(extra) ? items : []);
	const isUnusual = chance(0.35);
	const loopNames: string[] = [];
	const word = (): string => `"${pick(WORDS)}"`;
	const name = (): string => pick(['a', ...has('k', ['k']), ...loopNames]);
	const number = (): string => pick([
		() => String(below(pick([4, 30, 1200]))),
		name,
		name,
		() => `${name()} ${pick(['+', '-', '*'])} ${pick([name(), String(below(9))])}`,
		() => `-${name()}`,
		() => `${name()} ${pick(['//', '%'])} ${1 + below(9)}`,
		...has('t', [() => `t[${1 + below(2)}]`, () => `${pick(['-', ''])}t[${name()} ${pick(['+', '-'])} 1]`]),
	])();
	const test = (): string => pick([
		() => `${name()} ${pick(['<', '>', '<=', '>=', '==', '~='])} ${number()}`,
		() => `not (${name()} ${pick(['<', '=='])} ${below(9)})`,
		() => `${name()} % 2 == 0 ${pick(['and', 'or'])} ${name()} > ${below(9)}`,
		...has('p', [() => 'p', () => 'not p', () => `p ${pick(['==', '~='])} ${pick(['nil', 'true'])}`]),
		...has('w', [() => `w ${pick(['==', '~='])} ${word()}`]),
	])();
	const part = (): string => pick([
		word,
		number,
		() => `(${number()})`,
		() => `tostring(${number()})`,
		...has('w', [() => 'w']),
		...has('p', [() => 'tostring(p)']),
		...has('f', [() => `f(${number()})`]),
	])();
	const joined = (makePart: () => string): string => repeat(1 + below(3), makePart).join(' .. ');
	const printed = (): string => pick([() => 's', () => joined(() => pick([part(), 's'])), number, ...has('p', [() => 'p', () => 'not p'])])();
	function body(depth: number): string {
		// eslint-disable-next-line @typescript-eslint/no-use-before-define -- statements contain each other
		return repeat(1 + below(2), () => statement(depth - 1)).join(' ');
	}
	const loop = (depth: number): string => {
		const counter = LOOP_NAMES[loopNames.length]!;
		const [start, variable] = pick([
			() => [`for ${counter} = ${below(12)}, ${below(12)}, ${pick(['-1', '-2', '2', '3', '5', '7', ...has('k', ['k', 'k', '-k'])])} do`, counter],
			() => [`for ${counter} = ${name()}, ${pick([name(), String(below(40))])}, ${pick(['10', '4', 'a', ...has('k', ['k', 'k'])])} do`, counter],
			() => [`for ${counter} = 1, ${below(5)} do`, counter],
			...has('t', [() => [`for ${chance(0.5) ? '_' : counter}, v${loopNames.length} in ipairs(t) do`, `v${loopNames.length}`]]),
		])() as [string, string];
		loopNames.push(variable);
		const inside = `${body(depth)}${chance(0.2) ? ` if ${test()} then break end` : ''}`;
		loopNames.pop();
		return `${start} ${inside} end`;
	};
	const grow = (): string => `s = s .. ${joined(part)}`;
	const block = (depth: number): string => pick([
		loop,
		loop,
		() => `a = ${1 + below(4)} repeat a = a - 1 ${chance(0.5) ? grow() : `print(${printed()})`} until a < 1${chance(0.3) ? ` or ${test()}` : ''}`,
		() => `if ${test()} then ${body(depth)}${chance(0.5) ? ` else ${body(depth)}` : ''} end`,
	])(depth);
	const usual = [
		grow,
		grow,
		() => `print(${repeat(1 + below(2), printed).join(', ')})`,
		() => String.raw`io.write(${pick([number(), 's', joined(part)])}, "\n")`,
		() => `s = ${word()}`,
		() => `a = ${number()} a = a % 50`,
		() => 'print()',
		...has('w', [() => `w = ${word()}`]),
		...has('p', [() => `p = ${test()}`]),
		...has('f', [() => `f(${number()})`, () => `a = f(${number()}) % 50`]),
	];
	// the fast tier has to notice these, because it does not keep `s` as a string and looks at some values only once
	const unusual = [
		() => `if s ${pick(['==', '~='])} ${word()} then print(1) end`,
		() => 'print(#s)',
		() => 's = "<" .. s',
		() => 's = s .. s',
		...has('w', [() => 'w = s']),
		...has('k', [() => `k = ${1 + below(4)}`]),
		...has('t', [() => `t[${1 + below(2)}] = ${name()} ${pick(['+', '-', '*'])} ${below(9)}`, () => 'if #t < 5 then table.insert(t, 1) end']),
	];
	const statement = (depth: number): string => {
		if (depth > 0 && chance(0.45)) {
			return block(depth);
		}
		return pick(isUnusual ? [...usual, ...unusual] : usual)();
	};
	const definition = pick([
		'return n + 1',
		's = s .. n return n',
		'a = 3 return n',
		'if n < 1 or n > 9 then return 0 end return f(n - 1)',
		...has('t', ['t[1] = n return n']),
		...has('k', ['k = 3 return n']),
	]);
	return [
		`local s = ${word()}`,
		`local a = ${below(20)}`,
		...has('w', [`local w = ${word()}`]),
		...has('p', [`local p = ${pick(['true', 'false', 'nil'])}`]),
		...has('k', [`local k = ${1 + below(4)}`]),
		...has('t', [`local t = {${repeat(2 + below(3), () => String(below(20))).join(', ')}}`]),
		...has('f', [`local function f(n) ${definition} end`]),
		...repeat(2 + below(3), () => statement(2)),
		'print(s, a)',
	].join(' ');
}
