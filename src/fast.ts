/**
 * A quicker way to run programs that only use the common parts of Lua.
 *
 * The machine in lua.ts can run everything, but each of its steps goes from HEAD to the program counter and back. Here
 * the program counter is the place that HarfBuzz is matching at: the lookup for a token ends by calling the one for the
 * next token, and a loop runs its body from its start over and over. The line looks like this:
 *
 *     start, newline, ROOT, tokens with variables among them, arrays, state, stack, digits, rest of the stack, output
 *
 * HarfBuzz charges about four times the distance for changing something further on, and half of that for only looking at
 * it. So what operators work with is not with the variables but in cells between the tokens, right after each statement.
 * Using a variable only looks at it, and the only thing that has to be changed over there is the variable that a
 * statement sets. What to do with a value once it is in a cell takes next to nothing (see arithmetic.ts).
 *
 * HarfBuzz loses track of where the tokens of a rule are once memory changes its length, so nothing here does that.
 *
 * Tokens that are not supported here keep the program from starting. If something else goes wrong on the way, like an
 * error or a number that is too big, then everything is put back, and the machine runs the program from the start. So
 * this never has to report anything.
 */
import {
	ACC,
	ACC_FIRST,
	ACC_LAST,
	COMPARE,
	FACTOR,
	HUNDRED,
	ITEMS,
	MAX_DIVISOR,
	MAX_FACTOR,
	MAX_MODULUS,
	OPERAND,
	SMALL_FIRST,
	SMALL_LAST,
	STACK,
	TABLES,
	WAITING,
	between,
	buildArithmetic,
	createTools,
	modulo,
	range,
} from './arithmetic.ts';

import type { Value } from './arithmetic.ts';
import type { Instruction, ItemInstruction } from './fuse.ts';
import type { Machine, Padding } from './machine.ts';
import type { GlyphSet, Lookup, Rule } from './otl.ts';

/** How many variables have glyphs here. */
const SLOTS = 6;
/** How many operators can wait for their right side at once. */
const LEVELS = 3;
/** The digits of loop counters. */
const COUNTER_BASE = 100;
/** The most cells that a statement can have after it. */
const MOST_CELLS = 14;
/** How many values and separators fit in the output. Room costs fuel, so there is only more after enough trailing spaces, which that much output needs anyway. */
const OUTPUT_SIZE = 240;
const LONG_OUTPUT_SIZE = 2100;
const LONG_OUTPUT_SPACES = 60;
/** The most of it that has to be free for a value to be printed, which is a large number and a tab. */
const OUTPUT_PER_VALUE = 3;
/** How many parentheses can be inside each other. */
const GROUP_DEPTH = 4;
/** How many arguments or operators there can be in a pair of parentheses. */
const GROUP_SIZE = 6;
/** How many loops there can be at the same depth, if they have to go on from ROOT. */
const SAME_DEPTH = 8;

/** How many parameters a function can have, how many places can call functions, and how many values calls can keep. */
const PARAMETERS = 3;
const SITES = 8;
/** Idle cells of the stack, for calls that are not in a function and for others. More of them come from far away for deep recursion, a group at a time. */
const FEW_CELLS = 8;
const NEAR_CELLS = 24;
const CELL_GROUP = 16;
const FAR_GROUPS = 12;
/** How many cells in use a call goes past to find an idle one before it gets more of them. */
const MOST_CELLS_PASSED = 24;
/** After how many blocks and tokens a program starts over from ROOT, so that not too many lookups are inside each other. */
const YIELD_BLOCKS = 4;
const YIELD_TOKENS = 40;
/** How many pairs of digits a number in a program can have. */
const LONG_PAIRS = 5;
/** How many variables one statement can set. */
const TARGETS = 6;
/** How many items an array can have. */
const ARRAY_SIZE = 24;

/** The same comparison with its sides swapped. */
const MIRRORED: Record<string, string> = { '<': '>', '>': '<', '<=': '>=', '>=': '<=', '==': '==', '~=': '~=' };
/** Operators whose right side is more than one value, by how tightly they bind. */
const PRECEDENCE: string[][] = [['*', '//', '%'], ['+', '-'], Object.keys(COMPARE), ['and'], ['or']];
/** Operators with only a right side, which bind tighter than those. */
const UNARY = ['neg', 'not'];
/** The first variables, which are the only ones that a function can add to or multiply with what it returns itself without the stack. */
const TOTALED = [0, 1, 2, 3];
/** The steps that loops can have, apart from one and variables. */
const STEPS = [-1, ...[2, 3, 4, 5, 10].flatMap(size => [size, -size])];

/**
 * What can come before and after a token. Each letter is a situation: a statement, a test, a block after a test, an
 * operand, an operator or the end of a value, the point of a loop, a number that goes on, the variable that a condition
 * starts with, what follows a condition, or the first of several variables that are set and what follows that. For
 * functions there are parameters and what follows one, arguments that have been passed, a call without any, and the way
 * back from a call. And there is the start of an array, which can end right there.
 */
type Position = 'S' | 'T' | 'B' | 'O' | 'A' | 'L' | 'G' | 'C' | 'K' | 'M' | 'P' | 'D' | 'E' | 'Q' | 'Z' | 'R' | 'Y';

export interface FastToken {
	before: Position[];
	after: Position[];
}

const slotOf = (name: string): number => Number(/\d+/.exec(name)![0]);
const isSlot = (name: string): boolean => name.startsWith('id') && slotOf(name) < SLOTS;

