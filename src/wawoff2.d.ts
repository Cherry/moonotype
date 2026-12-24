declare module 'wawoff2' {
	const wawoff: {
		compress(font: Uint8Array): Promise<Uint8Array>;
	};
	export default wawoff;
}
