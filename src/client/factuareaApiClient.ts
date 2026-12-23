/**
 * The client for the four Factuarea public API v1 operations this node performs.
 *
 * It owns no transport of its own. n8n injects `this.helpers.httpRequest` and
 * that function arrives here as `FactuareaHttpRequester`, which is why the
 * package declares no runtime dependency and why the tests can hand it a double
 * without a mocking library.
 *
 * ## Every failure is translated, and never echoed
 *
 * The API answers a failure with `{ error: { type, code, subcode?, message,
 * param? } }`, and `message` is written in Spanish for an audience that is not
 * this node's. Worse, an error body can carry account data. So the raw body
 * NEVER reaches a thrown message: it is read for its `code`, `subcode` and
 * `param`, and then discarded. What surfaces is one of the frozen English
 * messages of `src/errors.ts`, or — when nothing in the catalogue fits — a
 * message composed here that names the OPERATION and the HTTP status and
 * nothing else.
 *
 * The discriminating values were measured 2026-09-02 against the monorepo, and
 * they are the reason two different 422s produce two different messages:
 *
 *   - `invalid_url_target` (422, `param=url`) — `WebhookUrlTargetRejectedException`,
 *     thrown by `WebhookUrl::create()` when `EgressHostPolicy` refuses the host
 *     (loopback, private, CGNAT, ULA, link-local, …). Measured at
 *     `backend/config/public_api_error_codes.php:704` and
 *     `backend/app/Webhooks/Domain/Exception/WebhookUrlTargetRejectedException.php:91,101`.
 *   - `invalid_param_value` (422) with `param=url` — the plain validation
 *     failure of `CreateWebhookEndpointRequest`, whose `url` rule is
 *     `regex:/^https:\/\//i`. The renderer turns any `ValidationException` into
 *     this code with the first failing field as `param`
 *     (`ExceptionRenderer.php:376-383`).
 *   - `business_rule_violation` (422) with `subcode=max_webhook_endpoints_reached`
 *     — `MaxWebhookEndpointsExceededException`. The subcode is what identifies
 *     it; the code is the generic one that fourteen other 422s of that bounded
 *     context also use.
 *
 * The first two mean "this address will never work", the third means "free a
 * slot". Collapsing them into one message would send the user to the wrong fix,
 * which is why the client reads the envelope instead of only the status.
 *
 * The catalogue also declares a top-level `max_webhook_endpoints_exceeded`
 * (422), which no exception emits today. It is accepted here as an alternative
 * spelling of the same condition so that a future emitter switching to it does
 * not silently degrade the message to the generic fallback.
 *
 * ## Response envelopes, measured
 *
 *   `POST   /v1/companies/{company}/webhook-endpoints`
 *       201 `{ data: { …, secret } }`
 *   `GET    /v1/companies/{company}/webhook-endpoints/{webhook_endpoint}`
 *       200 `{ data: { … } }`, 404 when gone or when it belongs elsewhere
 *   `DELETE /v1/companies/{company}/webhook-endpoints/{webhook_endpoint}`
 *       204 no content
 *   `GET    /v1/event-catalog`
 *       200 `{ data: [ { name, category, description, status } ] }`
 *
 * ## The company is a PATH SEGMENT on three of the four, and on none of them by
 * ## search-and-replace
 *
 * The three webhook-endpoint routes carry the company that owns the destination
 * in their path, written `companies/{company}` and followed by a resource
 * spelled with a HYPHEN (`webhook-endpoints`, not `webhook_endpoints`). The
 * underscore survives only in the route NAME on the server, which is not a URL
 * and appears nowhere here.
 *
 * The fourth route, the event catalogue, hangs from the ROOT of the version and
 * takes no company at all. That asymmetry is the whole reason this file builds
 * each URL where it is used instead of prefixing a common root: a re-anchoring
 * that searched for the version segment and pushed a company in front of
 * everything it found would break the catalogue — in the opposite direction to
 * the one it was trying to fix — and there would be nothing in a diff to show
 * it.
 *
 * The `data` envelope is required, not guessed: reading a response that lacks it
 * as if it were the resource would hand the rest of the node an object with no
 * `id` and no `secret`, and the trigger would then reject every delivery with
 * nothing to explain it.
 */

import { randomUUID } from 'node:crypto';

