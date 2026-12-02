import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import type { ILoadOptionsFunctions } from 'n8n-workflow';

import { DEFAULT_API_BASE_URL } from '../src/contract';
import { ACCOUNT_EVENT_CATALOG } from '../src/nodes/FactuareaTrigger/accountEventCatalog';
import {
	ERROR_EVENT_CATALOG_UNAVAILABLE,
	ERROR_INSUFFICIENT_SCOPE,
} from '../src/errors';
import { loadEventOptions } from '../src/nodes/FactuareaTrigger/loadEventOptions';
import type { FactuareaHttpRequestOptions } from '../src/client/types';

/**
 * The picker is exercised through a double of `ILoadOptionsFunctions` carrying
 * only the two members this function touches: `getCredentials` and
 * `helpers.httpRequest`.
 *
 * The double stops at the HTTP helper rather than at the client, which means the
 * REAL client runs inside every case below. That is deliberate: the
 * available-only filter lives in the client and this module delegates to it, so
 * a double of the client would assert that the delegation happens while proving
 * nothing about what the user ends up seeing. Driving the real one pins the
 * guarantee the requirement actually states — an announced-but-not-emitted event
 * is not offered — wherever the filter happens to live.
 */

const API_KEY = 'fk_live_thisisnotarealkey';

interface Double {
	readonly context: ILoadOptionsFunctions;
	readonly calls: FactuareaHttpRequestOptions[];
}

/** One programmed answer: what the helper resolves with, or what it throws. */
type Programmed = { readonly resolve: unknown } | { readonly reject: unknown };

/** A full HTTP answer, the shape the helper returns under `returnFullResponse`. */
function answer(statusCode: number, body: unknown): Programmed {
	return { resolve: { statusCode, body, headers: {} } };
}

/** A catalogue answer carrying the entries in the `data` envelope. */
function catalogue(...entries: unknown[]): Programmed {
	return answer(200, { data: entries });
}

/** One catalogue entry, in the shape `GET /v1/event-catalog` returns. */
function entry(name: string, status: 'available' | 'coming_soon'): unknown {
	return {
		name,
		category: name.split('.')[0],
		description: `Description of ${name}.`,
		status,
	};
}

/**
 * A load-options context whose helper answers from a queue, in order.
 *
 * Typed through `as unknown as ILoadOptionsFunctions` because the interface
 * carries dozens of members this function never reaches, and implementing them
 * to satisfy the compiler would say that they matter. What the double DOES carry
 * is exactly what the module is allowed to use: if someone adds a call to
 * `getNode()` or to another helper, these tests fail with a missing member
 * instead of quietly passing.
 */
function loadOptionsDouble(
	credentials: Record<string, unknown>,
	...programmed: Programmed[]
): Double {
	const calls: FactuareaHttpRequestOptions[] = [];
	const queue = [...programmed];

	const context = {
		getCredentials: async () => credentials,
		helpers: {
			httpRequest: async (options: FactuareaHttpRequestOptions) => {
				calls.push(options);
				const next = queue.shift();

				if (next === undefined) {
					throw new Error('The double was called more times than it was programmed for.');
				}

				if ('reject' in next) {
					throw next.reject;
				}

				return next.resolve;
			},
		},
	} as unknown as ILoadOptionsFunctions;

	return { context, calls };
}

/** A double with the ordinary credential of a production account. */
function withCatalogue(...programmed: Programmed[]): Double {
	return loadOptionsDouble({ apiKey: API_KEY, baseUrl: DEFAULT_API_BASE_URL }, ...programmed);
}

/**
 * The only call the double received.
 *
 * `noUncheckedIndexedAccess` makes `calls[0]` possibly undefined, and asserting
 * the count here means every test that reads a call has also pinned how many
 * requests filling the picker made.
 */
function onlyCall(double: Double): FactuareaHttpRequestOptions {
	assert.equal(double.calls.length, 1, 'filling the picker should perform exactly one request');
	const [call] = double.calls;
	assert.ok(call !== undefined);

	return call;
}

