import fs from 'node:fs';

import { describe, expect, it } from 'vitest';

import { buildFont } from '../src/build.ts';
import { ERRORS, OUT_OF_FUEL } from '../src/lua.ts';
import { Shaper } from '../src/shape.ts';
import { loadMeter } from './harfbuzz/index.ts';
import {
	callingProgram,
	printingProgram,
	randomProgram,
	simpleProgram,
} from './random-program.ts';
import { hasRealLua, isSame, loadRealLua } from './real-lua.ts';

const font = buildFont();
const shaper = new Shaper(font);

/** Trailing spaces buy a program more fuel. */
function run(program: string, length = 1500): ReturnType<Shaper['run']> {
	return shaper.run(program.padEnd(length));
}

const websitePrograms = (): string[] => {
	const page = fs.readFileSync(new URL('../site/index.html', import.meta.url), 'utf8');
	return page.matchAll(/<pre class="program[^>]*>([^<]*)<\/pre>/g).map(([, code]) => code!.replaceAll('&lt;', '<')).toArray();
};
const websiteProgram = (start: string): string => websitePrograms().find(program => program.startsWith(start))!;

const UNFINISHED = new Set([OUT_OF_FUEL, ERRORS.steps, ERRORS.deep, ERRORS.full, ERRORS.texts, ERRORS.range]);
const FIZZBUZZ = 'for i=1,15 do if i%15==0 then print("FizzBuzz") elseif i%3==0 then print("Fizz") elseif i%5==0 then print("Buzz") else print(i) end end';

describe('programs', () => {
	it.each([
		['precedence', 'print(1+2*3, (1+2)*3, -2*3, 7-2-1)', '7 9 -6 4\n'],
		['division rounds down', 'print(7//2, -7//2, 7//-2, -7//-2)', '3 -4 -4 3\n'],
		['the remainder has the divisor\'s sign', 'print(7%3, -7%3, 7%-3, -7%-3)', '1 2 -2 -1\n'],
		['numbers of ten digits', 'print(9999999999, 99999 * -99999, 9999999999 // 7)', '9999999999 -9999800001 1428571428\n'],
		['big products', 'print(7000*7000, -4999*9999)', '49000000 -49985001\n'],
		['and/or return an operand', 'print(nil or 5, false and 1, 3 and 4, nil and x)', '5 false 4 nil\n'],
		['a skipped error is not an error', 'local x = 0 print(x ~= 0 and 1//x)', 'false\n'],
		['unset names are nil', 'print(nope)', 'nil\n'],
		['names that start with a keyword or another name', 'local end_, a, ab = 1, 2, 3 print(end_, a, ab)', '1 2 3\n'],
		['swapping', 'local a, b = 1, 2 a, b = b, a print(a, b)', '2 1\n'],
		['quotes inside strings', 'print("it\'s", \'say "hi"\')', 'it\'s say "hi"\n'],
		['a string in a variable', 'local s = "moon" for i=1,2 do print(s) end', 'moon\nmoon\n'],
		['joining in print', 'print("a" .. 1 .. "b", 2)', 'a1b 2\n'],
		['comments', 'print(1) -- print("2")', '1\n'],
		['loop steps', 'for i=5,1,-2 do print(i) end for i=2,1 do print("never") end', '5\n3\n1\n'],
		['break leaves only the innermost loop', 'for i=1,2 do while true do break end print(i) end', '1\n2\n'],
		['output wider than the page', `print("${'0123456789'.repeat(9)}")`, `${'0123456789'.repeat(9)}\n`],
		['an empty print', 'print() print(1)', '\n1\n'],
		['a string printed often enough to pass HarfBuzz\'s limits', 'for i=1,100 do print("moon") end', 'moon\n'.repeat(100)],
		['repeat runs its body before the condition', 'local i=5 repeat print(i) i=i+1 until i>3 print("end", i)', '5\nend 6\n'],
		['strings with the same characters are equal', 'local a, b, c = "x", "x", "y" print(a == b, a ~= b, a == c, a == "x", a ~= "y")', 'true false false true true\n'],
		['not and minus signs', 'local a, p = 4, nil print(not p, not a, -a, - -a, not (a < 5), -a * -a) if not p and not (a == 3) then print("ok") end', 'true false -4 4 false 16\nok\n'],
		['steps from variables', 'local n, d = 9, 4 for i = 1, n, d do print(i) end d = -d for i = n, 0, d do print(i) end for i = 0, 20, 7 do io.write(i, " ") end', '1\n5\n9\n9\n5\n1\n0 7 14 '],
		['a step or an array that changes inside its loop', 'local d, t = 2, {5, 6} for i = 1, 5, d do d = 1 print(i) end for i, v in ipairs(t) do if #t < 4 then t[#t + 1] = v * 2 end t[1] = 0 print(i, v) end', '1\n3\n5\n1 5\n2 6\n3 10\n4 12\n'],
		['an else right after a repeat', 'local a, s = 9, "" if a > 1 then repeat a = a - 1 until a < 1 else a = 5 end print(a, #s)', '0 0\n'],
		['joining what functions and conditions give', String.raw`local a, p = 3, true local function f(n) return n * 2 end print("<" .. f(a) .. -a .. tostring(p) .. tostring(nil) .. ">", a) io.write(a, "-", f(1) .. "\n")`, '<6-3truenil> 3\n3-2\n'],
		['repeat inside repeat', 'local i=0 repeat i=i+1 local j=0 repeat j=j+1 print(i, j) until j>=i until i>=2', '1 1\n2 1\n2 2\n'],
		['break out of repeat does not evaluate its condition', 'local i=0 repeat i=i+1 if i==1 then break end until i+nil print(i)', '1\n'],
		['a loop soon after a repeat', 'local i=0 repeat i=i+1 until i>2 while i>0 do i=i-1 if i==1 then break end end print(i)', '1\n'],
		['break after skipping a loop', 'for i=1,3 do if false then while true do end end if i==2 then break end print(i) end print(5)', '1\n5\n'],
		['comments in the middle', 'print(1 --[[ "one ] ]] + 2) --[[]] print(4)--[[ last ]]', '3\n4\n'],
		['a line comment with brackets in it', 'print(1) -- [[ x ]] print(2)', '1\n'],
		['strings without parentheses', 'print "a" for i=1,2 do print \'b\' end', 'a\nb\nb\n'],
		['arrays', 'local t = {5, "a", nil == nil,} t[2] = t[1] + 1 t[#t + 1] = -7 print(t[1], t[2], t[3], t[4], t[5], #t)', '5 6 true -7 nil 4\n'],
		['setting the last item to nil makes an array shorter', 'local t = {1, 2} t[#t] = nil print(#t, t[2]) t[2] = 3 print(#t, t[2])', '1 nil\n2 3\n'],
		['arrays are the same only if they are one array', 'local a, b = {1}, {1} local c = a c[1] = 2 print(a == b, a ~= b, a == c, a == 1, a[1], b[1])', 'false true true false 2 1\n'],
		['arrays in arrays', 'local m = {{1, 2}, {3}} m[2][2] = m[1][1] + 4 for i = 1, #m do print(#m[i] + 0, m[i][2]) end', '2 2\n2 5\n'],
		['a minus sign in front of an item', 'local t, i = {4, 5}, 0 t[i + 1] = -t[i + 1] print(t[1], -t[i + 2] + 1, -t[1] * 2)', '-4 -4 8\n'],
		['swapping items', 'local t = {1, 2, 3} local i = 1 t[i], t[i + 2] = t[i + 2], t[i] print(t[1], t[2], t[3])', '3 2 1\n'],
		['sorting', 'local t = {5, 3, 9, 1} for i = 1, #t do for j = 1, #t - i do if t[j] > t[j + 1] then t[j], t[j + 1] = t[j + 1], t[j] end end end print(t[1], t[2], t[3], t[4])', '1 3 5 9\n'],
		['an array that takes up all the memory', 'local t = {} for i = 1, 24 do t[i] = i * i end print(#t, t[1], t[7], t[24])', '24 1 49 576\n'],
		['an array that grows past the next one', 'local t, u = {}, {5} for i = 1, 7 do t[i] = i end print(#t, #u, t[7], u[1])', '7 1 7 5\n'],
		['a number that grows while memory is full of arrays', 'local t, u, v = {1,2,3,4,5,6}, {1,2,3,4,5,6}, {1,2,3,4,5,6} local w = {1,2,3,4,5,6} local a = 486 print(a * 494, a * 494)', '240084 240084\n'],
		['room that an array gives back', 'local t = {1, 2, 3, 4, 5, 6, 7} t[7] = nil local u, v, w = {8}, {9}, {10} print(#t, t[6], u[1], v[1], w[1])', '6 6 8 9 10\n'],
		['skipped indexes are not errors', 'local x print(x and x[1], x and #x, x and x[1] + #x[2])', 'nil nil nil\n'],
		['looping over an array', 'local t = {4, "b"} for i, v in ipairs(t) do print(i, v) end for i in pairs({7, 8}) do print(i) end', '1 4\n2 b\n1\n2\n'],
		['loops over arrays that share a name for the index', 'local m = {{1, 2}, {3}} for _, row in ipairs(m) do for _, x in ipairs(row) do print(x) end end', '1\n2\n3\n'],
		['a loop over an array that changes on the way', 'local t = {1, 2} for i, v in ipairs(t) do if i < 3 then table.insert(t, v * 10) end if i == 4 then t = {} end end print(#t)', '0\n'],
		['nothing to loop over', 'for i, v in ipairs({}) do print(i, v) end print("done")', 'done\n'],
		['break out of a loop over an array', 'for _, v in ipairs({1, 2, 3}) do if v == 2 then break end print(v) end for i = 1, 2 do print(i) end', '1\n1\n2\n'],
		['inserting', 'local t = {{}} table.insert(t, 5) table.insert(t[1], {6, 7}) table.insert(t, nil) print(#t, t[2], t[1][1][2])', '2 5 7\n'],
		['escapes', String.raw`print("a\tb\n" .. "c\\", "q\"q", 'it\'s') print("1234567\t8", "12345678\t9", #"\n\"")`, 'a\tb\nc\\ q"q it\'s\n1234567\t8 12345678\t9 2\n'],
		['comparing strings', 'print("a" < "b", "ab" < "abc", "b" <= "ab", "Z" > "a", "" < " ", "a" == "a", "a" ~= "b", "1" == 1)', 'true true false false true true true false\n'],
		['lengths of strings', 'local s = "moon" print(#s, #"", #(s .. 12), #tostring(-5) + 1)', '4 0 6 3\n'],
		['joining outside print', 'local s = "a" .. 1 .. -2 local t = s .. "" .. "b" print(s, t) print("<" .. t .. ">")', 'a1-2 a1-2b\n<a1-2b>\n'],
		['adding to a string in a loop', 'local s = "" for i = 1, 4 do s = s .. i print(s) end', '1\n12\n123\n1234\n'],
		['adding to a string leaves copies of it alone', 'local a = "p" .. "q" local b, c = a .. "1", a .. "2" print(a, b, c, b .. c)', 'pq pq1 pq2 pq1pq2\n'],
		['adding to a string more often than one buffer allows', 'local s = "" for i = 1, 90 do s = s .. "ab" end print(#s, s)', `180 ${'ab'.repeat(90)}\n`],
		['joined strings compare by what is in them', 'local a, b = "x" .. 12, "x1" .. 2 print(a == b, a == "x12", a < "x2", a == 12) print(("a" .. "b") == "ab")', 'true true true false\ntrue\n'],
		['sorting strings', 'local t = {"pear", "fig", "ap" .. "ple"} for i = 1, 2 do for j = 1, 3 - i do if t[j] > t[j + 1] then t[j], t[j + 1] = t[j + 1], t[j] end end end print(t[1], t[2], t[3])', 'apple fig pear\n'],
		['math.max, math.min and math.abs', 'print(math.max(3, 7, -9), math.min(3, 7, -9), math.max(-5), math.abs(-3) + math.abs(4), math.max(1, math.min(8, 6)) * 2)', '7 -9 -5 7 12\n'],
		['table.remove', 'local t = {1, 2} print(table.remove(t), #t) table.remove(t) print(#t, t[1], table.remove(t))', '2 1\n0 nil nil\n'],
		['type and tostring', 'print(type(1), type("a" .. 1), type(nil), type(1 < 2), type({})) print(tostring(-12) == "-12", tostring(nil) .. tostring(true), type(tostring(1)))', 'number string nil boolean table\ntrue niltrue string\n'],
		['skipped functions of the library are not errors', 'local x print(x and #x .. "a", x and math.abs(x), x and type(1), x and table.remove(x), x and tostring({}))', 'nil nil nil nil nil\n'],
		['names without a value become nil', 'local a, b, c = 1, 2, 3 a, b, c = 4, 5 print(a, b, c)', '4 5 nil\n'],
		['counting up and down across digits', 'local a, b = 98, 2 for i = 1, 4 do a = a + 1 b = b - 1 print(a, b) end a = a + 950 b = b - 1000 print(a, b)', '99 1\n100 0\n101 -1\n102 -2\n1052 -1002\n'],
		['products of constants', 'local a = 75 print(a * 28, 75 * 28, a * 21, a * 99)', '2100 2100 1575 7425\n'],
		['small numbers times and over a hundred', 'local a = 7 print(a * 100, a // 100, a % 100) a = a * 100 print(a) a = a // 100 print(a)', '700 0 7\n700\n7\n'],
		['more values than names', 'local a, b = 1, 2, 3 print(a, b)', '1 2\n'],
		['powers of ten', 'for i = 1, 2 do local x = i * 10000 - 15050 print(x * 100, x // 10, x // 1000, x % 10, x % 1000) end local y = 7 print(y // 100, y * 1000, -y // 10)', '-505000 -505 -6 0 950\n495000 495 4 0 950\n0 7000 -1\n'],
		['numbers that only start like a power of ten', 'local x = 5250 print(x // 105, x % 1001, x * 101, x // 1050)', '50 245 530250 5\n'],
		['scaling a variable in place', 'local n = 27 for i = 1, 4 do n = 3 * n + 1 print(n) n = n // 2 print(n) end n = -7 n = n // 2 print(n) n = 3 * n + 1 print(n)', '82\n41\n124\n62\n187\n93\n280\n140\n-4\n-11\n'],
		['remainders by a variable', 'local a, b = 100, 7 print(a % b, a // b) b = 13 print(a % b, a // b) a = -100 print(a % b, a // b)', '2 14\n9 7\n4 -8\n'],
		['moving values along variables', 'local a, b, c = 0, 1, 0 while a < 90 do c = a + b a = b b = c end print(a, b, c)', '144 233 233\n'],
		['changing the limit of a loop on the way', 'local n = 3 for i = 1, n do n = n + 10 print(i, n) end', '1 13\n2 23\n3 33\n'],
		['a program that ends while its last loop fills an array', 'local t = {} for i = 1, 12 do t[i] = 7 end', ''],
		['a loop right after another one', 'for i=1,2 do print(i) end while true do print(3) break end', '1\n2\n3\n'],
	])('%s', (_, program, output) => {
		expect(run(program)).toEqual({ source: program.padEnd(1500), output });
	});

	it.each([
		['recursion', 'local function f(n) if n < 2 then return 1 end return n * f(n-1) end print(f(10))', '3628800\n'],
		['calls inside arguments', 'local function f(a, b) return a * 10 + b end print(f(f(1, 2), f(3, 4)))', '154\n'],
		['parameters get their old values back', 'local a, b = 1, 2 local function f(a) a = a + 5 return a end print(f(b), a)', '7 1\n'],
		['missing arguments are nil and extra ones are dropped', 'local function f(a, b) return b end print(f(1), f(1, 2, 3))', 'nil 2\n'],
		['returning out of a loop', 'local function f(n) for i=1,9 do if i > n then return i end end end for k=1,2 do print(f(k)) end', '2\n3\n'],
		['returning out of nested loops', 'local function f(n) for i=1,9 do for j=1,3 do if i * j > n then return i * 10 + j end end end return 0 end print(f(1), f(8), f(30))', '12 33 0\n'],
		['going on after a function without a result left its loop', 'local function f(n) for i=1,n do if i == 2 then return end print(i) end print("end") end f(1) f(3)', '1\nend\n1\n'],
		['a call in the header of a loop inside a function', 'local function f() return 1 end local function g() for i = f(), 2 do print(i) end end g()', '1\n2\n'],
		['a call as a statement', 'local function f(x) print(x) return end f(1) f("two")', '1\ntwo\n'],
		['and/or do not call what they do not need', 'local x = 0 local function f() x = x + 1 return x end print(false and f(), 1 or 2 + f(), true and f())', 'false 1 1\n'],
		['a string argument without parentheses', 'local function f(s) return s end print(f "x")', 'x\n'],
		['break out of repeat does not call what is in its condition', 'local function f(n) print("called") return n > 2 end local i = 0 repeat i = i + 1 if i == 2 then break end until f(i) print(i)', 'called\n2\n'],
		['returning out of repeat', 'local function f(n) repeat n = n - 1 if n == 2 then return 7 end until n < 0 return n end print(f(4), f(1))', '7 -1\n'],
		['a new array for each call', 'local function new(x) return {x} end local a, b = 0, 0 a = new(1) b = new(2) print(a[1], b[1])', '1 2\n'],
		['arrays as arguments', 'local function add(t, x) t[#t + 1] = x end local t = {} add(t, 4) add(t, 5) print(#t, t[1], t[2])', '2 4 5\n'],
		['calls in indexes and items', 'local function f(x) return x + 1 end local t = {f(1), f(f(1))} t[f(0)] = f(t[f(1)]) print(t[1], t[2])', '4 3\n'],
		['looping over an argument', 'local function sum(t) local n = 0 for _, v in ipairs(t) do n = n + v end return n end print(sum({1, 2, 3}), sum({4}))', '6 4\n'],
		['inserting what a function that inserts returns', 'local t = {} local function f(n) table.insert(t, n) return n + 1 end table.insert(t, f(1)) print(#t, t[1], t[2])', '2 1 2\n'],
		['several return values', 'local function f(a, b) return b, a, a + b end local x, y, z = f(1, 2) print(x, y, z) x, y = f(x, y) print(x, y)', '2 1 3\n1 2\n'],
		['only the last call in a list gives all its values', 'local function f() return 1, 2 end print(f(), f()) print((f())) local t = {f(), f()} print(#t, f() + 5) local a, b, c = f(), 7 print(a, b, c)', '1 1 2\n1\n3 6\n1 7 nil\n'],
		['return values as arguments', 'local function f(a, b, c) return a, b, c end print(f(f(1, 2, 3))) print(math.max(f(3, 9, 4))) local function g(a, b) return b, a end print(f(0, g(4, 5)))', '1 2 3\n9\n0 5 4\n'],
		['returning what another function returns', 'local function g() return 1, "b" .. 2 end local function f() return 0, g() end print(f()) local function h() return g() end print(h())', '0 1 b2\n1 b2\n'],
		['calls in an assignment to several names', 'local function f(x) local p, q = x, x * 2 p, q = q, p return p end local a, b, c = 5, f(1) + f(2) * 3 - 1, f(f(3)) - 6 print(a, b, c)', '5 13 6\n'],
		['a call in a sum far into a program', 'local function f(n) return n + 1 end local a = 1 a = a + 1 a = a * 2 a = a - 3 a = a + 1 a = a * 2 a = a - 3 a = a + 1 a = a * 2 a = a - 3 a = a + 1 a = a * 2 a = a - 3 print(a - f(2)) print(a * 2 - f(a)) print(9 - f(3) * f(2))', '-2\n0\n-3\n'],
		['calls while swapping items', 'local function f(x) return x end local t = {1, 2} t[1], t[f(2)] = f(t[2]) - 5, f(t[1]) + 5 print(t[1], t[2])', '-3 6\n'],
		['a number that grows deep in a recursion with arrays around', 'local t, u = {1,2,3,4,5,6}, {1,2,3,4,5,6} local function f(n) if n == 0 then return 99999 * 99999 end return f(n - 1) - n end print(f(14), #t + #u)', '9999799896 12\n'],
		['codes of characters', 'local s = "wasd" print(s:byte(1), s:byte(4), s:byte(), s:byte(5), s:byte(0)) print(("x"):byte() + 1, -s:byte(2), #s + s:byte(2) * 2)', '119 100 119 nil nil\n121 -97 198\n'],
		['codes of characters far into a string', 'local s = "abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz" print(s:byte(9), s:byte(10), s:byte(60), s:byte(70), s:byte(104), s:byte(105))', '105 106 104 114 122 nil\n'],
		['codes of characters after escapes', String.raw`local s = "\n23456789\t123456789\"12" print(s:byte(1), s:byte(10), s:byte(19), s:byte(20), s:byte(22))`, '10 9 57 34 50\n'],
		['codes of characters in a joined string', 'local s = "ab" .. 12 .. "" .. "cd" for i = 1, 7 do io.write(s:byte(i) or "-", " ") end print(s, #s)', '97 98 49 50 99 100 - ab12cd 6\n'],
		['writing without a new line', String.raw`io.write("a", 1, "b" .. 2) io.write("\n") io.write() io.write("x" .. -5) print("y") local function f() return 1, 2 end io.write(f()) print()`, 'a1b2\nx-5y\n12\n'],
		['shapes', 'for i = 1, 2 do for j = 1, 2 do if i == j then io.write("■ ") else io.write("· ") end end print() end print("◆" .. "●", #"■", #"·", "■" < "●", "~" < "·")', '■ · \n· ■ \n◆● 3 2 true true\n'],
		['functions that build strings', 'local function rep(s, n) if n == 0 then return "" end return s .. rep(s, n - 1) end print(rep("ab", 5), #rep("*", 9))', 'ababababab 9\n'],
		['recursion with several values', 'local function fib(n) if n < 2 then return n, 0 end local a, b = fib(n - 1) return a + b, a end print(fib(12))', '144 89\n'],
		['adding up deeper than 16 calls', 'local function sum(n) if n == 0 then return 0 end return n + sum(n - 1) end print(sum(100), sum(3))', '5050 6\n'],
		['calling itself last deeper than 16 calls', 'local function down(n) if n < 3 then return n, "end" end return down(n - 2) end print(down(99))', '1 end\n'],
		['adding up a thousand calls', 'local function sum(n) if n < 1 then return 0 else return n + sum(n - 1) end end local function f(n) if n < 2 then return 3 end return f(n - 1) * n end print(sum(1000), f(4), sum(f(3)), sum(2) * 2 - f(1))', '500500 72 171 3\n'],
		['multiplying what a call to itself returns', 'local function f(n) if n == 0 then return -1 end return f(n - 1) * n end local t = {f(3), f(5)} print(t[1], t[2], f(4) // f(2))', '-6 -120 12\n'],
		['strings that grow in loops', 'local s = "" for i = 1, 3 do s = s .. i .. "," end print(s) for i = 1, 2 do local row = "" for j = 1, 3 do row = row .. (i * j) .. " " end print(row .. "|") end', '1,2,3,\n1 2 3 |\n2 4 6 |\n'],
		['strings that grow in functions', 'local s = "a" local function add(n) s = s .. n return n end add(1) add(-2) print(s, s) s = "b" add(3) print(s)', 'a1-2 a1-2\nb3\n'],
		['strings that grow and are more than printed', 'local s, w = "", "" for i = 1, 3 do s = s .. "ab" if s == "abab" then print("two") end end w = s s = s .. "!" print(w, s, #s, s < w)', 'two\nababab ababab! 7 false\n'],
		['strings that grow a lot', 'local s = "" for i = 1, 40 do s = s .. i % 10 end print(s)', `${'1234567890'.repeat(4)}\n`],
		['shades', 'print("█▓▒░", #"█", "█" < "░", "▓" < "■")', '█▓▒░ 3 true true\n'],
		['functions with longer names', 'local function add(first, second) return first + second end print(add(1, 2))', '3\n'],
	])('functions: %s', (_, program, output) => {
		expect(run(program, 3000)).toEqual({ source: program.padEnd(3000), output });
	});

	it('runs FizzBuzz without needing extra fuel', () => {
		expect(shaper.run(FIZZBUZZ)).toEqual({
			source: FIZZBUZZ,
			output: '1\n2\nFizz\n4\nBuzz\nFizz\n7\n8\nFizz\nBuzz\n11\nFizz\n13\n14\nFizzBuzz\n',
		});
	});
});

// the fast tier starts these, and then has to leave them to the slow machine without printing anything twice
describe('programs that change tiers', () => {
	it.each([
		['a number that gets too long', 'print(1) local a = 99 for i = 1, 3 do a = a * a print(a) end print(2)', '1\n9801\n96059601\n', ERRORS.range],
		['a long number at the very end', 'local a = 1313 print(a) a = a * a print(a)', '1313\n1723969\n', undefined],
		['an error after some output', 'print(1) local a = nil print(2) print(a + 1)', '1\n2\n', ERRORS.arithmetic],
		['a long number inside a loop inside a function', 'local function f(n) local s = 1 for i = 1, n do s = s * 100 print(s) end return s end print(f(3))', '100\n10000\n1000000\n1000000\n', undefined],
		['an item that is not there', 'local t = {4, 5} for i = 1, 3 do print(t[i]) end', '4\n5\nnil\n', undefined],
		['many rounds', 'local n = 0 for i = 1, 1200 do n = n + 1 end print(n)', '1200\n', undefined],
	])('%s', (_, program, output, error) => {
		const result = run(program, 9000);
		expect(result.output).toBe(output);
		expect(result.error).toBe(error);
	});
});

describe('errors', () => {
	it.each([
		['nil + 1', 'print(nil + 1)', ERRORS.arithmetic],
		['1 < nil', 'print(1 < nil)', ERRORS.comparison],
		['dividing by zero', 'print(1 // 0)', ERRORS.division],
		['a loop that never steps', 'for i=1,2,0 do end', ERRORS.loop],
		['the code of a character in a number', 'local x = 5 print(x:byte(1))', ERRORS.text],
		['the code of a shape', 'print(("a■"):byte(2))', ERRORS.unsupported],
		['the code of a character after a shape', 'print(("■a"):byte(4))', ERRORS.unsupported],
		['codes counted from the end', 'print(("abc"):byte(-1))', ERRORS.unsupported],
		['writing nil', 'io.write(nil)', ERRORS.written],
		['break outside a loop', 'break', ERRORS.syntax],
		['an unfinished expression', 'print(1 +)', ERRORS.syntax],
		['a missing end', 'if true then print(1)', ERRORS.blocks],
		['repeat closed with end', 'repeat print(1) end', ERRORS.blocks],
		['until without repeat', 'if true then print(1) until true', ERRORS.blocks],
		['an unfinished comment', 'print(1) --[[ open ]', ERRORS.blocks],
		['blocks nested too deep', `${'do '.repeat(6)}${'end '.repeat(6)}`, ERRORS.blocks],
		['functions as values', 'local f = function() end', ERRORS.unsupported],
		['functions in blocks', 'do local function f() end end', ERRORS.unsupported],
		['calling something that is not a function', 'print(f(1))', ERRORS.call],
		['endless recursion', 'local function f(n) return 1 + f(n) end f(1)', ERRORS.deep],
		['break out of a function', 'local function f() break end while true do f() end', ERRORS.syntax],
		['recursion inside a loop', 'local function f(n) for i=1,2 do f(n) end end f(1)', ERRORS.reentry],
		['too many arguments', 'local function f(a) end f(1, 2, 3, 4)', ERRORS.arguments],
		['comparing what print is joining', 'print("a" .. 1 == 2)', ERRORS.compared],
		['joining nil', 'local s = "a" .. nil', ERRORS.concat],
		['joining an array', 'local s = "a" .. {}', ERRORS.concat],
		['too many joined strings', 'for i = 1, 60 do local s = "a" .. i end', ERRORS.texts],
		['comparing a string with a number', 'print("a" .. 1 < 2)', ERRORS.compared],
		['ordering a string and a number', 'print("1" < 2)', ERRORS.comparison],
		['other escapes', String.raw`print("\x41")`, ERRORS.unsupported],
		['too many return values', 'local function f() return 1, 2, 3, 4 end f()', ERRORS.values],
		['the largest of something else', 'print(math.max(1, "2"))', ERRORS.arithmetic],
		['other functions of the library', 'print(math.floor(1))', ERRORS.unsupported],
		['removing before the end', 'local t = {1, 2} table.remove(t, 1)', ERRORS.unsupported],
		['removing from something else', 'table.remove(5)', ERRORS.index],
		['turning an array into a string', 'print(tostring({}))', ERRORS.array],
		['fields', 'local t = {} t.x = 1', ERRORS.unsupported],
		['keys in a table', 'local t = {x = 1}', ERRORS.syntax],
		['a gap in an array', 'local t = {1} t[3] = 1', ERRORS.gap],
		['removing an item that is not the last', 'local t = {1, 2} t[1] = nil', ERRORS.gap],
		['nil in an array', 'local t = {1, nil, 3}', ERRORS.gap],
		['a string as a key', 'local t = {} t["a"] = 1', ERRORS.gap],
		['an array with too many items', 'local t = {} for i = 1, 25 do t[i] = i end', ERRORS.full],
		['too many arrays', 'for i = 1, 5 do local t = {} end', ERRORS.full],
		['indexing something else', 'local x = 1 print(x[1])', ERRORS.index],
		['the length of something else', 'print(#nope)', ERRORS.length],
		['printing an array', 'print({})', ERRORS.array],
		['swapping items without a value for each', 'local t = {1, 2} t[1], t[2] = 3', ERRORS.syntax],
		['calling a function with several values in the header of a loop inside a function', 'local function f() return 1, 2 end local function g() for i = f(), 2 do end end g()', ERRORS.calls],
		['looping over something else', 'for i, v in ipairs("a") do end', ERRORS.index],
		['other iterators', 'local t = {} for k, v in next, t do end', ERRORS.unsupported],
		['ipairs outside a loop', 'local t = {} print(ipairs(t))', ERRORS.unsupported],
		['inserting before the end', 'local t = {1} table.insert(t, 1, 2)', ERRORS.unsupported],
		['inserting into something else', 'local x = 1 table.insert(x, 1)', ERRORS.index],
		['recursion inside a loop over an array', 'local function f(t) for _, v in ipairs(t) do f(t) end end f({1})', ERRORS.reentry],
		['too many names', `${[...'abcdefghijklm'].join(' = 1 ')} = 1`, ERRORS.variables],
		['a literal with too many digits', 'print(12345678901)', ERRORS.range],
		['a result with one zero too many', 'local x = 1234567890 print(x * 10)', ERRORS.range],
		['scaling a variable past the last digit', 'local n = 9999999999 n = 3 * n + 1', ERRORS.range],
		['counting up nothing', 'local n n = n + 1', ERRORS.arithmetic],
		['adding text to what a call to itself returns', 'local function f(n) if n == 0 then return "a" end return n + f(n - 1) end print(f(3))', ERRORS.arithmetic],
		['a result with too many digits', 'print(9999999999 + 1)', ERRORS.range],
		['a power that gets too large in a loop', 'local x = 7 for i = 1, 12 do x = x * 10 end print(x)', ERRORS.range],
		['a product of large variables', 'local x, y = 299999999, 99999 print(x * y)', ERRORS.range],
		['break in a function that is called in a loop', 'local function f() break end for i = 1, 2 do f() end', ERRORS.syntax],
	])('%s', (_, program, error) => {
		expect(run(program).error).toBe(error);
	});

	it('an unfinished string, which takes in any trailing spaces', () => {
		expect(shaper.run('print("a').error).toBe(ERRORS.syntax);
	});

	it('reports only the first error, and then stops', () => {
		expect(run('print(9999999999 * 9999999999) print(1)')).toMatchObject({ output: '', error: ERRORS.range });
		expect(run('for i=9999999990,9999999999,7 do print(i) end')).toMatchObject({ output: '9999999990\n9999999997\n', error: ERRORS.range });
	});

	it('keeps what was printed before the error', () => {
		expect(run('print(1) print(nil + 1)')).toMatchObject({ output: '1\n', error: ERRORS.arithmetic });
	});
});

describe('limits', () => {
	it('says so when HarfBuzz runs out of budget', () => {
		expect(shaper.run('while true do end').error).toBe(OUT_OF_FUEL);
	});

	it('gets more budget from trailing spaces', () => {
		const program = 'local x = 0 for i=1,2000 do x = x + i end print(x)';
		expect(shaper.run(program).error).toBe(OUT_OF_FUEL);
		expect(run(program).output).toBe('2001000\n');
	});

	it.each([150, 169, 240, 300, 1000])('prints all of %i lines, also when that is more than the fast tier has room for', (count) => {
		const numbers = Array.from({ length: count }, (_, index) => index + 1);
		expect(run(`for i=1,${count} do print(i) end`, 8000)).toMatchObject({ output: `${numbers.join('\n')}\n` });
	});

	// tokens are gathered in groups, and the last one can be anywhere in a group
	it.each([11, 12, 13, 14, 23, 24, 25, 26])('runs %i statements with several tokens each', (count) => {
		expect(run('print(1, 2) '.repeat(count), 3000)).toEqual({ source: expect.any(String), output: '1 2\n'.repeat(count) });
	});

	it('finishes every program on the website within the budget that Chrome gives its line', async () => {
		const measure = await loadMeter(font);
		const programs = websitePrograms();
		expect(programs.length).toBeGreaterThan(5);
		expect(programs.filter(program => measure(program).length > program.length)).toEqual([]);
	});

	// HarfBuzz skips passes that have nothing to do, unless a glyph that programs use gets a number in the same block
	it('needs little fuel for spaces that it does not use', async () => {
		const measure = await loadMeter(font);
		expect(measure('for i=1,5 do print(i, i*i) end'.padEnd(1500)).length).toBeLessThanOrEqual(16);
	});

	// these only stay this low if the fast tier runs the whole program
	it.each([
		['nested loops with break', 'for n=2,20 do local p=true for d=2,n-1 do if n%d==0 then p=false break end end if p then print(n) end end', 25],
		['recursion', 'local function f(n) if n < 2 then return 1 end return n * f(n-1) end print(f(10))', 14],
		['strings that grow', 'local s = "" for i = 1, 9 do s = s .. "#" print(s) end', 20],
		['adding up a list with ipairs', 'local t, n = {3, 1, 4, 1, 5}, 0 for i, v in ipairs(t) do n = n + v * i end print(n, not n)', 10],
		['swaps in an array', 'local t = {5, 3, 9, 1, 7} for i=1,#t do for j=1,#t-i do if t[j] > t[j+1] then t[j], t[j+1] = t[j+1], t[j] end end end for i=1,#t do print(t[i]) end', 20],
	])('needs little fuel for %s', async (_, program, most) => {
		const measure = await loadMeter(font);
		expect(measure(program).length).toBeLessThanOrEqual(most);
	});

	it('plays snake on the website', { timeout: 60000 }, async () => {
		const game = websiteProgram('local keys = ');
		const play = (keys: string): string[] => run(game.trimEnd().replace(/"\w*"/, () => `"${keys}"`), 3000).output.trimEnd().split('\n');
		const measure = await loadMeter(font);

		const start = play('');
		expect(start[0]).toBe('score 0');
		expect(start[4]).toMatch(/^· · · ◆ /);
		// the snake grows to four pieces, and then to five when it gets to the apple
		expect(play('dddss').join('').match(/■/g)).toHaveLength(3);
		const fed = play('ddddddss');
		expect(fed[0]).toBe('score 1');
		expect(fed.join('').match(/■/g)).toHaveLength(4);
		expect(play('aaaa')[0]).toBe('GAME OVER, score 0');
		expect(play('ddwwwww')[0]).toBe('GAME OVER, score 0');
		expect(play('dddda')[0]).toBe('GAME OVER, score 0');
		const hundredKeys = 'ddddssaawwdd'.repeat(9).slice(0, 100);
		expect(measure(game.replace(/"\w*"/, () => `"${hundredKeys}"`)).length).toBeLessThan(game.length);
	});

	it('walks through the maze on the website', { timeout: 120000 }, async () => {
		const game = websiteProgram('local k = ');
		const measure = await loadMeter(font);
		const withKeys = (keys: string): string => game.replace(/"\w*"/, () => `"${keys}"`);
		const look = (keys: string): string[] => shaper.run(withKeys(keys)).output.trimEnd().split('\n');

		const corridor = look('wwdd');
		expect(corridor).toHaveLength(12);
		expect(corridor[0]).toBe(`████████${' '.repeat(24)}████████`);
		// walking into a wall and turning all the way round change nothing
		expect(look('wwwddaaaaaaaa')).toEqual(corridor);
		const exit = look('wwddwwwaawwwaawwawdwddww');
		expect(exit[0]).toBe('You may go home.');
		expect(exit[6]).toContain('◆◆');
		expect(measure(withKeys('wwddwwwssa'.repeat(10))).length).toBeLessThan(game.length);
	});

	it.each([
		['Rust', 'local rust = '],
		['an interpreter', 'local code = '],
	])('runs %s on the website', (_, start) => {
		expect(shaper.run(websiteProgram(start)).output).toBe('42\n');
	});

	it('stops an endless loop however much budget there is', () => {
		expect(run('while true do end', 40000).error).toBe(ERRORS.steps);
	});

	it('leaves text without a program alone', () => {
		expect(shaper.run(' '.repeat(3))).toEqual({ source: ' '.repeat(3), output: '' });
	});
});

// scripts/fuzz.ts compares many more
describe.skipIf(!hasRealLua)('random programs', () => {
	const mixedProgram = (seed: number): string => randomProgram(seed, { hasFunction: seed % 2 === 1, hasArrays: seed % 4 > 1, hasStrings: seed % 8 > 3 });
	it.each([
		['mixed', 0, mixedProgram],
		['mixed', 25, mixedProgram],
		['mixed', 50, mixedProgram],
		['mixed', 75, mixedProgram],
		['simple', 0, simpleProgram],
		['simple', 25, simpleProgram],
		['simple', 50, simpleProgram],
		['simple', 75, simpleProgram],
		['calling', 0, callingProgram],
		['calling', 25, callingProgram],
		['calling', 50, callingProgram],
		['calling', 75, callingProgram],
		['printing', 0, printingProgram],
		['printing', 25, printingProgram],
		['printing', 50, printingProgram],
		['printing', 75, printingProgram],
	])('do the same as in real Lua: %s ones, from seed %i', { timeout: 60000 }, async (_, firstSeed, makeProgram) => {
		const realLua = await loadRealLua();
		const different: unknown[] = [];
		let compared = 0;
		for (let seed = firstSeed; seed < firstSeed + 25; seed++) {
			const program = makeProgram(seed);
			const font = run(program);
			if (font.error && UNFINISHED.has(font.error)) {
				continue;
			}
			compared++;
			const lua = await realLua(program);
			if (!isSame(font, lua)) {
				different.push({ seed, program, font, lua });
			}
		}
		expect(different).toEqual([]);
		expect(compared).toBeGreaterThan(15);
	});
});