import {
	ERROR_ACCOUNT_CAPABILITY_REQUIRED,
	ERROR_ACCOUNT_ENDPOINT_CREATOR_LOST_CAPABILITY,
	ERROR_ACCOUNT_ENDPOINT_LIMIT_REACHED,
	ERROR_ACCOUNT_NOT_SELECTED,
	ERROR_ACCOUNT_WEBHOOKS_ADDON_REQUIRED,
	ERROR_ACCOUNT_NOT_FOUND,
	ERROR_ENDPOINT_GONE,
	ERROR_ENDPOINT_LIMIT_REACHED,
	ERROR_ENDPOINT_NOT_ACTIVE,
	ERROR_ENDPOINT_URL_NOT_ACCEPTED,
	ERROR_EVENT_CATALOG_UNAVAILABLE,
	ERROR_INSUFFICIENT_SCOPE,
	ERROR_LIVE_CREDENTIAL_REQUIRED,
	ERROR_NO_EVENTS_SELECTED,
} from '../errors';
import type {
	AccountWebhookEndpointV1,
	AccountWebhookEndpointWithSecretV1,
	CreateAccountWebhookEndpointBody,
	CreateWebhookEndpointInput,
	EventCatalogEntryV1,
	FactuareaApiClient,
	FactuareaApiClientOptions,
	FactuareaHttpRequestOptions,
	FactuareaHttpRequester,
	WebhookEndpointV1,
	WebhookEndpointWithSecretV1,
} from './types';
import { assertSecureUrl } from './secureUrl';

/** Error code the API emits when the egress policy refuses the target host. */
const CODE_INVALID_URL_TARGET = 'invalid_url_target';

/** Error code the API emits for any failed field validation. */
const CODE_INVALID_PARAM_VALUE = 'invalid_param_value';

/** Alternative top-level spelling of the destination-limit condition. */
const CODE_MAX_ENDPOINTS = 'max_webhook_endpoints_exceeded';

/** Subcode that identifies the destination-limit condition today. */
const SUBCODE_MAX_ENDPOINTS_REACHED = 'max_webhook_endpoints_reached';

/** Account mode: the 403 a test key gets when it writes an account endpoint. */
const CODE_LIVE_CREDENTIAL_REQUIRED = 'live_credential_required';

/**
 * Account mode: the 403 a sandbox key meets on a REST account route.
 *
 * Measured in the backend: on the REST route a test key is not issued the
 * permission to write account webhooks (403 `insufficient_scope`), or meets the
 * sandbox module gate (403 `module_not_available_in_sandbox`). The guard that
 * emits `live_credential_required` answers only through the MCP channel.
 */
const CODE_MODULE_NOT_AVAILABLE_IN_SANDBOX = 'module_not_available_in_sandbox';

/** Prefix of a sandbox API key; it selects the environment. */
const TEST_KEY_PREFIX = 'fact_test_';

/**
 * Account mode: the 404 of a path whose account is not the account of the key
 * (`account_not_found`, param `account`). It is NOT a missing endpoint.
 */
const CODE_ACCOUNT_NOT_FOUND = 'account_not_found';

/** Account mode: the 404 of an account endpoint that does not exist. */
const CODE_WEBHOOK_ENDPOINT_NOT_FOUND = 'webhook_endpoint_not_found';

/** Account mode: the 403 of an issuer that cannot manage the whole account. */
const CODE_FORBIDDEN_ACTION = 'forbidden_action';

/** Account mode: the 402 of a plan without account webhooks. */
const CODE_ADDON_REQUIRED = 'addon_required';

/** Account mode: the 422 of an account at its endpoint limit. */
const CODE_ACCOUNT_ENDPOINT_LIMIT = 'account_webhook_endpoint_limit_reached';

/** `disabled_reason` of an account endpoint whose creator lost the capability. */
const REASON_CREATOR_LOST_CAPABILITY = 'creator_lost_capability';

/** The field the two URL rejections point at. */
const PARAM_URL = 'url';

