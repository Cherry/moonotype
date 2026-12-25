/**
 * Lua as glyph substitutions.
 *
 * Shaping a line runs these lookups in order:
 *
 * 1. The lexer puts an invisible token next to each keyword, symbol, digit, name and string.
 * 2. Each distinct name gets a variable.
 * 3. The tokens are gathered at the start of the line, away from the text, and common sequences of them are joined into
 *    one token that does the work of all of them.
 * 4. The machine's memory (see machine.ts) appears in front of the tokens.
 * 5. RUN repeats TICK, which looks at MODE and the current token and does one step.
 * 6. Printed strings, until now a single glyph each, are filled in with the characters from the program.
 * 7. The output is laid out in rows. Then every mark is deleted and the output, invisible until now, appears.
 *
 * If HarfBuzz runs out of budget it stops for good, so nothing can clean up. What shows then is whatever the glyphs draw
 * by themselves: the program, and an error from the glyph at the start of the line that a finished program deletes.
 *
 * HarfBuzz gives each line a budget of operations. Every glyph a lookup looks past or moves past uses some up, so what
 * costs the most is going from HEAD to the program counter and back. That is why the line is arranged like this:
 *
 *     start, output, HEAD, control cells, [columns: S registers], END, cells added on demand, tokens with PC, text
 */
import { FOUND, Machine } from './machine.ts';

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
const SHAPES = ['·', '■', '◆', '●'];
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

/** Tokens up to this rarity have a rule of their own wherever there is one for each token. */
const COMMON_TOKEN_RARITY = 4;

/**
 * HarfBuzz tries the rules of a lookup one by one, and there are thousands of tokens. So only the common ones get a rule
 * each, and the others are looked up by their row in a grid and then by their column.
 */
