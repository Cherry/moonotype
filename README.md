# Moonotype

A font that runs Lua. Type a program, and the font draws its output on the lines below. There is no JavaScript and no WebAssembly: the interpreter is made of the font's glyph substitution rules (OpenType GSUB), and it runs while the browser lays out the text.

```lua
for i=1,15 do if i%15==0 then print("FizzBuzz") elseif i%3==0 then print("Fizz") elseif i%5==0 then print("Buzz") else print(i) end end
```

It can also run snake. The game is one line of Lua, and you play it by typing `w`, `a`, `s` and `d` into a string at the start of it.

Try it at [moonotype.jross.dev](https://moonotype.jross.dev), or [download the font](https://github.com/Cherry/moonotype/releases/latest/download/moonotype.woff2) (276 KiB).

## Using it

```css
pre {
	font-family: Moonotype;
	white-space: pre;
	letter-spacing: 0;
	font-feature-settings: "calt", "curs";
}
```

- One line is one program. Leave room below it, because the output does not take up any space in the layout.
- Letter spacing turns the interpreter off, because browsers disable contextual substitution when it is set.
- Dark backgrounds can use the font's second palette (`base-palette: 1`).

## The language

A small part of Lua:

- integers, strings, `true`, `false` and `nil`
- `+ - * // %`, comparisons, `and`, `or`, `not` and parentheses
- `local`, and assignment to up to 3 names at once
- `if`, `while`, `repeat`, `for` with a step, `do` and `break`
- `..`, `#s`, all six comparisons between strings, and the escapes `\n`, `\t`, `\\`, `\"` and `\'`
- `print`, `type`, `tostring`, `math.max`, `math.min` and `math.abs`
- `io.write`, and `s:byte(i)`, which gives the code of one character
- `·`, `■`, `◆` and `●` in strings, for drawing with. They are printed in colours of their own.
- calls with one string and no parentheses, like `print "hi"`
- functions with up to 3 arguments and 3 return values, which can call themselves
- arrays: `{1, 2, 3}`, `t[i]`, `t[i] = v`, `#t`, arrays in arrays, and swaps like `t[i], t[j] = t[j], t[i]`
- `for i, v in ipairs(t)`, the same with `pairs`, `table.insert(t, v)` and `table.remove(t)`
- comments, and `--[[ block comments ]]`, which can go in the middle of the line

There are no tables with other keys, floats, closures or `goto`. Using one is an error.

Where it differs from real Lua:

- Numbers can have 10 digits. Going past that is a `number too big` error.
- A program can use 12 names and 30 strings, and nest blocks 5 deep, or 4 deep in a function.
- Each name is one variable for the whole program, so an inner `local` with the same name overwrites the outer one, and a loop variable outlives its loop.
- Functions are defined at the top level with `function f(a, b)` or `local function f(a, b)`, and are not values. Only their parameters are separate for each call.
- Recursion goes 16 calls deep before `stack overflow`, or less when every call has more to keep, and a function cannot call itself from inside its own loop.
- A function cannot be called in the header of a `for` inside a function.
- A call that returns nothing prints `nil`.
- All arrays share room for 24 items, given out 6 at a time. An array takes the next 6 when it grows, so it can only do that while nothing else has them. An array that is no longer used keeps its room. Running out is a `no room left for arrays` error.
- Arrays start at 1 and cannot have gaps: only the item after the last can be added, and only the last can be set to `nil`.
- Arrays cannot be printed.
- `s:byte(i)` counts from the start of the string, and cannot read `·`, `■`, `◆` or `●`, or anything after one of them.
- `ipairs` and `pairs` only work in the header of a `for`, and both go through an array in order. `table.insert` only adds to the end, and `table.remove` only removes from there.
- Functions of Lua are not values either, and the ones listed above are the only ones.
- `print` puts a space between values, not a tab, and prints each one as it goes. If a later one fails, the earlier ones have already appeared.
- Syntax errors other than mismatched blocks and unfinished block comments appear when the program reaches them.
- There is room for 50 joined strings. `..`, `tostring` and `type` each make one, except that adding to the end of the newest string, as in `s = s .. "*"`, only needs another one every 40 times. Running out is a `no room left for strings` error.
- Comparing right after `..` in `print` or `io.write` needs parentheses, as in `print((a .. b) == c)`. Arithmetic on a string is an error.

## Fuel

HarfBuzz, the text shaper in Chrome, Edge and Firefox, limits how much work one line of text can cause. The limit grows by 4,096 operations per character, with a minimum of 65,536 (16 characters' worth). When a program goes past it, HarfBuzz stops for good and the font shows `error: out of fuel`.

**Spaces at the end of the line are fuel.** Each one raises the limit.

What counts as work depends on the version. Newer ones, from Chromium's main branch, also charge for every glyph that a lookup looks past, so programs need longer lines there:

| Program | Line length | Needs, HarfBuzz 15.0 | Needs, Chromium main |
| --- | --- | --- | --- |
| squares of 1 to 5 | 30 | 30 or less | 8 |
| FizzBuzz to 15 | 135 | 135 or less | 36 |
| Fibonacci below 1,000 | 62 | 62 or less | 50 |
| primes up to 20 | 105 | 105 or less | 120 |
| factorial of 10, recursive | 81 | 81 or less | 92 |
| sorting 5 numbers | 147 | 147 or less | 79 |
| Collatz steps from 27 (111 of them) | 86 | 124 | 188 |

`node scripts/fuel.ts` has these programs and prints the table. `node scripts/profile.ts "<program>"` measures a program with the newer rules and shows which lookups cost the most. Names of one letter are cheaper than longer ones.

A program also stops after 20,224 steps, so an endless loop cannot freeze a page where the limit is higher.

When fuel runs out, the drawn program occasionally loses a word, because HarfBuzz abandons an edit half way. The text itself is not affected.

## How it works

The line of glyphs is the machine's memory, and lookups are its instructions.

1. Lookups put an invisible token next to each word, number and symbol in the text.
2. The tokens move to the start of the line, away from the text, and common sequences are joined: `print(i)` becomes one token, and so does `+ 1`.
3. An invisible glyph in front of them expands into memory: one glyph per cell, where the glyph is the value. `A.3=7` is a different glyph from `A.3=8`.
4. A contextual lookup matches the cells it needs, replaces them, and calls other lookups. Mark filtering lets each one see only its own cells, however far apart they are. That makes it a procedure.
5. Strings made by `..` are kept after the tokens, as a row of pieces: strings from the program, digits and letters. A mark says where each string ends, so a longer one can go on in the same row, and the shorter one is still there.
6. Less common procedures that see the same cells share a lookup, because a font can only have so many. The glyph at the start of memory changes to say which of them to run.
7. The program counter is an invisible glyph that sits among the tokens and moves along them.
8. When the program ends, printed strings are filled in from the text, and one last lookup deletes the invisible glyphs and swaps the printed ones for visible ones. Newlines are glyphs with a cursive attachment that hangs the rest of the text one line lower.

A number is a sign and decimal digits. Memory starts with room for 2 digits and grows when a number needs more. Multiplying and dividing by one digit take a single sweep across the digits; longer numbers use long multiplication and division.

Distance is what costs the most, so most of the design is about keeping memory, tokens and the program counter close together.

HarfBuzz also tries the rules of a lookup one by one, which takes time but no fuel. There are about 2,400 tokens, so the lookup that fetches the next one only has a rule each for the common ones. It finds the others by their row in a grid, and then by their column.

| File | What it does |
| --- | --- |
| `src/lua.ts` | the interpreter: lexer, arithmetic, statements, printing |
| `src/machine.ts` | cells and procedures, on top of lookups |
| `src/otl.ts` | writes the GSUB, GPOS and GDEF tables |
| `src/share.ts` | combines lookups, because there is only room for about 5,000 |
| `src/font.ts` | reads the source font, writes the new one |
| `src/build.ts` | puts the font together |
| `src/shape.ts` | runs programs with HarfBuzz, for tests and scripts |
| `test/harfbuzz/` | a build of a newer HarfBuzz that counts what each lookup costs |

## Developing

```sh
npm install
npm run dev
npm test
npm run lint
node scripts/try.ts "print(1+2)"
node scripts/profile.ts "print(1+2)"
node scripts/fuel.ts
node scripts/fuzz.ts 100
node scripts/screenshot.ts dist/index.html .cache/shots
```

`npm run build` writes the font and the website in `site/` to `dist/`. `npm run dev` does that and serves it.

`npm test` and `scripts/fuzz.ts` compare random programs with real Lua, from a built checkout of [workers-lua](https://github.com/Cherry/workers-lua) next to this one. Set `WORKERS_LUA` if it is somewhere else. Without one, `npm test` skips that part.

## Releasing

Pushes to `main` release the font with [semantic-release](https://semantic-release.org): `feat:` and `fix:` commits make a new version, with `moonotype.woff2`, `moonotype.ttf` and the font's licence attached to the GitHub release. Commits with the `site` scope, such as `fix(site):`, do not. Cloudflare Workers Builds deploys the website from the same branch.

## Licence

The code is [MIT](LICENSE).

The font is under the [SIL Open Font License 1.1](site/OFL.txt), because its letters come from [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono). HarfBuzz in `test/harfbuzz` has its own licence, in `test/harfbuzz/COPYING`.