/** Whether a value in the accumulator can be worked on with this one. */
function canApply(op: string, operand: string): boolean {
	if (operand.startsWith('id')) {
		return isSlot(operand);
	}
	if (!operand.startsWith('int')) {
		return false;
	}
	const value = slotOf(operand);
	switch (op) {
		case '*': {
			return value <= MAX_FACTOR;
		}
		case '//': {
			return value > 0 && value <= MAX_DIVISOR;
		}
		case '%': {
			return value > 0;
		}
		default: {
			return op === '+' || op === '-' || op in COMPARE;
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
		return at('ST', 'B');
	}
	return steps.every(([op, operand]) => canApply(op, operand)) ? at('S', 'S') : undefined;
}

const PATTERNS: [pattern: RegExp, token: FastToken][] = [
	[/^id\d+$/, at('O', 'A')],
	[/^int\d+$/, at('O', 'AG')],
	[/^digit\d$/, at('G', 'AG')],
	[/^(?:str\d+|true|false|nil)$/, at('O', 'A')],
	[/^(?:[+\-*%]|\/\/)! (?:id|int)\d+$/, at('A', 'AG')],
	[/^(?:\*|\/\/|%)! e[12]$/, at('A', 'A')],
	[/^(?:[=~<>]=|[<>])! (?:id|int)\d+$/, at('A', 'AG')],
	[/^(?:[+\-*%<>]|\/\/|[=~<>]=|and|or)!?$/, at('A', 'O')],
	[/^(?:\(|not|tostring\()$/, at('O', 'O')],
	[/^\.\.$/, at('A', 'O')],
	[/^(?:until\d|io\.write\()$/, at('S', 'O')],
	[/^until\d id\d+$/, at('S', 'A')],
	[/^repeat\d$/, at('S', 'L')],
	[/^do\d$/, at('S', 'S')],
	[/^(?:if|elseif|while)\d$/, at('S', 'O')],
	[/^(?:if|while)\d id\d+$/, at('S', 'A')],
	[/^elseif\d id\d+$/, at('S', 'C')],
	[/^(?:then|whiledo\d)$/, at('A', 'K')],
	[/^local$/, at('S', 'M')],
	[/^print\($/, at('S', 'O')],
	[/^,$/, at('A', 'O')],
	[/^\)$/, at('A', 'A')],
	[/^(?:print (?:id|str)|write str)\d+$/, at('S', 'S')],
	[/^set\d+$/, at('S', 'O')],
	[/^(?:branch|exit)\d$/, at('B', 'S')],
	[/^elif\d$/, at('S', 'T')],
	[/^(?:else|end|endwhile|endfor)\d$/, at('S', 'S')],
	[/^endcount\d id\d+$/, at('S', 'S')],
	[/^(?:for|each)\d id\d+$/, at('S', 'O')],
	[/^of id\d+$/, at('O', 'O')],
	[/^fordo\d$/, at('A', 'L')],
	[/^(?:break|;|leave|endfunction)$/, at('S', 'S')],
	[/^define\d+$/, at('S', 'D')],
	[/^call\d+$/, at('SO', 'O')],
	[/^return$/, at('S', 'O')],
	[/^(?:\{|item id\d+|item sum id\d+|index id\d+)$/, at('O', 'O')],
	[/^(?:\}|\])$/, at('A', 'A')],
	[/^\]=$/, at('A', 'O')],
	[/^# id\d+$/, at('O', 'A')],
	[/^(?:set item|set item sum|insert) id\d+$/, at('S', 'O')],
	[/^eof$/, at('S', '')],
];

/** The tokens that can run here. */
export function listFastTokens(names: string[], instructions: Instruction[], items: ItemInstruction[]): Map<string, FastToken> {
	const tokens = new Map<string, FastToken>();
	const byName = new Map(instructions.map(instruction => [instruction.name, instruction]));
	const itemInstructions = new Map(items.map(item => [item.name, item]));
	for (const name of names) {
		const instruction = byName.get(name);
		const item = itemInstructions.get(name);
		if (item) {
			if (Math.max(item.array, item.index) < SLOTS) {
				tokens.set(name, item.op ? at('ST', 'B') : at('S', 'S'));
			}
			continue;
		}
		let token = instruction ? describeInstruction(instruction) : PATTERNS.find(([pattern]) => pattern.test(name))?.[1];
		if (!instruction) {
			const [, op, operand] = /^(\S+)! ((?:id|int)\d+)$/.exec(name) ?? [];
			const slot = /(?:id|set|define|call)(\d+)$/.exec(name)?.[1];
			if ((op && !canApply(op, operand!)) || (slot && Number(slot) >= SLOTS)) {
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
	/** All tokens. */
	names: string[];
	tokens: Map<string, FastToken>;
	token: (name: string) => number;
	instructions: Instruction[];
	items: ItemInstruction[];
	depths: number[];
	/** How many of those are outside functions. */
	mainDepths: number;
	pointsOff: number[];
	/** What is at the start of the line before and after this runs. */
	gathered: number;
	finished: number[];
	finishedWithoutStrings: number;
	/** What goes at the end of the output. */
	line: number;
	newline: number;
	characters: Map<string, number>;
	textEnd: number;
	trailingSpace: number;
	references: number[];
	padding: Padding;
}

export function buildFast(surroundings: Surroundings): { lookups: Lookup[]; starts: number[]; } {
	const { machine, names, tokens, token, instructions, items, depths, mainDepths, pointsOff, gathered, finished, finishedWithoutStrings, line, newline, characters, textEnd, trailingSpace, references, padding } = surroundings;
	const tools = createTools(machine);
	const { mark, replace, become, see, fill, inOrder, once, shared } = tools;
	const slots = range(SLOTS);
	const strings = references.map((_, index) => `str${index}`);
	const variables = slots.map(slot => `var${slot}`);
	/** What a function returned is kept like a variable. */
	const result = 'result';
	const math = buildArithmetic(tools, [...variables, result], strings);
	const { cell, cells, small, wholeOf, accAny, accSmall, accBig, accOther, words, idle, idleOperand, idleStack, idleItems, holes, spares, digit, digits, allDigits, accDigits, seesDigits, places: digitPlaces, top } = math;

	// ---- memory -----------------------------------------------------------------------------------------------------

	// The cells after a statement are one for an operand, and then one or more accumulators.
	const [operandAny, waitingAny] = [wholeOf(OPERAND!), wholeOf(WAITING!)];
	const accCells = [idle, ...accAny];
	const makeIdle = replace('idle', [
		...[...accAny, ...waitingAny].map((glyph): [number, number[]] => [glyph, [idle]]),
		...operandAny.map((glyph): [number, number[]] => [glyph, [idleOperand]]),
	]);
	const beZero = replace('zero', [
		[idleOperand, [cell(OPERAND!, 0)]],
		...accCells.map((glyph): [number, number[]] => [glyph, [cell(ACC!, 0)]]),
	]);

	/** How many rounds are left after this one, right after the end of each loop. Loops that are not running have none. */
	const [low, high] = ['low', 'high'].map(part => range(COUNTER_BASE).map(value => mark(`${part} rounds=${value}`))) as [number[], number[]];
	const [idleLow, idleHigh] = [mark('low rounds=idle'), mark('high rounds=idle')];
	const [isFailed, isDone] = ['failed', 'done'].map(name => mark(`state=${name}`)) as [number, number];
	/**
	 * The state is far from ROOT, so nothing changes it when the program goes on. Both of them take turns between two phases
	 * instead, and a state that ROOT has already acted on is in the other phase.
	 */
	const roots = [mark('root'), mark('root, other phase')];
	const inPhases = (name: string): number[] => roots.map((_, phase) => mark(`state=${name}, phase ${phase}`));
	const [running, toStart] = [inPhases('running'), inPhases('starting')];
	/** Which loop to go back to the start of. */
	const toLoop = depths.map(depth => inPhases(`loop ${depth}`));
	/** Which function to go to, and which call to go on after. */
	const functions = slots.map(String);
	const sites = range(SITES);
	const [toCall, toReturn] = [functions.map(name => inPhases(`call ${name}`)), sites.map(site => inPhases(`return ${site}`))];
	/** For long programs, which leave everything and go on from a token at times. */
	const [toYield, yielding] = [inPhases('yielded'), mark('going on from here')];
	const pending = [toStart, ...toLoop, ...toCall, ...toReturn, toYield];
	const unfinished = [running, ...pending].flat();
	const states = [...unfinished, isFailed, isDone];
	const setState = (name: string, state: number[]): Lookup => replace(`to ${name}`, [running, ...pending].flatMap(from => from.map((glyph, phase): [number, number[]] => [glyph, [state[1 - phase]!]])));
	/** How many cells of the stack are in use. The place that a function was called from is on top of what it has to put back. */
	const [siteMarks, poppedSites] = ['stack', 'popped'].map(name => sites.map(site => mark(`${name}=site ${site}`))) as [number[], number[]];
	const [stateWall, stackTop, stackWall, farEnd] = [mark('wall after state'), mark('top of stack'), mark('wall after stack'), mark('far end of stack')];
	/** The top of a stack that has cells from the far end. */
	const deepTop = mark('top of deep stack');
	const stackTops = [stackTop, deepTop];
	/** The cells that hold something. The last one that was added is the first one, and idle ones can be anywhere. */
	const stacked = [...wholeOf(STACK), ...siteMarks];
	/** How many items each array has, which is before them. */
	const arrays = ITEMS.keys().toArray();
	const [unusedSizes, arrayWalls] = ['size', 'wall after'].map(word => arrays.map(index => mark(`${word} ${ITEMS[index]!}`))) as [number[], number[]];
	const sizes = arrays.map(index => range(ARRAY_SIZE + 1).map(count => mark(`size ${ITEMS[index]!}=${count}`)));

	// ---- tokens -----------------------------------------------------------------------------------------------------

	const fastNames = names.filter(name => tokens.has(name));
	const namesLike = (pattern: RegExp): string[] => fastNames.filter(name => pattern.test(name));
	/** What some tokens become before the program starts, because of what is around them, and the tokens that they were. */
	const added = new Map<string, FastToken & { from?: string; }>();
	const addToken = (name: string, from: string | undefined, before: string, after: string): string => {
		added.set(name, { ...at(before, after), from });
		return name;
	};
	const loopTokens = depths.flatMap(depth => slots.map((slot) => {
		return { depth, slot, name: `endcount${depth} id${slot}` };
	}));
	const stores = slots.map(slot => addToken(`store id${slot}`, undefined, 'A', 'S'));
	const earlyStores = slots.map(slot => addToken(`early store id${slot}`, ',', 'A', 'O'));
	// for `a, b = b, a + b`, where the first value has to wait until nothing needs the old one any more
	const earlyWaits = slots.map(slot => addToken(`early wait id${slot}`, ',', 'A', 'O'));
	const firstStores = slots.map(slot => addToken(`store first id${slot}`, undefined, 'A', 'A'));
	const lateStores = slots.map(slot => addToken(`late store id${slot}`, undefined, 'A', 'S'));
	const firstNames = slots.map(slot => addToken(`first id${slot}`, `id${slot}`, 'SMP', 'P'));
	for (const slot of slots) {
		addToken(`last digits id${slot}`, `id${slot}`, 'O', 'A');
		addToken(`right last digits id${slot}`, `id${slot}`, 'O', 'A');
	}
	// numbers with more than three digits, two digits at a time
	addToken('long', undefined, 'O', 'A');
	addToken('+ long', '+', 'A', 'A');
	const longPlaces = range(LONG_PAIRS);
	const longStarts = longPlaces.map(place => range(place === 0 ? 0 : HUNDRED).map(value => addToken(`start${place} ${value}`, `int${value}`, 'A', 'A')));
	const longPairs = longPlaces.map(place => range(place === LONG_PAIRS - 1 ? 0 : HUNDRED).map(value => addToken(`pair${place} ${value}`, undefined, 'A', 'A')));
	const conditions = slots.map(slot => addToken(`condition id${slot}`, undefined, 'C', 'A'));
	const loopStores = slots.map(slot => addToken(`start id${slot}`, ',', 'A', 'O'));
	const loopDos = depths.map(depth => slots.map(slot => addToken(`fordo${depth} id${slot}`, `fordo${depth}`, 'A', 'L')));
	/** Like the ones that there are already, but the loop did not start as one token. */
	const loopEnds = depths.map(depth => slots.map(slot => addToken(`endfor${depth} id${slot}`, `endfor${depth}`, 'S', 'S')));
	const thenBranches = depths.map(depth => addToken(`then branch${depth}`, undefined, 'K', 'S'));
	const whileExits = depths.map(depth => addToken(`whiledo exit${depth}`, undefined, 'K', 'S'));
	addToken('unused value', undefined, 'A', 'S');
	// `repeat` is like `while`, but what decides is at the end, and the other way around
	const [untilDos, untilExits, repeatEnds] = [['until do', 'A', 'K'], ['until exit', 'K', 'S'], ['endrepeat', 'S', 'S']].map(([word, before, after]) => depths.map(depth => addToken(`${word}${depth}`, undefined, before!, after!))) as [string[], string[], string[]];
	addToken('until not', undefined, 'A', 'A');
	addToken('closed not', 'not', 'O', 'O');
	addToken('negation', undefined, 'A', 'A');
	// a minus sign takes what comes after it away from this
	addToken('zero', undefined, 'O', 'A');
	addToken('neg', '-', '', '');
	/** Between the end of a loop and its step. The rounds are counted, so this makes the end what it would be with a step of one. */
	addToken('by', ',', 'A', 'O');
	const [stepMinus, stepPlus, stepLoads] = [['step -', ',', 'A', 'A'], ['step +', undefined, 'A', 'A'], ['step', undefined, 'S', 'A']].map(([word, from, before, after]) => slots.map(slot => addToken(`${word} id${slot}`, from, before!, after!))) as [string[], string[], string[]];
	addToken('step negate', '-', 'A', 'A');
	/** Dividing by the step, which is a number or a variable. */
	const stepSizes = [...STEPS.map((by) => {
		return { by, slot: undefined, size: `int${Math.abs(by)}` };
	}), ...slots.map((slot) => {
		return { by: undefined, slot, size: `id${slot}` };
	})];
	const stepOvers = depths.map(depth => stepSizes.map(({ by, size }) => addToken(`step${depth} over ${by ?? size}`, size, 'A', 'A')));
	/** Loops add one to their variable themselves. */
	const stepAdds = stepSizes.map(({ by, size }) => addToken(by === undefined ? `step by ${size}` : `step by ${by - 1}`, undefined, 'A', 'A'));
	addToken('step by -1', undefined, 'A', 'A');
	const stepParts = stepSizes.map(({ slot }, index) => [stepAdds[index]!, ...(slot === undefined ? [] : ['step by -1'])]);
	// `for i, v in ipairs(t)` counts to the length of the array, and starts each round with `v = t[i]`
	const eachLengths = slots.map(slot => addToken(`each # id${slot}`, `id${slot}`, 'O', 'A'));
	addToken('each )', ')', 'A', 'A');
	// what is printed without anything after it
	addToken('join,', '..', 'A', 'O');
	addToken('piece,', ',', 'A', 'O');
	addToken('write)', ')', 'A', 'S');
	addToken('print nothing', ')', 'O', 'S');
	addToken('closed io.write(', 'io.write(', 'S', 'O');
	addToken('closed tostring(', 'tostring(', 'O', 'O');
	addToken('text)', ')', 'A', 'A');
	addToken('is text', undefined, 'A', 'A');
	// A string that grows is an array of its parts, as long as the program only adds to it and prints it.
	const [grows, restarts, textSets] = ['grow', 'restart', 'text set'].map(word => slots.map(slot => addToken(`${word} id${slot}`, `set${slot}`, 'S', 'O'))) as [string[], string[], string[]];
	const grown = slots.map(slot => addToken(`grown id${slot}`, `id${slot}`, 'O', 'A'));
	addToken('grown ..', '..', 'A', 'O');
	const [addedParts, addedLast] = [slots.map(slot => addToken(`add part id${slot}`, '..', 'A', 'O')), slots.map(slot => addToken(`add id${slot}`, undefined, 'A', 'S'))];
	const texts = slots.map(slot => addToken(`text id${slot}`, `id${slot}`, 'O', 'A'));
	const printedTexts = slots.filter(slot => tokens.has(`print id${slot}`)).map(slot => addToken(`print text id${slot}`, `print id${slot}`, 'S', 'S'));
	addToken('text {', undefined, 'O', 'O');
	addToken('text }', undefined, 'A', 'A');
	addToken('closed noisy function', undefined, 'S', 'S');
	addToken('closed call in text', undefined, 'O', 'O');
	addToken('target,', ',', 'P', 'SP');
	addToken('print,', ',', 'A', 'O');
	addToken('print)', ')', 'A', 'S');
	addToken('group)', ')', 'A', 'A');
	addToken('closed print(', 'print(', 'S', 'O');
	addToken('closed (', '(', 'O', 'O');
	addToken('operand end', undefined, 'A', 'A');
	const levels = range(LEVELS);
	const waitingOps = PRECEDENCE.flat();
	const logic = PRECEDENCE.slice(-2).flat();
	const binary = waitingOps.filter(op => !logic.includes(op));
	/** Values right after an operator that waits for them, which leaves the accumulator ready. */
	const values = [...namesLike(/^(?:(?:id|int|str|# id)\d+|true|false|nil)$/), 'long', 'zero'];
	const rightValues = values.map(name => addToken(`right ${name}`, name, '', ''));
	const squares = slots.map(slot => addToken(`squared id${slot}`, `*! id${slot}`, '', ''));
	const waits = binary.map(op => addToken(`${op} wait`, op, 'A', 'O'));
	const takes = binary.map(op => addToken(`${op} from`, undefined, 'A', 'A'));
	const pushes = levels.map(level => logic.map(op => addToken(`${op} wait${level}`, op, 'A', 'O')));
	const pops = levels.map(level => logic.map(op => addToken(`${op} from${level}`, undefined, 'A', 'A')));

	const parameters = functions.map(name => range(PARAMETERS).map(index => slots.map(slot => addToken(`param${index} ${name} id${slot}`, `id${slot}`, 'D', 'E'))));
	addToken('param,', ',', 'E', 'D');
	addToken('param)', ')', 'DE', 'S');
	const closedCalls = functions.map(name => addToken(`closed call${name}`, `call${name}`, 'SO', 'OZ'));
	const callEnds = functions.map(name => addToken(`call)${name}`, ')', 'A', 'A'));
	/** Ends of calls, by how many parameters are left to pass: from anywhere, from the function itself, or as the last thing that it does. */
	const callKinds = ['call', 'self', 'tail'] as const;
	const callStages = callKinds.map(kind => functions.map(name => range(PARAMETERS + 1).map(left => addToken(`${kind} ${name} with ${left} left`, ')', 'A', 'A'))));
	const lengths = slots.map(slot => `# id${slot}`);
	const [reads, writes, indexWaits, insertions] = [['read', ']', 'A', 'A'], ['write', undefined, 'A', 'S'], ['index wait', ']=', 'A', 'O'], ['inserted', ')', 'A', 'S']].map(([word, from, before, after]) => slots.map(slot => addToken(`${word} id${slot}`, from, before!, after!))) as [string[], string[], string[], string[]];
	// the same, but these were not there, so nothing has to be put back for them
	const [plainReads, plainIndexWaits] = [['read item', 'A', 'A'], ['item wait', 'A', 'O']].map(([word, before, after]) => slots.map(slot => addToken(`${word} id${slot}`, undefined, before!, after!))) as [string[], string[]];
	for (const slot of slots) {
		addToken(`closed index id${slot}`, `index id${slot}`, 'O', 'O');
		addToken(`set index id${slot}`, `index id${slot}`, 'S', 'O');
		addToken(`closed insert id${slot}`, `insert id${slot}`, 'S', 'O');
	}
	// the operators in indexes like this have nothing to do with the ones around them
	const sumsInIndexes = names.filter(name => tokens.has(name) && /^[+-]! (?:id|int)\d+$/.test(name));
	const inIndex = new Map(sumsInIndexes.map(name => [name, addToken(`in index ${name}`, name, 'A', 'A')]));
	addToken('closed {', '{', 'O', 'OY');
	addToken('append', ',', 'A', 'O');
	addToken('} last', '}', 'AY', 'A');
	addToken('} empty', '}', 'Y', 'A');
	const [textStarts, textLasts] = [arrays.map(index => addToken(`new text ${index}`, undefined, 'O', 'O')), arrays.map(index => addToken(`end of text ${index}`, undefined, 'A', 'A'))];
	const [starts, appends, lasts, empties] = [['new table', '{', 'O', 'OY'], ['append to', ',', 'A', 'O'], ['last of', '}', 'A', 'A'], ['empty table', '}', 'Y', 'A']].map(([word, from, before, after]) => arrays.map(index => addToken(`${word} ${index}`, from, before!, after!))) as [string[], string[], string[], string[]];
	addToken('arg,', ',', 'A', 'O');
	addToken('end of arg', undefined, 'Q', 'A');
	addToken('arg wait', ',', 'A', 'O');
	addToken('arg from', undefined, 'Q', 'A');
	const passes = slots.map(slot => addToken(`pass id${slot}`, undefined, 'A', 'Q'));
	/** The same, but there are arguments left that still wait. */
	const earlyPasses = slots.map(slot => addToken(`pass early id${slot}`, undefined, 'A', 'Q'));
	/** What the variable for a parameter was goes on the stack, unless nothing uses it later. */
	const [saves, restores] = [['save', 'A', 'A'], ['restore', 'R', 'R']].map(([word, before, after]) => callKinds.slice(0, 2).map(kind => slots.map(slot => addToken(`${word} for ${kind} id${slot}`, undefined, before!, after!)))) as [string[][], string[][]];
	addToken('hold', undefined, 'QZ', 'Q');
	addToken('unhold', undefined, 'R', 'R');
	const jumps = functions.map(name => addToken(`jump ${name}`, ')', 'QZ', ''));
	const jumpsTo = functions.map(name => sites.map(site => addToken(`jump ${name} from ${site}`, ')', 'QZ', '')));
	addToken('yield', undefined, 'S', 'S');
	const holdingJumps = functions.map(name => sites.map(site => addToken(`jump ${name} from ${site} holding`, ')', '', '')));
	addToken('pause loops', undefined, '', '');
	addToken('break loop', 'break', 'S', 'S');
	addToken('leave loops', undefined, '', '');
	const tailJumps = functions.map(name => addToken(`tail jump ${name}`, ')', 'QZ', 'A'));
	addToken('site', undefined, '', 'R');
	const siteTokens = sites.map(site => addToken(`site ${site}`, undefined, '', 'R'));
	addToken('take result', undefined, 'R', 'A');
	addToken('no arguments', undefined, 'Z', 'Z');
	addToken('give', undefined, 'A', 'S');
	// `return n * f(n - 1)` becomes `total = total * n n = n - 1` and starts the function again, which does not need the stack
	const totalSlot = SLOTS - 1;
	const totals = [{ op: '+', start: 0 }, { op: '*', start: 1 }].map(({ op, start }) => {
		return {
			op,
			start,
			joined: addToken(`was ${op}`, op, 'O', 'O'),
			joinedLast: TOTALED.map(slot => addToken(`was ${op}! id${slot}`, `${op}! id${slot}`, 'A', 'A')),
			joins: TOTALED.map(slot => addToken(`total ${op} id${slot}`, undefined, 'O', 'O')),
			returned: addToken(`returned ${op} id${totalSlot}`, undefined, 'A', 'A'),
			begins: addToken(`total from ${start} id${totalSlot}`, undefined, 'QZ', 'QZ'),
			returns: functions.slice(0, TOTALED.length).map(name => addToken(`return ${op} ${name}`, 'return', 'S', 'O')),
		};
	});
	const totaledFirst = TOTALED.map(slot => addToken(`was id${slot}`, `id${slot}`, 'O', 'O'));
	const totaledCalls = functions.slice(0, TOTALED.length).map(name => addToken(`was call${name}`, `closed call${name}`, 'O', 'O'));
	const lessOnes = TOTALED.map(slot => addToken(`less id${slot}`, '-! int1', 'O', 'QZ'));
	addToken('return number', 'return', '', '');
	addToken('return again', undefined, 'O', 'O');
	const silentPairs: [parts: string[], to: string][] = [];
	const isToken = (name: string): boolean => tokens.has(name) || added.has(name);
	const simpleValues = ['id', 'right id', 'int', 'right int'].flatMap((word, index) => range(index < 2 ? SLOTS : 10).map(number => `${word}${number}`)).filter(name => isToken(name));
	const firstCalls = closedCalls.slice(0, 2);
	const statements = ['return', 'closed print(', ...namesLike(/^set\d+$/)].filter(name => isToken(name));
	const joinPrefix = (prefix: string[], value: string): void => {
		const name = `${prefix.join(' ')} with ${value}`;
		addToken(name, undefined, '', '');
		silentPairs.push([[...prefix, value], name]);
	};
	for (const value of simpleValues) {
		for (const call of firstCalls) {
			joinPrefix([call], value);
		}
		if (value.startsWith('right')) {
			continue;
		}

		for (const statement of statements) {
			joinPrefix([statement], value);
		}
		for (const statement of statements.slice(0, 2)) {
			for (const call of firstCalls) {
				joinPrefix([statement, call], value);
			}
		}
	}
	const joinedDefines = functions.map(name => slots.map((slot) => {
		const joined = addToken(`define${name} with id${slot}`, undefined, '', '');
		silentPairs.push([[`define${name}`, `param0 ${name} id${slot}`, 'param)'], joined]);
		return joined;
	}));
	/** What a call returned goes straight to a value that waited on the stack for it. */
	const heldOps = binary.filter(op => !(op in COMPARE)).map((op) => {
		const name = addToken(`held ${op} result`, undefined, '', '');
		silentPairs.push([['unhold', 'take result', `${op} from`], name]);
		return { op, name };
	});
	/** The tokens that do the same as this one, because they are joined from it and others that do nothing. */
	const joinedTo = (name: string): string[] => [...(inIndex.has(name) ? [inIndex.get(name)!] : []), ...silentPairs.filter(([parts, to]) => parts.at(-1) === name && !/^(?:define|held)/.test(to)).map(([, to]) => to)];

	const addedGlyphs = new Map(added.keys().map(name => [name, mark(`fast ${name}`)]));
	const runnable = [...fastNames, ...added.keys()];
	const behaviour = (name: string): FastToken => tokens.get(name) ?? added.get(name)!;
	const glyphOf = (name: string): number => addedGlyphs.get(name) ?? token(name);
	const glyphsOf = (list: string[]): number[] => shared(`tokens ${list.join(',')}`, () => list.map(name => glyphOf(name)));

	/** Ends of loops, by whether the loop is off, runs from its start, or runs on its own because something interrupted that. */
	const endsAt = depths.map((depth) => {
		const list = [`endwhile${depth}`, repeatEnds[depth]!, ...loopTokens.filter(loop => loop.depth === depth && tokens.has(loop.name)).map(({ name }) => name), ...loopEnds[depth]!];
		return list.map((name) => {
			return { name, off: glyphOf(name), active: mark(`active ${name}`), paused: mark(`paused ${name}`) };
		});
	});
	const ends = endsAt.flat();
	const [offAt, activeAt, pausedAt] = (['off', 'active', 'paused'] as const).map(state => endsAt.map(list => list.map(end => end[state]))) as [number[][], number[][], number[][]];
	const everyActive = activeAt.flat();
	const everyEnd = [...everyActive, ...pausedAt.flat()];
	const activate = replace('activate', ends.flatMap(({ off, active, paused }): [number, number[]][] => [[off, [active]], [paused, [active]]]));
	const pause = replace('pause', ends.map(({ active, paused }) => [active, [paused]]));
	const stopLoop = replace('stop loop', ends.flatMap(({ off, active, paused }): [number, number[]][] => [[active, [off]], [paused, [off]]]));
	/** Ends of loops that count their rounds. */
	const isCounting = ({ name }: typeof ends[number]): boolean => !/^end(?:while|repeat)/.test(name);
	const counting = ends.filter(loop => isCounting(loop)).flatMap(({ active, paused }) => [active, paused]);
	const resetRounds = replace('reset rounds', [
		...low.map((glyph): [number, number[]] => [glyph, [idleLow]]),
		...high.map((glyph): [number, number[]] => [glyph, [idleHigh]]),
	]);
	/** Loops that are not running cannot have a counter, because the loops around them would see that in place of their own. */
	const turnOff = see('turn off', [...low, ...high], [
		{ input: [counting, low, high], actions: [[2, resetRounds], [1, resetRounds], [0, stopLoop]] },
		{ input: [everyEnd], actions: [[0, stopLoop]] },
	]);

	/** Tokens that only matter to what is before or after them. Nothing stops at them. */
	const isSilent = (name: string): boolean => !name.includes(' with ') && /^(?:if\d|while\d|local|set\d+|grow id\d+|grown .*|;|closed .*|end\d|group\)|text\)|each \)|of id\d+|target,|first id\d+|for\d id\d+|param.*|return(?: .*)?|was .*|repeat\d|do\d|until\d|item (?:sum )?id\d+|set (?:item |item sum |index )id\d+)$/.test(name);
	const end = token('eof');
	/** Loops that cannot start any more, because something went wrong. */
	const deadPoints = depths.map(depth => mark(`dead point ${depth}`));
	const places = [...glyphsOf(runnable), ...pointsOff, ...everyEnd, ...roots];
	const code = [...glyphsOf(runnable.filter(name => !isSilent(name))), ...pointsOff, ...everyEnd];
	const chain = see('chain', code);
	/** Goes on with the token after this place. */
	const goOn = see('go on after', code, [{ input: [places, code], actions: [[1, chain]] }]);
	const killPoint = replace('kill point', pointsOff.map((glyph, depth) => [glyph, [deadPoints[depth]!]]));
	const killPoints = see('kill points', [...pointsOff, end], range(16, 1).toReversed().map((count): Rule => {
		return { input: [places, ...range(count).map(() => pointsOff)], actions: range(count, 1).map(index => [index, killPoint]) };
	}));
	/** Stops everything that is running, so that nothing goes on with a wrong value for long. */
	const giveUp = see('give up', [], [{
		input: [places],
		actions: [
			[0, see('fail', states, [{ input: [places, unfinished], actions: [[1, replace('fail', unfinished.map(glyph => [glyph, [isFailed]]))]] }])],
			[0, see('stop every loop', [...everyActive, end], depths.toReversed().map((depth): Rule => {
				const all = range(depth + 1, 1);
				return { input: [places, ...all.map(() => everyActive)], actions: all.toReversed().map(index => [index, turnOff]) };
			}))],
			...range(2).map((): [number, Lookup] => [0, killPoints]),
		],
	}]);

	// ---- steps ------------------------------------------------------------------------------------------------------

	// All of these run at a token, and find the cells and variables that they need after it.
	const registerOf = (name: string): string => variables[slotOf(name)]!;
	const atPlace = (name: string, lookups: Lookup[]): Lookup => once(name, () => see(name, [], [{ input: [places], actions: inOrder(lookups) }]));
	/** Works on the accumulator from a token. */
	const onAcc = (name: string, calls: Lookup[], domain = accAny): Lookup => once(name, () => see(name, accAny, [{ input: [places, domain], actions: inOrder(calls, 1) }]));
	/**
	 * What tokens do to the accumulator with a number that is part of them, by which step of the token that is. A lookup for
	 * each number would be far too many, so there is one for each step, and the token picks the rule.
	 */
	const literalSteps = range(3).map((step) => {
		return { step, lookup: see(`literal ${step}`, accAny), large: see(`literal ${step} to larger`, math.seesLarge), users: new Map<string, string[]>() };
	});
	const withLiteral = (name: string, step: number, op: string, value: number): Lookup => {
		const { lookup, users } = literalSteps[step]!;
		const key = `${op} ${value}`;
		users.set(key, [...(users.get(key) ?? []), name]);
		return lookup;
	};
	/** Gets the accumulator ready for a value. */
	const ready = see('ready', [idle], [{ input: [places, [idle]], actions: [[1, beZero]] }]);
	const readyOperand = see('ready operand', [idleOperand], [{ input: [places, [idleOperand]], actions: [[1, beZero]] }]);

	const eitherCell = [...accAny, ...operandAny];
	const everyVariable = (key: string, glyphsIn: (variable: string) => number[]): number[] => shared(`every variable ${key}`, () => [...variables, result].flatMap(variable => glyphsIn(variable)));
	/** HarfBuzz often looks for one more glyph than it needs, and without these it would do that until the end of the line. */
	const loadable = [...variables, result];
	const variableWalls = loadable.map(register => mark(`wall after ${register}`));
	const loading = math.byParts(loadable, (glyphs, part) => {
		const [input, actions] = [[eitherCell, glyphs], math.adding(part)];
		return part >= 0 && part < HUNDRED && glyphs.length === loadable.length
			? { input: [places, ...input], actions: inOrder(actions, 1) }
			: { input, actions: inOrder(actions) };
	});
	const loadUsual = [
		...loading.few,
		...words.map((word): Rule => {
			return { input: [places, eitherCell, everyVariable(word, variable => cells([variable], [word]))], actions: inOrder(math.setTo(word), 1) };
		}),
	];
	/** Loads a variable into a cell that holds zero. The rules for most values are the same for all of these. */
	const loadInto = (register: string, target: string): Lookup => once(`load ${register} to ${target}`, () => {
		const filter = [...wholeOf(target), ...wholeOf(register)];
		const seesWall = [...filter, variableWalls[loadable.indexOf(register)]!];
		return see(`load ${register} to ${target}`, filter, loadUsual, [
			{ input: [places, eitherCell, math.manyIn([register])], actions: [[1, see('load low', seesWall, loading.low)], [1, see('load high', seesWall, loading.high)]] },
			{ input: [places, eitherCell, cells([register], ['big'])], actions: [[1, math.becomeBig], [2, math.digitsTo(register, target)]] },
			{ input: [places], actions: [[0, giveUp]] },
		]);
	});
	/** For what only depends on part of a larger number, which is a lot faster than all of its digits. */
	const loadPart = (name: string, index: number, parts: [matches: (value: number) => boolean, value: number][]): (register: string) => Lookup => {
		const rules = parts.map(([matches, value]): Rule => {
			return { input: [accAny, shared(`${name} ${value}`, () => variables.flatMap(variable => digits(variable, index, matches)))], actions: inOrder(math.setTo(value)) };
		});
		return register => once(`load ${name} of ${register}`, () => see(`load ${name} of ${register}`, [...accAny, ...wholeOf(register)], [
			{ input: [places, accAny, cells([register], ['big'])], actions: [[1, see(`${name} of ${register}`, seesDigits(...allDigits(register).slice(index, index + 2)), rules)]] },
		], [{ input: [places], actions: [[0, loadInto(register, ACC!)]] }]));
	};
	const loadLast = loadPart('last digits', 0, range(HUNDRED).map(digit_ => [value => value === digit_, digit_]));
	// anything beyond what one glyph holds compares the same way to everything that does fit in one
	const loadSign = loadPart('sign', top, [[value => value < 0, ACC_FIRST!], [value => value >= 0, ACC_LAST!]]);
	const load = (register: string): Lookup[] => [ready, loadInto(register, ACC!)];
	const isByLast = (op: string, value: number): boolean => op === '%' && value > 0 && HUNDRED % value === 0;
	/** Loads the variable that an instruction starts with. */
	const loadFor = (register: string, [first, ...others_]: readonly (readonly [string, string])[]): Lookup[] => {
		if (first?.[1].startsWith('int')) {
			const [op, value] = [first[0], slotOf(first[1])];
			if (isByLast(op, value)) {
				return [ready, loadLast(register)];
			}
			if (op in COMPARE && others_.length === 0 && value < SMALL_LAST!) {
				return [ready, loadSign(register)];
			}
		}
		return load(register);
	};
	const applyOperand = (name: string, operation: Lookup): Lookup => once(`apply ${name}`, () => see(`apply ${name}`, operandAny, [
		{ input: [places, operandAny], actions: inOrder([operation, makeIdle], 1) },
	]));
	const withOperand = (name: string, register: string, operation: Lookup): Lookup => atPlace(`${name} ${register} slowly`, [readyOperand, loadInto(register, OPERAND!), applyOperand(name, operation)]);
	const byVariable = (op: string): Rule[] => {
		if (['+', '-', 'difference'].includes(op)) {
			return math.byParts(loadable, (glyphs, part) => {
				const calls = [...math.adding(op === '+' ? part : -part), ...(op === 'difference' ? [] : [math.promote])];
				return { input: [places, accSmall, glyphs], actions: inOrder(calls, 1) };
			}).few;
		}
		const [first, last] = { '*': [0, MAX_FACTOR], '//': [1, MAX_DIVISOR], '%': [1, MAX_MODULUS] }[op]!;
		return between(first!, last!).map((value): Rule => {
			const { domain, calls } = math.workWith(op, value);
			return { input: [places, cells([ACC!], domain), cells(loadable, [value])], actions: inOrder(calls, 1) };
		});
	};
	/** The usual cases for each operator, which do not need a cell for the right side. */
	const usual = new Map(['+', '-', 'difference', '*', '//', '%'].map(op => [op, byVariable(op)]));
	/** The same for a variable that is the accumulator for now, because that can be after the other one. */
	const usualAfter = new Map(usual.entries().filter(([op]) => op !== 'difference').map(([op, rules]) => [op, rules.map(({ input, actions }): Rule => {
		const [from, acc, value] = input as [GlyphSet, GlyphSet, GlyphSet];
		return { input: [from, value, acc], actions: actions.map(([position, lookup]) => [position + 1, lookup]) };
	})]));
	const applyVariable = (op: string, register: string): Lookup => once(`${op} ${register}`, () => {
		const operation = op === 'difference' ? math.difference : math.operations[op]!;
		return see(`${op} ${register}`, [...accAny, ...wholeOf(register)], usual.get(op)!, usualAfter.get(op) ?? [], [
			{ input: [places], actions: [[0, withOperand(op, register, operation)]] },
		]);
	});
	const apply = (name: string, step: number, op: string, operand: string): Lookup => (operand.startsWith('int') ? withLiteral(name, step, op, slotOf(operand)) : applyVariable(op, registerOf(operand)));

	const valued = [ACC!, OPERAND!];
	const storeTargets = [...everyVariable('whole', wholeOf), ...holes];
	const storeUsual = [...small(), ...words].map((value): Rule => {
		return { input: [cells(valued, [value]), storeTargets], actions: inOrder(math.setTo(value), 1) };
	});
	/** Sets a variable to what is in a cell. This runs at the cell. */
	const storeFrom = (register: string): Lookup => once(`set ${register}`, () => see(`set ${register}`, wholeOf(register), storeUsual, valued.map((source): Rule => {
		return { input: [cells([source], ['big']), wholeOf(register)], actions: [[1, math.becomeBig], [1, math.digitsBack(source, register)]] };
	})));
	const store = (register: string): Lookup => once(`store ${register}`, () => see(`store ${register}`, accAny, [
		{ input: [places, cells([ACC!], [...small(), ...words, 'big'])], actions: inOrder([storeFrom(register), makeIdle], 1) },
		{ input: [places], actions: [[0, giveUp]] },
	]));
	/** The accumulator stays the way it is, which is after what still waits. */
	const passEarly = (register: string): Lookup => see(`pass ${register}`, accAny, [
		{ input: [places, cells([ACC!], [...small(), ...words, 'big'])], actions: [[1, storeFrom(register)]] },
		{ input: [places], actions: [[0, giveUp]] },
	]);
	const storeOperand = (register: string): Lookup => applyOperand(`store ${register}`, storeFrom(register));

	const steps: Rule[] = [];
	const straight: string[] = [];
	const withJoined = (list: string[]): string[] => list.flatMap(name => [name, ...joinedTo(name)]).filter(name => runnable.includes(name));
	const runs = (list: string[], lookups: Lookup[]): void => {
		const known = withJoined(list);
		if (known.length > 0) {
			steps.push({ input: [glyphsOf(known)], actions: inOrder(lookups) });
			straight.push(...known);
		}
	};
	const shiftTo = (from: number[], to: number): NonNullable<Lookup['shifts']>[number] => {
		return { by: to - from[0]!, ranges: [[from[0]!, from.at(-1)!]] };
	};
	const becomes = (from: string, to: string): Lookup => {
		return { name: `${from} becomes ${to}`, shifts: [shiftTo(cells([from], small()), cell(to, SMALL_FIRST!)), shiftTo(cells([from], math.others), cell(to, math.others[0]!))] };
	};
	/** Makes a variable the accumulator, right where it is. That is a lot faster than copying it to one and back. */
	const inPlace = new Map(variables.map((register) => {
		const [toAcc, back] = [becomes(register, ACC!), becomes(ACC!, register)];
		const begin = see(`begin with ${register}`, wholeOf(register), [
			{ input: [places, cells([register], ['big'])], actions: [[1, math.digitsTo(register, ACC!)], [1, toAcc]] },
			{ input: [places, wholeOf(register)], actions: [[1, toAcc]] },
		]);
		const settle = see(`settle ${register}`, [], [
			{ input: [accSmall], actions: [[0, back]] },
			{ input: [accBig], actions: [[0, back], [0, math.digitsBack(ACC!, register)]] },
		]);
		const finish = see(`finish with ${register}`, accAny, [
			{ input: [places, [...accSmall, ...accBig]], actions: [[1, settle]] },
			{ input: [places], actions: [[0, giveUp]] },
		]);
		return [register, { toAcc, back, begin, settle, finish }];
	}));
	/** For tokens that change a variable without a cell. */
	const nearAt = new Map(variables.map(register => [register, { change: see(`change ${register}`, wholeOf(register)), rules: [] as Rule[], names: [] as string[] }]));
	/** For tokens that add a small number to a variable, which only take the accumulator if that gets too large for one glyph. */
	const additions = new Map(variables.map(register => [register, { lookup: see(`${register} + #`, wholeOf(register)), ones: new Map([1, -1].map(by => [by, [] as string[]])), rules: [] as Rule[] }]));

	// ---- decisions --------------------------------------------------------------------------------------------------

	const [yes, no] = [see('yes', code), see('no', code)];
	const decides = (isYes: boolean): Rule['actions'] => [[1, makeIdle], [0, isYes ? yes : no]];
	const falsy = cells([ACC!], ['nil', 'false']);
	const truth = see('is it true', accAny, [
		{ input: [places, falsy], actions: decides(false) },
		{ input: [places, cells([ACC!], ['lost'])], actions: [[0, giveUp]] },
		{ input: [places, accAny], actions: decides(true) },
	]);
	const isSame = (op: string): boolean => op === '==' || op === '~=';
	/** Every number that the accumulator can hold, by whether comparing it to zero that way is true. */
	const accNumbers = accAny.slice(0, accAny.indexOf(cell(ACC!, 'nil')));
	const signsThat = (op: string, isYes: boolean): number[] => accNumbers.filter(glyph => COMPARE[op]!(glyph - cell(ACC!, 0), 0) === isYes);
	const topDigits = (sign: number): number[] => digits(ACC!, top, value => (value < 0) === (sign < 0));
	const seesTop = [...accAny, ...accDigits[top]!, math.digitWall];
	/** Finds out how what is in the accumulator compares to zero, which is only up to the highest digit of a larger number. */
	const compareWords = (op: string, actionsFor: (holds: boolean) => Rule['actions']): Rule[] => (isSame(op) ? [{ input: [places, cells([ACC!], words)], actions: actionsFor(op === '~=') }] : []);
	const compareToZero = (name: string, op: string, actionsFor: (holds: boolean) => Rule['actions']): Lookup => once(name, () => see(name, accAny, [true, false].map((holds): Rule => {
		return { input: [places, signsThat(op, holds)], actions: actionsFor(holds) };
	}), [
		{ input: [places, accBig], actions: [[0, see(`${name} for larger numbers`, seesTop, [-1, 1].map((sign): Rule => {
			return { input: [places, accBig, topDigits(sign)], actions: actionsFor(COMPARE[op]!(sign, 0)) };
		}))]] },
		...compareWords(op, actionsFor),
		{ input: [places], actions: [[0, giveUp]] },
	]));
	const signOf = (op: string): Lookup => compareToZero(`is it ${op} 0`, op, decides);
	/** The value of a comparison, for when no test needs it right away. */
	const signValue = (op: string): Lookup => compareToZero(`value of ${op} 0`, op, holds => inOrder(math.setTo(String(holds)), 1));
	/** Takes a number away for a comparison. That does not matter to larger numbers, which are not in between. */
	const compareTo = (name: string, step: number, limit: number): Lookup[] => {
		if (limit > SMALL_LAST!) {
			return [once(`compare to ${limit}`, () => see(`compare to ${limit}`, math.seesLarge, [math.addToLarge(places, -limit)], [
				{ input: [places], actions: [[0, onAcc('is less', math.setTo(-1), accSmall)]] },
			]))];
		}
		return limit === 0 ? [] : [withLiteral(name, step, 'compare', limit)];
	};
	const compareVariable = (op: string, register: string): Lookup => {
		if (!isSame(op)) {
			return applyVariable('difference', register);
		}
		return once(`is it ${register}`, () => see(`is it ${register}`, [...accAny, ...wholeOf(register)], usual.get('difference')!, [
			{ input: [places], actions: [[0, withOperand('unlike', register, math.unlike)]] },
		]));
	};
	const compare = (name: string, step: number, op: string, operand: string): Lookup[] => (operand.startsWith('int') ? compareTo(name, step, slotOf(operand)) : [compareVariable(op, registerOf(operand))]);

	const countingTokens: string[] = [];
	/** Adding zero still needs a number. */
	const onVariable = (register: string): Lookup => see(`is ${register} a number`, wholeOf(register), [
		{ input: [places, cells([register], [...small(), 'big'])], actions: [] },
		{ input: [places], actions: [[0, giveUp]] },
	]);
	/** Tokens that compare the accumulator to something, which often goes straight to a decision. */
	const comparisons: { list: string[]; lookups: Lookup[]; op: string; }[] = [];
	/** What to call for each test. */
	const decisions: [list: string[], lookups: Lookup[]][] = [];
	/** Tests of items, which are not known yet when the others are. */
	const itemTests: typeof decisions = [];
	const fastInstructions = instructions.filter(({ name }) => tokens.has(name));
	const literalOf = (name: string): Value => (name.startsWith('int') ? slotOf(name) : name);
	const testsOf = new Map(variables.map((register, slot) => [register, { test: see(`test ${register}`, [...wholeOf(register), variableWalls[slot]!]), rules: [] as Rule[], names: [] as string[] }]));
	const workOn = new Map(variables.map(register => [register, { work: see(`work on ${register}`, wholeOf(register)), rules: [] as Rule[], names: [] as string[] }]));
	const isLiteral = ([, operand]: readonly [string, string]): boolean => operand.startsWith('int');
	/** Whether comparing a larger number in a variable to a small one is true. */
	const bySign = (register: string, op: string): Lookup => {
		const name = `is larger ${register} ${op[0]!} 0`;
		return once(name, () => see(name, seesDigits(allDigits(register)[top]!), [-1, 1].map((sign): Rule => {
			return { input: [places, digits(register, top, value => (value < 0) === (sign < 0))], actions: [[0, COMPARE[op]!(sign, 0) ? yes : no]] };
		})));
	};
	/** What a test with only literals finds for a small number. */
	const testNumber = (value: number, [step, next]: readonly (readonly [string, string])[]): boolean => {
		const [op, operand] = step!;
		if (next) {
			return COMPARE[next[0]]!(modulo(value, slotOf(operand)), slotOf(next[1])) as boolean;
		}
		return COMPARE[op]!(value, slotOf(operand)) as boolean;
	};
	for (const { name, first, steps: parts, target, loop, moved } of fastInstructions) {
		if (target === undefined) {
			const last = parts.at(-1);
			const calls = last ? [...parts.slice(0, -1).map((part, step) => apply(name, step, ...part)), ...compare(name, parts.length - 1, ...last), signOf(last[0])] : [truth];
			const register = registerOf(first);
			const slowly = [...loadFor(register, parts), ...calls];
			if (!parts.every(part => isLiteral(part))) {
				decisions.push([[name], slowly]);
				continue;
			}
			const { rules, names: tested } = testsOf.get(register)!;
			let [holds, fails]: [Value[], Value[]] = [[...small(), ...words.filter(word => word !== 'nil' && word !== 'false'), 'big'], ['nil', 'false']];
			if (last) {
				[holds, fails] = [true, false].map(isYes => small().filter(value => testNumber(value, parts) === isYes)) as [number[], number[]];
			}
			const from = glyphsOf([name]);
			// anything that is too large for one glyph compares to these like any other number with the same sign
			if (last && parts.length === 1 && slotOf(last[1]) <= SMALL_LAST!) {
				if (isSame(last[0])) {
					(last[0] === '==' ? fails : holds).push('big');
				} else {
					rules.push({ input: [from, cells([register], ['big'])], actions: [[0, bySign(register, last[0])]] });
				}
			}
			for (const [values, decide] of [[holds, yes], [fails, no]] as const) {
				if (values.length > 0) {
					rules.push({ input: [from, cells([register], values)], actions: [[0, decide]] });
				}
			}
			rules.push({ input: [from], actions: inOrder(slowly) });
			tested.push(name);
			continue;
		}
		const to = variables[target]!;
		const { rules, names: changing } = nearAt.get(to)!;
		if (loop !== undefined || !first.startsWith('id')) {
			rules.push({ input: [glyphsOf([name]), wholeOf(to)], actions: inOrder(math.setTo(literalOf(first)), 1) });
			changing.push(name);
			continue;
		}
		const from = registerOf(first);
		const isAddition = from === to && parts.length === 1 && /^[+-] int/.test(parts[0]!.join(' '));
		const by = isAddition ? slotOf(parts[0]![1]) * (parts[0]![0] === '+' ? 1 : -1) : 0;
		if (isAddition && Math.abs(by) < 2) {
			const { lookup, ones } = additions.get(to)!;
			if (by !== 0) {
				ones.get(by)!.push(name);
			}
			runs([name], [by === 0 ? onVariable(to) : lookup]);
			countingTokens.push(name);
			continue;
		}
		const operate = parts.map((part, step) => apply(name, step, ...part));
		const work = [...loadFor(from, parts), ...operate];
		const { toAcc, back, begin, settle, finish } = inPlace.get(to)!;
		if (moved !== undefined) {
			// the target gets the sum, and what it was before that goes to the other one
			runs([name], [...work, readyOperand, loadInto(to, OPERAND!), store(to), storeOperand(from)]);
		} else if (isAddition) {
			// far enough from the ends for all of these, because the same glyphs have to go with every token
			const { lookup, rules: usualRules } = additions.get(to)!;
			usualRules.push(
				{ input: [glyphsOf([name]), cells([to], small(SMALL_FIRST! + 10, SMALL_LAST! - 10))], actions: inOrder(math.adding(by), 1) },
				{ input: [glyphsOf([name])], actions: inOrder([begin, ...operate, finish]) },
			);
			runs([name], [lookup]);
			countingTokens.push(name);
		} else if (from === to && parts.length > 0 && parts.every(part => isLiteral(part))) {
			const { rules: workRules, names: working } = workOn.get(to)!;
			const [[op, operand], added] = parts as [typeof parts[number], typeof parts[number]?];
			const [value, more] = [slotOf(operand), added ? slotOf(added[1]) : 0];
			let { domain, calls } = math.workWith(op, value);
			if (added) {
				// a sum that comes after a product has to fit in the same glyph
				const product = math.products[value]!;
				domain = product.domain.filter(number => (number * value) + more <= ACC_LAST!);
				calls = [...product.calls, ...math.adding(more), math.promote];
			}
			workRules.push(
				{ input: [glyphsOf([name]), cells([to], domain)], actions: inOrder([toAcc, ...calls, op === '*' ? settle : back], 1) },
				{ input: [glyphsOf([name])], actions: inOrder([begin, ...operate, finish]) },
			);
			working.push(name);
			countingTokens.push(name);
		} else if (from === to && parts.length > 0 && parts.every(([, operand]) => operand !== first)) {
			runs([name], [begin, ...operate, finish]);
		} else {
			runs([name], [...work, store(to)]);
		}
	}
	for (const { test, rules, names: tested } of testsOf.values()) {
		fill(test, rules);
		decisions.push([tested, [test]]);
	}
	for (const { work, rules, names: working } of workOn.values()) {
		fill(work, rules);
		runs(working, [work]);
	}
	for (const [slot, register] of variables.entries()) {
		const { rules, names: changing } = nearAt.get(register)!;
		const eachLoops = namesLike(new RegExp(String.raw`^each\d id${slot}$`));
		rules.push({ input: [glyphsOf(eachLoops), wholeOf(register)], actions: inOrder(math.setTo(1), 1) });
		changing.push(...eachLoops);
		if (slot !== totalSlot) {
			continue;
		}

		rules.push(...totals.map(({ start, begins }): Rule => {
			return { input: [glyphsOf([begins]), wholeOf(register)], actions: inOrder(math.setTo(start), 1) };
		}));
		changing.push(...totals.map(({ begins }) => begins));
	}
	for (const { change, rules, names: changing } of nearAt.values()) {
		fill(change, rules);
		runs(changing, [change]);
	}
	decisions.push([['then', ...untilDos, ...depths.map(depth => `whiledo${depth}`)].filter(name => runnable.includes(name)), [truth]]);

	for (const [index, slot] of TOTALED.entries()) {
		const { lookup, ones } = additions.get(variables[slot]!)!;
		ones.get(-1)!.push(lessOnes[index]!);
		runs([lessOnes[index]!], [lookup]);
	}
	const { begin: beginTotal, finish: finishTotal } = inPlace.get(variables[totalSlot]!)!;
	for (const { op, joins, returned } of totals) {
		for (const [index, name] of joins.entries()) {
			runs([name], [beginTotal, apply(name, 0, op, `id${TOTALED[index]!}`), finishTotal]);
		}
		runs([returned], [applyVariable(op, variables[totalSlot]!)]);
	}
	for (const slot of slots) {
		const [name, register] = [`id${slot}`, variables[slot]!];
		runs([name, conditions[slot]!, ...namesLike(new RegExp(String.raw`^(?:if|while|until)\d ${name}$`)), stepLoads[slot]!], load(register));
		runs([`right ${name}`], [loadInto(register, ACC!)]);
		runs([`last digits ${name}`], [ready, loadLast(register)]);
		runs([`right last digits ${name}`], [loadLast(register)]);
		runs([stores[slot]!, firstStores[slot]!, earlyStores[slot]!, loopStores[slot]!, passes[slot]!], [store(register)]);
		runs([earlyPasses[slot]!], [passEarly(register)]);
	}
	const literals: [names: [string, string], value: Value][] = Array.from(namesLike(/^(?:int\d+|str\d+|true|false|nil)$/), name => [[name, `right ${name}`], literalOf(name)]);
	literals.push([['zero', 'right zero'], 0]);
	const setLiteral = [accAny, [idle]].map((cellsToSet, index) => see(index === 0 ? 'literal on the right' : 'literal', cellsToSet, literals.map(([users, value]): Rule => {
		return { input: [glyphsOf([users[1 - index]!, ...joinedTo(users[1 - index]!)]), cellsToSet], actions: inOrder(math.setTo(value), 1) };
	})));
	for (const [index, lookup] of setLiteral.entries()) {
		runs(literals.map(([users]) => users[1 - index]!), [lookup]);
	}
	runs(squares, [onAcc('squared', [math.square])]);
	for (const name of namesLike(/^\S+! (?:id|int)\d+$/)) {
		const [op, operand] = name.split('! ') as [string, string];
		if (op in COMPARE) {
			comparisons.push({ list: withJoined([name]), lookups: compare(name, 0, op, operand), op });
		} else {
			runs([name], [apply(name, 0, op, operand)]);
		}
	}
	for (const [slot, register] of variables.entries()) {
		runs([stepMinus[slot]!], [applyVariable('-', register)]);
		runs([stepPlus[slot]!], [applyVariable('+', register)]);
	}
	runs(['step negate'], [onAcc('negate', [math.negateAcc])]);
	for (const [index, { by, slot }] of stepSizes.entries()) {
		for (const overs of stepOvers) {
			const over = overs[index]!;
			runs([over], [slot === undefined ? withLiteral(over, 0, '//', Math.abs(by)) : applyVariable('//', variables[slot]!)]);
		}
		runs([stepAdds[index]!], [slot === undefined ? withLiteral(stepAdds[index]!, 0, by > 0 ? '+' : '-', Math.abs(by - 1)) : applyVariable('+', variables[slot]!)]);
	}
	runs(['step by -1'], [withLiteral('step by -1', 0, '-', 1)]);
	runs(['negation', 'until not'], [see('not', accAny, [
		{ input: [places, cells([ACC!], ['nil', 'false'])], actions: inOrder(math.setTo('true'), 1) },
		{ input: [places, cells([ACC!], ['lost'])], actions: [[0, giveUp]] },
		{ input: [places, accAny], actions: inOrder(math.setTo('false'), 1) },
	])]);
	for (const op of ['*', '//', '%']) {
		for (const [name, operand] of [[`${op}! e1`, 'int10'], [`${op}! e2`, 'int100']] as const) {
			if (tokens.has(name)) {
				runs([name], [apply(name, 0, op, operand)]);
			}
		}
	}
	const startLong = onAcc('start long', [math.clearDigits, math.becomeBig]);
	runs(['long'], [ready, startLong]);
	runs(['right long'], [startLong]);
	runs(['+ long'], [onAcc('make room to add', [math.expandSmall], cells([ACC!], [...small(), 'big'])), onAcc('only add to numbers', [math.lose], accOther)]);
	for (const place of longPlaces) {
		const addPair = see(`add digits ${place}`, seesDigits(...accDigits.slice(place, place + 2)), range(HUNDRED).slice(1).map((value): Rule => {
			return { input: [glyphsOf([longStarts[place]![value], longPairs[place]![value]].filter(name => name !== undefined)), accDigits[place]!], actions: inOrder(math.adding(value), 1) };
		}));
		runs([...longStarts[place]!, ...longPairs[place]!], [addPair, ...(place === 0 ? [onAcc('normalize', [math.normalize], accBig)] : [])]);
	}
	for (const name of namesLike(/^digit\d$/)) {
		runs([name], [apply(name, 0, '*', 'int10'), apply(name, 1, '+', `int${slotOf(name)}`)]);
	}
	for (const [register, { lookup, ones, rules }] of additions) {
		fill(lookup, ...[...ones].map(([by, list]) => (list.length > 0 ? math.count(glyphsOf(list), register, by, giveUp) : [])), rules);
	}
	const toWaiting = replace('to waiting', [...small(), ...math.others].map(value => [cell(ACC!, value), [cell(WAITING!, value)]]));
	/** Keeps the accumulator for later, and uses the next cell from here on. */
	const makeHole = replace('make hole', arrays.flatMap(index => [...wholeOf(ITEMS[index]!), idleItems[index]!].map((glyph): [number, number[]] => [glyph, [holes[index]!]])));
	const oneMore = replace('one more item', sizes.flatMap(list => list.slice(1).map((glyph, count): [number, number[]] => [list[count]!, [glyph]])));
	const waitAt = (count: number, of: GlyphSet, name: string): Lookup => see(`${name} ${count}`, accCells, [
		{ input: [places, ...range(count).map(() => [idle]), of, [idle]], actions: [[count + 1, toWaiting], [count + 2, beZero]] },
	]);
	const waiters = range(LEVELS).map(count => waitAt(count, accAny, 'wait after'));
	const keepDigits = see('keep digits', [...waitingAny, ...accAny], [
		// there is only room for the digits of one
		...levels.slice(1).map((count): Rule => {
			return { input: [places, ...range(count).map(() => waitingAny), accBig], actions: [[count + 1, math.lose]] };
		}),
		{ input: [places, accBig], actions: [[0, math.digitsBack(ACC!, WAITING!, places)]] },
	]);
	const accNotBig = cells([ACC!], [...small(), ...words, 'lost']);
	// what waited before leaves cells behind that are idle again
	const wait = see('wait', accCells, [
		...range(LEVELS).map((count): Rule => {
			return { input: [places, ...range(count).map(() => [idle]), accNotBig, [idle]], actions: [[count + 1, toWaiting], [count + 2, beZero]] };
		}),
		{ input: [places], actions: inOrder([keepDigits, ...waiters]) },
	]);
	/** Works on the accumulator with what waited last, which is right before it. */
	const applyWaiting = (name: string, operation: Lookup): Lookup => once(`${name} waiting`, () => see(`${name} waiting`, [...waitingAny, ...accAny], range(LEVELS, 1).map((count): Rule => {
		return { input: [places, ...range(count).map(() => waitingAny), accAny], actions: inOrder([operation, makeIdle], count) };
	}), [{ input: [places], actions: [[0, giveUp]] }]));
	const seesBoth = [...operandAny, ...accAny];
	const taking = math.byParts([ACC!], (glyphs, part) => {
		return { input: [places, operandAny, glyphs], actions: inOrder(math.adding(part), 1) };
	});
	const accToOperand = see('acc to operand', seesBoth, taking.few, [
		{ input: [places, operandAny, math.manyIn([ACC!])], actions: [[0, see('acc to operand low', seesBoth, taking.low)], [0, see('acc to operand high', seesBoth, taking.high)]] },
		{ input: [places, operandAny, accBig], actions: [[1, math.becomeBig], [2, math.copyFromAcc(OPERAND!)]] },
		{ input: [places, operandAny, accAny], actions: [[1, math.lose]] },
	]);
	const finishWaiting = (op: string): Lookup[] => {
		if (op in COMPARE) {
			return [isSame(op) ? applyWaiting('unlike', math.unlike) : applyWaiting('difference', math.difference)];
		}
		if (op === '//' || op === '%') {
			// the accumulator has the right side, which has to come before the left one
			return [readyOperand, accToOperand, applyWaiting('copy', math.copy), applyOperand(op, math.operations[op]!)];
		}
		return [applyWaiting(op, math.operations[op]!), ...(op === '-' ? [onAcc('negate', [math.negateAcc])] : [])];
	};
	runs([...waits, ...earlyWaits, 'arg wait'], [wait]);
	const waitingToAcc = see('waiting to acc', [...waitingAny, ...accCells], [
		{ input: [places, waitingAny, [idle]], actions: [[2, beZero], [1, math.copy], [1, makeIdle]] },
		{ input: [places], actions: [[0, giveUp]] },
	]);
	for (const slot of slots) {
		runs([lateStores[slot]!], [waitingToAcc, store(variables[slot]!)]);
	}
	for (const [index, op] of binary.entries()) {
		if (op in COMPARE) {
			comparisons.push({ list: withJoined([takes[index]!]), lookups: finishWaiting(op), op: MIRRORED[op]! });
		} else {
			runs([takes[index]!], finishWaiting(op));
		}
	}

	// ---- calls ------------------------------------------------------------------------------------------------------

	// HarfBuzz cannot go back to an earlier function, so a call leaves everything that is running and goes on from ROOT.
	/** The value that comes off the stack looks like an operand for a moment, so that nothing else on the stack is in the way. */
	const toOperand: Lookup = {
		name: 'stack to operand',
		shifts: [shiftTo(cells([STACK], small()), cell(OPERAND!, SMALL_FIRST!)), shiftTo(cells([STACK], math.others), cell(OPERAND!, math.others[0]!)), shiftTo(siteMarks, poppedSites[0]!)],
	};
	const freeCell = replace('free cell', [...operandAny, ...poppedSites].map(glyph => [glyph, [idleStack]]));
	const kept = [...small(), ...words];
	const pushable = [...variables, WAITING!];
	const pushed = math.byParts(pushable, (glyphs, part) => {
		return { input: [glyphs, operandAny], actions: inOrder(math.adding(part), 1) };
	});
	const pushUsual = [
		...pushed.few.filter(({ actions }) => actions.length > 0),
		...words.map((word): Rule => {
			return { input: [cells(pushable, [word]), operandAny], actions: inOrder(math.setTo(word), 1) };
		}),
	];
	// Each new cell takes the place of an idle one, because HarfBuzz abandons what is running if the line gets a lot longer.
	const takeIdle = replace('take idle cell', [[idleStack, []]]);
	// Calls would take longer the deeper they are if each had to find an idle cell at the far end, or got past all that calls before it left.
	const cellGroup = range(CELL_GROUP).map(() => idleStack);
	const dropCells: Lookup = { name: 'drop cells', filter: [...stackTops, idleStack], join: stackTops.map(top_ => [[top_, ...cellGroup], deepTop]) };
	const fetchCells = see('no idle cells', [...stackTops, idleStack, ...stacked, stackWall], [{ input: [stackTops, ...range(MOST_CELLS_PASSED).map(() => stacked)], actions: [[0, see('cells from far end', [...stackTops, idleStack], [{
		input: [stackTops, ...cellGroup.map(glyph => [glyph])],
		actions: [[0, dropCells], [0, replace('cells to top', [[deepTop, [deepTop, ...cellGroup]]])]],
	}])]] }]);
	const returnCells = see('many idle cells', [deepTop, idleStack, ...stacked, stackWall], [{ input: [deepTop, ...cellGroup, ...cellGroup].map(glyph => [glyph]), actions: [[0, see('cells to far end', [deepTop, farEnd], [{
		input: [[deepTop], [farEnd]],
		actions: [[1, replace('cells at far end', [[farEnd, [farEnd, ...cellGroup]]])], [0, dropCells]],
	}])]] }]);
	const openCell = replace('open cell', stackTops.map(top_ => [top_, [top_, cell(OPERAND!, 0)]]));
	const toStack: Lookup = {
		name: 'operand to stack',
		shifts: [shiftTo(cells([OPERAND!], small()), cell(STACK, SMALL_FIRST!)), shiftTo(cells([OPERAND!], math.others), cell(STACK, math.others[0]!))],
	};
	/** Copies a value to the operand after it, which is a new cell of the stack. */
	const toNewCell = (name: string, from: number[]): Lookup => {
		const filter = [...from, ...operandAny];
		return see(`${name} to new cell`, filter, pushUsual, [{
			input: [math.manyIn(pushable)],
			actions: [[0, see('push low', filter, pushed.low)], [0, see('push high', filter, pushed.high)]],
		}]);
	};
	/** Puts a value on the stack, unless it does not fit. */
	const push = (name: string, from: number[], fits: number[]): Lookup => see(name, [...from, ...stackTops, idleStack], [
		{ input: [places, fits, stackTops, [idleStack]], actions: [[3, takeIdle], [2, openCell], [1, toNewCell(name, from)], [3, toStack]] },
		{ input: [places], actions: [[0, giveUp]] },
	]);
	const pop = see('pop', stacked, [{ input: [places, stacked], actions: [[1, toOperand]] }]);
	const takers = [...everyVariable('whole', wholeOf), ...accAny, ...ITEMS.flatMap(name => wholeOf(name))];
	const givers = [OPERAND!, WAITING!];
	const taken = math.byParts(givers, (glyphs, part) => {
		return { input: [takers, glyphs], actions: inOrder(part >= 0 && part < HUNDRED ? [math.clear, ...math.adding(part)] : math.adding(part)) };
	});
	const takeUsual = [...taken.few, ...words.map((word): Rule => {
		return { input: [takers, cells(givers, [word])], actions: inOrder(math.setTo(word)) };
	})];
	/** Copies the next one of these values to a register that it starts at. There has to be a wall or another value after it. */
	const takeNext = (name: string, filter: GlyphSet): Lookup => see(`take ${name}`, filter, takeUsual, [{
		input: [takers, math.manyIn(givers)],
		actions: [[0, math.clear], [0, see('take low', filter, taken.low)], [0, see('take high', filter, taken.high)]],
	}]);
	const takeOperand = (to: GlyphSet, name: string): Lookup => takeNext(name, [...to, ...operandAny, ...stacked, stackWall]);
	const takeInto = (to: GlyphSet, name: string, after: Lookup[]): Lookup => see(`put back ${name}`, [...to, ...operandAny], [
		{ input: [places, to, operandAny], actions: [[1, takeOperand(to, name)], [2, freeCell], ...inOrder(after, 1)] },
		{ input: [places], actions: [[0, giveUp]] },
	]);
	for (const slot of slots) {
		const register = variables[slot]!;
		runs(saves.map(names => names[slot]!), [push(`save ${register}`, wholeOf(register), cells([register], kept))]);
		const both = see(`put back ${register} here`, [...wholeOf(register), ...operandAny], [
			{ input: [wholeOf(register), operandAny], actions: [[0, takeOperand(wholeOf(register), register)], [1, freeCell]] },
		]);
		runs(restores.map(names => names[slot]!), [see(`put back ${register}`, [...wholeOf(register), ...stacked], [
			{ input: [places, wholeOf(register), stacked], actions: [[2, toOperand], [1, both]] },
		])]);
	}
	const waitingToCell = toNewCell('hold', waitingAny);
	const unhold = [pop, ready, takeInto(accAny, 'acc', [toWaiting])];
	runs(['unhold'], unhold);
	for (const { op, name } of heldOps) {
		const directly = [pop, ready, takeInto(accAny, 'acc', []), applyVariable(op, result)];
		if (op === '*') {
			// a larger number times a small one is a lot faster than the other way around
			runs([name], [see('held * result', wholeOf(result), [
				{ input: [places, cells([result], small())], actions: inOrder(directly) },
				{ input: [places], actions: inOrder([...unhold, ...load(result), ...finishWaiting(op)]) },
			])]);
		} else {
			runs([name], directly);
		}
	}
	runs(['arg from'], [applyWaiting('copy', math.copy)]);
	runs(['take result'], load(result));
	runs(['unused value', 'no arguments'], [onAcc('forget', [makeIdle])]);

	// ---- arrays -----------------------------------------------------------------------------------------------------

	const itemsAny = arrays.map(index => [...wholeOf(ITEMS[index]!), idleItems[index]!]);
	const fullItems = arrays.map(index => cells([ITEMS[index]!], kept));
	const hasTable = arrays.map(index => cells(variables, [TABLES[index]!]));
	const shiftOne = (from: number, to: number): NonNullable<Lookup['shifts']>[number] => shiftTo([from], to);
	/** An item that is about to be read looks like an operand for a moment, because the other items are in the way otherwise. */
	const [choose, unchoose] = [false, true].map(isBack => arrays.map((index): Lookup => {
		const item = ITEMS[index]!;
		const [from, to] = isBack ? [OPERAND!, item] : [item, OPERAND!];
		const missing: [number, number] = [idleItems[index]!, cell(OPERAND!, 'nil')];
		return {
			name: `${isBack ? 'put back' : 'choose'} ${item}`,
			shifts: [shiftOne(missing[isBack ? 1 : 0]!, missing[isBack ? 0 : 1]!), shiftTo(cells([from], small()), cell(to, SMALL_FIRST!)), shiftTo(cells([from], math.others), cell(to, math.others[0]!))],
		};
	})) as [Lookup[], Lookup[]];
	/** The glyphs from a variable to an item, for every item of every array: what is in front of the array, and how many items there are before it. */
	const everyItem = arrays.flatMap(index => range(ARRAY_SIZE, 1).map((position) => {
		return { index, position, before: [hasTable[index]!, ...arrays.slice(0, index).flatMap(other => range(ARRAY_SIZE).map(() => itemsAny[other]!))] };
	}));
	const takeItem = arrays.map(index => takeNext(ITEMS[index]!, [...accAny, ...operandAny, arrayWalls[index]!]));
	const readRules = everyItem.map(({ index, position, before }): Rule => {
		const input = [cells([ACC!], [position]), ...before, ...range(position).map(() => itemsAny[index]!)];
		return { input, actions: [[input.length - 1, choose[index]!], [0, takeItem[index]!], [input.length - 1, unchoose[index]!]] };
	});
	/** Rules for one array do not care which items of another are in use, so they pack better apart. */
	const perArray = (ruleFor: (item: typeof everyItem[number]) => Rule[]): Rule[][] => arrays.map(array => everyItem.filter(({ index }) => index === array).flatMap(item => ruleFor(item)));
	const orLoseAcc: Rule = { input: [accAny], actions: [[0, math.lose]] };
	const readFrom = (register: string): Lookup[] => [onAcc(`read ${register}`, [see(`item of ${register}`, [...wholeOf(register), ...itemsAny.flat()], readRules, [orLoseAcc])])];
	/** Makes room for a value at the item that waits, which can be right after the last one. */
	const holeRules = perArray(({ index, position, before }): Rule[] => {
		const start = [cells([WAITING!], [position]), ...before.flatMap((glyphs, at_) => (at_ > 0 && (at_ - 1) % ARRAY_SIZE === 0 ? [sizes[Math.floor((at_ - 1) / ARRAY_SIZE)]!, glyphs] : [glyphs])), sizes[index]!];
		const full = (count: number): GlyphSet[] => range(count).map(() => fullItems[index]!);
		const at_ = start.length + position - 1;
		return [
			{ input: [...start, ...full(position)], actions: [[at_, makeHole]] },
			{ input: [...start, ...full(position - 1), [idleItems[index]!]], actions: [[at_, makeHole], [start.length - 1, oneMore]] },
		];
	});
	const holeAt = (register: string): Lookup => see(`room in ${register}`, [...wholeOf(register), ...sizes.flat(), ...itemsAny.flat()], ...holeRules, [{ input: [waitingAny], actions: [[0, math.lose]] }]);
	const fillHole = see('fill hole', holes, storeUsual);
	/** Arrays end at the first nil, which this leaves to the machine. */
	const storable = cells([ACC!], kept.filter(value => value !== 'nil'));
	const fillWaiting = see('write item', [...waitingAny, ...accAny], [
		{ input: [places, cells([WAITING!], small()), storable], actions: [[2, fillHole], [2, makeIdle], [1, makeIdle]] },
		{ input: [places], actions: [[0, giveUp]] },
	]);
	const writeTo = (register: string): Lookup[] => [
		see(`write ${register}`, [...waitingAny, ...accAny], [{ input: [places, waitingAny, storable], actions: [[1, holeAt(register)]] }]),
		fillWaiting,
	];
	const append = arrays.map(index => see(`append to ${ITEMS[index]!}`, [...accAny, ...sizes[index]!, idleItems[index]!, arrayWalls[index]!], [
		{ input: [places, storable, sizes[index]!, [idleItems[index]!]], actions: [[3, makeHole], [2, oneMore], [1, fillHole], [1, makeIdle]] },
		{ input: [places], actions: [[0, giveUp]] },
	]));
	/** Runs something for the array that is in a variable. */
	const withArray = (name: string, register: string, lookups: Lookup[]): Lookup => see(`${name} ${register}`, wholeOf(register), [
		...arrays.map((index): Rule => {
			return { input: [places, cells([register], [TABLES[index]!])], actions: [[0, lookups[index]!]] };
		}),
		{ input: [places], actions: [[0, giveUp]] },
	]);
	const loadSize = arrays.map(index => see(`size of ${ITEMS[index]!}`, [...accAny, ...sizes[index]!, idleItems[index]!, arrayWalls[index]!], sizes[index]!.map((glyph, count): Rule => {
		return { input: [places, accAny, [glyph]], actions: inOrder(math.setTo(count), 1) };
	})));
	const literalAt = (value: Value): Lookup => see(`acc = ${value}`, [idle], [{ input: [places, [idle]], actions: inOrder(math.setTo(value), 1) }]);
	const toIdleItem = replace('idle item', itemsAny.flatMap((all, index) => all.map((glyph): [number, number[]] => [glyph, [idleItems[index]!]])));
	const emptyArray = arrays.map((index) => {
		const emptyItems = see(`empty ${ITEMS[index]!}`, [...itemsAny[index]!, arrayWalls[index]!], [{
			input: [places, ...range(ARRAY_SIZE).map(() => itemsAny[index]!)],
			actions: range(ARRAY_SIZE, 1).map(position => [position, toIdleItem]),
		}]);
		const sizesHere = [unusedSizes[index]!, ...sizes[index]!];
		return see(`new text in ${ITEMS[index]!}`, sizesHere, [{ input: [places, sizesHere], actions: [[1, replace(`no items in ${ITEMS[index]!}`, sizesHere.map(glyph => [glyph, [sizes[index]![0]!]]))], [0, emptyItems]] }]);
	});
	for (const index of arrays) {
		runs([textStarts[index]!], [emptyArray[index]!]);
		runs([textLasts[index]!], [append[index]!, literalAt(TABLES[index]!)]);
		runs([starts[index]!], [see(`start ${ITEMS[index]!}`, [unusedSizes[index]!, arrayWalls[index]!], [
			{ input: [places, [unusedSizes[index]!]], actions: [[1, become(`size of ${ITEMS[index]!} is 0`, unusedSizes[index]!, sizes[index]![0]!)]] },
			{ input: [places], actions: [[0, giveUp]] },
		])]);
		runs([appends[index]!], [append[index]!]);
		runs([lasts[index]!], [append[index]!, literalAt(TABLES[index]!)]);
		runs([empties[index]!], [literalAt(TABLES[index]!)]);
	}
	for (const slot of slots) {
		const register = variables[slot]!;
		const length = withArray('length of', register, loadSize);
		runs([reads[slot]!, plainReads[slot]!], readFrom(register));
		runs([writes[slot]!], writeTo(register));
		runs([insertions[slot]!, addedParts[slot]!, addedLast[slot]!], [withArray('insert into', register, append)]);
		runs([restarts[slot]!], [withArray('empty', register, emptyArray)]);
		runs([lengths[slot]!], [ready, length]);
		runs([`right ${lengths[slot]!}`], [length]);
		runs([eachLengths[slot]!], [ready, length]);
	}
	runs([...indexWaits, ...plainIndexWaits], [wait]);
	// The first of two items goes to the room after all of them, the second one to its place, and then the first one after that.
	const swapHere = arrays.map((index) => {
		const [item, spare] = [ITEMS[index]!, [spares[index]!]];
		const keepFirst = see(`keep ${item}`, spare, [...small(), ...words].map((value): Rule => {
			return { input: [cells(ITEMS, [value]), spares], actions: inOrder(math.setTo(value), 1) };
		}));
		const free = replace('free spare', waitingAny.map(glyph => [glyph, spare]));
		return see(`swap in ${item}`, itemsAny[index]!, [{ input: [fullItems[index]!, fullItems[index]!], actions: [
			[0, keepFirst],
			[1, choose![index]!],
			[0, takeNext('second item', [...wholeOf(item), ...operandAny, arrayWalls[index]!])],
			[1, unchoose![index]!],
			[1, takeNext('first item', [...waitingAny, arrayWalls[index]!])],
			[1, see(`free spare of ${item}`, waitingAny, [{ input: [wholeOf(item), waitingAny], actions: [[1, free]] }])],
		] }]);
	});
	const swapRules = [0, -1].map(from => perArray(({ index, position, before }): Rule[] => {
		if (position === ARRAY_SIZE) {
			return [];
		}
		const input = [cells([ACC!], [position - from]), ...before, ...range(position + 1).map(() => fullItems[index]!)];
		return [{ input, actions: [[input.length - 2, swapHere[index]!]] }];
	}));
	const seesArray = (register: string): number[] => [...wholeOf(register), ...itemsAny.flat()];
	const doneWithIndex = see('done with index', accAny, [{ input: [places, accSmall], actions: [[1, makeIdle]] }, { input: [places], actions: [[0, giveUp]] }]);

	const [functionEnd, defines] = [glyphsOf(['endfunction']), glyphsOf([...namesLike(/^define/), ...joinedDefines.flat()])];
	const pauseHere = see('pause loops', [...everyActive, ...functionEnd, end], [4, 3, 2, 1].map((count): Rule => {
		return { input: [places, ...range(count).map(() => everyActive)], actions: range(count).map(index => [index + 1, pause]) };
	}));
	const openSite = sites.map(site => replace(`open cell for site ${site}`, stackTops.map(top_ => [top_, [top_, siteMarks[site]!]])));
	const jumpRules = functions.flatMap((name, index) => sites.map((site): Rule => {
		return {
			input: [glyphsOf([jumpsTo[index]![site]!]), unfinished, stackTops, [idleStack]],
			actions: [[3, takeIdle], [2, openSite[site]!], [1, setState(`call ${name}`, toCall[index]!)], [2, fetchCells]],
		};
	}));
	const holdingRules = functions.flatMap((name, index) => sites.map((site): Rule => {
		return {
			input: [glyphsOf([holdingJumps[index]![site]!]), cells([WAITING!], kept), unfinished, stackTops, [idleStack], [idleStack]],
			actions: [
				[5, takeIdle],
				[4, takeIdle],
				[3, openCell],
				...inOrder([waitingToCell, makeIdle], 1),
				[4, toStack],
				[3, openSite[site]!],
				[2, setState(`call ${name}`, toCall[index]!)],
				[3, fetchCells],
			],
		};
	}));
	const [plainJumps, allHolding] = [glyphsOf(jumpsTo.flat()), glyphsOf(holdingJumps.flat())];
	const jump = see('call', [...unfinished, ...stackTops, idleStack], jumpRules, [{ input: [plainJumps], actions: [[0, giveUp]] }]);
	const jumpHolding = see('call while something waits', [...waitingAny, ...unfinished, ...stackTops, idleStack], holdingRules, [{ input: [allHolding], actions: [[0, giveUp]] }]);
	const readSite = see('read site', [...unfinished, ...stackTops, ...poppedSites, ...stacked, stackWall], sites.map((site): Rule => {
		return { input: [unfinished, stackTops, [poppedSites[site]!]], actions: [[2, freeCell], [0, setState(`return ${site}`, toReturn[site]!)], [1, returnCells]] };
	}));
	const leaveFunction = see('leave function', [...unfinished, ...stacked], [{ input: [places, unfinished, stacked], actions: [[2, toOperand], [1, readSite]] }]);
	const everyLoop = [...everyActive, ...pausedAt.flat()];
	const leaveLoops = see('leave loops of function', [...everyLoop, ...functionEnd], [4, 3, 2, 1].map((count): Rule => {
		return { input: [places, ...range(count).map(() => everyLoop)], actions: range(count, 1).toReversed().map(index => [index, turnOff]) };
	}));
	const noResult = see('no result', wholeOf(result), [{ input: [places, wholeOf(result)], actions: inOrder(math.setTo('nil'), 1) }]);
	runs(['pause loops'], [pauseHere]);
	runs(['leave loops'], [leaveLoops]);
	const itemInstructions = items.filter(item => tokens.has(item.name));
	for (const { name, array, index, from, op } of itemInstructions) {
		const [register, position] = [variables[array]!, variables[index]!];
		if (op === undefined) {
			runs([name], [...load(position), onAcc(`swap ${register} ${from}`, [see(`swap in ${register} ${from}`, seesArray(register), ...swapRules[from === 0 ? 0 : 1]!, [orLoseAcc])]), doneWithIndex]);
		} else {
			const [first, second] = [from, from + 1].map((by, step) => (by === 0 ? [] : [withLiteral(name, step, '+', by)]));
			itemTests.push([[name], [
				...load(position),
				...first!,
				...readFrom(register),
				wait,
				loadInto(position, ACC!),
				...second!,
				...readFrom(register),
				applyWaiting('difference', math.difference),
				signOf(MIRRORED[op]!),
			]]);
		}
	}
	const callRules: Rule[] = [
		{ input: [glyphsOf(['yield'])], actions: [[0, see('yield', unfinished, [{ input: [glyphsOf(['yield']), unfinished], actions: [[1, setState('yielded', toYield)], [0, become('go on from here', glyphOf('yield'), yielding)]] }])]] },
		{ input: [defines], actions: [[0, see('skip function', functionEnd, [{ input: [defines, functionEnd], actions: [[1, goOn]] }])]] },
		{ input: [plainJumps], actions: [[0, jump]] },
		{ input: [allHolding], actions: [[0, jumpHolding]] },
		{ input: [glyphsOf(tailJumps)], actions: inOrder([see('call again', unfinished, functions.map((name, index): Rule => {
			return { input: [glyphsOf([tailJumps[index]!]), unfinished], actions: [[1, setState(`call ${name}`, toCall[index]!)]] };
		}))]) },
		{ input: [glyphsOf(['give'])], actions: inOrder([store(result), leaveFunction]) },
		{ input: [functionEnd], actions: inOrder([noResult, leaveFunction]) },
		{ input: [glyphsOf(['leave'])], actions: inOrder([noResult, leaveLoops, leaveFunction]) },
	];

	// ---- output -----------------------------------------------------------------------------------------------------

	/** Each printed value takes one or more of these, and the last one of them has the newline after it. */
	const blank = mark('blank');
	const blanks = [blank];
	/** Two digits each. Only the first ones of a number go without a zero in front, and only the last ones have a newline. */
	const [leading, padded, closing] = ['first', 'middle', 'last'].map(name => range(HUNDRED).map(value => mark(`printed ${name} ${value}`))) as [number[], number[], number[]];
	const printedSmall = between(SMALL_FIRST!, HUNDRED - 1).map(value => mark(`printed ${value}`));
	const printedZero = printedSmall[-SMALL_FIRST!]!;
	const printable = words.filter(word => !TABLES.includes(word));
	const printedWords = new Map(printable.map(word => [word, mark(`printed ${word}`)]));
	const [tab, noNewline, minusSign, onlyNewline] = ['tab', 'without newline', 'minus', 'nothing'].map(name => mark(`printed ${name}`)) as [number, number, number, number];
	const outputs = [...printedSmall, ...printedWords.values(), tab, noNewline, minusSign, onlyNewline, ...leading, ...padded, ...closing];
	const printMore = (by: number): Lookup => once(`print more ${by}`, () => {
		const kinds = by > 0 ? [printedSmall, leading, padded, closing] : [printedSmall];
		return { name: `print more ${by}`, shifts: [{ by, ranges: kinds.map(all => (by > 0 ? [all[0]!, all.at(-1)! - by] : [all[0]! - by, all.at(-1)!])) }] };
	});
	const writing = (zero: number, value: number): Lookup[] => {
		const size = Math.abs(value);
		const parts = [size % 10, (size % HUNDRED) - (size % 10), size - (size % HUNDRED)].filter(part => part > 0);
		return [once(`print ${zero}`, () => become('print zero', blank, zero)), ...parts.map(part => printMore(Math.sign(value) * part))];
	};
	const writeWord = (word: string): Lookup => once(`print ${word}`, () => become(`print ${word}`, blank, printedWords.get(word)!));
	const writeTab = become('print tab', blank, tab);
	const large = small(HUNDRED);
	const writeHundreds = see('print hundreds', blanks, range(9, 1).map((value): Rule => {
		return { input: [cells([ACC!], large.filter(number => Math.floor(number / HUNDRED) === value)), blanks], actions: inOrder(writing(leading[0]!, value), 1) };
	}));
	const writeLast = see('print the rest', blanks, range(HUNDRED).map((value): Rule => {
		return { input: [cells([ACC!], large.filter(number => number % HUNDRED === value)), blanks], actions: inOrder(writing(closing[0]!, value), 1) };
	}));
	/** Prints from the accumulator, with a tab after it if there is more to come. */
	const [write, writeAndTab] = [false, true].map((hasTab) => {
		const suffix = (position: number): Rule['actions'] => (hasTab ? [[position, writeTab]] : []);
		const room = hasTab ? [blanks, blanks] : [blanks];
		return see(hasTab ? 'print and tab' : 'print', blanks, [
			...between(SMALL_FIRST!, HUNDRED - 1).map((value): Rule => {
				return { input: [cells([ACC!], [value]), ...room], actions: [...suffix(2), ...inOrder(writing(printedZero, value), 1)] };
			}),
			...printable.map((word): Rule => {
				return { input: [cells([ACC!], [word]), ...room], actions: [...suffix(2), [1, writeWord(word)]] };
			}),
			{ input: [cells([ACC!], large), ...room, blanks], actions: [...suffix(3), [0, writeHundreds], [0, writeLast]] },
		]);
	}) as [Lookup, Lookup];
	const writeDigit = [leading, padded, closing].map((glyphs, index) => see(`print digit ${index}`, blanks, range(HUNDRED).map((value): Rule => {
		return { input: [shared(`acc digits of ${value}`, () => digitPlaces.map(place => digit(ACC!, place, value))), blanks], actions: inOrder(writing(glyphs[0]!, value), 1) };
	}))) as [Lookup, Lookup, Lookup];
	const canPrint = cells([ACC!], [...small(), ...printable]);
	const writeLarge = see('print larger', seesDigits(...accDigits));
	const writeAny = see('print anything', [], [{ input: [accBig], actions: [[0, writeLarge]] }, { input: [canPrint], actions: [[0, write]] }]);
	const writeMinus = see('print minus', blanks, [{ input: [accBig, blanks], actions: [[1, become('print minus', blank, minusSign)]] }]);
	fill(writeLarge, [
		{ input: [accBig, ...accDigits.slice(0, -1), topDigits(-1)], actions: inOrder([writeMinus, math.negateDigits, math.normalize, writeAny]) },
		...digitPlaces.slice(1).toReversed().map((first): Rule => {
			return {
				input: [accBig, ...accDigits.slice(0, first), digits(ACC!, first, value => value > 0), ...digitPlaces.slice(first + 1).map(index => [digit(ACC!, index, 0)])],
				actions: [[first + 1, writeDigit[0]], ...digitPlaces.slice(1, first).toReversed().map((index): [number, Lookup] => [index + 1, writeDigit[1]]), [1, writeDigit[2]]],
			};
		}),
	]);
	const tabAfter = see('tab after larger', blanks, [{ input: [places, blanks], actions: [[1, writeTab]] }]);
	const [print, printAndTab] = [false, true].map(hasTab => see(hasTab ? 'write and tab' : 'write', accAny, [
		{ input: [places, canPrint], actions: inOrder([hasTab ? writeAndTab : write, makeIdle], 1) },
		{ input: [places, accBig], actions: [...inOrder([writeLarge, makeIdle], 1), ...(hasTab ? inOrder([tabAfter]) : [])] },
		{ input: [places], actions: [[0, giveUp]] },
	])) as [Lookup, Lookup];
	runs(['print)'], [print]);
	runs(['print,'], [printAndTab]);
	const writeNoNewline = become('print no newline', blank, noNewline);
	const endPiece = see('no newline after', blanks, [{ input: [places, blanks], actions: [[1, writeNoNewline]] }]);
	runs(['join,', 'piece,', 'write)'], [print, endPiece]);
	runs(['print nothing'], [see('print nothing', blanks, [{ input: [places, blanks], actions: [[1, become('print only a newline', blank, onlyNewline)]] }, { input: [places], actions: [[0, giveUp]] }])]);
	/** Only strings and numbers can be joined. */
	runs(['is text'], [see('is text', accAny, [
		{ input: [places, cells([ACC!], words.filter(word => !strings.includes(word)))], actions: [[0, giveUp]] },
	])]);
	/** Prints all parts of a text but the last one, which goes to the accumulator because the next token decides what comes after it. */
	const printParts = arrays.map(index => see(`spell ${ITEMS[index]!}`, [...accAny, ...sizes[index]!, ...itemsAny[index]!], range(ARRAY_SIZE, 1).map((size): Rule => {
		return {
			input: [places, accAny, [sizes[index]![size]!], ...range(size).map(() => fullItems[index]!)],
			actions: range(size, 3).flatMap((position): Rule['actions'] => [
				...(position > 3 ? inOrder([print, endPiece, ready]) : []),
				[position, choose[index]!],
				[1, takeItem[index]!],
				[position, unchoose[index]!],
			]),
		};
	})));
	for (const slot of slots) {
		const spellHere = [ready, withArray('spell', variables[slot]!, printParts)];
		runs([texts[slot]!], spellHere);
		runs(printedTexts.filter(name => slotOf(name) === slot), [...spellHere, print]);
	}
	for (const name of namesLike(/^print id/)) {
		runs([name], [...load(registerOf(name)), print]);
	}
	const printedLiterals = namesLike(/^(?:print|write) str/);
	runs(printedLiterals, [see('print text', blanks, printedLiterals.map((name): Rule => {
		const written = writeWord(`str${slotOf(name)}`);
		if (name.startsWith('print')) {
			return { input: [glyphsOf([name]), blanks], actions: [[1, written]] };
		}
		return { input: [glyphsOf([name]), blanks, blanks], actions: [[2, writeNoNewline], [1, written]] };
	}), [{ input: [glyphsOf(printedLiterals)], actions: [[0, giveUp]] }])]);
	for (const { lookup, large, users } of literalSteps) {
		const groups = [...users].map(([key, list]) => {
			const [op, value] = key.split(' ') as [string, string];
			return { op, value: Number(value), from: glyphsOf(list.flatMap(name => [name, ...joinedTo(name)]).filter(name => runnable.includes(name))) };
		});
		const isSum = (op: string): boolean => ['+', '-', 'compare'].includes(op);
		const signed = ({ op, value }: { op: string; value: number; }): number => (op === '+' ? value : -value);
		fill(lookup, groups.flatMap(({ op, value, from }): Rule[] => {
			if (!isSum(op)) {
				return math.workOn(from, op, value);
			}
			return [
				{ input: [from, accSmall], actions: inOrder([...math.adding(signed({ op, value })), ...(op === 'compare' ? [] : [math.promote])], 1) },
				{ input: [from, accBig], actions: [[0, large]] },
				...(op === 'compare' ? [] : [{ input: [from, accOther], actions: inOrder([math.lose], 1) }]),
			];
		}));
		fill(large, groups.filter(({ op }) => isSum(op)).map(({ op, value, from }) => math.addToLarge(from, signed({ op, value }))));
	}
	const exec = see('run token', [], steps);

	// ---- blocks -----------------------------------------------------------------------------------------------------

	const deciding = glyphsOf([...decisions, ...itemTests].flatMap(([list]) => list));
	const branchesAt = depths.map(depth => [`branch${depth}`, thenBranches[depth]!].filter(name => runnable.includes(name)));
	const exitsAt = depths.map(depth => [`exit${depth}`, whileExits[depth]!, untilExits[depth]!].filter(name => runnable.includes(name)));
	const branchGlyphs = glyphsOf([...branchesAt.flat(), ...exitsAt.flat()]);
	const alternativesAt = depths.map(depth => namesLike(new RegExp(String.raw`^(?:else|elif|elseif)${depth}(?: id\d+)?$`)));
	const skipToEnd = depths.map((depth) => {
		const last = glyphsOf([`end${depth}`]);
		return see(`skip to end ${depth}`, last, [{ input: [glyphsOf(alternativesAt[depth]!), last], actions: [[1, goOn]] }]);
	});
	const skipBranch = depths.map((depth) => {
		const next = glyphsOf([...alternativesAt[depth]!, `end${depth}`]);
		return see(`skip branch ${depth}`, next, [{ input: [branchGlyphs, next], actions: [[1, goOn]] }]);
	});
	/** Leaves a loop from inside its body. If the loop runs from its start then that goes on, and otherwise this does. */
	const leaveTo = (name: string, from: GlyphSet, depthsToLeave: number[]): Lookup => {
		const [active, paused] = [activeAt, pausedAt].map(list => depthsToLeave.flatMap(depth => list[depth]!)) as [number[], number[]];
		return see(name, [...active, ...paused, end], [
			{ input: [from, active], actions: [[1, turnOff]] },
			{ input: [from, paused], actions: [[1, turnOff], [1, goOn]] },
		]);
	};
	const leaveLoop = depths.map(depth => leaveTo(`leave loop ${depth}`, branchGlyphs, [depth]));
	fill(yes, [{ input: [deciding, branchGlyphs, code], actions: [[2, chain]] }]);
	fill(no, depths.flatMap(depth => [
		{ input: [deciding, glyphsOf(branchesAt[depth]!)], actions: [[1, skipBranch[depth]!]] },
		{ input: [deciding, glyphsOf(exitsAt[depth]!)], actions: [[1, leaveLoop[depth]!]] },
	]));

	/** `and` and `or` skip their right side once the left side has decided. */
	const skipOperands = levels.flatMap(level => ['and', 'or'].map((op) => {
		const index = logic.indexOf(op);
		const [push, pop] = [glyphsOf([pushes[level]![index]!]), glyphsOf([pops[level]![index]!])];
		const skip = see(`skip ${op} ${level}`, pop, [{ input: [push, pop], actions: [[1, goOn]] }]);
		const [skipping, going]: [Rule, Rule] = [
			{ input: [push, op === 'and' ? falsy : accAny], actions: [[0, skip]] },
			{ input: [push, op === 'and' ? accAny : falsy], actions: [[1, makeIdle], [0, goOn]] },
		];
		return { push, pop, rules: [{ input: [push, cells([ACC!], ['lost'])], actions: [[0, giveUp]] } satisfies Rule, ...(op === 'and' ? [skipping, going] : [going, skipping])] };
	}));
	const decideOperand = see('and or', accAny, skipOperands.flatMap(({ rules }) => rules));
	const everyPop = skipOperands.flatMap(({ pop }) => pop);
	const thens = glyphsOf(['then']);
	/** Most comparisons do not need a value, because what comes after them only wants to know where to go. */
	const comparisonRules = Map.groupBy(comparisons, ({ op, lookups }) => [op, ...lookups.map(({ name }) => name)].join(',')).values()
		.flatMap((group): Rule[] => {
			const [{ op, lookups }] = group as [typeof comparisons[number]];
			const input = [glyphsOf(group.flatMap(({ list }) => list))];
			const compared = inOrder(lookups);
			return [
				...logic.map((word, index): Rule => {
					const goesOn = word === 'and';
					const decide = compareToZero(`is it ${op} 0 ${word}`, op, (holds) => {
						if (holds === goesOn) {
							return [[1, makeIdle], [0, goOn]];
						}
						return [...inOrder(math.setTo(String(holds)), 1), [0, decideOperand]];
					});
					return { input: [...input, glyphsOf(levels.map(level => pushes[level]![index]!))], actions: [...compared, [1, decide]] };
				}),
				...range(3).map((count): Rule => {
					return { input: [...input, ...range(count).map(() => everyPop), thens], actions: [...compared, [count + 1, signOf(op)]] };
				}),
				{ input: [...input, code], actions: [...compared, [0, signValue(op)], [1, chain]] },
			];
		})
		.toArray();

	// ---- loops ------------------------------------------------------------------------------------------------------

	/** A function that returned from inside a loop is not running any more. */
	const goOnIfRunning = see('go on if running', states, [{ input: [places, running], actions: [[0, goOn]] }]);
	/** Only loops inside functions check for that, so nothing else spends fuel on this. */
	const setRunning = see('start running', unfinished, [{ input: [places, unfinished], actions: [[1, replace('running', pending.flatMap(state => state.map((glyph, phase): [number, number[]] => [glyph, [running[phase]!]])))]] }]);
	const loops = depths.map((depth) => {
		const [point, active] = [[pointsOff[depth]!], activeAt[depth]!];
		// the end of a loop that has finished is closer than the end of the program
		const ownEnds = [...offAt[depth]!, ...active, ...pausedAt[depth]!, end];
		const whileActive = (name: string, actions: Rule['actions']): Lookup => see(`${name} of loop ${depth}`, ownEnds, [{ input: [point, active], actions }]);
		const turn = whileActive('round', [[0, goOn]]);
		const eight = whileActive('8 rounds', [[0, goOn], ...inOrder(range(7).map(() => turn))]);
		const many = whileActive('64 rounds', inOrder(range(8).map(() => eight)));
		// Most loops are short, so the first rounds only find out once that there are no more. Longer ones resume from ROOT,
		// which can only happen so many times, because an endless loop should not take long to stop.
		let first = whileActive('fourth round', [[0, goOn], ...inOrder([eight, eight, many, many])]);
		for (const name of ['third', 'second']) {
			first = whileActive(`${name} round`, [[0, goOn], [0, first]]);
		}
		const isInFunction = depth >= mainDepths;
		const pauseHere = setState(`loop ${depth}`, toLoop[depth]!);
		const pauseLoops = see(`pause loops from ${depth}`, [...everyActive, end], [4, 3, 2, 1].map((count): Rule => {
			return { input: [point, ...range(count).map(() => everyActive)], actions: range(count).map(index => [index + 1, pause]) };
		}));
		const interrupt = see(`interrupt loop ${depth}`, states, [{ input: [point, unfinished], actions: [[1, pauseHere], [0, pauseLoops]] }]);
		const after = see(`after loop ${depth}`, ownEnds, [
			{ input: [point, offAt[depth]!], actions: [[1, isInFunction ? goOnIfRunning : goOn]] },
			{ input: [point, active], actions: [[0, interrupt]] },
		]);
		const drive = inOrder([...(isInFunction ? [setRunning] : []), goOn, first, after]);
		const enter = see(`enter loop ${depth}`, [...offAt[depth]!, ...active, ...pausedAt[depth]!], [
			{ input: [point, offAt[depth]!], actions: [[1, activate], ...drive] },
			// loops that count have set that together with their counter
			{ input: [point, active], actions: drive },
		]);
		const again = see(`enter loop ${depth} again`, pausedAt[depth]!, [{ input: [point, pausedAt[depth]!], actions: [[1, activate], ...drive] }]);
		return { point, enter, again, pauseHere };
	});

	const rounds = [...low, ...high];
	const shiftRounds = (by: number): Lookup => once(`rounds ${by}`, () => {
		return { name: `rounds ${by}`, shifts: [{ by, ranges: [low, high].map(all => (by > 0 ? [all[0]!, all.at(-1)! - by] : [all[0]! - by, all.at(-1)!])) }] };
	});
	const noneLeft = [[low[0]!], [high[0]!]];
	const countDown = see('count down', rounds, [
		{ input: [everyEnd, low.slice(1)], actions: [[1, shiftRounds(-1)]] },
		{ input: [everyEnd, [low[0]!], high.slice(1)], actions: [[2, shiftRounds(-1)], [1, become('99 rounds', low[0]!, low.at(-1)!)]] },
	]);
	const [endOfRound, endOfPaused] = [false, true].map(isPaused => slots.map((slot) => {
		const own = ends.filter(({ name }) => name.endsWith(` id${slot}`)).map(({ active, paused }) => (isPaused ? paused : active));
		const next = see(`next ${variables[slot]!}`, wholeOf(variables[slot]!), math.count(everyEnd, variables[slot]!, 1, giveUp));
		return see(`end of round for ${slot}`, rounds, [
			{ input: [own, ...noneLeft], actions: [[0, turnOff]] },
			{ input: [own, low], actions: [[0, countDown], [0, next]] },
		]);
	})) as [Lookup[], Lookup[]];
	const endRules = depths.flatMap((depth) => {
		const goBack = see(`back to loop ${depth}`, states, [{ input: [pausedAt[depth]!, unfinished], actions: [[1, loops[depth]!.pauseHere]] }]);
		const [others, plain] = [true, false].map(counts => endsAt[depth]!.filter(loop => isCounting(loop) === counts)) as [typeof ends, typeof ends];
		const whileRules: Rule[] = [{ input: [plain.map(({ active }) => active)], actions: [] }, { input: [plain.map(({ paused }) => paused)], actions: [[0, goBack]] }];
		return [...whileRules, ...slots.flatMap((slot): Rule[] => {
			const own = others.filter(({ name }) => name.endsWith(` id${slot}`));
			const [active, paused] = [own.map(end => end.active), own.map(end => end.paused)];
			return [
				{ input: [active], actions: [[0, endOfRound[slot]!]] },
				{ input: [paused], actions: [[0, endOfPaused[slot]!], [0, see(`go on from loop ${depth}`, [], [{ input: [pausedAt[depth]!], actions: [[0, goBack]] }, { input: [offAt[depth]!], actions: [[0, goOn]] }])]] },
			];
		})];
	});

	const setRounds = (value: number): Lookup[] => [value % 10, value - (value % 10)].filter(size => size > 0).map(size => shiftRounds(size));
	const showRounds = replace('show rounds', [[idleLow, [low[0]!]], [idleHigh, [high[0]!]]]);
	const everyOff = offAt.flat();
	const showCounter = see('show counter', [idleLow, idleHigh], [
		{ input: [everyOff, [idleLow], [idleHigh]], actions: [[2, showRounds], [1, showRounds], [0, activate]] },
	]);
	const moreRounds = (by: number): Lookup => once(`${by} more rounds`, () => see(`${by} more rounds`, low, [{ input: [everyActive, low], actions: [[1, shiftRounds(by)]] }]));
	const enough = accNumbers.filter(glyph => glyph >= cell(ACC!, 0));
	const amount = (glyph: number): number => glyph - cell(ACC!, 0);
	const fewRounds = range(HUNDRED).map((value): Rule => {
		return { input: [cells([ACC!], [value]), everyOff], actions: inOrder([showCounter, ...[value % 10, value - (value % 10)].filter(part => part > 0).map(part => moreRounds(part))], 1) };
	});
	const setCounter = see('set counter', rounds, [{ input: [enough, low, high], actions: [
		[0, see('low rounds', rounds, range(HUNDRED).slice(1).map((value): Rule => {
			return { input: [enough.filter(glyph => amount(glyph) >= HUNDRED && amount(glyph) % HUNDRED === value), low], actions: inOrder(setRounds(value), 1) };
		}))],
		[0, see('high rounds', rounds, range(19, 1).map((value): Rule => {
			return { input: [enough.filter(glyph => Math.floor(amount(glyph) / HUNDRED) === value), low, high], actions: inOrder(setRounds(value), 2) };
		}))],
	] }]);
	const roundsFrom = digitPlaces.slice(0, 2).map(index => see(`rounds from digit ${index}`, [...accDigits[index]!, math.digitWall], range(HUNDRED).slice(1).map((value): Rule => {
		return { input: [rounds, [digit(ACC!, index, value)]], actions: inOrder(setRounds(value)) };
	})));
	const counterFromDigits = see('counter from digits', rounds, [{ input: [accBig, low, high], actions: roundsFrom.map((lookup, index) => [index + 1, lookup]) }]);
	const startRules = depths.flatMap((depth) => {
		const off = offAt[depth]!;
		const [point, skip] = [[pointsOff[depth]!], see(`skip loop ${depth}`, off, [{ input: [places, off], actions: [[1, goOn]] }])];
		const enter = see(`enter from start ${depth}`, point, [{ input: [places, point], actions: [[1, loops[depth]!.enter]] }]);
		const show = see(`show counter ${depth}`, off, [{ input: [places, off], actions: [[1, showCounter]] }]);
		const beginLarge = see(`begin larger loop ${depth}`, [...accBig, ...accDigits.flat(), math.digitWall], [
			{ input: [places, accBig, ...accDigits.slice(0, -1), topDigits(-1)], actions: [[1, makeIdle], [0, skip]] },
			{ input: [places, accBig, ...accDigits.slice(0, 2), ...digitPlaces.slice(2).map(index => [digit(ACC!, index, 0)])], actions: [[0, show], [1, counterFromDigits], [1, makeIdle], [0, enter]] },
			{ input: [places], actions: [[0, giveUp]] },
		]);
		const beginFew = see(`begin few rounds ${depth}`, off, fewRounds);
		const begin = see(`begin loop ${depth}`, accAny, [
			{ input: [places, cells([ACC!], range(HUNDRED))], actions: [[1, beginFew], [1, makeIdle], [0, enter]] },
			{ input: [places, enough], actions: [[0, show], [1, setCounter], [1, makeIdle], [0, enter]] },
		], [
			{ input: [places, accNumbers.filter(glyph => amount(glyph) < 0)], actions: [[1, makeIdle], [0, skip]] },
			{ input: [places, accBig], actions: [[0, beginLarge]] },
			{ input: [places], actions: [[0, giveUp]] },
		]);
		return loopDos[depth]!.map((name, slot): Rule => {
			return { input: [glyphsOf([name])], actions: inOrder([applyVariable('difference', variables[slot]!), begin]) };
		});
	});

	// ---- running ----------------------------------------------------------------------------------------------------

	const breaks = glyphsOf(['break loop']);
	const finishRun = see('finish', states, [{ input: [[end], unfinished], actions: [[1, replace('done', unfinished.map(glyph => [glyph, [isDone]]))]] }]);
	const steppable = glyphsOf(straight);
	fill(
		chain,
		[4, 3, 2, 1].map((count): Rule => {
			return { input: [...range(count).map(() => steppable), code], actions: [...range(count).map((index): [number, Lookup] => [index, exec]), [count, chain]] };
		}),
		comparisonRules,
		[...decisions, ...itemTests].map(([list, lookups]): Rule => {
			return { input: [glyphsOf(list)], actions: inOrder(lookups) };
		}),
		[
			...depths.map((depth): Rule => {
				return { input: [glyphsOf(alternativesAt[depth]!)], actions: [[0, skipToEnd[depth]!]] };
			}).filter(({ input }) => input[0]!.length > 0),
			...callRules,
			...skipOperands.flatMap(({ push, pop }): Rule[] => [{ input: [push], actions: [[0, decideOperand]] }, { input: [pop], actions: [[0, goOn]] }]),
			...loops.map(({ point, enter }): Rule => {
				return { input: [point], actions: [[0, enter]] };
			}),
			...startRules,
			...endRules,
			{ input: [breaks], actions: [[0, leaveTo('break', breaks, depths)]] },
			{ input: [[end]], actions: [[0, finishRun]] },
		],
	);

	const nextPhase = replace('next phase', roots.map((root, phase) => [root, [roots[1 - phase]!]]));
	/** Goes on from ROOT if the state is new. */
	const ifNew = (state: number[], then: Lookup): Rule[] => roots.map((root, phase): Rule => {
		return { input: [[root], [state[phase]!]], actions: inOrder([nextPhase, then]) };
	});
	const goOnAt = (name: string, state: number[], glyphs: GlyphSet, then: Lookup): Rule[] => ifNew(state, see(`find ${name}`, glyphs, [{ input: [roots, glyphs], actions: [[1, then]] }]));
	const parametersEnd = glyphsOf(['param)']);
	const enterFunction = see('enter function', parametersEnd, [
		{ input: [glyphsOf(joinedDefines.flat())], actions: [[0, goOn]] },
		{ input: [defines, parametersEnd], actions: [[1, goOn]] },
	]);
	const goToCalls = [
		...goOnAt('yield', toYield, [yielding], see('go on after yield', [], [{ input: [[yielding]], actions: [[0, become('yield again', yielding, glyphOf('yield'))], [0, goOn]] }])),
		...functions.filter(name => tokens.has(`define${name}`)).flatMap((name, index) => goOnAt(`function ${name}`, toCall[index]!, glyphsOf([`define${name}`, ...joinedDefines[Number(name)]!]), enterFunction)),
		...sites.flatMap(site => goOnAt(`site ${site}`, toReturn[site]!, glyphsOf([siteTokens[site]!]), goOn)),
	];
	/** Lookups cannot go back, so a loop that is not running from its start goes on from ROOT. */
	const goTo = loops.flatMap(({ again, point }, depth): Rule[] => {
		// loops of the same depth before this one are off, so their ends are not in the way
		const find = see(`find loop ${depth}`, [...point, ...pausedAt[depth]!], range(SAME_DEPTH, 1).map((count): Rule => {
			return { input: [roots, ...range(count).map(() => point), pausedAt[depth]!], actions: [[count, again]] };
		}));
		return ifNew(toLoop[depth]!, find);
	});
	const resume = see('resume', [...states, stateWall], [...ifNew(toStart, goOn), ...goTo, ...goToCalls]);
	const whilePending = (name: string, lookups: Lookup[]): Lookup => see(name, states, roots.map((root, phase): Rule => {
		return { input: [[root], pending.map(state => state[phase]!)], actions: inOrder(lookups) };
	}));
	// most programs only need to start, so it takes one look to find out that there is no more to do
	const times = [8, 64, 512, 4096];
	const repeats: Lookup[] = [resume];
	for (const count of times) {
		repeats.push(whilePending(`resume ${count} times`, range(8).map(() => repeats.at(-1)!)));
	}
	const goOnFrom = repeats.reduceRight<Lookup[]>((after, lookup, index) => [index === 0 ? resume : lookup, ...(after.length > 0 ? [whilePending(`resume more than ${8 ** index}`, after)] : [])], []);

	// ---- before and after -------------------------------------------------------------------------------------------

	const everyFast = [...glyphsOf(runnable), ...pointsOff];
	const unsupported = names.filter(name => !tokens.has(name)).map(name => token(name));
	/** Rules only match tokens that this supports, but without the others in sight they would reach across them. */
	const seesTokens = [...everyFast, ...unsupported];
	/** Tokens that do not go together get this in front of them, which keeps the program from starting. */
	const rejected = mark('rejected');
	const gap = mark('gap');
	const insertGap = replace('insert gap', everyFast.map(glyph => [glyph, [gap, glyph]]));
	/** Puts glyphs before a token. Each token needs an entry for that, so there is only one lookup that does it. */
	const insertBefore = (position: number, name: string, glyphs: number[]): Rule['actions'] => inOrder([insertGap, once(`fill gap with ${name}`, () => replace(`fill gap with ${name}`, [[gap, glyphs]]))], position);
	const reject = insertBefore(0, 'rejected', [rejected]);
	const pool: { lookup: Lookup; entries: Map<number, number[]>; }[] = [];
	/**
	 * Replaces a glyph that is known to be one of these. That leaves a lookup free to do something else to any other glyph,
	 * so hundreds of these fit in a few lookups. A font only has room for about five thousand.
	 */
	const pooled = (entries: [from: number, to: number[]][]): Lookup => {
		let found = pool.find(({ entries: taken }) => entries.every(([from, to]) => !taken.has(from) || taken.get(from)!.join(',') === to.join(',')));
		if (!found) {
			const taken = new Map<number, number[]>();
			found = { lookup: { name: `replace ${pool.length}`, replace: taken }, entries: taken };
			pool.push(found);
		}
		for (const [from, to] of entries) {
			found.entries.set(from, to);
		}
		return found.lookup;
	};
	const closeGap = replace('close gap', [[gap, []]]);
	const rename = (from: string, to: string): Lookup => pooled([[glyphOf(from), [glyphOf(to)]]]);
	const startsStatement = (name: string): boolean => behaviour(name).before.includes('S');
	const valueEnd = 'unused value';
	const setNames = namesLike(/^set\d/);
	const loopEndNames = depths.flatMap(depth => endsAt[depth]!.map(({ name }) => name)).filter(name => runnable.includes(name));
	const joinTokens = (name: string, list: [parts: string[], to: string][]): Lookup => {
		return { name, filter: seesTokens, join: list.map(([parts, to]) => [glyphsOf(parts), glyphOf(to)]) };
	};
	/** Tokens that keep the accumulator for later, so that their statement needs another cell. */
	const keeping = [...waits, ...earlyWaits, 'arg wait', ...indexWaits, ...plainIndexWaits];
	/** Pairs of parentheses, from the inside out, and what the commas between them are for. */
	const calls = functions.filter(name => tokens.has(`call${name}`));
	interface Pair { open: string; close: string; opened?: string; closed: string; comma?: string; most?: number; joins?: boolean; }
	const pairs_: Pair[] = [
		{ open: 'print(', close: ')', closed: 'print)', comma: 'print,', joins: true },
		{ open: 'io.write(', close: ')', closed: 'write)', comma: 'piece,', joins: true },
		{ open: 'tostring(', close: ')', closed: 'text)' },
		{ open: '(', close: ')', closed: 'group)' },
		...calls.map((name): Pair => {
			return { open: `call${name}`, close: ')', closed: `call)${name}`, comma: 'arg,' };
		}),
		...slots.filter(slot => tokens.has(`index id${slot}`)).flatMap((slot): Pair[] => [
			{ open: `index id${slot}`, close: ']', closed: reads[slot]! },
			{ open: `index id${slot}`, close: ']=', opened: `set index id${slot}`, closed: indexWaits[slot]! },
			{ open: `insert id${slot}`, close: ')', closed: insertions[slot]! },
		]),
		{ open: '{', close: '}', closed: '} last', comma: 'append', most: ARRAY_SIZE },
	];
	const pairUp = see('pair up parentheses', glyphsOf([...new Set([',', '..', ...pairs_.flatMap(({ open, close }) => [open, close])])]), pairs_.flatMap(({ open, close, opened = `closed ${open}`, closed, comma, joins, most = GROUP_SIZE }) => range(comma ? most : 1).map((count): Rule => {
		const separate = joins ? replace(`separate with ${comma!}`, [[glyphOf(','), [glyphOf(comma!)]], [glyphOf('..'), [glyphOf('join,')]]]) : undefined;
		return {
			input: [glyphsOf([open]), ...range(count).map(() => glyphsOf(joins ? [',', '..'] : [','])), glyphsOf([close])],
			actions: [[count + 1, rename(close, closed)], ...range(count).map((index): [number, Lookup] => [index + 1, separate ?? rename(',', comma!)]), [0, rename(open, opened)]],
		};
	})));
	const atomGlyphs = glyphsOf(namesLike(/^(?:id|int|str)\d+$/));
	const sumGlyphs = glyphsOf(sumsInIndexes);
	const hideSum: Rule['actions'] = [[2, replace('sum in index', [...inIndex].map(([name, to]) => [glyphOf(name), [glyphOf(to)]]))]];
	// where the index of an item ends is clear from the token that it starts with, but there can be another one right after it
	const itemStarts = glyphsOf(namesLike(/^(?:item|set item)(?: sum)? id\d+$/));
	const placeItems = see('items', itemStarts, [{ input: [itemStarts], actions: [[0, see('ends of indexes', seesTokens, slots.flatMap((slot): Rule[] => [
		{ input: [glyphsOf([`item id${slot}`]), atomGlyphs, everyFast], actions: insertBefore(2, plainReads[slot]!, glyphsOf([plainReads[slot]!])) },
		{ input: [glyphsOf([`item sum id${slot}`]), atomGlyphs, sumGlyphs, everyFast], actions: [...insertBefore(3, plainReads[slot]!, glyphsOf([plainReads[slot]!])), ...hideSum] },
		{ input: [glyphsOf([`set item id${slot}`]), atomGlyphs, everyFast], actions: insertBefore(2, plainIndexWaits[slot]!, glyphsOf([plainIndexWaits[slot]!])) },
		{ input: [glyphsOf([`set item sum id${slot}`]), atomGlyphs, sumGlyphs, everyFast], actions: [...insertBefore(3, plainIndexWaits[slot]!, glyphsOf([plainIndexWaits[slot]!])), ...hideSum] },
	]))]] }]);
	const emptyTables = see('empty tables', seesTokens, [
		{ input: [glyphsOf(['closed {']), glyphsOf(['} last'])], actions: [[1, rename('} last', '} empty')]] },
		{ input: [glyphsOf(['closed print(']), glyphsOf(['print)'])], actions: [[1, rename('print)', 'print nothing')]] },
	]);
	// Functions like `if n < 2 then return 1 end return n * f(n - 1)`: no loops, other calls or other values to return.
	const totalReturns = totals.flatMap(({ returns }) => returns);
	const usesTotal = glyphsOf([...fastNames.filter(name => new RegExp(String.raw`(?:id|set)${totalSlot}(?!\d)`).test(name)), ...parameters.flatMap(list => list.map(bySlot => bySlot[totalSlot]!))]);
	const toTailJump = replace('start again', totaledCalls.map((_, index) => [glyphOf(`call)${index}`), glyphsOf([tailJumps[index]!])]));
	const toTotaledCall = replace('call with total', totaledCalls.map((name, index) => [glyphOf(`closed call${index}`), glyphsOf([name])]));
	const toTotal = TOTALED.map((slot, index) => {
		const [value, call, less, last] = [glyphsOf([`id${slot}`]), glyphsOf(closedCalls), glyphsOf(['-! int1']), glyphsOf(calls.map(name => `call)${name}`))];
		const rest = [call, value, less, last];
		const jumpBack = (position: number): Rule['actions'] => [
			[position + 3, toTailJump],
			[position + 2, rename('-! int1', lessOnes[index]!)],
			[position + 1, rename(`id${slot}`, totaledFirst[index]!)],
			[position, toTotaledCall],
		];
		const shapes = totals.flatMap(({ op, joined, joinedLast, joins, returns }): Rule[] => {
			const change = glyphsOf([joins[index]!, 'return again']);
			const start = rename('return', returns[0]!);
			const ends_ = [[functionEnd], [glyphsOf(namesLike(/^end\d$/)), functionEnd]];
			return ends_.flatMap((ahead): Rule[] => [
				{ input: [glyphsOf(['return']), value, glyphsOf([op]), ...rest], ahead, actions: [...jumpBack(3), [2, pooled([[glyphOf(op), [glyphOf(joined), ...change]]])], [1, rename(`id${slot}`, totaledFirst[index]!)], [0, start]] },
				{ input: [glyphsOf(['return']), ...rest, glyphsOf([`${op}! id${slot}`])], ahead, actions: [[5, rename(`${op}! id${slot}`, joinedLast[index]!)], ...jumpBack(1), [0, pooled([[glyphOf('return'), [glyphOf(returns[0]!), ...change]]])]] },
			]);
		});
		return see(`returns with id${slot} that need a total`, usesTotal, [{ back: [usesTotal], input: [glyphsOf(['return'])], actions: [] }, { input: [glyphsOf(['return'])], ahead: [usesTotal], actions: [] }], [
			{ input: [glyphsOf(['return'])], actions: [[0, see(`returns of id${slot} and a call`, seesTokens, shapes)]] },
		]);
	});
	const ownTotals = TOTALED.map(index => replace(`total of function ${index}`, totals.map(({ returns }) => [glyphOf(returns[0]!), glyphsOf([returns[index]!])])));
	const everyReturn = glyphsOf(['return']);
	const numberReturns = glyphsOf(['return number']);
	const numbers_ = glyphsOf(namesLike(/^int\d+$/));
	const blockEnds = [...glyphsOf(namesLike(/^(?:end|else|elseif|elif)\d/)), ...functionEnd];
	const keepTotals = [
		see('returns of numbers', seesTokens, [{ input: [everyReturn, numbers_], ahead: [blockEnds], actions: [[0, rename('return', 'return number')]] }]),
		see('returns that need a total', [...glyphsOf([...namesLike(/^define/), 'return', ...closedCalls]), ...parameters.flatMap(list => list.flatMap(names_ => glyphsOf(names_))), ...pointsOff], functions.slice(0, TOTALED.length).flatMap((name, index) => TOTALED.map((slot, place): Rule => {
			return {
				back: [glyphsOf([parameters[Number(name)]![0]![slot]!]), glyphsOf([`define${name}`])],
				input: [everyReturn],
				ahead: [glyphsOf([`closed call${name}`])],
				actions: [[0, toTotal[place]!], ...(index === 0 ? [] : [[0, ownTotals[index]!] satisfies [number, Lookup]])],
			};
		}))),
		see('numbers before a total', [...glyphsOf([...namesLike(/^define/), ...totalReturns]), ...numberReturns], [
			...totals.flatMap(({ returned, returns }) => range(3).map((count): Rule => {
				return { input: [numberReturns], ahead: [...range(count).map(() => numberReturns), glyphsOf(returns)], actions: [[0, see(`return with ${returned}`, seesTokens, [{ input: [numberReturns, numbers_, blockEnds], actions: insertBefore(2, returned, glyphsOf([returned])) }])]] };
			})),
			{ input: [numberReturns], ahead: [...range(3).map(() => numberReturns), glyphsOf(totalReturns)], actions: reject },
		]),
		replace('every return', [[glyphOf('return number'), everyReturn]]),
	];
	/** Every call from somewhere else starts a new total. */
	const startTotals = see('calls that need a total', glyphsOf(jumps), functions.slice(0, TOTALED.length).map((name, index): Rule => {
		const own = totals.map(({ returns }) => glyphsOf([returns[index]!]));
		return { input: [glyphsOf([jumps[index]!])], actions: [[0, see(`total of ${name}`, own.flat(), [
			...totals.map(({ begins }, kind): Rule => {
				return { back: [own[kind]!], input: [glyphsOf([jumps[index]!])], actions: insertBefore(0, begins, glyphsOf([begins])) };
			}),
			{ input: [glyphsOf([jumps[index]!])], ahead: [own.flat()], actions: reject },
		])]] };
	}));
	const everyString = glyphsOf(namesLike(/^str\d/));
	const [startsNext, everyGrow] = [[...glyphsOf(runnable.filter(name => startsStatement(name))), ...pointsOff], glyphsOf(grows)];
	const toText = pooled(slots.flatMap((slot): [number, number[]][] => [
		[glyphOf(`id${slot}`), glyphsOf([texts[slot]!])],
		[glyphOf(`set${slot}`), glyphsOf([textSets[slot]!])],
		...printedTexts.filter(name => slotOf(name) === slot).map((name): [number, number[]] => [glyphOf(`print id${slot}`), glyphsOf([name])]),
	]));
	const instructionsByName = new Map(fastInstructions.map(instruction => [instruction.name, instruction]));
	/** Tokens that need a number give up by themselves if they get an array. */
	const isSafeForTexts = (name: string): boolean => {
		const instruction = instructionsByName.get(name);
		if (instruction) {
			const { first, steps, target: to, loop } = instruction;
			const isCopy = to !== undefined && loop === undefined && steps.length === 0 && first.startsWith('id');
			return !isCopy && steps.every(([op, operand]) => !isSame(op) || operand.startsWith('int'));
		}
		return /^(?:(?:for|each|endcount)\d|(?:[+\-*%<>]|\/\/|[<>]=)!) id\d+$/.test(name);
	};
	const [opens, closes] = [glyphsOf(['closed (', 'closed tostring(', ...closedCalls]), glyphsOf(['group)', 'text)', ...calls.map(name => `call)${name}`)])];
	const growTexts = [
		see('strings that grow', seesTokens, slots.map((slot): Rule => {
			const parts = [[`set${slot}`, grows[slot]!], [`id${slot}`, grown[slot]!], ['..', 'grown ..']] as const;
			return { input: parts.map(([from]) => glyphsOf([from])), actions: parts.map(([from, to], index) => [index, rename(from, to)]) };
		})),
		...slots.flatMap((slot): Lookup[] => {
			const plain = [`id${slot}`, `set${slot}`, ...namesLike(new RegExp(`^print id${slot}$`))];
			const uses = [
				...fastNames.filter(name => new RegExp(String.raw`(?:id|set)${slot}(?!\d)`).test(name) && !plain.includes(name) && !isSafeForTexts(name)),
				...parameters.flatMap(list => list.map(bySlot => bySlot[slot]!)),
				...[`closed index id${slot}`, `closed insert id${slot}`].filter(name => added.has(name)),
			];
			const others = glyphsOf(uses);
			const [grow, marked] = [glyphsOf([grows[slot]!]), glyphsOf([grows[slot]!, texts[slot]!, textSets[slot]!, ...printedTexts.filter(name => slotOf(name) === slot)])];
			const changes = plain.map((name): [number, number] => [glyphOf(name), toText.replace!.get(glyphOf(name))![0]!]);
			return [
				see(`other uses of text ${slot}`, [...grow, ...others], [{ back: [grow], input: [others], actions: reject }, { input: [others], ahead: [grow], actions: reject }]),
				{ name: `text ${slot} before it grows`, filter: [...marked, ...glyphsOf(plain)], backwards: { replace: new Map(changes), ahead: marked } },
				see(`text ${slot} after it grows`, [...marked, ...glyphsOf(plain)], [{ back: [marked], input: [glyphsOf(plain)], actions: [[0, toText]] }]),
				see(`text ${slot} that starts again`, glyphsOf([textSets[slot]!, restarts[slot]!]), [{ back: [glyphsOf([textSets[slot]!, restarts[slot]!])], input: [glyphsOf([textSets[slot]!])], actions: [[0, rename(textSets[slot]!, restarts[slot]!)]] }]),
			];
		}),
		see('start of texts', seesTokens, [
			{ input: [glyphsOf(textSets), everyString], ahead: [startsNext], actions: [
				[1, replace('string to text', everyString.map(glyph => [glyph, [glyphOf('text {'), glyph, glyphOf('text }')]]))],
				[0, pooled(slots.map(slot => [glyphOf(textSets[slot]!), glyphsOf([`set${slot}`])]))],
			] },
			{ input: [glyphsOf(restarts), everyString], ahead: [startsNext], actions: [] },
			{ input: [glyphsOf(restarts)], actions: reject },
		]),
		see('texts in other places', seesTokens, [
			{ back: [glyphsOf(['closed print(', 'closed io.write(', 'join,', 'piece,', 'print,'])], input: [glyphsOf(texts)], ahead: [glyphsOf(['join,', 'piece,', 'write)', 'print,', 'print)'])], actions: [] },
			{ input: [glyphsOf(texts)], actions: reject },
		]),
		see('parts of texts', [...startsNext, ...opens, ...closes, ...glyphsOf(['..', ...addedParts])], slots.flatMap((slot): Rule[] => {
			const before = glyphsOf([grows[slot]!, addedParts[slot]!]);
			// a part can have one pair of parentheses, but what is joined in there is not a part
			return [[before], [closes, opens, before]].map((back) => {
				return { back, input: [glyphsOf(['..'])], actions: [[0, rename('..', addedParts[slot]!)]] };
			});
		})),
	];
	const tableTokens = ['closed {', 'append', '} last', '} empty'];
	const nameTables = arrays.map((index) => {
		const ends_ = (upTo: number): string[] => [lasts, empties, textLasts].flatMap(list => list.slice(0, upTo));
		const toIndex = replace(`parts of ${ITEMS[index]!}`, [...[starts, appends, lasts, empties].map((list, part): [number, number[]] => [glyphOf(tableTokens[part]!), [glyphOf(list[index]!)]]), [glyphOf('text {'), glyphsOf([textStarts[index]!])], [glyphOf('text }'), glyphsOf([textLasts[index]!])]]);
		return see(`array ${index}`, [gathered, ...glyphsOf([...tableTokens, 'text {', 'text }', ...ends_(ITEMS.length)])], range(ARRAY_SIZE).map((count): Rule => {
			const input = [glyphsOf(count === 0 ? ['closed {', 'text {'] : ['closed {']), ...range(count).map(() => glyphsOf(['append'])), glyphsOf(['} last', '} empty', ...(count === 0 ? ['text }'] : [])])];
			return { back: [[gathered, ...glyphsOf(ends_(index))]], input, actions: input.map((_, at_) => [at_, toIndex]) };
		}));
	});
	const nameParameters = see('name parameters', glyphsOf([...namesLike(/^define/), ...slots.map(slot => `id${slot}`), ',', ')']), functions.filter(name => tokens.has(`define${name}`)).flatMap((name) => {
		const toParameter = parameters[Number(name)]!.map((bySlot, index) => replace(`parameter ${index} of ${name}`, bySlot.map((to, slot) => [glyphOf(`id${slot}`), [glyphOf(to)]])));
		const ids = glyphsOf(slots.map(slot => `id${slot}`));
		return range(PARAMETERS + 1).map((count): Rule => {
			const list = range(count).flatMap(index => (index === 0 ? [ids] : [glyphsOf([',']), ids]));
			return {
				input: [glyphsOf([`define${name}`]), ...list, glyphsOf([')'])],
				actions: [
					...list.map((_, index): [number, Lookup] => [index + 1, index % 2 === 0 ? toParameter[index / 2]! : rename(',', 'param,')]),
					[list.length + 1, rename(')', 'param)')],
				],
			};
		});
	}));
	const loopStarts = depths.map(depth => slots.map((slot) => {
		const counting = fastInstructions.filter(({ loop, target }) => loop === depth && target === slot).map(({ name }) => name);
		return { simple: glyphsOf(counting), general: glyphsOf([`for${depth} id${slot}`]), each: glyphsOf([`each${depth} id${slot}`]) };
	}));
	const everyStart = loopStarts.flat().flatMap(({ simple, general, each }) => [...simple, ...general, ...each]);
	/** A loop takes its variable away from the end and adds it again after dividing by the step. The variable cannot be the step too. */
	const variablesOfSteps = (() => {
		const dosOf = slots.map(slot => glyphsOf(loopDos.map(list => list[slot]!)));
		const usersOf = slots.map(slot => glyphsOf(stepOvers.map(list => list[STEPS.length + slot]!)));
		const every = glyphsOf(['by']);
		return see('variables of steps', [...every, gap, ...usersOf.flat(), ...dosOf.flat()], slots.flatMap((slot): Rule[] => {
			const actions: Rule['actions'] = [[0, rename('by', stepMinus[slot]!)]];
			const plus = become(`gap to ${stepPlus[slot]!}`, gap, glyphOf(stepPlus[slot]!));
			return [
				{ input: [every, usersOf[slot]!, [gap], dosOf[slot]!], actions: [] },
				{ input: [every, usersOf.flat(), [gap], dosOf[slot]!], actions: [...actions, [2, plus]] },
				{ input: [every, [gap], dosOf[slot]!], actions: [...actions, [1, plus]] },
			];
		}));
	})();
	const nameLoops = [
		see('name loops', [...everyStart, ...glyphsOf([',', ...depths.map(depth => `fordo${depth}`)])], loopStarts.flatMap((bySlot, depth) => bySlot.flatMap(({ simple, general, each }, slot): Rule[] => {
			const [fordo, start] = [glyphsOf([`fordo${depth}`]), rename(`fordo${depth}`, loopDos[depth]![slot]!)];
			return [
				{ input: [[...simple, ...each], fordo], actions: [[1, start]] },
				{ input: [general, glyphsOf([',']), fordo], actions: [[2, start], [1, rename(',', loopStores[slot]!)]] },
				{ input: [simple, glyphsOf([',']), fordo], actions: [[2, start], [1, rename(',', 'by')]] },
				{ input: [general, glyphsOf([',']), glyphsOf([',']), fordo], actions: [[3, start], [2, rename(',', 'by')], [1, rename(',', loopStores[slot]!)]] },
			];
		}))),
		see('steps of loops', seesTokens, depths.flatMap(depth => [false, true].map((isDown): Rule => {
			const parts = stepSizes.map((part, index) => {
				return { ...part, over: stepOvers[depth]![index]! };
			}).filter(({ by }) => (by !== undefined && by < 0) === isDown);
			const over = replace(`step ${isDown ? 'down' : 'up'} in loop ${depth}`, parts.map(part => [glyphOf(part.size), [glyphOf(part.over)]]));
			const input = [glyphsOf(['by']), ...(isDown ? [glyphsOf(['-'])] : []), glyphsOf(parts.map(({ size }) => size)), glyphsOf(loopDos[depth]!)];
			return { input, actions: [
				...insertBefore(input.length - 1, 'gap', [gap]),
				[input.length - 2, over],
				...(isDown ? [[1, rename('-', 'step negate')]] satisfies Rule['actions'] : []),
				[0, variablesOfSteps],
			] };
		}))),
		...depths.map((depth) => {
			const [last, overs] = [glyphsOf([`endfor${depth}`]), glyphsOf(stepOvers[depth]!)];
			const counted = slots.map(slot => glyphsOf([`endcount${depth} id${slot}`].filter(name => tokens.has(name))));
			const toStart = loopStarts[depth]!.map(({ general, each }) => [...general, ...each]);
			// inner loops have steps of their own depth, so what is right before the gap is the step of this one
			const addStep = see(`step at end of loop ${depth}`, [...overs, gap], overs.map((over, index): Rule => {
				return { input: [[over], [gap]], actions: [[1, once(`gap to ${stepParts[index]!.join(' and ')}`, () => replace(`gap to ${stepParts[index]!.join(' and ')}`, [[gap, glyphsOf(stepParts[index]!)]]))]] };
			}));
			return see(`name end of loop ${depth}`, [...toStart.flat(), ...loopStarts[depth]!.flatMap(({ simple }) => simple), ...last, ...counted.flat(), ...overs, gap], toStart.flatMap((from, slot): Rule[] => {
				const ownEnd = rename(`endfor${depth}`, loopEnds[depth]![slot]!);
				return [
					{ input: [from, last], actions: [[1, ownEnd]] },
					{ input: [[...from, ...loopStarts[depth]![slot]!.simple], overs, [...last, ...counted[slot]!]], actions: [
						[2, ownEnd],
						...insertBefore(2, `step of ${slot}`, [glyphOf(stepLoads[slot]!), gap, glyphOf(stores[slot]!)]),
						// this makes the line longer, so nothing can come after it
						[1, addStep],
					] },
				];
			}));
		}),
		(() => {
			const [everyEach, of, arrayNames, everyFordo] = [glyphsOf(namesLike(/^each\d/)), glyphsOf(namesLike(/^of id/)), glyphsOf(slots.map(slot => `id${slot}`)), glyphsOf(loopDos.flat())];
			const parts: [name: string, from: (slot: number) => number[], to: string[]][] = [
				['index', slot => glyphsOf(namesLike(new RegExp(String.raw`^each\d id${slot}$`))), stepLoads],
				['array', slot => glyphsOf([eachLengths[slot]!]), plainReads],
				['item', slot => glyphsOf([`of id${slot}`]), stores],
			];
			const places_ = parts.map(([name]) => mark(`gap for ${name}`));
			const [index, array, item] = parts.map(([name, from, to], part) => see(`${name} of each`, [...slots.flatMap(slot => from(slot)), places_[part]!], slots.map((slot): Rule => {
				return { input: [from(slot), [places_[part]!]], actions: [[1, become(`${name} is ${slot}`, places_[part]!, glyphOf(to[slot]!))]] };
			}))) as [Lookup, Lookup, Lookup];
			return see('each item', seesTokens, [{
				input: [everyEach, of, arrayNames, glyphsOf([')']), everyFordo, pointsOff, everyFast],
				actions: [
					...insertBefore(6, 'parts of each item', places_),
					[3, rename(')', 'each )')],
					[2, replace('array of each', slots.map(slot => [glyphOf(`id${slot}`), glyphsOf([eachLengths[slot]!])]))],
					[0, index],
					[2, array],
					[1, item],
				],
			}]);
		})(),
	];
	const elseIfs = namesLike(/^elseif\d id/);
	const splitConditions = replace('split conditions', [
		...elseIfs.map((name): [number, number[]] => [glyphOf(name), [glyphOf(name), glyphOf(`condition ${name.split(' ', 2)[1]!}`)]]),
		...depths.filter(depth => tokens.has(`whiledo${depth}`)).map((depth): [number, number[]] => [glyphOf(`whiledo${depth}`), glyphsOf([`whiledo${depth}`, whileExits[depth]!])]),
	]);
	const blockStarts = see('blocks after conditions', glyphsOf(namesLike(/^(?:if\d|elseif\d|then)/)), depths.map((depth): Rule => {
		const start = replace(`block ${depth} after condition`, [[glyphOf('then'), glyphsOf(['then', thenBranches[depth]!])]]);
		return { back: [glyphsOf(namesLike(new RegExp(`^(?:if|elseif)${depth}`)))], input: [glyphsOf(['then'])], actions: [[0, start]] };
	}));
	const comma = glyphsOf([',']);
	const target = glyphsOf(['target,']);
	const nameTargets = see('several targets', seesTokens, slots.flatMap((slot) => {
		const name = `id${slot}`;
		return range(TARGETS - 1).map((count): Rule => {
			const ahead = [...range(count).flatMap(() => [glyphsOf(slots.map(other => `id${other}`)), comma]), glyphsOf(setNames)];
			return { input: [glyphsOf([name]), comma], ahead, actions: [[1, rename(',', 'target,')], [0, rename(name, `first ${name}`)]] };
		});
	}));
	const ofTargets = glyphsOf([...setNames, ...firstNames, ...earlyStores, ',', 'target,']);
	const [anyFirst, commaOrStore] = [glyphsOf(firstNames), glyphsOf([',', ...earlyStores])];
	const nameStores = see('which value is for which target', ofTargets, [{ back: [target], input: [anyFirst], actions: [] }], range(TARGETS, 2).map((count): Rule => {
		const firsts = count - 1;
		const names_ = (own?: [index: number, glyphs: number[]]): GlyphSet[] => range(firsts).flatMap(index => [own?.[0] === index ? own[1] : anyFirst, target]);
		const nameStore = (index: number): Lookup => see(`store ${index} of ${firsts}`, ofTargets, slots.map((slot): Rule => {
			const input = [...names_([index, glyphsOf([firstNames[slot]!])]), glyphsOf(setNames), ...range(index + 1).map(() => commaOrStore)];
			return { input, actions: [[input.length - 1, rename(',', earlyStores[slot]!)]] };
		}));
		return { input: [...names_(), glyphsOf(setNames), ...range(firsts).map(() => comma)], actions: range(firsts).map(index => [0, nameStore(index)]) };
	}), [{ input: [anyFirst, target], actions: reject }]);
	const tails = glyphsOf(runnable.filter(name => behaviour(name).after.includes('A')));
	const endValues = see('where values end', seesTokens, [{
		input: [tails, [...glyphsOf(runnable.filter(name => startsStatement(name))), ...pointsOff]],
		actions: insertBefore(1, valueEnd, [glyphOf(valueEnd)]),
	}]);
	const nameValues = see('what values are for', glyphsOf([...setNames, valueEnd, ...stores, ...addedLast, 'return', 'return again', 'give', ...indexWaits, ...plainIndexWaits, ...writes, ...namesLike(/^until/), ...grows, ...restarts]), [...setNames, ...grows, ...restarts, 'return', 'return again', ...indexWaits, ...plainIndexWaits, ...namesLike(/^until/)].map((name): Rule => {
		const until = /^until(\d)/.exec(name);
		if (until) {
			const parts = ['until not', ...[untilDos, untilExits, repeatEnds].map(list => list[Number(until[1])]!)];
			return { back: [glyphsOf([name])], input: [glyphsOf([valueEnd])], actions: [[0, pooled([[glyphOf(valueEnd), glyphsOf(parts)]])]] };
		}
		const ends_: [RegExp, string][] = [[/^return/, 'give'], [/ wait id/, `write id${slotOf(`${name} 0`)}`], [/^set/, `store id${slotOf(`${name} 0`)}`], [/^(?:grow|restart)/, `add id${slotOf(`${name} 0`)}`]];
		const [, to] = ends_.find(([pattern]) => pattern.test(name))!;
		return { back: [glyphsOf([name])], input: [glyphsOf([valueEnd])], actions: [[0, rename(valueEnd, to)]] };
	}));

	// Lua only looks once at the step and the array of a loop, so nothing can change them while it runs.
	const stepUsers = slots.map(slot => glyphsOf(stepOvers.map(list => list[STEPS.length + slot]!)));
	const changesArrays = glyphsOf([...tableTokens.slice(0, 1), ...starts, ...insertions, ...indexWaits, ...plainIndexWaits, ...namesLike(/^swap /)]);
	const everyLength = glyphsOf(eachLengths);
	const guarded = [...stepUsers.flat(), ...everyLength];
	const guardedCalls = glyphsOf(closedCalls);
	/** Finds what is in a function before this. */
	const inFunctions = (name: string, users: number[], changes: number[]): Lookup => see(name, [...users, ...functionEnd, ...changes], range(4, 1).map((count): Rule => {
		return { back: [...range(count).map(() => functionEnd), changes], input: [users], actions: reject };
	}));
	const changing = slots.map(slot => glyphsOf(runnable.filter(name => new RegExp(String.raw`^(?:(?:store|early store|store first|late store|start|first|of) |each\d |count\d |for\d )id${slot}(?!\d)|^id${slot} :?=|^id\d+, id${slot} =|^id${slot}, id\d+ =|^set${slot}(?!\d)`).test(name))));
	const guard = see('what a loop looks at once', guarded, slots.map((slot): Rule => {
		const users = [...stepUsers[slot]!, ...glyphsOf([eachLengths[slot]!])];
		return { input: [users], actions: [[0, see(`changes of ${slot} in loop`, [...users, ...changing[slot]!, gap], [{ input: [users], ahead: [changing[slot]!], actions: reject }])]] };
	}));
	const guardArrays = see('changes of arrays in loop', [...everyLength, ...changesArrays, gap], [{ input: [everyLength], ahead: [changesArrays], actions: reject }]);
	const guardCalls = see('calls in loop that looks once', [...guarded, ...guardedCalls, gap], [
		{ input: [stepUsers.flat()], ahead: [guardedCalls], actions: reject },
		{ input: [everyLength], ahead: [guardedCalls], actions: [
			[0, inFunctions('functions that change arrays', everyLength, changesArrays)],
			[0, see('functions that change this array', everyLength, slots.map((slot): Rule => {
				const own = glyphsOf([eachLengths[slot]!]);
				return { input: [own], actions: [[0, inFunctions(`functions that change ${slot}`, own, changing[slot]!)]] };
			}))],
		] },
	]);
	const guardLoops = see('loops that look at something once', [...guarded, ...glyphsOf(loopDos.flat())], depths.map((depth): Rule => {
		const ends_ = glyphsOf(endsAt[depth]!.map(({ name }) => name).filter(name => runnable.includes(name)));
		return { input: [guarded, glyphsOf(loopDos[depth]!)], actions: [[0, see(`guard loop ${depth}`, [...guarded, ...ends_, gap], [
			{ input: [guarded, ends_], actions: [[1, insertGap], [0, guard], [0, guardArrays], [0, guardCalls], [1, closeGap]] },
			{ input: [guarded, guarded], actions: reject },
		])]] };
	}));

	// Pieces are printed as they come, so all of them have to be text, and nothing else can print in between.
	const pieceEnds = glyphsOf(['join,', 'piece,', 'write)', ...addedParts, ...addedLast]);
	const loose = glyphsOf(runnable.filter(name => /^(?:(?:[=~<>]=|[<>])(?:! .*)?|(?:and|or)!?)$/.test(name)));
	const afterText = glyphsOf(['join,', 'piece,', 'write)', 'print,', 'print)', ...addedParts, ...addedLast]);
	const printers = glyphsOf(['closed print(', 'closed io.write(', ...namesLike(/^(?:print|write) (?:id|str)/)]);
	/** A function that is called for a part of a text must not change it, because the text comes first. */
	const changesText = glyphsOf([...grows, ...restarts, ...textLasts]);
	const checkText = insertBefore(0, 'is text', glyphsOf(['is text']));
	const [noisy, inText] = [glyphsOf(['closed noisy function']), glyphsOf(['closed call in text'])];
	const checkPieces = [
		see('uses of text', seesTokens, [{ input: [glyphsOf(['text)'])], ahead: [seesTokens.filter(glyph => !afterText.includes(glyph))], actions: reject }]),
		see('comparisons in text', [...loose, ...afterText, ...printers], [
			{ input: [loose], ahead: [glyphsOf(['join,'])], actions: reject },
			{ input: [glyphsOf(['join,'])], ahead: [loose], actions: reject },
		]),
		see('comparisons in texts that grow', [...loose, ...everyGrow, ...glyphsOf(addedLast)], [{ back: [everyGrow], input: [loose], actions: reject }]),
		see('pieces', seesTokens, [
			{ back: [glyphsOf(['text)', ...namesLike(/^(?:str|int|digit)\d+$/)])], input: [pieceEnds], actions: [] },
			{ input: [pieceEnds], actions: checkText },
		]),
		see('last pieces', [...afterText, glyphOf('text)')], [{ back: [glyphsOf(['join,'])], input: [glyphsOf(['print,', 'print)'])], actions: checkText }]),
		see('functions that print', [...glyphsOf(namesLike(/^define/)), ...functionEnd, ...printers, ...changesText], [{ input: [glyphsOf(namesLike(/^define/))], ahead: [[...printers, ...changesText]], actions: insertBefore(0, 'noisy', noisy) }]),
		see('calls in text', [...afterText, ...changesText, ...glyphsOf(closedCalls)], [{ back: [glyphsOf(['join,', 'piece,', ...grows, ...addedParts])], input: [glyphsOf(closedCalls)], actions: insertBefore(0, 'call in text', inText) }]),
		see('calls in text that print', [...noisy, ...inText], [[noisy, inText], [inText, noisy]].map(([first, second]): Rule => {
			return { input: [first!], ahead: [second!], actions: reject };
		})),
	];

	// Operators that have to wait for their right side, from the ones that bind tightest. Each needs to know where that ends.
	const operandEnd = 'operand end';
	const digitTokens = namesLike(/^digit\d$/);
	const longLiterals = namesLike(/^(?:[+\-*%<>]|\/\/|[=~<>]=)! int\d+$/);
	const splitLiterals = see('split long literals', seesTokens, [{
		input: [glyphsOf(longLiterals)],
		ahead: [glyphsOf(digitTokens)],
		actions: [[0, replace('split long literal', longLiterals.map(name => [glyphOf(name), glyphsOf(name.split('! '))]))]],
	}]);
	const twoDigits = [glyphsOf(digitTokens), glyphsOf(digitTokens)];
	const plusLiterals = longLiterals.filter(name => name.startsWith('+'));
	const splitPlus = see('long numbers to add', seesTokens, [{
		input: [glyphsOf(plusLiterals)],
		ahead: twoDigits,
		actions: [[0, replace('split long number to add', plusLiterals.map(name => [glyphOf(name), glyphsOf(['+ long', name.split('! ', 2)[1]!])]))]],
	}]);
	const joinPairs = longPairs.slice(0, -1).map((list, place) => joinTokens(`digits ${place}`, list.map((name, value) => [[`digit${Math.floor(value / 10)}`, `digit${value % 10}`], name])));
	const firstTwo = range(90, 10).filter(value => fastNames.includes(`int${value}`));
	// numbers start with a token for two digits, and one of those goes with the next digit if the number has an odd length
	const joinLong = see('long numbers', seesTokens, ...[true, false].map(isAdded => range((2 * (LONG_PAIRS - 1)) - 1, 2).map((count): Rule => {
		const place = Math.ceil(count / 2);
		const isOdd = count % 2 === 1;
		const start = isAdded ? [] : ['long'];
		const startsFor = (value: number): string[] => (isOdd ? [longStarts[place]![Math.floor(value / 10)]!, `digit${value % 10}`] : [longStarts[place]![value]!]);
		const first = replace(`start of number with ${count} more digits${isAdded ? ' to add' : ''}`, firstTwo.map(value => [glyphOf(`int${value}`), glyphsOf([...start, ...startsFor(value)])]));
		const pairsOf = range(Math.floor(count / 2)).map((index): [number, Lookup] => [count - (2 * index) - 1, joinPairs[index]!]);
		return {
			back: isAdded ? [glyphsOf(['+ long'])] : [],
			input: [glyphsOf(firstTwo.map(value => `int${value}`)), ...range(count).map(() => glyphsOf(digitTokens))],
			ahead: [everyFast.filter(glyph => !glyphsOf(digitTokens).includes(glyph))],
			actions: [...pairsOf, [0, first], ...(isOdd ? [[start.length + 1, joinPairs[place - 1]!] satisfies [number, Lookup]] : [])],
		};
	})));
	const lastDigitsOnly = see('values that only need their last digits', seesTokens, [{
		input: [glyphsOf(slots.flatMap(slot => [`id${slot}`, `right id${slot}`]))],
		ahead: [glyphsOf(runnable.filter(name => /^%! e[12]$/.test(name) || (/^%! int\d+$/.test(name) && isByLast('%', slotOf(name)))))],
		actions: [[0, replace('only last digits', slots.flatMap(slot => ['', 'right '].map((side): [number, number[]] => [glyphOf(`${side}id${slot}`), glyphsOf([`${side}last digits id${slot}`])])))]],
	}]);
	const waitingStarts = new Map(logic.map(op => [op, mark(`start of ${op}`)]));
	const waitingEnds = new Map(logic.map(op => [op, mark(`end of ${op}`)]));
	const precedenceOf = (op: string): number => PRECEDENCE.findIndex(ops => ops.includes(op));
	const endsOperand = new Set(runnable.filter(name => /^(?:unused value|give|then|whiledo\d|fordo\d.*|print,|print\)|group\)|arg,|call\)\d+|(?:early store|store|start|read|write|index wait|inserted|add|add part) id\d+|append|\} last|(?:append to|last of) \d|until not|step - id\d+|by|join,|piece,|write\)|text\))$/.test(name)));
	const insertEnd = (position: number): Rule['actions'] => insertBefore(position, operandEnd, [glyphOf(operandEnd)]);
	/** What can be in an operand between its operator and its end: how often something opens, separates and closes. */
	const separators = (most: number): string[] => range(most + 1).map(count => 'i'.repeat(count));
	const shapes = [
		'',
		...separators(GROUP_SIZE).map(inner => `o${inner}c`),
		...separators(1).flatMap(first => separators(1).flatMap(second => separators(1).flatMap(third => [
			`o${first}o${second}c${third}c`,
			...(third === '' ? [`o${first}co${second}c`] : []),
			...separators(1).map(inner => `o${first}o${second}o${inner}cc${third}c`),
		]))),
	];
	const signs = see('minus signs', seesTokens, [{
		back: [glyphsOf(runnable.filter(name => behaviour(name).after.includes('O')))],
		input: [glyphsOf(['-'])],
		actions: [[0, pooled([[glyphOf('-'), glyphsOf(['zero', 'neg'])]])]],
	}]);
	const nameOperands = [UNARY, ...PRECEDENCE].flatMap((ops, group) => {
		const precedence = group - 1;
		const looser = glyphsOf(runnable.filter((name) => {
			const isOperator = waitingOps.includes(name) || name === '+ long' || /^(?!in index).*! (?:id|int|e)\d+$/.test(name);
			return isOperator && precedenceOf(name.replace(/!.*$| long$/, '')) >= precedence;
		}));
		const own = glyphsOf(ops);
		const stops = glyphsOf(runnable.filter(name => endsOperand.has(name) || looser.includes(glyphOf(name))));
		const parts: Record<string, GlyphSet> = { o: glyphsOf(['closed (', 'closed tostring(', ...closedCalls, ...slots.map(slot => `closed index id${slot}`)]), c: glyphsOf(['group)', 'text)', ...callEnds, ...reads]), i: [...looser, glyphOf('arg,')] };
		const find = see(`end operands ${precedence}`, [...parts.o!, ...stops], shapes.map((shape): Rule => {
			return { input: [own, ...[...shape].map(part => parts[part]!), stops], actions: insertEnd(shape.length + 1) };
		}));
		return [
			// the operand of one can end at the next one, so none of them can be part of the rule for another
			see(`find operators ${precedence}`, own, [{ input: [own], actions: [[0, find]] }]),
			see(`name operands ${precedence}`, [...own, glyphOf(operandEnd)], ops.map((op): Rule => {
				const index = binary.indexOf(op === 'neg' ? '-' : op);
				let [start, stop] = [waitingStarts.get(op), waitingEnds.get(op)];
				if (op === 'not') {
					[start, stop] = [glyphOf('closed not'), glyphOf('negation')];
				} else if (index !== -1) {
					[start, stop] = [glyphOf(waits[index]!), glyphOf(takes[index]!)];
				}
				return {
					input: [glyphsOf([op]), glyphsOf([operandEnd])],
					actions: [[1, become(`end of ${op}`, glyphOf(operandEnd), stop!)], [0, become(`start of ${op}`, glyphOf(op), start!)]],
				};
			})),
		];
	});
	const nameLevels = levels.map(level => see(`operators at level ${level}`, [...waitingStarts.values(), ...waitingEnds.values()], logic.map((op, index): Rule => {
		const [start, stop] = [waitingStarts.get(op)!, waitingEnds.get(op)!];
		return {
			input: [[start], [stop]],
			actions: [[1, become(`end ${op} at ${level}`, stop, glyphOf(pops[level]![index]!))], [0, become(`start ${op} at ${level}`, start, glyphOf(pushes[level]![index]!))]],
		};
	})));

	// Calls: which function each is for, how its arguments get there, and what has to be put back after it.
	const [fromAnywhere, fromItself, asLast] = callStages as [string[][], string[][], string[][]];
	const [allDefines, everySelf] = [glyphsOf(namesLike(/^define/)), fromItself.map(stages => stages.at(-1)!)];
	const linkCalls = calls.flatMap((name): Lookup[] => {
		const index = Number(name);
		const [raw, itself, linked] = [`call)${name}`, everySelf[index]!, fromAnywhere[index]!.at(-1)!];
		const own = glyphsOf([`define${name}`]);
		return [
			see(`calls of ${name} from itself`, [...allDefines, ...glyphsOf(['endfunction', raw, itself])], [
				{ back: [[...own, ...glyphsOf([itself])]], input: [glyphsOf([raw])], actions: [[0, rename(raw, itself)]] },
			]),
			see(`calls of ${name}`, [...own, ...glyphsOf([raw, itself, linked])], [
				{ back: [[...own, ...glyphsOf([itself, linked])]], input: [glyphsOf([raw])], actions: [[0, rename(raw, linked)]] },
			]),
		];
	});
	const findTails = see('calls that come last', seesTokens, [{
		input: [glyphsOf(everySelf)],
		ahead: [glyphsOf(['give'])],
		actions: [[0, replace('to last call', functions.map((_, index) => [glyphOf(everySelf[index]!), [glyphOf(asLast[index]!.at(-1)!)]]))]],
	}]);
	const passArguments = calls.flatMap(name => range(PARAMETERS).toReversed().map((parameter): Lookup => {
		const index = Number(name);
		const stagesOf = callStages.map(byFunction => byFunction[index]!.slice(parameter + 1));
		const own = parameters[index]![parameter]!;
		return see(`pass argument ${parameter} to ${name}`, glyphsOf([...own, ...stagesOf.flat()]), slots.map((slot): Rule => {
			return {
				back: [glyphsOf([own[slot]!])],
				input: [glyphsOf(stagesOf.flat())],
				actions: [[0, pooled(stagesOf.flatMap((stages, kind) => stages.map((stage): [number, number[]] => {
					const [before, after] = kind < 2 ? [[saves[kind]![slot]!], [restores[kind]![slot]!]] : [[], []];
					return [glyphOf(stage), glyphsOf([...before, ...(parameter > 0 ? [earlyPasses[slot]!, 'end of arg'] : [passes[slot]!]), callStages[kind]![index]![parameter]!, ...after])];
				})))]],
			};
		}));
	}));
	const everyStage = callStages.flatMap(byFunction => byFunction.flat());
	const pairArguments = range(PARAMETERS).map((round) => {
		const [opened, closed] = [glyphsOf(closedCalls), glyphsOf(everyStage)];
		return see(`pair arguments ${round}`, [...opened, ...closed, ...glyphsOf(['arg,', 'end of arg'])], range(3).map((count): Rule => {
			return {
				input: [glyphsOf(['arg,']), ...range(count).flatMap(() => [opened, closed]), glyphsOf(['end of arg'])],
				actions: [[(2 * count) + 1, rename('end of arg', 'arg from')], [0, rename('arg,', 'arg wait')]],
			};
		}));
	});
	// a function that calls itself runs the same statement again, which would overwrite what waits there
	const startsOrBlocks = glyphsOf(runnable.filter(name => startsStatement(name) || /^(?:print,|then|(?:early store|store|start) id\d+)$/.test(name)));
	const selfStages = glyphsOf(fromItself.flat());
	const holdRules = replace('hold what waits', selfStages.map(glyph => [glyph, [glyphOf('hold'), glyph, glyphOf('unhold')]]));
	const [waitGlyphs, takeGlyphs] = [glyphsOf([...waits, 'arg wait', ...indexWaits, ...plainIndexWaits]), glyphsOf([...takes, 'arg from', ...writes])];
	const holdWaiting = see('calls while something waits', [...waitGlyphs, ...takeGlyphs, ...selfStages, ...startsOrBlocks], [
		{ back: [waitGlyphs], input: [selfStages], actions: [[0, holdRules]] },
		{ input: [selfStages], ahead: [takeGlyphs], actions: [[0, holdRules]] },
		{ back: [[...takeGlyphs, ...selfStages]], input: [selfStages], ahead: [[...waitGlyphs, ...selfStages]], actions: reject },
	]);
	// an operator that waits gets the accumulator ready for its right side, but here that is the result
	const withoutArguments = see('calls without arguments', seesTokens, [{
		back: [glyphsOf(keeping)],
		input: [glyphsOf(closedCalls)],
		ahead: [glyphsOf(['hold', ...everyStage])],
		actions: [[0, replace('no arguments', closedCalls.map(name => [glyphOf(name), glyphsOf([name, 'no arguments'])]))]],
	}]);
	const finishCalls = replace('finish calls', functions.flatMap((_, index) => callStages.flatMap((byFunction, kind) => byFunction[index]!.map((stage): [number, number[]] => [glyphOf(stage), glyphsOf(kind === 2 ? [tailJumps[index]!] : [jumps[index]!, 'site'])]))));
	// the result comes after everything that is put back
	const wayBack = ['site', 'unhold', ...restores.flat()];
	const takeResults = see('take results', seesTokens, [{
		input: [glyphsOf(wayBack)],
		ahead: [glyphsOf(runnable.filter(name => !wayBack.includes(name)))],
		actions: [[0, replace('take result after this', wayBack.map(name => [glyphOf(name), glyphsOf([name, 'take result'])]))]],
	}]);
	const nameSites = sites.map((site) => {
		const toSite = replace(`jump from ${site}`, jumps.map((name, index) => [glyphOf(name), [glyphOf(jumpsTo[index]![site]!)]]));
		const named = (upTo: number): string[] => siteTokens.slice(0, upTo);
		return see(`call ${site}`, [gathered, ...glyphsOf([...jumps, 'site', ...named(SITES)])], [{ back: [[gathered, ...glyphsOf(named(site))]], input: [glyphsOf(jumps), glyphsOf(['site'])], actions: [[1, rename('site', siteTokens[site]!)], [0, toSite]] }]);
	});

	const holdJumps = joinTokens('hold and jump', functions.flatMap((_, index) => sites.map((site): [string[], string] => [['hold', jumpsTo[index]![site]!], holdingJumps[index]![site]!])));
	const leaving = [...jumpsTo.flat(), ...holdingJumps.flat(), ...tailJumps, 'give', 'yield'];
	const leaveOrPause = replace('leave or pause loops', [
		...leaving.map((name): [number, number[]] => [glyphOf(name), glyphsOf([/^(?:give|tail)/.test(name) ? 'leave loops' : 'pause loops', name])]),
		[glyphOf('break'), glyphsOf(['break loop'])],
	]);
	const canLeave = glyphsOf([...leaving, 'break']);
	const inLoops = see('calls in loops', canLeave, [{ input: [canLeave], actions: inOrder(depths.map((depth) => {
		// other loops of the same depth start before they end, and the ones inside this loop are deeper
		const ends_ = glyphsOf(endsAt[depth]!.map(({ name }) => name).filter(name => runnable.includes(name)));
		return see(`is it in loop ${depth}`, [pointsOff[depth]!, ...ends_, ...functionEnd, end], [{ input: [canLeave], ahead: [ends_], actions: [[0, leaveOrPause]] }]);
	})) }]);
	/** HarfBuzz only allows 64 lookups inside each other, and every token goes a bit deeper, so long programs start over from ROOT at times. */
	const [starting, blocks] = [
		glyphsOf(runnable.filter(name => startsStatement(name) && !/^(?:param|;|yield|closed call)/.test(name))),
		glyphsOf(runnable.filter(name => startsStatement(name) && /^(?:if|while|test|for|count|repeat|each)/.test(name))),
	];
	const insertYield = insertBefore(1, 'yield', glyphsOf(['yield']));
	const nextStatement = see('yield before next statement', starting, [{ input: [everyFast, starting], actions: insertYield }]);
	const betweenTokens = see('yields between tokens', seesTokens);
	fill(betweenTokens, [{ input: [[gathered, ...everyFast], ...range(YIELD_TOKENS).map(() => everyFast)], actions: [[YIELD_TOKENS, betweenTokens], [YIELD_TOKENS, nextStatement]] }]);
	const placeYields = [
		see('yields between blocks', blocks, [{ input: range(YIELD_BLOCKS + 1).map(() => blocks), actions: insertBefore(YIELD_BLOCKS, 'yield', glyphsOf(['yield'])) }]),
		see('yields from the start', [gathered], [{ input: [[gathered]], actions: [[0, betweenTokens]] }]),
		see('yields before loops', seesTokens, [
			[glyphsOf(namesLike(/^while\d/))],
			[glyphsOf(namesLike(/^test /)), glyphsOf(namesLike(/^exit\d/))],
		].map((ahead): Rule => {
			return { input: [pointsOff, glyphsOf(['yield'])], ahead, actions: [[1, replace('move yield', [[glyphOf('yield'), []]])], ...insertBefore(0, 'yield', glyphsOf(['yield']))] };
		})),
	];
	/** Tokens that do nothing become part of the one after them, because everything else has to look past them. */
	const joinSilent = joinTokens('join silent tokens', silentPairs);

	const loadsOf = slots.map(slot => glyphsOf([`id${slot}`, conditions[slot]!, ...namesLike(new RegExp(String.raw`^(?:if|while)\d id${slot}$`))]));
	const nameSquares = see('squares', seesTokens, slots.filter(slot => tokens.has(`*! id${slot}`)).map((slot): Rule => {
		return { back: [loadsOf[slot]!], input: [glyphsOf([`*! id${slot}`])], actions: [[0, rename(`*! id${slot}`, squares[slot]!)]] };
	}));
	const beforeValues = glyphsOf(['closed (', ...closedCalls, ...slots.map(slot => `closed index id${slot}`), ...namesLike(/^item (?:sum )?id/)]);
	const nameRight = see('values after operators that wait', seesTokens.filter(glyph => !beforeValues.includes(glyph)), [{
		back: [glyphsOf(keeping)],
		input: [glyphsOf(values)],
		actions: [[0, replace('right value', values.map((name, index) => [glyphOf(name), [glyphOf(rightValues[index]!)]]))]],
	}]);
	const pairs = [...Map.groupBy(runnable.filter(name => behaviour(name).after.length > 0), name => behaviour(name).after.join(''))].map(([after, list]): Rule => {
		const wrong = glyphsOf(runnable.filter(name => !behaviour(name).before.some(position => after.includes(position))));
		return { input: [glyphsOf(list)], ahead: [/[SL]/.test(after) ? wrong : [...wrong, ...pointsOff]], actions: reject };
	});
	const notStarts = glyphsOf(runnable.filter(name => !startsStatement(name)));
	const mentions = slots.map((slot) => {
		const pattern = new RegExp(String.raw`^(?!squared).*(?:\bid|^set)${slot}(?!\d)|^set${slot}$`);
		return runnable.filter(name => pattern.test(name) && !/^(?:param|define)/.test(name));
	});
	/** Where a variable is used, apart from what calls do to parameters. */
	const uses = mentions.map(list => list.filter(name => !/^(?:pass|save|restore) /.test(name)));
	const forgetSaves = slots.map((slot) => {
		const removing = replace(`forget ${slot}`, [...saves, ...restores].map(names => [glyphOf(names[slot]!), []]));
		const [others, own] = callKinds.slice(0, 2).map((_, kind) => [saves, restores].map(names => glyphsOf([names[kind]![slot]!]))) as [number[][], number[][]];
		return see(`what nothing uses after calls ${slot}`, [...others.flat(), ...own.flat(), ...glyphsOf([...uses[slot]!, ...loopEndNames, 'endfunction']), ...allDefines, end], [
			{ input: own, ahead: [functionEnd], actions: [[1, removing], [0, removing]] },
			{ input: others, ahead: [[end]], actions: [[1, removing], [0, removing]] },
		]);
	});
	const checks = [
		see('first token', [...seesTokens, gathered], [{ back: [[gathered]], input: [notStarts], actions: reject }]),
		see('tokens that do not go together', seesTokens, [...pairs, { input: [pointsOff], ahead: [notStarts], actions: reject }]),
		see('values that nothing uses', seesTokens, [{ input: [glyphsOf(runnable.filter(name => name !== 'take result'))], ahead: [glyphsOf([valueEnd])], actions: reject }]),
		// functions are not values
		...calls.map((name) => {
			const [define, use] = [glyphsOf([`define${name}`]), glyphsOf([...uses[Number(name)]!, `define${name}`])];
			return see(`function ${name} as a value`, use, [{ back: [use], input: [define], actions: reject }, { input: [define], ahead: [use], actions: reject }]);
		}),
		...slots.map((slot) => {
			const [early, ends_] = [earlyStores[slot]!, [...stores, ...firstStores, ...lateStores]];
			const later = glyphsOf(mentions[slot]!.filter(name => name !== early && !ends_.includes(name)));
			const storeLater = replace(`store ${slot} later`, stores.map((name, other) => [glyphOf(name), glyphsOf([firstStores[other]!, lateStores[slot]!])]));
			return see(`${slot} in later value`, [...later, ...glyphsOf([early, ...ends_])], range(4, 1).map((count): Rule => {
				return {
					input: [glyphsOf([early]), ...range(count).map(() => later), glyphsOf(stores)],
					actions: [[count + 1, storeLater], [0, rename(early, earlyWaits[slot]!)]],
				};
			}), [{ input: [glyphsOf([early]), later], actions: reject }]);
		}),
	];

	const addMemory = (name: string, glyphs: number[]): Lookup => replace(`add ${name}`, [[end, [end, ...glyphs]]]);
	const ifNeeded = (name: string, users: string[], glyphs: number[]): Lookup => see(`needs ${name}`, [end, ...glyphsOf(users)], [{ back: [glyphsOf(users)], input: [[end]], actions: [[0, addMemory(name, glyphs)]] }]);
	const usesCells = [
		...stores,
		...lateStores,
		...loopDos.flat(),
		'print)',
		'write)',
		'give',
		valueEnd,
		...namesLike(/^print id/),
		...[...decisions, ...itemTests].flatMap(([list]) => list),
		...writes,
		...insertions,
		...addedLast,
		...totals.flatMap(({ joins }) => joins),
		...printedTexts,
		...namesLike(/^swap /),
		...fastInstructions.filter(({ first, target, loop }) => target !== undefined && loop === undefined && first.startsWith('id')).map(({ name }) => name),
	].filter(name => runnable.includes(name) && !countingTokens.includes(name));
	/** Values that do not have a rule for each go through the cell for operands. */
	const operandUsers = glyphsOf(runnable.filter(name => /! id|^(?:test|id).* \S+ id|^id\d+, |^fordo\d+ id|^step [+-] id|^(?:total|returned) \S+ id|^(?:%|\/\/) from|^held/.test(name) && !name.startsWith('squared')));
	const [enders, keepers] = [glyphsOf(usesCells), glyphsOf([...keeping, ...itemTests.flatMap(([list]) => list)])];
	// what follows one of these can be another one, so none of them can be part of the rule for another
	const addCells = [
		see('cells after statements', enders, [{ input: [enders], actions: [[0, see('cells before next token', seesTokens, [{ input: [enders, everyFast], actions: insertBefore(1, 'cells', [idle]) }])]] }]),
		see('cells for operands', operandUsers, [{ input: [operandUsers], actions: [[0, see('one operand cell', [idleOperand, idle], [{ input: [operandUsers, [idle]], actions: [[1, replace('one operand cell', [[idle, [idleOperand, idle]]])]] }])]] }]),
		see('cells for waiting values', keepers, [{ input: [keepers], actions: [[0, see('one more cell', [idle], [{ input: [keepers, [idle]], actions: [[1, replace('one more cell', [[idle, [idle, idle]]])]] }])]] }]),
		replace('add counters', counting.length > 0 ? ends.filter(loop => isCounting(loop)).map(({ off }) => [off, [off, idleLow, idleHigh]]) : []),
	];
	// HarfBuzz abandons a rule that adds more than about 60 glyphs, so these start as one
	const [output, longOutput] = [mark('output'), mark('long output')];
	const [stack, deepStack, farStack, deepFarStack] = [mark('stack'), mark('deep stack'), mark('far stack'), mark('deep far stack')];
	const arrayMarks = arrays.map(index => mark(`array ${index}`));
	// a lookup sees either all of the text or none of it, and all of it is in between
	const roomyEnd = mark('end of text with room');
	const longSeed = mark('seed for long output');
	const chooseRoom: Lookup[] = [
		{ ...see('look for room', [textEnd], [{ input: [[textEnd]], ahead: range(LONG_OUTPUT_SPACES).map(() => [trailingSpace]), actions: [[0, become('room', textEnd, roomyEnd)]] }]), seesText: true },
		see('choose room', [padding.seed, output, roomyEnd], [{ input: [[padding.seed], [output]], ahead: [[roomyEnd]], actions: [[1, become('long output', output, longOutput)], [0, become('long padding', padding.seed, longSeed)]] }]),
	];
	const makeRoom = replace('make room', [
		[roomyEnd, [textEnd]],
		...([[output, OUTPUT_SIZE], [longOutput, LONG_OUTPUT_SIZE]] as const).map(([glyph, size]): [number, number[]] => [glyph, [...range(size).map(() => blank), line]]),
		...arrays.map((index): [number, number[]] => [arrayMarks[index]!, [unusedSizes[index]!, ...range(ARRAY_SIZE).map(() => idleItems[index]!), spares[index]!, arrayWalls[index]!]]),
		...([[stack, FEW_CELLS], [deepStack, NEAR_CELLS]] as const).map(([glyph, size]): [number, number[]] => [glyph, [stackTop, ...range(size).map(() => idleStack), stackWall]]),
		[farStack, []],
		[deepFarStack, [farEnd, ...range(FAR_GROUPS).flatMap(() => cellGroup)]],
	]);
	const stackUsers = [...jumpsTo.flat(), ...holdingJumps.flat(), ...tailJumps, ...namesLike(/^define/), ...joinedDefines.flat()];
	/** Digits for the same power are next to each other, because that is how numbers move from one register to another. */
	const digitsNeeded = (register: string, users: string[]): Lookup => {
		const beforeOperand = replace(`add digits of ${register}`, digitPlaces.map((index) => {
			const next = digit(OPERAND!, index, 0);
			return [next, [digit(register, index, 0), next]];
		}));
		return see(`needs digits of ${register}`, [end, ...glyphsOf(users), ...allDigits(OPERAND!).flat()], [{
			back: [glyphsOf(users)],
			input: [[end], ...allDigits(OPERAND!)],
			actions: digitPlaces.toReversed().map(index => [index + 1, beforeOperand]),
		}]);
	};
	const [everyDefine, everyJump] = [[...namesLike(/^define/), ...joinedDefines.flat()], [...jumpsTo.flat(), ...holdingJumps.flat()]].map(list => glyphsOf(list)) as [number[], number[]];
	// larger numbers have to get past the whole stack, and it only fills up if functions call others
	const deepen = see('deepen stack', [stack, farStack], [{ input: [[gathered], [stack], [farStack]], actions: [[2, become('deep far stack', farStack, deepFarStack)], [1, become('deep stack', stack, deepStack)]] }]);
	const deepCalls = see('calls in functions', [...everyDefine, ...everyJump, ...functionEnd], functions.map((_, count): Rule => {
		return { input: [[gathered], ...range(count).flatMap(() => [everyDefine, functionEnd]), everyDefine, everyJump], actions: [[0, deepen]] };
	}));
	/** Most programs do not have any of these, and each thing that one could need takes a look at all of its tokens. */
	const onlyWith = (name: string, users: string[], lookups: Lookup[]): Lookup => see(`needs ${name}`, [end, ...glyphsOf(users)], [{ back: [glyphsOf(users)], input: [[end]], actions: inOrder(lookups) }]);
	const [usualSlots, otherSlots] = [slots.slice(0, 3), slots.slice(3)];
	const memory = [
		addMemory('output', [output]),
		// larger numbers would have to get past these if they were with the rest of the stack
		ifNeeded('far stack', stackUsers, [farStack]),
		addMemory('digits', [...digitPlaces.flatMap(index => [digit(OPERAND!, index, 0), digit(ACC!, index, 0)]), math.rests[0]!, math.digitWall]),
		...usualSlots.map(slot => digitsNeeded(variables[slot]!, mentions[slot]!)),
		onlyWith('digits of other variables', otherSlots.flatMap(slot => mentions[slot]!), otherSlots.map(slot => digitsNeeded(variables[slot]!, mentions[slot]!))),
		digitsNeeded(result, stackUsers),
		digitsNeeded(WAITING!, keeping),
		ifNeeded('digits of a factor', runnable.filter(name => /\* (?:from|result)|\*!? id\d+|^squared/.test(name)), digitPlaces.map(index => digit(FACTOR, index, 0))),
		ifNeeded('stack', stackUsers, [cell(result, 'nil'), variableWalls.at(-1)!, stack]),
		addMemory('state', [toStart[0]!, stateWall]),
		...arrays.toReversed().map(index => ifNeeded(ITEMS[index]!, [lasts[index]!, empties[index]!, textLasts[index]!], [arrayMarks[index]!])),
	];
	const withoutCells = new Set([...countingTokens, ...nearAt.values().flatMap(({ names: changing }) => changing), ...ends.map(({ name }) => name)]);
	/** Everything has to be in front of what it uses, so a variable goes right after the last statement with it, and its cells. */
	const addVariables = slots.map((slot) => {
		const [own, home] = [glyphsOf(mentions[slot]!), (position: number): Rule['actions'] => insertBefore(position, variables[slot]!, [cell(variables[slot]!, 'nil'), variableWalls[slot]!])];
		const isAlone = (name: string): boolean => withoutCells.has(name);
		const [alone, others] = [mentions[slot]!.filter(name => isAlone(name)), mentions[slot]!.filter(name => !isAlone(name))].map(list => glyphsOf(list)) as [number[], number[]];
		const afterCells = see(`${slot} after cells`, [idle, ...seesTokens], range(MOST_CELLS, 1).map((count): Rule => {
			return { input: [...range(count).map(() => [idle]), everyFast], actions: home(count) };
		}));
		return see(`place variable ${slot}`, [...own, end], [
			{ input: [alone], ahead: [[end]], actions: [[0, see(`${slot} before next token`, seesTokens, [{ input: [own, everyFast], actions: home(1) }])]] },
			{ input: [others], ahead: [[end]], actions: [[0, see(`${slot} after statement`, [idle], [{ input: [own, [idle]], actions: [[1, afterCells]] }])]] },
		]);
	});
	const [started, abandoned] = [mark('start fast'), mark('start abandoned')];
	const unready = [
		...unsupported,
		...glyphsOf(['break', ',', ')', 'print(', '(', operandEnd, 'arg,', 'end of arg', 'site', 'return', '..', 'text {', 'text }', ...textSets, 'io.write(', 'tostring(', 'not', 'neg', 'by', ...jumps, ...callEnds, ...everyStage, ...waitingOps, '{', '}', ']', ']=', ...tableTokens, ...namesLike(/^(?:(?:fordo|endfor)\d|(?:call|index id|insert id)\d+)$/)].filter(name => name !== 'return')),
		...waitingStarts.values(),
		...waitingEnds.values(),
		rejected,
	];
	const start = see('start fast', [gathered, end, ...unready], [{ input: [[gathered], [end]], actions: [...inOrder(memory, 1), [0, deepCalls], [0, replace('put root', [[gathered, [started, newline, roots[0]!]]])]] }]);

	const printedStrings = strings.map(name => printedWords.get(name)!);
	/** Takes the place of the last thing in front of the output, so that the output does not have to look for the start. */
	const dropped = mark('output to drop');
	const removing = replace('remove', [newline, line, dropped, ...outputs].map(glyph => [glyph, []]));
	const abandon = see('abandon', [started, math.digitWall], [{
		input: [[started], [math.digitWall]],
		actions: [[1, become('drop', math.digitWall, dropped)], [0, become('abandon', started, abandoned)]],
	}]);
	/** Values that did not fit are missing from the output, and then there is less room left than one can need. */
	const roomLeft = range(OUTPUT_PER_VALUE).map(() => [blank]);
	const ifRoomLeft = (name: string, seen: number[], ...rules: Rule[]): Lookup => see(name, [started, ...seen, blank, line], [...rules, { input: [[started]], actions: [[0, abandon]] }]);
	const finish = ifRoomLeft(
		'finish',
		printedStrings,
		{ input: [[started]], ahead: roomLeft, actions: [[0, become('finished without strings', started, finishedWithoutStrings)]] },
		{ input: [[started]], ahead: [printedStrings], actions: [[0, ifRoomLeft('finish strings', [], { input: [[started]], ahead: roomLeft, actions: [[0, replace('finished', [[started, finished]])]] })]] },
	);
	const judge = see('judge', [started, ...states], [
		{ input: [[started], [isDone]], actions: [[0, finish]] },
		{ input: [[started]], actions: [[0, abandon]] },
	]);
	const dropOutput = see('drop output', [dropped, math.digitWall, ...outputs], [{ back: [[dropped]], input: [outputs], actions: [[0, removing]] }]);
	/** This runs when nothing is left between these. Before that, the end of the output is behind all of the room for it. */
	const dropLine: Lookup = { name: 'drop end of output', rules: [{ input: [[dropped], [line]], actions: [[1, removing], [0, removing]] }] };
	const dropNewline: Lookup = { name: 'drop newline', rules: [{ back: [[abandoned]], input: [[newline]], actions: [[0, removing]] }] };
	const original = (name: string): number[] => {
		const pair = /^pair\d (\d+)$/.exec(name);
		if (pair) {
			return [`digit${Math.floor(Number(pair[1]) / 10)}`, `digit${Number(pair[1]) % 10}`].map(part => token(part));
		}
		const joined = silentPairs.find(([, to]) => to === name);
		if (joined) {
			return joined[0].flatMap(part => original(part));
		}
		const from = added.has(name) ? added.get(name)!.from : name;
		if (from === undefined) {
			return [];
		}
		return added.has(from) ? original(from) : [token(from)];
	};
	const spell = (text: string): number[] => [...text].map(char => characters.get(char)!);
	const [space] = spell(' ');
	const cleanUp = replace('put back', [
		...[...math.registers.flatMap(register => wholeOf(register)), ...math.withDigits.flatMap(register => allDigits(register).flat()), ...stackTops, farEnd, ...siteMarks, ...poppedSites, stateWall, stackWall, ...unusedSizes, ...sizes.flat(), ...arrayWalls, ...idleItems, ...holes, ...spares, idleOperand, idle, idleStack, ...rounds, idleLow, idleHigh, ...states, ...math.rests, math.digitWall, ...variableWalls, blank, ...roots, rejected, gap, yielding].map((glyph): [number, number[]] => [glyph, []]),
		...deadPoints.map((glyph, depth): [number, number[]] => [glyph, [pointsOff[depth]!]]),
		...added.keys().map((name): [number, number[]] => [glyphOf(name), original(name)]),
		...ends.flatMap(({ name, active, paused }) => [active, paused].map((glyph): [number, number[]] => [glyph, original(name)])),
		...logic.flatMap((op): [number, number[]][] => [[waitingStarts.get(op)!, [token(op)]], [waitingEnds.get(op)!, []]]),
		...leading.map((glyph, value): [number, number[]] => [glyph, spell(String(value))]),
		...padded.map((glyph, value): [number, number[]] => [glyph, spell(String(value).padStart(2, '0'))]),
		...closing.map((glyph, value): [number, number[]] => [glyph, [...spell(String(value).padStart(2, '0')), newline]]),
		...printedSmall.map((glyph, index): [number, number[]] => [glyph, [...spell(String(index + SMALL_FIRST!)), newline]]),
		...[...printedWords].map(([word, glyph]): [number, number[]] => [glyph, [...(strings.includes(word) ? [references[strings.indexOf(word)]!] : spell(word)), newline]]),
		[minusSign, spell('-')],
		[onlyNewline, [newline]],
		[abandoned, [gathered]],
		[padding.glyph, []],
	]);
	const joinLines: Lookup = { name: 'join lines', rules: [
		{ input: [[newline], [tab]], actions: [[1, become('space', tab, space!)], [0, removing]] },
		{ input: [[newline], [noNewline]], actions: [[1, removing], [0, removing]] },
	] };
	return {
		lookups: [
			...range(GROUP_DEPTH).map(() => {
				return { ...pairUp };
			}),
			nameParameters,
			emptyTables,
			...keepTotals,
			...growTexts,
			...nameTables,
			placeItems,
			...nameLoops,
			splitConditions,
			blockStarts,
			nameTargets,
			nameStores,
			endValues,
			nameValues,
			replace('operators', namesLike(/^\S+!$/).map(name => [token(name), [token(name.slice(0, -1))]])),
			guardLoops,
			...checkPieces,
			signs,
			splitPlus,
			splitLiterals,
			joinLong,
			...nameOperands,
			...nameLevels,
			...linkCalls,
			findTails,
			...passArguments,
			...pairArguments,
			holdWaiting,
			withoutArguments,
			finishCalls,
			startTotals,
			takeResults,
			...forgetSaves,
			...nameSites,
			...checks,
			holdJumps,
			...placeYields,
			inLoops,
			nameSquares,
			nameRight,
			lastDigitsOnly,
			joinSilent,
			start,
			...addCells,
			...addVariables,
			...chooseRoom,
			makeRoom,
			see('run fast', [...roots, padding.seed, longSeed], [
				// with less padding than there is room for output, the distance to some of it would cost more than without any
				padding.ruleFor(OUTPUT_SIZE),
				padding.ruleFor(LONG_OUTPUT_SIZE, longSeed),
				{ input: [roots], actions: inOrder(goOnFrom) },
			]),
			judge,
			dropOutput,
			dropNewline,
			cleanUp,
			dropLine,
			joinLines,
		],
		starts: [started, abandoned],
	};
}
