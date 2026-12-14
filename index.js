/** @import { ResolvedOutputWorkerConfig } from '@cloudflare/build-output-utils' */
/** @import { CloudflareConfig } from '@cloudflare/vite-plugin' */
/** @import { ResolvedConfig } from 'vite' */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
	cleanBuildOutputDir,
	getWorkerAssetsDir,
	getWorkerBundleDir,
	writeRootConfig,
	writeWorkerConfig
} from '@cloudflare/build-output-utils';
import { getRequest } from '@sveltejs/kit/node';
import { plugin_config } from './config.js';
import { plugin_platform } from './platform.js';
import { plugin_wasm, restore_wasm_imports } from './wasm.js';
import {
	get_assets_binding,
	resolve_not_found_handling,
	generate_redirects,
	append_headers,
	is_dev_or_build,
	sync_process_env
} from './utils.js';

const files = fileURLToPath(new URL('./files', import.meta.url));

// the SSR build compiles the platform file to this entry, which `builder.writeServer` copies
// into the Worker's `server` directory
const platform_input = 'platform.cloudflare';
const platform_import = `./server/${platform_input}.js`;

/** @type {typeof import('./index.js').default} */
export default function (options = {}) {
	options.worker ??= true;

	// Add a random query so we can reliably string-replace the stub
	const stub_import =
		import.meta.resolve('./src/virtual-cloudflare-workers.js') + '?' + crypto.randomUUID();

	/** @type {ResolvedConfig} */
	let vite_config;
	/** @type {CloudflareConfig} */
	let cloudflare_config;

	if (/** @type {Record<string, unknown>} */ (options).config !== undefined) {
		throw new Error(
			'The adapter `config` option has been removed. Please remove it from your adapter configuration'
		);
	}

	if (/** @type {Record<string, unknown>} */ (options).platformProxy !== undefined) {
		throw new Error(
			'The adapter `platformProxy` option has been removed. Use the `persistState` and `remoteBindings` options instead'
		);
	}

	/** @type {string | undefined} */
	let platform_entry;

	return {
		name: '@joshthomas/sveltekit-adapter-cloudflare',
		async adapt(builder) {
			if (fs.existsSync(`${builder.config.files.assets}/_headers`)) {
				throw new Error(
					`The _headers file should be placed in the project root rather than the ${builder.config.files.assets} directory`
				);
			}

			if (fs.existsSync(`${builder.config.files.assets}/_redirects`)) {
				throw new Error(
					`The _redirects file should be placed in the project root rather than the ${builder.config.files.assets} directory`
				);
			}

			await cleanBuildOutputDir(vite_config.root);

			const assets = getWorkerAssetsDir(vite_config.root);
			fs.mkdirSync(assets, { recursive: true });

			// client assets and prerendered pages
			const assets_dest = `${assets}${builder.config.paths.base}`;
			fs.mkdirSync(assets_dest, { recursive: true });

			// If no Worker script is present or the Worker fetches an asset,
			// this file is served when a request fails to match an asset.
			const not_found_handling = resolve_not_found_handling(
				cloudflare_config.worker,
				!!options.worker
			);

			if (not_found_handling === '404-page') {
				// generate 404.html first which can then be overridden by prerendering, if the user defined such a page.
				await builder.generateFallback(path.join(assets, '404.html'));
			}
			builder.writeClient(assets_dest);
			restore_wasm_imports(`${assets}/${builder.getAppPath()}/immutable/assets`);
			builder.writePrerendered(assets_dest);
			if (not_found_handling === 'single-page-application') {
				// this is served with a 200 OK
				await builder.generateFallback(path.join(assets, 'index.html'));
			}

			if (options.worker) {
				const worker_dir = getWorkerBundleDir(vite_config.root);
				const worker_dest = `${worker_dir}/index.js`;
				const sveltekit_worker_dest = `${worker_dir}/sveltekit-worker.js`;
				const server_dir = `${worker_dir}/server`;
				builder.writeServer(server_dir);
				replace_stub(server_dir, stub_import);
				restore_wasm_imports(server_dir);

				builder.generateServerInstance(`${worker_dir}/server.js`, { serverDirectory: server_dir });
				// with a platform file, the SvelteKit worker becomes a module that a generated entrypoint wraps
				builder.copy(`${files}/worker.js`, platform_entry ? sveltekit_worker_dest : worker_dest, {
					replace: {
						SERVER: './server.js',
						BASE_PATH: JSON.stringify(builder.config.paths.base),
						APP_PATH: JSON.stringify(builder.getAppPath()),
						MANIFEST_ASSETS: `new Set(${JSON.stringify(builder.manifest.assets.map((a) => a.path))})`,
						PRERENDERED: `new Set(${JSON.stringify(builder.prerendered.paths)})`,
						ASSETS_BINDING: get_assets_binding(cloudflare_config.worker)
					}
				});
				if (platform_entry) {
					fs.writeFileSync(worker_dest, create_platform_worker());
				}

				if (builder.hasServerInstrumentationFile()) {
					const initializer = builder.createInstrumentationInitializer({
						outputDirectory: worker_dir,
						serverDirectory: server_dir,
						environment: `import { env } from 'cloudflare:workers';\nexport default env;\n`
					});
					builder.instrument({
						entrypoint: worker_dest,
						instrumentation: `${server_dir}/instrumentation.server.js`,
						initializer,
						module: {
							generateText: ({ instrumentation, start, initializer }) =>
								`import './${initializer}';\nimport './${instrumentation}';\n` +
								// Cloudflare looks up classes such as Durable Objects among the entrypoint's exports
								(platform_entry ? `export * from '${platform_import}';\n` : '') +
								`export { default } from './${start}';\n`
						}
					});
				}
			}

			// _headers
			const headers_src = '_headers';
			const headers_dest = `${assets}/_headers`;
			/** @type {string | undefined} */
			let headers;
			if (fs.existsSync(headers_src)) {
				headers = fs.readFileSync(headers_src, 'utf-8');
			}
			fs.writeFileSync(headers_dest, generate_headers(builder.getAppPath(), headers));

			// _redirects
			const redirects_src = '_redirects';
			const redirects_dest = `${assets}/_redirects`;
			if (fs.existsSync(redirects_src)) {
				fs.copyFileSync(redirects_src, redirects_dest);
			}
			const prerendered_redirects = generate_redirects(builder.prerendered.redirects, builder.log);
			if (prerendered_redirects) {
				fs.writeFileSync(redirects_dest, prerendered_redirects, { flag: 'a' });
			}

			/** @type {ResolvedOutputWorkerConfig} */
			const output_config = {
				...cloudflare_config.worker,
				assets: { ...cloudflare_config.worker.assets, notFoundHandling: not_found_handling }
			};

			// write the deployment config picked up by cf deploy
			// see https://github.com/cloudflare/workers-sdk/blob/main/packages/vite-plugin-cloudflare/src/plugins/build-output.ts
			await writeWorkerConfig({
				root: vite_config.root,
				config: output_config,
				manifest: options.worker
					? {
							type: 'partial',
							mainModule: 'index.js',
							modules: get_wasm_modules(getWorkerBundleDir(vite_config.root))
						}
					: undefined
			});

			/** @type {{ name: string, version: string }} */
			const { name, version } = JSON.parse(
				fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')
			);
			await writeRootConfig({
				root: vite_config.root,
				settings: {
					accountId: cloudflare_config.accountId,
					complianceRegion: cloudflare_config.complianceRegion
				},
				buildContext: {
					isPreview: process.env.CLOUDFLARE_PREVIEW_BUILD === 'true',
					mode: vite_config.mode
				},
				producer: { name, version }
			});
		},
		supports: {
			read: () => true,
			instrumentation: () => true
		},
		vite: ({ config }) => {
			if (config.paths.assets) {
				throw new Error(
					'@sveltejs/adapter-cloudflare does not support `paths.assets`. Remove it from your SvelteKit configuration.'
				);
			}

			return {
				customPreview: true,
				getRequest(options) {
					const request = getRequest(options);
					/** @type {import('@cloudflare/workers-types').Request} */ (
						/** @type {unknown} */ (request)
					).cf = globalThis.__sveltekit_cloudflare_platform?.cf;
					return request;
				},
				plugins: [
					{
						name: 'vite-plugin-sveltekit-adapter-cloudflare-resolved-config',
						configResolved(config) {
							vite_config = config;
						}
					},
					...plugin_config(
						(config) => (cloudflare_config = config),
						[
							config.files.hooks.server,
							config.files.hooks.universal,
							`${config.files.src}/instrumentation.server`
						].map(posixify),
						options
					),
					...plugin_wasm(),
					{
						name: 'vite-plugin-sveltekit-adapter-cloudflare-platform-file',
						apply: 'build',
						config(user_config) {
							if (!options.worker) return;
							const root = path.resolve(user_config.root ?? process.cwd());
							platform_entry = resolve_platform_entry(
								root,
								options.platform,
								path.resolve(root, config.files.src),
								config.moduleExtensions
							);
						},
						configEnvironment: {
							// runs after SvelteKit has set the server entries
							order: 'post',
							handler(name, config) {
								const input = config.build?.rolldownOptions?.input;
								if (name !== 'ssr' || !platform_entry || !input || typeof input !== 'object') {
									return;
								}
								/** @type {Record<string, string>} */ (input)[platform_input] = platform_entry;
							}
						}
					},
					{
						name: 'vite-plugin-sveltekit-adapter-cloudflare-env',
						apply: is_dev_or_build,
						config: {
							// runs after `cloudflare.config.ts` is resolved but before sveltekit reads `process.env`
							order: 'post',
							handler() {
								sync_process_env(cloudflare_config.worker);
							}
						}
					},
					plugin_platform({
						get_config: () => cloudflare_config,
						adapter_options: options,
						out_dir: config.outDir,
						stub_import
					})
				]
			};
		}
	};
}