describe('loadEventOptions — what the picker offers', () => {
	it('offers only the events the catalogue declares available', async () => {
		const double = withCatalogue(
			catalogue(
				entry('invoice.paid', 'available'),
				entry('order.received', 'coming_soon'),
				entry('quote.approved', 'available'),
			),
		);

		const options = await loadEventOptions.call(double.context);

		// An announced-but-not-emitted event is refused with 422 by the creation
		// call, so offering it would produce an error about a value the node
		// itself had suggested.
		assert.deepEqual(
			options.map((option) => option.name),
			['invoice.paid', 'quote.approved'],
		);
	});

	it('reads the catalogue with the credential of the node', async () => {
		const double = withCatalogue(catalogue(entry('invoice.paid', 'available')));

		await loadEventOptions.call(double.context);

		const call = onlyCall(double);
		assert.equal(call.method, 'GET');
		assert.equal(call.url, `${DEFAULT_API_BASE_URL}/event-catalog`);
		assert.equal(call.headers['Authorization'], `Bearer ${API_KEY}`);
	});

	it('asks for the catalogue on the ROOT, with no company segment', async () => {
		const double = withCatalogue(catalogue(entry('invoice.paid', 'available')));

		await loadEventOptions.call(double.context);

		const call = onlyCall(double);

		// The three webhook-endpoint routes carry `companies/{company}`; this one
		// must not. The catalogue enumerates what the product can emit, the API
		// publishes it at the root of the version, and a prefixed request is a
		// 404 that empties the picker for every workflow at once. The loader also
		// reads no company parameter, so there is nothing here that could grow
		// one by accident.
		assert.doesNotMatch(call.url, /companies/, call.url);
		assert.equal(call.url.endsWith('/v1/event-catalog'), true, call.url);
	});

	it('fills the picker while the Company ID field is still empty', async () => {
		// The double answers no node parameter at all, which is exactly what a
		// node with nothing configured yet looks like. Filling the picker anyway
		// is the behaviour that lets the user pick events and company in either
		// order, and it holds only while this loader stays on the root route.
		const double = withCatalogue(catalogue(entry('invoice.paid', 'available')));

		const options = await loadEventOptions.call(double.context);

		assert.deepEqual(
			options.map((option) => option.value),
			['invoice.paid'],
		);
	});

	it('sends the base URL of the credential when it is not the production one', async () => {
		const double = loadOptionsDouble(
			{ apiKey: API_KEY, baseUrl: 'https://sandbox.factuarea.test/v1' },
			catalogue(entry('invoice.paid', 'available')),
		);

		await loadEventOptions.call(double.context);

		assert.equal(onlyCall(double).url, 'https://sandbox.factuarea.test/v1/event-catalog');
	});

	it('carries the name as the value and the catalogue description as the hint', async () => {
		const double = withCatalogue(catalogue(entry('invoice.paid', 'available')));

		const [option] = await loadEventOptions.call(double.context);

		assert.ok(option !== undefined);
		// The value is what reaches `enabled_events` on activation, so it has to
		// be the catalogue name verbatim and not a prettified label.
		assert.equal(option.name, 'invoice.paid');
		assert.equal(option.value, 'invoice.paid');
		assert.equal(option.description, 'Description of invoice.paid.');
	});
});

describe('loadEventOptions — ordering', () => {
	it('orders the options by name whatever order the catalogue returns them in', async () => {
		const double = withCatalogue(
			catalogue(
				entry('quote.approved', 'available'),
				entry('invoice.paid', 'available'),
				entry('contact.created', 'available'),
			),
		);

		const options = await loadEventOptions.call(double.context);

		assert.deepEqual(
			options.map((option) => option.value),
			['contact.created', 'invoice.paid', 'quote.approved'],
		);
	});

	it('produces the same order for the same catalogue however it is shuffled', async () => {
		const names = ['quote.approved', 'invoice.paid', 'contact.created', 'invoice.sent'];

		// The comparison is pinned to `'en'` so the order does not depend on the
		// host locale: two n8n instances rendering the same catalogue differently
		// is a support ticket nobody can reproduce.
		const first = await loadEventOptions.call(
			withCatalogue(catalogue(...names.map((name) => entry(name, 'available')))).context,
		);
		const second = await loadEventOptions.call(
			withCatalogue(catalogue(...[...names].reverse().map((name) => entry(name, 'available'))))
				.context,
		);

		assert.deepEqual(
			first.map((option) => option.value),
			second.map((option) => option.value),
		);
		assert.deepEqual(
			first.map((option) => option.value),
			['contact.created', 'invoice.paid', 'invoice.sent', 'quote.approved'],
		);
	});
});

