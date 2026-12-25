/** Runs programs in real Lua, from a built checkout of workers-lua next to this one, or where WORKERS_LUA says. */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const checkout = process.env.WORKERS_LUA ?? path.resolve(import.meta.dirname, '../../workers-lua');
const wasmFile = path.join(checkout, 'wasm/lua.wasm');
const runtimeFile = path.join(checkout, 'dist/runtime/index.js');

export const hasRealLua = fs.existsSync(wasmFile) && fs.existsSync(runtimeFile);

export interface LuaResult {
	output: string;
	error?: string;
}

/** Whether the font did what real Lua did. The wording of errors differs, so only whether there was one counts. */
export function isSame(font: LuaResult, lua: LuaResult): boolean {
	// the font prints each argument as it gets to it, so an error in a later one leaves an unfinished line
	const finished = (output: string): string => (font.error ? output.replace(/[^\n]*$/, '') : output);
	return finished(font.output) === finished(lua.output) && Boolean(font.error) === Boolean(lua.error);
}

// prints with spaces where Lua uses tabs, as the font does
const MAIN = String.raw`
local Response = require('worker').Response
return { fetch = function(request)
	local lines = {}
	local function print(...)
		local values = table.pack(...)
		for i = 1, values.n do
			values[i] = tostring(values[i])
		end
		lines[#lines + 1] = table.concat(values, ' ') .. '\n'
	end
	local chunk, problem = load(request:text(), 'program', 't', {
		print = print, ipairs = ipairs, pairs = pairs, type = type, tostring = tostring, table = table, math = math,
		io = { write = function(...)
			for i = 1, select('#', ...) do
				lines[#lines + 1] = string.rep(select(i, ...), 1)
			end
		end },
	})
	local ok = false
	if chunk then
		ok, problem = pcall(chunk)
	end
	return Response.json({ output = table.concat(lines), error = not ok and tostring(problem) or nil })
end }`;

function readModules(dir: string, prefix: string[] = []): Record<string, string> {
	const modules: Record<string, string> = {};
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const file = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			Object.assign(modules, readModules(file, [...prefix, entry.name]));
		} else {
			modules[[...prefix, path.basename(entry.name, '.lua')].join('.')] = fs.readFileSync(file, 'utf8');
		}
	}
	return modules;
}

export async function loadRealLua(): Promise<(program: string) => Promise<LuaResult>> {
	const { createWorker } = await import(pathToFileURL(runtimeFile).href);
	const wasm = await WebAssembly.compile(fs.readFileSync(wasmFile));
	const worker = createWorker({ wasm, modules: { ...readModules(path.join(checkout, 'lua')), main: MAIN }, main: 'main' });
	return async (program) => {
		const response: Response = await worker.handlers.fetch(new Request('https://lua.local/', { method: 'POST', body: program }), {}, {});
		return await response.json() as LuaResult;
	};
}
