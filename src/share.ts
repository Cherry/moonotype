/**
 * Combines small substitutions into shared lookups.
 *
 * Every lookup needs a header, and all of them have to fit in 64 KiB. A substitution does nothing to glyphs it does not
 * list, so ones that list different glyphs can be one lookup, unless something calls one of them at a glyph that it is
 * meant to leave alone.
 */
import type { GlyphSet, Lookup, Substitution } from './otl.ts';

/** More than this could overflow the 16-bit offsets inside a subtable. */
const MAX_REPLACEMENTS = 5000;

/** What a substitution does to a position that can hold any of a set of glyphs. */
interface Effect {
	/** The glyphs it leaves alone. */
	untouched: GlyphSet;
	/** What the position can hold afterwards, unless the glyph can be deleted. */
	after?: GlyphSet;
	/** Whether later positions can end up at other glyphs. */
	isShifting: boolean;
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
	const effect: Effect = {
		untouched: glyphs.filter(glyph => !replace.has(glyph)),
		isShifting: results.some(result => result.length !== 1),
	};
	if (results.every(result => result.length > 0)) {
		effect.after = [...new Set(results.map(([first]) => first!))];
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
			positions[position] = effect.after;
			if (effect.isShifting) {
				positions.fill(undefined, position + 1);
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
