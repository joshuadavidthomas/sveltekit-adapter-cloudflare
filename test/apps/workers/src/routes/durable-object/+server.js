import { exports } from 'cloudflare:workers';

export async function GET({ url }) {
	const stub = exports.ExampleDurableObject.getByName('test');
	if (url.searchParams.has('scheduled')) {
		return new Response(String(await stub.last_scheduled()));
	}
	return new Response(await stub.greet('SvelteKit'));
}
