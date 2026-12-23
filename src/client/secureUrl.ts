/**
 * The API key travels in a header of every request, so the address it travels to
 * has to be encrypted. Plain http is accepted only towards this same machine.
 */

import { ERROR_BASE_URL_NOT_SECURE } from '../errors';

/** This same machine, in the spellings the URL parser leaves a loopback host in. */
const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;

export function isSecureUrl(url: string): boolean {
	let parsed: URL;

	try {
		parsed = new URL(url);
	} catch {
		return false;
	}

	return (
		parsed.protocol === 'https:' ||
		(parsed.protocol === 'http:' && LOOPBACK_HOST.test(parsed.hostname))
	);
}

/** Throws the catalogued message, which never repeats the address it refuses. */
export function assertSecureUrl(url: string): void {
	if (!isSecureUrl(url)) {
		throw new Error(ERROR_BASE_URL_NOT_SECURE);
	}
}
