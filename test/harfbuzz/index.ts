/**
 * Measures how much of HarfBuzz's budget a program takes.
 *
 * Newer versions, which Chromium has moved to, also charge for each glyph a lookup looks past. The harfbuzzjs package
 * does not yet, so this is a build of a newer one that also keeps count per lookup.
 */
import fs from 'node:fs';

import type { MoonotypeFont } from '../../src/build.ts';

/** What the budget grows by for each character in the line. */
const OPERATIONS_PER_CHARACTER = 4096;
/** More than any program needs, but it fits in 32 bits. */
const UNLIMITED = 1_000_000_000;
const MAX_LOOKUPS = 8192;

interface Exports {
	memory: WebAssembly.Memory;
	_initialize(): void;
	alloc(size: number): number;
	set_font(at: number, size: number): void;
	shape(at: number, size: number, operationsPerCharacter: number): number;
	used(): number;
	self_costs(): number;
	total_costs(): number;
	call_counts(): number;
}

export interface LookupCost {
	name: string;
	calls: number;
	/** Without the lookups it calls. */
	self: number;
	total: number;
}

export interface Cost {
	operations: number;
	/** How long the line has to be for the program to finish. */
	length: number;
	lookups: LookupCost[];
}

export async function loadMeter({ bytes, lookupNames }: Pick<MoonotypeFont, 'bytes' | 'lookupNames'>): Promise<(program: string) => Cost> {
	const stub = new Proxy({}, { get: () => () => 0 });
	const wasm = fs.readFileSync(new URL('./harfbuzz.wasm', import.meta.url));
	const { instance } = await WebAssembly.instantiate(wasm, { wasi_snapshot_preview1: stub });
	const harfbuzz = instance.exports as unknown as Exports;
	harfbuzz._initialize();

	const write = (data: Uint8Array): number => {
		const at = harfbuzz.alloc(data.length);
		const { buffer } = harfbuzz.memory;
		new Uint8Array(buffer).set(data, at);
		return at;
	};
	const read = (at: number): Int32Array => new Int32Array(harfbuzz.memory.buffer, at, MAX_LOOKUPS);
	harfbuzz.set_font(write(bytes), bytes.length);

	return (program) => {
		const text = new TextEncoder().encode(program);
		harfbuzz.shape(write(text), text.length, Math.floor(UNLIMITED / text.length));
		const operations = harfbuzz.used();
		const calls = read(harfbuzz.call_counts());
		const self = read(harfbuzz.self_costs());
		const total = read(harfbuzz.total_costs());
		const lookups = lookupNames.map((name, index): LookupCost => {
			return { name, calls: calls[index]!, self: self[index]!, total: total[index]! };
		});
		return {
			operations,
			length: Math.ceil(operations / OPERATIONS_PER_CHARACTER),
			lookups: lookups.filter(lookup => lookup.calls > 0),
		};
	};
}