describe('loadEventOptions — a failure never becomes a fallback list', () => {
	it('reports the frozen catalogue message when the request does not reach Factuarea', async () => {
		const double = withCatalogue({ reject: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });

		await assert.rejects(
			loadEventOptions.call(double.context),
			(error: unknown) => error instanceof Error && error.message === ERROR_EVENT_CATALOG_UNAVAILABLE,
		);
	});

	it('reports the frozen catalogue message when the API answers with a failure', async () => {
		const double = withCatalogue(
			answer(500, { error: { type: 'api_error', code: 'internal_error', message: 'Error interno.' } }),
		);

		await assert.rejects(
			loadEventOptions.call(double.context),
			(error: unknown) => error instanceof Error && error.message === ERROR_EVENT_CATALOG_UNAVAILABLE,
		);
	});

	it('reports the frozen catalogue message when the credential carries no API key', async () => {
		const double = loadOptionsDouble({ baseUrl: DEFAULT_API_BASE_URL });

		await assert.rejects(
			loadEventOptions.call(double.context),
			(error: unknown) => error instanceof Error && error.message === ERROR_EVENT_CATALOG_UNAVAILABLE,
		);
		assert.equal(double.calls.length, 0, 'an unusable credential must not reach the network');
	});

	it('lets the missing-scope message through unchanged, because it names the remedy', async () => {
		const double = withCatalogue(
			answer(403, {
				error: { type: 'invalid_request_error', code: 'insufficient_scope', message: 'Permisos insuficientes.' },
			}),
		);

		// The only failure that is NOT collapsed into the catalogue message:
		// `ERROR_INSUFFICIENT_SCOPE` says to grant the key `events:read`, and
		// "the catalogue could not be loaded" would send the user to check
		// connectivity instead.
		await assert.rejects(
			loadEventOptions.call(double.context),
			(error: unknown) => error instanceof Error && error.message === ERROR_INSUFFICIENT_SCOPE,
		);
	});

	it('never answers a failure with options', async () => {
		const double = withCatalogue({ reject: new Error('boom') });

		// The whole point of reading the catalogue live: a hand-written fallback
		// list would offer events the API refuses to subscribe to, and the user
		// would meet that refusal later and somewhere else.
		const outcome = await loadEventOptions.call(double.context).then(
			(options) => ({ resolved: options }),
			(error: unknown) => ({ error }),
		);

		assert.ok('error' in outcome, 'a failed catalogue read must not resolve with a list');
	});
});

/**
 * Gives a double the node parameter the picker reads to know the mode.
 *
 * The picker asks `getCurrentNodeParameter('listenOn')`, which is the value as
 * the editor shows it right now, saved or not. A double without it stands for a
 * node whose mode was never saved, which must read as company mode.
 */
function inMode(double: Double, listenOn: unknown): Double {
	(
		double.context as unknown as { getCurrentNodeParameter: (name: string) => unknown }
	).getCurrentNodeParameter = (name: string) => (name === 'listenOn' ? listenOn : undefined);

	return double;
}

describe('loadEventOptions — account mode offers the account events as well', () => {
	it('offers the available catalogue events plus the seventeen account events', async () => {
		const double = inMode(
			withCatalogue(
				catalogue(
					entry('invoice.paid', 'available'),
					entry('order.received', 'coming_soon'),
					entry('quote.approved', 'available'),
				),
			),
			'account',
		);

		const options = await loadEventOptions.call(double.context);
		const values = options.map((option) => option.value);

		assert.deepEqual(
			[...values].sort(),
			['invoice.paid', 'quote.approved', ...ACCOUNT_EVENT_CATALOG].sort(),
		);
		assert.equal(values.filter((value) => String(value).startsWith('account.')).length, 17);
		// The announced-but-not-emitted rule still holds in this mode.
		assert.equal(values.includes('order.received'), false);
	});

	it('still reads the catalogue on the root, with no company and no account segment', async () => {
		const double = inMode(withCatalogue(catalogue(entry('invoice.paid', 'available'))), 'account');

		await loadEventOptions.call(double.context);

		const call = onlyCall(double);
		assert.equal(call.url, `${DEFAULT_API_BASE_URL}/event-catalog`);
		assert.doesNotMatch(call.url, /companies|accounts/, call.url);
	});

	it('orders the merged list by name and describes every option', async () => {
		const double = inMode(
			withCatalogue(catalogue(entry('quote.approved', 'available'), entry('contact.created', 'available'))),
			'account',
		);

		const options = await loadEventOptions.call(double.context);
		const names = options.map((option) => option.name);

		assert.deepEqual(names, [...names].sort((left, right) => left.localeCompare(right, 'en')));
		for (const option of options) {
			assert.equal(option.name, option.value);
			assert.ok((option.description ?? '').length > 0, `${option.name} has no description`);
		}
	});

	it('offers a name once even if the catalogue were to list it', async () => {
		const double = inMode(
			withCatalogue(catalogue(entry('account.member_added', 'available'))),
			'account',
		);

		const options = await loadEventOptions.call(double.context);

		assert.equal(options.filter((option) => option.value === 'account.member_added').length, 1);
		assert.equal(options.length, ACCOUNT_EVENT_CATALOG.length);
	});

	it('does not turn a failed catalogue read into a list of account events only', async () => {
		const double = inMode(withCatalogue({ reject: new Error('boom') }), 'account');

		await assert.rejects(
			loadEventOptions.call(double.context),
			(error: unknown) => error instanceof Error && error.message === ERROR_EVENT_CATALOG_UNAVAILABLE,
		);
	});
});