/**
 * @param {string} app_dir
 * @param {string | undefined} content existing `_headers` file content
 * @returns {string}
 */
function generate_headers(app_dir, content = '') {
	content = append_headers(
		`/${app_dir}/*`,
		['X-Robots-Tag: noindex', 'Cache-Control: no-cache'],
		content
	);

	content = append_headers(
		`/${app_dir}/immutable/*`,
		['! Cache-Control', 'Cache-Control: public, immutable, max-age=31536000'],
		content
	);

	return content;
}

/**
 * Finds the `.wasm` files in the Worker's bundle, which the build output has to list
 * because only JavaScript modules and source maps are found automatically
 * @param {string} directory
 * @returns {Record<string, { type: 'wasm' }>}
 */
function get_wasm_modules(directory) {
	/** @type {Record<string, { type: 'wasm' }>} */
	const modules = {};

	for (const file of fs.readdirSync(directory, { recursive: true, encoding: 'utf8' })) {
		if (file.endsWith('.wasm')) modules[posixify(file)] = { type: 'wasm' };
	}

	return modules;
}

/** @param {string} str */
function posixify(str) {
	return str.replace(/\\/g, '/');
}

/**
 * @param {string} directory
 * @param {string} stub_import
 */
function replace_stub(directory, stub_import) {
	// Pad outside the string literal so that existing source-map columns stay valid.
	const padding = ' '.repeat(stub_import.length - 'cloudflare:workers'.length);
	// recurse, find stub_import, replace with "cloudflare:workers"
	const files = fs.readdirSync(directory);
	for (const file of files) {
		const file_path = path.join(directory, file);
		if (fs.statSync(file_path).isDirectory()) {
			replace_stub(file_path, stub_import);
		} else if (file.endsWith('.js')) {
			let contents = fs.readFileSync(file_path, 'utf8');
			if (contents.includes(stub_import)) {
				for (const quote of ['"', "'"]) {
					contents = contents.replaceAll(
						`${quote}${stub_import}${quote}`,
						`${quote}cloudflare:workers${quote}${padding}`
					);
				}
				fs.writeFileSync(file_path, contents);
			}
		}
	}
}

