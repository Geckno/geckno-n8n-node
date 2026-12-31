import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import credentialModule from '../dist/credentials/GecknoApi.credentials.js';
import nodeModule from '../dist/nodes/Geckno/Geckno.node.js';
import reviewModule from '../dist/nodes/Geckno/review.js';

const { GecknoApi, sign } = credentialModule;
const { Geckno } = nodeModule;
const { idempotencyKeyOf, outputOf, refusalOf } = reviewModule;

const KEY = '1669f944-0feb-52e0-9597-61167a01b1d7';
const ITEM = '8a91c3d2-1f4e-4b7a-9c05-6d3e2f8a1b40';
const credentials = {
	keyId: 'key',
	keySecret: 'test-secret-never-real',
	baseUrl: 'https://api.geckno.com/',
};

test("the signature is the one in Geckno's contract", () => {
	const body = readFileSync(new URL('contract-example.json', import.meta.url), 'utf8');
	assert.equal(
		sign('test-secret-never-real', 1754400000, body),
		'v1=dbaff1d3b6b5ae25970e4372fc70c07f23fc2946f6e4e96da32052b619c1a278',
	);
});

test('a read signs its published path, wherever it is served and also when n8n signs twice', async () => {
	const { authenticate } = new GecknoApi();
	const path = `/webhook/v1/items/${ITEM}?read=1`;
	for (const [baseUrl, url] of [
		['https://api.geckno.com/', `https://api.geckno.com${path}`],
		[
			'https://x.supabase.co/functions/v1',
			`https://x.supabase.co/functions/v1/webhook-v1/items/${ITEM}?read=1`,
		],
	]) {
		const once = await authenticate({ ...credentials, baseUrl }, { url: path });
		const twice = await authenticate({ ...credentials, baseUrl }, once);
		for (const signed of [once, twice]) {
			assert.equal(signed.url, url);
			const timestamp = Number(signed.headers['X-Geckno-Timestamp']);
			assert.equal(
				signed.headers['X-Geckno-Signature'],
				sign(credentials.keySecret, timestamp, path),
			);
		}
	}
});

test('a request goes over https only, except to this machine', async () => {
	const { authenticate } = new GecknoApi();
	const to = (baseUrl) => authenticate({ ...credentials, baseUrl }, { url: '/webhook/v1/targets' });
	await to('http://localhost:54321/functions/v1');
	await to('http://127.0.0.1');
	for (const baseUrl of [
		'http://api.geckno.com',
		'http://localhost.evil.test',
		'http://localhost:1@evil.test',
		'api.geckno.com',
	]) {
		await assert.rejects(to(baseUrl), /must start with https/);
	}
});

test('only completed is a yes, and only about our own submission', () => {
	const outputs = Object.fromEntries(
		[
			'queued',
			'in_review',
			'approved',
			'completed',
			'published',
			'rejected',
			'expired',
			'discarded',
			'constructor',
		].map((state) => [state, outputOf({ state, idempotency_key: KEY }, KEY)]),
	);
	assert.deepEqual(outputs, {
		queued: null,
		in_review: null,
		approved: null,
		completed: 0,
		published: null,
		rejected: 1,
		expired: 2,
		discarded: 2,
		constructor: null,
	});
	assert.equal(outputOf({ state: 'completed', idempotency_key: ITEM }, KEY), null);
	assert.equal(outputOf({ state: 'completed', idempotency_key: null }, ''), null);
	assert.equal(outputOf({ state: 'completed' }, 'undefined'), null);
});

