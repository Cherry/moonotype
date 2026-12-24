import nodecraft from '@nodecraft/eslint-config';

const jsonIgnore = ['**/*.json'];
function withJsonIgnore(configs) {
	return configs.map((config) => {
		return { ...config, ignores: [...(config.ignores || []), ...jsonIgnore] };
	});
}

// the typescript config repeats base; keep only its TypeScript additions so they layer over the node config
const base = new Set(nodecraft.configs.base);
const typescript = nodecraft.configs.typescript
	.filter(config => !base.has(config))
	.map((config) => {
		return { ...config, files: config.files ?? ['**/*.ts'] };
	});

export default [
	{ ignores: ['.cache/**', '.wrangler/**', 'dist/**', '**/node_modules/**'] },

	...withJsonIgnore(nodecraft.configs.base),
	...withJsonIgnore(nodecraft.configs.node),
	...typescript,
	...nodecraft.configs.json,

	{
		files: ['**/*.ts'],
		rules: {
			// most of this code looks glyphs up in tables it has just filled, and each miss would be a bug to crash on
			'@typescript-eslint/no-non-null-assertion': 'off',
		},
	},
];