/**
 * @param {string} root the Vite project root
 * @param {string | undefined} platform the `platform` adapter option
 * @param {string} src SvelteKit's `files.src`, resolved
 * @param {string[]} module_extensions
 * @returns {string | undefined}
 */
function resolve_platform_entry(root, platform, src, module_extensions) {
	if (platform) {
		const resolved = path.resolve(root, platform);
		if (!fs.existsSync(resolved)) {
			throw new Error(`Could not find Cloudflare platform entry: ${platform}`);
		}

		return resolved;
	}

	const matches = module_extensions
		.map((ext) => path.join(src, `platform.cloudflare${ext}`))
		.filter((candidate) => fs.existsSync(candidate));

	if (matches.length > 1) {
		throw new Error(
			`Found multiple Cloudflare platform files. Keep only one of:\n${matches.map((match) => `- ${match}`).join('\n')}`
		);
	}

	return matches[0];
}

/**
 * The Worker entrypoint that re-exports the platform file and merges its
 * handlers into the SvelteKit worker's default export
 * @returns {string}
 */
function create_platform_worker() {
	return [
		"import sveltekit from './sveltekit-worker.js';",
		`import * as platform from '${platform_import}';`,
		`export * from '${platform_import}';`,
		'',
		'export default {',
		'\t...sveltekit,',
		'\t...(platform.scheduled && { scheduled: platform.scheduled }),',
		'\t...(platform.queue && { queue: platform.queue }),',
		'\t...(platform.email && { email: platform.email }),',
		'\t...(platform.tail && { tail: platform.tail })',
		'};',
		''
	].join('\n');
}
