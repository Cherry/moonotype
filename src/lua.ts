/**
 * Lua as glyph substitutions.
 *
 * Shaping a line runs these lookups in order:
 *
 * 1. The lexer puts an invisible token next to each keyword, symbol, digit, name and string.
 * 2. Each distinct name gets a variable.
 * 3. The tokens are gathered at the start of the line, away from the text, and common sequences of them are joined into
 *    one token that does the work of all of them.
 * 4. If the program only needs the common parts of Lua, it runs right there, among the tokens (see fast.ts). A program that
 *    finishes like that skips the next two steps.
 * 5. The machine's memory (see machine.ts) appears in front of the tokens.
 * 6. RUN repeats TICK, which looks at MODE and the current token and does one step.
 * 7. Printed strings, until now a single glyph each, are filled in with the characters from the program.
 * 8. The output is laid out in rows. Then every mark is deleted and the output, invisible until now, appears.
 *
 * If HarfBuzz runs out of budget it stops for good, so nothing can clean up. What shows then is whatever the glyphs draw
 * by themselves: the program, and an error from the glyph at the start of the line that a finished program deletes.
 *
 * HarfBuzz gives each line a budget of operations. Every glyph a lookup looks past or moves past uses some up, so what
 * costs the most is going from HEAD to the program counter and back. That is why the line is arranged like this:
 *
 *     start, output, HEAD, control cells, [columns: S registers], END, cells added on demand, tokens with PC, text
 */
import { buildFast, listFastTokens } from './fast.ts';
import { ROUND_NUMBERS, listInstructions, listItemInstructions } from './fuse.ts';
import { FOUND, Machine } from './machine.ts';

import type { Instruction, ItemInstruction } from './fuse.ts';
import type { ProcRule } from './machine.ts';
import type {
	GlyphSet,
	Lookup,
	Rule,
	Substitution,
} from './otl.ts';

/** Numbers can have this many digits. */
export const DIGITS = 10;
/** Memory only has room for this many at first, and grows when a number needs more. */
const INITIAL_DIGITS = 2;
const VARIABLES = 12;
/** How deep blocks can be nested outside functions. */
const MAIN_DEPTH = 5;
/** Blocks in functions have depths of their own, after those, so a loop there never shares memory with one outside. */
const BLOCK_DEPTH = 9;
const STACK_DEPTH = 32;
const CALL_DEPTH = 16;
const TARGETS = 3;
const STRINGS = 30;
/** All arrays share these items, in blocks. An array starts with one block, and grows into the next if that is still free. */
const ITEMS = 24;
const BLOCK_ITEMS = 6;
const ARRAYS = ITEMS / BLOCK_ITEMS;
/** Every type is taken, so an array is a string with a number that no string has. This is the first digit of those. */
const ARRAY_TENS = String(STRINGS / 10);
/** Room for strings made by `..`, and for how often one can be added to before it has to be copied. HarfBuzz cannot count further than about 60. */
const TEXTS = 50;
const CUTS = 40;
/** The second digit of a joined string is this, and then one more for every ten cuts. */
const JOINED_TENS = 4;
/** The second digit of a string that has already been printed. */
const PRINTED_TENS = '9';
/**
 * HarfBuzz abandons a rule once the lookups it calls have added about 60 glyphs, and each printed character adds one. So
 * running is split into passes that each get a new allowance. Early passes are short because output only gets out of the
 * way between passes. The total keeps an endless loop from freezing the page where the budget is large.
 */
const RUN_PASSES: [passes: number, ticks: number][] = [[48, 16], [48, 64], [16, 1024]];
/** The same allowance limits how much text one pass can fill in. */
const TEXT_PASSES = 64;
/** Spare glyphs to delete whenever memory grows, so that the growth does not count towards that allowance either. */
const SPARES = 96;
const SPARES_USED = 8;
/** Enough for a whole stack. */
const MOST_SPARES_USED = 5;
/** Deep calls and arrays make every column of memory taller, so some of their cells come with more spares. */
const CELLS_PER_SUPPLY = 4;
/** Memory can grow by 8 columns before used spares come back, so this is 8 for each cell. */
const SPARES_SUPPLIED = 32;
/** How many tokens are moved out of the text before going back to the start of the line. */
const GATHERED_PER_TRIP = 8;
/** Output wraps after this many characters. */
export const PAGE_WIDTH = 80;

/** Tabs go to the next multiple of this many characters. */
const TAB_WIDTH = 8;

/** Characters to draw with, in the order that Lua sorts them. To Lua, each of these is several bytes. */
const SHAPES = ['·', '█', '░', '▒', '▓', '■', '◆', '●'];
export const CHARACTERS = [...Array.from({ length: 95 }, (_, index) => String.fromCodePoint(32 + index)), ...SHAPES];
/** What a backslash and the character after it stand for. */
const ESCAPES: Record<string, string> = { 'n': '\n', 't': '\t', '"': '"', '\'': '\'', '\\': '\\' };
/** Everything that can be in a string, in the order that Lua sorts it. */
const TEXT_CHARACTERS = ['\t', '\n', ...CHARACTERS];
/** Copies of the visible characters that look the same apart from colour. `block` is for comments that can end before the line does. */
export const VARIANTS = ['identifier', 'keyword', 'double', 'single', 'comment', 'block', 'output', 'error'] as const;
export type Variant = typeof VARIANTS[number];

const PRECEDENCE: Record<string, number> = {
	'or': 1,
	'and': 2,
	'<': 3,
	'>': 3,
	'<=': 3,
	'>=': 3,
	'~=': 3,
	'==': 3,
	'..': 4,
	'+': 5,
	'-': 5,
	'*': 6,
	'//': 6,
	'%': 6,
	'neg': 7,
	'not': 7,
	'#': 7,
};
const UNARY = new Set(['neg', 'not', '#']);
const BINARY = Object.keys(PRECEDENCE).filter(op => !UNARY.has(op));
const COMPARISONS = BINARY.filter(op => PRECEDENCE[op] === 3);
/** `and` and `or` when the left side has already decided, so that function calls on the right side do not run. */
const DECIDED = ['and decided', 'or decided'];
/** On the stack while the arguments of a call are evaluated: which function it is, and then which argument. */
const CALLS = Array.from({ length: VARIABLES }, (_, index) => `call${index}`);
const LATER_ARGUMENTS = ['argument 2', 'argument 3'];
const ARGUMENTS = [...CALLS, ...LATER_ARGUMENTS];
/** On the stack inside `{}`, inside an index, and while the value for an item is evaluated. Each says which array it is for. */
const [BUILDING, READING, FINDING, WRITING] = ['build', 'read', 'find', 'write'].map(name => Array.from({ length: ARRAYS }, (_, array) => `${name}${array}`)) as [string[], string[], string[], string[]];
/** On the stack below a call, with a value of an assignment that the function could overwrite. */
const KEPT = ['kept0', 'kept1'];
/** On the stack while the first argument of `math.max` or `math.min` is evaluated, and after that. */
const FIRST_OF = ['first of max', 'first of min'];
const EXTREMES = ['max', 'min'];
/** Functions of Lua that take one value, by the token that calls them. */
const FUNCTIONS: Record<string, string> = { 'math.abs(': 'abs', 'table.remove(': 'remove', 'tostring(': 'tostring', 'type(': 'type' };
const EXTREME_FUNCTIONS: Record<string, string> = { 'math.max(': 'first of max', 'math.min(': 'first of min' };
const OPERATORS = ['none', '(', ...Object.keys(PRECEDENCE), 'byte', ...DECIDED, ...ARGUMENTS, ...KEPT, ...FIRST_OF, ...EXTREMES, ...Object.values(FUNCTIONS), ...BUILDING, ...READING, ...FINDING, ...WRITING];
/** Operators that can skip the stack when a single value follows them. */
const DIRECT = BINARY.filter(op => op !== '..');
/** The ones that are joined with that value into one token. */
const JOINED = DIRECT.filter(op => op !== 'and' && op !== 'or');

/** Errors inside expressions are values, so `x ~= 0 and 1 // x` can throw one away. */
const VALUE_ERRORS: Record<string, string> = {
	arithmetic: 'arithmetic on a non-number',
	comparison: 'cannot compare these values',
	division: 'attempt to divide by zero',
};
export const ERRORS: Record<string, string> = {
	...VALUE_ERRORS,
	syntax: 'syntax error',
	unsupported: 'unsupported syntax',
	blocks: 'blocks do not match up',
	deep: 'stack overflow',
	call: 'attempt to call a nil value',
	calls: 'cannot call a function here',
	arguments: 'too many arguments',
	values: 'too many values',
	reentry: 'a loop cannot run inside itself',
	variables: 'too many variables',
	concat: '.. only joins strings and numbers',
	compared: 'cannot compare what print is joining',
	texts: 'no room left for strings',
	range: 'number too big',
	index: 'this only works on an array',
	length: 'this only works on a string or an array',
	text: 'this only works on a string',
	written: 'io.write only takes strings and numbers',
	gap: 'arrays cannot have gaps',
	full: 'no room left for arrays',
	array: 'cannot print an array',
	loop: '\'for\' needs numbers and a non-zero step',
	steps: 'too many steps',
};
/** Shown by HarfBuzz giving up, so it is drawn by a glyph instead of printed. */
export const OUT_OF_FUEL = 'out of fuel';
/** At most ten types, so that a type can live in the same kind of cell as a digit. `int` and `neg` are the two signs. */
const TYPES = ['nil', 'int', 'neg', 'false', 'true', 'str', ...Object.keys(VALUE_ERRORS)];
const FALSY = ['nil', 'false'];

const BLOCK_OPENERS = ['if', 'while', 'for', 'do', 'repeat'];
const BLOCK_CLOSERS = ['end', 'until'];
const NESTED_WORDS = [...BLOCK_OPENERS, 'else', 'elseif', ...BLOCK_CLOSERS];
const BLOCK_WORDS = [...NESTED_WORDS, 'function'];
/** What `do` and `end` become when they belong to a loop. */
const LOOP_DOS = new Set(['whiledo', 'fordo']);
const LOOP_ENDS = ['endwhile', 'endfor'];
const PLAIN_WORDS = ['local', 'then', 'true', 'false', 'nil', 'and', 'or', 'not', 'print(', 'print', 'break', 'return', 'in', 'ipairs(', 'table.insert(', 'io.write(', ':byte(', ...Object.keys(FUNCTIONS), ...Object.keys(EXTREME_FUNCTIONS)];
/** Arrays have no other keys, and Lua does not say which order `pairs` goes in. */
const ALIASES: Record<string, string> = { 'pairs(': 'ipairs(' };
const UNNESTED_WORDS = [...PLAIN_WORDS, ...Object.keys(ALIASES)];
const UNSUPPORTED_WORDS = ['goto'];
const SYMBOLS = ['==', '~=', '<=', '>=', '//', '..', '<', '>', '=', '+', '-', '*', '%', '(', ')', ',', ';', '{', '}', '[', ']', '#'];
const ALPHANUMERIC = CHARACTERS.filter(char => /\w/.test(char));

/** Names with high numbers are rare: most programs have few variables, small literals and shallow blocks. */
export function rarity(name: string): number {
	return (name.match(/\d+/g) ?? []).reduce((product, digits) => product * (Number(digits) + 1), 1);
}

const range = (count: number): number[] => Array.from({ length: count }, (_, index) => index);

