import { Adapter } from '@sveltejs/kit';
import { PluginConfig } from '@cloudflare/vite-plugin';

export default function plugin(options?: AdapterOptions): Adapter;

export interface AdapterOptions {
	/**
	 * Whether and where to persist the data of local bindings, such as KV and D1, during
	 * `vite dev` and `vite preview`.
	 * @default true
	 * @see https://developers.cloudflare.com/workers/vite-plugin/reference/api/#interface-pluginconfig
	 */
	persistState?: PluginConfig['persistState'];

	/**
	 * Whether bindings with `dev.remote` in `cloudflare.config.ts` connect to the real resources
	 * on your Cloudflare account during `vite dev` and `vite preview`.
	 * @default true
	 * @see https://developers.cloudflare.com/workers/vite-plugin/reference/api/#interface-pluginconfig
	 */
	remoteBindings?: PluginConfig['remoteBindings'];

	/**
	 * Whether to build a Worker. It defaults to `true`. Set this to `false` if you only
	 * want to deploy static assets. In that case, the adapter sets
	 * [`assets.notFoundHandling`](https://developers.cloudflare.com/workers/static-assets/#routing-behavior)
	 * to `"404-page"`, if not already set.
	 *
	 * @default true
	 * @since 9.0.0
	 */
	worker?: boolean;

	/**
	 * Override the convention-file path for Cloudflare-specific platform
	 * extensions, relative to the Vite root. The file may export any subset of
	 * the handler functions `scheduled`, `queue`, `email`, and `tail`, plus named
	 * exports such as Durable Object classes, WorkerEntrypoint classes, and
	 * WorkflowEntrypoint classes. Defaults to whichever `platform.cloudflare.<ext>`
	 * exists in `files.src`, where `<ext>` iterates over `moduleExtensions`.
	 */
	platform?: string;
}