describe('loadEventOptions — company mode never offers an account event', () => {
	for (const [label, mode] of [
		['company', 'company'],
		['no mode saved', undefined],
		['an unknown mode', 'something-else'],
	] as const) {
		it(`offers no name starting with account. with ${label}`, async () => {
			const double = inMode(
				withCatalogue(catalogue(entry('invoice.paid', 'available'), entry('quote.approved', 'available'))),
				mode,
			);

			const options = await loadEventOptions.call(double.context);

			// A company endpoint rejects every `account.*` name with 422, so offering
			// one would be an option the node cannot activate.
			assert.deepEqual(
				options.map((option) => option.value),
				['invoice.paid', 'quote.approved'],
			);
			assert.equal(
				options.some((option) => String(option.value).startsWith('account.')),
				false,
			);
		});
	}
});

/**
 * ## The ERP families: what the cases below demonstrate
 *
 * That a WHOLE family of events that did not exist when this package was
 * published — the ERP ones: sales orders, purchase orders, goods receipts,
 * warehouses, stock reservations, stock transfers, fulfilment and returns —
 * reaches the picker with the version already on the registry. No line of
 * TypeScript under `src/`, no new release, no second pass through the n8n
 * verification queue. The node never learns the names: it renders whatever the
 * live catalogue declares available at the moment the field is opened.
 *
 * ## Why the REAL client is driven over a doubled request helper
 *
 * The double stops one layer BELOW the client, at the HTTP helper, so the real
 * `listEventCatalog()` runs inside every case here. Doubling the CLIENT instead
 * would pin only that this module calls it: the available-only filter lives in
 * the client, so a stub handing back a ready-made list would keep passing on
 * the day that filter disappeared, while the user started being offered events
 * the creation call refuses with 422. Driving the real one pins what the user
 * ends up seeing, wherever the filter happens to live.
 *
 * ## These cases do not touch `src/`, and that IS the result
 *
 * Nothing in the node changed to make them pass. If making a new event appear
 * in the picker ever required editing `src/`, the promise this package makes —
 * new events without updating the package — would be false, and the promise,
 * not the test, would be the thing to revisit.
 *
 * ## The event names are written inline, case by case, on purpose
 *
 * No shared constant, no fixture array, no helper enumerating ERP names.
 * `scripts/check-package-constraints.mjs` refuses a group of event-name
 * literals in the published artefact; a shared constant in the test tree would
 * be that same fixed list in the place where nobody looks at it, and the place
 * the next person would copy it from.
 *
 * ## Running them needs a build, so it happens in validation
 *
 * These cases are TypeScript, and `npm test` runs `dist/test/*.test.js`: they
 * only execute after `npm run build`. That build is a shared, serial step, so
 * these cases run in the validation phase of this change and not in the phase
 * that writes them.
 *
 * Names checked on 2026-12-02 against `enabled_events` of the final public API
 * document (sha256 a98bde4c...): 41 ERP names and the 3 store-order names, all
 * of them `available`. The final catalogue announces no event as `coming_soon`,
 * so the cases below that withhold one run on a catalogue that would announce
 * it: the status is part of the contract (`EventCatalogEntry.status`).
 */

