/** Puts the font together: the letters, the layout rules that run Lua, and the colours. */
import fs from 'node:fs';
import path from 'node:path';

import {
	SourceFont,
	TEXT_COLOR,
	buildColor,
	drawShape,
	drawText,
	readWoff,
	reference,
	writeFont,
} from './font.ts';
import {
	CHARACTERS,
	OUT_OF_FUEL,
	VARIANTS,
	buildLua,
	likelihood,
	rarity,
} from './lua.ts';
import { buildGdef, buildGpos, buildGsub } from './otl.ts';

import type {
	ColorLayer,
	Contour,
	Outline,
	Rgb,
} from './font.ts';
import type { Variant } from './lua.ts';
import type { Exit, LayoutStats } from './otl.ts';

const root = path.resolve(import.meta.dirname, '..');
const sourceFile = path.join(root, 'node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff');

const COLORS: Partial<Record<Variant, number>> = { double: 0, single: 0, comment: 1, block: 1, output: 2, error: 3, keyword: 4 };
const LIGHT: Rgb[] = [[0x0A, 0x72, 0x3C], [0x7A, 0x7F, 0x8C], [0x1D, 0x4E, 0xD8], [0xC0, 0x26, 0x26], [0x7A, 0x36, 0xB1], [0x1B, 0x8A, 0x3E], [0x7F, 0x2D, 0x1B], [0xA9, 0x52, 0x38], [0xCB, 0x8E, 0x74], [0xE6, 0xC9, 0xB9]];
const DARK: Rgb[] = [[0x8F, 0xD6, 0x94], [0x7D, 0x85, 0x99], [0xF2, 0xD4, 0x7C], [0xFF, 0x8A, 0x80], [0xC9, 0xA6, 0xF5], [0x8F, 0xD6, 0x94], [0xEE, 0x94, 0x64], [0xB8, 0x64, 0x40], [0x7C, 0x45, 0x32], [0x48, 0x2F, 0x29]];

/** The middle of a capital letter, which shapes are centered on, and half the size of a square. */
const [MIDDLE_X, MIDDLE_Y, HALF] = [300, 365, 270];
const pointsAround = (count: number, radius: number, firstAngle: number): Contour => Array.from({ length: count }, (_, index) => {
	const angle = firstAngle - (2 * Math.PI * index / count);
	return [Math.round(MIDDLE_X + (radius * Math.cos(angle))), Math.round(MIDDLE_Y + (radius * Math.sin(angle)))];
});
/** Blocks fill their cell and a little more, or lines would show where they meet. */
const BLEED = 60;
const rectangle = (left: number, bottom: number, right: number, top: number): Contour => [[left, bottom], [left, top], [right, top], [right, bottom]];
const dither = (isFilled: (column: number, row: number) => boolean): Contour[] => Array.from({ length: 32 }, (_, index): [number, number] => [index % 4, Math.floor(index / 4)])
	.filter(([column, row]) => isFilled(column, row))
	.map(([column, row]) => rectangle(150 * column, (165 * row) - 300, 150 * (column + 1), (165 * (row + 1)) - 300));
/** Characters that the source font does not have. */
const SHAPES: Record<string, { contours: Contour[]; isRound?: boolean; }> = {
	'■': { contours: [pointsAround(4, HALF * Math.SQRT2, Math.PI / 4)] },
	'◆': { contours: [pointsAround(4, 300, Math.PI / 2)] },
	'●': { contours: [pointsAround(8, HALF / Math.cos(Math.PI / 8), Math.PI / 8)], isRound: true },
	'█': { contours: [rectangle(-BLEED, -300 - BLEED, 600 + BLEED, 1020 + BLEED)] },
	'▓': { contours: dither((column, row) => row % 2 === 0 || column % 2 === 0) },
	'▒': { contours: dither((column, row) => (column + row) % 2 === 0) },
	'░': { contours: dither((column, row) => row % 2 === 0 && (column + (row / 2)) % 2 === 0) },
};
/** Shapes are for drawing with, so they are printed in colours of their own. */
const SHAPE_COLORS: Record<string, number> = { '·': 1, '■': 5, '◆': 5, '●': 3, '█': 6, '▓': 7, '▒': 8, '░': 9 };
/** Printed shades are solid, because a pattern this fine flickers at most sizes. */
const SHADES = '▓▒░';

/** Keeping lookups up to this rarity separate covers most calls. Raising it makes programs faster, but leaves less room for new lookups. */
const COMMON_RARITY = 0;

export interface MoonotypeFont {
	bytes: Uint8Array;
	/** What each glyph is, for tests and debugging. The font itself does not carry these. */
	names: string[];
	lookupNames: string[];
	stats: LayoutStats & { glyphs: number; };
}

