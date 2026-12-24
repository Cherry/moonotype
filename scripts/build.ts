/** Builds the font and the website into dist/: node scripts/build.ts */
import fs from 'node:fs';
import path from 'node:path';

import wawoff from 'wawoff2';

import { buildFont } from '../src/build.ts';

const root = path.resolve(import.meta.dirname, '..');
const dist = path.join(root, 'dist');

const { bytes, stats } = buildFont();
const compressed = await wawoff.compress(bytes);

fs.rmSync(dist, { recursive: true, force: true });
fs.cpSync(path.join(root, 'site'), dist, { recursive: true });
fs.writeFileSync(path.join(dist, 'moonotype.ttf'), bytes);
fs.writeFileSync(path.join(dist, 'moonotype.woff2'), compressed);

console.log({ ...stats, 'ttf KiB': Math.round(bytes.length / 1024), 'woff2 KiB': Math.round(compressed.length / 1024) });
