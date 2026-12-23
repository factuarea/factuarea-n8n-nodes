import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { IHttpRequestOptions, ILoadOptionsFunctions } from 'n8n-workflow';

import { createFactuareaApiClient } from '../src/client/factuareaApiClient';
import { isSecureUrl } from '../src/client/secureUrl';
import { FactuareaApi } from '../src/credentials/FactuareaApi.credentials';
import { ERROR_BASE_URL_NOT_SECURE } from '../src/errors';
import { loadEventOptions } from '../src/nodes/FactuareaTrigger/loadEventOptions';

const API_KEY = 'fk_live_thisisnotarealkey';

const SECURE = [
	'https://api.factuarea.com/v1',
	'HTTPS://api.factuarea.com/v1',
	'http://localhost/v1',
	'http://LocalHost:8000/v1',
	'http://127.0.0.1:8000/v1',
	'http://127.1/v1',
	'http://127.0.0.53/v1',
	'http://[::1]:8000/v1',
];

const NOT_SECURE = [
	'http://api.factuarea.com/v1',
	'http://localhost.example.com/v1',
	'http://127.0.0.1.example.com/v1',
	'http://127.0.0.1@example.com/v1',
	'http://host.docker.internal:8000/v1',
	'http://192.168.1.10/v1',
	'http://[::2]/v1',
	'ftp://localhost/v1',
	'api.factuarea.com/v1',
	'',
];

const neverCalled = async (): Promise<unknown> => {
	throw new Error('A request left the node.');
};

describe('the base URL the API key travels to', () => {
	it('is https, or plain http on this same machine', () => {
		for (const url of SECURE) {
			assert.equal(isSecureUrl(url), true, url);
		}

		for (const url of NOT_SECURE) {
			assert.equal(isSecureUrl(url), false, url);
		}
	});

	it('is checked before the client can send anything', () => {
		for (const baseUrl of NOT_SECURE) {
			assert.throws(
				() => createFactuareaApiClient(neverCalled, { baseUrl, apiKey: API_KEY }),
				{ message: ERROR_BASE_URL_NOT_SECURE },
				baseUrl,
			);
		}

		for (const baseUrl of SECURE) {
			createFactuareaApiClient(neverCalled, { baseUrl, apiKey: API_KEY });
		}
	});

	it('is what the event picker reports, not a generic failure', async () => {
		const context = {
			getCredentials: async () => ({ apiKey: API_KEY, baseUrl: 'http://api.factuarea.com/v1' }),
			getNodeParameter: (_name: string, fallback: unknown) => fallback,
			getCurrentNodeParameter: () => undefined,
			helpers: { httpRequest: neverCalled },
		} as unknown as ILoadOptionsFunctions;

		await assert.rejects(loadEventOptions.call(context), { message: ERROR_BASE_URL_NOT_SECURE });
	});

	describe('in the credential, which signs the connection test', () => {
		const sign = async (baseUrl: string, request: Partial<IHttpRequestOptions>) => {
			const { authenticate } = new FactuareaApi();
			assert.equal(typeof authenticate, 'function');

			return (authenticate as Exclude<typeof authenticate, { type: 'generic' }>)(
				{ apiKey: API_KEY, baseUrl },
				request as IHttpRequestOptions,
			);
		};

		it('adds the key to a request towards a secure base URL', async () => {
			const signed = await sign('https://api.factuarea.com/v1', {
				url: 'https://api.factuarea.com/v1/event-catalog',
				headers: { Accept: 'application/json' },
			});

			assert.deepEqual(signed.headers, {
				Accept: 'application/json',
				Authorization: `Bearer ${API_KEY}`,
			});
		});

		it('refuses a base URL that is not secure', async () => {
			await assert.rejects(
				sign('http://api.factuarea.com/v1', { url: 'http://api.factuarea.com/v1/event-catalog' }),
				{ message: ERROR_BASE_URL_NOT_SECURE },
			);
		});

		it('refuses a request of another node towards a plain http address', async () => {
			for (const request of [
				{ url: 'http://example.com/v1/event-catalog' },
				{ uri: 'http://example.com/v1/event-catalog' },
				{ baseURL: 'http://example.com/v1', url: '/event-catalog' },
			]) {
				await assert.rejects(
					sign('https://api.factuarea.com/v1', request as Partial<IHttpRequestOptions>),
					{ message: ERROR_BASE_URL_NOT_SECURE },
					JSON.stringify(request),
				);
			}
		});
	});
});
