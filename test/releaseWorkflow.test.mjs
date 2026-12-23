import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { URL } from 'node:url';

const read = (path) => fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

const manifest = JSON.parse(read('package.json'));
const release = read('.github/workflows/release.yml');

/** The jobs of a workflow, by name, as the text of each block without its comments. */
function jobsOf(workflow) {
	const [, body = ''] = workflow.split(/^jobs:$/m);
	const jobs = {};
	let name = null;

	for (const line of body.split('\n')) {
		const header = /^ {2}([A-Za-z0-9_-]+):$/.exec(line);

		if (header !== null) {
			name = header[1];
			jobs[name] = '';
		} else if (name !== null && !/^\s*#/.test(line)) {
			jobs[name] += `${line}\n`;
		}
	}

	return jobs;
}

/** What runs code that is not in the lockfile of this repository. */
const DOWNLOADS_AND_RUNS = /\bnpx\b|npm run (?:scan|verify)\b|scan-community-package/;

describe('release workflow', () => {
	const jobs = jobsOf(release);
	const publishing = Object.entries(jobs).filter(([, text]) => text.includes('id-token: write'));

	it('grants the publishing token to the job that publishes and to no other', () => {
		assert.doesNotMatch(release.split(/^jobs:$/m)[0], /id-token/);
		assert.equal(publishing.length, 1, Object.keys(jobs).join(', '));
		assert.match(publishing[0][1], /npm publish/);
	});

	it('runs no downloaded tool in the job that can publish', () => {
		for (const [name, text] of publishing) {
			assert.doesNotMatch(text, DOWNLOADS_AND_RUNS, name);
		}
	});

	it('still holds the release to the analyser, after publishing', () => {
		const scanning = Object.values(jobs).filter((text) => text.includes('npm run scan'));

		assert.equal(scanning.length, 1);
		assert.match(scanning[0], /needs: /);
		assert.match(scanning[0], /SCAN_VERSION: /);
		assert.doesNotMatch(scanning[0], /continue-on-error/);
	});
});

describe('official analyser', () => {
	it('is run at an exact version', () => {
		const invocations = manifest.scripts.scan.match(/@n8n\/scan-community-package\S*/g) ?? [];

		assert.equal(invocations.length, 1, manifest.scripts.scan);
		assert.match(invocations[0], /^@n8n\/scan-community-package@\d+\.\d+\.\d+$/);
	});

	it('accepts the manifest, which declares no overrides', () => {
		// The analyser rejects a community package that declares them.
		assert.equal(manifest.overrides, undefined);
		assert.equal(manifest.resolutions, undefined);
	});
});