describe('loadEventOptions — a family of events the package never knew about', () => {
	it('offers an ERP sales-order event the catalogue declares available', async () => {
		const double = withCatalogue(catalogue(entry('sales_order.confirmed', 'available')));

		const [option] = await loadEventOptions.call(double.context);

		assert.ok(option !== undefined);
		// The value is what reaches `enabled_events` on activation, so it is the
		// catalogue name verbatim. The description is the catalogue's own text,
		// handed over untouched: Factuarea writes it in Spanish and the node
		// neither rewrites nor translates it.
		assert.equal(option.name, 'sales_order.confirmed');
		assert.equal(option.value, 'sales_order.confirmed');
		assert.equal(option.description, 'Description of sales_order.confirmed.');
	});

	it('does not offer the ERP event the catalogue announces but does not emit yet', async () => {
		const double = withCatalogue(
			catalogue(
				entry('sales_order.confirmed', 'available'),
				entry('order.received', 'coming_soon'),
			),
		);

		const options = await loadEventOptions.call(double.context);

		// `order.received` was the last announced entry of the monorepo's
		// `EventName::RESERVED` and is `available` in the final catalogue, so
		// nothing is announced today. Which names are announced at any moment
		// is the catalogue's business: this node reads the STATUS and never the
		// name, which is why that promotion needed no release of this package
		// either.
		assert.deepEqual(
			options.map((option) => option.value),
			['sales_order.confirmed'],
		);
	});

	it('offers every active ERP family in one sorted list, mixed with the older ones', async () => {
		const double = withCatalogue(
			catalogue(
				entry('warehouse.created', 'available'),
				entry('sales_order.confirmed', 'available'),
				entry('invoice.paid', 'available'),
				entry('stock_transfer.dispatched', 'available'),
				entry('order.received', 'coming_soon'),
				entry('return.refunded', 'available'),
				entry('contact.created', 'available'),
				entry('goods_receipt.posted', 'available'),
				entry('purchase_order.received', 'available'),
				entry('fulfilment.delivered', 'available'),
				entry('quote.approved', 'available'),
				entry('stock_reservation.released', 'available'),
				entry('sales_order.cancelled', 'available'),
			),
		);

		const options = await loadEventOptions.call(double.context);

		// Eight ERP families and three older ones in a single list, ordered by
		// name with the comparison pinned to `'en'` — the same order on every
		// host — and with no grouping, no section and no prefix the node knows
		// about: an ERP entry is an ordinary row. The announced one is the only
		// absence, and it is the filter's doing, not a rule about the ERP.
		assert.deepEqual(
			options.map((option) => option.value),
			[
				'contact.created',
				'fulfilment.delivered',
				'goods_receipt.posted',
				'invoice.paid',
				'purchase_order.received',
				'quote.approved',
				'return.refunded',
				'sales_order.cancelled',
				'sales_order.confirmed',
				'stock_reservation.released',
				'stock_transfer.dispatched',
				'warehouse.created',
			],
		);
	});
});

describe('loadEventOptions — the picker carries no list of its own', () => {
	it('answers an empty catalogue with zero options instead of a fallback list', async () => {
		const double = withCatalogue(catalogue());

		const options = await loadEventOptions.call(double.context);

		// An empty catalogue is the strongest statement this function can make
		// about not carrying names: if any list were compiled into it, this is
		// where it would show up.
		assert.deepEqual(options, []);
	});

	it('answers an unreadable catalogue with the declared error and no options', async () => {
		// A body where the envelope holds an object instead of a list: readable
		// HTTP, unreadable catalogue. The client turns it into the frozen
		// message rather than salvaging part of it.
		const double = withCatalogue(answer(200, { data: { name: 'sales_order.confirmed' } }));

		const outcome = await loadEventOptions.call(double.context).then(
			(options) => ({ resolved: options }),
			(error: unknown) => ({ error }),
		);

		assert.ok('error' in outcome, 'an unreadable catalogue must not resolve with a list');
		assert.ok(
			outcome.error instanceof Error &&
				outcome.error.message === ERROR_EVENT_CATALOG_UNAVAILABLE,
		);
	});

	it('still reports a missing permission with the message that names the remedy', async () => {
		const double = withCatalogue(
			answer(403, {
				error: {
					type: 'authorization_error',
					code: 'insufficient_scope',
					message: 'La API key no tiene el scope events:read.',
				},
			}),
		);

		const outcome = await loadEventOptions.call(double.context).then(
			(options) => ({ resolved: options }),
			(error: unknown) => ({ error }),
		);

		assert.ok('error' in outcome, 'a missing permission must not resolve with a list');
		assert.ok(outcome.error instanceof Error);
		// The ERP families reach the picker through the same permission as every
		// other family, and a key without it must keep meeting the message that
		// says WHICH permission to grant. Collapsed into the catalogue message,
		// this failure would send the user to check connectivity instead.
		assert.equal(outcome.error.message, ERROR_INSUFFICIENT_SCOPE);
		assert.ok(outcome.error.message.includes('events read permission'));
		assert.notEqual(outcome.error.message, ERROR_EVENT_CATALOG_UNAVAILABLE);
	});
});
