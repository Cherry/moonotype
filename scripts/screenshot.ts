/** Screenshots a page in the installed Edge and Firefox: node scripts/screenshot.ts page.html|url out-dir [width,height] */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const [page, outDir, size = '1100,900'] = process.argv.slice(2) as [string, string, string?];
const url = page.startsWith('http') ? page : pathToFileURL(path.resolve(page)).href;
fs.mkdirSync(outDir, { recursive: true });

const browsers = {
	edge: {
		file: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
		args: (profile: string, image: string) => ['--headless=new', '--no-first-run', `--user-data-dir=${profile}`, `--window-size=${size}`, '--virtual-time-budget=8000', `--screenshot=${image}`, url],
	},
	firefox: {
		file: 'C:/Program Files/Mozilla Firefox/firefox.exe',
		args: (profile: string, image: string) => ['--headless', '--no-remote', '--profile', profile, '--window-size', size, '--screenshot', image, url],
	},
};

await Promise.all(Object.entries(browsers).map(async ([name, { file, args }]) => {
	// a throwaway profile keeps this away from the browser that is already open
	const profile = fs.mkdtempSync(path.join(os.tmpdir(), `moonotype-${name}-`));
	const image = path.resolve(outDir, `${name}.png`);
	const start = performance.now();
	try {
		await run(file, args(profile, image), { timeout: 45000 });
		console.log(name, fs.existsSync(image) ? image : 'no image', `${Math.round(performance.now() - start)} ms`);
	} catch (error) {
		console.log(name, 'failed', String(error).slice(0, 300));
	} finally {
		fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
	}
}));