/** How rarely the program counter gets to each kind of token. The first one that fits counts. */
const KINDS: [kind: RegExp, rarity: number][] = [
	// not a token, but what is usually on the stack: nothing
	[/^none$/, 1],
	// empty blocks have a semicolon in them, and gathering counts on `eof` being common
	[/^(?:;|eof|endwhile|endcount|else\d)/, 1],
	// nobody writes these
	[/^id\d+ := (?:[+-] int0|(?:\*|\/\/|%) int[01])$/, 50],
	[/^test id\d+ % (?:int|id)\d+ == int0$/, 1.1],
	[/^id\d+ := \+ int\d$/, 1.1],
	[/^(?:id\d+|elif\d|[,)]|resume|return|endfunction)$/, 1.3],
	[/^(?:id\d+ := - int\d|items > .*after|swap .*after)$/, 1.4],
	[/^(?:count|call|fordo|print (?:id|str))/, 1.5],
	[/^test id\d+(?: (?:<|>|==|~=) int\d+)?$/, 1.6],
	[/^id\d+ = (?:int\d+|true|false)$/, 1.6],
	[/^(?:id\d+, |id\d+ := (?:.* \+ int|[+-] id|\S+ int))/, 2],
	[/^(?:<|>|<=|>=|==|~=)! /, 5],
	[/^(?:fold|again|int\d+$|\S+! (?:id|int|e)|[+*(-]$|\.\.$)/, 2],
	[/^test id\d+ (?:% int|\S+ (?:int|id)\d+$)/, 2.5],
	[/^(?:id\d+ = id|item|set item|# id|set\d|endfor|repeat|for\d id|retry)/, 3],
];
const OTHER_KINDS = 12;
/** Small numbers are more likely, and so are round ones. */
const LITERALS: Record<number, number> = { 0: 1.2, 1: 1, 2: 1.2, 3: 1.6, 5: 1.8, 10: 1.7, 15: 2 };
/** How likely programs are to need a token soon, where lower is more likely. */
export function likelihood(name: string): number {
	const [, kind = OTHER_KINDS] = KINDS.find(([pattern]) => pattern.test(name)) ?? [];
	return name.matchAll(/([a-z]*)(\d+)/g).reduce((product, [, word, digits]) => {
		const number = Number(digits);
		if (word === 'int') {
			return product * (LITERALS[number] ?? 2 + (number / 4));
		}
		// what is left is a variable, a string, or how deep a block is, and few programs have blocks in functions
		const isInFunction = word !== 'id' && word !== 'str' && number >= MAIN_DEPTH;
		return product * (1 + (0.4 * (isInFunction ? number - MAIN_DEPTH + 2 : number)));
	}, kind);
}
/**
 * This many tokens have a rule of their own wherever there is one for each token. HarfBuzz tries those one by one, and only
 * remembers which class a glyph is in for the first 255 classes, which have to be enough for these and for the rows.
 */
const COMMON_TOKENS = 170;
/** Loops up to this rarity go on right after the statement before their end. */
const MAX_COUNT_RARITY = 8;
/** Functions that call themselves last can start again instead, if their number and that of their parameter are below this. */
const REPEATABLE = 6;
const FOLDS = ['+', '*'];
/** Multiplying and dividing by one digit is done in place if that digit times the number of the variable plus one is at most this. */
const MAX_SCALE_RARITY = 12;
/** Dividing by a variable below 10 only has to look at one digit of each number, if the first number has fewer tens than this. */
const DIVIDED_TENS = 3;
/** Two variables have to be this common for that. */
const MAX_DIVISION_RARITY = 6;
/** Multiplying and dividing by 10, 100 and so on only moves digits. This is how many zeros there can be. */
const MAX_ZEROS = 4;
const MOVING = ['*', '//', '%'];
/** Loops with a step compare their variable with the limit in place up to this rarity. */
const MAX_LIMIT_RARITY = 8;
/** Instructions can divide by literals up to this in one step. */
const MAX_DIVISOR = 20;
/** Two variables get lookups of their own for working on both at once, unless their numbers plus one multiply to more than this. */
const MAX_PAIR_RARITY = 12;
/** These mark where a block starts for when it has to be skipped, or where one ends. The PC never stops at them. */
const TRANSPARENT = /^(?:end|branch|exit)\d/;

/**
 * HarfBuzz tries the rules of a lookup one by one, and there are thousands of tokens. So only the common ones get a rule
 * each, and the others are looked up by their row in a grid and then by their column.
 */
function splitTokens(names: string[], size: number): { common: string[]; rows: string[][]; columns: string[][]; } {
	const common = names.toSorted((first, second) => likelihood(first) - likelihood(second)).slice(0, COMMON_TOKENS);
	const isCommon = new Set(common);
	const rare = names.entries().filter(([, name]) => !isCommon.has(name)).toArray();
	const group = (place: (index: number) => number): string[][] => range(size).map(at => rare.filter(([index]) => place(index) === at).map(([, name]) => name));
	return {
		common,
		rows: group(index => Math.floor(index / size)),
		columns: group(index => index % size),
	};
}

/** How many of the common tokens are in each region of the PC. About the square root of COMMON_TOKENS takes the fewest tries. */
const REGION_SIZE = 13;

const numbered = (name: string, count: number): string[] => range(count).map(index => `${name}${index}`);
/** A value is one cell per column: its type, then its digits from the lowest up. */
const DIGIT_COLUMNS = range(DIGITS).map(String);
const COLUMNS = ['type', ...DIGIT_COLUMNS];
const QUOTES = { double: '"', single: '\'' } as const;
/** The second digits that say that a string was joined. */
const JOINED_DIGITS = range((CUTS / 10) + 1).map(tens => String(JOINED_TENS + tens));
/** What a joined string can have in it besides strings of the program: numbers, and the names of values and types. */
const PIECE_CHARACTERS = [...new Set(['0123456789-', 'nil', 'true', 'false', 'number', 'string', 'boolean', 'table'].join(''))];
/** Where a sweep across the digits leaves its result: a carry, or how two numbers compare. */
const RESULT = 'RESULT';
const EQUAL = '0';
const LESS = '1';
const GREATER = '2';
const NON_ZERO = range(10).slice(1).map(String);
/** The second digit of the number of a string in the program. */
const LITERAL_TENS = range(STRINGS / 10).map(String);

/** Walks along the text of a string in the program. Its glyph says which character it has just passed. */
interface TextCursor {
	begin: number;
	end: number;
	at: Map<string, number>;
	all: number[];
	move: Lookup;
}

/** Walks along the pieces of a joined string. */
interface Reader {
	begin: number;
	end: number;
	at: number[];
	all: number[];
	/** Where the string ends. */
	stop: number;
	advance: Lookup;
	/** Puts it at the first piece of the string in a register. */
	read: (register: string) => Lookup;
}

/** Text that one glyph draws, in parts that can have different colours. */
export type Drawing = { text: string; variant?: Variant; }[];

export interface Program {
	machine: Machine;
	topLevel: Lookup[];
	/** The glyph for each character, and for each recoloured copy of it. */
	characters: Map<string, number>;
	variants: Record<Variant, Map<string, number>>;
	drawings: Map<number, Drawing>;
	/** Glyphs that only a program that ran out of budget still has. */
	outOfFuel: number[];
	/** Glyphs that move the pen back this many characters. */
	returns: Map<number, number>;
	/** Glyphs that are as wide as this many characters. */
	tabs: Map<number, number>;
	/** The same, but these also move it down a line. */
	newlines: Map<number, number>;
}

export function buildLua(baseGlyphs: number, characters: Map<string, number>): Program {
	const machine = new Machine(baseGlyphs);
	const variants = Object.fromEntries(VARIANTS.map(variant => [
		variant,
		new Map(CHARACTERS.map(char => [char, machine.glyph(`${variant} ${char}`)])),
	])) as Program['variants'];
	const rowWidths = range(PAGE_WIDTH + 1);
	const newlines = rowWidths.map(width => machine.glyph(`newline ${width}`));
	const returns = rowWidths.map(width => machine.glyph(`return ${width}`));
	// the same as a newline at the end of a full row, but not part of what the program printed
	const wrap = machine.glyph('wrap');
	const tabWidths = range(TAB_WIDTH).map(index => index + 1);
	const tabs = tabWidths.map(() => machine.glyph('output \t'));
	const plain = (char: string): number => characters.get(char)!;
	const variantOf = (variant: Variant, char: string): number => variants[variant].get(char)!;

	const replace = (name: string, entries: Iterable<[number, number[]]>): Lookup => {
		const substitution: Substitution = new Map(entries);
		return { name, replace: substitution };
	};
	const raw = (name: string, filter: GlyphSet, rules: Rule[]): Lookup => {
		return { name, filter, rules };
	};
	/** Actions that run lookups where the rule starts, one after the other. */
	const inOrder = (lookups: Lookup[]): Rule['actions'] => lookups.map(lookup => [0, lookup]);
	const memo = <T extends string | number>(make: (key: T) => Lookup): (key: T) => Lookup => {
		const made = new Map<T, Lookup>();
		return (key) => {
			const found = made.get(key) ?? make(key);
			made.set(key, found);
			return found;
		};
	};
	const memoList = (make: (key: number) => Lookup[]): (key: number) => Lookup[] => {
		const made = new Map<number, Lookup[]>();
		return (key) => {
			const found = made.get(key) ?? make(key);
			made.set(key, found);
			return found;
		};
	};
	const depths = range(BLOCK_DEPTH);
	const slots = range(VARIABLES);

	// ---- text tokens ------------------------------------------------------------------------------------------------

	// These sit next to the text they stand for.
	const blockTokens = [...NESTED_WORDS, ...LOOP_DOS, ...LOOP_ENDS].flatMap(word => numbered(word, BLOCK_DEPTH));
	const identifiers = numbered('id', VARIABLES);
	const strings = numbered('str', STRINGS);
	const textTokenNames = [
		...numbered('first', 10),
		...numbered('digit', 10),
		...identifiers,
		...strings,
		...PLAIN_WORDS,
		...blockTokens,
		'function',
		'endfunction',
		...SYMBOLS,
		'unsupported',
		'mismatched',
		'unresolved',
		'eof',
	];
	const textTokens = new Map(textTokenNames.map(name => [name, machine.mark(`text ${name}`)]));
	const textToken = (name: string): number => textTokens.get(name)!;
	const allTextTokens = textTokens.values().toArray();
	const unsupported = textToken('unsupported');
	const mismatched = textToken('mismatched');
	const unresolved = textToken('unresolved');

	const drawings = new Map<number, Drawing>();
	const wordGlyphs = new Map([...BLOCK_WORDS, ...UNNESTED_WORDS].map((name) => {
		const glyph = machine.glyph(`code ${name}`);
		const word = name.replace('(', '');
		drawings.set(glyph, [{ text: word, variant: 'keyword' }, ...(word === name ? [] : [{ text: '(' }])]);
		return [name, glyph];
	}));

	/** Characters after a backslash get glyphs of their own, so that a quote there does not end the string. */
	const escaped = (['double', 'single'] as const).map((variant) => {
		const glyphs = new Map(Object.keys(ESCAPES).map((char) => {
			const glyph = machine.glyph(`${variant} ${char}`);
			drawings.set(glyph, [{ text: char, variant }]);
			return [char, glyph];
		}));
		return { variant, lead: variantOf(variant, '\\'), glyphs };
	});
	const escapedGlyphs = escaped.flatMap(({ glyphs }) => glyphs.values().toArray());
	const undecidedBlocks = new Map([...BLOCK_WORDS, 'eof'].map(word => [word, machine.mark(`undecided ${word}`)]));
	const undecidedString = machine.mark('undecided string');
	/** A name of one letter, which is quicker to look up than a longer one. */
	const shortNames = new Map(ALPHANUMERIC.filter(char => !/\d/.test(char)).map(char => [char, machine.mark(`name ${char}`)]));
	const letters = new Map(ALPHANUMERIC.map(char => [char, machine.mark(`letter ${char}`)]));
	/** A longer name, by its first letter. Names that do not start the same never have to be compared. */
	const longNames = new Map(shortNames.keys().map(char => [char, machine.mark(`name ${char}...`)]));
	/** Where each string starts, for filling in what was printed. */
	const textStarts = strings.map(name => machine.mark(`start of ${name}`));
	const textEnd = machine.mark('end of text');

	// ---- tokens -----------------------------------------------------------------------------------------------------

	// These are what runs. Going to the next token is the slowest thing the machine does, so it pays to join tokens.
	const ints = numbered('int', 100);
	const atoms = [...ints, ...identifiers, ...strings, 'nil', 'true', 'false'];
	const direct = (op: string): string => `${op}!`;
	const callJoins = slots.flatMap((slot): [name: string, parts: string[]][] => [
		[CALLS[slot]!, [`id${slot}`, '(']],
		[`define${slot}`, ['function', `id${slot}`, '(']],
		[`define${slot}`, ['local', 'function', `id${slot}`, '(']],
	]);
	const joins: [name: string, parts: string[]][] = [
		...slots.flatMap((slot): [string, string[]][] => [
			[`set${slot}`, [`id${slot}`, '=']],
			[`set${slot}`, ['local', `id${slot}`, '=']],
			[`print id${slot}`, ['print(', `id${slot}`, ')']],
			[`index id${slot}`, [`id${slot}`, '[']],
			[`# id${slot}`, ['#', `id${slot}`]],
			[`insert id${slot}`, ['table.insert(', `id${slot}`, ',']],
			[`:byte id${slot}`, [':byte(', `id${slot}`, ')']],
			...depths.flatMap((depth): [string, string[]][] => [
				[`for${depth} id${slot}`, [`for${depth}`, `id${slot}`, '=']],
				...['if', 'elseif', 'while', 'until'].map((word): [string, string[]] => [`${word}${depth} id${slot}`, [`${word}${depth}`, `id${slot}`]]),
			]),
		]),
		...strings.flatMap((name): [string, string[]][] => [
			[`print ${name}`, ['print(', name, ')']],
			[`write ${name}`, ['io.write(', name, ')']],
		]),
		...JOINED.flatMap(op => [...ints, ...identifiers].map((value): [string, string[]] => [`${direct(op)} ${value}`, [direct(op), value]])),
	];
	const instructions = listInstructions(VARIABLES, BLOCK_DEPTH, rarity);
	const itemInstructions = listItemInstructions(VARIABLES, rarity);
	const instructionNames = [...instructions, ...itemInstructions].map(({ name }) => name);
	const instructionSet = new Set(instructionNames);
	const isInstruction = (name: string): boolean => instructionSet.has(name) || name.startsWith('endcount');
	/** The end of a loop that counts up by one, with its variable. */
	const countEnds = depths.map(depth => identifiers.map(name => `endcount${depth} ${name}`));
	/** Working 10 or a power of it into A, by operator and by how many zeros it has. */
	const powers = MOVING.map(op => range(MAX_ZEROS).map(index => `${direct(op)} e${index + 1}`));
	// for a function that starts again instead of calling itself: what it does with its parameter first, and where it starts
	const folds = FOLDS.flatMap(op => numbered(`fold ${op} id`, REPEATABLE));
	const [agains, bodies] = [numbered('again', REPEATABLE), numbered('body', REPEATABLE)];
	// what goes around an instruction that is a condition
	const [branches, exits, entrances, alternatives] = ['branch', 'exit', 'enter', 'elif'].map(word => numbered(word, BLOCK_DEPTH)) as [string[], string[], string[], string[]];
	const allTokenNames = [...new Set([
		...ints,
		...textTokenNames.filter(name => !name.startsWith('first')),
		...DIRECT.map(op => direct(op)),
		...[...callJoins, ...joins].map(([name]) => name),
		// a `return` without a value
		'leave',
		// where a function returns to
		'resume',
		']=',
		'][',
		// a loop over an array, which is joined into one token for each of its variables
		...identifiers.flatMap(name => [...numbered('each', BLOCK_DEPTH).map(word => `${word} ${name}`), `of ${name}`]),
		// an item whose index is only the next token, or that and the sum after it
		...['item', 'item sum', 'set item', 'set item sum'].flatMap(word => identifiers.map(name => `${word} ${name}`)),
		...branches,
		...exits,
		...entrances,
		...alternatives,
		// between the names and the values of a declaration that is being split into one for each name
		'split',
		...countEnds.flat(),
		...powers.flat(),
		...folds,
		...agains,
		...bodies,
		...instructionNames,
	])];
	const fastTokens = listFastTokens(allTokenNames, instructions, itemInstructions);
	// the fast tier needs the glyphs of its tokens to be next to each other
	const tokenNames = [...fastTokens.keys(), ...allTokenNames.filter(name => !fastTokens.has(name))];
	const defines = numbered('define', VARIABLES);
	const tokens = new Map(tokenNames.map(name => [name, machine.mark(`token ${name}`)]));
	const token = (name: string): number => tokens.get(name)!;
	const tokensOf = (names: string[]): number[] => names.map(name => token(name));
	const eof = token('eof');
	/** This token, and every one that another token was joined to. */
	const startingWith = (word: string): string[] => tokenNames.filter(name => name === word || name.startsWith(`${word} `));
	/** This token, and every one that it was joined to. */
	const endingWith = (value: string): string[] => tokenNames.filter(name => name === value || (name.endsWith(` ${value}`) && !isInstruction(name)));

	// A loop switches its point on while it runs, and jumps back to it.
	const pointsOff = numbered('point off ', BLOCK_DEPTH).map(name => machine.mark(name));
	const pointsOn = numbered('point on ', BLOCK_DEPTH).map(name => machine.mark(name));
	// Loops that are waiting for a function to return do not count as running, so `break` cannot reach them.
	const functionDepths = depths.slice(MAIN_DEPTH);
	const levels = range(CALL_DEPTH);
	const pointsHeld = levels.map(level => functionDepths.map(depth => machine.mark(`point held ${level} ${depth}`)));
	/** Where to go on when the function at each level returns. */
	const returnPoints = levels.map(level => machine.mark(`return point ${level}`));
	const spare = machine.mark('spare');
	/** What spares turn into when they are used, by how many times SPARES_USED it was. */
	const usedSpares = range(MOST_SPARES_USED).map(index => machine.quietMark('line', `used spares ${index + 1}`));

	// one of these is at the start of the line until the program finishes
	const boot = machine.mark('start boot');
	const gathered = machine.mark('start gathered');
	const startIdle = machine.quietMark('strings', 'start idle');
	const startCopying = machine.quietMark('strings', 'start copying');
	const startDone = machine.mark('start done');

	// ---- memory -----------------------------------------------------------------------------------------------------

	const continuations = [
		...numbered('assign', TARGETS),
		'single',
		'discard',
		// swapping two items, before and after the first value
		'items',
		'items kept',
		'insert',
		'return',
		// after the first value, and after the second
		'return 2',
		'return 3',
		'print()',
		'print',
		'print..',
		// what a function returned, with this many values left
		'print 2',
		'print 3',
		// the same for `io.write`
		'write()',
		'write..',
		'write 2',
		'write 3',
		...['if', 'while', 'until', 'start', 'limit', 'step', 'count', 'each', 'each do'].flatMap(name => numbered(name, BLOCK_DEPTH)),
	];
	const modes = ['statement', 'local', 'assign', 'assign local', 'target', 'target local', 'item target', 'operand', 'operator', 'print', 'copy left', 'copy right', 'write', 'measure', 'take back', 'spread 2', 'spread 3', 'halt'];
	/** An `elseif` that is up next because no branch before it was taken. Any other one is the end of the branch that was. */
	const retries = depths.flatMap(depth => ['', ...identifiers.map(name => ` ${name}`)].map(end => `retry${depth}${end}`));
	const programPoints = ['before', ...retries, ...tokenNames];
	const control: [name: string, values: readonly string[]][] = [
		// the current token; the PC is one token ahead. Most rules depend on it, and HarfBuzz is quickest to reject those that
		// need another glyph right after HEAD
		['TOKEN', programPoints],
		['MODE', modes],
		// what to do with the value of the expression being evaluated
		['THEN', continuations],
		// the operator on top of the stack, and how high the stack is
		['TOP', OPERATORS],
		['DEPTH', range(STACK_DEPTH + 1).map(String)],
	];
	const saved = numbered('SAVED', STACK_DEPTH);
	const loopVariables = numbered('LOOPVAR', BLOCK_DEPTH);
	const itemVariables = numbered('ITEMVAR', BLOCK_DEPTH);
	const targets = numbered('TARGET', TARGETS);
	/** Which variable to restore from the stack when the function returns. */
	const restores = numbered('RESTORE', STACK_DEPTH);
	const LAST = 'last';
	const lastToRestore = (slot: number): string => `${slot} ${LAST}`;
	const slotValues = ['none', ...slots.map(String)];
	/** What LOOPVAR holds for a loop that has a step. */
	const stepped = (slot: number): string => `${slot} with step`;
	/** What it holds for a loop over an array, which keeps the array in LIMIT and the index in STEP. */
	const ofArray = (slot: number): string => `${slot} of array`;

	// output goes before this
	machine.addCells(['LINE'], ['end'], name => machine.quietMark('line', name));
	for (const [name, values] of control) {
		machine.addCells([name], values);
	}
	machine.addCells(saved, OPERATORS);
	machine.addCells(targets, slotValues);
	machine.addCells(loopVariables, [...slotValues, ...slots.map(slot => stepped(slot)), ...slots.map(slot => ofArray(slot))]);
	machine.addCells(itemVariables, slotValues);
	machine.addCells(restores, [...slotValues, LAST, ...slots.map(slot => lastToRestore(slot))]);
	// how many functions are running, and the place in the stack of the parameter being set
	machine.addCells(['LEVEL'], range(CALL_DEPTH + 1).map(String));
	machine.addCells(['FRAME'], range(STACK_DEPTH + 1).map(String));
	const lengths = numbered('LENGTH', ARRAYS);
	machine.addCells(lengths, range(ITEMS + 1).map(String));
	machine.addCells(['BLOCKS'], range(ARRAYS + 1).map(String));
	machine.addCells(['TEXTS'], range(TEXTS + 1).map(String));
	// what the function that is running still has to do with ACC when it returns
	machine.addCells(['FOLD'], ['none', ...FOLDS]);
	const nextTokens = splitTokens(programPoints, Math.ceil(Math.sqrt(programPoints.length)));
	const commonRegions = range(Math.ceil(COMMON_TOKENS / REGION_SIZE)).map(index => nextTokens.common.slice(index * REGION_SIZE, (index + 1) * REGION_SIZE));
	const regionOf = new Map([...commonRegions, ...nextTokens.rows].flatMap((names) => {
		// each one is called after the likeliest token in it, which also says how likely the region is
		const [likeliest] = names.toSorted((first, second) => likelihood(first) - likelihood(second));
		return names.map(name => [name, likeliest!] as const);
	}));
	// HarfBuzz tries every rule for the PC, but it can skip all of those for another region at once
	machine.addCells(['REGION'], [...new Set(regionOf.values())]);
	machine.addCells(['PC'], programPoints);

	// A is where values end up and B is the right operand. Programs that need the others get them added to every column,
	// because every glyph in memory costs time.
	const items = numbered('ITEM', ITEMS);
	const stack = numbered('STACK', STACK_DEPTH);
	const otherRegisters = [
		...numbered('TEMP', TARGETS - 1),
		// what a function returns after its first value
		'MIDDLE',
		'LAST',
		'ACC',
		...numbered('STEP', BLOCK_DEPTH),
		...numbered('LIMIT', BLOCK_DEPTH),
		// each is added right after S, so the first one ends up last
		...numbered('VAR', VARIABLES).toReversed(),
	];
	const optionalRegisters = ['R', ...stack, ...otherRegisters];
	// items go last, so that nothing else has to look past them within a column
	const lastRegisters = ['B', ...items];
	const registers = [...optionalRegisters, 'A', ...lastRegisters];
	const isOptional = (register: string): boolean => register !== 'A' && registers.includes(register);
	const cellsOf = (register: string, columns = COLUMNS): string[] => columns.map(column => `${register}.${column}`);
	const registerCells = registers.flatMap(register => cellsOf(register));
	/** S marks the start of a column, and the END for the current number of digits comes after the last one. */
	const ends = range(DIGITS + 1).slice(INITIAL_DIGITS).map(count => `END.${count}`);
	const sweepCells = [...cellsOf('S'), ...ends];
	/** Whether the first digit that is not a zero has been reached. Sweeps do not mind what the S in the type's column is. */
	const STARTED = 'S.type';
	const NO = '0';
	const YES = '1';
	/** Counts the steps of long division, which has no more use for the type. */
	const COUNT = 'B.type';
	machine.addCells(registerCells, range(10).map(String));
	machine.addCells(sweepCells, range(10).map(String));
	machine.addGroup(RESULT, ends);
	const heapCells = [...lengths, 'BLOCKS'];
	const optionalCells = [...saved, ...restores, ...loopVariables, ...itemVariables, ...targets.slice(1), 'LEVEL', 'FRAME', 'TEXTS', 'FOLD', ...heapCells];
	machine.layout([
		'LINE',
		...control.map(([name]) => name),
		targets[0]!,
		...COLUMNS.flatMap(column => [`S.${column}`, ...registers.map(register => `${register}.${column}`)]),
		...ends,
		...optionalCells,
		// always right before the PC
		'REGION',
		'PC',
	], [
		...optionalRegisters.flatMap(register => cellsOf(register)),
		...lastRegisters.flatMap(register => cellsOf(register)),
		...DIGIT_COLUMNS.slice(INITIAL_DIGITS).flatMap(column => ['S', 'A'].map(register => `${register}.${column}`)),
		...ends.slice(1),
		...optionalCells,
	]);
	const type = (register: string): string => `${register}.type`;
	const typed = (...names: string[]): string[] => names.map(name => String(TYPES.indexOf(name)));
	const setType = (name: string, register = 'A'): Record<string, string> => {
		return { [type(register)]: typed(name)[0]! };
	};
	const twoDigits = (value: number, register = 'A'): Record<string, string> => {
		return { [`${register}.0`]: String(value % 10), [`${register}.1`]: String(Math.floor(value / 10)) };
	};
	const typeOfA = type('A');
	const typeOfB = type('B');
	const INT = typed('int');
	const NEG = typed('neg');
	const NUMBER = typed('int', 'neg');
	const NOT_NUMBER = TYPES.keys().map(String).filter(value => !NUMBER.includes(value))
		.toArray();

	const head = [machine.head];
	const operand = { MODE: 'operand' };
	const operator = { MODE: 'operator' };
	const seeing = (names: string[]): number[] => names.flatMap(name => machine.cell(name).glyphs);
	const seeingValues = (names: string[], values: number[]): number[] => names.flatMap(name => values.map(value => machine.cell(name).glyphs[value]!));
	/** The glyphs for the lowest two digits of a register, which are always there. */
	const lowCells = (register: string): [ones: number[], tens: number[]] => [machine.cell(`${register}.0`).glyphs, machine.cell(`${register}.1`).glyphs];
	const pc = seeing(['PC']);
	const regions = seeing(['REGION']);
	/** The PC and its region, for rules that change or move them. */
	const pcGlyphs = [...regions, ...pc];
	const pcAt = (name: string): [region: number, point: number] => [machine.valueGlyphs('REGION', regionOf.get(name)!)[0]!, machine.valueGlyphs('PC', name)[0]!];
	const remove: Lookup = { name: 'delete' };
	const removePc = (position: number): Rule['actions'] => [[position + 1, remove], [position, remove]];
	const sequence = (name: string, calls: Lookup[], set?: Record<string, string>): Lookup => machine.proc(name, [{ set, call: calls }]);
	const assign = memo((change: string) => {
		const [name, value] = change.split(':') as [string, string];
		return machine.proc(`${name} := ${value}`, [{ set: { [name]: value } }]);
	});
	/** Matches while a cell or register is in memory. */
	const isPresent = (name: string): Record<string, readonly string[]> => {
		const cell = isOptional(name) ? type(name) : name;
		return { [cell]: machine.cell(cell).values };
	};
	/** Runs the lookups that `callsFor` gives for the number of digits there currently is room for. */
	const byWidth = (name: string, callsFor: (width: number) => Lookup[]): Lookup => raw(
		name,
		// HarfBuzz looks for a second glyph, and without the PC it would search the whole line
		[machine.head, ...seeing([RESULT, 'PC'])],
		range(DIGITS + 1).slice(INITIAL_DIGITS).map((width): Rule => {
			return { input: [head, seeing([`END.${width}`])], actions: inOrder(callsFor(width)) };
		}),
	);

	// ---- output -----------------------------------------------------------------------------------------------------

	const line = machine.cell('LINE').glyphs[0]!;
	// output is invisible until the program finishes
	const pending = new Map((['output', 'error'] as const).map(variant => [
		variant,
		new Map(CHARACTERS.map(char => [char, machine.glyph(`pending ${char}`)])),
	]));
	const pendingNewlines = rowWidths.map(width => machine.glyph(`pending newline ${width}`));
	const pendingReturns = rowWidths.map(width => machine.glyph(`pending return ${width}`));
	const pendingWrap = machine.glyph('pending wrap');
	const pendingTab = machine.glyph('pending tab');
	const pendingTabs = tabWidths.map(width => machine.glyph(`pending tab ${width}`));
	const pendingNewline = pendingNewlines[0]!;
	// a printed string stays like this until the program finishes, which keeps printing quick and output short
	const references = strings.map(name => machine.quietMark('strings', `reference ${name}`));
	const write = (name: string, glyphs: number[]): Lookup => replace(`write ${name}`, [[line, [...glyphs, line]]]);
	const writeText = (text: string, variant: 'output' | 'error' = 'output'): Lookup => write(text, [...text].map(char => pending.get(variant)!.get(char)!));
	const print = memo((text: string) => machine.proc(`print ${text}`, [{ at: { LINE: writeText(text) } }]));
	const endLine = machine.proc('end line', [{ at: { LINE: write('newline', [pendingNewline]) } }]);
	const raise = memo((error: string) => machine.proc(`raise ${error}`, [
		// work that was under way carries on for a bit, and can run into more errors
		{ when: { MODE: 'halt' } },
		{ set: { MODE: 'halt' }, at: { LINE: writeText(`error: ${ERRORS[error]}`, 'error') } },
	]));

	// ---- program counter --------------------------------------------------------------------------------------------

	// The PC sits after the token that will be current next, and its glyph says which one that is. Moving on takes one trip
	// to the PC: its value becomes the current token and it moves to the token after.
	const placePc = replace('place PC', [...tokens].map(([name, glyph]) => [glyph, [glyph, ...pcAt(name)]]));
	const stepTokens = tokensOf(tokenNames.filter(name => !TRANSPARENT.test(name)));
	const switchOn = replace('switch on', pointsOff.map((glyph, depth) => [glyph, [pointsOn[depth]!]]));
	const toExit = exits.map((name, depth): Rule['actions'] => {
		const [region, point] = pcAt(name);
		const change = replace(`to exit ${depth}`, [
			...regions.map((glyph): [number, number[]] => [glyph, [region]]),
			...pc.map((glyph): [number, number[]] => [glyph, [point]]),
		]);
		return [[0, change], [1, change]];
	});
	const switchOff = replace('switch off', pointsOn.map((glyph, depth) => [glyph, [pointsOff[depth]!]]));
	const advance = raw('advance', [...pcGlyphs, ...stepTokens, ...pointsOff, spare], range(3).map((points) => {
		return {
			input: [regions, pc, ...range(points).map(() => pointsOff), stepTokens],
			actions: [[points + 2, placePc], ...range(points).map((index): [number, Lookup] => [index + 2, switchOn]), ...removePc(0)],
		};
	}));
	// Code outside loops and functions runs once, so its tokens are deleted on the way, which keeps the PC close to memory.
	// Whether that is where the PC is depends on what is right before it: memory, or something that only runs once.
	const once = [...ends, ...optionalCells].flatMap(name => machine.cell(name).glyphs);
	const afterBranch = tokensOf([...startingWith('elseif0'), 'elif0', 'else0']);
	const outerLoopEnds = ['endwhile0', 'endfor0', ...countEnds[0]!];
	const loopEnds = tokensOf(outerLoopEnds);
	const functionEnd = [token('endfunction')];
	const separator = [token(';')];
	const passable = tokensOf(tokenNames.filter(name => !TRANSPARENT.test(name) && !/^(?:define\d|eof$)/.test(name)));
	const pcPast = replace('PC past', passable.map(glyph => [glyph, pcAt(tokenNames[glyph - token(tokenNames[0]!)]!)]));
	const pass: Rule['actions'] = [[2, pcPast], ...removePc(0)];
	const pcNotAt = (names: string[]): GlyphSet => machine.valueGlyphs('PC', programPoints.filter(name => !names.includes(name)));
	const move = raw('move PC', [
		...pcGlyphs,
		...once,
		...stepTokens,
		...pointsOff,
		...pointsOn,
		...pointsHeld.flat(),
		...returnPoints,
		spare,
	], [
		{ back: [[...once, ...afterBranch]], input: [regions, pc, passable], actions: pass },
		// while a loop runs, the PC gets one token past its end, and then goes back
		{ back: [loopEnds], input: [regions, pcNotAt(outerLoopEnds), passable], actions: pass },
		{ back: [separator, functionEnd], input: [regions, pc, passable], actions: pass },
		{ input: [regions], actions: [[0, advance]] },
	]);
	const tokenGrid = machine.grid('TOKEN');
	const anyToken = seeing(['TOKEN']);
	const nextInRow = raw('next in row', [...tokenGrid.rows, ...pcGlyphs], nextTokens.columns.map((points, column): Rule => {
		return { input: [tokenGrid.rows, regions, machine.valueGlyphs('PC', points)], actions: [[0, tokenGrid.toColumn(column)]] };
	}));
	/**
	 * Makes the token at the PC the current one, and moves the PC unless it is at one of `held`. This starts at TOKEN, because
	 * there are many rules, and starting at HEAD would make each of them match whatever TOKEN was before.
	 */
	const readToken = (name: string, held: string[]): Lookup => raw(name, [...anyToken, ...pcGlyphs], [
		...new Set([...held, ...nextTokens.common]).values().map((point): Rule => {
			const index = programPoints.indexOf(point);
			const actions: Rule['actions'] = [[0, tokenGrid.toRow(Math.floor(index / tokenGrid.size))], [0, tokenGrid.toColumn(index % tokenGrid.size)]];
			if (!held.includes(point)) {
				actions.push([1, move]);
			}
			return { input: [anyToken, ...pcAt(point).map(glyph => [glyph])], actions };
		}),
		...nextTokens.rows.keys().filter(row => nextTokens.rows[row]!.length > 0).map((row): Rule => {
			return { input: [anyToken, machine.valueGlyphs('REGION', regionOf.get(nextTokens.rows[row]![0]!)!)], actions: [[0, tokenGrid.toRow(row)], [0, nextInRow], [1, move]] };
		}),
	]);
	const next: Lookup = { name: 'next' };
	/** The same, for when a statement is done. Then a loop that ends here can go on right away. */
	const nextStatement: Lookup = { name: 'next statement' };
	/** Moves forward from the PC to one of `stops`, or to whatever comes after one of `lasts`. */
	const seekFromPc = (name: string, stops: string[], lasts: string[]): Lookup => {
		const past = replace(`past ${name}`, tokensOf(lasts).map(glyph => [glyph, [glyph, ...pcAt('before')]]));
		const rules: Rule[] = [{ input: [regions, pc, tokensOf(lasts)], actions: [[2, past], [3, move], ...removePc(0)] }];
		if (stops.length > 0) {
			const placeStopped = replace(`PC at ${name}`, stops.map(stop => [token(stop), [token(stop), ...pcAt(stop.replace('elseif', 'retry'))]]));
			rules.push({ input: [regions, pc, tokensOf(stops)], actions: [[2, placeStopped], ...removePc(0)] });
		}
		return raw(`${name} from PC`, [...pcGlyphs, ...tokensOf([...stops, ...lasts])], rules);
	};
	const seek = (name: string, fromPc: Lookup, then = next): Lookup => sequence(name, [machine.proc(`${name} from HEAD`, [{ at: { REGION: fromPc } }]), then]);
	const passBranch = depths.map(depth => seekFromPc(`pass branch ${depth}`, startingWith(`elseif${depth}`), [alternatives[depth]!, `else${depth}`, `end${depth}`]));
	const skipBranch = passBranch.map((fromPc, depth) => seek(`skip branch ${depth}`, fromPc));
	const skipBlock = depths.map(depth => seek(`skip block ${depth}`, seekFromPc(`pass block ${depth}`, [], [`end${depth}`])));
	const leaveLoop = depths.map(depth => raw(`leave loop ${depth}`, [machine.head, pointsOn[depth]!], [{ input: [head, [pointsOn[depth]!]], actions: [[1, switchOff]] }]));
	const exitLoop = depths.map(depth => sequence(`exit loop ${depth}`, [
		leaveLoop[depth]!,
		seek(`skip loop ${depth}`, seekFromPc(`pass loop ${depth}`, startingWith(`until${depth}`), [...LOOP_ENDS.map(word => `${word}${depth}`), ...countEnds[depth]!]), nextStatement),
	]));
	const nextToken = readToken('read token', []);
	const jumpBack = depths.map(depth => raw(`jump back ${depth}`, [machine.head, ...anyToken, pointsOn[depth]!, ...pcGlyphs], [{
		input: [head, anyToken, [pointsOn[depth]!], regions, pc],
		actions: [...removePc(3), [2, replace(`PC at loop ${depth}`, [[pointsOn[depth]!, [pointsOn[depth]!, ...pcAt('before')]]])], [3, advance], [1, nextToken]],
	}]));
	machine.define(next, [{ at: { TOKEN: nextToken } }]);

	// ---- sweeps -----------------------------------------------------------------------------------------------------

	// A sweep visits the S cell at the start of each column in turn and runs a step there. The step sees the S cells and one
	// or two registers, and passes a carry on by changing the next S, which ends up in RESULT. Its rules match a digit in any
	// cell and leave it to the filter to pick which cells those are, so every column and register shares them.
	const digit = range(10).map(value => registerCells.map(name => machine.cell(name).glyphs[value]!));
	const nonZeroDigit = digit.slice(1).flat();
	const columnStart = seeing(cellsOf('S'));
	const columnEnd = seeing([RESULT]);
	const sweep = range(10).map(value => sweepCells.map(name => machine.cell(name).glyphs[value]!));
	const anySweep = sweep.flat();
	const pairs = range(100).map(pair => [Math.floor(pair / 10), pair % 10] as const);
	const unequalPairs = pairs.filter(([first, second]) => first !== second);
	const bump = replace('bump', [digit, sweep].flatMap(values => range(9).flatMap(value => values[value]!
		.map((glyph, index): [number, number[]] => [glyph, [values[value + 1]![index]!]]))));

	const visitColumns = (name: string, step: Lookup, isDownward: boolean): Lookup => {
		const visit: Lookup = { name: `visit for ${name}`, filter: [...columnStart, ...columnEnd] };
		const actions: Rule['actions'] = [[0, step], [1, visit]];
		visit.rules = [
			{ input: [columnStart, columnStart], actions: isDownward ? actions.toReversed() : actions },
			{ input: [columnStart, columnEnd], actions: [[0, step]] },
		];
		return visit;
	};
	const startAt = (name: string, from: string, visit: Lookup): Lookup => {
		const start = seeing([`S.${from}`]);
		return raw(name, [machine.head, ...start], [{ input: [head, start], actions: [[1, visit]] }]);
	};
	const sweepWith = (name: string, step: Lookup, from: string, isDownward: boolean): Lookup => startAt(name, from, visitColumns(name, step, isDownward));
	const stepOver = (name: string, names: string[], rules: Rule[]): Lookup => raw(
		`step of ${name}`,
		[...columnStart, ...columnEnd, ...names.flatMap(register => seeing(cellsOf(register)))],
		rules,
	);
	const sweepUp = (name: string, names: string[], rules: Rule[], from = '0'): Lookup => sweepWith(name, stepOver(name, names, rules), from, false);
	const sweepDown = (name: string, names: string[], rules: Rule[]): Lookup => sweepWith(name, stepOver(name, names, rules), '0', true);

	const isBefore = (first: string, second: string): boolean => machine.cell(first).order < machine.cell(second).order;
	const copyRules = (isForward: boolean, root: GlyphSet): Rule[] => unequalPairs.map(([first, second]) => {
		return {
			input: [root, digit[first]!, digit[second]!],
			actions: [isForward ? [2, machine.setter(first)] : [1, machine.setter(second)]],
		};
	});
	const copyForward = copyRules(true, columnStart);
	const copyBackward = copyRules(false, columnStart);
	const copyFromHeadForward = copyRules(true, head);
	const copyFromHeadBackward = copyRules(false, head);
	const copyVisit = memo((names: string) => {
		const [source, target] = names.split('>') as [string, string];
		const step = stepOver(`copy ${names}`, [source, target], isBefore(type(source), type(target)) ? copyForward : copyBackward);
		return visitColumns(`copy ${names}`, step, false);
	});
	const copyColumns = (names: string, from: string): Lookup => startAt(`copy ${names} from ${from}`, from, copyVisit(names));
	const copy = memo((names: string) => copyColumns(names, 'type'));
	const copyDigits = memo((names: string) => copyColumns(names, '0'));
	const copyCell = memo((cells: string) => {
		const [from, to] = cells.split('>') as [string, string];
		return raw(`copy ${cells}`, [machine.head, ...seeing([from, to])], isBefore(from, to) ? copyFromHeadForward : copyFromHeadBackward);
	});
	const clearRules: Rule[] = [{ input: [columnStart, nonZeroDigit], actions: [[1, machine.setter(0)]] }];
	const clear = memo((register: string) => sweepUp(`clear ${register}`, [register], clearRules));
	/** Runs one of two lists of lookups, depending on whether any digit of a register from a column up is not zero. */
	const ifDigits = (name: string, register: string, from: number, yes: Lookup[], no: Lookup[]): Lookup => {
		const seen = DIGIT_COLUMNS.slice(from).flatMap(column => machine.valueGlyphs(`${register}.${column}`, NON_ZERO));
		return raw(name, [machine.head, ...seen, ...columnEnd], [
			{ input: [head, seen], actions: inOrder(yes) },
			{ input: [head, columnEnd], actions: inOrder(no) },
		]);
	};

	// ---- growing ----------------------------------------------------------------------------------------------------

	const insertAfter = (name: string, cells: string[], inserted: (cell: string) => string): Lookup => replace(
		`insert ${name}`,
		cells.flatMap(cell => machine.cell(cell).glyphs.map((glyph): [number, number[]] => [glyph, [glyph, machine.cell(inserted(cell)).glyphs[0]!]])),
	);
	const insertRegister = memo((register: string) => {
		if (!lastRegisters.includes(register)) {
			return insertAfter(register, cellsOf('S'), cell => cell.replace('S', () => register));
		}
		// B always comes after A, whenever it is added, so that rules can count on the order of the others
		const before = register === 'B' ? 'A' : 'B';
		const cells = seeing(cellsOf(before));
		const insert = insertAfter(register, cellsOf(before), cell => cell.replace(before, () => register));
		return raw(`insert ${register} in column`, [...columnStart, ...cells], [{ input: [columnStart, cells], actions: [[1, insert]] }]);
	});
	const every = (count: number, first: number, names: string[]): string[] => names.filter((_, index) => index % count === first);
	const supplied = new Set([stack, items].flatMap(names => every(CELLS_PER_SUPPLY, CELLS_PER_SUPPLY - 1, names)));
	const [, pcAtEnd] = pcAt('eof');
	const moreSpares = replace('more spares', [eof, pcAtEnd].map(glyph => [glyph, [glyph, ...range(SPARES_SUPPLIED).map(() => spare)]]));
	const supplySpares = raw('supply spares', [machine.head, eof, pcAtEnd], [
		// a search for the PC ends at the first spare, so none can go before it
		{ input: [head, [eof], [pcAtEnd]], actions: [[2, moreSpares]] },
		{ input: [head, [eof]], actions: [[1, moreSpares]] },
	]);
	/** Adds a cell or register unless it is already there. */
	const allocate = memo((name: string) => {
		const add = isOptional(name)
			// downward, because each insertion moves the columns above it
			? sweepWith(`add ${name}`, insertRegister(name), 'type', true)
			: machine.proc(`add ${name}`, [{ at: { [RESULT]: insertAfter(name, ends, () => name) } }]);
		return machine.proc(`allocate ${name}`, [{ when: isPresent(name) }, { call: supplied.has(name) ? [add, supplySpares] : [add] }]);
	});

	/** Deletes as many spares as it can, up to SPARES_USED times this. */
	const useSpares = memo((times: number) => raw(`use spares ${times}`, [machine.head, spare], [{
		input: [head, [spare]],
		actions: [[1, {
			name: `join spares ${times}`,
			join: usedSpares.slice(0, times).map((glyph, index): [number[], number] => [range(SPARES_USED * (index + 1)).map(() => spare), glyph]).toReversed(),
		}]],
	}]));
	// The new column's S keeps what was carried into it until everything else is in place, which also tells it apart.
	const newStart = cellsOf('S', DIGIT_COLUMNS).flatMap(name => machine.valueGlyphs(name, NON_ZERO));
	const atNewStart = (name: string, lookup: Lookup): Lookup => raw(name, [machine.head, ...newStart], [{ input: [head, newStart], actions: [[1, lookup]] }]);
	const newColumn = replace('new column', DIGIT_COLUMNS.slice(INITIAL_DIGITS).flatMap(column => NON_ZERO.map((value): [number, number[]] => [
		machine.valueGlyphs(`END.${column}`, value)[0]!,
		[...machine.valueGlyphs(`S.${column}`, value), machine.cell(`A.${column}`).glyphs[0]!, machine.cell(`END.${Number(column) + 1}`).glyphs[0]!],
	])));
	/** Registers that are in the column before the new one belong in this one too. */
	const widenRegister = (register: string): Lookup => raw(`widen ${register}`, [...columnStart, ...seeing(cellsOf(register))], [
		{ back: [seeing(cellsOf(register))], input: [newStart], actions: [[0, insertRegister(register)]] },
	]);
	/** Uses spares once for each of these registers that is there, on top of how often it always does. */
	const sparesFor = (name: string, signs: string[], always: number): Lookup => {
		// this counts them, because which one comes first depends on when each was added
		const signGlyphs = signs.flatMap(sign => machine.cell(type(sign)).glyphs);
		return raw(`spares for ${name}`, [machine.head, ...signGlyphs, ...columnEnd], range(signs.length + 1).toReversed().map((count): Rule => {
			const times = always + count;
			return { input: [head, ...range(count).map(() => signGlyphs)], actions: times > 0 ? [[0, useSpares(times)]] : [] };
		}));
	};
	// a column can have more registers than HarfBuzz lets one rule add
	const fillColumn = (name: string, registers: string[]): Lookup => atNewStart(`fill ${name}`, raw(`widen ${name}`, newStart, [
		{ input: [newStart], actions: inOrder(registers.map(register => widenRegister(register))) },
	]));
	const addColumn = [
		machine.proc('add column', [{ at: { [RESULT]: newColumn } }]),
		// each one goes right after S, so the last register in memory goes first
		fillColumn('other registers', [...lastRegisters, ...otherRegisters.toReversed()]),
		// more registers make a taller column, and these are good signs of having many
		sparesFor('items', every(SPARES_USED, 5, items), 0),
		sparesFor('variables', ['VAR5', 'LIMIT2', 'LIMIT6'], 0),
		fillColumn('stack', ['R', ...stack].toReversed()),
		sparesFor('stack', every(SPARES_USED, 5, stack), 1),
	];
	/** Adds a column, with the digit in RESULT going to this register. */
	const widen = (name: string, settled: Lookup): Lookup => machine.proc(`widen for ${name}`, [
		{ when: { [ends.at(-1)!]: NON_ZERO }, call: [raise('range')] },
		{ call: [...addColumn, atNewStart(`settle new column for ${name}`, settled)] },
	]);
	/** Makes room for a digit that was carried out of the top column of a register. */
	const settle = memo((register: string) => machine.proc(`settle ${register}`, [{
		when: { [RESULT]: NON_ZERO },
		call: [widen(register, raw(`carry into ${register}`, [...columnStart, ...columnEnd, ...seeing(cellsOf(register))], NON_ZERO.map((value): Rule => {
			return { input: [sweep[Number(value)]!, digit[0]!], actions: [[1, machine.setter(Number(value))], [0, machine.setter(0)]] };
		})))],
	}]));
	const widenEmpty = widen('nothing', machine.setter(0));
	/** Makes room for a register to have one more digit. */
	const makeRoom = memo((register: string) => byWidth(`make room in ${register}`, width => [
		machine.proc(`make room in ${register} at ${width}`, [{ when: { [`${register}.${width - 1}`]: NON_ZERO }, set: { [RESULT]: '1' }, call: [widenEmpty] }]),
	]));

	// ---- arithmetic -------------------------------------------------------------------------------------------------

	// These work on digits and ignore signs. Pairs of registers are named in the order they have in memory.
	type Sum = (first: number, second: number, carried: number) => number;
	const sumRules = (operands: 1 | 2, sum: Sum): Rule[] => (operands === 2 ? pairs : range(10).map(value => [value, 0] as const))
		.flatMap(([first, second]) => [0, 1].flatMap((carried): Rule[] => {
			const total = sum(first, second, carried);
			const value = (total + 10) % 10;
			const input: GlyphSet[] = [sweep[carried]!, digit[first]!, ...(operands === 2 ? [digit[second]!] : [])];
			const actions: Rule['actions'] = [];
			if (carried === 1) {
				actions.push([0, machine.setter(0)]);
			}
			if (value !== first) {
				actions.push([1, machine.setter(value)]);
			}
			if (total < 0 || total > 9) {
				// RESULT counts how often this happens, for adding the same number several times
				actions.push([input.length, bump]);
				input.push(anySweep);
			}
			return actions.length > 0 ? [{ input, actions }] : [];
		}));
	const addRules = sumRules(2, (first, second, carried) => first + second + carried);
	/** The same, but the result replaces the second operand. */
	const sumIntoSecond = (sum: Sum): Rule[] => pairs.flatMap(([first, second]) => [0, 1].flatMap((carried): Rule[] => {
		const total = sum(first, second, carried);
		const value = (total + 10) % 10;
		const actions: Rule['actions'] = [];
		if (carried === 1) {
			actions.push([0, machine.setter(0)]);
		}
		if (value !== second) {
			actions.push([2, machine.setter(value)]);
		}
		if (total < 0 || total > 9) {
			actions.push([3, bump]);
		}
		return actions.length > 0 ? [{ input: [sweep[carried]!, digit[first]!, digit[second]!, anySweep], actions }] : [];
	}));
	const addToSecond = sumIntoSecond((first, second, carried) => first + second + carried);
	const subtractFromSecond = sumIntoSecond((first, second, borrowed) => second - first - borrowed);
	const subtractRules = sumRules(2, (first, second, borrowed) => first - second - borrowed);
	const add = memo((names: string) => sweepUp(`add ${names}`, names.split(','), addRules));
	const subtract = memo((names: string) => sweepUp(`subtract ${names}`, names.split(','), subtractRules));
	const subtractFromB = sweepUp('A = B - A', ['A', 'B'], sumRules(2, (first, second, borrowed) => second - first - borrowed));
	const complementA = sequence('complement A', [sweepUp('nines', ['A'], sumRules(1, (first, _second, carried) => 9 - first + carried))], { 'S.0': '1' });

	const shiftDigits = memo((by: number) => replace(`digit + ${by}`, digit.flatMap((glyphs, value) => glyphs
		.map((glyph, index): [number, number[]] => [glyph, [digit[(value + by + 10) % 10]![index]!]]))));
	/** Takes one from the digit where this runs, and from the ones above it if that is zero. */
	const lend = memo((register: string) => {
		const cells = seeing(cellsOf(register, DIGIT_COLUMNS));
		const step: Lookup = { name: `lend from ${register}`, filter: cells };
		step.rules = [
			{ input: [nonZeroDigit], actions: [[0, shiftDigits(-1)]] },
			{ input: [digit[0]!, cells], actions: [[1, step], [0, machine.setter(9)]] },
		];
		return step;
	});
	/** Adds one to the digit where this runs, and to the ones above it if that carries. */
	const incrementDigit = memo((register: string) => {
		const cells = seeing(cellsOf(register, DIGIT_COLUMNS));
		const step: Lookup = { name: `increment digit of ${register}`, filter: [...cells, ...columnEnd] };
		step.rules = [
			{ input: [digit.slice(0, 9).flat()], actions: [[0, bump]] },
			{ input: [digit[9]!, cells], actions: [[1, step], [0, machine.setter(0)]] },
			{ input: [digit[9]!, columnEnd], actions: [[1, bump], [0, machine.setter(0)]] },
		];
		return step;
	});
	const increment = memo((register: string) => {
		const step = incrementDigit(register);
		return machine.proc(`increment ${register}`, [
			{ when: { [`${register}.0`]: '9' }, at: { [`${register}.0`]: step }, call: [settle(register)] },
			{ at: { [`${register}.0`]: step } },
		]);
	});

	// The highest column that differs decides, so later columns overrule earlier ones.
	const compareRules = (less: string, greater: string): Rule[] => pairs.flatMap(([first, second]) => range(3).flatMap((before): Rule[] => {
		let after = before;
		if (first !== second) {
			after = Number(first < second ? less : greater);
		}
		if (after === 0) {
			return [];
		}
		const actions: Rule['actions'] = [[3, machine.setter(after)]];
		if (before !== 0) {
			actions.unshift([0, machine.setter(0)]);
		}
		return [{ input: [sweep[before]!, digit[first]!, digit[second]!, anySweep], actions }];
	}));
	const compareForward = compareRules(LESS, GREATER);
	/** Leaves EQUAL, LESS or GREATER in RESULT. Whoever reads it sets it back to EQUAL. */
	const compare = memo((names: string) => sweepUp(`compare ${names}`, names.split(','), compareForward));
	const compareAB = machine.proc('compare signed', [
		{ when: { [typeOfA]: INT, [typeOfB]: INT }, call: [compare('A,B')] },
		{ when: { [typeOfA]: NEG, [typeOfB]: NEG }, call: [sweepUp('compare B,A', ['A', 'B'], compareRules(GREATER, LESS))] },
		{ when: { [typeOfA]: NEG }, set: { [RESULT]: LESS } },
		{ set: { [RESULT]: GREATER } },
	]);

	// moves each digit up a column, from the top down so none is overwritten before it is read
	const shiftRules = unequalPairs.map(([first, second]): Rule => {
		return { input: [columnStart, digit[first]!, columnStart, digit[second]!], actions: [[3, machine.setter(first)]] };
	});
	const shift = memo((register: string) => sweepDown(`shift ${register}`, [register], shiftRules));

	// Multiplying or dividing by one digit takes a single sweep, which carries the tens or the remainder along.
	const timesRules = range(10).map(times => range(10).flatMap(value => range(times).flatMap((carried): Rule[] => {
		const total = (value * times) + carried;
		const actions: Rule['actions'] = [];
		if (carried > 0) {
			actions.push([0, machine.setter(0)]);
		}
		if (total % 10 !== value) {
			actions.push([1, machine.setter(total % 10)]);
		}
		if (total > 9) {
			actions.push([2, machine.setter(Math.floor(total / 10))]);
		}
		return actions.length > 0 ? [{ input: [sweep[carried]!, digit[value]!, sweep[0]!], actions }] : [];
	})));
	/** Multiplies a register by one digit, and adds what is in S.0. That has to be less than the digit. */
	const timesDigit = (register: string, times: number): Lookup => sweepUp(`${register} *= ${times}`, [register], timesRules[times]!);
	const timesA = memo((times: number) => timesDigit('A', times));
	const quotientRules = (keepsQuotient: boolean): Rule[][] => range(10).map(divisor => range(10).flatMap(value => range(divisor).flatMap((carried): Rule[] => {
		const total = (10 * carried) + value;
		const quotient = keepsQuotient ? Math.floor(total / divisor) : 0;
		const actions: Rule['actions'] = [];
		if (carried > 0) {
			actions.push([2, machine.setter(0)]);
		}
		if (quotient !== value) {
			actions.push([1, machine.setter(quotient)]);
		}
		if (total % divisor > 0) {
			actions.push([0, machine.setter(total % divisor)]);
		}
		return actions.length > 0 ? [{ input: [sweep[0]!, digit[value]!, sweep[carried]!], actions }] : [];
	})));
	const [divideRulesFor, moduloRulesFor] = [quotientRules(true), quotientRules(false)] as [Rule[][], Rule[][]];
	/** Divides a register by one digit and leaves the remainder in S.0. */
	const divideDigit = (register: string, divisor: number): Lookup => sweepDown(`${register} //= ${divisor}`, [register], divideRulesFor[divisor]!);
	const divideByDigit = memo((divisor: number) => divideDigit('A', divisor));
	/** The same, but A becomes 0 instead of the quotient. */
	const moduloDigit = memo((divisor: number) => sweepDown(`A %= ${divisor}`, ['A'], moduloRulesFor[divisor]!));
	const takeRemainder = memo((register: string) => machine.proc(`${register} = remainder`, NON_ZERO.map((value) => {
		return { when: { 'S.0': value }, set: { 'S.0': '0', [`${register}.0`]: value } };
	})));
	const whenDigit = (cell: string, callsFor: (value: number) => Lookup[], from = 0): ProcRule[] => range(10).slice(from).map((value) => {
		return { when: { [cell]: String(value) }, call: callsFor(value) };
	});

	const multiplyBy = (times: number): Lookup[] => {
		if (times === 0) {
			return [clear('A')];
		}
		return times === 1 ? [] : [timesA(times), settle('A')];
	};
	const multiplyColumn = memo((column: number) => machine.proc(`multiply ${column}`, range(10).flatMap((times): ProcRule[] => {
		const adds = times === 0 ? [] : [...range(times).map(() => add('R,A')), settle('R')];
		const again: ProcRule = { when: { [STARTED]: YES, [`B.${column}`]: String(times) }, call: [makeRoom('R'), shift('R'), assign('R.0:0'), ...adds] };
		return times === 0 ? [again] : [again, { when: { [`B.${column}`]: String(times) }, set: { [STARTED]: YES }, call: adds }];
	})));
	const multiplyLong = sequence('multiply long', [
		allocate('R'),
		clear('R'),
		byWidth('multiply by each digit', width => range(width).toReversed().map(column => multiplyColumn(column))),
		copyDigits('R>A'),
	], { [STARTED]: NO });
	const multiply = ifDigits('A *= B', 'B', 1, [
		ifDigits('A *= long B', 'A', 1, [multiplyLong], [machine.proc('A = B * digit', whenDigit('A.0', value => [copyDigits('B>A'), ...multiplyBy(value)]))]),
	], [machine.proc('A *= digit', whenDigit('B.0', value => multiplyBy(value)))]);

	// Long division leaves the quotient in A and the remainder in R. R loses B until it goes below zero.
	const countSteps = range(10).map((count): Lookup => {
		return { name: `count ${count}` };
	});
	for (const [count, lookup] of countSteps.entries()) {
		machine.define(lookup, [{
			call: [subtract('R,B'), machine.proc(`check ${count}`, [
				{ when: { [RESULT]: NON_ZERO }, set: { [RESULT]: '0', [COUNT]: String(count) }, call: [add('R,B'), assign(`${RESULT}:0`)] },
				{ call: countSteps.slice(count + 1, count + 2) },
			])],
		}]);
	}
	const divideColumn = memo((column: number) => machine.proc(`divide ${column}`, [
		{ when: { [STARTED]: YES }, call: [shift('R'), copyCell(`A.${column}>R.0`), countSteps[0]!, copyCell(`${COUNT}>A.${column}`)] },
		// B has more than one digit, so it does not go into the first digit of A
		{ when: { [`A.${column}`]: NON_ZERO }, set: { [STARTED]: YES }, call: [copyCell(`A.${column}>R.0`), assign(`A.${column}:0`)] },
	]));
	const divideLong = sequence('divide long', [
		allocate('R'),
		clear('R'),
		byWidth('divide each digit', width => range(width).toReversed().map(column => divideColumn(column))),
	], { [STARTED]: NO });
	// With as many digits as there are, B goes into A less than ten times, and then taking it off that often is quicker.
	const takeOff = range(10).map((count): Lookup => {
		return { name: `take off ${count}` };
	});
	for (const [count, lookup] of takeOff.entries()) {
		machine.define(lookup, [{
			call: [subtract('A,B'), machine.proc(`took off ${count}`, [
				{ when: { [RESULT]: NON_ZERO }, set: { [RESULT]: '0' }, call: [add('A,B'), assign(`${RESULT}:0`)] },
				{ call: takeOff.slice(count + 1, count + 2) },
			])],
		}]);
	}
	const divideBoth = ifDigits('divide by B', 'B', 1, [divideLong], [
		allocate('R'),
		clear('R'),
		machine.proc('divide by small B', whenDigit('B.0', value => [divideByDigit(value)], 2)),
		takeRemainder('R'),
	]);
	const guardZero = (name: string, work: Lookup): Lookup => ifDigits(name, 'B', 0, [work], [assign(`${typeOfA}:${typed('division')[0]!}`)]);

	const nonZeroA = DIGIT_COLUMNS.flatMap(column => machine.valueGlyphs(`A.${column}`, NON_ZERO));
	/** Turns -0 into 0. */
	const normalize = raw('normalize A', [machine.head, ...seeing([typeOfA]), ...nonZeroA, ...columnEnd], [
		{ input: [head, machine.valueGlyphs(typeOfA, NEG), columnEnd], actions: [[1, machine.setter(TYPES.indexOf('int'))]] },
	]);
	const flipSign = machine.proc('flip sign', [
		{ when: { [typeOfA]: INT }, set: setType('neg'), call: [normalize] },
		{ when: { [typeOfA]: NEG }, set: setType('int') },
	]);
	const addDigits = sequence('add digits', [add('A,B'), settle('A')]);
	const fixSign = machine.proc('fix sign', [
		{ when: { [RESULT]: NON_ZERO }, set: { [RESULT]: '0' }, call: [complementA, flipSign] },
		{ when: { [typeOfA]: NEG }, call: [normalize] },
	]);
	const subtractDigits = sequence('subtract digits', [subtract('A,B'), fixSign]);
	const bySigns = (name: string, same: Lookup, different: Lookup): Lookup => machine.proc(name, [
		{ when: { [typeOfA]: INT, [typeOfB]: INT }, call: [same] },
		{ when: { [typeOfA]: NEG, [typeOfB]: NEG }, call: [same] },
		{ call: [different] },
	]);
	const multiplySigned = sequence('multiply signed', [multiply, machine.proc('sign product', [
		{ when: { [typeOfB]: NEG }, call: [flipSign] },
		{ when: { [typeOfA]: NEG }, call: [normalize] },
	])]);
	/** When A is smaller than B there is nothing to divide. */
	const divideUnlessLess = (name: string, less: Lookup[], calls: Lookup[]): Lookup[] => [compare('A,B'), machine.proc(name, [
		{ when: { [RESULT]: LESS }, set: { [RESULT]: EQUAL }, call: less },
		{ set: { [RESULT]: EQUAL }, call: calls },
	])];
	const divide = guardZero('A //= B', machine.proc('divide signed', [
		{
			when: { [typeOfA]: INT, [typeOfB]: INT },
			call: [ifDigits('A //= positive B', 'B', 1, divideUnlessLess('quotient of A,B', [clear('A')], [divideLong]), [
				machine.proc('A //= digit', whenDigit('B.0', value => [divideByDigit(value), assign('S.0:0')], 2)),
			])],
		},
		{ when: { [typeOfA]: NEG, [typeOfB]: NEG }, set: setType('int'), call: [divideBoth] },
		// rounds down, so a negative quotient with a remainder is one lower
		{ set: setType('neg'), call: [divideBoth, ifDigits('round down', 'R', 0, [increment('A')], [normalize])] },
	]));
	const remainderLong = sequence('remainder long', divideUnlessLess('remainder of A,B', [], [divideLong, copyDigits('R>A')]));
	const modulo = guardZero('A %= B', machine.proc('modulo signed', [
		{
			when: { [typeOfA]: INT, [typeOfB]: INT },
			call: [ifDigits('A %= positive B', 'B', 1, [byWidth('remainder by width', width => [machine.proc(`remainder at ${width}`, [
				{ when: { [`B.${width - 1}`]: NON_ZERO }, call: [takeOff[0]!] },
				{ call: [remainderLong] },
			])])], [
				machine.proc('A %= digit', whenDigit('B.0', value => [moduloDigit(value), takeRemainder('A')], 1)),
			])],
		},
		{ when: { [typeOfA]: NEG, [typeOfB]: NEG }, call: [divideBoth, copyDigits('R>A'), normalize] },
		// the result takes the divisor's sign
		...[INT, NEG].map((sign): ProcRule => {
			return {
				when: { [typeOfB]: sign },
				set: { [typeOfA]: sign[0]! },
				call: [divideBoth, copyDigits('R>A'), ifDigits(`wrap around ${sign[0]}`, 'A', 0, [subtractFromB], [normalize])],
			};
		}),
	]));

	// ---- text of strings --------------------------------------------------------------------------------------------

	// The text of a string stays in the program, so whatever needs it sends a cursor there, which walks along it.
	const plainText = (['double', 'single'] as const).flatMap(variant => CHARACTERS
		.filter(char => char !== QUOTES[variant] && char !== '\\')
		.map(char => [char, variantOf(variant, char)] as const));
	const escapedText = escaped.flatMap(({ glyphs }) => glyphs.entries().map(([char, glyph]) => [ESCAPES[char]!, glyph] as const).toArray());
	const makeTextCursor = (name: string): TextCursor => {
		const [begin, end] = [machine.mark(`${name} start`), machine.mark(`${name} end`)];
		const at = new Map(TEXT_CHARACTERS.map(char => [char, machine.mark(`${name} ${char}`)]));
		const all = [begin, end, ...at.values()];
		const place = replace(`place ${name}`, [...plainText, ...escapedText].map(([char, glyph]) => [glyph, [glyph, at.get(char)!]]));
		const moveOn = raw(`move ${name}`, all, [
			{ input: [all, escaped.map(({ lead }) => lead), escapedGlyphs], actions: [[2, place], [0, remove]] },
			{ input: [all, plainText.map(([, glyph]) => glyph)], actions: [[1, place], [0, remove]] },
			{ input: [all], actions: [[0, replace(`end ${name}`, all.map(glyph => [glyph, [end]]))]] },
		]);
		return { begin, end, at, all, move: { ...moveOn, seesText: true } };
	};
	const [firstCursor, secondCursor] = [makeTextCursor('cursor'), makeTextCursor('second cursor')];
	/** Puts a cursor at the start of the string whose number is in a register. */
	const findText = (register: string, { begin }: TextCursor): Lookup => {
		const place = replace(`cursor for ${register}`, textStarts.map(glyph => [glyph, [glyph, begin]]));
		return raw(
			`find text of ${register}`,
			[machine.head, ...seeing([`${register}.0`, `${register}.1`]), ...textStarts],
			strings.map((_, index): Rule => {
				const number = Object.entries(twoDigits(index, register)).map(([cell, value]) => machine.valueGlyphs(cell, value));
				// strings have their numbers in the order that they are in the program
				const before = range(index).map(() => textStarts);
				return { input: [head, ...number, ...before, [textStarts[index]!]], actions: [[3 + index, place]] };
			}),
		);
	};
	const walking = machine.valueGlyphs(STARTED, YES);
	/** Repeats a step for as long as STARTED says so. */
	const whileWalking = (name: string, step: Lookup): Lookup => {
		let loop = step;
		for (const level of range(3)) {
			const inner = loop;
			loop = machine.proc(`${name} ${level}`, [{ when: { [STARTED]: YES }, call: range(8).map(() => inner) }]);
		}
		return loop;
	};
	const textOrder = ({ end, at }: TextCursor): number[] => [end, ...TEXT_CHARACTERS.map(char => at.get(char)!)];
	// Joined strings are kept in buffers after the tokens. A buffer is a row of pieces, which are strings of the program
	// and single characters, with a cut after each string that ends there. The value is the number of the buffer and that of
	// the cut. So adding to a string that nothing was added to yet only takes new pieces and a cut, and the old one stays.
	const pieceNames = [...strings, ...PIECE_CHARACTERS];
	const pieces = pieceNames.map(name => machine.mark(`piece ${name}`));
	const bufferStart = machine.mark('buffer start');
	const buffersEnd = machine.mark('buffers end');
	const cut = machine.mark('cut');
	const isJoined = (register: string): Record<string, string | string[]> => {
		return { [type(register)]: typed('str'), [`${register}.1`]: JOINED_DIGITS };
	};
	const isText = (register: string): Record<string, string | string[]> => {
		return { [type(register)]: typed('str'), [`${register}.1`]: [...LITERAL_TENS, ...JOINED_DIGITS] };
	};
	/** Walks along the pieces of a joined string. Its glyph says which piece it is at. */
	const makeReader = (name: string): Reader => {
		const [begin, end, stop] = [machine.mark(`${name} start`), machine.mark(`${name} end`), machine.mark(`stop of ${name}`)];
		const at = pieceNames.map(piece => machine.mark(`${name} at ${piece}`));
		const all = [begin, end, ...at];
		const advanceReader = raw(`advance ${name}`, [...all, ...pieces, stop], [
			{ input: [all, pieces], actions: [[1, replace(`place ${name}`, pieces.map((glyph, index) => [glyph, [glyph, at[index]!]]))], [0, remove]] },
			{ input: [all, [stop]], actions: [[0, replace(`end ${name}`, all.map(glyph => [glyph, [end]]))]] },
		]);
		// It first turns into the number of the cut, because the cuts of other buffers are in the way of seeing both.
		const ones = range(10).map(value => machine.mark(`${name} for ${value}`));
		const cuts = range(CUTS + 1).map(count => machine.mark(`${name} for cut ${count}`));
		const placeOnes = ones.map((glyph, value) => replace(`${name} ones ${value}`, [[begin, [glyph]]]));
		const placeTens = JOINED_DIGITS.map((_, tens) => replace(`${name} tens ${tens}`, ones.flatMap((glyph, value): [number, number[]][] => {
			const count = (10 * tens) + value;
			return count > CUTS ? [] : [[glyph, [cuts[count]!]]];
		})));
		const placeStop = replace(`place stop of ${name}`, [[cut, [cut, stop]]]);
		const restart = replace(`restart ${name}`, cuts.map(glyph => [glyph, [begin]]));
		const findCut = raw(`find cut for ${name}`, [...cuts, cut], range(CUTS).map((index): Rule => {
			return { input: [[cuts[index + 1]!], ...range(index + 1).map(() => [cut])], actions: [[index + 1, placeStop], [0, restart]] };
		}));
		const placeStart = replace(`${name} in buffer`, [[bufferStart, [bufferStart, begin]]]);
		const read = memo((register: string) => {
			const [low, tens, buffer, tenBuffers] = range(4).map(column => `${register}.${column}`) as [string, string, string, string];
			const atBuffer = (index: number, digits: GlyphSet[]): Rule => {
				return { input: [head, ...digits, ...range(index + 1).map(() => [bufferStart])], actions: [[digits.length + index + 1, placeStart]] };
			};
			return sequence(`${name} to ${register}`, [
				raw(`find buffer of ${register}`, [machine.head, ...seeing([buffer, tenBuffers]), bufferStart], range(TEXTS).flatMap((index): Rule[] => {
					const digits = [machine.valueGlyphs(buffer, String(index % 10)), machine.valueGlyphs(tenBuffers, String(Math.floor(index / 10)))];
					// there is only a column for tens once something needed it
					return [atBuffer(index, digits), ...(index < 10 ? [atBuffer(index, digits.slice(0, 1))] : [])];
				})),
				raw(`${name} ones of ${register}`, [machine.head, ...seeing([low]), begin], placeOnes.map((lookup, value): Rule => {
					return { input: [head, machine.valueGlyphs(low, String(value)), [begin]], actions: [[2, lookup]] };
				})),
				raw(`${name} tens of ${register}`, [machine.head, ...seeing([tens]), ...ones], placeTens.map((lookup, index): Rule => {
					return { input: [head, machine.valueGlyphs(tens, JOINED_DIGITS[index]!), ones], actions: [[2, lookup]] };
				})),
				raw(`${name} at cut`, [machine.head, ...cuts], [{ input: [head, cuts], actions: [[1, findCut]] }]),
				raw(`first piece for ${name}`, [machine.head, begin], [{ input: [head, [begin]], actions: [[1, advanceReader]] }]),
			]);
		});
		return { begin, end, at, all, stop, advance: advanceReader, read };
	};
	const [reader, secondReader] = [makeReader('reader'), makeReader('second reader')];

	/** What the nearer cursor turns into once the order is known. */
	const outcomes = new Map([EQUAL, LESS, GREATER].map(result => [result, machine.mark(`outcome ${result}`)]));
	const cursorPairs = [
		{ near: firstCursor, far: secondCursor, less: LESS, greater: GREATER },
		{ near: secondCursor, far: firstCursor, less: GREATER, greater: LESS },
	];
	// this starts at a cursor and not at HEAD, because every rule that is tried has to look past the whole program from there
	const compareAtCursor = raw('compare at cursor', [...firstCursor.all, ...secondCursor.all], cursorPairs.flatMap(({ near, far, less, greater }): Rule[] => {
		const [nearer, further] = [textOrder(near), textOrder(far)];
		const settleOn = (result: string): Rule['actions'] => [[1, remove], [0, replace(`outcome ${result}`, nearer.map(glyph => [glyph, [outcomes.get(result)!]]))]];
		return [
			...TEXT_CHARACTERS.map((char): Rule => {
				return { input: [[near.at.get(char)!], [far.at.get(char)!]], actions: [[1, far.move], [0, near.move]] };
			}),
			{ input: [[near.end], [far.end]], actions: settleOn(EQUAL) },
			...nearer.slice(0, -1).map((glyph, index): Rule => {
				return { input: [[glyph], further.slice(index + 1)], actions: settleOn(less) };
			}),
			{ input: [nearer, further], actions: settleOn(greater) },
		];
	}));
	const compareCharacters = raw('compare characters', [machine.head, ...walking, ...columnEnd, ...firstCursor.all, ...secondCursor.all, ...outcomes.values()], [
		{ input: [head, walking, columnEnd, [...firstCursor.all, ...secondCursor.all]], actions: [[3, compareAtCursor]] },
		...outcomes.entries().map(([result, glyph]): Rule => {
			return { input: [head, walking, columnEnd, [glyph]], actions: [[3, remove], [2, machine.setter(Number(result))], [1, machine.setter(0)]] };
		}),
	]);
	const leaveStart = (cursor: TextCursor): Lookup => raw('leave start of text', [machine.head, cursor.begin], [{ input: [head, [cursor.begin]], actions: [[1, cursor.move]] }]);
	/** How one side of a comparison gets its characters. A joined string sends its cursor to one piece after the other. */
	const makeSide = (register: string, cursor: TextCursor, { end, at, all, stop, advance: advanceReader, read }: Reader): { open: Lookup; refill: Lookup; close: Lookup; } => {
		const place = replace(`cursor in piece of ${register}`, textStarts.map(glyph => [glyph, [glyph, cursor.begin]]));
		const refill: Lookup = { name: `refill ${register}` };
		const startPiece = raw(`start piece of ${register}`, [machine.head, end, ...at, ...textStarts], [
			...at.map((glyph, index): Rule => {
				if (index < STRINGS) {
					// the string can be empty, and then the next piece has to follow
					return { input: [head, [glyph], ...range(index).map(() => textStarts), [textStarts[index]!]], actions: [[2 + index, place], [0, leaveStart(cursor)], [0, refill]] };
				}
				return { input: [head, [glyph]], actions: [[1, replace(`cursor at ${pieceNames[index]!} of ${register}`, [[glyph, [glyph, cursor.at.get(pieceNames[index]!)!]]])]] };
			}),
			{ input: [head, [end]], actions: [[1, replace(`cursor at end of ${register}`, [[end, [end, cursor.end]]])]] },
		]);
		refill.filter = [machine.head, ...all, cursor.end];
		refill.rules = [{ input: [head, at, [cursor.end]], actions: [[2, remove], [1, advanceReader], [0, startPiece]] }];
		return {
			refill,
			open: machine.proc(`open ${register}`, [
				{ when: isJoined(register), call: [read(register), startPiece] },
				{ call: [findText(register, cursor), leaveStart(cursor)] },
			]),
			close: machine.proc(`close ${register}`, [{
				when: isJoined(register),
				call: [raw(`remove reader of ${register}`, [machine.head, ...all, stop], [{ input: [head, all, [stop]], actions: [[2, remove], [1, remove]] }])],
			}]),
		};
	};
	const sides = [makeSide('A', firstCursor, reader), makeSide('B', secondCursor, secondReader)];
	const refillBoth = sides.map(({ refill }) => refill);
	const comparing = (register: string): Record<string, string | string[]> => {
		return { [type(register)]: typed('str'), [`${register}.1`]: LITERAL_TENS };
	};
	/** Compares two strings, and leaves the result where `compare` does. */
	const compareText = sequence('compare text', [compare('A,B'), machine.proc('compare different strings', [
		{ when: { [RESULT]: EQUAL } },
		{
			set: { [RESULT]: EQUAL, [STARTED]: YES },
			call: [
				...sides.map(({ open }) => open),
				machine.proc('compare by kind', [
					{ when: { ...comparing('A'), ...comparing('B') }, call: [whileWalking('compare text', compareCharacters)] },
					{ call: [whileWalking('compare joined text', sequence('compare next', [...refillBoth, compareCharacters]))] },
				]),
				...sides.map(({ close }) => close),
			],
		},
	])]);
	const countCharacter = raw('count character', [machine.head, ...walking, ...firstCursor.all], [
		{ input: [head, walking, [firstCursor.end]], actions: [[2, remove], [1, machine.setter(0)]] },
		...SHAPES.map((char): Rule => {
			return { input: [head, walking, [firstCursor.at.get(char)!]], actions: [[2, firstCursor.move], ...inOrder(range(Buffer.byteLength(char)).map(() => increment('A')))] };
		}),
		{ input: [head, walking, firstCursor.all], actions: [[2, firstCursor.move], [0, increment('A')]] },
	]);
	/** Adds the length of the text from the first cursor to the end of its string to A. */
	const countText = sequence('count characters', [
		leaveStart(firstCursor),
		whileWalking('count characters', countCharacter),
	], { [STARTED]: YES });
	const measureText = sequence('measure text', [findText('A', firstCursor), machine.proc('A := 0', [{ set: { ...setType('int'), ...twoDigits(0) } }]), countText]);
	const startFirstCursor = replace('cursor in piece', textStarts.map(glyph => [glyph, [glyph, firstCursor.begin]]));

	// ---- operators --------------------------------------------------------------------------------------------------

	// The left operand and the result are in A, and the right operand is in B.
	const errorTypes = typed(...Object.keys(VALUE_ERRORS));
	const errorsFirst: ProcRule[] = [
		{ when: { [typeOfA]: errorTypes } },
		...errorTypes.map((error): ProcRule => {
			return { when: { [typeOfB]: error }, set: { [typeOfA]: error } };
		}),
	];
	const arithmetic = (name: string, work: Lookup): Lookup => machine.proc(name, [
		{ when: { [typeOfA]: NUMBER, [typeOfB]: NUMBER }, call: [work] },
		...errorsFirst,
		{ set: setType('arithmetic') },
	]);
	const OUTCOMES: Record<string, string[]> = {
		'<': [LESS],
		'>': [GREATER],
		'<=': [LESS, EQUAL],
		'>=': [GREATER, EQUAL],
		'==': [EQUAL],
		'~=': [LESS, GREATER],
	};
	const setTruth = memo((op: string) => machine.proc(`truth of ${op}`, [
		{ when: { [RESULT]: OUTCOMES[op]! }, set: { ...setType('true'), [RESULT]: EQUAL } },
		{ set: { ...setType('false'), [RESULT]: EQUAL } },
	]));
	const areTexts = { ...isText('A'), ...isText('B') };
	const ordering = (name: string): Lookup => machine.proc(name, [
		{ when: { [typeOfA]: NUMBER, [typeOfB]: NUMBER }, call: [compareAB, setTruth(name)] },
		{ when: areTexts, call: [compareText, setTruth(name)] },
		...errorsFirst,
		{ set: setType('comparison') },
	]);
	const equality = (name: string, same: string, different: string): Lookup => {
		const truth = setTruth(name);
		return machine.proc(name, [
			...[INT, NEG].map((sign): ProcRule => {
				return { when: { [typeOfA]: sign, [typeOfB]: sign }, call: [compare('A,B'), truth] };
			}),
			...errorsFirst,
			{ when: areTexts, call: [compareText, truth] },
			{ when: { [typeOfA]: typed('str'), [typeOfB]: typed('str') }, call: [compare('A,B'), truth] },
			...FALSY.concat('true').map((value): ProcRule => {
				return { when: { [typeOfA]: typed(value), [typeOfB]: typed(value) }, set: setType(same) };
			}),
			{ set: setType(different) },
		]);
	};
	const operations: Record<string, Lookup> = {
		'+': arithmetic('+', bySigns('add signed', addDigits, subtractDigits)),
		'-': arithmetic('-', bySigns('subtract signed', subtractDigits, addDigits)),
		'*': arithmetic('*', multiplySigned),
		'//': arithmetic('//', divide),
		'%': arithmetic('%', modulo),
		'<': ordering('<'),
		'>': ordering('>'),
		'<=': ordering('<='),
		'>=': ordering('>='),
		'==': equality('==', 'true', 'false'),
		'~=': equality('~=', 'false', 'true'),
		'and': machine.proc('and', [{ when: { [typeOfA]: [...typed(...FALSY), ...errorTypes] } }, { call: [copy('B>A')] }]),
		'or': machine.proc('or', [{ when: { [typeOfA]: typed(...FALSY) }, call: [copy('B>A')] }]),
		'neg': machine.proc('neg', [
			{ when: { [typeOfA]: NUMBER }, call: [flipSign] },
			{ when: { [typeOfA]: errorTypes } },
			{ set: setType('arithmetic') },
		]),
		'not': machine.proc('not', [
			{ when: { [typeOfA]: typed(...FALSY) }, set: setType('true') },
			{ when: { [typeOfA]: errorTypes } },
			{ set: setType('false') },
		]),
	};

	// An operator whose right side is not a single value waits on the stack, together with its left side.
	const saveTop = saved.map(cell => machine.proc(`${cell} := TOP`, OPERATORS.map((op) => {
		return { when: { TOP: op }, set: { [cell]: op } };
	})));
	const loadTop = saved.map(cell => machine.proc(`TOP := ${cell}`, OPERATORS.map((op) => {
		// a call looks for these anywhere on the stack, so none can be left behind
		const clear = DECIDED.includes(op) ? { [cell]: 'none' } : {};
		return { when: { [cell]: op }, set: { TOP: op, ...clear } };
	})));
	const pushFrame = (name: string, extra: (depth: number) => Lookup[]): Lookup => machine.proc(name, [
		...range(STACK_DEPTH).map((depth): ProcRule => {
			return {
				when: { DEPTH: String(depth) },
				set: { DEPTH: String(depth + 1) },
				// nothing is on top of an empty stack, so there is nothing to save
				call: [...extra(depth), ...(depth === 0 ? [] : [allocate(saved[depth]!), saveTop[depth]!])],
			};
		}),
		{ call: [raise('deep')] },
	]);
	const pushUnary = pushFrame('push operator', () => []);
	const pushBinary = pushFrame('push operator and A', depth => [allocate(`STACK${depth}`), copy(`A>STACK${depth}`)]);
	const push = (op: string): Lookup[] => [BINARY.includes(op) || DECIDED.includes(op) || op === 'byte' ? pushBinary : pushUnary, assign(`TOP:${op}`)];
	const falsy = typed(...FALSY);
	const pushLogic: Record<string, Lookup> = {
		and: machine.proc('push and', [
			{ when: { [typeOfA]: [...falsy, ...errorTypes] }, call: push('and decided') },
			{ call: push('and') },
		]),
		or: machine.proc('push or', [
			{ when: { [typeOfA]: falsy }, call: push('or') },
			{ call: push('or decided') },
		]),
	};
	const popFrame = machine.proc('pop frame', range(STACK_DEPTH).map((depth) => {
		return {
			when: { DEPTH: String(depth + 1) },
			set: { DEPTH: String(depth) },
			call: [depth === 0 ? assign('TOP:none') : loadTop[depth]!],
		};
	}));
	const loadLeft = machine.proc('load left side', range(STACK_DEPTH).map((depth) => {
		return { when: { DEPTH: String(depth + 1) }, call: [copy(`STACK${depth}>A`)] };
	}));

	// ---- printing ---------------------------------------------------------------------------------------------------

	const writeDigit = memo((value: number) => writeText(String(value)));
	const printDigit = (column: number): Lookup => raw(
		`print digit ${column}`,
		[machine.head, ...seeing(['LINE', STARTED, `A.${column}`])],
		range(10).map((value): Rule => {
			const isLeadingZero = value === 0 && column > 0;
			return {
				input: [head, [line], isLeadingZero ? machine.valueGlyphs(STARTED, YES) : seeing([STARTED]), digit[value]!],
				actions: [[2, machine.setter(1)], [1, writeDigit(value)]],
			};
		}),
	);
	const digitPrinters = range(DIGITS).map(column => printDigit(column));
	const [onesOfA, tensOfA] = lowCells('A');
	/** Prints the last two digits in one go. */
	const printPair = (stop: GlyphSet[]): Rule[] => range(100).map((value): Rule => {
		const [ones, tens] = [value % 10, Math.floor(value / 10)];
		const isShort = stop.length > 0 && tens === 0;
		return {
			input: [head, [line], [onesOfA[ones]!], [tensOfA[tens]!], ...stop],
			actions: isShort ? [[1, writeDigit(ones)]] : [[1, writeDigit(tens)], [2, writeDigit(ones)]],
		};
	});
	const lastDigits = [machine.head, line, ...onesOfA, ...tensOfA];
	const printLong = sequence('print long integer', [
		byWidth('print digits', width => digitPrinters.slice(INITIAL_DIGITS, width).toReversed()),
		raw('print last digits', lastDigits, printPair([])),
	], { [STARTED]: NO });
	const printInteger = raw('print integer', [
		...lastDigits,
		...seeingValues(cellsOf('A', DIGIT_COLUMNS.slice(INITIAL_DIGITS)), range(10).slice(1)),
		...columnEnd,
	], [...printPair([columnEnd]), { input: [head], actions: [[0, printLong]] }]);
	const writeString = strings.map((name, index) => write(name, [references[index]!]));
	const printString = strings.map((name, index) => machine.proc(`print ${name}`, [{ at: { LINE: writeString[index]! } }]));
	const arrayIs = (array: number): Record<string, string | string[]> => {
		return { [typeOfA]: typed('str'), ...twoDigits(STRINGS + array) };
	};
	const isArray = { [typeOfA]: typed('str'), 'A.1': ARRAY_TENS };
	const printValue = machine.proc('print value', [
		{ when: isArray, call: [raise('array')] },
		{ when: { [typeOfA]: INT }, call: [printInteger] },
		{ when: { [typeOfA]: NEG }, call: [print('-'), printInteger] },
		...['nil', 'true', 'false'].map((word): ProcRule => {
			return { when: { [typeOfA]: typed(word) }, call: [print(word)] };
		}),
		...strings.map((_, index): ProcRule => {
			return { when: { [typeOfA]: typed('str'), ...twoDigits(index) }, call: [printString[index]!] };
		}),
	]);
	const raiseErrors = Object.keys(VALUE_ERRORS).map((error): ProcRule => {
		return { when: { [typeOfA]: typed(error) }, call: [raise(error)] };
	});

	// ---- values -----------------------------------------------------------------------------------------------------

	const loadVariable = memo((register: string) => machine.proc(`load variable to ${register}`, slots.map((slot) => {
		return { when: { TOKEN: [...endingWith(`id${slot}`), ...retries.filter(name => name.endsWith(` id${slot}`))] }, call: [copy(`VAR${slot}>${register}`)] };
	})));
	const clearRest = memo((register: string) => ifDigits(`clear rest of ${register}`, register, INITIAL_DIGITS, [
		sweepUp(`clear ${register} above`, [register], clearRules, String(INITIAL_DIGITS)),
	], []));
	const loadInt = memo((register: string) => machine.proc(`load int to ${register}`, ints.map((name, value) => {
		return { when: { TOKEN: endingWith(name) }, set: { ...setType('int', register), ...twoDigits(value, register) }, call: [clearRest(register)] };
	})));
	const loadDigits = memo((register: string) => {
		const lookup: Lookup = { name: `load digits to ${register}` };
		return machine.define(lookup, range(10).map((value) => {
			return {
				when: { TOKEN: `digit${value}` },
				call: [makeRoom(register), shift(register), assign(`${register}.0:${value}`), next, lookup],
			};
		}));
	});
	/** Loads the value that starts at the current token, and moves past it. */
	const loadValue = memo((register: string) => machine.proc(`load value to ${register}`, [
		{ when: { TOKEN: ints }, call: [loadInt(register), next, loadDigits(register)] },
		{ when: { TOKEN: identifiers }, call: [loadVariable(register), next] },
		...strings.map((name, index): ProcRule => {
			return { when: { TOKEN: name }, set: { ...setType('str', register), ...twoDigits(index, register) }, call: [clearRest(register), next] };
		}),
		...['nil', 'true', 'false'].map((word): ProcRule => {
			return { when: { TOKEN: word }, set: setType(word, register), call: [next] };
		}),
	]));

	// ---- loops ------------------------------------------------------------------------------------------------------

	const statement = { MODE: 'statement' };
	const syntaxError: ProcRule = { call: [raise('syntax')] };

	const storeA = (cell: string, set?: Record<string, string>): Lookup => machine.proc(`${cell} = A`, slots.map((slot) => {
		return { when: { [cell]: String(slot) }, set, call: [copy(`A>VAR${slot}`)] };
	}));
	/** Runs a lookup made for the loop's variable, and for whether the loop has a step other than 1. */
	const byLoopVariable = (name: string, depth: number, callsFor: (slot: number, hasStep: boolean) => Lookup[], others: ProcRule[] = []): Lookup => machine.proc(
		`${name} ${depth}`,
		[...[false, true].flatMap(hasStep => slots.map((slot) => {
			return { when: { [loopVariables[depth]!]: hasStep ? stepped(slot) : String(slot) }, call: callsFor(slot, hasStep) };
		})), ...others],
	);
	/** Compares the limit with the variable, so LESS means that a loop that counts up has gone past it. */
	const compareLimit = memo((names: string) => {
		const [limit, variable] = names.split(',') as [string, string];
		const slow: ProcRule = { call: [allocate('B'), copy(`${limit}>A`), copy(`${variable}>B`), compareAB] };
		// loops in functions are rarer, but not because they are deeper
		const isCommon = rarity(names.replace(/[5-8]/, depth => String(Number(depth) - MAIN_DEPTH))) <= MAX_LIMIT_RARITY;
		return machine.proc(`compare ${names} signed`, isCommon
			? [{ when: { [type(limit)]: INT, [type(variable)]: INT }, call: [compare(names)] }, slow]
			: [slow]);
	});
	const checkStep = (name: string, depth: number, go: Lookup, stop: Lookup): Lookup => machine.proc(`${name} with step ${depth}`, [
		{ when: { [type(`STEP${depth}`)]: INT, [RESULT]: LESS }, set: { [RESULT]: EQUAL }, call: [stop] },
		{ when: { [type(`STEP${depth}`)]: NEG, [RESULT]: GREATER }, set: { [RESULT]: EQUAL }, call: [stop] },
		{ set: { [RESULT]: EQUAL }, call: [go] },
	]);
	const enterLoop = depths.map((depth) => {
		const checkEntry = machine.proc(`enter check ${depth}`, [
			{ when: { [RESULT]: LESS }, set: { [RESULT]: EQUAL }, call: [exitLoop[depth]!] },
			{ set: { [RESULT]: EQUAL }, call: [next] },
		]);
		const checkSteppedEntry = checkStep('enter', depth, next, exitLoop[depth]!);
		return byLoopVariable('enter loop', depth, (slot, hasStep) => [compareLimit(`LIMIT${depth},VAR${slot}`), hasStep ? checkSteppedEntry : checkEntry]);
	});
	const countUp = memo((slot: number) => machine.proc(`count up ${slot}`, [
		{ when: { [type(`VAR${slot}`)]: INT }, call: [increment(`VAR${slot}`)] },
		{ call: [allocate('B'), copy(`VAR${slot}>A`), clear('B'), machine.proc('B := 1', [{ set: { ...setType('int', 'B'), 'B.0': '1' } }]), operations['+']!, copy(`A>VAR${slot}`)] },
	]));
	const finishLoop = depths.map(depth => sequence(`finish loop ${depth}`, [leaveLoop[depth]!, nextStatement]));
	const stepUp = machine.proc('step up', slots.map((slot): ProcRule => {
		const register = `VAR${slot}`;
		const [ones, tens] = lowCells(register);
		const isInt = machine.valueGlyphs(type(register), INT);
		return {
			when: { TOKEN: countEnds.map(names => names[slot]!) },
			call: [raw(`step up ${slot}`, [machine.head, ...isInt, ...ones, ...tens], [
				{ input: [head, isInt, ones.slice(0, 9)], actions: [[2, bump]] },
				{ input: [head, isInt, ones, tens.slice(0, 9)], actions: [[3, bump], [2, machine.setter(0)]] },
				{ input: [head], actions: [[0, countUp(slot)]] },
			])],
		};
	}));
	/** Takes one from the number of times that a loop still has to run, or ends it if that is zero. */
	const countDown = (name: string, depth: number, stop: Lookup[]): Lookup => {
		const register = `LIMIT${depth}`;
		const [ones, tens] = lowCells(register);
		const higher = seeingValues(cellsOf(register, DIGIT_COLUMNS.slice(INITIAL_DIGITS)), range(10).slice(1));
		const go: Rule['actions'] = [[0, stepUp], [0, jumpBack[depth]!]];
		const lendFrom = lend(register);
		return raw(`${name} ${depth}`, [machine.head, ...ones, ...tens, ...higher, ...columnEnd], [
			{ input: [head, ones.slice(1)], actions: [[1, shiftDigits(-1)], ...go] },
			{ input: [head, ones, tens.slice(1)], actions: [[2, shiftDigits(-1)], [1, machine.setter(9)], ...go] },
			{ input: [head, ones, tens, higher], actions: [[1, lendFrom], ...go] },
			{ input: [head], actions: inOrder(stop) },
		]);
	};

	const repeatEach = depths.map((depth): Lookup => {
		return { name: `repeat each ${depth}` };
	});
	const repeatLoop = depths.map((depth) => {
		const checkSteppedRepeat = checkStep('repeat', depth, jumpBack[depth]!, finishLoop[depth]!);
		return byLoopVariable('repeat loop', depth, (slot, hasStep) => {
			if (hasStep) {
				return [copy(`VAR${slot}>A`), copy(`STEP${depth}>B`), operations['+']!, copy(`A>VAR${slot}`), compareLimit(`LIMIT${depth},VAR${slot}`), checkSteppedRepeat];
			}
			return [compareLimit(`LIMIT${depth},VAR${slot}`), machine.proc(`repeat check ${depth} ${slot}`, [
				{ when: { [RESULT]: GREATER }, set: { [RESULT]: EQUAL }, call: [countUp(slot), jumpBack[depth]!] },
				{ set: { [RESULT]: EQUAL }, call: [finishLoop[depth]!] },
			])];
		}, [{ when: { [loopVariables[depth]!]: slots.map(slot => ofArray(slot)) }, call: [repeatEach[depth]!] }]);
	});
	const leaveMarked = machine.proc('leave marked loop', exits.map((name, depth) => {
		return { when: { PC: name }, call: [exitLoop[depth]!] };
	}));
	// loops that are done are switched off, so the nearest one that is not is the innermost
	const markInnermost = raw('mark innermost loop', [...pcGlyphs, ...pointsOn], depths.map((depth): Rule => {
		return { back: [[pointsOn[depth]!]], input: [regions, pc], actions: toExit[depth]! };
	}));
	const breakLoop = sequence('break', [
		machine.proc('find loop to leave', [{ at: { REGION: markInnermost } }]),
		machine.proc('leave loop from inside', [
			{ when: { PC: exits.slice(0, MAIN_DEPTH) }, call: [machine.proc('break outside functions', [
				{ when: { LEVEL: range(CALL_DEPTH + 1).slice(1).map(String) }, call: [raise('syntax')] },
				{ call: [leaveMarked] },
			])] },
			{ when: { PC: exits }, call: [leaveMarked] },
			{ call: [raise('syntax')] },
		]),
	]);
	const quickEnds = countEnds.map(names => names.filter(name => rarity(name) <= MAX_COUNT_RARITY));
	const quickBlockEnds = depths.map(depth => [`else${depth}`, alternatives[depth]!].filter(name => nextTokens.common.includes(name)));
	const quickWhileEnds = depths.map(depth => [`endwhile${depth}`].filter(name => nextTokens.common.includes(name)));
	const quickExits = exits.slice(0, MAIN_DEPTH);
	// these always lead somewhere else, so the PC does not have to go past them first
	const leadTo = (names: string[], call: Lookup[]): ProcRule[] => (names.length > 0 ? [{ when: { TOKEN: names }, call }] : []);
	const nextStatementToken = readToken('read statement', [...quickExits, ...quickEnds.flat(), ...quickBlockEnds.flat(), ...quickWhileEnds.flat()]);
	const goOnFromEnd = machine.proc('go on from end', depths.flatMap(depth => [
		// after the last time there is one more step, to get past the end
		...leadTo(quickEnds[depth]!, [countDown('count down before', depth, [leaveLoop[depth]!, next, nextStatement])]),
		...leadTo(quickBlockEnds[depth]!, [skipBlock[depth]!]),
		...leadTo(quickWhileEnds[depth]!, [jumpBack[depth]!]),
		...leadTo(quickExits.slice(depth, depth + 1), [exitLoop[depth]!]),
	]));
	machine.define(nextStatement, [{ at: { TOKEN: nextStatementToken }, call: [goOnFromEnd] }]);
	/** Leaves how many more times a loop runs in place of its limit, which is in A. */
	const enterCount = depths.map(depth => machine.proc(`enter count ${depth}`, [
		{ when: { [typeOfA]: NEG }, call: [exitLoop[depth]!] },
		{ call: [copy(`A>LIMIT${depth}`), nextStatement] },
	]));

	// ---- functions --------------------------------------------------------------------------------------------------

	// Arguments go on the stack like the left side of an operator does. The call then swaps each one with the variable that
	// is the parameter, and returning puts the old values back, which is what lets a function call itself.
	const skipFunction = seek('skip function', seekFromPc('pass function', [], ['endfunction']));
	const decided = saved.flatMap(cell => machine.valueGlyphs(cell, DECIDED));
	/** Calls on the side of an `and` or `or` that does not matter are evaluated without running the function. */
	const ifMatters = (name: string, yes: Lookup[], no: Lookup[]): Lookup => raw(name, [machine.head, ...decided, ...pc], [
		{ input: [head, decided], actions: inOrder(no) },
		{ input: [head, pc], actions: inOrder(yes) },
	]);
	/** Goes on only if the argument in A is not an error. */
	const checkArgument = (name: string, calls: Lookup[]): Lookup => machine.proc(name, [
		...Object.keys(VALUE_ERRORS).map((error): ProcRule => {
			return { when: { [typeOfA]: typed(error) }, call: [ifMatters(`${name} after ${error}`, [raise(error)], calls)] };
		}),
		{ call: calls },
	]);
	const keepArgument = machine.proc('keep argument', range(STACK_DEPTH).map((depth) => {
		return { when: { DEPTH: String(depth + 1) }, call: [allocate(`STACK${depth}`), copy(`A>STACK${depth}`)] };
	}));

	/** Runs a lookup at each of these glyphs among the tokens. */
	const atTokens = (name: string, glyphs: number[], lookup: Lookup): Lookup => {
		const walk: Lookup = { name: `${name} at tokens`, filter: [...glyphs, eof] };
		walk.rules = [
			{ input: [glyphs, glyphs], actions: [[1, walk], [0, lookup]] },
			{ input: [glyphs], actions: [[0, lookup]] },
		];
		return raw(name, [machine.head, ...glyphs, eof], [{ input: [head, glyphs], actions: [[1, walk]] }]);
	};
	const functionPointsOn = pointsOn.slice(MAIN_DEPTH);
	const holdLoops = pointsHeld.map((held, level) => atTokens(
		`hold loops ${level}`,
		functionPointsOn,
		replace(`hold ${level}`, functionPointsOn.map((glyph, index) => [glyph, [held[index]!]])),
	));
	const releaseLoops = pointsHeld.map((held, level) => atTokens(
		`release loops ${level}`,
		[...functionPointsOn, ...held],
		replace(`release ${level}`, functionPointsOn.flatMap((glyph, index): [number, number[]][] => [
			[glyph, [pointsOff[MAIN_DEPTH + index]!]],
			[held[index]!, [glyph]],
		])),
	));
	/** A loop has one place in memory for its limit, so it cannot start again before it is done. */
	const checkReentry = functionDepths.map((depth, index) => {
		const held = pointsHeld.map(points => points[index]!);
		return machine.proc(`check reentry ${depth}`, [{
			when: { LEVEL: range(CALL_DEPTH + 1).slice(2).map(String) },
			call: [raw(`find held ${depth}`, [machine.head, ...held, eof], [{ input: [head, held], actions: [[0, raise('reentry')]] }])],
		}]);
	});

	// What to do with the value moves out of the way by turning into glyphs that nothing else sees.
	const keptCells = ['THEN', targets[0]!];
	const extraTargets = targets.slice(1);
	const makeKeeper = (name: string): { keep: Lookup; restore: Lookup; } => {
		const { glyphs, values } = machine.cell(name);
		const kept = values.map(value => machine.mark(`kept ${name}=${value}`));
		return {
			// the newest one is right after the cell, so that is the one that gets restored
			keep: machine.proc(`keep ${name}`, [{ when: isPresent(name), at: { [name]: replace(`keep ${name}`, glyphs.map((glyph, value) => [glyph, [glyphs[0]!, kept[value]!]])) } }]),
			restore: raw(`restore ${name}`, [machine.head, ...glyphs, ...kept], [{
				input: [head, glyphs, kept],
				actions: [[2, replace(`restore ${name}`, kept.map((glyph, value) => [glyph, [glyphs[value]!]]))], [1, remove]],
			}]),
		};
	};
	const keepers = keptCells.map(name => makeKeeper(name));
	const targetKeepers = extraTargets.map(name => makeKeeper(name));
	const assigning = numbered('assign', TARGETS);
	const keepContinuation = [
		machine.proc('keep targets', [{ when: { THEN: assigning }, call: targetKeepers.map(({ keep }) => keep) }]),
		...keepers.map(({ keep }) => keep),
	];
	/** While these are evaluated, the values before them are in cells that a function could overwrite. */
	const keepingValues = ['assign1', 'assign2', 'items kept'];
	// the stack must not be used before those values are taken back from it
	const startTakingBack = machine.proc('start taking back', [{ when: { THEN: keepingValues }, set: { MODE: 'take back' } }]);
	const restoreContinuation = [
		...keepers.map(({ restore }) => restore),
		machine.proc('restore targets', [{ when: { THEN: assigning }, call: targetKeepers.map(({ restore }) => restore) }]),
		startTakingBack,
	];

	const jumpTo = slots.map(slot => raw(`jump to function ${slot}`, [machine.head, token(defines[slot]!), eof], [
		{
			input: [head, [token(defines[slot]!)]],
			actions: [[1, replace(`PC at function ${slot}`, [[token(defines[slot]!), [token(defines[slot]!), ...pcAt('before')]]])], [2, advance]],
		},
		// everything after this still expects a PC
		{ input: [head, [eof]], actions: [[1, replace('PC at end', [[eof, [eof, ...pcAt('eof')]]])], [0, raise('call')]] },
	]));
	const jump = machine.proc('jump to function', [
		...slots.map((slot): ProcRule => {
			return { when: { TOP: CALLS[slot]! }, call: [jumpTo[slot]!] };
		}),
		// with more than one argument, the first one's place in the stack says which function it is
		...saved.slice(1).map((cell, depth): ProcRule => {
			return {
				when: { FRAME: String(depth) },
				call: [machine.proc(`jump to ${cell}`, slots.map((slot) => {
					return { when: { [cell]: CALLS[slot]! }, call: [jumpTo[slot]!] };
				}))],
			};
		}),
	]);

	const storeB = machine.proc('parameter = B', slots.map((slot) => {
		return { when: { TOKEN: `id${slot}` }, call: [copy(`B>VAR${slot}`)] };
	}));
	const setParameter = machine.proc('set parameter', range(STACK_DEPTH).map((depth) => {
		const cell = restores[depth]!;
		return {
			when: { FRAME: String(depth) },
			set: { FRAME: String(depth + 1) },
			call: [
				copy(`STACK${depth}>B`),
				loadVariable('A'),
				copy(`A>STACK${depth}`),
				storeB,
				allocate(cell),
				machine.proc(`${cell} := parameter`, slots.flatMap((slot): ProcRule[] => [
					{ when: { TOKEN: `id${slot}`, [cell]: LAST }, set: { [cell]: lastToRestore(slot) } },
					{ when: { TOKEN: `id${slot}` }, set: { [cell]: String(slot) } },
				])),
			],
		};
	}));
	const fillMissing = machine.proc('fill in missing argument', [
		...range(STACK_DEPTH).map((depth): ProcRule => {
			return {
				when: { DEPTH: String(depth), FRAME: String(depth) },
				set: { DEPTH: String(depth + 1) },
				call: [allocate(`STACK${depth}`), assign(`${type(`STACK${depth}`)}:${typed('nil')[0]!}`)],
			};
		}),
		{ when: { FRAME: String(STACK_DEPTH) }, call: [raise('deep')] },
	]);
	const setParameters: Lookup = { name: 'set parameters' };
	machine.define(setParameters, [
		{ when: { TOKEN: identifiers }, call: [fillMissing, setParameter, next, setParameters] },
		{ when: { TOKEN: ',' }, call: [next, setParameters] },
		{ when: { TOKEN: [')', ...bodies] }, call: [next] },
		syntaxError,
	]);
	const findFrame = machine.proc('find first argument', [CALLS, ...LATER_ARGUMENTS].flatMap((marker, later) => range(STACK_DEPTH - later).map((first) => {
		return {
			when: { TOP: marker, DEPTH: String(first + later + 1) },
			set: { FRAME: String(first) },
			call: [allocate(restores[first]!), assign(`${restores[first]!}:${LAST}`)],
		};
	})));
	const canCall = continuations.filter(name => !functionDepths.some(depth => ['start', 'limit', 'step', 'count', 'each'].some(part => name === `${part}${depth}`)));
	const enterFunction = machine.proc('enter function', [
		{
			when: { THEN: canCall },
			set: statement,
			call: [findFrame, machine.proc('enter level', [
				...levels.map((level): ProcRule => {
					return {
						when: { LEVEL: String(level) },
						set: { LEVEL: String(level + 1) },
						call: [
							...keepContinuation,
							...(level === 0 ? [] : [holdLoops[level]!]),
							machine.proc(`leave PC ${level}`, [{ at: { REGION: remove, PC: replace(`return point ${level}`, pc.map(glyph => [glyph, [returnPoints[level]!]])) } }]),
							jump,
							assign('TOP:none'),
							next,
							setParameters,
						],
					};
				}),
				{ call: [raise('deep')] },
			])],
		},
		{ call: [raise('calls')] },
	]);
	const dropArguments: Lookup = { name: 'drop arguments' };
	machine.define(dropArguments, [
		{ when: { TOP: CALLS }, call: [popFrame] },
		{ when: { TOP: LATER_ARGUMENTS }, call: [popFrame, dropArguments] },
	]);
	const callFunction = ifMatters('call function', [keepArgument, enterFunction], [
		dropArguments,
		machine.proc('nothing returned', [{ set: setType('nil') }]),
		startTakingBack,
		next,
		next,
	]);

	const restoreFrames: Lookup[] = [];
	for (const [depth, cell] of restores.entries()) {
		const restore = (slot: number): Lookup[] => [copy(`STACK${depth}>B`), copy(`B>VAR${slot}`)];
		const further = restoreFrames.slice(depth - 1, depth);
		restoreFrames.push(machine.proc(`restore frame ${depth}`, [
			{ when: { [cell]: LAST }, set: { [cell]: 'none' }, call: [popFrame] },
			...slots.flatMap((slot): ProcRule[] => [
				{ when: { [cell]: lastToRestore(slot) }, set: { [cell]: 'none' }, call: [...restore(slot), popFrame] },
				{ when: { [cell]: String(slot) }, set: { DEPTH: String(depth), [cell]: 'none' }, call: [...restore(slot), ...further] },
			]),
			// an argument that the function has no parameter for
			{ set: { DEPTH: String(depth) }, call: further },
		]));
	}
	const restoreVariables = machine.proc('restore variables', restoreFrames.map((lookup, depth) => {
		return { when: { DEPTH: String(depth + 1) }, call: [lookup] };
	}));
	/** Goes back to where the function was called, with the value in A. */
	const goBack = machine.proc('go back', [
		...levels.map((level): ProcRule => {
			const point = [returnPoints[level]!];
			const placeReturned = replace(`PC at return point ${level}`, [[returnPoints[level]!, pcAt('before')]]);
			return {
				when: { LEVEL: String(level + 1) },
				set: { ...operator, LEVEL: String(level) },
				call: [
					releaseLoops[level]!,
					restoreVariables,
					...restoreContinuation,
					raw(`PC to return point ${level}`, [machine.head, ...point, ...pcGlyphs], [
						{ input: [head, point, regions, pc], actions: [...removePc(2), [1, placeReturned], [1, advance]] },
						{ input: [head, regions, pc, point], actions: [[3, placeReturned], [3, advance], ...removePc(1)] },
					]),
					next,
				],
			};
		}),
		// returning from the program itself ends it
		{ set: { MODE: 'halt' } },
	]);
	// `return n * f(n - 1)` multiplies ACC by `n` and starts again, so the first value that gets returned is the last factor
	const returnValue = machine.proc('return value', [
		...FOLDS.map((op): ProcRule => {
			return {
				when: { FOLD: op },
				set: { FOLD: 'none' },
				call: [allocate('B'), copy('A>B'), copy('ACC>A'), operations[op]!, machine.proc('return folded', [...raiseErrors, { call: [goBack] }])],
			};
		}),
		{ call: [goBack] },
	]);
	const startAgain = agains.map((name, index): ProcRule => {
		const body = token(bodies[index]!);
		const placeBefore = replace(`PC at body ${index}`, [[body, [body, ...pcAt('before')]]]);
		return {
			when: { TOKEN: name },
			call: [raw(`start again ${index}`, [machine.head, body, ...pcGlyphs], [{ input: [head, [body], regions, pc], actions: [...removePc(2), [1, placeBefore], [2, advance], [0, nextStatement]] }])],
		};
	});

	// ---- several values ---------------------------------------------------------------------------------------------

	// The second and third value that a function returns go in registers, and the step after the call spreads them over
	// whatever the call is the last part of. Anywhere else only the first one counts.
	const popInto = (register: string): Lookup[] => [loadLeft, popFrame, copy(`A>${register}`)];
	const returnSeveral = (count: number): Lookup[] => [
		returnValue,
		// returning from the program itself has ended it
		machine.proc(`returned ${count}`, [{ when: { MODE: ['operator', 'take back'] }, set: { MODE: `spread ${count}` } }]),
	];
	const nextValue = [pushBinary, next];
	const tooManyValues: ProcRule = { call: [raise('values')] };
	const finishReturn = machine.proc('finish return', [
		// only the first value counts for these
		{ when: { FOLD: FOLDS }, call: [returnValue] },
		{ when: { THEN: 'return', TOKEN: ',' }, set: { ...operand, THEN: 'return 2' }, call: nextValue },
		{ when: { THEN: 'return 2', TOKEN: ',' }, set: { ...operand, THEN: 'return 3' }, call: nextValue },
		{ when: { TOKEN: ',' }, ...tooManyValues },
		{ when: { THEN: 'return 2' }, call: [allocate('LAST'), copy('A>LAST'), loadLeft, popFrame, ...returnSeveral(2)] },
		{ when: { THEN: 'return 3' }, call: [allocate('LAST'), allocate('MIDDLE'), copy('A>LAST'), ...popInto('MIDDLE'), loadLeft, popFrame, ...returnSeveral(3)] },
	]);
	/** Puts the values of an assignment that come before a call on the stack, and takes them back after it. */
	const keepValues = KEPT.map((op, index) => sequence(`keep value ${index}`, [copy(`TEMP${index}>A`), pushBinary, assign(`TOP:${op}`)]));
	const takeBack = KEPT.map((op, index): ProcRule => {
		return { when: { TOP: op }, call: [copy('A>B'), loadLeft, copy(`A>TEMP${index}`), copy('B>A'), popFrame] };
	});
	const nextArgument = (name: string, from: string): Lookup[] => [keepArgument, ...push(name), copy(`${from}>A`)];
	/** Turns a value into one that has another after it, which is then in A. */
	const keepAsTemp = (index: number, from: string): Lookup[] => [allocate(`TEMP${index}`), copy(`A>TEMP${index}`), copy(`${from}>A`)];
	const [secondArgument, thirdArgument] = LATER_ARGUMENTS as [string, string];

	// ---- joined strings ---------------------------------------------------------------------------------------------

	const nilA = machine.proc('A := nil', [{ set: setType('nil') }]);
	const writer = machine.mark('writer');
	const cutDigits = (count: number, register: string): Record<string, string> => twoDigits(count + (10 * JOINED_TENS), register);
	const hasColumn = (column: number): Lookup => machine.proc(`room for column ${column}`, [{ when: isPresent(`A.${column}`) }, { call: [assign(`${RESULT}:1`), widenEmpty] }]);
	const [hasThird, hasFourth] = [hasColumn(2), hasColumn(3)];
	const declareTexts = machine.proc('declare texts', [{ when: isPresent('TEXTS') }, {
		call: [
			allocate('TEXTS'),
			raw('add buffers', [machine.head, eof], [{ input: [head, [eof]], actions: [[1, replace('buffers', [[eof, [eof, buffersEnd]]])]] }]),
		],
	}]);

	/** Goes on once every piece has been read. */
	const whenRead = (name: string, calls: Lookup[]): Lookup => raw(`when read for ${name}`, [machine.head, ...reader.all, reader.stop], [
		{ input: [head, [reader.end], [reader.stop]], actions: [[2, remove], [1, remove], ...inOrder(calls)] },
		{ input: [head, reader.all], actions: [] },
	]);
	/** One step reads a few pieces, so that long strings do not add more glyphs at once than HarfBuzz allows. */
	const readSome = (name: string, step: Lookup, calls: Lookup[]): Lookup => sequence(name, [step, step, step, step, whenRead(name, calls)]);

	const writePiece = pieces.map((glyph, index) => replace(`add piece ${pieceNames[index]!}`, [[writer, [glyph, writer]]]));
	const writeAt = [writer];
	/** Adds single characters. */
	const addWord = memo((word: string) => {
		const added = [...word].map(char => pieces[pieceNames.indexOf(char)]!);
		return raw(`add ${word}`, [machine.head, writer], [{ input: [head, writeAt], actions: [[1, replace(`pieces of ${word}`, [[writer, [...added, writer]]])]] }]);
	});
	/** Adds what a register has, unless that is a joined string. */
	const addPieces = memo((register: string) => {
		const digitAdders = DIGIT_COLUMNS.map((column, index) => raw(
			`add digit ${column} of ${register}`,
			[machine.head, ...seeing([STARTED, `${register}.${column}`]), writer],
			range(10).map((value): Rule => {
				const isLeadingZero = value === 0 && index > 0;
				return {
					input: [head, isLeadingZero ? machine.valueGlyphs(STARTED, YES) : seeing([STARTED]), digit[value]!, writeAt],
					actions: [[3, writePiece[STRINGS + value]!], [1, machine.setter(1)]],
				};
			}),
		));
		const addDigitsOf = sequence(`add digits of ${register}`, [byWidth(`add ${register} by width`, width => digitAdders.slice(0, width).toReversed())], { [STARTED]: NO });
		return machine.proc(`add pieces of ${register}`, [
			{ when: { [type(register)]: INT }, call: [addDigitsOf] },
			{ when: { [type(register)]: NEG }, call: [addWord('-'), addDigitsOf] },
			...['nil', 'true', 'false'].map((word): ProcRule => {
				return { when: { [type(register)]: typed(word) }, call: [addWord(word)] };
			}),
			...strings.map((_, index): ProcRule => {
				return { when: { [type(register)]: typed('str'), ...twoDigits(index, register) }, find: writeAt, at: { [FOUND]: writePiece[index]! } };
			}),
		]);
	});
	const finishJoin = sequence('finish join', [
		raw('cut here', [machine.head, writer], [{ input: [head, writeAt], actions: [[1, replace('cut', [[writer, [cut]]])]] }]),
		popFrame,
	], { MODE: 'operator' });
	const joinRight = machine.proc('join right side', [
		{ when: isJoined('B'), set: { MODE: 'copy right' }, call: [reader.read('B')] },
		{ call: [addPieces('B'), finishJoin] },
	]);
	/** Starts a buffer, and makes A the first string in it once `before` has used what A was. `after` only runs if there was room. */
	const startBuffer = (name: string, before: Lookup[], after: Lookup[]): Lookup => machine.proc(`start buffer for ${name}`, [
		{ when: { TEXTS: String(TEXTS) }, call: [raise('texts')] },
		{
			call: [
				raw('new buffer', [machine.head, buffersEnd], [{ input: [head, [buffersEnd]], actions: [[1, replace('buffer', [[buffersEnd, [bufferStart, writer, buffersEnd]]])]] }]),
				...before,
				clearRest('A'),
				machine.proc('A := new buffer', range(TEXTS).map((index): ProcRule => {
					const tens = Math.floor(index / 10);
					return {
						when: { TEXTS: String(index) },
						set: { ...setType('str'), ...cutDigits(1, 'A'), 'A.2': String(index % 10), 'TEXTS': String(index + 1) },
						call: tens === 0 ? [] : [hasFourth, assign(`A.3:${tens}`)],
					};
				})),
				...after,
			],
		},
	]);
	const copyLeft = startBuffer('copy', [], [assign('MODE:copy left')]);
	const nextCut = machine.proc('next cut', range(CUTS).slice(1).map((count): ProcRule => {
		return { when: cutDigits(count, 'A'), set: cutDigits(count + 1, 'A') };
	}));
	// if nothing comes after the stop in this buffer, that is where to write
	const stopToWriter = raw('stop to writer', [reader.stop, cut, bufferStart, buffersEnd], [
		{ input: [[reader.stop], [bufferStart, buffersEnd]], actions: [[0, replace('writer', [[reader.stop, [writer]]])]] },
	]);
	const joinLeft = machine.proc('join left side', [
		{
			when: isJoined('A'),
			call: [
				reader.read('A'),
				machine.proc('add in place', [
					{ when: cutDigits(CUTS, 'A') },
					{ call: [raw('try to write at stop', [machine.head, reader.stop], [{ input: [head, [reader.stop]], actions: [[1, stopToWriter]] }])] },
				]),
				raw('join to buffer', [machine.head, ...reader.all, reader.stop, writer], [
					{ input: [head, reader.all, writeAt], actions: [[1, remove], [0, nextCut], [0, joinRight]] },
					{ input: [head, reader.all, [reader.stop]], actions: [[0, copyLeft]] },
				]),
			],
		},
		{ call: [startBuffer('value', [addPieces('A')], [joinRight])] },
	]);
	const cannotJoin = [ifMatters('join', [raise('concat')], [nilA, popFrame])];
	/** Joins what is on the stack with A. Copying pieces takes steps of its own, and the last one goes back to the expression. */
	const join = sequence('join', [allocate('B'), copy('A>B'), loadLeft, machine.proc('..', [
		{ when: { [typeOfA]: errorTypes }, call: [popFrame] },
		...errorTypes.map((error): ProcRule => {
			return { when: { [typeOfB]: error }, set: { [typeOfA]: error }, call: [popFrame] };
		}),
		...['A', 'B'].flatMap((register): ProcRule[] => [
			{ when: { [type(register)]: typed(...FALSY, 'true') }, call: cannotJoin },
			{ when: { [type(register)]: typed('str'), [`${register}.1`]: ARRAY_TENS }, call: cannotJoin },
		]),
		{ call: [hasThird, declareTexts, joinLeft] },
	])]);
	const copyPiece = raw('copy piece', [machine.head, ...reader.all, writer], [
		...reader.at.flatMap((glyph, index): Rule[] => [
			{ input: [head, [glyph], writeAt], actions: [[2, writePiece[index]!], [1, reader.advance]] },
			{ input: [head, writeAt, [glyph]], actions: [[2, reader.advance], [1, writePiece[index]!]] },
		]),
		{ input: [head, [reader.end]], actions: [] },
	]);
	const runCopyLeft = readSome('copy left', copyPiece, [joinRight]);
	const runCopyRight = readSome('copy right', copyPiece, [finishJoin]);

	/** Printing a joined string takes steps of its own too. After them, printing A does nothing. */
	const writeJoined = sequence('write joined string', [reader.read('A'), assign(`A.1:${PRINTED_TENS}`)], { MODE: 'write' });
	const toLine = [...writeString, ...PIECE_CHARACTERS.map(char => writeText(char))];
	const writePieces = raw('write piece', [machine.head, line, ...reader.all], [
		...reader.at.map((glyph, index): Rule => {
			return { input: [head, [line], [glyph]], actions: [[2, reader.advance], [1, toLine[index]!]] };
		}),
		{ input: [head, [line], [reader.end]], actions: [] },
	]);
	const runWrite = readSome('write', writePieces, [assign('MODE:operator')]);

	/** The length of a joined string is the sum of those of its pieces. */
	const measureJoined = sequence('measure joined string', [reader.read('A'), clear('A')], { ...setType('int'), MODE: 'measure' });
	const measurePiece = raw('measure piece', [machine.head, ...reader.all, ...textStarts], [
		...reader.at.map((glyph, index): Rule => {
			if (index >= STRINGS) {
				return { input: [head, [glyph]], actions: [[1, reader.advance], [0, increment('A')]] };
			}
			return {
				input: [head, [glyph], ...range(index).map(() => textStarts), [textStarts[index]!]],
				actions: [[2 + index, startFirstCursor], [1, reader.advance], [0, countText]],
			};
		}),
		{ input: [head, [reader.end]], actions: [] },
	]);
	const runMeasure = sequence('measure', [measurePiece, whenRead('measure', [assign('MODE:operator')])]);

	// ---- functions of Lua -------------------------------------------------------------------------------------------

	const makeText = [hasThird, declareTexts];
	const finishFunction = [popFrame, next];
	const typeNames: [name: string, when: ProcRule['when']][] = [
		['number', { [typeOfA]: NUMBER }],
		['nil', { [typeOfA]: typed('nil') }],
		['boolean', { [typeOfA]: typed('true', 'false') }],
		['table', { [typeOfA]: typed('str'), 'A.1': ARRAY_TENS }],
		['string', { [typeOfA]: typed('str') }],
	];
	const findType = machine.proc('type', [
		{ when: { [typeOfA]: errorTypes }, call: finishFunction },
		{
			call: [
				...makeText,
				startBuffer('type', [machine.proc('add type', typeNames.map(([name, when]): ProcRule => {
					return { when, call: [addWord(name)] };
				}))], [finishJoin, next]),
			],
		},
	]);
	const toString = machine.proc('tostring', [
		{ when: isArray, call: [ifMatters('tostring', [raise('array')], finishFunction)] },
		{ when: { [typeOfA]: [...typed('str'), ...errorTypes] }, call: finishFunction },
		{ call: [...makeText, startBuffer('tostring', [addPieces('A')], [finishJoin, next])] },
	]);
	const absolute = machine.proc('abs', [
		{ when: { [typeOfA]: NUMBER }, set: setType('int') },
		{ when: { [typeOfA]: errorTypes } },
		{ set: setType('arithmetic') },
	]);
	const pickExtreme = machine.proc('pick', EXTREMES.map((name): ProcRule => {
		return {
			when: { TOP: name },
			call: [copy('A>B'), loadLeft, arithmetic(name, sequence(`compare for ${name}`, [compareAB, machine.proc(`pick ${name}`, [
				{ when: { [RESULT]: name === 'max' ? LESS : GREATER }, set: { [RESULT]: EQUAL }, call: [copy('B>A')] },
				{ set: { [RESULT]: EQUAL } },
			])]))],
		};
	}));
	/** Works the value in A into the largest or smallest one so far. */
	const foldArgument = machine.proc('fold argument', [
		...FIRST_OF.map((name, index): ProcRule => {
			return { when: { TOP: name }, set: { TOP: EXTREMES[index]! }, call: [keepArgument] };
		}),
		{ call: [pickExtreme, keepArgument] },
	]);
	const checkNumber = machine.proc('check number', [{ when: { [typeOfA]: [...NUMBER, ...errorTypes] } }, { set: setType('arithmetic') }]);

	const isShape = (char: string): boolean => SHAPES.includes(char);
	const placeCursor = replace('place cursor', [...plainText, ...escapedText].map(([char, glyph]) => [glyph, [glyph, firstCursor.at.get(char)!]]));
	const [severalBytes, singleBytes] = [true, false].map(wanted => plainText.filter(([char]) => isShape(char) === wanted).map(([, glyph]) => glyph)) as [number[], number[]];
	/** Moves the first cursor this many characters, without going back to HEAD for each of them. */
	const walkText = memo((count: number): Lookup => {
		const { all, end } = firstCursor;
		const step = (input: GlyphSet[]): Rule => {
			const more: Rule['actions'] = count > 1 ? [[input.length - 1, walkText(count - 1)]] : [];
			return { input, actions: [[input.length - 1, placeCursor], [0, remove], ...more] };
		};
		const walk = raw(`walk ${count}`, all, [
			{ input: [all, ...range(count).map(() => singleBytes)], actions: [[count, placeCursor], [0, remove]] },
			step([all, escaped.map(({ lead }) => lead), escapedGlyphs]),
			step([all, singleBytes]),
			// Lua counts bytes, so counting stops here
			{ input: [all, severalBytes], actions: [[1, placeCursor], [0, remove]] },
			{ input: [all], actions: [[0, replace('end cursor', all.map(glyph => [glyph, [end]]))]] },
		]);
		return { ...walk, seesText: true };
	});
	const walkTen = raw('walk ten', [machine.head, ...firstCursor.all], [{ input: [head, firstCursor.all], actions: [[1, walkText(10)]] }]);
	const walkBy = (column: number, cursors: number[], actionsFor: (count: number) => Rule['actions']): Lookup => raw(
		`walk by B.${column}`,
		[machine.head, ...seeing([`B.${column}`]), ...firstCursor.all],
		range(10).slice(1).map((count): Rule => {
			return { input: [head, digit[count]!, cursors], actions: actionsFor(count) };
		}),
	);
	const jumpAhead = memo((count: number): Lookup => {
		return { ...raw(`jump ahead ${count}`, firstCursor.all, [{ input: [firstCursor.all, ...range(count).map(() => singleBytes)], actions: [[count, placeCursor], [0, remove]] }]), seesText: true };
	});
	const walkToByte = [
		// one jump saves trips from HEAD, but HarfBuzz cannot match more glyphs than about this at once
		walkBy(1, [firstCursor.begin], count => (count > 6 ? [] : [[2, jumpAhead(10 * count)]])),
		// where that did not work, the cursor is still at the start
		walkBy(1, [firstCursor.begin], count => inOrder(range(count).map(() => walkTen))),
		walkBy(0, firstCursor.all, count => [[2, walkText(count)]]),
		walkBy(2, firstCursor.all, count => inOrder(range(10 * count).map(() => walkTen))),
	];
	const decrementDigit: Lookup = { name: 'decrement digit of B', filter: seeing(cellsOf('B', DIGIT_COLUMNS)) };
	decrementDigit.rules = [
		...range(9).map((value): Rule => {
			return { input: [digit[value + 1]!], actions: [[0, machine.setter(value)]] };
		}),
		{ input: [digit[0]!, seeing(cellsOf('B', DIGIT_COLUMNS))], actions: [[1, decrementDigit], [0, machine.setter(9)]] },
	];
	/** Joined strings are walked one character at a time, because the next one can be in another piece. */
	const walkJoined = sequence('walk joined text', [
		sides[0]!.open,
		sides[0]!.refill,
		whileWalking('walk joined text', sequence('next character', [
			machine.proc('decrement B', [{ at: { 'B.0': decrementDigit } }]),
			ifDigits('more to walk', 'B', 0, [
				raw('next in joined text', [machine.head, ...walking, ...firstCursor.all], [
					{ input: [head, walking, [firstCursor.end, ...SHAPES.map(char => firstCursor.at.get(char)!)]], actions: [[1, machine.setter(0)]] },
					{ input: [head, walking, firstCursor.all], actions: [[2, firstCursor.move]] },
				]),
				sides[0]!.refill,
			], [assign(`${STARTED}:${NO}`)]),
		])),
		sides[0]!.close,
	], { [STARTED]: YES });
	// Every rule that is tried makes a trip to the cursor, so this has one for each digit instead of one for each character.
	const codes = new Map(TEXT_CHARACTERS.filter(char => !isShape(char)).map(char => [char, char.codePointAt(0)!]));
	const setCodeDigit = [1, 10, 100].map((unit, column) => machine.proc(`digit ${column} of byte`, range(10).map((value): ProcRule => {
		const matching = codes.entries().filter(([, code]) => Math.floor(code / unit) % 10 === value);
		return { find: matching.map(([char]) => firstCursor.at.get(char)!).toArray(), set: { [`A.${column}`]: String(value) } };
	}).filter(({ find }) => find!.length > 0)));
	const byteAtCursor = sequence('byte at cursor', [
		...setCodeDigit,
		machine.proc('leave cursor', [
			{ find: [firstCursor.begin, firstCursor.end], at: { [FOUND]: remove }, set: setType('nil') },
			{ find: SHAPES.map(char => firstCursor.at.get(char)!), at: { [FOUND]: remove }, call: [raise('unsupported')] },
			{ find: firstCursor.all, at: { [FOUND]: remove } },
		]),
	], setType('int'));
	/** Turns the string in A into the code of the character that B says. */
	const byteAt = machine.proc('byte', [
		{ when: { [typeOfA]: errorTypes } },
		...errorTypes.map((error): ProcRule => {
			return { when: { [typeOfB]: error }, set: { [typeOfA]: error } };
		}),
		{ when: { ...isText('A'), [typeOfB]: INT }, call: [ifDigits('byte 0', 'B', 0, [
			hasThird,
			machine.proc('walk to byte', [
				{ when: isJoined('A'), call: [walkJoined] },
				{ call: [findText('A', firstCursor), ...walkToByte] },
			]),
			clearRest('A'),
			byteAtCursor,
		], [nilA])] },
		// counting from the end
		{ when: { ...isText('A'), [typeOfB]: NEG }, call: [ifMatters('byte from end', [raise('unsupported')], [nilA])] },
		{ when: isText('A'), set: setType('arithmetic') },
		{ call: [ifMatters('byte', [raise('text')], [nilA])] },
	]);
	const byteTokens = identifiers.map(name => `:byte ${name}`);

	// ---- arrays -----------------------------------------------------------------------------------------------------

	// Each item is a register, which is added the first time it is written. Memory is given out a block at a time and never
	// taken back, except that an array which shrinks out of its last block frees that if nothing has been given out since.
	const indexTokens = identifiers.map(name => `index ${name}`);
	const lengthTokens = identifiers.map(name => `# ${name}`);
	const insertTokens = identifiers.map(name => `insert ${name}`);
	const [directTokens, sumTokens, setTokens, setSumTokens] = ['item', 'item sum', 'set item', 'set item sum'].map(word => identifiers.map(name => `${word} ${name}`)) as [string[], string[], string[], string[]];
	const sizeOf = (array: number): number => ITEMS - (array * BLOCK_ITEMS);
	const itemOf = (array: number, index: number): string => items[(array * BLOCK_ITEMS) + index]!;
	const indexIs = (index: number): Record<string, string> => twoDigits(index + 1);
	const lengthFrom = (length: number): string[] => range(ITEMS + 1).slice(length).map(String);
	const higherThanIndex = DIGIT_COLUMNS.slice(INITIAL_DIGITS).flatMap(column => machine.valueGlyphs(`A.${column}`, NON_ZERO));
	/** Picks one of the items by the index in A. An array can only have what is in a later block if it is long enough. */
	const byIndex = (name: string, array: number, lookups: Lookup[], otherwise: Lookup): Lookup => raw(
		name,
		[machine.head, ...seeing(['A.0', 'A.1', lengths[array]!]), ...higherThanIndex, ...columnEnd],
		[
			...range(sizeOf(array)).map((index): Rule => {
				const input = [head, ...Object.entries(indexIs(index)).map(([cell, value]) => machine.valueGlyphs(cell, value)), columnEnd];
				const before = index - (index % BLOCK_ITEMS);
				if (before > 0) {
					input.push(machine.valueGlyphs(lengths[array]!, lengthFrom(before + 1)));
				}
				return { input, actions: [[0, lookups[(array * BLOCK_ITEMS) + index]!]] };
			}),
			{ input: [head], actions: [[0, otherwise]] },
		],
	);
	/** Copies to or from an item if it is there. Those that were removed are nil. */
	const ifItem = (item: string, names: string, otherwise: Lookup): Lookup => {
		const start = seeing(['S.type']);
		const nil = machine.valueGlyphs(type(item), typed('nil'));
		const there = seeing([type(item)]).filter(glyph => !nil.includes(glyph));
		return raw(`${names} if there`, [machine.head, ...start, ...there], [
			{ input: [head, start, there], actions: [[1, copyVisit(names)]] },
			{ input: [head], actions: [[0, otherwise]] },
		]);
	};
	/** Adds B to an array that has this many items, which may take another block. */
	const appendRules = (array: number, length: number, when: ProcRule['when'] = {}): ProcRule[] => {
		const cell = lengths[array]!;
		if (length === sizeOf(array)) {
			return [{ when: { ...when, [cell]: String(length) }, call: [raise('full')] }];
		}
		const item = itemOf(array, length);
		const store = [allocate(item), copy(`B>${item}`)];
		const longer = { [cell]: String(length + 1) };
		if (length === 0 || length % BLOCK_ITEMS > 0) {
			return [{ when: { ...when, [cell]: String(length) }, set: longer, call: store }];
		}
		const block = array + (length / BLOCK_ITEMS);
		return [
			{ when: { ...when, [cell]: String(length), BLOCKS: String(block) }, set: { ...longer, BLOCKS: String(block + 1) }, call: store },
			{ when: { ...when, [cell]: String(length) }, call: [raise('full')] },
		];
	};
	const loadItem = items.map(item => ifItem(item, `${item}>A`, nilA));
	const readAt = READING.map((_, array) => machine.proc(`read at ${array}`, [
		{ when: { [typeOfA]: INT }, call: [byIndex(`read from ${array}`, array, loadItem, nilA)] },
		{ when: { [typeOfA]: errorTypes } },
		{ call: [nilA] },
	]));
	const readItem = machine.proc('read item', READING.map((top, array): ProcRule => {
		return { when: { TOP: [top, FINDING[array]!] }, call: [readAt[array]!] };
	}));
	const loadIndex = [next, loadValue('A')];
	const addToIndex: Lookup = { name: 'add to index' };
	const loadSum = [...loadIndex, addToIndex];
	/** Reads an item without using the stack. */
	const readDirectly = (name: string, load: Lookup[]): Lookup => machine.proc(name, [
		...readAt.map((read, array): ProcRule => {
			return { when: arrayIs(array), call: [...load, read] };
		}),
		{ when: { TOP: DECIDED }, call: load },
		{ call: [ifMatters('direct index', [raise('index')], []), ...load] },
	]);
	const grow = machine.proc('grow', WRITING.map((top, array): ProcRule => {
		const size = sizeOf(array);
		const lookup = machine.proc(`grow ${array}`, [
			...range(size).flatMap(index => appendRules(array, index, indexIs(index))),
			{ when: { ...indexIs(size), [lengths[array]!]: String(size) }, call: [raise('full')] },
			{ call: [raise('gap')] },
		]);
		return { when: { TOP: top }, call: [ifDigits(`check growth of ${array}`, 'A', INITIAL_DIGITS, [raise('gap')], [lookup])] };
	}));
	const storeItem = items.map(item => ifItem(item, `B>${item}`, grow));
	const writeTo = WRITING.map((_, array) => byIndex(`write to ${array}`, array, storeItem, grow));
	/** Writing nil makes an array shorter, or does nothing past its end. */
	const removeFrom = WRITING.map((_, array) => {
		const cell = lengths[array]!;
		return machine.proc(`remove from ${array}`, range(sizeOf(array)).flatMap((index): ProcRule[] => {
			const shorter: ProcRule = { when: { ...indexIs(index), [cell]: String(index + 1) }, set: { [cell]: String(index) }, call: [copy(`B>${itemOf(array, index)}`)] };
			const rules: ProcRule[] = [shorter, { when: { ...indexIs(index), [cell]: lengthFrom(index + 2) }, call: [raise('gap')] }];
			if (index > 0 && index % BLOCK_ITEMS === 0) {
				const block = array + (index / BLOCK_ITEMS);
				rules.unshift({ ...shorter, when: { ...shorter.when, BLOCKS: String(block + 1) }, set: { ...shorter.set, BLOCKS: String(block) } });
			}
			return rules;
		}));
	});
	const writeItem = machine.proc('write item', [
		...raiseErrors,
		{ call: [copy('A>B'), loadLeft, machine.proc('write', [
			...raiseErrors,
			...WRITING.flatMap((top, array): ProcRule[] => [
				{ when: { TOP: top, [typeOfA]: INT, [typeOfB]: typed('nil') }, call: [ifDigits(`check remove from ${array}`, 'A', 2, [], [removeFrom[array]!])] },
				{ when: { TOP: top, [typeOfA]: INT }, call: [writeTo[array]!] },
			]),
			{ call: [raise('gap')] },
		])] },
	]);
	/** Takes the last item out of the array in A. */
	const removeLast = machine.proc('table.remove', [
		...lengths.map((cell, array): ProcRule => {
			return {
				when: arrayIs(array),
				call: [machine.proc(`remove last of ${array}`, [
					{ when: { [cell]: '0' }, call: [nilA] },
					...range(sizeOf(array)).flatMap((index): ProcRule[] => {
						const item = itemOf(array, index);
						const shorter: ProcRule = { when: { [cell]: String(index + 1) }, set: { [cell]: String(index) }, call: [copy(`${item}>A`), assign(`${type(item)}:${typed('nil')[0]!}`)] };
						if (index === 0 || index % BLOCK_ITEMS > 0) {
							return [shorter];
						}
						const block = array + (index / BLOCK_ITEMS);
						return [{ ...shorter, when: { ...shorter.when, BLOCKS: String(block + 1) }, set: { ...shorter.set, BLOCKS: String(block) } }, shorter];
					}),
				])],
			};
		}),
		{ call: [raise('index')] },
	]);
	/** Moves on to evaluating an index, once the array is in A. */
	const openIndex = (tops: string[]): Lookup => machine.proc(`open ${tops[0]}`, [
		...tops.map((top, array): ProcRule => {
			return { when: arrayIs(array), call: push(top) };
		}),
		{ call: [...push(tops[0]!), ifMatters('index', [raise('index')], [])] },
	]);
	/** Keeps an index that is in A until there is a value for its item. */
	const closeFind = [keepArgument, machine.proc('close find', FINDING.map((top, array): ProcRule => {
		return { when: { TOP: top }, set: { TOP: WRITING[array]! } };
	}))];
	const openRead = openIndex(READING);
	const openFind = openIndex(FINDING);
	const openWrite = openIndex(WRITING);
	const findDirectly = (load: Lookup[]): Lookup[] => [loadVariable('A'), openWrite, ...load, keepArgument];
	const loadLength = machine.proc('load length', [
		...lengths.map((cell, array): ProcRule => {
			return {
				when: arrayIs(array),
				set: setType('int'),
				call: [...['A.0', 'A.1'].map(digitCell => machine.proc(`${digitCell} := ${cell}`, range(10).flatMap((value): ProcRule[] => {
					const matching = range(sizeOf(array) + 1).filter(length => twoDigits(length)[digitCell] === String(value)).map(String);
					return matching.length > 0 ? [{ when: { [cell]: matching }, set: { [digitCell]: String(value) } }] : [];
				}))), clearRest('A')],
			};
		}),
		{ when: { [typeOfA]: typed('str'), 'A.1': LITERAL_TENS }, call: [measureText] },
		{ when: isJoined('A'), call: [measureJoined] },
		{ when: { TOP: DECIDED }, call: [nilA] },
		{ call: [ifMatters('length', [raise('length')], [nilA])] },
	]);
	const reduce = machine.proc('reduce', [
		...Object.entries(operations).map(([op, operation]): ProcRule => {
			return {
				when: { TOP: op },
				call: [...(BINARY.includes(op) ? [copy('A>B'), loadLeft] : []), operation, popFrame],
			};
		}),
		{ when: { TOP: '#' }, call: [popFrame, loadLength] },
		{ when: { TOP: '..' }, call: [join] },
		{ when: { TOP: DECIDED }, call: [loadLeft, popFrame] },
		{ call: [raise('syntax')] },
	]);
	const openArray = machine.proc('open array', [
		...BUILDING.map((top, array): ProcRule => {
			return { when: { BLOCKS: String(array) }, set: { [lengths[array]!]: '0', BLOCKS: String(array + 1) }, call: push(top) };
		}),
		{ call: [raise('full')] },
	]);
	/** Adds A to the end of the array that is being built or inserted into. */
	const append = machine.proc('append', [
		...raiseErrors,
		{ when: { TOP: WRITING, [typeOfA]: typed('nil') } },
		{ when: { [typeOfA]: typed('nil') }, call: [raise('gap')] },
		...BUILDING.map((top, array): ProcRule => {
			return { when: { TOP: [top, WRITING[array]!] }, call: [copy('A>B'), machine.proc(`append to ${array}`, range(sizeOf(array) + 1).flatMap(length => appendRules(array, length)))] };
		}),
	]);
	const closeArray = machine.proc('close array', BUILDING.map((top, array): ProcRule => {
		return { when: { TOP: top }, set: { ...setType('str'), ...twoDigits(STRINGS + array) }, call: [clearRest('A'), popFrame, next] };
	}));

	// ---- loops over arrays ------------------------------------------------------------------------------------------

	// The index is kept apart from its variable, because loops inside each other often call theirs the same: `_`.
	const nextItem = depths.map(depth => machine.proc(`next item ${depth}`, slots.map((slot): ProcRule => {
		return {
			when: { [loopVariables[depth]!]: ofArray(slot) },
			call: [
				copy(`A>STEP${depth}`),
				copy(`A>VAR${slot}`),
				machine.proc(`read each ${depth}`, readAt.map((read, array) => {
					return { when: { [`LIMIT${depth}.0`]: String(array) }, call: [read] };
				})),
			],
		};
	})));
	/** Goes on with the item in A, or stops if there is none. */
	const checkItem = (name: string, depth: number, go: Lookup, stop: Lookup): Lookup => machine.proc(`${name} each ${depth}`, [
		{ when: { [typeOfA]: typed('nil') }, call: [stop] },
		...slots.map((slot): ProcRule => {
			return { when: { [itemVariables[depth]!]: String(slot) }, call: [copy(`A>VAR${slot}`), go] };
		}),
		{ call: [go] },
	]);
	const firstIndex = machine.proc('A := 1', [{ set: { ...setType('int'), ...twoDigits(1) } }]);
	const enterEach = depths.map(depth => sequence(`enter each ${depth}`, [
		copy(`A>LIMIT${depth}`),
		firstIndex,
		nextItem[depth]!,
		checkItem('enter', depth, next, exitLoop[depth]!),
	]));
	for (const depth of depths) {
		machine.define(repeatEach[depth]!, [{
			call: [copy(`STEP${depth}>A`), increment('A'), nextItem[depth]!, checkItem('repeat', depth, jumpBack[depth]!, finishLoop[depth]!)],
		}]);
	}

	// ---- statements -------------------------------------------------------------------------------------------------

	// `break` stops at `until` because nothing marks where its condition ends. The loop is not running any more by then, so
	// the condition becomes the side of an `or` that does not matter.
	const decideCondition = sequence('decide condition', [machine.proc('A := true', [{ set: setType('true') }]), ...push('or decided')]);
	const skipCondition = depths.map(depth => raw(`skip condition ${depth}`, [machine.head, pointsOn[depth]!, ...pc], [
		{ input: [head, [pointsOn[depth]!]], actions: [] },
		{ input: [head, pc], actions: [[0, decideCondition]] },
	]));
	/** Starts evaluating a condition, which may have its first name joined to it. */
	const startCondition = (word: string, depth: number, then = word): ProcRule[] => {
		const check: Lookup[] = [];
		if (word === 'while' && depth >= MAIN_DEPTH) {
			check.push(checkReentry[depth - MAIN_DEPTH]!);
		} else if (word === 'until') {
			check.push(skipCondition[depth]!);
		}
		return [
			{ when: { TOKEN: `${word}${depth}` }, set: { ...operand, THEN: `${then}${depth}` }, call: [...check, next] },
			{ when: { TOKEN: identifiers.map(name => `${word}${depth} ${name}`) }, set: { ...operator, THEN: `${then}${depth}` }, call: [...check, loadVariable('A'), next] },
		];
	};
	const firstTarget = (mode: string): ProcRule[] => slots.map((slot) => {
		return { when: { TOKEN: `id${slot}` }, set: { MODE: mode, TARGET0: String(slot) }, call: [next] };
	});
	const setItemVariable = depths.map(depth => machine.proc(`set item variable ${depth}`, [
		...slots.map((slot): ProcRule => {
			return { when: { TOKEN: `of id${slot}` }, set: { [itemVariables[depth]!]: String(slot) }, call: [next] };
		}),
		{ set: { [itemVariables[depth]!]: 'none' } },
	]));
	const runInstruction: Lookup = { name: 'instruction' };
	/** Takes the first value of a loop's variable, which is in it already, from the limit in A. */
	const takeStart: Lookup = { name: 'take start' };
	const repeatCount = depths.map(depth => countDown('count down', depth, [finishLoop[depth]!]));
	const storeFold = machine.proc('store fold', [...raiseErrors, { call: [copy('A>ACC'), nextStatement] }]);
	/** Adds the parameter to A, or multiplies A by it. */
	const foldParameter: Lookup = { name: 'fold parameter' };
	const runStatement = machine.proc('statement', [
		...depths.map((depth): ProcRule => {
			return { when: { TOKEN: countEnds[depth]! }, call: [repeatCount[depth]!] };
		}),
		...slots.map((slot): ProcRule => {
			return { when: { TOKEN: `set${slot}` }, set: { ...operand, THEN: 'single', TARGET0: String(slot) }, call: [next] };
		}),
		...firstTarget('assign'),
		{ when: { TOKEN: 'local' }, set: { MODE: 'local' }, call: [next] },
		{
			when: { TOKEN: identifiers.map(name => `print ${name}`) },
			call: [loadVariable('A'), machine.proc('print variable', [...raiseErrors, { when: isJoined('A'), set: { TOKEN: ')', THEN: 'print()' }, call: [writeJoined] }, { call: [printValue, endLine, nextStatement] }])],
		},
		...strings.map((name, index): ProcRule => {
			return { when: { TOKEN: `print ${name}` }, call: [printString[index]!, endLine, nextStatement] };
		}),
		{ when: { TOKEN: 'print' }, set: { MODE: 'print' }, call: [next] },
		{ when: { TOKEN: 'print(' }, set: { ...operand, THEN: 'print()' }, call: [next] },
		{ when: { TOKEN: ';' }, call: [nextStatement] },
		{ when: { TOKEN: 'eof' }, set: { MODE: 'halt' } },
		{ when: { TOKEN: 'break' }, call: [breakLoop] },
		{ when: { TOKEN: [...CALLS, 'table.remove('] }, set: { ...operand, THEN: 'discard' } },
		{ when: { TOKEN: defines }, call: [skipFunction] },
		{ when: { TOKEN: indexTokens }, set: { ...operand, THEN: 'discard' }, call: [loadVariable('A'), openFind, next] },
		{ when: { TOKEN: setTokens }, set: { ...operand, THEN: 'discard' }, call: findDirectly(loadIndex) },
		{ when: { TOKEN: setSumTokens }, set: { ...operand, THEN: 'discard' }, call: findDirectly(loadSum) },
		{ when: { TOKEN: directTokens }, set: { MODE: 'item target', THEN: 'discard' }, call: findDirectly(loadIndex) },
		{ when: { TOKEN: sumTokens }, set: { MODE: 'item target', THEN: 'discard' }, call: findDirectly(loadSum) },
		{ when: { TOKEN: insertTokens }, set: { ...operand, THEN: 'insert' }, call: [loadVariable('A'), openWrite, next] },
		{ when: { TOKEN: 'table.insert(' }, set: { ...operand, THEN: 'insert' }, call: [next] },
		{ when: { TOKEN: 'resume' }, call: [next] },
		{ when: { TOKEN: 'return' }, set: { ...operand, THEN: 'return' }, call: [next] },
		{ when: { TOKEN: ['leave', 'endfunction'] }, set: setType('nil'), call: [returnValue] },
		...startAgain,
		{ when: { TOKEN: folds, FOLD: FOLDS }, call: [copy('ACC>A'), foldParameter, storeFold] },
		...FOLDS.map((op): ProcRule => {
			return { when: { TOKEN: folds.filter(name => name.startsWith(`fold ${op}`)) }, call: [allocate('FOLD'), assign(`FOLD:${op}`), allocate('ACC'), loadVariable('A'), storeFold] };
		}),
		...depths.flatMap((depth): ProcRule[] => [
			...startCondition('if', depth),
			...startCondition('retry', depth, 'if'),
			...startCondition('while', depth),
			...startCondition('until', depth),
			{ when: { TOKEN: `repeat${depth}` }, call: [...(depth < MAIN_DEPTH ? [] : [checkReentry[depth - MAIN_DEPTH]!]), next] },
			...slots.map((slot): ProcRule => {
				return {
					when: { TOKEN: `for${depth} id${slot}` },
					set: { ...operand, THEN: `start${depth}` },
					call: [...(depth < MAIN_DEPTH ? [] : [checkReentry[depth - MAIN_DEPTH]!]), allocate(`LIMIT${depth}`), allocate(loopVariables[depth]!), assign(`${loopVariables[depth]!}:${slot}`), next],
				};
			}),
			...slots.map((slot): ProcRule => {
				return {
					when: { TOKEN: `each${depth} id${slot}` },
					set: { ...operand, THEN: `each${depth}` },
					call: [
						...(depth < MAIN_DEPTH ? [] : [checkReentry[depth - MAIN_DEPTH]!]),
						...[`LIMIT${depth}`, `STEP${depth}`, loopVariables[depth]!, itemVariables[depth]!].map(name => allocate(name)),
						assign(`${loopVariables[depth]!}:${ofArray(slot)}`),
						next,
						setItemVariable[depth]!,
					],
				};
			}),
			{ when: { TOKEN: `do${depth}` }, call: [next] },
			{ when: { TOKEN: [`else${depth}`, alternatives[depth]!, ...startingWith(`elseif${depth}`)] }, call: [skipBlock[depth]!] },
			{ when: { TOKEN: `endwhile${depth}` }, call: [jumpBack[depth]!] },
			{ when: { TOKEN: `endfor${depth}` }, call: [repeatLoop[depth]!] },
		]),
		{ when: { TOKEN: 'io.write(' }, set: { ...operand, THEN: 'write()' }, call: [next] },
		...strings.map((name, index): ProcRule => {
			return { when: { TOKEN: `write ${name}` }, call: [printString[index]!, next] };
		}),
		syntaxError,
	]);
	const runLocal = machine.proc('local', [...firstTarget('assign local'), syntaxError]);
	/** Storing a value frees the cell that said where it goes, so the extra ones are always free when a statement starts. */
	const freed = (index: number): Record<string, string> => (index === 0 ? {} : { [targets[index]!]: 'none' });
	const storeTarget = targets.map((cell, index) => storeA(cell, freed(index)));
	const moreTargets = [machine.proc('another target', [
		{ when: { TARGET1: slots.map(String) }, call: [allocate('TARGET2')] },
		{ call: [allocate('TARGET1')] },
	]), next];
	const runAssign = machine.proc('assign', [
		{ when: { MODE: 'assign', TOKEN: ',' }, set: { MODE: 'target' }, call: moreTargets },
		{ when: { MODE: 'assign local', TOKEN: ',' }, set: { MODE: 'target local' }, call: moreTargets },
		// a declaration without values
		{ when: { MODE: 'assign local' }, set: { ...statement, ...setType('nil') }, call: storeTarget },
		syntaxError,
	]);
	const targetInto = (cell: string): Lookup => machine.proc(`target into ${cell}`, [
		...slots.flatMap((slot): ProcRule[] => [
			...['', ' local'].map((scope): ProcRule => {
				return { when: { MODE: `target${scope}`, [cell]: 'none', TOKEN: `id${slot}` }, set: { MODE: `assign${scope}`, [cell]: String(slot) }, call: [next] };
			}),
			{ when: { [cell]: 'none', TOKEN: `set${slot}` }, set: { ...operand, THEN: 'assign0', [cell]: String(slot) }, call: [next] },
		]),
		syntaxError,
	]);
	// memory only has the second extra target once the first is taken
	const runTarget = machine.proc('target', [
		{ when: { TARGET1: 'none' }, call: [targetInto('TARGET1')] },
		{ call: [targetInto('TARGET2')] },
	]);
	const runPrint = machine.proc('print', [{ when: { TOKEN: '(' }, set: { ...operand, THEN: 'print()' }, call: [next] }, syntaxError]);

	const runItemTarget = machine.proc('item target', [
		{ when: { THEN: 'discard', TOKEN: ',' }, set: { THEN: 'items' }, call: [next] },
		{ when: { THEN: 'items', TOKEN: setTokens }, set: operand, call: findDirectly(loadIndex) },
		{ when: { THEN: 'items', TOKEN: setSumTokens }, set: operand, call: findDirectly(loadSum) },
		{ when: { THEN: 'items', TOKEN: indexTokens }, set: operand, call: [loadVariable('A'), openFind, next] },
		syntaxError,
	]);

	// ---- expressions ------------------------------------------------------------------------------------------------

	const startCall = machine.proc('start call', CALLS.map((name): ProcRule => {
		return { when: { TOKEN: name }, call: [next, ...push(name)] };
	}));
	const runOperand = machine.proc('operand', [
		{ when: { TOKEN: atoms }, set: operator, call: [loadValue('A')] },
		{ when: { THEN: ['assign1', 'items kept'], TOKEN: CALLS }, call: [keepValues[0]!, startCall] },
		{ when: { THEN: 'assign2', TOKEN: CALLS }, call: [...keepValues, startCall] },
		...Object.entries({ ...FUNCTIONS, ...EXTREME_FUNCTIONS }).map(([word, op]): ProcRule => {
			return { when: { TOKEN: word }, call: [next, ...push(op)] };
		}),
		{ when: { TOKEN: '(' }, call: [next, ...push('(')] },
		{ when: { TOKEN: '-' }, call: [next, ...push('neg')] },
		{ when: { TOKEN: 'not' }, call: [next, ...push('not')] },
		{ when: { TOKEN: '#' }, call: [next, ...push('#')] },
		...CALLS.map((name): ProcRule => {
			return { when: { TOKEN: name }, call: [next, ...push(name)] };
		}),
		{ when: { TOKEN: indexTokens }, call: [loadVariable('A'), openRead, next] },
		{ when: { TOKEN: directTokens }, set: operator, call: [loadVariable('A'), readDirectly('read directly', loadIndex)] },
		{ when: { TOKEN: sumTokens }, set: operator, call: [loadVariable('A'), readDirectly('read directly with sum', loadSum)] },
		{ when: { TOKEN: lengthTokens }, set: operator, call: [loadVariable('A'), loadLength, next] },
		{ when: { TOKEN: '{' }, call: [openArray, next] },
		{ when: { TOP: BUILDING, TOKEN: '}' }, set: operator, call: [closeArray] },
		// a call without arguments passes a nil that the function has no parameter for
		{ when: { TOP: CALLS, TOKEN: ')' }, set: { ...operator, ...setType('nil') } },
		{ when: { THEN: 'print()', TOP: 'none', TOKEN: ')' }, set: statement, call: [next, endLine] },
		{ when: { THEN: 'write()', TOP: 'none', TOKEN: ')' }, set: statement, call: [next] },
		{ when: { TOP: 'byte', TOKEN: ')' }, set: { ...operator, ...setType('int'), ...twoDigits(1) }, call: [clearRest('A')] },
		syntaxError,
	]);

	const notText = typed(...FALSY, 'true');
	const finishPrint = machine.proc('finish print', [
		{ when: isJoined('A'), call: [writeJoined] },
		{ when: { [typeOfA]: notText, TOKEN: '..' }, call: [raise('concat')] },
		{ when: { THEN: 'print..', [typeOfA]: notText }, call: [raise('concat')] },
		{ when: { TOKEN: ',' }, set: { ...operand, THEN: 'print' }, call: [printValue, print(' '), next] },
		{ when: { TOKEN: '..' }, set: { ...operand, THEN: 'print..' }, call: [printValue, next] },
		{ when: { TOKEN: ')' }, set: statement, call: [printValue, endLine, nextStatement] },
		syntaxError,
	]);
	const finishWrite = machine.proc('finish write', [
		{ when: isJoined('A'), call: [writeJoined] },
		{ when: { [typeOfA]: notText }, call: [raise('written')] },
		{ when: { TOKEN: ',' }, set: { ...operand, THEN: 'write()' }, call: [printValue, next] },
		{ when: { TOKEN: '..' }, set: { ...operand, THEN: 'write..' }, call: [printValue, next] },
		{ when: { TOKEN: ')' }, set: statement, call: [printValue, next] },
		syntaxError,
	]);
	/** Evaluates a value that there is no variable for. */
	const discardNext = { when: { TOKEN: ',' }, set: { ...operand, THEN: 'discard' } };
	const storeKept = targets.slice(0, -1).map((cell, index) => machine.proc(`${cell} = TEMP`, slots.map((slot) => {
		return { when: { [cell]: String(slot) }, set: freed(index), call: [copy(`TEMP${index}>VAR${slot}`)] };
	})));
	const storeNil = targets.map((cell, index) => machine.proc(`${cell} = nil`, slots.map((slot) => {
		return { when: { [cell]: String(slot) }, set: freed(index), call: [assign(`${type(`VAR${slot}`)}:${typed('nil')[0]!}`)] };
	})));
	const finishTarget = targets.map((_, index) => {
		// the last value goes straight to its variable, but the ones before it had to wait until every value was known
		const store = [...storeKept.slice(0, index), storeTarget[index]!, ...storeNil.slice(index + 1)];
		let another: ProcRule = { ...discardNext, call: [...store, next] };
		if (index + 1 < TARGETS) {
			another = { when: { TOKEN: ',' }, set: { ...operand, THEN: `assign${index + 1}` }, call: [allocate(`TEMP${index}`), copy(`A>TEMP${index}`), next] };
		}
		return machine.proc(`finish target ${index}`, [another, { set: statement, call: store }]);
	});
	const finishIf = depths.map(depth => machine.proc(`finish if ${depth}`, [
		{
			when: { [typeOfA]: typed(...FALSY), TOKEN: 'then' },
			set: statement,
			call: [skipBranch[depth]!],
		},
		{ when: { TOKEN: 'then' }, set: statement, call: [next] },
		syntaxError,
	]));
	const finishWhile = depths.map(depth => machine.proc(`finish while ${depth}`, [
		{ when: { [typeOfA]: typed(...FALSY), TOKEN: `whiledo${depth}` }, set: statement, call: [exitLoop[depth]!] },
		{ when: { TOKEN: `whiledo${depth}` }, set: statement, call: [next] },
		syntaxError,
	]));
	// everything before the PC is done once an outermost loop is, and an end like that of other loops says so
	const endRepeat = replace('end repeat', regions.map(glyph => [glyph, [token('endwhile0'), glyph]]));
	const finishUntil = depths.map(depth => machine.proc(`finish until ${depth}`, [
		{ when: { [typeOfA]: typed(...FALSY) }, set: statement, call: [jumpBack[depth]!] },
		{ set: statement, call: [leaveLoop[depth]!], ...((depth === 0) && { at: { REGION: endRepeat } }) },
	]));
	const notANumber: ProcRule = { when: { [typeOfA]: NOT_NUMBER }, call: [raise('loop')] };
	const finishStart = depths.map(depth => machine.proc(`finish start ${depth}`, [
		notANumber,
		{ when: { TOKEN: ',' }, set: { ...operand, THEN: `limit${depth}` }, call: [storeA(loopVariables[depth]!), next] },
		syntaxError,
	]));
	const finishLimit = depths.map(depth => machine.proc(`finish limit ${depth}`, [
		notANumber,
		{ when: { TOKEN: ',' }, set: { ...operand, THEN: `step${depth}` }, call: [copy(`A>LIMIT${depth}`), next] },
		{ when: { TOKEN: `fordo${depth}` }, set: statement, call: [copy(`A>LIMIT${depth}`), enterLoop[depth]!] },
		syntaxError,
	]));
	const finishCount = depths.map(depth => machine.proc(`finish count ${depth}`, [
		notANumber,
		{ when: { TOKEN: `fordo${depth}` }, set: statement, call: [takeStart, enterCount[depth]!] },
		syntaxError,
	]));
	const finishStep = depths.map(depth => machine.proc(`finish step ${depth}`, [
		notANumber,
		{
			when: { TOKEN: `fordo${depth}` },
			set: statement,
			call: [ifDigits(`check step ${depth}`, 'A', 0, [
				allocate(`STEP${depth}`),
				allocate('B'),
				copy(`A>STEP${depth}`),
				machine.proc(`has step ${depth}`, slots.map((slot) => {
					return { when: { [loopVariables[depth]!]: String(slot) }, set: { [loopVariables[depth]!]: stepped(slot) } };
				})),
				enterLoop[depth]!,
			], [raise('loop')])],
		},
		syntaxError,
	]));
	const finishEach = depths.map(depth => machine.proc(`finish each ${depth}`, [
		{ when: { TOKEN: ')' }, set: { THEN: `each do${depth}` }, call: [next] },
		syntaxError,
	]));
	const finishEachDo = depths.map(depth => machine.proc(`finish each do ${depth}`, [
		{ when: { TOKEN: `fordo${depth}`, ...isArray }, set: statement, call: [enterEach[depth]!] },
		{ when: { TOKEN: `fordo${depth}` }, call: [raise('index')] },
		syntaxError,
	]));
	/** Prints the values that a function returned, except for the last one, which is printed like any other. */
	const finishValues = machine.proc('finish values', [
		{ when: isJoined('A'), call: [writeJoined] },
		{ when: { THEN: 'print 3' }, set: { THEN: 'print 2' }, call: [printValue, print(' '), copy('MIDDLE>A')] },
		{ when: { THEN: 'print 2' }, set: { THEN: 'print' }, call: [printValue, print(' '), copy('LAST>A')] },
		{ when: { [typeOfA]: notText }, call: [raise('written')] },
		{ when: { THEN: 'write 3' }, set: { THEN: 'write 2' }, call: [printValue, copy('MIDDLE>A')] },
		{ when: { THEN: 'write 2' }, set: { THEN: 'write()' }, call: [printValue, copy('LAST>A')] },
	]);
	const finish = machine.proc('finish', [
		...raiseErrors,
		{ when: { THEN: ['print()', 'print', 'print..'] }, call: [finishPrint] },
		{ when: { THEN: 'single' }, call: [storeTarget[0]!, machine.proc('finish single', [{ ...discardNext, call: [next] }, { set: statement }])] },
		{ when: { THEN: 'return' }, call: [machine.proc('finish first value', [{ when: { TOKEN: ',' }, call: [finishReturn] }, { call: [returnValue] }])] },
		{ when: { THEN: 'discard' }, call: [machine.proc('finish discard', [{ ...discardNext, call: [next] }, { set: statement }])] },
		{ when: { THEN: 'insert' }, call: [machine.proc('finish insert', [{ when: { TOKEN: ',' }, set: operand, call: [openWrite, next] }, syntaxError])] },
		...Object.entries({ 'assign': finishTarget, 'if': finishIf, 'while': finishWhile, 'until': finishUntil, 'start': finishStart, 'limit': finishLimit, 'count': finishCount, 'step': finishStep, 'each': finishEach, 'each do': finishEachDo })
			.flatMap(([name, lookups]) => lookups.map((lookup, index): ProcRule => {
				return { when: { THEN: `${name}${index}` }, call: [lookup] };
			})),
		{ when: { THEN: ['write()', 'write..'] }, call: [finishWrite] },
		{ when: { THEN: ['return 2', 'return 3'] }, call: [finishReturn] },
		{ when: { THEN: ['print 2', 'print 3', 'write 2', 'write 3'] }, call: [finishValues] },
	]);

	const atLeast = (precedence: number): string[] => [...Object.keys(PRECEDENCE), ...DECIDED].filter(op => PRECEDENCE[op.replace(' decided', '')]! >= precedence);
	/** Every token that starts with one of these operators. */
	const operatorTokens = (ops: string[]): string[] => ops.flatMap(op => [op, ...startingWith(direct(op))]);
	const joining = ['print..', 'write..'];
	const printing = ['print()', 'print', 'write()', ...joining];
	const printingList = ['print()', 'print'];
	// Most operands in real programs are small literals, and those can be worked into A without loading B, which would mean
	// clearing the rest of it and then looking through it for the digits that are not there.
	const higherDigits = DIGIT_COLUMNS.slice(1).flatMap(column => machine.valueGlyphs(`A.${column}`, NON_ZERO));
	const digitsOfA = seeing(cellsOf('A', DIGIT_COLUMNS));
	const carry: Lookup = { name: 'carry', filter: [...digitsOfA, ...columnEnd] };
	carry.rules = [
		{ input: [digit.slice(0, 9).flat()], actions: [[0, bump]] },
		{ input: [digit[9]!, digitsOfA], actions: [[1, carry], [0, machine.setter(0)]] },
		{ input: [digit[9]!, columnEnd], actions: [[1, bump], [0, machine.setter(0)]] },
	];
	const isInt = machine.valueGlyphs(typeOfA, INT);
	const isNeg = machine.valueGlyphs(typeOfA, NEG);
	const digitsFrom = (first: number, last: number): number[] => digit.slice(first, last + 1).flat();
	// zeros above the lowest digit are left out, so that the first one seen there says whether the number is longer
	const literalView = [machine.head, ...seeing([typeOfA, 'A.0']), ...higherDigits, ...columnEnd];
	/** Changes the lowest digit and passes a carry or a borrow on to the ones above it. */
	const passOn = (name: string, by: number, onwards: Lookup): Lookup => raw(name, digitsOfA, [{ input: [digitsOfA, digitsOfA], actions: [[1, onwards], [0, shiftDigits(by)]] }]);
	const setTypeTo = (name: string): Lookup => machine.setter(TYPES.indexOf(name));
	const comparisons: Record<string, (first: number, second: number) => boolean> = {
		'<': (first, second) => first < second,
		'>': (first, second) => first > second,
		'<=': (first, second) => first <= second,
		'>=': (first, second) => first >= second,
		'==': (first, second) => first === second,
		'~=': (first, second) => first !== second,
	};
	/** Divides A, which is not negative, by one digit. */
	const divideSmall = (op: string, value: number): Lookup[] => {
		if (op === '%') {
			return [moduloDigit(value), takeRemainder('A')];
		}
		return value === 1 ? [] : [divideByDigit(value), assign('S.0:0')];
	};
	/** The cases that are worth it: anything else goes on to load B after all. */
	const literalRules = (op: string, value: number): Rule[] => {
		const holds = comparisons[op];
		if (holds) {
			const truth = (first: number): Rule['actions'] => [[1, setTypeTo(String(holds(first, value)))]];
			// a longer number is bigger than any digit, so there is only a need to look for one if that would matter
			const same = range(10).filter(first => holds(first, value) === holds(10, value));
			const others = range(10).filter(first => !same.includes(first));
			const rules: Rule[] = [];
			if (same.length > 0) {
				rules.push({ input: [head, isInt, same.flatMap(first => digit[first]!)], actions: truth(10) });
			}
			if (others.length > 0) {
				rules.push(
					{ input: [head, isInt, others.flatMap(first => digit[first]!), higherDigits], actions: truth(10) },
					{ input: [head, isInt], actions: truth(others[0]!) },
				);
			}
			rules.push({ input: [head, isNeg], actions: truth(-1) });
			return rules;
		}
		if (op === '+' && value > 0) {
			return [
				{ input: [head, isInt, digitsFrom(0, 9 - value)], actions: [[2, shiftDigits(value)]] },
				{ input: [head, isInt, digitsOfA], actions: [[2, passOn(`carry ${value}`, value, carry)], [0, settle('A')]] },
			];
		}
		if (op === '-' && value > 0) {
			return [
				{ input: [head, isInt, digitsFrom(value, 9)], actions: [[2, shiftDigits(-value)]] },
				{ input: [head, isInt, digitsOfA, higherDigits], actions: [[2, passOn(`borrow ${value}`, -value, lend('A'))]] },
				...range(value).map((first): Rule => {
					return { input: [head, isInt, digit[first]!], actions: [[2, machine.setter(value - first)], [1, setTypeTo('neg')]] };
				}),
			];
		}
		const isNumber = [...isInt, ...isNeg];
		if (op === '*' && value > 0) {
			return [{ input: [head, isNumber], actions: inOrder(multiplyBy(value)) }];
		}
		if ((op === '//' || op === '%') && value > 0) {
			return [{ input: [head, isInt], actions: inOrder(divideSmall(op, value)) }];
		}
		return [];
	};
	const loadLiteral = range(10).map(value => sequence(`load literal ${value}`, [allocate('B'), sequence(`B = ${value}`, [clearRest('B'), loadDigits('B')], { ...setType('int', 'B'), ...twoDigits(value, 'B') })]));
	/** Works a digit into A. */
	const applyLiteral = Object.fromEntries(JOINED.map(op => [op, range(10).map((value): Lookup[] => {
		const slow = [loadLiteral[value]!, operations[op]!];
		const rules = literalRules(op, value);
		return rules.length === 0 ? slow : [raw(`A ${op} ${value}`, literalView, [...rules, { input: [head], actions: inOrder(slow) }])];
	})]));
	const withLiteral = memo((op: string) => machine.proc(`${op} literal`, range(10).map((value): ProcRule => {
		return {
			when: { TOKEN: `${direct(op)} int${value}` },
			call: [next, machine.proc(`${op} ${value}`, [
				// the literal goes on
				{ when: { TOKEN: numbered('digit', 10) }, call: [loadLiteral[value]!, operations[op]!] },
				{ call: applyLiteral[op]![value]! },
			])],
		};
	})));
	const shiftDown = sweepUp('shift down A', ['A'], [
		...unequalPairs.map(([first, second]): Rule => {
			return { input: [columnStart, digit[first]!, columnStart, digit[second]!], actions: [[1, machine.setter(second)]] };
		}),
		{ input: [columnStart, nonZeroDigit, columnEnd], actions: [[1, machine.setter(0)]] },
	]);
	const addZero = (register: string): Lookup[] => [makeRoom(register), shift(register), assign(`${register}.0:0`)];
	const applyPower = MOVING.flatMap((op, row) => range(MAX_ZEROS).map((index): ProcRule => {
		const zeros = index + 1;
		const slow: ProcRule = { call: [loadLiteral[1]!, ...range(zeros).flatMap(() => addZero('B')), operations[op]!] };
		const lowest = range(zeros).flatMap(column => machine.valueGlyphs(`A.${column}`, NON_ZERO));
		const divided = range(zeros).map(() => shiftDown);
		const quick: Record<string, ProcRule[]> = {
			'*': [{ when: { [typeOfA]: NUMBER }, call: range(zeros).flatMap(() => addZero('A')) }],
			'//': [
				{ when: { [typeOfA]: INT }, call: divided },
				// rounds down, which is away from zero
				{
					when: { [typeOfA]: NEG },
					call: [raw(`A //= e${zeros}`, [machine.head, ...lowest], [
						{ input: [head, lowest], actions: inOrder([...divided, increment('A')]) },
						{ input: [head], actions: inOrder([...divided, normalize]) },
					])],
				},
			],
			'%': [{ when: { [typeOfA]: INT }, call: [sweepUp(`clear A from ${zeros}`, ['A'], clearRules, String(zeros))] }],
		};
		return { when: { TOKEN: powers[row]![index]! }, call: [machine.proc(`A ${op}= e${zeros}`, [...quick[op]!, slow]), next] };
	}));
	/** What a comparison comes to when the operands are the other way round. */
	const mirrored: Record<string, string> = { '<': '>', '>': '<', '<=': '>=', '>=': '<=', '==': '==', '~=': '~=' };
	/** Works a variable into A. */
	const applyVariable = Object.fromEntries(JOINED.map(op => [op, slots.map((slot): Lookup => {
		const variable = `VAR${slot}`;
		const bothInts = { [type(variable)]: INT, [typeOfA]: INT };
		let quick: ProcRule[] = [];
		if (op === '+') {
			quick = [{ when: bothInts, call: [sweepUp(`A += ${variable}`, [variable, 'A'], addToSecond), settle('A')] }];
		} else if (op === '-') {
			quick = [{ when: bothInts, call: [sweepUp(`A -= ${variable}`, [variable, 'A'], subtractFromSecond), fixSign] }];
		} else if (op in mirrored) {
			quick = [{ when: bothInts, call: [compare(`${variable},A`), setTruth(mirrored[op]!)] }];
		}
		const slow = [allocate('B'), copy(`${variable}>B`), operations[op]!];
		if (op === '*') {
			quick = [{
				when: { [type(variable)]: NUMBER, [typeOfA]: INT },
				call: [ifDigits(`A * ${variable}`, 'A', 1, slow, [machine.proc(`A = ${variable} * digit`, [
					...whenDigit('A.0', value => [copy(`${variable}>A`), ...multiplyBy(value)], 1),
					{ set: setType('int') },
				])])],
			}];
		} else if (op === '//' || op === '%') {
			quick = [{
				when: bothInts,
				call: [ifDigits(`A ${op} ${variable}`, variable, 1, slow, [machine.proc(`A ${op} digit of ${variable}`, [
					...whenDigit(`${variable}.0`, value => divideSmall(op, value), 1),
					{ set: setType('division') },
				])])],
			}];
		}
		return machine.proc(`A ${op}= ${variable}`, [...quick, { call: slow }]);
	})]));
	const withVariable = memo((op: string) => machine.proc(`${op} variable`, slots.map((slot): ProcRule => {
		return { when: { TOKEN: `${direct(op)} id${slot}` }, call: [applyVariable[op]![slot]!, next] };
	})));
	machine.define(foldParameter, FOLDS.flatMap(op => range(REPEATABLE).map((slot): ProcRule => {
		return { when: { TOKEN: `fold ${op} id${slot}` }, call: [applyVariable[op]![slot]!] };
	})));
	machine.define(addToIndex, ['+', '-'].flatMap((op): ProcRule[] => [
		{ when: { TOKEN: ints.slice(0, 10).map(name => `${direct(op)} ${name}`) }, call: [withLiteral(op)] },
		{ when: { TOKEN: identifiers.map(name => `${direct(op)} ${name}`) }, call: [withVariable(op)] },
	]));
	const withPower = machine.proc('power literal', applyPower);
	const joinedRules = (top: Record<string, string>): ProcRule[] => [{ when: { ...top, TOKEN: powers.flat() }, call: [withPower] }, ...JOINED.flatMap((op): ProcRule[] => [
		{ when: { ...top, TOKEN: ints.slice(0, 10).map(name => `${direct(op)} ${name}`) }, call: [withLiteral(op)] },
		{ when: { ...top, TOKEN: identifiers.map(name => `${direct(op)} ${name}`) }, call: [withVariable(op)] },
	])];

	// ---- instructions -----------------------------------------------------------------------------------------------

	// Each of these does a whole statement (see fuse.ts), and then the PC only has to move once. The common cases work on the
	// variables where they are. Everything else goes through A and B like it does for other statements.
	const isTest = ({ target }: Instruction): boolean => target === undefined;
	const isPlain = ({ loop, moved }: Instruction): boolean => loop === undefined && moved === undefined;
	const instructionsWhere = (matches: (instruction: Instruction) => boolean): string[] => instructions.filter(instruction => matches(instruction)).map(({ name }) => name);
	/** Runs something for the instructions that match, if there are any. */
	const forInstructions = (matches: (instruction: Instruction) => boolean, call: Lookup[], set?: Record<string, string>): ProcRule[] => {
		const names = instructionsWhere(matches);
		return names.length > 0 ? [{ when: { TOKEN: names }, set, call }] : [];
	};
	machine.define(takeStart, slots.map((slot) => {
		return { when: { TARGET0: String(slot) }, call: [applyVariable['-']![slot]!] };
	}));
	const passBlock = raw('pass block', [...pcGlyphs, ...tokensOf([...branches, ...exits])], depths.flatMap((depth): Rule[] => [
		{ back: [[token(branches[depth]!)]], input: [regions], actions: [[0, passBranch[depth]!]] },
		// the start of a loop is before the PC, so leaving one has to start at HEAD
		{ back: [[token(exits[depth]!)]], input: [regions, pc], actions: toExit[depth]! },
	]));
	const notTaken = raw('block not taken', [machine.head, ...anyToken, ...pcGlyphs], [{
		input: [head, anyToken, regions],
		actions: [[2, passBlock], [1, nextStatementToken], [0, goOnFromEnd]],
	}]);
	const branchOn = (holds: boolean): Rule['actions'] => [[0, holds ? nextStatement : notTaken]];

	const loadFirst = machine.proc('load first', [
		...slots.flatMap(slot => forInstructions(({ first }) => first === `id${slot}`, [copy(`VAR${slot}>A`)])),
		...ints.flatMap((name, value) => forInstructions(({ first }) => first === name, [clearRest('A')], { ...setType('int'), ...twoDigits(value) })),
		...['true', 'false', 'nil'].flatMap(word => forInstructions(({ first }) => first === word, [], setType(word))),
	]);
	/** Later variables come first in memory. These get lookups for both at once. */
	const variablePairs = slots.flatMap(high => slots.slice(0, high).filter(low => (high + 1) * (low + 1) <= MAX_PAIR_RARITY).map(low => [high, low] as const));
	const applyStep = range(2).map((index) => {
		const isStep = (op: string, matches: (operand: string) => boolean) => ({ steps }: Instruction): boolean => {
			const step = steps[index];
			return step !== undefined && step[0] === op && matches(step[1]);
		};
		// comparing with a round number only gets here if it is an error, and then any number will do
		const loadLiteralOfStep = machine.proc(`load literal of step ${index}`, ints.flatMap((name, value) => forInstructions(
			({ steps }) => steps[index]?.[1] === name || (value === 99 && ROUND_NUMBERS.has(steps[index]?.[1] ?? '')),
			[clearRest('B')],
			{ ...setType('int', 'B'), ...twoDigits(value, 'B') },
		)));
		return machine.proc(`step ${index}`, JOINED.flatMap(op => forInstructions(isStep(op, () => true), [machine.proc(`step ${index} ${op}`, [
			...range(10).flatMap(value => forInstructions(isStep(op, operand => operand === `int${value}`), applyLiteral[op]![value]!)),
			...slots.flatMap(slot => forInstructions(isStep(op, operand => operand === `id${slot}`), [applyVariable[op]![slot]!])),
			...forInstructions(isStep(op, operand => ints.indexOf(operand) > 9 || ROUND_NUMBERS.has(operand)), [allocate('B'), loadLiteralOfStep, operations[op]!]),
		])])));
	}) as [Lookup, Lookup];
	const decideTest = machine.proc('decide test', [
		...raiseErrors,
		{ when: { [typeOfA]: typed(...FALSY) }, call: [notTaken] },
		{ call: [nextStatement] },
	]);
	const storeResult = machine.proc('store result', [
		...raiseErrors,
		...slots.flatMap(slot => forInstructions(({ target, moved }) => target === slot && moved === undefined, [copy(`A>VAR${slot}`), nextStatement])),
		...variablePairs.flatMap(pair => [pair, pair.toReversed()] as [number, number][]).flatMap(([to, from]) => forInstructions(
			({ moved, target }) => moved === to && target === from,
			[copy(`VAR${from}>VAR${to}`), copy(`A>VAR${from}`), nextStatement],
		)),
	]);
	// knowing the variable already saves looking it up at both ends
	const isInPlace = ({ first, steps, target }: Instruction, slot: number): boolean => target === slot && first === `id${slot}` && steps.length === 1;
	const inPlaceThroughA = slots.map(slot => [copy(`VAR${slot}>A`), applyStep[0], machine.proc(`store into ${slot}`, [
		...raiseErrors,
		{ call: [copy(`A>VAR${slot}`), nextStatement] },
	])]);
	const throughA = machine.proc('instruction through A', [
		...slots.flatMap(slot => forInstructions(instruction => isInPlace(instruction, slot), inPlaceThroughA[slot]!)),
		...[true, false].flatMap(isDecision => range(3).flatMap(count => forInstructions(
			instruction => isTest(instruction) === isDecision && instruction.steps.length === count,
			[loadFirst, ...applyStep.slice(0, count), isDecision ? decideTest : storeResult],
		))),
	]);

	// These rules match a digit in any register, and the filter picks which one, so all variables share them.
	const instructionToken = seeing(['TOKEN']);
	const isInstructionFor = (matches: (instruction: Instruction) => boolean): GlyphSet => machine.valueGlyphs('TOKEN', instructionsWhere(matches));
	/** Cells of any register that hold one of these values. Rules pack better when their sets of glyphs do not overlap. */
	const inColumns = (columns: string[], values = range(10)): GlyphSet => registers.flatMap(register => seeingValues(cellsOf(register, columns), values));
	const isIntType = inColumns(['type'], [TYPES.indexOf('int')]);
	// HarfBuzz only gives up on a rule for free if one of the first two glyphs is wrong, so those have to be the telling ones.
	// A type that is almost always the same does not tell much, which is why some lookups only see the others.
	const oddTypes = TYPES.keys().filter(index => index !== TYPES.indexOf('int')).toArray();
	const isNegType = inColumns(['type'], [TYPES.indexOf('neg')]);
	const isHigher = inColumns(DIGIT_COLUMNS.slice(INITIAL_DIGITS), range(10).slice(1));
	const viewOf = (register: string, columns: string[], hasHigher = false): GlyphSet => {
		const view = [machine.head, ...instructionToken, ...seeing(cellsOf(register, columns))];
		if (hasHigher) {
			view.push(...seeingValues(cellsOf(register, DIGIT_COLUMNS.slice(INITIAL_DIGITS)), range(10).slice(1)), ...columnEnd);
		}
		return view;
	};
	/** Digits in one column, in parts, because a rule with many of them at once cannot be packed together with others. */
	const digitParts = (column: number, values: number[]): GlyphSet[] => range(Math.ceil(values.length / 4)).map(part => inColumns([String(column)], values.slice(4 * part, 4 * (part + 1))));
	const otherwise: Rule = { input: [head], actions: [[0, throughA]] };

	const isLiteralTest = (instruction: Instruction): boolean => isTest(instruction) && instruction.steps.length === 1 && ints.includes(instruction.steps[0]![1]);
	const literalOf = ({ steps }: Instruction): number => ints.indexOf(steps[0]![1]);
	const onesRules = COMPARISONS.flatMap(op => range(10).flatMap((ones) => {
		const names = isInstructionFor(instruction => isLiteralTest(instruction) && instruction.steps[0]![0] === op && literalOf(instruction) % 10 === ones);
		return [true, false].flatMap(holds => digitParts(0, range(10).filter(value => comparisons[op]!(value, ones) === holds))
			.map((values): Rule => {
				return { input: [head, names, values], actions: branchOn(holds) };
			}));
	}));
	const compareOnes = machine.proc('compare ones', slots.flatMap(slot => forInstructions(
		instruction => isLiteralTest(instruction) && instruction.first === `id${slot}`,
		[raw(`compare ones of ${slot}`, viewOf(`VAR${slot}`, ['0']), onesRules)],
	)));
	const tensRules = [
		// most literals are small, so those go first
		...range(10).flatMap(tens => COMPARISONS.flatMap((op): Rule[] => {
			const holds = comparisons[op]!;
			const matches = (instruction: Instruction): boolean => isLiteralTest(instruction) && instruction.steps[0]![0] === op && Math.floor(literalOf(instruction) / 10) === tens;
			if (instructionsWhere(matches).length === 0) {
				return [];
			}
			const names = isInstructionFor(matches);
			return [
				...digitParts(1, range(10).slice(tens + 1)).map((values): Rule => {
					return { input: [head, names, values], actions: branchOn(holds(1, 0)) };
				}),
				...digitParts(1, range(tens + 1)).map((values): Rule => {
					return { input: [head, names, values, isHigher], actions: branchOn(holds(1, 0)) };
				}),
				{ input: [head, names, inColumns(['1'], [tens])], actions: [[0, compareOnes]] },
				...digitParts(1, range(tens)).map((values): Rule => {
					return { input: [head, names, values], actions: branchOn(holds(0, 1)) };
				}),
				{ input: [head, names, isNegType], actions: branchOn(holds(0, 1)) },
			];
		})),
		otherwise,
	];

	// Comparing with 100 or 1,000 only takes a look at how long the number is.
	const roundRules: Rule[] = [
		...([['<', true], ['>=', false]] as const).flatMap(([op, isShorter]) => {
			const names = isInstructionFor(({ steps }) => steps[0]?.[0] === op && ROUND_NUMBERS.has(steps[0]![1]));
			return [
				{ input: [head, names, isNegType], actions: branchOn(isShorter) },
				{ input: [head, names, isIntType, isHigher], actions: branchOn(!isShorter) },
				{ input: [head, names, isIntType], actions: branchOn(isShorter) },
			];
		}),
		otherwise,
	];
	const compareRound = (slot: number, length: number): Lookup => {
		const register = `VAR${slot}`;
		return raw(`compare ${slot} with ${length} zeros`, [
			machine.head,
			...instructionToken,
			...seeing([type(register)]),
			...seeingValues(cellsOf(register, DIGIT_COLUMNS.slice(length)), range(10).slice(1)),
			...columnEnd,
		], roundRules);
	};

	const isRemainderTest = (instruction: Instruction): boolean => isTest(instruction) && instruction.steps.length === 2 && ints.includes(instruction.steps[0]![1]);
	const remainderTests = range(MAX_DIVISOR + 1).slice(2).flatMap(divisor => ([['==', 0], ['~=', 0], ['==', 1]] as const).map(([op, remainder]) => {
		return { divisor, op, remainder };
	}));
	// HarfBuzz tries rules one by one, except that it goes straight to the ones for the first glyph. So HEAD says which test it is.
	const testGlyphs = remainderTests.map((_, index) => machine.opcodes[index + 1]!);
	const [toHead, ...toTests] = machine.opcodeSetters as [Lookup, ...Lookup[]];
	const remainderRules = [
		...remainderTests.flatMap(({ divisor, op, remainder }, index): Rule[] => {
			const ones = (tens: number, holds: boolean): GlyphSet[] => digitParts(0, range(10).filter(value => comparisons[op]!(((10 * tens) + value) % divisor, remainder) === holds));
			const rule = (values: GlyphSet, holds: boolean, rest: GlyphSet[]): Rule => {
				return { input: [[testGlyphs[index]!], isIntType, values, ...rest], actions: [[0, toHead], ...branchOn(holds)] };
			};
			// the higher digits do not matter to these
			if (10 % divisor === 0) {
				return [true, false].flatMap(holds => ones(0, holds).map(values => rule(values, holds, [])));
			}
			return range(10).flatMap(tens => [true, false].flatMap(holds => ones(tens, holds).map(values => rule(values, holds, [inColumns(['1'], [tens]), columnEnd]))));
		}),
		{ input: [testGlyphs], actions: [[0, toHead], [0, throughA]] } satisfies Rule,
	];
	const startRemainder = (slot: number): Lookup => {
		const test = raw(`remainder at ${slot}`, [...testGlyphs, ...viewOf(`VAR${slot}`, ['type', '0', '1'], true).filter(glyph => glyph !== machine.head && !instructionToken.includes(glyph))], remainderRules);
		return raw(`remainder of ${slot}`, [machine.head, ...instructionToken, ...seeing(['THEN'])], remainderTests.map(({ divisor, op, remainder }, index): Rule => {
			const names = isInstructionFor(instruction => isRemainderTest(instruction) && literalOf(instruction) === divisor && instruction.steps[1]![0] === op && instruction.steps[1]![1] === `int${remainder}`);
			return { input: [head, names], actions: [[0, toTests[index]!], [0, test]] };
		}));
	};

	const isBump = ({ first, steps, target }: Instruction, op: string): boolean => first === `id${target}` && steps.length === 1 && steps[0]![0] === op && ints.includes(steps[0]![1]);
	const carryOn = machine.proc('carry on', slots.flatMap((slot) => {
		const register = `VAR${slot}`;
		const digits = seeing(cellsOf(register, DIGIT_COLUMNS));
		return forInstructions(({ target }) => target === slot, [
			raw(`carry from ones of ${slot}`, [machine.head, ...digits], [{ input: [head, digits, digits], actions: [[2, incrementDigit(register)]] }]),
			settle(register),
		]);
	}));
	const bumpRules: Rule[] = [
		...range(10).toSorted((first, second) => Number(first === 0) - Number(second === 0)).flatMap((value): Rule[] => {
			const [added, taken] = ['+', '-'].map(op => isInstructionFor(instruction => isBump(instruction, op) && literalOf(instruction) === value)) as [GlyphSet, GlyphSet];
			const shifted = (by: number): [number, Lookup][] => (by === 0 ? [] : [[2, shiftDigits(by)]]);
			return [
				...digitParts(0, range(10 - value)).map((ones): Rule => {
					return { input: [head, added, ones], actions: [...shifted(value), [0, nextStatement]] };
				}),
				...digitParts(0, range(10).slice(10 - value)).flatMap((ones): Rule[] => [
					{ input: [head, added, ones, inColumns(['1'], range(9))], actions: [[3, bump], ...shifted(value), [0, nextStatement]] },
					{ input: [head, added, ones], actions: [...shifted(value), [0, carryOn], [0, nextStatement]] },
				]),
				...digitParts(0, range(10).slice(value)).map((ones): Rule => {
					return { input: [head, taken, ones], actions: [...shifted(-value), [0, nextStatement]] };
				}),
				...digitParts(0, range(value)).map((ones): Rule => {
					return { input: [head, taken, ones, inColumns(['1'], range(10).slice(1))], actions: [[3, shiftDigits(-1)], ...shifted(-value), [0, nextStatement]] };
				}),
			];
		}),
		otherwise,
	];

	// `n = 3 * n + 1` takes one sweep, because what it adds can go in like a carry does
	const scaleOf = ({ first, steps, target }: Instruction, slot: number): { op: string; by: number; added: number; } | undefined => {
		const [step, added] = steps;
		const by = step ? ints.indexOf(step[1]) : -1;
		const more = added ? ints.indexOf(added[1]) : 0;
		if (target !== slot || first !== `id${slot}` || !step || !['*', '//'].includes(step[0]) || by < 2 || by > 9 || more >= by || by * (slot + 1) > MAX_SCALE_RARITY) {
			return undefined;
		}
		return { op: step[0], by, added: more };
	};
	const scaleRules = slots.flatMap((slot): ProcRule[] => {
		const register = `VAR${slot}`;
		const scales = (op: string, by: number) => (instruction: Instruction): boolean => {
			const scale = scaleOf(instruction, slot);
			return scale?.op === op && scale.by === by;
		};
		const scaleBy = machine.proc(`scale ${slot}`, range(10).slice(2).flatMap(by => [
			...forInstructions(scales('*', by), [timesDigit(register, by), settle(register), nextStatement]),
			...forInstructions(scales('//', by), [divideDigit(register, by), assign('S.0:0'), nextStatement]),
		]));
		const startScale = machine.proc(`start scale ${slot}`, [
			...range(10).flatMap(added => forInstructions(instruction => scaleOf(instruction, slot)?.added === added, [scaleBy], { 'S.0': String(added) })
				.map((rule) => {
					return { ...rule, when: { ...rule.when, [type(register)]: INT } };
				})),
			{ call: [throughA] },
		]);
		return forInstructions(instruction => scaleOf(instruction, slot) !== undefined, [startScale]);
	});

	const isConstant = ({ first }: Instruction): boolean => !identifiers.includes(first);
	const [anyType, anyOnes, anyTens] = ['type', '0', '1'].map(column => inColumns([column])) as [GlyphSet, GlyphSet, GlyphSet];
	const constantRules: Rule[] = [
		...['true', 'false', 'nil'].map((word): Rule => {
			return { input: [head, isInstructionFor(({ first }) => first === word), anyType], actions: [[2, setTypeTo(word)], [0, nextStatement]] };
		}),
		// it only sees higher digits that are not zero
		{ input: [head, instructionToken, anyType, anyOnes, anyTens, isHigher], actions: [[0, throughA]] },
		...ints.map((name, value): Rule => {
			return {
				input: [head, isInstructionFor(({ first }) => first === name), anyType, anyOnes, anyTens],
				actions: [[2, setTypeTo('int')], [3, machine.setter(value % 10)], [4, machine.setter(Math.floor(value / 10))], [0, nextStatement]],
			};
		}),
	];

	const bothInts = (high: number, low: number): ProcRule['when'] => {
		return { [type(`VAR${high}`)]: INT, [type(`VAR${low}`)]: INT };
	};
	const itemsWhere = (matches: (instruction: ItemInstruction) => boolean): string[] => itemInstructions.filter(instruction => matches(instruction)).map(({ name }) => name);
	const decideOrder = machine.proc('decide order', COMPARISONS.flatMap(op => [true, false].flatMap((isHighFirst): ProcRule[] => {
		const TOKEN = instructionsWhere((instruction) => {
			const { first, steps } = instruction;
			if (!isTest(instruction) || steps.length !== 1 || steps[0]![0] !== op || !identifiers.includes(steps[0]![1])) {
				return false;
			}
			const isFirstHigher = identifiers.indexOf(first) > identifiers.indexOf(steps[0]![1]);
			return isFirstHigher === isHighFirst;
		});
		// later items come first in memory too
		if (!isHighFirst) {
			TOKEN.push(...itemsWhere(instruction => instruction.op === op));
		}
		const holds = OUTCOMES[isHighFirst ? op : mirrored[op]!]!;
		return [
			{ when: { TOKEN, [RESULT]: holds }, set: { [RESULT]: EQUAL }, call: [nextStatement] },
			{ when: { TOKEN }, set: { [RESULT]: EQUAL }, call: [notTaken] },
		];
	})));
	/** Adds two numbers and moves on, like `a, b = b, a + b` does. The sum goes to one of them, and what that was to the other. */
	const sumAndMove = (isSumSecond: boolean): Rule[] => pairs.flatMap(([first, second]) => [0, 1].map((carried): Rule => {
		const total = first + second + carried;
		const actions: Rule['actions'] = [
			[0, machine.setter(0)],
			[1, machine.setter(isSumSecond ? second : total % 10)],
			[2, machine.setter(isSumSecond ? total % 10 : first)],
		];
		if (total > 9) {
			actions.push([3, bump]);
		}
		return { input: [sweep[carried]!, digit[first]!, digit[second]!, anySweep], actions };
	}));
	const [sumToSecond, sumToFirst] = [sumAndMove(true), sumAndMove(false)];
	const pairRules = variablePairs.flatMap(([high, low]): ProcRule[] => {
		const [first, second] = [`VAR${high}`, `VAR${low}`];
		const isPair = (one: string, other: string): boolean => one === `id${high}` && other === `id${low}`;
		const quick = (name: string, calls: Lookup[]): Lookup[] => [machine.proc(name, [{ when: bothInts(high, low), call: calls }, { call: [throughA] }])];
		const isMove = (one: number, other: number) => ({ moved, target }: Instruction): boolean => moved === one && target === other;
		const isSum = ({ first: start, steps, target }: Instruction): boolean => start === `id${target}` && steps.length === 1 && steps[0]![0] === '+';
		return [
			...forInstructions(
				instruction => isTest(instruction) && instruction.steps.length === 1 && (isPair(instruction.first, instruction.steps[0]![1]) || isPair(instruction.steps[0]![1], instruction.first)),
				quick(`compare ${first} and ${second}`, [compare(`${first},${second}`), decideOrder]),
			),
			...forInstructions(
				instruction => isSum(instruction) && isPair(instruction.first, instruction.steps[0]![1]),
				quick(`${first} += ${second}`, [add(`${first},${second}`), settle(first), nextStatement]),
			),
			...forInstructions(
				instruction => isSum(instruction) && isPair(instruction.steps[0]![1], instruction.first),
				quick(`${second} += ${first}`, [sweepUp(`${second} += ${first}`, [first, second], addToSecond), settle(second), nextStatement]),
			),
			...forInstructions(isMove(high, low), quick(`move ${second} to ${first}`, [sweepUp(`${second} to ${first}`, [first, second], sumToSecond), settle(second), nextStatement])),
			...forInstructions(isMove(low, high), quick(`move ${first} to ${second}`, [sweepUp(`${first} to ${second}`, [first, second], sumToFirst), settle(first), nextStatement])),
		];
	});

	// Whether one variable divides another can be read off their digits, if both are below 100.
	const isZeroTest = ({ steps }: Instruction, op: string): boolean => steps.length === 2 && steps[1]![0] === op && steps[1]![1] === 'int0' && identifiers.includes(steps[0]![1]);
	const [ifDivides, ifNot] = [true, false].map(divides => machine.proc(`divides ${divides}`, [
		...forInstructions(instruction => isZeroTest(instruction, '=='), [divides ? nextStatement : notTaken]),
		...forInstructions(instruction => isZeroTest(instruction, '~='), [divides ? notTaken : nextStatement]),
	])) as [Lookup, Lookup];
	// HarfBuzz only gives up on a rule for free if one of the first two glyphs is wrong, so those have to be the telling ones
	const divideRules = (isHighFirst: boolean): Rule[] => {
		const digitsOf = (value: number): [ones: GlyphSet, tens: GlyphSet] => [inColumns(['0'], [value % 10]), inColumns(['1'], [Math.floor(value / 10)])];
		const rule = (dividend: [GlyphSet, GlyphSet], divisor: [GlyphSet, GlyphSet], action: Lookup): Rule => {
			const [first, second] = isHighFirst ? [dividend, divisor] : [divisor, dividend];
			return { input: [head, first[0], second[0], first[1], second[1], columnEnd], actions: [[0, action]] };
		};
		const nonZero = range(10).slice(1);
		return [
			...range(100).slice(1).flatMap(divisor => range(100).filter(value => value % divisor === 0).map(value => rule(digitsOf(value), digitsOf(divisor), ifDivides))),
			rule([anyOnes, anyTens], [inColumns(['0'], nonZero), anyTens], ifNot),
			rule([anyOnes, anyTens], [anyOnes, inColumns(['1'], nonZero)], ifNot),
			otherwise,
		];
	};
	const [divideHigh, divideLow] = [divideRules(true), divideRules(false)];
	/** For a divisor below 10, and a first number that has these tens. The ones of both are all that is left to look at. */
	const divideOnes = (isHighFirst: boolean, tens: number): Rule[] => [
		...range(10).slice(1).flatMap(divisor => [true, false].flatMap(divides => digitParts(0, range(10).filter(ones => Object.is(((10 * tens) + ones) % divisor, 0) === divides))
			.map((ones): Rule => {
				const other = inColumns(['0'], [divisor]);
				return { input: [head, ...(isHighFirst ? [ones, other] : [other, ones])], actions: [[0, divides ? ifDivides : ifNot]] };
			}))),
		otherwise,
	];
	const onesOfDivision = [true, false].map(isHighFirst => range(DIVIDED_TENS).map(tens => divideOnes(isHighFirst, tens)));
	const divisionRules = variablePairs.flatMap(([high, low]) => [true, false].flatMap((isHighFirst) => {
		const [dividend, divisor] = isHighFirst ? [high, low] : [low, high];
		const names = [`VAR${high}`, `VAR${low}`];
		const higher = seeingValues(names.flatMap(name => cellsOf(name, DIGIT_COLUMNS.slice(INITIAL_DIGITS))), range(10).slice(1));
		const divideBoth = raw(`${dividend} by ${divisor}`, [machine.head, ...seeing(names.flatMap(name => cellsOf(name, ['0', '1']))), ...higher, ...columnEnd], isHighFirst ? divideHigh : divideLow);
		let divide = divideBoth;
		if ((high + 1) * (low + 1) <= MAX_DIVISION_RARITY) {
			divide = raw(`tens of ${dividend} by ${divisor}`, [machine.head, ...seeing(names.map(name => `${name}.1`)), ...higher, ...columnEnd], [
				...range(DIVIDED_TENS).map((tens): Rule => {
					const columns = [inColumns(['1'], [tens]), inColumns(['1'], [0])];
					const ones = raw(`ones of ${dividend} by ${divisor} after ${tens}`, [machine.head, ...seeing(names.map(name => `${name}.0`))], onesOfDivision[isHighFirst ? 0 : 1]![tens]!);
					return { input: [head, ...(isHighFirst ? columns : columns.toReversed()), columnEnd], actions: [[0, ones]] };
				}),
				{ input: [head], actions: [[0, divideBoth]] },
			]);
		}
		return forInstructions(
			instruction => instruction.first === `id${dividend}` && instruction.steps[0]?.[1] === `id${divisor}` && COMPARISONS.some(op => isZeroTest(instruction, op)),
			[machine.proc(`remainder of ${dividend} by ${divisor}`, [
				{ when: bothInts(high, low), call: [divide] },
				{ call: [throughA] },
			])],
		);
	}));

	// Neighbours in an array. The quick way compares or swaps them where they are, for the first two blocks of items.
	const forItems = (matches: (instruction: ItemInstruction) => boolean, call: Lookup[]): ProcRule[] => {
		const names = itemsWhere(matches);
		return names.length > 0 ? [{ when: { TOKEN: names }, call }] : [];
	};
	const loadArray = machine.proc('load array of items', slots.flatMap(slot => forItems(({ array }) => array === slot, [copy(`VAR${slot}>A`)])));
	const loadPlace = [-1, 0, 1].map(offset => sequence(`load place ${offset}`, [
		machine.proc('load index of items', slots.flatMap(slot => forItems(({ index }) => index === slot, [copy(`VAR${slot}>A`)]))),
		...(offset === 0 ? [] : applyLiteral[offset > 0 ? '+' : '-']![1]!),
	]));
	const readPlace = [-1, 0, 1].map((offset, place) => sequence(`read place ${offset}`, [loadArray, machine.proc(`read item ${offset}`, [
		...readAt.map((read, array): ProcRule => {
			return { when: arrayIs(array), call: [loadPlace[place]!, read] };
		}),
		{ call: [raise('index')] },
	])]));
	const itemsThroughA = machine.proc('items through A', [0, -1].flatMap((from): ProcRule[] => {
		// loading the index of the item itself leaves B alone, so that one goes last
		const other = from === 0 ? 2 : 0;
		const [first, second] = [from + 1, from + 2];
		const openPlace = (place: number): Lookup[] => [loadArray, openWrite, loadPlace[place]!, keepArgument];
		return [
			...COMPARISONS.slice(0, 4).flatMap(op => forItems(instruction => instruction.from === from && instruction.op === op, [
				readPlace[other]!,
				machine.proc('keep item', [...raiseErrors, { call: [allocate('B'), copy('A>B')] }]),
				readPlace[1]!,
				operations[from === 0 ? op : mirrored[op]!]!,
				decideTest,
			])),
			...forItems(instruction => instruction.from === from && instruction.op === undefined, [
				...openPlace(first),
				...openPlace(second),
				readPlace[second]!,
				allocate('TEMP0'),
				copy('A>TEMP0'),
				readPlace[first]!,
				writeItem,
				popFrame,
				copy('TEMP0>A'),
				writeItem,
				popFrame,
				nextStatement,
			]),
		];
	}));
	const swapRules = unequalPairs.map(([first, second]): Rule => {
		return { input: [columnStart, digit[first]!, digit[second]!], actions: [[1, machine.setter(second)], [2, machine.setter(first)]] };
	});
	const compareItems = memo((item: number) => {
		const names = [items[item + 1]!, items[item]!];
		const step = stepOver(`compare items ${item}`, names, compareForward);
		const [laterType, earlierType] = names.map(name => machine.valueGlyphs(type(name), INT)) as [GlyphSet, GlyphSet];
		const start = seeing(['S.0']);
		return raw(`compare items ${item}`, [machine.head, ...names.flatMap(name => seeing([type(name)])), ...start], [
			{ input: [head, laterType, earlierType, start], actions: [[3, visitColumns(`compare items ${item}`, step, false)], [0, decideOrder]] },
			{ input: [head], actions: [[0, itemsThroughA]] },
		]);
	});
	const swapItems = memo((item: number) => {
		const step = stepOver(`swap items ${item}`, [items[item + 1]!, items[item]!], swapRules);
		return sequence(`swap ${item}`, [startAt(`swap items ${item}`, 'type', visitColumns(`swap items ${item}`, step, false)), nextStatement]);
	});
	const QUICK_ARRAYS = 2;
	// items of two blocks can be in any order, because a block can go from one array to another
	const isQuickItem = (item: number): boolean => item >= 0 && item < (QUICK_ARRAYS * BLOCK_ITEMS) && (item + 1) % BLOCK_ITEMS > 0;
	const findItems = slots.map(slot => range(QUICK_ARRAYS).map((array): Lookup[] => {
		const index = `VAR${slot}`;
		if (itemsWhere(instruction => instruction.index === slot).length === 0) {
			return [];
		}
		return [raw(`find items ${slot} in ${array}`, [...viewOf(index, ['0'], false), ...seeingValues(cellsOf(index, DIGIT_COLUMNS.slice(1)), range(10).slice(1)), ...columnEnd, ...seeing([lengths[array]!])], [
			...[0, -1].flatMap(from => range(10).flatMap((value): Rule[] => {
				const place = value - 1 + from;
				const item = (array * BLOCK_ITEMS) + place;
				if (place < 0 || !isQuickItem(item)) {
					return [];
				}
				const rule = (isSwap: boolean, lookup: Lookup): Rule => {
					const names = machine.valueGlyphs('TOKEN', itemsWhere(instruction => instruction.from === from && (instruction.op === undefined) === isSwap));
					return {
						input: [head, names, machine.valueGlyphs(`${index}.0`, String(value)), columnEnd, machine.valueGlyphs(lengths[array]!, lengthFrom(place + 2).filter(length => Number(length) <= sizeOf(array)))],
						actions: [[0, lookup]],
					};
				};
				return [rule(false, compareItems(item)), rule(true, swapItems(item))];
			})),
			{ input: [head], actions: [[0, itemsThroughA]] },
		])];
	}));
	const itemRules = slots.flatMap(array => slots.flatMap(index => forItems(
		instruction => instruction.array === array && instruction.index === index,
		[machine.proc(`items of ${array} at ${index}`, [
			...range(QUICK_ARRAYS).map((number): ProcRule => {
				return {
					when: { [type(`VAR${array}`)]: typed('str'), ...twoDigits(STRINGS + number, `VAR${array}`), [type(`VAR${index}`)]: INT },
					call: findItems[index]![number]!,
				};
			}),
			{ call: [itemsThroughA] },
		])],
	)));

	const setConstant = slots.map(slot => raw(`set constant ${slot}`, viewOf(`VAR${slot}`, ['type', '0', '1'], true), constantRules));
	const quickRules: ProcRule[] = [
		...slots.flatMap((slot): ProcRule[] => {
			const register = `VAR${slot}`;
			const startsHere = ({ first }: Instruction): boolean => first === `id${slot}`;
			return [
				...forInstructions(
					instruction => startsHere(instruction) && isLiteralTest(instruction),
					[raw(`compare tens of ${slot}`, [...viewOf(register, ['1'], true), ...seeingValues([type(register)], oddTypes)], tensRules)],
				),
				...['100', '1000', '10000'].flatMap((value, index) => forInstructions(
					instruction => startsHere(instruction) && isTest(instruction) && instruction.steps[0]?.[1] === `int${value}`,
					[compareRound(slot, index + 2)],
				)),
				...forInstructions(
					instruction => startsHere(instruction) && isRemainderTest(instruction),
					[startRemainder(slot)],
				),
				...forInstructions(
					instruction => startsHere(instruction) && (isBump(instruction, '+') || isBump(instruction, '-')),
					[raw(`bump ${slot}`, [...viewOf(register, ['0', '1']), ...seeingValues([type(register)], oddTypes)], bumpRules)],
				),
				...forInstructions(
					instruction => instruction.target === slot && isConstant(instruction) && isPlain(instruction),
					[setConstant[slot]!],
				),
			];
		}),
		...scaleRules,
		...pairRules,
		...divisionRules,
		...itemRules,
		...depths.flatMap(depth => slots.flatMap(slot => forInstructions(
			({ loop, target }) => loop === depth && target === slot,
			[...(depth < MAIN_DEPTH ? [] : [checkReentry[depth - MAIN_DEPTH]!]), allocate(`LIMIT${depth}`), setConstant[slot]!],
			{ ...operand, THEN: `count${depth}`, TARGET0: String(slot) },
		))),
	];
	const quickNames = new Set(quickRules.flatMap(({ when }) => when!.TOKEN!));
	machine.define(runInstruction, [
		{ when: { TOKEN: instructionNames.filter(name => !quickNames.has(name)) }, call: [throughA] },
		...quickRules,
	]);

	const spread = (count: number): Lookup => {
		const isThree = count === 3;
		// a value after the first one is in one of these
		const [second, third] = [isThree ? 'MIDDLE' : 'LAST', 'LAST'];
		const ends = (when: ProcRule['when'], call: Lookup[], set: Record<string, string> = {}): ProcRule => {
			return { when, set: { ...operator, ...set }, call };
		};
		const inArray = isThree ? [append, copy('MIDDLE>A'), append, copy('LAST>A')] : [append, copy('LAST>A')];
		return machine.proc(`spread ${count}`, [
			...takeBack,
			{ when: { TOKEN: 'resume' }, call: [next] },
			ends({ TOP: CALLS, TOKEN: ')' }, [...nextArgument(secondArgument, second), ...(isThree ? nextArgument(thirdArgument, third) : [])]),
			isThree
				? { when: { TOP: secondArgument, TOKEN: ')' }, call: [raise('arguments')] }
				: ends({ TOP: secondArgument, TOKEN: ')' }, nextArgument(thirdArgument, second)),
			{ when: { TOP: thirdArgument, TOKEN: ')' }, call: [raise('arguments')] },
			ends({ TOP: BUILDING, TOKEN: '}' }, inArray),
			ends({ TOP: [...FIRST_OF, ...EXTREMES], TOKEN: ')' }, [foldArgument, copy(`${second}>A`), ...(isThree ? [foldArgument, copy(`${third}>A`)] : [])]),
			// the first of two values would be where to insert the second
			{ when: { TOP: WRITING, THEN: 'insert', TOKEN: ')' }, call: [raise('unsupported')] },
			ends({ THEN: printingList, TOP: 'none', TOKEN: ')' }, [], { THEN: `print ${count}` }),
			ends({ THEN: 'write()', TOP: 'none', TOKEN: ')' }, [], { THEN: `write ${count}` }),
			// in the middle of an expression, or of a list
			ends({ TOKEN: [',', '][', ...operatorTokens(BINARY)] }, []),
			ends({ THEN: 'assign0', TOP: 'none' }, [
				...keepAsTemp(0, second),
				...(isThree ? keepAsTemp(1, third) : []),
			], { THEN: isThree ? 'assign2' : 'assign1' }),
			ends({ THEN: 'assign1', TOP: 'none' }, keepAsTemp(1, second), { THEN: 'assign2' }),
			{ when: { THEN: 'return', TOP: 'none' }, set: operator, call: returnSeveral(count) },
			isThree
				? { when: { THEN: ['return 2', 'return 3'], TOP: 'none' }, ...tooManyValues }
				: { when: { THEN: 'return 2', TOP: 'none' }, set: operator, call: [allocate('MIDDLE'), copy('A>MIDDLE'), loadLeft, popFrame, ...returnSeveral(3)] },
			{ when: { THEN: 'return 3', TOP: 'none' }, ...tooManyValues },
			ends({}, []),
		]);
	};
	const finishLibrary = machine.proc('finish function of Lua', [
		{ when: { TOP: [...FIRST_OF, ...EXTREMES], TOKEN: ',' }, set: operand, call: [foldArgument, next] },
		{ when: { TOP: FIRST_OF, TOKEN: ')' }, call: [checkNumber, ...finishFunction] },
		{ when: { TOP: EXTREMES, TOKEN: ')' }, call: [pickExtreme, ...finishFunction] },
		{ when: { TOP: 'byte', TOKEN: ')' }, call: [copy('A>B'), loadLeft, byteAt, ...finishFunction] },
		{ when: { TOP: 'abs', TOKEN: ')' }, call: [absolute, ...finishFunction] },
		{ when: { TOP: 'type', TOKEN: ')' }, call: [findType] },
		{ when: { TOP: 'tostring', TOKEN: ')' }, call: [toString] },
		{ when: { TOP: 'remove', TOKEN: ')' }, call: [ifMatters('remove', [removeLast], [nilA]), ...finishFunction] },
		// removing an item before the end, or the codes of several characters
		{ when: { TOP: ['remove', 'byte'], TOKEN: ',' }, call: [raise('unsupported')] },
		syntaxError,
	]);
	const runOperator = machine.proc('operator', [
		{ when: { THEN: joining, TOP: 'none', TOKEN: operatorTokens([...COMPARISONS, 'and', 'or']) }, call: [raise('compared')] },
		// most operators have nothing on the stack before them, and this is a long list to try one by one
		...joinedRules({ TOP: 'none' }),
		...[1, 2, 3, 5, 6].map((precedence): ProcRule => {
			return { when: { TOP: atLeast(precedence), TOKEN: operatorTokens(BINARY.filter(op => PRECEDENCE[op] === precedence)) }, call: [reduce] };
		}),
		{ when: { TOP: atLeast(4), TOKEN: '..' }, call: [reduce] },
		{ when: { THEN: printing, TOP: 'none', TOKEN: '..' }, call: [finish] },
		{ when: { TOKEN: '..' }, set: operand, call: [next, ...push('..')] },
		...joinedRules({}),
		...JOINED.flatMap((op): ProcRule[] => [
			{ when: { TOKEN: ints.slice(10).map(name => `${direct(op)} ${name}`) }, call: [loadInt('B'), next, loadDigits('B'), operations[op]!] },
		]),
		...DIRECT.flatMap((op): ProcRule[] => [
			{ when: { TOKEN: direct(op) }, call: [next, loadValue('B'), operations[op]!] },
			{ when: { TOKEN: op }, set: operand, call: [next, ...(op in pushLogic ? [pushLogic[op]!] : push(op))] },
		]),
		{ when: { TOP: '(', TOKEN: ')' }, call: [next, popFrame] },
		{ when: { TOP: READING, TOKEN: ']' }, call: [readItem, popFrame, next] },
		{ when: { TOP: READING, TOKEN: '][' }, set: operand, call: [readItem, popFrame, openRead, next] },
		{ when: { TOP: FINDING, TOKEN: '][' }, set: operand, call: [readItem, popFrame, openFind, next] },
		{ when: { TOP: FINDING, TOKEN: ']=' }, set: operand, call: [...closeFind, next] },
		{ when: { TOP: FINDING, TOKEN: ']' }, set: { MODE: 'item target' }, call: [...closeFind, next] },
		{ when: { TOP: BUILDING, TOKEN: [',', ';'] }, set: operand, call: [append, next] },
		{ when: { TOP: BUILDING, TOKEN: '}' }, call: [append, closeArray] },
		{ when: { TOKEN: 'resume' }, call: [next] },
		...LATER_ARGUMENTS.map((name, index): ProcRule => {
			return { when: { TOP: [CALLS, ...LATER_ARGUMENTS][index]!, TOKEN: ',' }, set: operand, call: [checkArgument(`check before ${name}`, [keepArgument, next, ...push(name)])] };
		}),
		{ when: { TOP: LATER_ARGUMENTS.at(-1)!, TOKEN: ',' }, call: [raise('arguments')] },
		{ when: { TOP: ARGUMENTS, TOKEN: ')' }, call: [checkArgument('check last argument', [callFunction])] },
		{ when: { TOKEN: [':byte(', ...byteTokens] }, call: [machine.proc('start byte', [
			{ when: { TOKEN: ':byte(' }, set: operand, call: [next, ...push('byte')] },
			{ call: [loadVariable('B'), byteAt, next] },
		])] },
		{ when: { TOP: 'none' }, call: [finish] },
		{ when: { TOP: WRITING, THEN: 'discard' }, set: statement, call: [writeItem, popFrame] },
		{ when: { TOP: WRITING, THEN: 'insert', TOKEN: ')' }, set: statement, call: [append, popFrame, next] },
		// inserting before the end
		{ when: { TOP: WRITING, THEN: 'insert', TOKEN: ',' }, call: [raise('unsupported')] },
		{ when: { TOP: WRITING, THEN: 'items', TOKEN: ',' }, set: { ...operand, THEN: 'items kept' }, call: [allocate('TEMP0'), copy('A>TEMP0'), next] },
		{ when: { TOP: WRITING, THEN: 'items kept' }, set: statement, call: [writeItem, popFrame, copy('TEMP0>A'), writeItem, popFrame] },
		{ when: { TOP: [...FIRST_OF, ...EXTREMES, ...Object.values(FUNCTIONS), 'byte'] }, call: [finishLibrary] },
		{ call: [reduce] },
	]);

	// ---- run --------------------------------------------------------------------------------------------------------

	const handlers: Record<string, Lookup> = {
		'statement': runStatement,
		'local': runLocal,
		'assign': runAssign,
		'assign local': runAssign,
		'target': runTarget,
		'target local': runTarget,
		'item target': runItemTarget,
		'operand': runOperand,
		'operator': runOperator,
		'print': runPrint,
		'copy left': runCopyLeft,
		'copy right': runCopyRight,
		'write': runWrite,
		'measure': runMeasure,
		'take back': machine.proc('take back', [...takeBack, { set: operator }]),
		'spread 2': spread(2),
		'spread 3': spread(3),
	};
	const tick = machine.proc('tick', [
		// most of what loops do, so it skips a step
		{ when: { MODE: 'statement', TOKEN: instructionNames }, call: [runInstruction] },
		...Object.entries(handlers).map(([mode, handler]): ProcRule => {
			return { when: { MODE: mode }, call: [handler] };
		}),
	]);
	const running = Object.keys(handlers);
	const run = memo((ticks: number): Lookup => {
		const calls = ticks > 16 ? range(ticks / 16).map(() => run(16)) : range(ticks).map(() => tick);
		return machine.proc(`run ${ticks}`, [{ when: { MODE: running }, call: calls }]);
	});
	// moves HEAD past what was printed, so nothing has to look past it any more
	const commit = replace('commit output', [
		[machine.head, []],
		[line, [machine.head, line]],
		...usedSpares.map((glyph, index): [number, number[]] => [glyph, range(SPARES_USED * (index + 1)).map(() => spare)]),
	]);
	const checkProblems = machine.proc('check', Object.entries({ unsupported: ['unsupported', 'function', 'in', 'ipairs('], blocks: ['mismatched'], variables: ['unresolved'] })
		.map(([error, names]) => {
			return { find: tokensOf(names), call: [raise(error)] };
		}), [token('eof')]);
	// names get their variables in order, so the first one that is missing is the end of them
	const instructionsWith = (slot: number): string[] => [
		...instructionsWhere(({ first, steps, target }) => target === slot || [first, ...steps.map(([, operand]) => operand)].includes(`id${slot}`)),
		...itemsWhere(({ array, index }) => array === slot || index === slot),
	];
	const declareFrom = memoList((slot: number): Lookup[] => (slot === VARIABLES
		? []
		: [machine.proc(`declare ${slot}`, [
			{ find: tokensOf([...endingWith(`id${slot}`), `set${slot}`, ...instructionsWith(slot)]), call: [allocate(`VAR${slot}`), ...declareFrom(slot + 1)] },
			// the name of a function does not need memory
			{ find: tokensOf([CALLS[slot]!, defines[slot]!]), call: declareFrom(slot + 1) },
		], [eof])]));
	// Adding B takes long enough that it is better done once here than on the way, except where it is rarely needed.
	const needsB = [
		...BINARY,
		...DIRECT.map(op => direct(op)),
		...JOINED.flatMap(op => ints.slice(10).map(name => `${direct(op)} ${name}`)),
		...CALLS,
		...Object.keys(EXTREME_FUNCTIONS),
		':byte(',
		...byteTokens,
		'{',
	].filter(name => name !== '..');
	const declareB = machine.proc('declare B', [{ find: tokensOf(needsB), call: [allocate('B')] }], [eof]);
	const declareArrays = machine.proc('declare arrays', [{
		find: [token('{')],
		call: [machine.proc('add heap', [{ at: { [RESULT]: replace('insert heap', ends.flatMap(name => machine.cell(name).glyphs)
			.map(glyph => [glyph, [glyph, ...heapCells.map(cell => machine.cell(cell).glyphs[0]!)]])) } }])],
	}], [eof]);
	const declareFunctions = machine.proc('declare functions', [{ find: tokensOf([...CALLS, ...defines]), call: [allocate('LEVEL'), allocate('FRAME')] }], [eof]);

	// ---- lexer ------------------------------------------------------------------------------------------------------

	const visible = [...characters.values(), ...escapedGlyphs, ...VARIANTS.flatMap(variant => variants[variant].values().toArray())];
	const context = (name: string, rules: Rule[], filter?: GlyphSet): Lookup => {
		return { name, rules, filter };
	};
	const recolor = (variant: Variant): Lookup => replace(`to ${variant}`, CHARACTERS.map(char => [plain(char), [variantOf(variant, char)]]));
	const toComment = recolor('comment');
	const gathering = machine.mark('gathering');
	const beside = machine.mark('beside gathering');

	const start = context('start', [
		{ back: [visible], input: [visible], actions: [] },
		{ input: [visible], actions: [[0, replace('boot', visible.map(glyph => [glyph, [boot, gathering, ...range(GATHERED_PER_TRIP - 1).map(() => beside), glyph]]))]] },
	]);

	// Quotes keep a glyph of their own per end, and the text between them is recoloured so nothing else lexes it.
	const quotes = (['double', 'single'] as const).map((variant) => {
		return { quote: QUOTES[variant], variant };
	});
	// identifiers never contain quotes, so their copies of them are free to mean "opens a string"
	const openQuote = (quote: string): number => variantOf('identifier', quote);
	const everyPlain = characters.values().toArray();
	const toBlock = recolor('block');
	const inBlock = variants.block.values().toArray();
	const bracket = variantOf('block', ']');
	const notBracket = inBlock.filter(glyph => glyph !== bracket);
	const stringsAndComments = context('strings and comments', [
		{ back: [notBracket], input: [everyPlain], actions: [[0, toBlock]] },
		{ back: [[bracket], notBracket], input: [everyPlain], actions: [[0, toBlock]] },
		{ back: [variants.comment.values().toArray()], input: [everyPlain], actions: [[0, toComment]] },
		...escaped.flatMap(({ variant, lead, glyphs }): Rule[] => {
			const others = CHARACTERS.filter(char => !(char in ESCAPES));
			const known = glyphs.entries().map(([char, glyph]): [number, number[]] => [plain(char), [glyph]]).toArray();
			return [
				{ back: [[lead]], input: [known.map(([glyph]) => glyph)], actions: [[0, replace(`escape in ${variant}`, known)]] },
				{ back: [[lead]], input: [everyPlain], actions: [[0, replace(`wrong escape in ${variant}`, others.map(char => [plain(char), [unsupported, variantOf(variant, char)]]))]] },
			];
		}),
		...quotes.map(({ quote, variant }, index): Rule => {
			const inside = [openQuote(quote), ...escaped[index]!.glyphs.values(), ...CHARACTERS.filter(char => char !== quote).map(char => variantOf(variant, char))];
			return { back: [inside], input: [everyPlain], actions: [[0, recolor(variant)]] };
		}),
		...quotes.map(({ quote }): Rule => {
			return {
				input: [[plain(quote)]],
				actions: [[0, replace(`open ${quote}`, [[plain(quote), [openQuote(quote)]]])]],
			};
		}),
		{ input: [[plain('-')]], ahead: [[plain('-')], [plain('[')], [plain('[')]], actions: [[0, toBlock]] },
		{ input: [[plain('-')]], ahead: [[plain('-')]], actions: [[0, toComment]] },
	]);

	// The end of the program goes before any trailing spaces and comment, because looking for a token across spaces that
	// were added for fuel would burn it. Trailing spaces turn into part of the comment.
	const space = plain(' ');
	const trailing = variants.comment.values().toArray();
	const undecidedEof = undecidedBlocks.get('eof')!;
	const endAfter = replace('end after', visible.map(glyph => [glyph, [glyph, undecidedEof]]));
	const unfinished = replace('unfinished comment', inBlock.map(glyph => [glyph, [glyph, mismatched, undecidedEof]]));
	const findEnd: Lookup[] = [
		context('last space', [
			{ input: [[space]], ahead: [visible], actions: [] },
			{ input: [[space]], actions: [[0, toComment]] },
		]),
		{ name: 'trailing spaces', backwards: { replace: new Map([[space, variantOf('comment', ' ')]]), ahead: trailing } },
		// an unsupported escape has put a token in the text already, which this must look past
		{ name: 'end', filter: [undecidedEof], seesText: true, rules: [
			{ back: [trailing], input: [trailing], actions: [] },
			{ input: [trailing], actions: [[0, replace('end before', trailing.map(glyph => [glyph, [undecidedEof, glyph]]))]] },
			{ input: [visible], ahead: [visible], actions: [] },
			{ back: [[bracket]], input: [[bracket]], actions: [[0, endAfter]] },
			{ input: [inBlock], actions: [[0, unfinished]] },
			{ input: [visible], actions: [[0, endAfter]] },
		] },
	];

	const fold = replace('fold', CHARACTERS.map(char => [plain(char), []]));
	const foldInto = (text: string, glyphs: number[]): Rule['actions'] => [
		...range(text.length - 1).toReversed().map((index): [number, Lookup] => [index + 1, fold]),
		[0, replace(`fold into ${text}`, [[plain(text[0]!), glyphs]])],
	];
	const glyphsOf = (chars: string[]): number[] => chars.map(char => plain(char));
	const isDigit = (char: string): boolean => /\d/.test(char);
	const digitGlyphs = glyphsOf(ALPHANUMERIC.filter(char => isDigit(char)));
	const nameStarts = ALPHANUMERIC.filter(char => !isDigit(char));
	const wordEnd = [...visible.filter(glyph => !glyphsOf(ALPHANUMERIC).includes(glyph)), undecidedEof];
	const reject = replace('unsupported', CHARACTERS.map(char => [plain(char), [unsupported, plain(char)]]));
	const wordMarks = new Map([
		...BLOCK_WORDS.map((word): [string, number] => [word, undecidedBlocks.get(word)!]),
		...UNNESTED_WORDS.map((word): [string, number] => [word, textToken(ALIASES[word] ?? word)]),
	]);
	const identifierLetter = (isFirst: boolean): Lookup => replace(isFirst ? 'name start' : 'name letter', (isFirst ? nameStarts : ALPHANUMERIC).map(char => [
		plain(char),
		[(isFirst ? longNames : letters).get(char)!, variantOf('identifier', char)],
	]));
	const shortName = replace('short name', shortNames.entries().map(([char, mark]) => [plain(char), [mark, variantOf('identifier', char)]]));
	const literalDigit = (kind: string): Lookup => replace(`${kind} digit`, digitGlyphs.map((glyph, value) => [glyph, [textToken(`${kind}${value}`), glyph]]));
	const tokenize = context('tokenize', [
		{ back: [variants.identifier.values().toArray()], input: [glyphsOf(ALPHANUMERIC)], actions: [[0, identifierLetter(false)]] },
		// digits in names and strings are recoloured, so a plain one before this is part of a number
		{ back: [digitGlyphs], input: [digitGlyphs], actions: [[0, literalDigit('digit')]] },
		{ back: [digitGlyphs], input: [glyphsOf([...nameStarts, '.'])], actions: [[0, reject]] },
		{ input: [digitGlyphs], actions: [[0, literalDigit('first')]] },
		...wordMarks.entries().map(([word, mark]): Rule => {
			return {
				input: [...word].map(char => [plain(char)]),
				ahead: word.endsWith('(') ? [] : [wordEnd],
				actions: foldInto(word, [mark, wordGlyphs.get(word)!]),
			};
		}),
		...UNSUPPORTED_WORDS.map((word): Rule => {
			return { input: [...word].map(char => [plain(char)]), ahead: [wordEnd], actions: [[0, reject]] };
		}),
		{ input: [glyphsOf(nameStarts)], ahead: [wordEnd], actions: [[0, shortName]] },
		{ input: [glyphsOf(nameStarts)], actions: [[0, identifierLetter(true)]] },
		...SYMBOLS.map((symbol): Rule => {
			const first = plain(symbol[0]!);
			return { input: [...symbol].map(char => [plain(char)]), actions: [[0, replace(`symbol ${symbol}`, [[first, [textToken(symbol), first]]])]] };
		}),
		{ input: [glyphsOf(CHARACTERS.filter(char => char !== ' '))], actions: [[0, reject]] },
	]);
	// the token goes after the quote, so that it is next to the first character
	const stringTokens = replace('string tokens', quotes.map(({ quote }) => [openQuote(quote), [openQuote(quote), undecidedString]]));
	const afterString = [...strings.map(name => textToken(name)), unsupported];
	const numberLater = context('number later string', [
		...strings.slice(1).map((name, index): Rule => {
			return {
				back: [[textToken(strings[index]!)]],
				input: [[undecidedString]],
				actions: [[0, replace(`to ${name}`, [[undecidedString, [textToken(name)]]])]],
			};
		}),
		{ back: [[textToken(strings.at(-1)!), unsupported]], input: [[undecidedString]], actions: [[0, replace('too many strings', [[undecidedString, [unsupported]]])]] },
	], [undecidedString, ...afterString]);
	const numberStrings = context('number strings', [
		{ back: [afterString], input: [[undecidedString]], actions: [[0, numberLater]] },
		{ input: [[undecidedString]], actions: [[0, replace(`to ${strings[0]}`, [[undecidedString, [textToken(strings[0]!)]]])]] },
	], [undecidedString, ...afterString]);

	/** Tags each block word with how deep it is, from the block word before it. */
	const blockTokensAt = (words: string[], depth: number): number[] => words.map(word => textToken(`${word}${depth}`));
	const decide = memo((name: string) => {
		let word = name.replace(/\d*$/, '');
		if (LOOP_DOS.has(word)) {
			word = 'do';
		} else if (word === 'endfunction') {
			word = 'end';
		}
		return replace(`to ${name}`, [[undecidedBlocks.get(word)!, [textToken(name)]]]);
	});
	const mismatch = replace('mismatch', undecidedBlocks.entries().map(([word, glyph]) => [glyph, word === 'eof' ? [mismatched, textToken('eof')] : [mismatched]]));
	const undecided = (word: string): number[] => [undecidedBlocks.get(word)!];
	const rejectFunction = replace('reject function', [[undecidedBlocks.get('function')!, [unsupported]]]);
	/** What each word becomes right after something that is not inside any block, or at the start of a function. */
	const decideOutside = (back: GlyphSet[] | undefined, isInFunction: boolean): Rule[] => [
		...BLOCK_OPENERS.map((word): Rule => {
			return { back, input: [undecided(word)], actions: [[0, decide(`${word}${isInFunction ? MAIN_DEPTH : 0}`)]] };
		}),
		{ back, input: [undecided('function')], actions: [[0, isInFunction ? rejectFunction : decide('function')]] },
		{ back, input: [undecided(isInFunction ? 'end' : 'eof')], actions: [[0, decide(isInFunction ? 'endfunction' : 'eof')]] },
		{ back, input: [undecidedBlocks.values().toArray()], actions: [[0, mismatch]] },
	];
	const decidedBlocks = [...blockTokens, 'function', 'endfunction'].map(name => textToken(name));
	const blockMarks = [...undecidedBlocks.values(), ...decidedBlocks, mismatched];
	const decideLater = context('blocks after others', [
		...depths.flatMap((depth): Rule[] => [
			...['while', 'for'].map((word): Rule => {
				return {
					back: [blockTokensAt([word], depth)],
					input: [undecided('do')],
					actions: [[0, decide(`${word}do${depth}`)]],
				};
			}),
			...[
				{ before: [...BLOCK_OPENERS, ...LOOP_DOS, 'else', 'elseif'], inner: depth + 1, current: depth },
				{ before: BLOCK_CLOSERS, inner: depth, current: depth - 1 },
			]
				// after the outermost block it is as if there had not been one
				.filter(({ current }) => current >= 0 && !(current === MAIN_DEPTH - 1 && depth === MAIN_DEPTH)).flatMap(({ before, inner, current }): Rule[] => [
					...BLOCK_OPENERS.map((word): Rule => {
						return {
							back: [blockTokensAt(before, depth)],
							input: [undecided(word)],
							actions: [[0, inner === MAIN_DEPTH || inner === BLOCK_DEPTH ? mismatch : decide(`${word}${inner}`)]],
						};
					}),
					...['else', 'elseif', ...BLOCK_CLOSERS].map((word): Rule => {
						return {
							back: [blockTokensAt(before, depth)],
							input: [undecided(word)],
							actions: [[0, decide(`${word}${current}`)]],
						};
					}),
					{ back: [blockTokensAt(before, depth)], input: [undecided('function')], actions: [[0, rejectFunction]] },
					{ back: [blockTokensAt(before, depth)], input: [undecided('eof')], actions: [[0, mismatch]] },
				]),
		]),
		{ back: [[mismatched]], input: [undecidedBlocks.values().toArray()], actions: [[0, mismatch]] },
		...decideOutside([[textToken('function'), ...blockTokensAt(BLOCK_CLOSERS, MAIN_DEPTH)]], true),
		...decideOutside(undefined, false),
	], blockMarks);
	const decideBlocks = context('blocks', [
		{ back: [[...decidedBlocks, mismatched]], input: [undecidedBlocks.values().toArray()], actions: [[0, decideLater]] },
		...decideOutside(undefined, false),
	], blockMarks);
	// with only one depth in sight, the opening word before an `end` is the one it closes
	const wrongCloser = replace('wrong closer', depths.flatMap(depth => blockTokensAt(BLOCK_CLOSERS, depth)).map(glyph => [glyph, [mismatched]]));
	const decideEnds = depths.map(depth => context(`ends ${depth}`, [
		...['while', 'for'].map((word): Rule => {
			return {
				back: [blockTokensAt([word], depth)],
				input: [blockTokensAt(['end'], depth)],
				actions: [[0, replace(`to end${word}${depth}`, [[textToken(`end${depth}`), [textToken(`end${word}${depth}`)]]])]],
			};
		}),
		{ back: [blockTokensAt(['repeat'], depth)], input: [blockTokensAt(['end'], depth)], actions: [[0, wrongCloser]] },
		{ back: [blockTokensAt(BLOCK_OPENERS.filter(word => word !== 'repeat'), depth)], input: [blockTokensAt(['until'], depth)], actions: [[0, wrongCloser]] },
	], blockTokensAt([...BLOCK_OPENERS, ...BLOCK_CLOSERS], depth)));

	// ---- names ------------------------------------------------------------------------------------------------------

	// Gives each distinct name a variable, one lookup per variable. Comparing two names crosses the text between them for
	// every letter, so each name is only compared with the next one that starts the same, which then takes over as the root.
	const everyLongName = longNames.values().toArray();
	const roots = new Map(longNames.keys().map(char => [char, machine.mark(`root ${char}`)]));
	const candidates = new Map(longNames.keys().map(char => [char, machine.mark(`candidate ${char}`)]));
	const everyRoot = roots.values().toArray();
	const everyCandidate = candidates.values().toArray();
	const everyLetter = letters.values().toArray();
	interface Cursor {
		start: number;
		at: Map<string, number>;
		atLast: Map<string, number>;
		all: number[];
	}
	const makeCursor = (name: string): Cursor => {
		const first = machine.mark(`${name} start`);
		const at = new Map(ALPHANUMERIC.map(char => [char, machine.mark(`${name} ${char}`)]));
		const atLast = new Map(ALPHANUMERIC.map(char => [char, machine.mark(`${name} last ${char}`)]));
		return { start: first, at, atLast, all: [first, ...at.values(), ...atLast.values()] };
	};
	const reference = makeCursor('reference');
	const other = makeCursor('other');
	const noOther = machine.mark('no other');
	const moveName = (name: string, cursor: Cursor): Lookup => {
		const place = (to: string, marks: Map<string, number>): Lookup => replace(`${name} to ${to}`, letters.entries().map(([char, glyph]) => [glyph, [glyph, marks.get(char)!]]));
		return raw(`move ${name}`, [...cursor.all, ...everyLetter, ...allTextTokens, ...everyLongName, ...everyCandidate], [
			{ input: [cursor.all, everyLetter], ahead: [everyLetter], actions: [[1, place('letter', cursor.at)], [0, remove]] },
			{ input: [cursor.all, everyLetter], actions: [[1, place('last letter', cursor.atLast)], [0, remove]] },
		]);
	};
	const moveReference = moveName('reference', reference);
	const moveOther = moveName('other', other);
	const fromRoot = (name: string, sees: GlyphSet, action: Lookup): Lookup => raw(name, [...everyRoot, ...sees], [{ input: [everyRoot, sees], actions: [[1, action]] }]);
	const startOther = replace('start other', longNames.entries().map(([char, glyph]) => [glyph, [candidates.get(char)!, other.start]]));
	const stopOther = replace('no other', other.all.map(glyph => [glyph, [noOther]]));
	const nextOther = raw('next other', [...everyRoot, ...other.all], longNames.entries().map(([char, glyph]): Rule => {
		const find = raw(`find other ${char}`, [...other.all, glyph, textToken('eof')], [
			{ input: [other.all, [glyph]], actions: [[1, startOther], [2, moveOther], [0, remove]] },
			{ input: [other.all], actions: [[0, stopOther]] },
		]);
		return { input: [[roots.get(char)!], other.all], actions: [[1, find]] };
	}).toArray());
	const startReference = [
		replace('start reference', everyRoot.map(glyph => [glyph, [glyph, reference.start]])),
		fromRoot('first reference', reference.all, moveReference),
	];
	const restartReference = [fromRoot('stop reference', reference.all, remove), ...startReference];
	const rejectName = fromRoot('reject name', everyCandidate, replace('reject', candidates.entries().map(([char, glyph]) => [glyph, [longNames.get(char)!]])));
	const promote = replace('promote', candidates.entries().map(([char, glyph]) => [glyph, [roots.get(char)!, reference.start]]));
	const matchName = (slot: number): Lookup => {
		const settleRoot = replace(`root to id${slot}`, everyRoot.map(glyph => [glyph, [textToken(identifiers[slot]!)]]));
		const acceptName = raw(`accept name ${slot}`, [...everyRoot, ...reference.all, ...everyCandidate], [{
			input: [everyRoot, reference.all, everyCandidate],
			actions: [[2, promote], [3, moveReference], [2, nextOther], [1, remove], [0, settleRoot]],
		}]);
		return raw(`match name ${slot}`, [...everyRoot, ...reference.all, ...other.all, noOther], [
			{ input: [everyRoot, reference.all, [noOther]], actions: [[2, remove], [1, remove], [0, settleRoot]] },
			// a name that is only used once has not moved the other cursor from the root
			{ input: [everyRoot, [noOther], reference.all], actions: [[2, remove], [1, remove], [0, settleRoot]] },
			...ALPHANUMERIC.flatMap((char): Rule[] => [
				{ input: [everyRoot, [reference.at.get(char)!], [other.at.get(char)!]], actions: [[2, moveOther], [1, moveReference]] },
				{ input: [everyRoot, [reference.atLast.get(char)!], [other.atLast.get(char)!]], actions: [[0, acceptName]] },
			]),
			{ input: [everyRoot, reference.all, other.all], actions: inOrder([rejectName, ...restartReference, nextOther]) },
		]);
	};
	const placeRoot = replace('root', longNames.entries().map(([char, glyph]) => [glyph, [roots.get(char)!, other.start]]));
	// A name of one letter fits in a mark, so a single pass can carry it along the line and compare it with every later one.
	const carried = new Map(shortNames.keys().map(char => [char, machine.mark(`carried ${char}`)]));
	const forgetCarried = replace('forget carried', carried.values().map(glyph => [glyph, []]));
	const everyShortName = shortNames.values().toArray();
	const everyName = [...everyLongName, ...everyShortName];
	const carryPast = new Map(carried.entries().map(([char, mark]) => [char, replace(`carry ${char}`, everyName.map(glyph => [glyph, [glyph, mark]]))]));
	// Each rule that looks back walks to the previous name again, so these find out which letter is there in two steps.
	const nameMarks = [...everyName, ...carried.values()];
	const carriedLetters = carried.entries().toArray();
	const carryGroups = range(Math.ceil(carriedLetters.length / 8)).map(group => carriedLetters.slice(8 * group, 8 * (group + 1))).map((group): Rule => {
		const carryOn = raw(`carry one of ${group.map(([char]) => char).join('')}`, nameMarks, group.map(([char, mark]): Rule => {
			return { back: [[mark]], input: [everyName], actions: [[0, carryPast.get(char)!]] };
		}));
		return { back: [group.map(([, mark]) => mark)], input: [everyName], actions: [[0, carryOn]] };
	});
	const resolveNames = identifiers.flatMap((name, slot): Lookup[] => {
		let match = matchName(slot);
		for (const level of range(2)) {
			const inner = match;
			match = raw(`match names ${level}`, [...everyRoot, ...reference.all], [{ input: [everyRoot, reference.all], actions: range(16).map(() => [0, inner]) }]);
		}
		const acceptShort = replace(`short ${name}`, shortNames.entries().map(([char, mark]) => [mark, [textToken(name), carried.get(char)!]]));
		const meetCarried = raw(`meet carried ${name}`, nameMarks, [
			...shortNames.entries().map(([char, mark]): Rule => {
				return { back: [[carried.get(char)!]], input: [[mark]], actions: [[0, acceptShort]] };
			}),
			...carryGroups,
		]);
		const resolve = raw(`resolve ${name}`, [...everyName, ...everyRoot, textToken(name), ...carried.values()], [
			{ back: [[...everyName, textToken(name)]], input: [everyName], actions: [] },
			{ back: [carried.values().toArray()], input: [everyName], actions: [[0, meetCarried]] },
			{ input: [everyShortName], actions: [[0, acceptShort]] },
			{
				input: [everyLongName],
				actions: inOrder([
					placeRoot,
					...startReference,
					nextOther,
					match,
				]),
			},
			{ input: [everyRoot], actions: [[0, match]] },
		]);
		return [resolve, { ...forgetCarried }];
	});

	// ---- gathering --------------------------------------------------------------------------------------------------

	// Tokens are joined while they are still among the text, so that there are fewer to move out of it.
	const everyToken = tokens.values().toArray();
	const amongText = (name: string, rules: Rule[]): Lookup => context(name, rules, everyToken);
	const takeTokens = replace('take tokens', textTokenNames.map((name): [number, number[]] => {
		const taken = [token(name.replace('first', 'int'))];
		if (strings.includes(name)) {
			taken.push(textStarts[strings.indexOf(name)]!);
		} else if (name === 'eof') {
			taken.push(textEnd);
		}
		return [textToken(name), taken];
	}));
	/** Turns one of a run of tokens into the token for all of them, and deletes the others. */
	const joinInto = (name: string, run: GlyphSet[], kept: number, results: [from: string, to: string][]): Rule => {
		const others = run.keys().filter(index => index !== kept).toArray();
		return {
			input: run,
			actions: [
				[kept, replace(`join into ${name}`, results.map(([from, to]) => [token(from), [token(to)]]))],
				...others.toReversed().map((index): [number, Lookup] => [index, remove]),
			],
		};
	};
	const joinDigits = amongText('join digits', range(10).map(low => joinInto(
		`digit ${low}`,
		[tokensOf(ints.slice(1, 10)), [token(`digit${low}`)]],
		0,
		range(10).slice(1).map(high => [`int${high}`, `int${(10 * high) + low}`]),
	)));
	const joinNames = (name: string, before: string[], after: string[], result: (slot: number) => string): Rule => joinInto(
		name,
		[...tokensOf(before).map(glyph => [glyph]), tokensOf(identifiers), ...tokensOf(after).map(glyph => [glyph])],
		before.length,
		slots.map(slot => [`id${slot}`, result(slot)]),
	);
	const closeCall = replace('close call', tokensOf(strings).map(glyph => [glyph, [glyph, token(')')]]));
	const openCall = replace('open call', slots.map(slot => [token(`id${slot}`), [token(CALLS[slot]!)]]));
	const joinCalls = amongText('join calls', [
		// a string can be an argument without any parentheses
		{ input: [tokensOf(identifiers), tokensOf(strings)], actions: [[1, closeCall], [0, openCall]] },
		joinNames('local define', ['local', 'function'], ['('], slot => defines[slot]!),
		joinNames('define', ['function'], ['('], slot => defines[slot]!),
		joinNames('call', [], ['('], slot => CALLS[slot]!),
		joinNames('index', [], ['['], slot => `index id${slot}`),
		// this is the length of the item, or of what the function returns
		{ input: [[token('#')], tokensOf(identifiers), tokensOf(['[', '(', ':byte(', ...strings])], actions: [] },
		joinNames(':byte', [':byte('], [')'], slot => byteTokens[slot]!),
		joinNames('length', ['#'], [], slot => `# id${slot}`),
		joinInto(']=', [[token(']')], [token('=')]], 0, [[']', ']=']]),
		joinInto('][', [[token(']')], [token('[')]], 0, [[']', '][']]),
	]);
	const joinIndex = (rest: string[][], result: string[]): Rule => {
		return {
			input: [tokensOf(indexTokens), tokensOf(atoms), ...rest.map(names => tokensOf(names))],
			actions: [[rest.length + 1, remove], [0, replace(`join index into ${result[0]!}`, indexTokens.map((name, slot) => [token(name), [token(result[slot]!)]]))]],
		};
	};
	const joinIndexes = amongText('join indexes', [joinIndex([[']']], directTokens)]);
	// after operators are marked, or the minus in `t[i] = -1` would look like it follows the i
	const sums = ['+', '-'].flatMap(op => [...ints.slice(0, 10), ...identifiers].map(name => `${direct(op)} ${name}`));
	const joinItems = amongText('join items', [
		joinIndex([sums, [']']], sumTokens),
		joinIndex([[']=']], setTokens),
		joinIndex([sums, [']=']], setSumTokens),
	]);
	const literalDigits = tokensOf(numbered('digit', 10));
	const valueEnds = [...tokensOf([...atoms, ')', ']', ...lengthTokens, ...byteTokens]), ...literalDigits];
	// an operator can skip the stack if a single value comes after it, and then nothing that binds tighter
	const markDirect = amongText('direct operators', [1, 2, 3, 5, 6].flatMap((precedence) => {
		const ops = DIRECT.filter(op => PRECEDENCE[op] === precedence);
		const tighter = new Set([...BINARY.filter(op => PRECEDENCE[op]! > precedence), ':byte(', ...byteTokens]);
		const after = tokensOf(tokenNames.filter(name => !/^digit\d$/.test(name) && !tighter.has(name)));
		const mark = replace(`direct ${precedence}`, ops.map(op => [token(op), [token(direct(op))]]));
		return range(DIGITS - 1).map((more): Rule => {
			return {
				back: [valueEnds],
				input: [tokensOf(ops)],
				ahead: [tokensOf(more === 0 ? atoms : ints), ...range(more).map(() => literalDigits), after],
				actions: [[0, mark]],
			};
		});
	}));
	const values = [...ints, ...identifiers];
	const joinItemVariable = replace('join into of', identifiers.map(name => [token(name), [token(`of ${name}`)]]));
	const joinEach = depths.flatMap((depth): Rule[] => {
		const joinVariable = replace(`join into each${depth}`, identifiers.map(name => [token(name), [token(`each${depth} ${name}`)]]));
		const variable = tokensOf(identifiers);
		const before = [token(`for${depth}`)];
		const after = [[token('in')], [token('ipairs(')]];
		return [
			{ input: [before, variable, ...after], actions: [[3, remove], [2, remove], [1, joinVariable], [0, remove]] },
			{ input: [before, variable, [token(',')], variable, ...after], actions: [[5, remove], [4, remove], [3, joinItemVariable], [2, remove], [1, joinVariable], [0, remove]] },
		];
	});
	const joinStatements = amongText('join statements', [
		joinNames('local set', ['local'], ['='], slot => `set${slot}`),
		joinNames('set', [], ['='], slot => `set${slot}`),
		joinNames('insert', ['table.insert('], [','], slot => `insert id${slot}`),
		...joinEach,
		joinInto('print string', [[token('print')], tokensOf(strings)], 1, strings.map(name => [name, `print ${name}`])),
		joinInto('print', [[token('print(')], tokensOf([...identifiers, ...strings]), [token(')')]], 1, [...identifiers, ...strings].map(name => [name, `print ${name}`])),
		joinInto('write', [[token('io.write(')], tokensOf(strings), [token(')')]], 1, strings.map(name => [name, `write ${name}`])),
		...depths.map(depth => joinNames(`for${depth}`, [`for${depth}`], ['='], slot => `for${depth} id${slot}`)),
		...JOINED.map(op => joinInto(direct(op), [[token(direct(op))], tokensOf(values)], 1, values.map(name => [name, `${direct(op)} ${name}`]))),
	]);
	// Now that every operator has its operand, whole statements can become one instruction. It has to be all of the statement.
	const fused = (name: string, isPart: (instruction: Instruction) => boolean): Lookup => {
		return { name, filter: everyToken, join: instructions.filter(instruction => isPart(instruction)).map((instruction): [number[], number] => [tokensOf(instruction.parts), token(instruction.name)]) };
	};
	const fuseItems = (from: number, isSwap: boolean): Lookup => {
		const joined = itemInstructions.filter(instruction => instruction.from === from && (instruction.op === undefined) === isSwap);
		return { name: `fuse ${isSwap ? 'swap' : 'test'} of items ${from}`, filter: everyToken, join: joined.map(({ name, parts }) => [tokensOf(parts), token(name)]) };
	};
	const isContinued = /^(?:[\d(),=[{}\]#+*%<>~-]|\/\/|\.\.|and|or|not|digit|do\d|then|:byte|in$|ipairs|split|fordo|whiledo|branch|exit)/;
	const statementEnds = [tokensOf(tokenNames.filter(name => !isContinued.test(name) || name === 'break'))];
	const joinedSteps = tokensOf(JOINED.flatMap(op => startingWith(direct(op)).filter(name => name !== direct(op))));
	const anySteps = (count: number): GlyphSet[] => range(count).map(() => joinedSteps);
	const constants = tokensOf([...ints, 'true', 'false', 'nil']);
	const sets = numbered('set', VARIABLES);
	const [comma, split] = [token(','), token('split')];
	// `local a, b = 0, 1` is the same as two statements, and then no value has to wait for the others
	const splitValues = amongText('split values', [
		// the last two of three names
		{ back: [[comma]], input: [tokensOf(identifiers), [comma]], actions: [] },
		...sets.map((name): Rule => {
			return {
				input: [tokensOf(identifiers), [comma], [token(name)], constants, [comma], constants],
				ahead: statementEnds,
				actions: [[4, replace(`comma to ${name}`, [[comma, [token(name)]]])], [1, replace('comma to split', [[comma, [split]]])]],
			};
		}),
	]);
	const splitNames = amongText('split names', slots.flatMap((slot): Rule[] => {
		const setFirst = replace(`to set${slot}`, sets.map(name => [token(name), [token(`set${slot}`)]]));
		const names: GlyphSet[] = [[token(`id${slot}`)], [split], tokensOf(sets)];
		return [
			{ input: [[token('local')], ...names], actions: [[3, setFirst], [2, remove], [1, remove], [0, remove]] },
			{ input: names, actions: [[2, setFirst], [1, remove], [0, remove]] },
		];
	}));
	const openers = tokensOf([...['if', 'elseif'].flatMap(word => numbered(word, BLOCK_DEPTH)), ...numbered('while', MAIN_DEPTH)]);
	const closers = tokensOf(['then', ...numbered('whiledo', MAIN_DEPTH)]);
	const fuseStatements = amongText('fuse statements', [
		{
			input: [tokensOf(identifiers), [comma], tokensOf(sets), tokensOf(identifiers), [comma], tokensOf(identifiers), joinedSteps],
			ahead: statementEnds,
			actions: [[0, fused('fuse move', ({ moved }) => moved !== undefined)]],
		},
		...[0, -1].flatMap((from): Rule[] => {
			const read = [tokensOf(directTokens), tokensOf(identifiers)];
			const open = [tokensOf(indexTokens), tokensOf(identifiers)];
			const other = [...open, [token(from === 0 ? '+! int1' : '-! int1')]];
			const [close, closeBefore] = [[token(']')], [token(']=')]];
			const [first, second] = from === 0 ? [read, [...other, close]] : [[...other, close], read];
			return [
				{ input: [...first, tokensOf(COMPARISONS), ...second], ahead: [closers], actions: [[0, fuseItems(from, false)]] },
				// with something before them, these are not the first two targets
				{ back: [[comma]], input: [first[0]!], actions: [] },
				{ input: [...first, [comma], ...(from === 0 ? other : open), closeBefore, ...second, [comma], ...first], ahead: statementEnds, actions: [[0, fuseItems(from, true)]] },
			];
		}),
		// the last of several variables, where the value is not for that one
		{ back: [[comma]], input: [tokensOf(sets)], actions: [] },
		...range(4).slice(1).map((zeros): Rule => {
			return {
				input: [openers, tokensOf(identifiers), joinedSteps, ...range(zeros).map(() => [token('digit0')]), closers],
				actions: [[1, fused(`fuse test with ${zeros} zeros`, ({ parts }) => parts.length === 2 + zeros && parts.at(-1) === 'digit0')]],
			};
		}),
		...range(3).toReversed().flatMap((count): Rule[] => [
			{ input: [openers, tokensOf(identifiers), ...anySteps(count), closers], actions: [[1, fused(`fuse test of ${count}`, instruction => isTest(instruction) && instruction.parts.length === count + 1 && instruction.parts.at(-1) !== 'digit0')]] },
			{ input: [tokensOf(sets), tokensOf([...atoms]), ...anySteps(count)], ahead: statementEnds, actions: [[0, fused(`fuse assignment of ${count}`, instruction => !isTest(instruction) && isPlain(instruction) && instruction.steps.length === count)]] },
		]),
	]);
	const testNames = tokensOf([...instructionsWhere(isTest), ...itemsWhere(({ op }) => op !== undefined)]);
	const fuseBlocks = amongText('fuse blocks', depths.flatMap((depth): Rule[] => {
		const toBranch = replace(`to branch ${depth}`, [[token('then'), [token(branches[depth]!)]]]);
		const swap = (from: string, to: string): Lookup => replace(`${from} to ${to}`, [[token(from), [token(to)]]]);
		return [
			{ input: [[token(`if${depth}`)], testNames, [token('then')]], actions: [[2, toBranch], [0, remove]] },
			{ input: [[token(`elseif${depth}`)], testNames, [token('then')]], actions: [[2, toBranch], [0, swap(`elseif${depth}`, alternatives[depth]!)]] },
			{ input: [[token(`while${depth}`)], testNames, [token(`whiledo${depth}`)]], actions: [[2, swap(`whiledo${depth}`, exits[depth]!)], [0, swap(`while${depth}`, entrances[depth]!)]] },
		];
	}));
	// Without a step, and with a limit that is simple enough to know that, a loop can count down how often it still has to run.
	const limits = tokensOf([...values, ...lengthTokens]);
	const fuseLoops = amongText('fuse loops', depths.flatMap(depth => range(2).map((count): Rule => {
		return {
			input: [tokensOf(startingWith(`for${depth}`)), tokensOf(ints), [comma], limits, ...anySteps(count), [token(`fordo${depth}`)]],
			actions: [[0, fused(`fuse loop ${depth}`, ({ loop }) => loop === depth)]],
		};
	})));
	const markCountEnds = depths.map((depth) => {
		const starts = tokensOf([...startingWith(`for${depth}`), ...startingWith(`each${depth}`), ...instructionsWhere(({ loop }) => loop === depth)]);
		return context(`mark ends of loops ${depth}`, slots.map((slot): Rule => {
			return {
				input: [tokensOf(instructionsWhere(({ loop, target }) => loop === depth && target === slot)), [token(`endfor${depth}`)]],
				actions: [[1, replace(`to end of ${depth} ${slot}`, [[token(`endfor${depth}`), [token(countEnds[depth]![slot]!)]]])]],
			};
		}).filter(({ input }) => input[0]!.length > 0), [...starts, token(`endfor${depth}`)]);
	});
	// A function whose only call is the last thing it does, like `return n * f(n - 1)`, can start again instead. That needs no
	// place in the stack, because all that is left to do afterwards is to multiply.
	const parameterMarks = range(REPEATABLE).map(slot => machine.mark(`parameter ${slot}`));
	const onlyCalls = range(REPEATABLE).map(slot => machine.mark(`only call for ${slot}`));
	const calls = tokensOf(CALLS);
	const functionStarts = tokensOf(defines);
	const functionEnds = [token('endfunction')];
	const closing = [token(')')];
	const everyLoopStart = tokensOf([
		...depths.flatMap(depth => [`repeat${depth}`, entrances[depth]!, ...['while', 'for', 'each'].flatMap(word => startingWith(`${word}${depth}`))]),
		...instructionsWhere(({ loop }) => loop !== undefined),
	]);
	const markParameters = amongText('mark parameters', parameterMarks.map((mark, slot): Rule => {
		return { input: [functionStarts, [token(`id${slot}`)], closing], actions: [[2, replace(`mark parameter ${slot}`, [[token(')'), [mark]]])]] };
	}));
	const markOnlyCalls = context('mark only calls', range(REPEATABLE).flatMap(name => parameterMarks.map((mark, slot): Rule => {
		return {
			input: [[token(defines[name]!)], [mark], [token(CALLS[name]!)]],
			ahead: [functionEnds],
			actions: [[2, replace(`mark only call for ${slot}`, calls.map(glyph => [glyph, [onlyCalls[slot]!, glyph]]))]],
		};
	})), [...functionStarts, ...parameterMarks, ...calls, ...functionEnds, ...everyLoopStart]);
	const repeatCalls = context('repeat calls', range(REPEATABLE).flatMap((slot) => {
		const changes = instructions.filter(instruction => isInPlace(instruction, slot));
		const lastPart = ({ parts }: Instruction): number => token(parts.at(-1)!);
		const changeParameter = replace(`change parameter ${slot}`, changes.map(instruction => [lastPart(instruction), [token(instruction.name)]]));
		const parameter = [token(`id${slot}`)];
		const start = [token('return')];
		const removeAll = (from: number, count: number): Rule['actions'] => range(count).toReversed().map(index => [from + index, remove]);
		return range(REPEATABLE).flatMap((name): Rule[] => {
			const call = [[onlyCalls[slot]!], [token(CALLS[name]!)], parameter, changes.map(instruction => lastPart(instruction)), closing];
			const toAgain = replace(`to again ${name}`, [[token(')'), [token(agains[name]!)]]]);
			return [
				...FOLDS.flatMap((op): Rule[] => {
					const fold = [token(`fold ${op} id${slot}`)];
					const toFold = replace(`to fold ${op} ${slot}`, [[token(`id${slot}`), fold], [token('return'), fold]]);
					return [
						{ input: [start, parameter, [token(op)], ...call], ahead: statementEnds, actions: [[7, toAgain], [6, changeParameter], ...removeAll(2, 4), [1, toFold], [0, remove]] },
						{ input: [start, ...call, [token(`${direct(op)} id${slot}`)]], ahead: statementEnds, actions: [[6, remove], [5, toAgain], [4, changeParameter], ...removeAll(1, 3), [0, toFold]] },
					];
				}),
				{ input: [start, ...call], ahead: statementEnds, actions: [[5, toAgain], [4, changeParameter], ...removeAll(0, 4)] },
			];
		});
	}), [...everyToken, ...parameterMarks, ...onlyCalls]);
	const markBodies = context('mark bodies', range(REPEATABLE).map((name): Rule => {
		return {
			input: [[token(defines[name]!)], parameterMarks, [token(agains[name]!)]],
			actions: [[1, replace(`to body ${name}`, parameterMarks.map(glyph => [glyph, [token(bodies[name]!)]]))]],
		};
	}), [...functionStarts, ...parameterMarks, ...tokensOf(agains), ...functionEnds]);
	const forgetMarks = replace('forget parameters and calls', [
		...parameterMarks.map((glyph): [number, number[]] => [glyph, closing]),
		...onlyCalls.map((glyph): [number, number[]] => [glyph, []]),
	]);
	const repeatFunctions = [markParameters, markOnlyCalls, repeatCalls, markBodies, forgetMarks];
	const notDigits = tokensOf(tokenNames.filter(name => !/^digit\d$/.test(name)));
	const joinPowers = amongText('join powers', MOVING.flatMap((op, row) => range(MAX_ZEROS).toReversed().map((index): Rule => {
		const first = token(`${direct(op)} int10`);
		const toPower = replace(`to ${op} e${index + 1}`, [[first, [token(powers[row]![index]!)]]]);
		return {
			input: [[first], ...range(index).map(() => [token('digit0')])],
			ahead: [notDigits],
			actions: [...range(index).toReversed().map((at): [number, Lookup] => [at + 1, remove]), [0, toPower]],
		};
	})));
	const fuse = [splitValues, splitNames, fuseStatements, fuseBlocks, fuseLoops, ...markCountEnds, ...repeatFunctions, joinPowers];
	const joinConditions = amongText('join conditions', depths.flatMap(depth => ['if', 'elseif', 'while', 'until']
		.map(word => joinNames(`${word}${depth}`, [`${word}${depth}`], [], slot => `${word}${depth} id${slot}`))));
	// the PC is one token ahead, so an empty block would let it run past the end that a skip has to find
	const blockStarts = tokensOf(['then', 'break', ...branches, ...exits, ...['else', ...LOOP_DOS].flatMap(word => numbered(word, BLOCK_DEPTH))]);
	const blockEnds = tokensOf(tokenNames.filter(name => /^(?:end|endwhile|endfor|endcount|else|elseif|elif|until)\d/.test(name)));
	const everyLoopEnd = tokensOf([...LOOP_ENDS.flatMap(word => numbered(word, BLOCK_DEPTH)), ...countEnds.flat()]);
	const whiles = tokensOf(tokenNames.filter(name => /^(?:while|enter)\d/.test(name)));
	const padBlocks = amongText('pad empty blocks', [
		// it would also switch on the next loop while this one is still running
		{ input: [everyLoopEnd], ahead: [whiles], actions: [[0, replace('pad loop', everyLoopEnd.map(glyph => [glyph, [glyph, token(';')]]))]] },
		// it would switch on a loop in a block that is about to be skipped, and `break` would then leave that one
		{
			input: [blockStarts],
			ahead: [[...blockEnds, ...whiles]],
			actions: [[0, replace('pad', blockStarts.map(glyph => [glyph, [glyph, token(';')]]))]],
		},
		{
			input: [[token('return')]],
			ahead: [[...blockEnds, ...tokensOf(['endfunction', ';', 'eof'])]],
			actions: [[0, replace('to leave', [[token('return'), [token('leave')]]])]],
		},
	]);
	// The same goes for a loop soon after `until`, because the PC is past the condition by the time that jumps back.
	const repeats = tokensOf(numbered('repeat', BLOCK_DEPTH));
	const untils = tokensOf(tokenNames.filter(name => /^until\d/.test(name)));
	const padUntil = context('pad until', [{
		back: [untils],
		input: [[...whiles, ...repeats]],
		actions: [[0, replace('pad after until', [...whiles, ...repeats].map(glyph => [glyph, [token(';'), token(';'), glyph]]))]],
	}], [...untils, ...whiles, ...repeats]);
	// Every closing parenthesis after a call could be the call's, so the PC gets a place to wait at after each of them.
	const markResumes = context('resume', [{
		back: [tokensOf([...CALLS, 'resume'])],
		input: [[token(')')]],
		actions: [[0, replace('add resume', [[token(')'), tokensOf([')', 'resume'])]])]],
	}], tokensOf([...CALLS, 'resume', ')']));
	// Moves the tokens to the start of the line one at a time. One lookup picks a row of tokens and the next picks from it,
	// which takes far fewer than one for each token.
	const finishGathering = replace('finish gathering', [[boot, [gathered]]]);
	const rowSize = Math.ceil(Math.sqrt(tokenNames.length));
	const tokenRows = range(rowSize).map(row => machine.mark(`token row ${row}`));
	const placeRow = tokenRows.map((glyph, row) => replace(`gather row ${row}`, [[gathering, [glyph, gathering]]]));
	const placeColumn = range(rowSize).map(column => replace(`gather column ${column}`, tokenRows.flatMap((glyph, row): [number, number[]][] => {
		const name = tokenNames[(row * rowSize) + column];
		return name === undefined ? [] : [[glyph, [token(name)]]];
	})));
	const gatheredTokens = splitTokens(tokenNames, rowSize);
	const gatherInRow = raw('gather token in row', [...tokenRows, gathering, ...everyToken], gatheredTokens.columns.map((names, column): Rule => {
		return { input: [tokenRows, [gathering], tokensOf(names)], actions: [[2, remove], [0, placeColumn[column]!]] };
	}));
	const gatherOne = raw('gather token', [gathering, ...everyToken, textEnd], [
		...gatheredTokens.common.map((name): Rule => {
			const index = tokenNames.indexOf(name);
			return {
				input: [[gathering], [token(name)]],
				actions: [
					[0, placeRow[Math.floor(index / rowSize)]!],
					[0, placeColumn[index % rowSize]!],
					[2, remove],
					...(name === 'eof' ? [[1, remove]] satisfies Rule['actions'] : []),
				],
			};
		}),
		...gatheredTokens.rows.map((names, row): Rule => {
			return { input: [[gathering], tokensOf(names)], actions: [[0, placeRow[row]!], [0, gatherInRow]] };
		}),
	]);
	const checkGathered = raw('check gathered', [boot, gathering, beside], [
		{ input: [[boot], [gathering]], actions: [] },
		{ input: [[boot]], actions: [[0, finishGathering]] },
	]);
	// each token goes in front of the gathering point, which moves that to where the glyph beside it was
	let gather = raw('gather tokens', [boot, gathering, beside], [{
		input: [[boot], [gathering], ...range(GATHERED_PER_TRIP - 1).map(() => [beside])],
		actions: [...range(GATHERED_PER_TRIP).map((index): [number, Lookup] => [index + 1, gatherOne]), [0, checkGathered]],
	}]);
	for (const level of range(2)) {
		const inner = gather;
		gather = raw(`gather tokens ${level}`, [boot], [{ input: [[boot]], actions: range(16).map(() => [0, inner]) }]);
	}
	const placePoints = replace('points', [
		...depths.flatMap((depth): [number, number[]][] => [
			...tokensOf(startingWith(`while${depth}`)).map((glyph): [number, number[]] => [glyph, [pointsOff[depth]!, glyph]]),
			[token(entrances[depth]!), [pointsOff[depth]!]],
			...tokensOf([`fordo${depth}`, `repeat${depth}`]).map((glyph): [number, number[]] => [glyph, [glyph, pointsOff[depth]!]]),
		]),
		// the PC gets one token ahead, and must not get to a loop after the function that way
		[token('endfunction'), tokensOf(['endfunction', ';'])],
	]);
	const addSpares = replace('spares', [[eof, [eof, ...range(SPARES).map(() => spare)]]]);
	/** A different one, because the passes of the machine start at LINE. */
	const fastLine = machine.mark('end of fast output');
	const fast = buildFast({
		machine,
		names: tokenNames,
		tokens: fastTokens,
		token,
		instructions,
		items: itemInstructions,
		depths,
		pointsOff,
		pointsOn,
		gathered,
		finished: startIdle,
		finishedWithoutStrings: startDone,
		line: fastLine,
		newline: pendingNewline,
		characters: pending.get('output')!,
		references,
	});

	// ---- strings ----------------------------------------------------------------------------------------------------

	// Fills in printed strings, one string at a time. A cursor walks along its text in the program, and every place that
	// printed it gets each character as the cursor passes.
	const copying = machine.mark('copying');
	const starts = [startIdle, startCopying];
	/** Runs a lookup at every one of these glyphs in the output. */
	const everywhere = (name: string, glyph: number, lookup: Lookup, isGrowing = false): Lookup => {
		// lookups only nest 64 deep, so each level does eight
		const chain: Lookup = { name: `${name} everywhere`, filter: [glyph, line] };
		let eight: Rule['actions'] = [[8, chain], ...range(8).toReversed().map((index): [number, Lookup] => [index, lookup])];
		if (isGrowing) {
			// The rest can add so much that HarfBuzz abandons this rule, so they go last. Each glyph added is one more to skip.
			eight = [...range(8).map((index): [number, Lookup] => [2 * index, lookup]), [16, chain]];
		}
		chain.rules = [
			{ input: range(9).map(() => [glyph]), actions: eight },
			{ input: [[glyph], [glyph]], actions: [[1, chain], [0, lookup]] },
			{ input: [[glyph]], actions: [[0, lookup]] },
		];
		return raw(`${name} in output`, [...starts, glyph, line], [{ input: [starts, [glyph]], actions: [[1, chain]] }]);
	};
	const startCopies = replace('start copies', references.map(glyph => [glyph, [copying]]));
	const startCopyingText = replace('start copying', [[startIdle, [startCopying]]]);
	const beginString = raw('begin string', [startIdle, ...references, line], [
		...strings.map((name, index): Rule => {
			const placeCursor = replace(`cursor at ${name}`, [[textStarts[index]!, [textStarts[index]!, firstCursor.begin]]]);
			return {
				input: [[startIdle], [references[index]!]],
				actions: inOrder([
					raw(`cursor in ${name}`, [startIdle, textStarts[index]!], [{ input: [[startIdle], [textStarts[index]!]], actions: [[1, placeCursor]] }]),
					everywhere(`copy ${name}`, references[index]!, startCopies),
					startCopyingText,
				]),
			};
		}),
		{ input: [[startIdle], [line]], actions: [[0, replace('strings done', [[startIdle, [startDone]]])]] },
	]);
	const copyText = raw('copy text', [startCopying, ...firstCursor.all, textEnd], [
		{ input: [[startCopying], [firstCursor.begin]], actions: [[1, firstCursor.move]] },
		{
			input: [[startCopying], [firstCursor.end]],
			actions: [[1, remove], [0, everywhere('stop copies', copying, remove)], [0, replace('stop copying', [[startCopying, [startIdle]]])]],
		},
		...TEXT_CHARACTERS.map((char): Rule => {
			const drawn = new Map([['\n', pendingNewline], ['\t', pendingTab]]).get(char) ?? pending.get('output')!.get(char)!;
			const addCopy = replace(`copy ${char}`, [[copying, [drawn, copying]]]);
			return { input: [[startCopying], [firstCursor.at.get(char)!]], actions: [[1, firstCursor.move], [0, everywhere(`copy ${char}`, copying, addCopy, true)]] };
		}),
	]);
	const fillStrings = context('fill in strings', [{ input: [starts], actions: range(16).map((index): [number, Lookup] => [0, index % 8 === 0 ? beginString : copyText]) }]);

	// ---- output layout ----------------------------------------------------------------------------------------------

	// Numbers the characters on each row, which says how far back the next newline has to move the pen.
	const uncounted = machine.mark('uncounted');
	const rowEnd = machine.mark('row end');
	const columnAt = rowWidths.map(width => machine.mark(`column ${width}`));
	const uncountedTab = machine.mark('uncounted tab');
	const tabMarks = tabWidths.map(width => machine.mark(`tab ${width}`));
	const printedCharacters = pending.values().flatMap(glyphs => glyphs.values()).toArray();
	const printed = [...printedCharacters, ...pendingTabs];
	const markRows = replace('mark rows', [
		...printedCharacters.map((glyph): [number, number[]] => [glyph, [uncounted, glyph]]),
		[pendingTab, [uncountedTab, pendingTab]],
		[pendingNewline, [rowEnd, pendingNewline]],
		[line, [rowEnd, pendingReturns[0]!]],
	]);
	const widths = rowWidths.slice(1);
	/** Goes from a column to the next one that tabs stop at. */
	const tabFrom = (column: number, before: number[] = []): Lookup => {
		const width = TAB_WIDTH - (column % TAB_WIDTH);
		return replace(`tab from ${column}`, [[uncountedTab, [...before, tabMarks[width - 1]!, columnAt[column + width]!]]]);
	};
	const layOut = [
		context('count columns', [
			...widths.map((width): Rule => {
				return { back: [[columnAt[width]!]], input: [[uncountedTab]], actions: [[0, width < PAGE_WIDTH ? tabFrom(width) : tabFrom(0, [pendingWrap])]] };
			}),
			{ input: [[uncountedTab]], actions: [[0, tabFrom(0)]] },
			...widths.map((width): Rule => {
				return {
					back: [[columnAt[width]!]],
					input: [[uncounted]],
					actions: [[0, replace(`column ${width}`, [[uncounted, width < PAGE_WIDTH ? [columnAt[width + 1]!] : [pendingWrap, columnAt[1]!]]])]],
				};
			}),
			{ input: [[uncounted]], actions: [[0, replace('first column', [[uncounted, [columnAt[1]!]]])]] },
		], [uncounted, uncountedTab, rowEnd, ...columnAt]),
		context('widths of tabs', tabWidths.map((width, index) => {
			const settleTab = replace(`tab of ${width}`, [[pendingTab, [pendingTabs[index]!]]]);
			return { back: [columnAt, [tabMarks[index]!]], input: [[pendingTab]], actions: [[0, settleTab]] };
		})),
		context('end rows', widths.map((width) => {
			return {
				back: [[rowEnd], printed, [columnAt[width]!]],
				input: [[pendingNewline, pendingReturns[0]!]],
				actions: [[0, replace(`return ${width}`, [[pendingNewline, [pendingNewlines[width]!]], [pendingReturns[0]!, [pendingReturns[width]!]]])]],
			};
		})),
	];
	// The error for running out of budget has to go last. Until then the output is invisible, so the two never mix.
	const reveal = replace('reveal', [
		...[...machine.marks].map((glyph): [number, number[]] => [glyph, []]),
		...[...pending].flatMap(([variant, glyphs]) => [...glyphs].map(([char, glyph]): [number, number[]] => [glyph, [variantOf(variant, char)]])),
		...rowWidths.flatMap((width): [number, number[]][] => [[pendingNewlines[width]!, [newlines[width]!]], [pendingReturns[width]!, [returns[width]!]]]),
		[pendingWrap, [wrap]],
		...pendingTabs.map((glyph, index): [number, number[]] => [glyph, [tabs[index]!]]),
	]);

	/** What filling in strings still needs once the program has finished. */
	const kept = new Set([startIdle, startDone, line, ...references, ...textStarts, textEnd]);
	const topLevel = [
		start,
		stringsAndComments,
		...findEnd,
		tokenize,
		stringTokens,
		numberStrings,
		decideBlocks,
		...decideEnds,
		...resolveNames,
		replace('leave names', [
			...letters.values().map((glyph): [number, number[]] => [glyph, []]),
			// there was no variable left for these
			...everyName.map((glyph): [number, number[]] => [glyph, [unresolved]]),
		]),
		takeTokens,
		joinDigits,
		joinCalls,
		joinIndexes,
		markDirect,
		joinStatements,
		...fuse,
		joinConditions,
		joinItems,
		padBlocks,
		padUntil,
		markResumes,
		gather,
		placePoints,
		...fast.lookups,
		addSpares,
		replace('memory', [[gathered, [startIdle, pendingNewline, ...machine.initial()]]]),
		checkProblems,
		...declareFrom(0),
		declareB,
		declareFunctions,
		declareArrays,
		machine.proc('first token', [{ at: { REGION: move }, call: [next] }]),
		// each pass needs a lookup of its own, because a lookup only runs once however often it is listed
		...RUN_PASSES.flatMap(([passes, ticks]) => range(passes).flatMap(() => [{ ...commit }, { ...run(ticks) }])),
		machine.proc('stop', [{ when: { MODE: running }, call: [raise('steps')] }]),
		replace('forget machine', [...[...machine.marks].filter(glyph => !kept.has(glyph)).map((glyph): [number, number[]] => [glyph, []]), [fastLine, [line]]]),
		...range(TEXT_PASSES).map(() => {
			return { ...fillStrings };
		}),
		markRows,
		...layOut,
		reveal,
	];
	// filled in last because marks are still being added after it is first used
	remove.replace = new Map([...machine.marks].map(glyph => [glyph, []]));
	machine.finish();
	const widthsOf = (glyphs: number[]): Map<number, number> => new Map(glyphs.map((glyph, width) => [glyph, width]));
	return {
		machine,
		topLevel,
		characters,
		variants,
		drawings,
		outOfFuel: [boot, gathered, ...fast.starts, startIdle, startCopying, startDone],
		returns: widthsOf(returns),
		tabs: new Map(tabs.map((glyph, index) => [glyph, tabWidths[index]!])),
		newlines: widthsOf(newlines).set(wrap, PAGE_WIDTH),
	};
}
