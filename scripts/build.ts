/** Builds the font and the website into dist/: node scripts/build.ts */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { buildFont } from '../src/build.ts';
import { HEADER_LIMIT } from '../src/otl.ts';
import { packWoff2 } from '../src/woff2.ts';

const root = path.resolve(import.meta.dirname, '..');
const dist = path.join(root, 'dist');

const { bytes, stats } = buildFont();
const compressed = await packWoff2(bytes);

fs.rmSync(dist, { recursive: true, force: true });
fs.cpSync(path.join(root, 'site'), dist, { recursive: true });
fs.writeFileSync(path.join(dist, 'moonotype.ttf'), bytes);
fs.writeFileSync(path.join(dist, 'moonotype.woff2'), compressed);

// The page uses a copy with a name that changes with the font, so that no cache can pair it with an older one.
const hash = createHash('sha256').update(compressed).digest('hex')
	.slice(0, 10);
const hashedName = `moonotype.${hash}.woff2`;
fs.writeFileSync(path.join(dist, hashedName), compressed);
const pageFile = path.join(dist, 'index.html');
const page = fs.readFileSync(pageFile, 'utf8');
const hashedPage = page.replaceAll(/(?<=["(])moonotype\.woff2/g, () => hashedName);
if (hashedPage === page) {
	throw new Error('site/index.html does not use moonotype.woff2');
}
fs.writeFileSync(pageFile, hashedPage);

console.log({ ...stats, 'ttf KiB': Math.round(bytes.length / 1024), 'woff2 KiB': Math.round(compressed.length / 1024) });

// the build fails once they are full, so this leaves time to make room
const HEADER_WARNING = 0.9;
const headersUsed = stats.headerBytes / HEADER_LIMIT;
if (headersUsed > HEADER_WARNING) {
	console.warn(`Lookup headers use ${Math.round(headersUsed * 100)}% of the space there is for them.`);
}
