/** Runs programs by shaping them with HarfBuzz, as a browser would, and reads the output back from the glyphs. */
import * as hb from 'harfbuzzjs';

import { OUT_OF_FUEL } from './lua.ts';

import type { MoonotypeFont } from './build.ts';

const PROGRAM_GLYPHS = new Set(['plain', 'identifier', 'code', 'double', 'single', 'comment', 'block']);
const OUTPUT_GLYPHS = new Set(['output', 'error', 'newline', 'return', 'wrap']);

export interface Result {
	/** The program's own text as it is drawn, which should be what was typed. */
	source: string;
	output: string;
	error?: string;
}

interface Piece {
	kind: string;
	text: string;
}

function textOf(pieces: Piece[], kinds: Set<string>): string {
	return pieces.filter(({ kind }) => kinds.has(kind)).map(({ kind, text }) => (kind === 'newline' ? '\n' : text)).join('');
}

export class Shaper {
	private readonly font: hb.Font;
	private readonly names: string[];

	constructor({ bytes, names }: Pick<MoonotypeFont, 'bytes' | 'names'>) {
		this.font = new hb.Font(new hb.Face(new hb.Blob(new Uint8Array(bytes).buffer)));
		this.names = names;
	}

	/** The names of the glyphs a line of text turns into. */
	glyphs(text: string): string[] {
		const buffer = new hb.Buffer();
		buffer.addText(text);
		buffer.guessSegmentProperties();
		hb.shape(this.font, buffer);
		return buffer.getGlyphInfos().map(({ codepoint }) => this.names[codepoint]!);
	}

	run(program: string): Result {
		const pieces = this.glyphs(program).map((name): Piece => {
			const [kind] = name.split(' ', 1) as [string];
			return { kind, text: name.slice(kind.length + 1) };
		});
		const source = textOf(pieces, PROGRAM_GLYPHS);
		// every program starts by adding one of these, and only a program that finishes removes them
		if (pieces.some(({ kind }) => kind === 'start')) {
			return { source, output: '', error: OUT_OF_FUEL };
		}

		const stray = pieces.find(({ kind }) => !PROGRAM_GLYPHS.has(kind) && !OUTPUT_GLYPHS.has(kind));
		if (stray) {
			throw new Error(`the font left a "${stray.kind} ${stray.text}" glyph behind in: ${program}`);
		}
		// the first newline moves output below the program
		const output = textOf(pieces, new Set(['output', 'newline'])).slice(1);
		const error = textOf(pieces, new Set(['error'])).replace(/^error: /, '');
		return error ? { source, output, error } : { source, output };
	}
}
