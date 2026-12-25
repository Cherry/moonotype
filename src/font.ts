/** Reads outlines from a WOFF font and writes a new TrueType font with extra glyphs and tables. */
import zlib from 'node:zlib';

import { Bytes } from './otl.ts';

export type Tables = Map<string, Uint8Array>;

function view(bytes: Uint8Array): DataView {
	return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function readWoff(file: Uint8Array): Tables {
	const data = view(file);
	if (data.getUint32(0) !== 0x77_4F_46_46) {
		throw new Error('not a WOFF 1 file');
	}
	const tables: Tables = new Map();
	for (let i = 0; i < data.getUint16(12); i++) {
		const entry = 44 + (20 * i);
		const tag = Buffer.from(file.subarray(entry, entry + 4)).toString('latin1');
		const offset = data.getUint32(entry + 4);
		const stored = file.subarray(offset, offset + data.getUint32(entry + 8));
		const isCompressed = stored.length < data.getUint32(entry + 12);
		tables.set(tag, new Uint8Array(isCompressed ? zlib.inflateSync(stored) : stored));
	}
	return tables;
}

function readCmap(cmap: Uint8Array): (codepoint: number) => number {
	const data = view(cmap);
	for (let i = 0; i < data.getUint16(2); i++) {
		const at = data.getUint32(8 + (8 * i));
		if (data.getUint16(at) !== 4) {
			continue;
		}
		const segments = data.getUint16(at + 6) / 2;
		return (codepoint) => {
			for (let segment = 0; segment < segments; segment++) {
				if (codepoint > data.getUint16(at + 14 + (2 * segment))) {
					continue;
				}
				const start = data.getUint16(at + 16 + (2 * (segments + segment)));
				if (codepoint < start) {
					return 0;
				}
				const delta = data.getUint16(at + 16 + (2 * ((2 * segments) + segment)));
				const rangeAt = at + 16 + (2 * ((3 * segments) + segment));
				const range = data.getUint16(rangeAt);
				if (range === 0) {
					return (codepoint + delta) & 0xFF_FF;
				}
				const glyph = data.getUint16(rangeAt + range + (2 * (codepoint - start)));
				return glyph === 0 ? 0 : (glyph + delta) & 0xFF_FF;
			}
			return 0;
		};
	}
	throw new Error('no format 4 cmap');
}

const ARG_WORDS = 0x00_01;
const ARGS_ARE_XY = 0x00_02;
const HAS_SCALE = 0x00_08;
const MORE_COMPONENTS = 0x00_20;
const HAS_XY_SCALE = 0x00_40;
const HAS_2X2 = 0x00_80;
const HAS_INSTRUCTIONS = 0x01_00;

function componentSize(flags: number): number {
	let size = flags & ARG_WORDS ? 8 : 6;
	if (flags & HAS_SCALE) {
		size += 2;
	} else if (flags & HAS_XY_SCALE) {
		size += 4;
	} else if (flags & HAS_2X2) {
		size += 8;
	}
	return size;
}

/** Copies one outline without its hinting, pointing composite parts at their new glyph ids. */
function copyOutline(glyph: Uint8Array, remap: (id: number) => number): Uint8Array {
	if (glyph.length === 0) {
		return glyph;
	}
	const data = view(glyph);
	const contours = data.getInt16(0);
	if (contours >= 0) {
		const lengthAt = 10 + (2 * contours);
		const instructions = data.getUint16(lengthAt);
		return new Bytes()
			.append(glyph.subarray(0, lengthAt))
			.u16(0)
			.append(glyph.subarray(lengthAt + 2 + instructions))
			.done();
	}
	const bytes = new Bytes().append(glyph.subarray(0, 10));
	let at = 10;
	let flags = MORE_COMPONENTS;
	while (flags & MORE_COMPONENTS) {
		flags = data.getUint16(at);
		const size = componentSize(flags);
		bytes.u16(flags & ~HAS_INSTRUCTIONS).u16(remap(data.getUint16(at + 2))).append(glyph.subarray(at + 4, at + size));
		at += size;
	}
	return bytes.done();
}

export interface Outline {
	advance: number;
	bearing: number;
	glyf: Uint8Array;
}

/** An outline that draws another glyph, so recoloured copies of a letter cost a few bytes. */
export function reference(glyph: number, original: Outline): Outline {
	if (original.glyf.length === 0) {
		return original;
	}
	const glyf = new Bytes().i16(-1).append(original.glyf.subarray(2, 10))
		.u16(ARGS_ARE_XY)
		.u16(glyph)
		.u8(0)
		.u8(0)
		.done();
	return { ...original, glyf };
}

/** TrueType rasterizers can overflow on coordinates past this. */
const MAX_COORDINATE = 16383;

/** One line of text as a single outline, made of references to the letters. */
export function drawText(text: string, letter: (char: string) => { glyph: number; outline: Outline; }, x = 0, y = 0): Outline {
	const parts = new Bytes();
	const box = [Infinity, Infinity, -Infinity, -Infinity];
	let pen = x;
	const letters = [...text].map(char => letter(char));
	const inked = letters.filter(({ outline }) => outline.glyf.length > 0);
	for (const [index, { glyph, outline }] of letters.entries()) {
		if (outline.glyf.length > 0) {
			const isLast = inked.at(-1) === letters[index];
			parts.u16(ARG_WORDS | ARGS_ARE_XY | (isLast ? 0 : MORE_COMPONENTS)).u16(glyph).i16(pen)
				.i16(y);
			const [left, bottom, right, top] = [2, 4, 6, 8].map(at => view(outline.glyf).getInt16(at)) as [number, number, number, number];
			box[0] = Math.min(box[0]!, left + pen);
			box[1] = Math.min(box[1]!, bottom + y);
			box[2] = Math.max(box[2]!, right + pen);
			box[3] = Math.max(box[3]!, top + y);
		}
		pen += outline.advance;
	}
	if (box[2]! > MAX_COORDINATE) {
		throw new Error(`too wide for one glyph: ${text}`);
	}
	const glyf = new Bytes().i16(-1);
	for (const edge of box) {
		glyf.i16(edge);
	}
	return { advance: pen, bearing: box[0]!, glyf: glyf.append(parts.done()).done() };
}

/** A closed shape for a character that the source font does not have. The points of a round one pull on its edge, and are not on it. */
export type Contour = [x: number, y: number][];

export function drawShape(advance: number, contours: Contour[], isRound = false): Outline {
	const points = contours.flat();
	const [xs, ys] = [points.map(([x]) => x), points.map(([, y]) => y)] as const;
	const glyf = new Bytes().i16(contours.length).i16(Math.min(...xs))
		.i16(Math.min(...ys))
		.i16(Math.max(...xs))
		.i16(Math.max(...ys));
	let last = -1;
	for (const contour of contours) {
		last += contour.length;
		glyf.u16(last);
	}
	glyf.u16(0)
		.append(new Uint8Array(points.length).fill(isRound ? 0 : 1));
	for (const coordinates of [xs, ys]) {
		for (const [index, value] of coordinates.entries()) {
			glyf.i16(value - (coordinates[index - 1] ?? 0));
		}
	}
	return { advance, bearing: Math.min(...xs), glyf: glyf.done() };
}

export class SourceFont {
	private readonly glyphFor: (codepoint: number) => number;
	readonly tables: Tables;
	readonly ascender: number;
	readonly descender: number;

	constructor(tables: Tables) {
		this.tables = tables;
		this.glyphFor = readCmap(tables.get('cmap')!);
		this.ascender = view(tables.get('hhea')!).getInt16(4);
		this.descender = view(tables.get('hhea')!).getInt16(6);
	}

	private raw(id: number): Outline {
		const loca = view(this.tables.get('loca')!);
		const isLong = view(this.tables.get('head')!).getInt16(50) === 1;
		const offset = (index: number): number => (isLong ? loca.getUint32(4 * index) : 2 * loca.getUint16(2 * index));
		const hmtx = view(this.tables.get('hmtx')!);
		const metrics = view(this.tables.get('hhea')!).getUint16(34);
		// glyphs past the last full entry share its advance, and have only a bearing
		const full = Math.min(id, metrics - 1);
		const bearingAt = id < metrics ? 2 : 4 + (2 * (id - metrics));
		return {
			advance: hmtx.getUint16(4 * full),
			bearing: hmtx.getInt16((4 * full) + bearingAt),
			glyf: this.tables.get('glyf')!.subarray(offset(id), offset(id + 1)),
		};
	}

	/** The outlines for .notdef and these characters, followed by any parts that composites among them need. */
	outlines(characters: string[]): Outline[] {
		const ids = [0];
		for (const char of characters) {
			const id = this.glyphFor(char.codePointAt(0)!);
			if (id === 0) {
				throw new Error(`the source font has no ${JSON.stringify(char)}`);
			}
			ids.push(id);
		}
		const outlines: Outline[] = [];
		// ids grows as composites ask for their parts
		for (const id of ids) {
			const raw = this.raw(id);
			const glyf = copyOutline(raw.glyf, (part) => {
				if (!ids.includes(part)) {
					ids.push(part);
				}
				return ids.indexOf(part);
			});
			outlines.push({ ...raw, glyf });
		}
		return outlines;
	}
}

function buildCmap(characters: Map<number, number>): Uint8Array {
	const segments: [start: number, end: number, delta: number][] = [];
	for (const [codepoint, glyph] of [...characters].toSorted(([first], [second]) => first - second)) {
		const last = segments.at(-1);
		const delta = (glyph - codepoint) & 0xFF_FF;
		if (last && last[1] === codepoint - 1 && last[2] === delta) {
			last[1] = codepoint;
		} else {
			segments.push([codepoint, codepoint, delta]);
		}
	}
	segments.push([0xFF_FF, 0xFF_FF, 1]);
	const power = 2 ** Math.floor(Math.log2(segments.length));
	const bytes = new Bytes()
		.u16(0).u16(1)
		.u16(3)
		.u16(1)
		.u32(12)
		.u16(4)
		.u16(16 + (8 * segments.length))
		.u16(0)
		.u16(2 * segments.length)
		.u16(2 * power)
		.u16(Math.log2(power))
		.u16(2 * (segments.length - power));
	for (const [, end] of segments) {
		bytes.u16(end);
	}
	bytes.u16(0);
	for (const [start] of segments) {
		bytes.u16(start);
	}
	for (const segment of segments) {
		bytes.u16(segment[2]);
	}
	const rangeOffsets = new Uint8Array(2 * segments.length);
	return bytes.append(rangeOffsets).done();
}

function buildName(names: [id: number, text: string][]): Uint8Array {
	const strings = new Bytes();
	const bytes = new Bytes().u16(0).u16(names.length)
		.u16(6 + (12 * names.length));
	for (const [id, text] of names) {
		const start = strings.length;
		for (const char of text) {
			strings.u16(char.codePointAt(0)!);
		}
		bytes.u16(3).u16(1).u16(0x04_09)
			.u16(id)
			.u16(strings.length - start)
			.u16(start);
	}
	return bytes.append(strings.done()).done();
}

export type Rgb = [red: number, green: number, blue: number];

/** Palette index that means the text's own colour. */
export const TEXT_COLOR = 0xFF_FF;

export interface ColorLayer {
	/** The glyph whose outline is drawn. */
	layer: number;
	/** Index into every palette, or TEXT_COLOR. */
	color: number;
}

export function buildColor(glyphs: Map<number, ColorLayer[]>, palettes: Rgb[][]): { colr: Uint8Array; cpal: Uint8Array; } {
	const entries = [...glyphs].toSorted(([first], [second]) => first - second);
	const layers = entries.flatMap(([, glyphLayers]) => glyphLayers);
	const colr = new Bytes().u16(0).u16(entries.length)
		.u32(14)
		.u32(14 + (6 * entries.length))
		.u16(layers.length);
	let first = 0;
	for (const [glyph, glyphLayers] of entries) {
		colr.u16(glyph).u16(first).u16(glyphLayers.length);
		first += glyphLayers.length;
	}
	for (const { layer, color } of layers) {
		colr.u16(layer).u16(color);
	}
	const size = palettes[0]!.length;
	const cpal = new Bytes().u16(0).u16(size)
		.u16(palettes.length)
		.u16(size * palettes.length)
		.u32(12 + (2 * palettes.length));
	for (const index of palettes.keys()) {
		cpal.u16(index * size);
	}
	for (const [red, green, blue] of palettes.flat()) {
		cpal.u8(blue).u8(green).u8(red)
			.u8(0xFF);
	}
	return { colr: colr.done(), cpal: cpal.done() };
}

function checksum(bytes: Uint8Array): number {
	let sum = 0;
	for (let i = 0; i < bytes.length; i += 4) {
		const word = (bytes[i]! << 24) | ((bytes[i + 1] ?? 0) << 16) | ((bytes[i + 2] ?? 0) << 8) | (bytes[i + 3] ?? 0);
		sum = (sum + word) >>> 0;
	}
	return sum;
}

function pad(bytes: Bytes): void {
	while (bytes.length % 4 !== 0) {
		bytes.u8(0);
	}
}

export interface FontOptions {
	source: SourceFont;
	outlines: Outline[];
	/** Glyph id for each codepoint. */
	characters: Map<number, number>;
	family: string;
	license: string;
	extra: Tables;
}

export function writeFont({ source, outlines, characters, family, license, extra }: FontOptions): Uint8Array {
	const glyf = new Bytes();
	const loca = new Bytes().u32(0);
	const hmtx = new Bytes();
	for (const outline of outlines) {
		glyf.append(outline.glyf);
		pad(glyf);
		loca.u32(glyf.length);
		hmtx.u16(outline.advance).i16(outline.bearing);
	}

	const head = new Uint8Array(source.tables.get('head')!);
	view(head).setUint32(8, 0);
	view(head).setInt16(50, 1);
	// Firefox clips glyphs to the font's bounding box, which whole words and messages stretch
	const inked = outlines.filter(outline => outline.glyf.length > 0).map(outline => view(outline.glyf));
	view(head).setInt16(36, Math.min(...inked.map(glyph => glyph.getInt16(2))));
	view(head).setInt16(38, Math.min(...inked.map(glyph => glyph.getInt16(4))));
	view(head).setInt16(40, Math.max(...inked.map(glyph => glyph.getInt16(6))));
	view(head).setInt16(42, Math.max(...inked.map(glyph => glyph.getInt16(8))));
	const hhea = new Uint8Array(source.tables.get('hhea')!);
	view(hhea).setUint16(34, outlines.length);
	const maxp = new Uint8Array(source.tables.get('maxp')!);
	view(maxp).setUint16(4, outlines.length);
	// whole words and messages are composites of letters, which have far more parts than anything in the source font
	view(maxp).setUint16(10, 4000);
	view(maxp).setUint16(12, 200);
	view(maxp).setUint16(28, 80);
	view(maxp).setUint16(30, view(maxp).getUint16(30) + 2);

	const tables: Tables = new Map([
		['OS/2', source.tables.get('OS/2')!],
		['cmap', buildCmap(characters)],
		['glyf', glyf.done()],
		['head', head],
		['hhea', hhea],
		['hmtx', hmtx.done()],
		['loca', loca.done()],
		['maxp', maxp],
		['name', buildName([[1, family], [2, 'Regular'], [3, `${family} Regular`], [4, `${family} Regular`], [6, `${family}-Regular`], [13, license]])],
		['post', new Bytes().u32(0x00_03_00_00).u32(0)
			.u32(0)
			.u32(1)
			.u32(0)
			.u32(0)
			.u32(0)
			.u32(0)
			.done()],
		...extra,
	]);

	const tags = tables.keys().toArray().toSorted((first, second) => Buffer.compare(Buffer.from(first), Buffer.from(second)));
	const power = 2 ** Math.floor(Math.log2(tags.length));
	const file = new Bytes().u32(0x00_01_00_00).u16(tags.length)
		.u16(16 * power)
		.u16(Math.log2(power))
		.u16(16 * (tags.length - power));
	const offsets = new Map<string, number>();
	let offset = 12 + (16 * tags.length);
	for (const tag of tags) {
		const table = tables.get(tag)!;
		file.tag(tag).u32(checksum(table)).u32(offset)
			.u32(table.length);
		offsets.set(tag, offset);
		offset += Math.ceil(table.length / 4) * 4;
	}
	for (const tag of tags) {
		file.append(tables.get(tag)!);
		pad(file);
	}
	file.setU32(offsets.get('head')! + 8, (0xB1_B0_AF_BA - checksum(file.done())) >>> 0);
	return file.done();
}
