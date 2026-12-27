/**
 * Combines lookups, because every one of them needs a header, and all of those have to fit in 64 KiB.
 *
 * Substitutions do nothing to glyphs they do not list, so ones that list different glyphs can be one lookup, unless
 * something calls one of them at a glyph that it is meant to leave alone.
 *
 * Procedures that see the same glyphs can be one lookup too, if HEAD says which of them to run. Whatever calls one turns
 * HEAD into the glyph for it first, and the procedure starts by turning that back.
 */
import type {
	GlyphSet,
	Lookup,
	Rule,
	Substitution,
} from './otl.ts';

/** More than this could overflow the 16-bit offsets inside a subtable. */
const MAX_REPLACEMENTS = 5000;
/** Calling a combined procedure takes two more steps, so it has to save more than a lookup or two. */
const MIN_PROCEDURES = 4;

export interface Opcodes {
	/** HEAD, and what it turns into for each procedure in a lookup. */
	glyphs: readonly number[];
	/** The lookups that turn HEAD into each of those, and back. */
	setters: readonly Lookup[];
	/** Whether programs call this so often that the extra steps would slow them down. */
	isCommon: (lookup: Lookup) => boolean;
}

/** What a substitution does to a position that can hold any of a set of glyphs. */
interface Effect {
	/** The glyphs it leaves alone. */
	untouched: GlyphSet;
	/** What takes the place of the glyph, if that is always as many glyphs. Later positions can end up at any glyph if not. */
	after?: GlyphSet[];
}

interface Shared {
	lookup: Lookup;
	replace: Substitution;
	isSingle: boolean;
	/** Glyphs that some caller relies on this leaving alone. */
	untouched: Set<number>;
}

function effectOf(replace: Substitution, glyphs: GlyphSet): Effect {
	const results = glyphs.map(glyph => replace.get(glyph) ?? [glyph]);
	const effect: Effect = { untouched: glyphs.filter(glyph => !replace.has(glyph)) };
	const { length = 0 } = results[0] ?? [];
	if (length > 0 && results.every(result => result.length === length)) {
		effect.after = results[0]!.map((_, index) => [...new Set(results.map(result => result[index]!))]);
	}
	return effect;
}

/**
 * Finds the glyphs that each substitution is called at but leaves alone. Substitutions that are called somewhere that
 * could hold any glyph are not in the result.
 */
function findUntouched(lookups: Lookup[]): Map<Lookup, Set<number>> {
	const untouched = new Map<Lookup, Set<number>>();
	const calledAnywhere = new Set<Lookup>();
	// rules share most of their glyph sets, and some of those are large
	const effects = new Map<Lookup, Map<GlyphSet, Effect>>();
	const cachedEffect = (lookup: Lookup, replace: Substitution, glyphs: GlyphSet): Effect => {
		const known = effects.get(lookup) ?? new Map<GlyphSet, Effect>();
		effects.set(lookup, known);
		const effect = known.get(glyphs) ?? effectOf(replace, glyphs);
		known.set(glyphs, effect);
		return effect;
	};

	const rules = new Set(lookups.flatMap(lookup => lookup.rules ?? []));
	for (const { input, actions } of rules) {
		const positions: (GlyphSet | undefined)[] = [...input];
		for (const [position, lookup] of actions) {
			if (!lookup.replace) {
				// it can change anything it sees, at any position
				positions.fill(undefined);
				continue;
			}
			const glyphs = positions[position];
			if (!glyphs) {
				calledAnywhere.add(lookup);
				positions.fill(undefined);
				continue;
			}
			const effect = cachedEffect(lookup, lookup.replace, glyphs);
			untouched.set(lookup, (untouched.get(lookup) ?? new Set()).union(new Set(effect.untouched)));
			if (effect.after) {
				positions.splice(position, 1, ...effect.after);
			} else {
				positions.fill(undefined, position);
			}
		}
	}
	for (const lookup of calledAnywhere) {
		untouched.delete(lookup);
	}
	return untouched;
}

function canJoin(shared: Shared, replace: Substitution, untouched: Set<number>): boolean {
	if (shared.replace.size + replace.size > MAX_REPLACEMENTS || !untouched.isDisjointFrom(shared.replace)) {
		return false;
	}
	return replace.entries().every(([glyph, result]) => {
		const existing = shared.replace.get(glyph);
		return !shared.untouched.has(glyph) && (!existing || existing.join(',') === result.join(','));
	});
}