/**
 * The field an EMPTY event selection points at.
 *
 * The rule is `required|array|min:1` on `enabled_events`, and the renderer sets
 * `param` to the first failing key (`ExceptionRenderer.php:376-383`,
 * `array_key_first`). So this exact spelling is the empty list and nothing else:
 * an element the catalogue refuses fails as `enabled_events.0`, keeps its own
 * cause, and correctly falls through to the composed message.
 *
 * `webhookLifecycle.ts` refuses an empty selection before the request goes out,
 * which is where the user gets told fastest. This branch is what keeps the
 * CLIENT honest on its own: it is a separate module with its own callers and its
 * own tests, and translating this answer into "check your API key" would send
 * whoever gets here looking at a credential that is perfectly fine.
 */
const PARAM_ENABLED_EVENTS = 'enabled_events';

/** The operations, used only to name what failed in a composed message. */
type OperationKey = 'create' | 'read' | 'delete';

/** What the client learned about one HTTP exchange, whatever shape it took. */
interface ApiOutcome {
	statusCode: number;
	body: unknown;
}

/** The three discriminating fields of the v1 error envelope. */
interface ApiErrorEnvelope {
	code: string | null;
	subcode: string | null;
	param: string | null;
}

/** Narrows to a plain object; arrays and `null` are not records here. */
function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

