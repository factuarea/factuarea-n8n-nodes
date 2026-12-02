import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import type { ILoadOptionsFunctions } from 'n8n-workflow';

import { DEFAULT_API_BASE_URL } from '../src/contract';
import { loadEventOptions } from '../src/nodes/FactuareaTrigger/loadEventOptions';
import type { FactuareaHttpRequestOptions } from '../src/client/types';

/**
 * The internal events of the ERP never reach the picker, and the reason lives in
 * the public catalogue, not in this node.
 *
 * The five internal names below are domain events the app records and does not
 * publish as webhook events: some surface in the activity of a document, one is
 * a failure of the store outbox. They are absent from the 215 `enabled_events`
 * of the final public API document, so the catalogue never lists them. The
 * available names in the first case are all in that list.
 *
 * Same double as `loadEventOptions.test.ts`: a stand-in for
 * `ILoadOptionsFunctions` that carries only `getCredentials` and
 * `helpers.httpRequest`, so the REAL client runs in every case. Nothing under
 * `src/` filters by event name: an event absent from the catalogue is absent
 * from the picker, and one present is offered. There is no fallback list either.
 *
 * Event names are written inline, case by case, on purpose: no shared constant
 * or fixture list of event names, for the reason documented in
 * `loadEventOptions.test.ts`.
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

describe('loadEventOptions — internal ERP events', () => {
	it('offers exactly the available events of the catalogue and none of the five internal ones', async () => {
		const context = withCatalogue(
			catalogue(
				entry('sales_order.confirmed', 'available'),
				entry('stock_transfer.dispatched', 'available'),
				entry('goods_receipt.created', 'available'),
				entry('purchase_order.overdue', 'available'),
				entry('order.received', 'available'),
				entry('sales_order.cancelled', 'available'),
				entry('stock_transfer.received', 'available'),
				entry('goods_receipt.posted', 'available'),
				entry('purchase_order.created', 'available'),
				entry('order.refunded', 'available'),
			),
		);

		const options = await loadEventOptions.call(context);

		assert.deepEqual(
			options.map((option) => option.value),
			[
				'goods_receipt.created',
				'goods_receipt.posted',
				'order.received',
				'order.refunded',
				'purchase_order.created',
				'purchase_order.overdue',
				'sales_order.cancelled',
				'sales_order.confirmed',
				'stock_transfer.dispatched',
				'stock_transfer.received',
			],
		);

		const values = options.map((option) => option.value);
		for (const internal of [
			'stock_transfer.partially_received',
			'goods_receipt.rejection_recorded',
			'purchase_order.closed_with_pending',
			'sales_order.buyer_notice_outcome',
			'integration.store_outbound_job_failed_permanently',
		]) {
			assert.equal(values.includes(internal), false, `${internal} must not reach the picker`);
		}
	});

	it('would offer one of them if the catalogue carried it: the node does not filter by name', async () => {
		const context = withCatalogue(
			catalogue(
				entry('stock_transfer.dispatched', 'available'),
				entry('stock_transfer.partially_received', 'available'),
				entry('goods_receipt.rejection_recorded', 'available'),
				entry('purchase_order.closed_with_pending', 'available'),
				entry('sales_order.buyer_notice_outcome', 'available'),
				entry('integration.store_outbound_job_failed_permanently', 'available'),
			),
		);

		const options = await loadEventOptions.call(context);

		// The guarantee that these five stay out of the picker is that the public
		// catalogue does not list them. This case documents that it is not a rule
		// of the node: whatever the catalogue lists as available is offered.
		assert.deepEqual(
			options.map((option) => option.value),
			[
				'goods_receipt.rejection_recorded',
				'integration.store_outbound_job_failed_permanently',
				'purchase_order.closed_with_pending',
				'sales_order.buyer_notice_outcome',
				'stock_transfer.dispatched',
				'stock_transfer.partially_received',
			],
		);
	});
});
