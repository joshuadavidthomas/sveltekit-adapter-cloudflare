import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';

test('worker', async ({ page }) => {
	await page.goto('/');
	await expect(page.locator('h1')).toContainText('Sum: 3');
});

test('cloudflare:workers', async ({ request }) => {
	const res = await request.get('/env');
	expect(await res.text()).toBe('from cloudflare.config.ts');
	if (!process.env.DEV) {
		expect(res.headers()['x-instrumented']).toBe('from cloudflare.config.ts');
	}
});

test('$app/env/private reads text bindings from cloudflare.config.ts', async ({ request }) => {
	const res = await request.get('/env/private');
	expect(await res.text()).toBe('from cloudflare.config.ts');
});

test('Request.cf', async ({ request }) => {
	const res = await request.get('cf');
	const cf = await res.json();
	expect(cf.colo).toBeDefined();
});

test('read from $app/server works', async ({ request }) => {
	const content = fs.readFileSync(
		path.resolve(import.meta.dirname, '../src/routes/read/file.txt'),
		'utf-8'
	);
	const response = await request.get('/read');
	expect(await response.text()).toBe(content);
	const subpath = await request.get('/read/subpath');
	expect(await subpath.text()).toBe(content);
});

test('static and prerendered assets', async ({ request }) => {
	const asset = await request.get('/asset.txt');
	expect(await asset.text()).toBe('static asset\n');
	if (!process.env.DEV) {
		expect(asset.headers()['x-static-asset']).toBe('true');
		const redirect = await request.get('/redirect.txt', { maxRedirects: 0 });
		expect(redirect.status()).toBe(302);
		expect(redirect.headers().location).toBe('/asset.txt');
	}
	const prerendered = await request.get('/static');
	expect(await prerendered.text()).toBe('prerendered response');
});

test('prerendering throws', async ({ request }) => {
	test.skip(!!process.env.DEV);
	const res = await request.get('/prerender');
	expect(await res.text()).toContain('Cannot access cloudflare:workers in a prerenderable route');
});

test('CommonJS dependencies can require Node builtins', async ({ request }) => {
	const res = await request.get('/cjs-node-builtin');
	expect(await res.text()).toMatch(/^[0-9a-f]{16}$/);
});

test('dependencies resolve the workerd export condition', async ({ request }) => {
	const res = await request.get('/conditions');
	expect(await res.text()).toBe('workerd');
});

test('imports WebAssembly modules', async ({ request }) => {
	const res = await request.get('/wasm');
	expect(await res.text()).toBe('3');
});

test('leaves text that looks like a WebAssembly import alone', async ({ request }) => {
	const res = await request.get('/wasm-text');
	expect(await res.text()).toBe("import module from './add.wasm';");
});

test('imported content cannot publish other files', () => {
	test.skip(!!process.env.DEV);
	// the post that /content imports names the cloudflare config
	const assets = path.resolve(
		import.meta.dirname,
		'../.cloudflare/output/v1/workers/default/assets/_app/immutable/assets'
	);
	const published = fs.readdirSync(assets).filter((file) => file.startsWith('cloudflare'));
	expect(published).toEqual([]);
});

test('Durable Object from the platform file', async ({ request }) => {
	test.skip(!!process.env.DEV, 'platform exports are only wired in the build output');
	const res = await request.get('/durable-object');
	expect(await res.text()).toBe('Hello, SvelteKit from a Durable Object');
});

test('scheduled handler from the platform file', async ({ request }) => {
	test.skip(!!process.env.DEV, 'platform exports are only wired in the build output');
	// the scheduled trigger endpoint succeeds even when the worker has no `scheduled` handler,
	// so check that the handler ran by having it record a unique cron value
	const cron = `test-${Date.now()}`;
	const res = await request.get(`/cdn-cgi/local/scheduled?cron=${cron}`);
	expect(res.status()).toBe(200);
	const recorded = await request.get('/durable-object?scheduled');
	expect(await recorded.text()).toBe(cron);
});

test('build output wires the platform file into the Worker entrypoint', () => {
	test.skip(!!process.env.DEV, 'build output only exists in preview mode');

	const output = path.resolve(import.meta.dirname, '../.cloudflare/output/v1/workers/default');
	const worker = fs.readFileSync(path.join(output, 'bundle/index.js'), 'utf-8');

	// instrumentation wraps the generated entrypoint and must keep the platform file's exports
	expect(worker).toContain("export * from './server/platform.cloudflare.js';");
	const start = fs.readFileSync(path.join(output, 'bundle/start.js'), 'utf-8');
	expect(start).toContain("import sveltekit from './sveltekit-worker.js';");
	for (const handler of ['scheduled', 'queue', 'email', 'tail']) {
		expect(start).toContain(`platform.${handler}`);
	}
	expect(fs.existsSync(path.join(output, 'bundle/server/platform.cloudflare.js'))).toBe(true);
	expect(fs.readdirSync(path.join(output, 'assets')).filter((f) => f.endsWith('.js'))).toEqual([]);
});