export function buildFont(): MoonotypeFont {
	const source = new SourceFont(readWoff(fs.readFileSync(sourceFile)));
	const outlines = source.outlines(CHARACTERS.map(char => (char in SHAPES ? ' ' : char)));
	for (const [char, { contours, isRound }] of Object.entries(SHAPES)) {
		outlines[CHARACTERS.indexOf(char) + 1] = drawShape(outlines[1]!.advance, contours, isRound);
	}
	const characters = new Map(CHARACTERS.map((char, index) => [char, index + 1]));
	const lua = buildLua(outlines.length, characters);
	const { names, marks } = lua.machine;
	for (const [char, glyph] of characters) {
		names[glyph] = `plain ${char}`;
	}

	while (outlines.length < names.length) {
		outlines.push({ advance: 0, bearing: 0, glyf: new Uint8Array() });
	}
	const addGlyph = (name: string, outline: Outline): number => {
		names.push(name);
		outlines.push(outline);
		return outlines.length - 1;
	};
	const letter = (char: string): { glyph: number; outline: Outline; } => {
		const glyph = characters.get(char)!;
		return { glyph, outline: outlines[glyph]! };
	};
	const colored = new Map<number, ColorLayer[]>();
	for (const variant of VARIANTS) {
		for (const [char, glyph] of lua.variants[variant]) {
			const original = characters.get(char)!;
			outlines[glyph] = reference(original, outlines[original]!);
			const isOpenQuote = variant === 'identifier' && /["']/.test(char);
			let color = isOpenQuote ? COLORS.double : COLORS[variant];
			if (variant === 'output') {
				color = SHAPE_COLORS[char] ?? color;
			}
			if (color === undefined || ' ()'.includes(char)) {
				continue;
			}
			const isShade = variant === 'output' && SHADES.includes(char);
			colored.set(glyph, [{ layer: isShade ? characters.get('█')! : original, color }]);
		}
	}

	const layers = new Map<string, number>();
	// Firefox draws a glyph that is its own layer in the wrong palette, so each part gets a glyph for its layer
	for (const [glyph, drawing] of lua.drawings) {
		outlines[glyph] = drawText(drawing.map(({ text }) => text).join(''), letter);
		if (!drawing.some(({ variant }) => variant)) {
			continue;
		}
		let x = 0;
		colored.set(glyph, drawing.filter(({ text }) => text !== ' ').map(({ text, variant }) => {
			const color = COLORS[variant!] ?? TEXT_COLOR;
			const name = `layer ${text} at ${x}`;
			const layer = (x === 0 ? characters.get(text) : undefined) ?? layers.get(name) ?? addGlyph(name, drawText(text, letter, x));
			layers.set(name, layer);
			x = outlines[layer]!.advance;
			return { layer, color };
		}));
	}
	const lineHeight = source.ascender - source.descender;
	const message = addGlyph('message', { ...drawText(`error: ${OUT_OF_FUEL}`, letter, 0, -lineHeight), advance: 0 });
	for (const glyph of lua.outOfFuel) {
		outlines[glyph] = reference(message, outlines[message]!);
		colored.set(glyph, [{ layer: message, color: COLORS.error! }]);
	}

	const oddsByName = new Map<string, number>();
	const oddsOf = (glyph: number): number => {
		const name = names[glyph]!.replace(/^[^=]*=/, '');
		const odds = oddsByName.get(name) ?? 1 / likelihood(name);
		oddsByName.set(name, odds);
		return odds;
	};
	const { gsub, markSets, stats, lookupNames } = buildGsub(lua.topLevel, 'calt', {
		glyphs: lua.machine.opcodes,
		setters: lua.machine.opcodeSetters,
		isCommon: ({ name }) => rarity(name) <= COMMON_RARITY,
	}, oddsOf);
	const width = outlines[1]!.advance;
	const printed = [...lua.variants.output.values(), ...lua.variants.error.values()];
	const exits = new Map<number, Exit>(printed.map(glyph => [glyph, [width, 0]]));
	const advances = new Map<number, number>();
	for (const [glyph, count] of lua.newlines) {
		advances.set(glyph, -count * width);
		exits.set(glyph, [-count * width, -lineHeight]);
	}
	for (const [glyph, count] of lua.tabs) {
		outlines[glyph] = { ...outlines[glyph]!, advance: count * width };
		exits.set(glyph, [count * width, 0]);
	}
	for (const [glyph, count] of lua.returns) {
		advances.set(glyph, -count * width);
	}
	const classes = new Map(names.keys().map((glyph): [number, number] => [glyph, marks.has(glyph) ? 3 : 1]));
	const { colr, cpal } = buildColor(colored, [LIGHT, DARK]);

	const bytes = writeFont({
		source,
		outlines,
		characters: new Map([...characters].map(([char, glyph]) => [char.codePointAt(0)!, glyph])),
		family: 'Moonotype',
		license: 'SIL Open Font License 1.1. Letters from JetBrains Mono.',
		extra: new Map([
			['COLR', colr],
			['CPAL', cpal],
			['GDEF', buildGdef(classes, markSets)],
			['GPOS', buildGpos(advances, exits)],
			['GSUB', gsub],
		]),
	});
	return { bytes, names, lookupNames, stats: { ...stats, glyphs: names.length } };
}