function splitTokens(names: string[], size: number): { common: string[]; rows: string[][]; columns: string[][]; } {
	const isCommon = (name: string): boolean => rarity(name) <= COMMON_TOKEN_RARITY;
	const rare = names.entries().filter(([, name]) => !isCommon(name)).toArray();
	const group = (place: (index: number) => number): string[][] => range(size).map(at => rare.filter(([index]) => place(index) === at).map(([, name]) => name));
	return {
		common: names.filter(name => isCommon(name)).toSorted((first, second) => rarity(first) - rarity(second)),
		rows: group(index => Math.floor(index / size)),
		columns: group(index => index % size),
	};
}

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
	const tokenNames = [...new Set([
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
	])];
	const defines = numbered('define', VARIABLES);
	const tokens = new Map(tokenNames.map(name => [name, machine.mark(`token ${name}`)]));
	const token = (name: string): number => tokens.get(name)!;
	const tokensOf = (names: string[]): number[] => names.map(name => token(name));
	const eof = token('eof');
	/** This token, and every one that another token was joined to. */
	const startingWith = (word: string): string[] => tokenNames.filter(name => name === word || name.startsWith(`${word} `));
	/** This token, and every one that it was joined to. */
	const endingWith = (value: string): string[] => tokenNames.filter(name => name === value || name.endsWith(` ${value}`));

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
	const usedSpares = range(MOST_SPARES_USED).map(index => machine.mark(`used spares ${index + 1}`));

	// one of these is at the start of the line until the program finishes
	const boot = machine.mark('start boot');
	const gathered = machine.mark('start gathered');
	const startIdle = machine.mark('start idle');
	const startCopying = machine.mark('start copying');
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
		...['if', 'while', 'until', 'start', 'limit', 'step', 'each', 'each do'].flatMap(name => numbered(name, BLOCK_DEPTH)),
	];
	const modes = ['statement', 'local', 'assign', 'assign local', 'target', 'target local', 'item target', 'operand', 'operator', 'print', 'copy left', 'copy right', 'write', 'measure', 'take back', 'spread 2', 'spread 3', 'halt'];
	const programPoints = ['before', ...tokenNames];
	const control: [name: string, values: readonly string[]][] = [
		// output goes before this
		['LINE', ['end']],
		['MODE', modes],
		// the current token; the PC is one token ahead
		['TOKEN', programPoints],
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
		...numbered('STEP', BLOCK_DEPTH),
		...numbered('LIMIT', BLOCK_DEPTH),
		...numbered('VAR', VARIABLES),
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
	const optionalCells = [...saved, ...restores, ...loopVariables, ...itemVariables, ...targets.slice(1), 'LEVEL', 'FRAME', 'TEXTS', ...heapCells];
	machine.layout([
		...control.map(([name]) => name),
		targets[0]!,
		...COLUMNS.flatMap(column => [`S.${column}`, ...registers.map(register => `${register}.${column}`)]),
		...ends,
		...optionalCells,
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
	const pc = seeing(['PC']);
	const pcAt = (name: string): number => machine.valueGlyphs('PC', name)[0]!;
	const remove: Lookup = { name: 'delete' };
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
	const references = strings.map(name => machine.mark(`reference ${name}`));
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
	const placePc = replace('place PC', [...tokens].map(([name, glyph]) => [glyph, [glyph, pcAt(name)]]));
	// the end of an `if` does nothing, so the PC never stops there
	const stepTokens = tokensOf(tokenNames.filter(name => !/^end\d/.test(name)));
	const switchOn = replace('switch on', pointsOff.map((glyph, depth) => [glyph, [pointsOn[depth]!]]));
	const switchOff = replace('switch off', pointsOn.map((glyph, depth) => [glyph, [pointsOff[depth]!]]));
	const advance = raw('advance', [...pc, ...stepTokens, ...pointsOff, spare], range(3).map((points) => {
		return {
			input: [pc, ...range(points).map(() => pointsOff), stepTokens],
			actions: [[points + 1, placePc], ...range(points).map((index): [number, Lookup] => [index + 1, switchOn]), [0, remove]],
		};
	}));
	// Code outside loops and functions runs once, so its tokens are deleted on the way, which keeps the PC close to memory.
	// Whether that is where the PC is depends on what is right before it: memory, or something that only runs once.
	const once = [...ends, ...optionalCells].flatMap(name => machine.cell(name).glyphs);
	const branches = tokensOf([...startingWith('elseif0'), 'else0']);
	const loopEnds = tokensOf(['endwhile0', 'endfor0']);
	const functionEnd = [token('endfunction')];
	const separator = [token(';')];
	const passable = tokensOf(tokenNames.filter(name => !/^(?:end\d|define\d|eof$)/.test(name)));
	const pcPast = replace('PC past', passable.map(glyph => [glyph, [pcAt(tokenNames[glyph - token(tokenNames[0]!)]!)]]));
	const pass: Rule['actions'] = [[1, pcPast], [0, remove]];
	const pcNotAt = (names: string[]): GlyphSet => machine.valueGlyphs('PC', programPoints.filter(name => !names.includes(name)));
	const move = raw('move PC', [
		...pc,
		...once,
		...stepTokens,
		...pointsOff,
		...pointsOn,
		...pointsHeld.flat(),
		...returnPoints,
		spare,
	], [
		{ back: [[...once, ...branches]], input: [pc, passable], actions: pass },
		// while a loop runs, the PC gets one token past its end, and then goes back
		{ back: [loopEnds], input: [pcNotAt(['endwhile0', 'endfor0']), passable], actions: pass },
		{ back: [separator, functionEnd], input: [pc, passable], actions: pass },
		{ input: [pc], actions: [[0, advance]] },
	]);
	const tokenGrid = machine.grid('TOKEN');
	const nextTokens = splitTokens(programPoints, tokenGrid.size);
	const nextInRow = raw('next in row', [machine.head, ...tokenGrid.rows, ...pc], nextTokens.columns.map((points, column): Rule => {
		return { input: [head, tokenGrid.rows, machine.valueGlyphs('PC', points)], actions: [[1, tokenGrid.toColumn(column)], [2, move]] };
	}));
	const next = machine.proc('next', [
		...nextTokens.common.map((point): ProcRule => {
			return { when: { PC: point }, set: { TOKEN: point }, at: { PC: move } };
		}),
		...nextTokens.rows.map((points, row): ProcRule => {
			return { when: { PC: points }, at: { TOKEN: tokenGrid.toRow(row) }, call: [nextInRow] };
		}),
	]);
	/** Moves forward to one of `stops`, or to whatever comes after one of `lasts`. */
	const seek = (name: string, stops: string[], lasts: string[]): Lookup => {
		const past = replace(`past ${name}`, tokensOf(lasts).map(glyph => [glyph, [glyph, pcAt('before')]]));
		const rules: Rule[] = [{ input: [pc, tokensOf(lasts)], actions: [[1, past], [2, move], [0, remove]] }];
		if (stops.length > 0) {
			rules.push({ input: [pc, tokensOf(stops)], actions: [[1, placePc], [0, remove]] });
		}
		const fromPc = raw(`${name} from PC`, [...pc, ...tokensOf([...stops, ...lasts])], rules);
		return sequence(name, [machine.proc(`${name} from HEAD`, [{ at: { PC: fromPc } }]), next]);
	};
	const skipBranch = depths.map(depth => seek(`skip branch ${depth}`, startingWith(`elseif${depth}`), [`else${depth}`, `end${depth}`]));
	const skipBlock = depths.map(depth => seek(`skip block ${depth}`, [], [`end${depth}`]));
	const leaveLoop = depths.map(depth => raw(`leave loop ${depth}`, [machine.head, pointsOn[depth]!], [{ input: [head, [pointsOn[depth]!]], actions: [[1, switchOff]] }]));
	const exitLoop = depths.map(depth => sequence(`exit loop ${depth}`, [
		leaveLoop[depth]!,
		seek(`skip loop ${depth}`, startingWith(`until${depth}`), LOOP_ENDS.map(word => `${word}${depth}`)),
	]));
	const jumpBack = depths.map(depth => sequence(`jump back ${depth}`, [raw(`PC to loop ${depth}`, [machine.head, pointsOn[depth]!, ...pc], [{
		input: [head, [pointsOn[depth]!], pc],
		actions: [[2, remove], [1, replace(`PC at loop ${depth}`, [[pointsOn[depth]!, [pointsOn[depth]!, pcAt('before')]]])], [2, advance]],
	}]), next]));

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
	const supplySpares = raw('supply spares', [machine.head, eof], [
		{ input: [head, [eof]], actions: [[1, replace('more spares', [[eof, [eof, ...range(SPARES_SUPPLIED).map(() => spare)]]])]] },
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

	const increment = memo((register: string) => {
		const cells = seeing(cellsOf(register, DIGIT_COLUMNS));
		const step: Lookup = { name: `increment digit of ${register}`, filter: [...cells, ...columnEnd] };
		step.rules = [
			{ input: [digit.slice(0, 9).flat()], actions: [[0, bump]] },
			{ input: [digit[9]!, cells], actions: [[1, step], [0, machine.setter(0)]] },
			{ input: [digit[9]!, columnEnd], actions: [[1, bump], [0, machine.setter(0)]] },
		];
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
	const timesDigit = memo((times: number) => sweepUp(`A *= ${times}`, ['A'], range(10).flatMap(value => range(times).flatMap((carried): Rule[] => {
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
	}))));
	/** Divides A by one digit and leaves the remainder in S.0. If only that matters, A becomes 0 instead of the quotient. */
	const byDigit = (sign: string, keepsQuotient: boolean): (divisor: number) => Lookup => memo((divisor: number) => sweepDown(
		`A ${sign}= ${divisor}`,
		['A'],
		range(10).flatMap(value => range(divisor).flatMap((carried): Rule[] => {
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
		})),
	));
	const divideByDigit = byDigit('//', true);
	const moduloDigit = byDigit('%', false);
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
		return times === 1 ? [] : [timesDigit(times), settle('A')];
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
	const modulo = guardZero('A %= B', machine.proc('modulo signed', [
		{
			when: { [typeOfA]: INT, [typeOfB]: INT },
			call: [ifDigits('A %= positive B', 'B', 1, divideUnlessLess('remainder of A,B', [], [divideLong, copyDigits('R>A')]), [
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
	const printInteger = sequence('print integer', [byWidth('print digits', width => digitPrinters.slice(0, width).toReversed())], { [STARTED]: NO });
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
		return { when: { TOKEN: endingWith(`id${slot}`) }, call: [copy(`VAR${slot}>${register}`)] };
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
		return machine.proc(`compare ${names} signed`, [
			{ when: { [type(limit)]: INT, [type(variable)]: INT }, call: [compare(names)] },
			{ call: [allocate('B'), copy(`${limit}>A`), copy(`${variable}>B`), compareAB] },
		]);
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
	const finishLoop = depths.map(depth => sequence(`finish loop ${depth}`, [leaveLoop[depth]!, next]));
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
	// the innermost loop is the deepest one that is switched on
	let breakLoop = raise('syntax');
	for (const depth of depths) {
		if (depth === MAIN_DEPTH) {
			breakLoop = machine.proc('break outside functions', [
				{ when: { LEVEL: range(CALL_DEPTH + 1).slice(1).map(String) }, call: [raise('syntax')] },
				{ call: [breakLoop] },
			]);
		}
		breakLoop = raw(`break ${depth}`, [machine.head, pointsOn[depth]!, ...pc], [
			{ input: [head, [pointsOn[depth]!]], actions: [[0, exitLoop[depth]!]] },
			{ input: [head, pc], actions: [[0, breakLoop]] },
		]);
	}

	// ---- functions --------------------------------------------------------------------------------------------------

	// Arguments go on the stack like the left side of an operator does. The call then swaps each one with the variable that
	// is the parameter, and returning puts the old values back, which is what lets a function call itself.
	const skipFunction = seek('skip function', [], ['endfunction']);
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
			actions: [[1, replace(`PC at function ${slot}`, [[token(defines[slot]!), [token(defines[slot]!), pcAt('before')]]])], [2, advance]],
		},
		// everything after this still expects a PC
		{ input: [head, [eof]], actions: [[1, replace('PC at end', [[eof, [eof, pcAt('eof')]]])], [0, raise('call')]] },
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
		{ when: { TOKEN: ')' }, call: [next] },
		syntaxError,
	]);
	const findFrame = machine.proc('find first argument', [CALLS, ...LATER_ARGUMENTS].flatMap((marker, later) => range(STACK_DEPTH - later).map((first) => {
		return {
			when: { TOP: marker, DEPTH: String(first + later + 1) },
			set: { FRAME: String(first) },
			call: [allocate(restores[first]!), assign(`${restores[first]!}:${LAST}`)],
		};
	})));
	const canCall = continuations.filter(name => !functionDepths.some(depth => ['start', 'limit', 'step', 'each'].some(part => name === `${part}${depth}`)));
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
							machine.proc(`leave PC ${level}`, [{ at: { PC: replace(`return point ${level}`, pc.map(glyph => [glyph, [returnPoints[level]!]])) } }]),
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
	const returnValue = machine.proc('return value', [
		...levels.map((level): ProcRule => {
			const point = [returnPoints[level]!];
			const placeReturned = replace(`PC at return point ${level}`, [[returnPoints[level]!, [pcAt('before')]]]);
			return {
				when: { LEVEL: String(level + 1) },
				set: { ...operator, LEVEL: String(level) },
				call: [
					releaseLoops[level]!,
					restoreVariables,
					...restoreContinuation,
					raw(`PC to return point ${level}`, [machine.head, ...point, ...pc], [
						{ input: [head, point, pc], actions: [[2, remove], [1, placeReturned], [1, advance]] },
						{ input: [head, pc, point], actions: [[2, placeReturned], [2, advance], [1, remove]] },
					]),
					next,
				],
			};
		}),
		// returning from the program itself ends it
		{ set: { MODE: 'halt' } },
	]);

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
	const runStatement = machine.proc('statement', [
		...slots.map((slot): ProcRule => {
			return { when: { TOKEN: `set${slot}` }, set: { ...operand, THEN: 'single', TARGET0: String(slot) }, call: [next] };
		}),
		...firstTarget('assign'),
		{ when: { TOKEN: 'local' }, set: { MODE: 'local' }, call: [next] },
		{
			when: { TOKEN: identifiers.map(name => `print ${name}`) },
			call: [loadVariable('A'), machine.proc('print variable', [...raiseErrors, { when: isJoined('A'), set: { TOKEN: ')', THEN: 'print()' }, call: [writeJoined] }, { call: [printValue, endLine, next] }])],
		},
		...strings.map((name, index): ProcRule => {
			return { when: { TOKEN: `print ${name}` }, call: [printString[index]!, endLine, next] };
		}),
		{ when: { TOKEN: 'print' }, set: { MODE: 'print' }, call: [next] },
		{ when: { TOKEN: 'print(' }, set: { ...operand, THEN: 'print()' }, call: [next] },
		{ when: { TOKEN: ';' }, call: [next] },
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
		...depths.flatMap((depth): ProcRule[] => [
			...startCondition('if', depth),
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
			{ when: { TOKEN: [`else${depth}`, ...startingWith(`elseif${depth}`)] }, call: [skipBlock[depth]!] },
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
		{ when: { TOKEN: ')' }, set: statement, call: [printValue, endLine, next] },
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
			call: [skipBranch[depth]!, machine.proc(`try elseif ${depth}`, startCondition('elseif', depth, 'if'))],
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
	const endRepeat = replace('end repeat', pc.map(glyph => [glyph, [token('endwhile0'), glyph]]));
	const finishUntil = depths.map(depth => machine.proc(`finish until ${depth}`, [
		{ when: { [typeOfA]: typed(...FALSY) }, set: statement, call: [jumpBack[depth]!] },
		{ set: statement, call: [leaveLoop[depth]!], ...((depth === 0) && { at: { PC: endRepeat } }) },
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
		...Object.entries({ 'assign': finishTarget, 'if': finishIf, 'while': finishWhile, 'until': finishUntil, 'start': finishStart, 'limit': finishLimit, 'step': finishStep, 'each': finishEach, 'each do': finishEachDo })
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
	const shiftDigits = memo((by: number) => replace(`digit + ${by}`, digit.flatMap((glyphs, value) => glyphs
		.map((glyph, index): [number, number[]] => [glyph, [digit[(value + by + 10) % 10]![index]!]]))));
	const lend: Lookup = { name: 'lend', filter: digitsOfA };
	lend.rules = [
		{ input: [nonZeroDigit], actions: [[0, shiftDigits(-1)]] },
		{ input: [digit[0]!, digitsOfA], actions: [[1, lend], [0, machine.setter(9)]] },
	];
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
				{ input: [head, isInt, digitsOfA, higherDigits], actions: [[2, passOn(`borrow ${value}`, -value, lend)]] },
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
	const withLiteral = memo((op: string) => machine.proc(`${op} literal`, range(10).map((value): ProcRule => {
		const slow = [loadLiteral[value]!, operations[op]!];
		const rules = literalRules(op, value);
		return {
			when: { TOKEN: `${direct(op)} int${value}` },
			call: [next, machine.proc(`${op} ${value}`, [
				// the literal goes on
				{ when: { TOKEN: numbered('digit', 10) }, call: slow },
				{ call: rules.length === 0 ? slow : [raw(`A ${op} ${value}`, literalView, [...rules, { input: [head], actions: inOrder(slow) }])] },
			])],
		};
	})));
	/** What a comparison comes to when the operands are the other way round. */
	const mirrored: Record<string, string> = { '<': '>', '>': '<', '<=': '>=', '>=': '<=', '==': '==', '~=': '~=' };
	const loadVariableB = [allocate('B'), loadVariable('B')];
	const withVariable = memo((op: string) => machine.proc(`${op} variable`, slots.map((slot): ProcRule => {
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
		const slow = [...loadVariableB, operations[op]!];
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
		return {
			when: { TOKEN: `${direct(op)} id${slot}` },
			call: [machine.proc(`A ${op}= ${variable}`, [...quick, { call: slow }]), next],
		};
	})));
	machine.define(addToIndex, ['+', '-'].flatMap((op): ProcRule[] => [
		{ when: { TOKEN: ints.slice(0, 10).map(name => `${direct(op)} ${name}`) }, call: [withLiteral(op)] },
		{ when: { TOKEN: identifiers.map(name => `${direct(op)} ${name}`) }, call: [withVariable(op)] },
	]));
	const joinedRules = (top: Record<string, string>): ProcRule[] => JOINED.flatMap(op => [
		{ when: { ...top, TOKEN: ints.slice(0, 10).map(name => `${direct(op)} ${name}`) }, call: [withLiteral(op)] },
		{ when: { ...top, TOKEN: identifiers.map(name => `${direct(op)} ${name}`) }, call: [withVariable(op)] },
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
	const tick = machine.proc('tick', Object.entries(handlers).map(([mode, handler]) => {
		return { when: { MODE: mode }, call: [handler] };
	}));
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
	const declareFrom = memoList((slot: number): Lookup[] => (slot === VARIABLES
		? []
		: [machine.proc(`declare ${slot}`, [
			{ find: tokensOf([...endingWith(`id${slot}`), `set${slot}`]), call: [allocate(`VAR${slot}`), ...declareFrom(slot + 1)] },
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
	const joinTokens = amongText('join tokens', [
		joinNames('local set', ['local'], ['='], slot => `set${slot}`),
		joinNames('set', [], ['='], slot => `set${slot}`),
		joinNames('insert', ['table.insert('], [','], slot => `insert id${slot}`),
		...joinEach,
		joinInto('print string', [[token('print')], tokensOf(strings)], 1, strings.map(name => [name, `print ${name}`])),
		joinInto('print', [[token('print(')], tokensOf([...identifiers, ...strings]), [token(')')]], 1, [...identifiers, ...strings].map(name => [name, `print ${name}`])),
		joinInto('write', [[token('io.write(')], tokensOf(strings), [token(')')]], 1, strings.map(name => [name, `write ${name}`])),
		...depths.flatMap(depth => [
			joinNames(`for${depth}`, [`for${depth}`], ['='], slot => `for${depth} id${slot}`),
			...['if', 'elseif', 'while', 'until'].map(word => joinNames(`${word}${depth}`, [`${word}${depth}`], [], slot => `${word}${depth} id${slot}`)),
		]),
		...JOINED.map(op => joinInto(direct(op), [[token(direct(op))], tokensOf(values)], 1, values.map(name => [name, `${direct(op)} ${name}`]))),
	]);
	// the PC is one token ahead, so an empty block would let it run past the end that a skip has to find
	const blockStarts = tokensOf(['then', 'break', ...['else', ...LOOP_DOS].flatMap(word => numbered(word, BLOCK_DEPTH))]);
	const blockEnds = tokensOf(tokenNames.filter(name => /^(?:end|endwhile|endfor|else|elseif|until)\d/.test(name)));
	const everyLoopEnd = tokensOf(LOOP_ENDS.flatMap(word => numbered(word, BLOCK_DEPTH)));
	const whiles = tokensOf(tokenNames.filter(name => /^while\d/.test(name)));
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
					[1, remove],
					[0, placeRow[Math.floor(index / rowSize)]!],
					[0, placeColumn[index % rowSize]!],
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
	const finishTokens = replace('points and spares', [
		...depths.flatMap((depth): [number, number[]][] => [
			...tokensOf(startingWith(`while${depth}`)).map((glyph): [number, number[]] => [glyph, [pointsOff[depth]!, glyph]]),
			...tokensOf([`fordo${depth}`, `repeat${depth}`]).map((glyph): [number, number[]] => [glyph, [glyph, pointsOff[depth]!]]),
		]),
		// the PC gets one token ahead, and must not get to a loop after the function that way
		[token('endfunction'), tokensOf(['endfunction', ';'])],
		[token('eof'), [token('eof'), ...range(SPARES).map(() => spare)]],
	]);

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
	const kept = new Set([startIdle, line, ...references, ...textStarts, textEnd]);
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
		joinTokens,
		joinItems,
		padBlocks,
		padUntil,
		markResumes,
		gather,
		finishTokens,
		replace('memory', [[gathered, [startIdle, pendingNewline, ...machine.initial()]]]),
		checkProblems,
		...declareFrom(0),
		declareB,
		declareFunctions,
		declareArrays,
		machine.proc('first token', [{ at: { PC: move }, call: [next] }]),
		// each pass needs a lookup of its own, because a lookup only runs once however often it is listed
		...RUN_PASSES.flatMap(([passes, ticks]) => range(passes).flatMap(() => [{ ...commit }, { ...run(ticks) }])),
		machine.proc('stop', [{ when: { MODE: running }, call: [raise('steps')] }]),
		replace('forget machine', [...machine.marks].filter(glyph => !kept.has(glyph)).map(glyph => [glyph, []])),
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
		outOfFuel: [boot, gathered, startIdle, startCopying, startDone],
		returns: widthsOf(returns),
		tabs: new Map(tabs.map((glyph, index) => [glyph, tabWidths[index]!])),
		newlines: widthsOf(newlines).set(wrap, PAGE_WIDTH),
	};
}
