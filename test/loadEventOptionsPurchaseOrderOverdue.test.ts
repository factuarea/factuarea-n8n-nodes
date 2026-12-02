import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import type { ILoadOptionsFunctions } from 'n8n-workflow';

import { DEFAULT_API_BASE_URL } from '../src/contract';
import { loadEventOptions } from '../src/nodes/FactuareaTrigger/loadEventOptions';
import type { FactuareaHttpRequestOptions } from '../src/client/types';

/**
 * `purchase_order.overdue` reaches the picker through the live catalogue alone.
 *
 * Same double as `loadEventOptions.test.ts`: a stand-in for
 * `ILoadOptionsFunctions` that carries only `getCredentials` and
 * `helpers.httpRequest`, so the REAL client (and its available-only filter)
 * runs in every case. Nothing under `src/` changes for the event to appear or
 * to be withheld: the node reads the STATUS of an entry, never its name.
 *
 * The event name is written inline, case by case, on purpose: no shared
 * constant or fixture list of event names, for the reason documented in
 * `loadEventOptions.test.ts`.
 *
 * The final catalogue lists `purchase_order.overdue` as `available` and
 * announces no event as `coming_soon`. The cases that withhold it run on a
 * catalogue that WOULD announce it: the status is part of the contract
 * (`EventCatalogEntry.status`), and the filter is the node's whatever the name.
 *
 * Like its sibling, this file is TypeScript: it only runs after `npm run build`.
 */

const API_KEY = 'fk_live_thisisnotarealkey';

type Programmed = { readonly resolve: unknown } | { readonly reject: unknown };

function catalogue(...entries: unknown[]): Programmed {
	return { resolve: { statusCode: 200, body: { data: entries }, headers: {} } };
}

function entry(name: string, status: 'available' | 'coming_soon'): unknown {
	return {
		name,
		category: name.split('.')[0],
		description: `Description of ${name}.`,
		status,
	};
}

function withCatalogue(...programmed: Programmed[]): ILoadOptionsFunctions {
	const queue = [...programmed];

	return {
		getCredentials: async () => ({ apiKey: API_KEY, baseUrl: DEFAULT_API_BASE_URL }),
		helpers: {
			httpRequest: async (_options: FactuareaHttpRequestOptions) => {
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
}

describe('loadEventOptions — purchase_order.overdue', () => {
	it('offers it when the catalogue declares it available', async () => {
		const context = withCatalogue(
			catalogue(
				entry('purchase_order.cancelled', 'available'),
				entry('purchase_order.overdue', 'available'),
				entry('purchase_order.received', 'available'),
			),
		);

		const options = await loadEventOptions.call(context);

		// The value is what reaches `enabled_events` on activation, so it is the
		// catalogue name verbatim; the description is the catalogue's own text.
		assert.deepEqual(
			options.map((option) => option.value),
			['purchase_order.cancelled', 'purchase_order.overdue', 'purchase_order.received'],
		);
		const overdue = options.find((option) => option.value === 'purchase_order.overdue');
		assert.ok(overdue !== undefined);
		assert.equal(overdue.name, 'purchase_order.overdue');
		assert.equal(overdue.description, 'Description of purchase_order.overdue.');
	});

	it('does not offer it while the catalogue announces it as coming_soon', async () => {
		const context = withCatalogue(
			catalogue(
				entry('purchase_order.cancelled', 'available'),
				entry('purchase_order.overdue', 'coming_soon'),
				entry('purchase_order.received', 'available'),
			),
		);

		const options = await loadEventOptions.call(context);

		// An announced-but-not-emitted event is refused with 422 by the creation
		// call, so the picker must not suggest it.
		assert.deepEqual(
			options.map((option) => option.value),
			['purchase_order.cancelled', 'purchase_order.received'],
		);
	});

	it('follows the catalogue status alone: the same name flips with the status', async () => {
		const announced = await loadEventOptions.call(
			withCatalogue(catalogue(entry('purchase_order.overdue', 'coming_soon'))),
		);
		const available = await loadEventOptions.call(
			withCatalogue(catalogue(entry('purchase_order.overdue', 'available'))),
		);

		assert.deepEqual(announced, []);
		assert.deepEqual(
			available.map((option) => option.value),
			['purchase_order.overdue'],
		);
	});
});