/** The value as a non-empty string, or `null`. */
function asText(value: unknown): string | null {
	return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * The value as an HTTP status code.
 *
 * Accepts a number or a numeric string, because `NodeApiError` carries its
 * status in `httpCode: string | null` while a raw transport error carries it in
 * `statusCode: number`. Anything outside the HTTP range is rejected, which is
 * what keeps a transport error's `code` (`ECONNREFUSED`) from being mistaken for
 * a status.
 */
function asStatusCode(value: unknown): number | null {
	const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;

	return Number.isInteger(parsed) && parsed >= 100 && parsed <= 599 ? parsed : null;
}

/** The first readable status among the keys a failure can carry it in. */
function readStatus(source: Record<string, unknown> | null): number | null {
	if (source === null) {
		return null;
	}

	return (
		asStatusCode(source['statusCode']) ?? asStatusCode(source['httpCode']) ?? asStatusCode(source['status'])
	);
}

/** Parses a JSON string, returning `null` rather than throwing on garbage. */
function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/** The body as a structured value: a JSON string is parsed, anything else kept. */
function structuredBody(body: unknown): unknown {
	return typeof body === 'string' ? parseJson(body) : body;
}

/**
 * Reads the discriminating fields of the error envelope.
 *
 * Deliberately total: a body that is missing, unparseable or shaped differently
 * yields three `null`s and the caller falls through to the composed message. A
 * client that threw while working out why a request failed would replace a
 * useful message with a useless one.
 */
function errorEnvelopeOf(body: unknown): ApiErrorEnvelope {
	const error = asRecord(asRecord(structuredBody(body))?.['error']);

	return {
		code: asText(error?.['code']),
		subcode: asText(error?.['subcode']),
		param: asText(error?.['param']),
	};
}

/** The `data` member of a v1 response envelope, or `undefined` when absent. */
function dataOf(body: unknown): unknown {
	const record = asRecord(structuredBody(body));

	return record === null ? undefined : record['data'];
}

function isSuccess(statusCode: number): boolean {
	return statusCode >= 200 && statusCode <= 299;
}

/** What the failed operation was trying to do, in the user's terms. */
const OPERATION_SUBJECT: Record<OperationKey, string> = {
	create: 'register a webhook destination for this workflow',
	read: 'check whether the webhook destination this trigger registered still exists',
	delete: 'remove the webhook destination this trigger registered',
};

/**
 * The message for a failure the frozen catalogue has no entry for.
 *
 * It is composed here rather than added to `src/errors.ts` because it is not a
 * distinct CAUSE: it is the honest admission that the cause is unknown. It names
 * the operation and the status, and carries no fragment of the response.
 */
function composedFailure(operation: OperationKey, statusCode: number): string {
	return (
		`Factuarea could not ${OPERATION_SUBJECT[operation]}: the API answered with HTTP ${statusCode}. ` +
		'Check that the API key in this credential is still valid and that Factuarea is reachable, ' +
		'then activate this workflow again.'
	);
}

/**
 * The message for a request that never got an HTTP answer at all.
 *
 * The CREATE gets a different one, and the difference is not politeness. "The
 * request did not reach Factuarea" is what a refused connection or a DNS failure
 * means, and for a read or a delete it is the whole story. For the creation it
 * is a claim this client cannot make: a read timeout fires after the request was
 * sent, so Factuarea may already have registered the destination and answered
 * into a socket nobody was listening on. The id is then not stored, `checkExists`
 * knows nothing about it, and every retried activation registers ANOTHER one —
 * silently, until the account hits its destination limit and the trigger fails
 * with a message about a limit the user never knowingly approached.
 *
 * So the creation says the outcome is UNKNOWN and points at the one screen where
 * it can be seen. Claiming a certainty the client does not have is what turned
 * this from a transient failure into an invisible one.
 */
function composedTransportFailure(operation: OperationKey): string {
	if (operation === 'create') {
		return (
			'Factuarea did not answer the request to register a webhook destination for this workflow, ' +
			'so it is unknown whether the destination was registered: the answer can be lost after ' +
			'Factuarea has already created it, and each attempt that ends this way can leave one behind. ' +
			'Open Settings, Developers, Webhooks in Factuarea and delete any destination pointing at this ' +
			"workflow's URL, check that this n8n instance can make outbound HTTPS requests to the API base " +
			'URL in this credential, then activate this workflow again.'
		);
	}

	return (
		`Factuarea could not ${OPERATION_SUBJECT[operation]}: the request did not reach Factuarea. ` +
		'Check that this n8n instance can make outbound HTTPS requests to the API base URL in this ' +
		'credential, then activate this workflow again.'
	);
}

/** The message for an answer whose shape the node cannot use. */
function composedMalformedResponse(operation: OperationKey): string {
	return (
		`Factuarea answered the request to ${OPERATION_SUBJECT[operation]} in a shape this trigger ` +
		'does not recognise, so it cannot continue. Check that the API base URL in this credential ' +
		'points at the Factuarea public API and not at a proxy that rewrites responses, then activate ' +
		'this workflow again.'
	);
}

/**
 * Turns a failed exchange into the message the user will read.
 *
 * The status alone decides 403 and 404 — every 403 this node can provoke is a
 * missing scope, and every 404 on a destination route is a destination that is
 * gone. The two 422s are the only case that needs the envelope, because they
 * share a status and have opposite remedies.
 *
 * `getWebhookEndpoint` and `deleteWebhookEndpoint` answer 404 themselves, before
 * reaching this function, because for them "it is gone" is a normal lifecycle
 * answer rather than a failure. The rule stays here so that no destination
 * operation can ever report a 404 as an unexplained status.
 */
function translateEndpointFailure(outcome: ApiOutcome, operation: OperationKey): Error {
	if (outcome.statusCode === 403) {
		return new Error(ERROR_INSUFFICIENT_SCOPE);
	}

	if (outcome.statusCode === 404) {
		return new Error(ERROR_ENDPOINT_GONE);
	}

	if (outcome.statusCode === 422) {
		const envelope = errorEnvelopeOf(outcome.body);

		if (envelope.subcode === SUBCODE_MAX_ENDPOINTS_REACHED || envelope.code === CODE_MAX_ENDPOINTS) {
			return new Error(ERROR_ENDPOINT_LIMIT_REACHED);
		}

		if (
			envelope.code === CODE_INVALID_URL_TARGET ||
			(envelope.code === CODE_INVALID_PARAM_VALUE && envelope.param === PARAM_URL)
		) {
			return new Error(ERROR_ENDPOINT_URL_NOT_ACCEPTED);
		}

		if (envelope.code === CODE_INVALID_PARAM_VALUE && envelope.param === PARAM_ENABLED_EVENTS) {
			return new Error(ERROR_NO_EVENTS_SELECTED);
		}
	}

	return new Error(composedFailure(operation, outcome.statusCode));
}

/**
 * The failure of an ACCOUNT webhook operation.
 *
 * The three account rejections that have their own cause are read from the
 * envelope first; everything else (a plain 403, the URL and event 422s, a 404, an
 * unknown status) is the company translation, unchanged. The company calls never
 * go through here, so a 403 `live_credential_required` on a company route keeps
 * its original message.
 */
function translateAccountEndpointFailure(outcome: ApiOutcome, operation: OperationKey): Error {
	const envelope = errorEnvelopeOf(outcome.body);

	if (outcome.statusCode === 404 && envelope.code === CODE_ACCOUNT_NOT_FOUND) {
		return new Error(ERROR_ACCOUNT_NOT_FOUND);
	}

	if (
		outcome.statusCode === 403 &&
		(envelope.code === CODE_LIVE_CREDENTIAL_REQUIRED ||
			envelope.code === CODE_MODULE_NOT_AVAILABLE_IN_SANDBOX)
	) {
		return new Error(ERROR_LIVE_CREDENTIAL_REQUIRED);
	}

	if (outcome.statusCode === 403 && envelope.code === CODE_FORBIDDEN_ACTION) {
		return new Error(ERROR_ACCOUNT_CAPABILITY_REQUIRED);
	}

	if (outcome.statusCode === 402 && envelope.code === CODE_ADDON_REQUIRED) {
		return new Error(ERROR_ACCOUNT_WEBHOOKS_ADDON_REQUIRED);
	}

	if (outcome.statusCode === 422 && envelope.code === CODE_ACCOUNT_ENDPOINT_LIMIT) {
		return new Error(ERROR_ACCOUNT_ENDPOINT_LIMIT_REACHED);
	}

	return translateEndpointFailure(outcome, operation);
}

/**
 * Why an account endpoint that still reads back receives nothing.
 *
 * A disabled endpoint is not an HTTP rejection: `GET` answers 200 with
 * `status: disabled`. The lifecycle calls this when it finds one, so the user
 * hears the real cause (`creator_lost_capability`) instead of a generic one.
 */
export function describeInactiveAccountEndpoint(endpoint: AccountWebhookEndpointV1): string {
	return endpoint.disabled_reason === REASON_CREATOR_LOST_CAPABILITY
		? ERROR_ACCOUNT_ENDPOINT_CREATOR_LOST_CAPABILITY
		: ERROR_ENDPOINT_NOT_ACTIVE;
}

/**
 * Reads an outcome out of whatever the helper threw.
 *
 * `ignoreHttpStatusErrors` asks the helper not to throw on a 4xx, and the real
 * one obeys. This exists because not every caller of this code path is the real
 * one: an older helper, a helper wrapped by another node, and a test double all
 * may throw instead, and a client that only understood the happy shape would
 * turn every API rejection into an unexplained crash.
 *
 * Returns `null` when the failure carries no status at all — a DNS failure, a
 * refused connection, a timeout — which the caller reports as a transport
 * failure rather than inventing a status for it.
 */
function outcomeFromThrown(error: unknown): ApiOutcome | null {
	const thrown = asRecord(error);
	const response = asRecord(thrown?.['response']);
	const cause = asRecord(thrown?.['cause']);
	const statusCode = readStatus(thrown) ?? readStatus(response) ?? readStatus(cause);

	if (statusCode === null) {
		return null;
	}

	const body =
		response?.['body'] ?? response?.['data'] ?? thrown?.['body'] ?? cause?.['body'] ?? thrown?.['cause'];

	return { statusCode, body };
}

/**
 * Performs one exchange and reports its status, never throwing on a 4xx.
 *
 * A helper that honours `returnFullResponse` hands back `{ statusCode, body }`;
 * one that ignores it hands back the parsed body, which is treated as a 200
 * because a helper that ignored the flag would also have thrown on anything
 * else. The two are told apart by an actual HTTP status being present, not by
 * the presence of a key some payload could also have.
 */
async function exchange(
	request: FactuareaHttpRequester,
	options: FactuareaHttpRequestOptions,
): Promise<ApiOutcome | null> {
	let raw: unknown;

	try {
		raw = await request(options);
	} catch (error) {
		return outcomeFromThrown(error);
	}

	const full = asRecord(raw);

	if (full !== null) {
		const statusCode = asStatusCode(full['statusCode']);

		if (statusCode !== null) {
			return { statusCode, body: full['body'] };
		}
	}

	return { statusCode: 200, body: raw };
}

/** Strips trailing slashes so a credential ending in `/` still composes cleanly. */
function normaliseBaseUrl(baseUrl: string): string {
	return baseUrl.replace(/\/+$/, '');
}

/**
 * The company-scoped root of the webhook-endpoint routes.
 *
 * One function so the three operations cannot drift into two spellings of the
 * same path, which is exactly what produced the underscore form this replaces.
 * The company is escaped because it arrives from a field the user types: a
 * pasted value carrying a slash would otherwise compose a different route
 * altogether, and the 404 that came back would name the wrong cause.
 *
 * An empty company is refused BEFORE this point, by the lifecycle
 * (`ERROR_COMPANY_NOT_SELECTED`), because composing `companies//` here would
 * produce a 404 nobody could read.
 */
function webhookEndpointsUrl(baseUrl: string, companyId: string): string {
	return `${baseUrl}/companies/${encodeURIComponent(companyId)}/webhook-endpoints`;
}

/**
 * The account-scoped root of the account webhook routes.
 *
 * The base is the credential's base, which stops at the version: the account is
 * a segment added here and never part of the base. An empty account is refused
 * here with its own catalogued message, because `accounts//webhooks` would
 * answer a 404 nobody could read, and the lifecycle's own check is not the only
 * caller this client has.
 */
function accountWebhooksUrl(baseUrl: string, accountId: string): string {
	if (accountId.trim() === '') {
		throw new Error(ERROR_ACCOUNT_NOT_SELECTED);
	}

	return `${baseUrl}/accounts/${encodeURIComponent(accountId)}/webhooks`;
}

export function createFactuareaApiClient(
	request: FactuareaHttpRequester,
	options: FactuareaApiClientOptions,
): FactuareaApiClient {
	const baseUrl = normaliseBaseUrl(options.baseUrl);

	// The one door of every exchange: nothing is built towards a plain address.
	assertSecureUrl(baseUrl);

	/**
	 * `Authorization: Bearer` and not `X-API-Key`: the API accepts both and
	 * prefers this one (`AuthenticateApiKey.php:236-244`).
	 */
	const readHeaders: Record<string, string> = {
		Authorization: `Bearer ${options.apiKey}`,
		Accept: 'application/json',
	};

	/**
	 * Refuses, before any request, an account WRITE made with a sandbox key.
	 *
	 * The REST answer to a test key is a 403 whose code says only that a
	 * permission is missing, which sends the user to the scopes when the cure is a
	 * live key. The prefix of the key already says which environment it belongs
	 * to, so the node says it first. Reads are not refused, and the company
	 * routes never reach this check.
	 */
	function refuseTestKeyWrite(): void {
		if (options.apiKey.trim().startsWith(TEST_KEY_PREFIX)) {
			throw new Error(ERROR_LIVE_CREDENTIAL_REQUIRED);
		}
	}

	/**
	 * Headers for one write, carrying an idempotency key THAT IS NEW ON EVERY
	 * INVOCATION — which is why this is a function and not a constant.
	 *
	 * Today the key is inert. `backend/config/public_api.php` leaves
	 * `idempotency.required_from` null for both `test` and `live`, so there is no
	 * cutoff date and nothing is demanded; and `doc-write`, the family both of
	 * this node's writes belong to (`V1WriteFamilyMap.php:437-438`), is
	 * deliberately kept out of `idempotency.required_families`.
	 *
	 * It is sent anyway because of the OTHER, INDEPENDENT signal:
	 * `OpenApiOperationScopeRegistry.php:544` declares
	 * `public-api.v1.webhook_endpoints.delete` with `'irreversible' => true`, and
	 * an operation the published registry calls irreversible is ELEVATED into
	 * requiring a key by its identifier, whatever its family. The day a cutoff
	 * date is configured, a DELETE without this header answers 422
	 * `idempotency_key_required` — and the failure would land on DEACTIVATING a
	 * workflow, the one moment a user cannot work around it. Sending a fresh
	 * UUID costs nothing now and removes that cliff entirely.
	 *
	 * A NEW key per invocation, never a stored one: the key exists to make a
	 * retried request safe, not to make two deliberate calls collapse into one.
	 * Reusing it across activations would replay the first answer and hand back a
	 * destination — and a secret — that no longer exists.
	 *
	 * GET requests get none. A read has nothing to replay.
	 */
	function writeHeaders(): Record<string, string> {
		return {
			...readHeaders,
			'Idempotency-Key': randomUUID(),
		};
	}

	return {
		async createWebhookEndpoint(
			companyId: string,
			input: CreateWebhookEndpointInput,
		): Promise<WebhookEndpointWithSecretV1> {
			const outcome = await exchange(request, {
				method: 'POST',
				url: webhookEndpointsUrl(baseUrl, companyId),
				headers: { ...writeHeaders(), 'Content-Type': 'application/json' },
				body: input,
				json: true,
				returnFullResponse: true,
				ignoreHttpStatusErrors: true,
			});

			if (outcome === null) {
				throw new Error(composedTransportFailure('create'));
			}

			if (!isSuccess(outcome.statusCode)) {
				throw translateEndpointFailure(outcome, 'create');
			}

			const data = asRecord(dataOf(outcome.body));

			// The secret is returned exactly once, by this call and nothing else.
			// Accepting a response without it would persist an empty secret and
			// leave a trigger that rejects every delivery it receives, with no
			// way to recover short of re-activating. Failing here is the only
			// honest option, and it is why `id` and `secret` are checked rather
			// than assumed.
			if (data === null || asText(data['id']) === null || asText(data['secret']) === null) {
				throw new Error(composedMalformedResponse('create'));
			}

			return data as unknown as WebhookEndpointWithSecretV1;
		},

		async getWebhookEndpoint(
			companyId: string,
			id: string,
		): Promise<WebhookEndpointV1 | null> {
			const outcome = await exchange(request, {
				method: 'GET',
				url: `${webhookEndpointsUrl(baseUrl, companyId)}/${encodeURIComponent(id)}`,
				headers: readHeaders,
				json: true,
				returnFullResponse: true,
				ignoreHttpStatusErrors: true,
			});

			if (outcome === null) {
				throw new Error(composedTransportFailure('read'));
			}

			// "It is gone" is a normal lifecycle answer, not a failure: the
			// trigger reacts to it by registering a new destination.
			if (outcome.statusCode === 404) {
				return null;
			}

			if (!isSuccess(outcome.statusCode)) {
				throw translateEndpointFailure(outcome, 'read');
			}

			const data = asRecord(dataOf(outcome.body));

			if (data === null || asText(data['id']) === null) {
				throw new Error(composedMalformedResponse('read'));
			}

			return data as unknown as WebhookEndpointV1;
		},

		async deleteWebhookEndpoint(companyId: string, id: string): Promise<void> {
			const outcome = await exchange(request, {
				method: 'DELETE',
				url: `${webhookEndpointsUrl(baseUrl, companyId)}/${encodeURIComponent(id)}`,
				headers: writeHeaders(),
				json: true,
				returnFullResponse: true,
				ignoreHttpStatusErrors: true,
			});

			if (outcome === null) {
				throw new Error(composedTransportFailure('delete'));
			}

			// Already gone is success: deactivating a workflow twice, or
			// deactivating one whose destination was removed from the Factuarea
			// dashboard, is not something the user should have to see an error
			// about. The end state is the one that was asked for.
			if (outcome.statusCode === 404 || isSuccess(outcome.statusCode)) {
				return;
			}

			throw translateEndpointFailure(outcome, 'delete');
		},

		async createAccountWebhookEndpoint(
			accountId: string,
			body: CreateAccountWebhookEndpointBody,
		): Promise<AccountWebhookEndpointWithSecretV1> {
			const url = accountWebhooksUrl(baseUrl, accountId);

			refuseTestKeyWrite();

			const outcome = await exchange(request, {
				method: 'POST',
				url,
				headers: { ...writeHeaders(), 'Content-Type': 'application/json' },
				body,
				json: true,
				returnFullResponse: true,
				ignoreHttpStatusErrors: true,
			});

			if (outcome === null) {
				throw new Error(composedTransportFailure('create'));
			}

			if (!isSuccess(outcome.statusCode)) {
				throw translateAccountEndpointFailure(outcome, 'create');
			}

			const data = asRecord(dataOf(outcome.body));

			// Same reasoning as the company creation: the secret comes back once.
			if (data === null || asText(data['id']) === null || asText(data['secret']) === null) {
				throw new Error(composedMalformedResponse('create'));
			}

			return data as unknown as AccountWebhookEndpointWithSecretV1;
		},

		async getAccountWebhookEndpoint(
			accountId: string,
			endpointId: string,
		): Promise<AccountWebhookEndpointV1> {
			const outcome = await exchange(request, {
				method: 'GET',
				url: `${accountWebhooksUrl(baseUrl, accountId)}/${encodeURIComponent(endpointId)}`,
				headers: readHeaders,
				json: true,
				returnFullResponse: true,
				ignoreHttpStatusErrors: true,
			});

			if (outcome === null) {
				throw new Error(composedTransportFailure('read'));
			}

			// The frozen signature has no `null` branch, so a gone endpoint rejects
			// with its catalogued message and the caller recognises it by that.
			if (!isSuccess(outcome.statusCode)) {
				throw translateAccountEndpointFailure(outcome, 'read');
			}

			const data = asRecord(dataOf(outcome.body));

			if (data === null || asText(data['id']) === null) {
				throw new Error(composedMalformedResponse('read'));
			}

			return data as unknown as AccountWebhookEndpointV1;
		},

		async deleteAccountWebhookEndpoint(accountId: string, endpointId: string): Promise<void> {
			const url = `${accountWebhooksUrl(baseUrl, accountId)}/${encodeURIComponent(endpointId)}`;

			refuseTestKeyWrite();

			const outcome = await exchange(request, {
				method: 'DELETE',
				url,
				headers: writeHeaders(),
				json: true,
				returnFullResponse: true,
				ignoreHttpStatusErrors: true,
			});

			if (outcome === null) {
				throw new Error(composedTransportFailure('delete'));
			}

			// Already gone is success, as for the company endpoint, but ONLY when the
			// 404 says the ENDPOINT does not exist. A 404 `account_not_found` means
			// the account in the path is wrong, so nothing was deleted and the
			// caller must not forget the endpoint it still owns.
			if (
				isSuccess(outcome.statusCode) ||
				(outcome.statusCode === 404 &&
					errorEnvelopeOf(outcome.body).code === CODE_WEBHOOK_ENDPOINT_NOT_FOUND)
			) {
				return;
			}

			throw translateAccountEndpointFailure(outcome, 'delete');
		},

		async listEventCatalog(): Promise<EventCatalogEntryV1[]> {
			// NO COMPANY SEGMENT HERE, AND THIS OPERATION TAKES NO COMPANY
			// ARGUMENT. The catalogue enumerates what the product can emit, which
			// is identical for every company, so the public API publishes it at
			// the root of the version and answers 404 to anything prefixed with
			// `companies/<uuid>`. The three operations above gained that prefix;
			// this one is the measured exception, and it is written out because
			// the next re-anchoring will arrive with a search for the version
			// segment and this line would be its first casualty. The credential
			// test (`FactuareaApi.credentials.ts`) builds the same root path and
			// is bound by the same rule.
			const outcome = await exchange(request, {
				method: 'GET',
				url: `${baseUrl}/event-catalog`,
				headers: readHeaders,
				json: true,
				returnFullResponse: true,
				ignoreHttpStatusErrors: true,
			});

			// A missing scope is the one catalogue failure worth naming
			// precisely: `ERROR_INSUFFICIENT_SCOPE` names `events:read` and where
			// to grant it, which "the list could not be loaded" does not. Every
			// other failure — including a body this node cannot read — becomes
			// `ERROR_EVENT_CATALOG_UNAVAILABLE`, because the one thing that must
			// never happen is falling back to a hand-written list of event names
			// that the API would then refuse to subscribe to.
			if (outcome === null) {
				throw new Error(ERROR_EVENT_CATALOG_UNAVAILABLE);
			}

			if (outcome.statusCode === 403) {
				throw new Error(ERROR_INSUFFICIENT_SCOPE);
			}

			if (!isSuccess(outcome.statusCode)) {
				throw new Error(ERROR_EVENT_CATALOG_UNAVAILABLE);
			}

			const data = dataOf(outcome.body);

			if (!Array.isArray(data)) {
				throw new Error(ERROR_EVENT_CATALOG_UNAVAILABLE);
			}

			// Only `available` entries reach the picker. An entry the catalogue
			// marks `coming_soon` is announced but not emitted yet, and
			// subscribing to it is rejected with 422 by the creation call — an
			// error the user would have no way of understanding, since the node
			// itself offered the option.
			return data.filter((entry: unknown): entry is EventCatalogEntryV1 => {
				const record = asRecord(entry);

				return (
					record !== null &&
					asText(record['name']) !== null &&
					record['status'] === 'available'
				);
			});
		},
	};
}
