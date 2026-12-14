import { sveltekit } from '@sveltejs/kit/vite';
import adapter from '../../../index.js';

/** @type {import('vite').UserConfig} */
const config = {
	build: {
		minify: false,
		sourcemap: true
	},
	plugins: [
		sveltekit({
			adapter: adapter({ platform: 'src/custom-platform.js' })
		})
	]
};

export default config;
