import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import type { ILoadOptionsFunctions } from 'n8n-workflow';

import { DEFAULT_API_BASE_URL } from '../src/contract';
import { loadEventOptions } from '../src/nodes/FactuareaTrigger/loadEventOptions';
import type { FactuareaHttpRequestOptions } from '../src/client/types';

/**
 * The purchase-order family reaches the picker whole, `purchase_order.overdue`
 * included, through the live catalogue alone.
 *
 * Same double as `loadEventOptions.test.ts`: a stand-in for
 * `ILoadOptionsFunctions` that carries only `getCredentials` and
 * `helpers.httpRequest`, so the REAL client (and its available-only filter)
 * runs in every case. Nothing under `src/` changes for a family to appear: the
 * node reads the STATUS of an entry, never its name.
 *
 * Event names are written inline, case by case, on purpose: no shared constant
 * or fixture list of event names, for the reason documented in
 * `loadEventOptions.test.ts`.
 *
 * This file fixes the whole family and its order. Whether `purchase_order.overdue`
 * is offered while the catalogue declares it `available` and withheld while it
 * declares it `coming_soon` is covered by
 * `loadEventOptionsPurchaseOrderOverdue.test.ts`.
 *
 * Like its siblings, this file is TypeScript: it only runs after `npm run build`.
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

describe('loadEventOptions — the purchase-order family', () => {
	it('offers the eight events of the family, sorted by name, among other families', async () => {
		const context = withCatalogue(
			catalogue(
				entry('sales_order.confirmed', 'available'),
				entry('purchase_order.sent', 'available'),
				entry('invoice.paid', 'available'),
				entry('purchase_order.overdue', 'available'),
				entry('purchase_order.received', 'available'),
				entry('goods_receipt.created', 'available'),
				entry('purchase_order.created', 'available'),
				entry('purchase_order.cancelled', 'available'),
				entry('purchase_order.billed', 'available'),
				entry('stock_transfer.dispatched', 'available'),
				entry('purchase_order.partially_received', 'available'),
				entry('purchase_order.confirmed', 'available'),
			),
		);

		const options = await loadEventOptions.call(context);

		const family = options.filter((option) => String(option.value).startsWith('purchase_order.'));

		// `purchase_order.overdue` sits between `created` and `partially_received`.
		assert.deepEqual(
			family.map((option) => option.value),
			[
				'purchase_order.billed',
				'purchase_order.cancelled',
				'purchase_order.confirmed',
				'purchase_order.created',
				'purchase_order.overdue',
				'purchase_order.partially_received',
				'purchase_order.received',
				'purchase_order.sent',
			],
		);
		// The whole list is sorted by name, not only the family.
		assert.deepEqual(
			options.map((option) => option.name),
			[...options.map((option) => option.name)].sort((left, right) => left.localeCompare(right, 'en')),
		);
		assert.equal(options.length, 12);

		// The name is the value sent on activation and the description is the
		// catalogue's own text.
		for (const option of family) {
			assert.equal(option.name, option.value);
			assert.equal(option.description, `Description of ${String(option.value)}.`);
		}
	});

	it('offers the other seven, in the same order, when the catalogue lacks purchase_order.overdue', async () => {
		const context = withCatalogue(
			catalogue(
				entry('purchase_order.sent', 'available'),
				entry('invoice.paid', 'available'),
				entry('purchase_order.received', 'available'),
				entry('purchase_order.created', 'available'),
				entry('purchase_order.cancelled', 'available'),
				entry('purchase_order.billed', 'available'),
				entry('purchase_order.partially_received', 'available'),
				entry('purchase_order.confirmed', 'available'),
			),
		);

		const options = await loadEventOptions.call(context);

		// No fallback list puts the missing event back: the picker reads the
		// catalogue and nothing else.
		assert.deepEqual(
			options.map((option) => option.value),
			[
				'invoice.paid',
				'purchase_order.billed',
				'purchase_order.cancelled',
				'purchase_order.confirmed',
				'purchase_order.created',
				'purchase_order.partially_received',
				'purchase_order.received',
				'purchase_order.sent',
			],
		);
		assert.equal(
			options.some((option) => option.value === 'purchase_order.overdue'),
			false,
		);
	});
});