/** Changes the rules of these lookups to call shared substitutions. Top-level lookups see the whole line, so they stay. */
export function shareSubstitutions(lookups: Lookup[], topLevel: Lookup[]): void {
	const untouchedBy = findUntouched(lookups);
	for (const lookup of topLevel) {
		untouchedBy.delete(lookup);
	}
	const groups: Shared[] = [];
	const sharedBy = new Map<Lookup, Lookup>();
	// the largest are the hardest to place, so they go first
	const candidates = [...untouchedBy].filter(([lookup]) => !lookup.filter)
		.toSorted(([first], [second]) => second.replace!.size - first.replace!.size);
	for (const [original, untouched] of candidates) {
		const replace = original.replace!;
		const isSingle = replace.values().every(result => result.length === 1);
		let shared = groups.find(group => group.isSingle === isSingle && canJoin(group, replace, untouched));
		if (!shared) {
			const combined: Substitution = new Map();
			shared = { lookup: { name: `shared ${original.name}`, replace: combined }, replace: combined, isSingle, untouched: new Set() };
			groups.push(shared);
		}
		for (const [glyph, result] of replace) {
			shared.replace.set(glyph, result);
		}
		for (const glyph of untouched) {
			shared.untouched.add(glyph);
		}
		sharedBy.set(original, shared.lookup);
	}

	for (const rule of new Set(lookups.flatMap(lookup => lookup.rules ?? []))) {
		rule.actions = rule.actions.map(([position, lookup]) => [position, sharedBy.get(lookup) ?? lookup]);
	}
}

/** Changes the rules of these lookups to call combined procedures. */
export function combineProcedures(lookups: Lookup[], topLevel: Lookup[], { glyphs, setters, isCommon }: Opcodes): void {
	const head = glyphs[0]!;
	const isAtHead = (rule: Rule, position = 0): boolean => position === 0 && rule.input[0]!.length === 1 && rule.input[0]![0] === head;
	const rules = new Set(lookups.flatMap(lookup => lookup.rules ?? []));
	const excluded = new Set(topLevel);
	for (const rule of rules) {
		for (const [position, lookup] of rule.actions) {
			if (!isAtHead(rule, position)) {
				excluded.add(lookup);
			}
		}
	}
	const procedures = lookups.filter(({ filter, rules: own }) => filter && own?.every(rule => isAtHead(rule) && !rule.back?.length))
		.filter(lookup => !excluded.has(lookup) && !isCommon(lookup));

	const combinedBy = new Map<Lookup, { combined: Lookup; opcode: number; }>();
	const combinedLookups = new Map<Lookup, Lookup[]>();
	const alike = Map.groupBy(procedures, ({ filter, seesText }) => [Boolean(seesText), ...new Set(filter!.toSorted((first, second) => first - second))].join(','));
	for (const group of alike.values()) {
		// the first opcode is HEAD itself
		for (let start = 0; group.length - start >= MIN_PROCEDURES; start += glyphs.length - 1) {
			const members = group.slice(start, start + glyphs.length - 1);
			const { name, filter, seesText } = members[0]!;
			const combined: Lookup = { name: `${name} and others`, filter: [...filter!.filter(glyph => glyph !== head), ...glyphs.slice(1, members.length + 1)], seesText };
			combinedLookups.set(combined, members);
			for (const [index, member] of members.entries()) {
				combinedBy.set(member, { combined, opcode: index + 1 });
			}
		}
	}

	for (const rule of rules) {
		rule.actions = rule.actions.flatMap(([position, lookup]): Rule['actions'] => {
			const target = combinedBy.get(lookup);
			return target ? [[position, setters[target.opcode]!], [position, target.combined]] : [[position, lookup]];
		});
	}
	for (const [combined, members] of combinedLookups) {
		combined.sections = [
			members.flatMap((member, index) => member.rules!.map((rule): Rule => {
				return { ...rule, input: [[glyphs[index + 1]!], ...rule.input.slice(1)], actions: [[0, setters[0]!], ...rule.actions] };
			})),
			// HEAD has to turn back even if there is nothing to do
			[{ input: [glyphs.slice(1, members.length + 1)], actions: [[0, setters[0]!]] }],
		];
		combined.rules = combined.sections.flat();
	}
}