test('a retry keeps its key, another round or text gets a new one', () => {
	const key = idempotencyKeyOf('address', '0', 'text');
	assert.match(key, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
	assert.equal(idempotencyKeyOf('address', '0', 'text'), key);
	assert.notEqual(idempotencyKeyOf('address', '1', 'text'), key);
	assert.notEqual(idempotencyKeyOf('address', '0', 'texts'), key);
});

test("a refusal is Geckno's own sentence, or the status when there is none", () => {
	assert.equal(refusalOf(422, { problems: [{ message: 'One' }, { message: 'Two' }] }), 'One\nTwo');
	assert.equal(refusalOf(502, '<html>'), 'Geckno answered with HTTP 502.');
});

test('n8n accepts the signed address, and never offers the node as an approval tool', () => {
	const { properties, webhooks } = new Geckno().description;
	const operation = properties.find((p) => p.name === 'operation');
	assert.equal(operation.default, 'sendAndWait');
	assert.equal(operation.options, undefined);
	assert.deepEqual(
		webhooks.map((w) => [w.httpMethod, w.restartWebhook]),
		[['POST', true]],
	);
});

function step({
	items = [{ json: { text: 'Hello' } }],
	parameters = {},
	address = 'https://n8n.test/webhook-waiting/1/n1',
	answer = { statusCode: 200, body: { status: 'accepted', item_id: ITEM } },
	continueOnFail = false,
} = {}) {
	const sent = [];
	const waits = [];
	const values = {
		change: 'create',
		contentType: 'blog',
		format: 'markdown',
		text: 'Hello',
		aiVendor: 'Anthropic',
		aiModel: 'Opus 5',
		options: {},
		...parameters,
	};
	const context = {
		getNode: () => ({ name: 'Geckno', type: 'geckno', typeVersion: 1, parameters: {} }),
		getInputData: () => items,
		getNodeParameter: (name) => values[name],
		getWorkflow: () => ({ name: 'Blog' }),
		getSignedResumeUrl: (query) =>
			`${address}?${new URLSearchParams({ ...query, signature: 's' })}`,
		evaluateExpression: () => 0,
		continueOnFail: () => continueOnFail,
		putExecutionToWait: async (until) => waits.push(until),
		helpers: {
			httpRequestWithAuthentication: async (_type, options) => {
				sent.push({ ...options, body: JSON.parse(options.body) });
				return answer;
			},
		},
	};
	return { run: (type = Geckno) => type.prototype.execute.call(context), sent, waits };
}

test('it sends one text for review only, with its own key in the address, and pauses', async () => {
	const { run, sent, waits } = step({
		parameters: { options: { timeLimit: 2, threadKey: 't1', title: '' } },
	});
	await run();
	assert.equal(waits.length, 1);
	const { idempotency_key, callback_url, decide_by, ...rest } = sent[0].body;
	assert.equal(new URL(callback_url).searchParams.get('submission'), idempotency_key);
	assert.ok(Math.abs(Date.parse(decide_by) - Date.now() - 7_200_000) < 5_000);
	assert.deepEqual(rest, {
		mode: 'review_only',
		content_type: 'blog',
		content_kind: 'text',
		action_type: 'create',
		format: 'markdown',
		after: 'Hello',
		ai_vendor: 'Anthropic',
		ai_model: 'Opus 5',
		submitted_by: 'Blog',
		thread_key: 't1',
	});
});

test('a change sends the current text, and no time limit is no decide_by', async () => {
	const { run, sent } = step({ parameters: { change: 'update', currentText: 'Hi' } });
	await run();
	assert.equal(sent[0].body.before, 'Hi');
	assert.equal('decide_by' in sent[0].body, false);
});

test('work that waits for room pauses the run too', async () => {
	const { run, waits } = step({
		answer: { statusCode: 200, body: { status: 'queued', item_id: ITEM } },
	});
	await run();
	assert.equal(waits.length, 1);
});

test('two items, or an n8n Geckno cannot reach, stop before anything is sent', async () => {
	for (const [options, message] of [
		[{ items: [{ json: {} }, { json: {} }] }, /takes one per run/],
		[{ address: 'http://localhost:5678/webhook-waiting/1/n1' }, /cannot call this n8n back/],
	]) {
		const { run, sent, waits } = step(options);
		await assert.rejects(run(), message);
		assert.deepEqual([sent.length, waits.length], [0, 0]);
	}
});

test('an n8n that would drop a reject sends nothing', async () => {
	const require = createRequire(import.meta.url);
	const file = require.resolve('../dist/nodes/Geckno/Geckno.node.js');
	const n8n = require.cache[require.resolve('n8n-workflow')];
	const { exports } = n8n;
	const { checkNodesApiVersion, ...older } = exports;
	assert.ok(checkNodesApiVersion);
	n8n.exports = older;
	delete require.cache[file];
	const { run, sent, waits } = step();
	try {
		await assert.rejects(run(require(file).Geckno), /needs n8n 2\.39\.0/);
	} finally {
		n8n.exports = exports;
	}
	assert.deepEqual([sent.length, waits.length], [0, 0]);
});

test('what Geckno did not take stops the run, and never leaves through Accepted', async () => {
	const refusals = [
		{ statusCode: 422, body: { status: 'rejected', problems: [{ message: 'Too long' }] } },
		{ statusCode: 200, body: { status: 'duplicate', item_id: ITEM, idempotency_key: KEY } },
		{ statusCode: 502, body: '<html>' },
		{ statusCode: 200, body: undefined },
	];
	for (const answer of refusals) {
		const stopped = step({ answer });
		await assert.rejects(stopped.run());
		assert.equal(stopped.waits.length, 0);

		const continued = step({ answer, continueOnFail: true });
		const outputs = await continued.run();
		assert.deepEqual(
			outputs.map((items) => items.length),
			[0, 0, 1],
		);
		assert.equal(continued.waits.length, 0);
	}
});

async function call({ body = { item_id: ITEM }, answer, submission = KEY }) {
	const said = {};
	const response = {
		status: (code) => ((said.status = code), response),
		json: () => response,
	};
	const result = await Geckno.prototype.webhook.call({
		getResponseObject: () => response,
		getBodyData: () => body,
		getQueryData: () => ({ submission }),
		evaluateExpression: () => ({ text: 'Hello' }),
		helpers: { httpRequestWithAuthentication: async () => answer() },
	});
	return { said: said.status, workflowData: result.workflowData };
}

test('a call leaves the run paused until the signed read says the review ended', async () => {
	const item =
		(state, key = KEY) =>
		() => ({
			statusCode: 200,
			body: { state, idempotency_key: key },
		});
	const unreachable = () => {
		throw new Error('down');
	};
	for (const [options, said] of [
		[{ answer: item('in_review') }, 200],
		[{ answer: item('completed', ITEM) }, 200],
		[{ answer: item('completed'), submission: null }, 200],
		[{ answer: item('completed'), body: { item_id: '../targets' } }, 400],
		[{ answer: item('completed'), body: {} }, 400],
		[{ answer: unreachable }, 503],
		[{ answer: () => ({ statusCode: 401, body: { status: 'rejected' } }) }, 503],
	]) {
		assert.deepEqual(await call(options), { said, workflowData: undefined });
	}

	const { workflowData } = await call({ answer: item('rejected') });
	assert.deepEqual(workflowData, [
		[],
		[
			{
				json: { text: 'Hello', geckno: { state: 'rejected', idempotency_key: KEY } },
				pairedItem: { item: 0 },
			},
		],
		[],
	]);
});
