/** Packs a font as WOFF2. */
import { promisify } from 'node:util';
import zlib from 'node:zlib';

import wawoff from 'wawoff2';

const HEADER_SIZE = 48;
const PACKED_SIZE_AT = 20;
/** The table numbers in a directory go up to this one, which says that a name of four letters comes after it. */
const NAMED_TABLE = 63;
const OUTLINE_TABLES = new Set([10, 11]);
/** What the first two bits of an outline table are if nothing rearranged it. */
const NOT_REARRANGED = 3;
/** Ways to write distances and sizes of blocks. Which one packs best changes with the smallest change to the font, by up to 1%. */
const DISTANCE_BITS = [0, 1, 2, 3];
const BLOCK_BITS = [0, 20];

const compress = promisify<Uint8Array, zlib.BrotliOptions, Buffer>(zlib.brotliCompress);

/** Where the packed data starts, which is right after the directory of tables. */
function packedStart(woff2: Buffer): number {
	let at = HEADER_SIZE;
	const skipNumber = (): void => {
		while (woff2[at]! > 127) {
			at++;
		}
		at++;
	};
	for (let table = woff2.readUInt16BE(12); table > 0; table--) {
		const flags = woff2[at]!;
		const [number, version] = [flags % 64, flags >> 6];
		at += number === NAMED_TABLE ? 5 : 1;
		skipNumber();
		const original = OUTLINE_TABLES.has(number) ? NOT_REARRANGED : 0;
		if (version !== original) {
			skipNumber();
		}
	}
	return at;
}

/** The usual packer only looks back 4 MB for repeated data, which is less than the size of this font, so this packs its data again. */
export async function packWoff2(font: Uint8Array): Promise<Buffer> {
	const woff2 = Buffer.from(await wawoff.compress(font));
	const start = packedStart(woff2);
	const data = zlib.brotliDecompressSync(woff2.subarray(start, start + woff2.readUInt32BE(PACKED_SIZE_AT)));
	const attempts = await Promise.all(DISTANCE_BITS.flatMap(distanceBits => BLOCK_BITS.map(blockBits => compress(data, {
		params: {
			[zlib.constants.BROTLI_PARAM_LGWIN]: zlib.constants.BROTLI_MAX_WINDOW_BITS,
			[zlib.constants.BROTLI_PARAM_NPOSTFIX]: distanceBits,
			[zlib.constants.BROTLI_PARAM_LGBLOCK]: blockBits,
			[zlib.constants.BROTLI_PARAM_SIZE_HINT]: data.length,
		},
	}))));
	const packed = attempts.reduce((smallest, attempt) => (attempt.length < smallest.length ? attempt : smallest));
	const end = start + packed.length;
	const padding = Buffer.alloc((4 - (end % 4)) % 4);
	const result = Buffer.concat([woff2.subarray(0, start), packed, padding]);
	result.writeUInt32BE(result.length, 8);
	result.writeUInt32BE(packed.length, PACKED_SIZE_AT);
	return result;
}
