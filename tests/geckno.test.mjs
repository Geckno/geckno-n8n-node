import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import credentialModule from '../dist/credentials/GecknoApi.credentials.js';
import oauthModule from '../dist/credentials/GecknoOAuth2Api.credentials.js';
import nodeModule from '../dist/nodes/Geckno/Geckno.node.js';
import publishModule from '../dist/nodes/Geckno/publish.js';
import reviewModule from '../dist/nodes/Geckno/review.js';

const { GecknoApi, sign } = credentialModule;
const { GecknoOAuth2Api } = oauthModule;
const { Geckno } = nodeModule;
const { addressFields, blocksOf, contentFields, filledIn, jobOf, jobsOf, shaped } = publishModule;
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
	const path = `/webhook/v1/items/${ITEM}?read=blog-v1/v1`;
	for (const [baseUrl, url] of [
		['https://api.geckno.com/', `https://api.geckno.com${path}`],
		[
			'https://x.supabase.co/functions/v1',
			`https://x.supabase.co/functions/v1/webhook-v1/items/${ITEM}?read=blog-v1/v1`,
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

test('only the end of a review leaves, and only about our own submission', () => {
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
		published: 0,
		rejected: 1,
		expired: 2,
		discarded: 2,
		constructor: null,
	});
	const failed = { publish: { status: 'failed' }, idempotency_key: KEY };
	assert.equal(outputOf({ ...failed, state: 'in_review' }, KEY), 3);
	assert.equal(outputOf({ ...failed, state: 'rejected' }, KEY), 1);
	assert.equal(outputOf({ ...failed, state: 'in_review', idempotency_key: ITEM }, KEY), null);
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
	alwaysOutputData = false,
	token = { access_token: 'key.test-secret-never-real' },
	model,
	files = {},
	reservation = { statusCode: 201, body: { status: 'reserved', upload_id: randomUUID() } },
	busy = [],
} = {}) {
	const sent = [];
	const waits = [];
	const values = {
		authentication: 'apiKey',
		afterAccept: 'nextSteps',
		kind: 'text',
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
		getNode: () => ({
			name: 'Geckno',
			type: 'geckno',
			typeVersion: 1,
			parameters: values,
			alwaysOutputData,
		}),
		getCredentials: async () => ({ baseUrl: 'https://api.geckno.com', oauthTokenData: token }),
		getInputData: () => items,
		getNodeParameter: (name) => values[name],
		getWorkflow: () => ({ name: 'Blog' }),
		getSignedResumeUrl: (query) =>
			`${address}?${new URLSearchParams({ ...query, signature: 's' })}`,
		evaluateExpression: () => 0,
		continueOnFail: () => continueOnFail,
		putExecutionToWait: async (until) => waits.push(until),
		helpers: {
			assertBinaryData: (_item, field) => {
				if (!files[field]) throw new Error(`no file in ${field}`);
				return files[field];
			},
			getBinaryDataBuffer: async (_item, field) => files[field].bytes,
			httpRequestWithAuthentication: async (_type, options) => {
				const isFile = Buffer.isBuffer(options.body);
				sent.push({
					...options,
					body: options.body && !isFile ? JSON.parse(options.body) : options.body,
				});
				if (busy.length > 0) return { statusCode: 429, body: { problems: [busy.shift()] } };
				if (isFile) return { statusCode: 200, body: { status: 'stored' } };
				if (options.url === '/webhook/v1/uploads') return reservation;
				return options.method === 'GET' ? { statusCode: 200, body: { fields: model } } : answer;
			},
			httpRequest: async (options) => {
				sent.push(options);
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

test('two items, an n8n Geckno cannot reach, or a setting that feeds Accepted stop before anything is sent', async () => {
	for (const [options, message] of [
		[{ items: [{ json: {} }, { json: {} }] }, /takes one per run/],
		[{ address: 'http://localhost:5678/webhook-waiting/1/n1' }, /cannot call this n8n back/],
		[{ alwaysOutputData: true }, /Always Output Data/],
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

async function call({ body = { item_id: ITEM }, answer, submission = KEY, binaryMode }) {
	const said = {};
	const response = {
		status: (code) => ((said.status = code), response),
		json: () => response,
	};
	const result = await Geckno.prototype.webhook.call({
		getResponseObject: () => response,
		getBodyData: () => body,
		getQueryData: () => ({ submission }),
		getNode: () => ({ parameters: { authentication: 'apiKey' } }),
		getWorkflowSettings: () => ({ binaryMode }),
		evaluateExpression: (expression) =>
			expression === '{{ $json }}' ? { text: 'Hello' } : { data: { id: 'file-1' } },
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
				binary: { data: { id: 'file-1' } },
				pairedItem: { item: 0 },
			},
		],
		[],
	]);

	const combined = await call({ answer: item('completed'), binaryMode: 'combined' });
	const [[accepted]] = combined.workflowData;
	assert.equal(accepted.json.text, 'Hello');
	assert.equal('binary' in accepted, false);
});

test('the Connect button signs with the secret and never sends it', async () => {
	const { run, sent } = step({ parameters: { authentication: 'oAuth2' } });
	await run();
	const [{ url, headers, body }] = sent;
	assert.equal(url, 'https://api.geckno.com/webhook/v1/submit');
	assert.equal(headers['X-Geckno-Key'], 'key');
	assert.equal(
		headers['X-Geckno-Signature'],
		sign('test-secret-never-real', Number(headers['X-Geckno-Timestamp']), body),
	);
	assert.equal(JSON.stringify(sent).includes('test-secret-never-real'), false);

	for (const token of [undefined, null, {}, { access_token: 'key' }]) {
		const unconnected = step({ parameters: { authentication: 'oAuth2' }, token: token ?? {} });
		await assert.rejects(unconnected.run(), /not connected yet/);
		assert.equal(unconnected.sent.length, 0);
	}
});

test('the button asks the door at the address, as Supabase serves it too, and no other step may send its secret', () => {
	const { properties } = new GecknoOAuth2Api();
	const at = (name, baseUrl) => {
		const expression = properties.find((p) => p.name === name).default;
		return new Function('$self', `return ${expression.slice(3, -2)}`)({ baseUrl });
	};
	assert.equal(
		at('authUrl', 'https://api.geckno.com'),
		'https://api.geckno.com/webhook/v1/connect',
	);
	assert.equal(
		at('accessTokenUrl', 'https://x.supabase.co/functions/v1/'),
		'https://x.supabase.co/functions/v1/webhook-v1/connect/token',
	);
	assert.equal(at('accessTokenUrl', 'http://api.geckno.com'), '');
	assert.equal(
		at('authUrl', 'http://localhost:54321'),
		'http://localhost:54321/webhook/v1/connect',
	);
	const domains = properties.find((p) => p.name === 'allowedHttpRequestDomains');
	assert.deepEqual([domains.type, domains.default], ['hidden', 'none']);
});

const TARGETS = [
	{
		capability: 'sanity.document.create',
		name: 'Acme site',
		known: true,
		action: 'create',
		content_kinds: ['structured'],
		target: { project_id: 'p1', dataset: 'production' },
		params: [
			{ name: 'document_id', required: true, example: 'post-1' },
			{ name: 'document_type', required: true, example: 'post' },
		],
		described_by: 'document_type',
		settings: { publish_as: 'draft' },
		content_models: [{ model_key: 'post' }],
	},
	{
		capability: 'sanity.document.patch',
		name: 'Acme site',
		environment: 'test',
		known: true,
		action: 'update',
		content_kinds: ['text', 'richtext', 'structured'],
		target: { project_id: 'p1', dataset: 'production' },
		params: [{ name: 'document_id', required: true, example: 'post-1' }],
		settings: {},
		content_models: [],
	},
	{
		capability: 'wordpress.post.update',
		name: 'Blog',
		known: true,
		action: 'update',
		content_kinds: ['structured'],
		target: { site: 'https://blog.example.com' },
		params: [],
		settings: null,
		content_models: [],
	},
	{ capability: 'a.send', name: 'A', action: 'send', content_kinds: ['structured'], target: {} },
	{
		capability: 'a.delete',
		name: 'A',
		action: 'delete',
		content_kinds: ['structured'],
		target: {},
		settings: { delete_as: 'unpublish' },
	},
	{ capability: 'a.plan', name: 'A', action: 'schedule', content_kinds: ['text'], target: {} },
	{ capability: 'a.image.add', name: 'A', action: 'create', content_kinds: ['image'], target: {} },
	{
		capability: 'facebook.post.create',
		name: 'Page',
		action: 'create',
		content_kinds: ['post', 'text'],
		target: { page_id: '7' },
	},
	{ capability: 'gone', name: 'A', known: false },
];
const MODEL = [
	{ name: 'title', type: 'string', required: true, example: 'A title', allowed: null },
	{
		name: 'slug',
		type: 'slug',
		required: true,
		example: { _type: 'slug', current: 'a-title' },
		allowed: null,
	},
	{
		name: 'body',
		title: 'Article',
		type: 'array',
		required: true,
		example: [{ _type: 'block', _key: 'x', children: [] }],
		members: ['block', 'image'],
		allowed: null,
	},
	{ name: 'featured', type: 'boolean', required: false, example: true, allowed: null },
	{
		name: 'tone',
		type: 'string',
		required: false,
		example: 'calm',
		allowed: [{ value: 'calm', label: 'Calm' }],
	},
	{ name: 'tags', type: 'array', required: false, example: ['news'], allowed: null },
	{ name: 'price', type: 'number', required: false, example: 5, allowed: null },
	{ name: 'summary', type: 'text', required: false, example: null, allowed: null },
	{ name: 'picture', type: 'image', required: false, example: null, allowed: null },
];

test('the job list holds what this step can do, and says where it goes', () => {
	const jobs = jobsOf(TARGETS);
	assert.deepEqual(
		jobs.map(({ name, value, description }) => [name, JSON.parse(value).input, description]),
		[
			['Acme site: sanity.document.create, post', 'fields', 'publish_as: draft'],
			['Acme site (test): sanity.document.patch', 'text', undefined],
			['Blog: wordpress.post.update', 'json', undefined],
			['A: a.send', 'json', undefined],
			['A: a.delete', 'json', 'delete_as: unpublish'],
			['A: a.image.add', 'image', undefined],
			['Page: facebook.post.create, text', 'text', undefined],
			['Page: facebook.post.create, text with a picture', 'post', undefined],
		],
	);
	// The screen shows Current Text and Current Content by this order of names.
	assert.match(jobs[1].value, /"action":"update","input":"text"/);
	assert.throws(() => jobOf(''), /Pick a job/);

	assert.deepEqual(
		addressFields(TARGETS, jobOf(jobs[0].value)).map(({ id, required }) => [id, required]),
		[['document_id', true]],
	);

	const unread = jobsOf([{ ...TARGETS[0], content_models: [] }])[0];
	assert.equal(JSON.parse(unread.value).input, 'json');
	assert.equal(addressFields(TARGETS, jobOf(unread.value)).length, 2);
});

test("the boxes follow the customer's own fields", () => {
	assert.deepEqual(
		contentFields(MODEL).map(({ displayName, type, removed }) => [displayName, type, removed]),
		[
			['title', 'string', false],
			['slug', 'string', false],
			['Article (body)', 'string', false],
			['featured', 'boolean', true],
			['tone', 'options', true],
			['tags', 'string', true],
			['price', 'number', true],
			['summary', 'string', true],
			['picture: Input Binary Field', 'string', true],
		],
	);
	assert.deepEqual(filledIn({ value: { a: '', b: null, c: false, d: 0 } }), { c: false, d: 0 });
	assert.deepEqual(filledIn(undefined), {});
});

test('a typed text takes the shape the platform keeps', () => {
	const { slug, tags, title } = shaped({ slug: 'hi', tags: '["a"]', title: '[1] note' }, MODEL);
	assert.deepEqual([slug, tags, title], [{ _type: 'slug', current: 'hi' }, ['a'], '[1] note']);
	assert.throws(() => shaped({ tags: 'news' }, MODEL), /tags takes JSON/);
	assert.deepEqual(shaped({ featured: 'false', price: '5', title: 7, summary: 'Hi' }, MODEL), {
		featured: false,
		price: 5,
		title: '7',
		summary: 'Hi',
	});
	assert.throws(() => shaped({ price: 'five' }, MODEL), /price takes a number/);
	assert.throws(() => shaped({ featured: 'yes' }, MODEL), /featured takes true or false/);

	const blocks = blocksOf(
		'# Head\nFirst **bold** and [here](https://a.test/x).\nSame part\n\n- one\n- two\n1. three',
	);
	assert.deepEqual(
		blocks.map((b) => [b.style, b.listItem, b.children.map((c) => c.text).join('')]),
		[
			['h1', undefined, 'Head'],
			['normal', undefined, 'First bold and here.\nSame part'],
			['normal', 'bullet', 'one'],
			['normal', 'bullet', 'two'],
			['normal', 'number', 'three'],
		],
	);
	const [, first] = blocks;
	assert.deepEqual(first.children[1].marks, ['strong']);
	assert.deepEqual(first.markDefs, [{ _type: 'link', _key: 'b1l0', href: 'https://a.test/x' }]);
	assert.deepEqual(first.children[3].marks, ['b1l0']);
	const keys = blocks.flatMap((b) => [b._key, ...b.children.map((c) => c._key)]);
	assert.equal(new Set(keys).size, keys.length);
});

test('publishing sends the job, the place and the content, and never review only', async () => {
	const [create, patch, wordpress] = jobsOf(TARGETS).map(({ value }) => value);
	const publish = (parameters) =>
		step({ model: MODEL, parameters: { afterAccept: 'publish', ...parameters } });

	const document = publish({
		job: create,
		address: { value: { document_id: 'post-9' } },
		fields: { value: { title: 'Hi', slug: 'hi', body: 'Text', tone: '' } },
	});
	await document.run();
	const [read, { body }] = document.sent;
	assert.equal(
		read.url.replace(/&read=[0-9a-f-]{36}$/, ''),
		'/webhook/v1/targets/sanity.document.create/model?project_id=p1&dataset=production&document_type=post',
	);
	assert.equal('mode' in body, false);
	assert.deepEqual(
		[body.connector, body.action_type, body.content_kind],
		['sanity.document.create', 'create', 'structured'],
	);
	assert.deepEqual(body.target, {
		project_id: 'p1',
		dataset: 'production',
		document_id: 'post-9',
		document_type: 'post',
	});
	assert.deepEqual(Object.keys(body.after), ['title', 'slug', 'body']);
	assert.equal(document.waits.length, 1);

	const text = publish({
		job: patch,
		address: { value: { document_id: 12 } },
		currentText: 'Old',
	});
	await text.run();
	assert.deepEqual(
		[text.sent[0].body.after, text.sent[0].body.before, text.sent[0].body.content_kind],
		['Hello', 'Old', 'text'],
	);
	assert.equal(text.sent[0].body.target.document_id, '12');

	const json = { job: wordpress, content: '{"title":"New"}', currentContent: { title: 'Old' } };
	const post = publish(json);
	await post.run();
	assert.deepEqual(
		[post.sent[0].body.after, post.sent[0].body.before],
		[{ title: 'New' }, { title: 'Old' }],
	);

	for (const [wrong, message] of [
		[{ job: '' }, /Pick a job/],
		[{ ...json, content: '[]' }, /Content must be a JSON object/],
		[{ ...json, currentContent: '{' }, /Current Content must be a JSON object/],
	]) {
		const stopped = publish(wrong);
		await assert.rejects(stopped.run(), message);
		assert.equal(stopped.sent.length, 0);
	}
});

test('a send says what is there as before and after, and a delete only as before', async () => {
	const jobs = jobsOf(TARGETS).map(({ value }) => value);
	const now = { title: 'Offer 12' };
	for (const [action, after] of [
		['send', now],
		['delete', undefined],
	]) {
		const { run, sent } = step({
			parameters: {
				afterAccept: 'publish',
				job: jobs.find((job) => jobOf(job).action === action),
				currentContent: JSON.stringify(now),
			},
		});
		await run();
		const [{ body }] = sent;
		assert.deepEqual([body.action_type, body.before, body.after], [action, now, after]);
	}
});

test('pictures inside the content are uploaded once each and named where they stood', async () => {
	const files = { front: PNG, 'back.1': { ...PNG, bytes: Buffer.from('other') } };
	const content = {
		caption: 'Hi',
		images: [{ upload_ref: 'front' }, { upload_ref: 'back.1' }, { upload_ref: 'front' }],
		alt_texts: ['', null, 'x'],
	};
	const album = step({ files, parameters: { kind: 'json', content } });
	await album.run();
	assert.equal(album.sent.length, 5);
	const { after } = album.sent.at(-1).body;
	assert.deepEqual([after.caption, after.alt_texts], ['Hi', ['', null, 'x']]);
	assert.deepEqual(
		after.images.map(({ sha256 }) => sha256),
		[PNG.bytes, Buffer.from('other'), PNG.bytes].map(hashOf),
	);

	const lost = step({ files: {}, parameters: { kind: 'json', content } });
	await assert.rejects(lost.run(), /no file in front/);
	assert.equal(lost.sent.length, 0);

	const crowded = { images: [{ upload_ref: 'front', alt: 'Us' }] };
	const extra = step({ files, parameters: { kind: 'json', content: crowded } });
	await assert.rejects(extra.run(), /front has alt beside upload_ref/);
	assert.equal(extra.sent.length, 0);

	const document = step({
		files,
		model: MODEL,
		parameters: {
			afterAccept: 'publish',
			job: jobsOf(TARGETS)[0].value,
			address: { value: { document_id: 'post-9' } },
			fields: { value: { picture: 'front', body: 'One\n![The back](back.1)\nTwo' } },
		},
	});
	await document.run();
	const { picture, body } = document.sent.at(-1).body.after;
	assert.equal(picture._type, 'image');
	assert.equal(picture.asset.sha256, hashOf(PNG.bytes));
	assert.deepEqual(
		body.map((block) => block._type),
		['block', 'image', 'block'],
	);
	assert.deepEqual([body[1].alt, body[1]._key], ['The back', 'b1']);
	assert.equal(body[1].asset.sha256, hashOf(Buffer.from('other')));
	// A web address is not a file here, and a list without pictures takes none.
	assert.equal(blocksOf('![x](https://a.test/x.png)', true)[0]._type, 'block');
	assert.equal(blocksOf('![x](front)')[0]._type, 'block');
});

test('a publish that failed leaves through the fourth output', async () => {
	const body = { state: 'in_review', idempotency_key: KEY, publish: { status: 'failed' } };
	const { workflowData } = await call({ answer: () => ({ statusCode: 200, body }) });
	assert.deepEqual(
		workflowData.map((items) => items.length),
		[0, 0, 0, 1],
	);
});

const PNG = { mimeType: 'image/png', bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255]) };
const PDF = { mimeType: 'application/pdf', bytes: Buffer.from('%PDF-1.7') };
const hashOf = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('a file signs its path and its exact bytes', async () => {
	const { authenticate } = new GecknoApi();
	const url = `/webhook/v1/uploads/${ITEM}`;
	const { headers, body } = await authenticate(credentials, { url, body: PNG.bytes });
	assert.equal(body, PNG.bytes);
	const timestamp = headers['X-Geckno-Timestamp'];
	assert.equal(
		headers['X-Geckno-Signature'],
		sign(
			credentials.keySecret,
			Number(timestamp),
			Buffer.concat([Buffer.from(`${url}\n`), PNG.bytes]),
		),
	);
});

test('a file is uploaded first and then named, and a retry keeps its key', async () => {
	const files = { data: PNG, proof: PDF };
	const parameters = {
		kind: 'image',
		change: 'update',
		file: 'data',
		options: { preview: 'proof' },
	};
	const first = step({ files, parameters });
	await first.run();
	const [reserve, put, , , submit] = first.sent;
	const { request, ...declared } = reserve.body;
	assert.match(request, /^[0-9a-f-]{36}$/);
	assert.deepEqual(declared, {
		media_type: 'image/png',
		byte_size: 6,
		sha256: hashOf(PNG.bytes),
	});
	assert.equal(put.method, 'PUT');
	assert.equal(put.body, PNG.bytes);
	assert.equal(put.headers['Content-Type'], 'image/png');
	const { after, preview, ...rest } = submit.body;
	assert.equal(put.url, `/webhook/v1/uploads/${after.upload_ref}`);
	assert.deepEqual([after.sha256, preview.sha256], [hashOf(PNG.bytes), hashOf(PDF.bytes)]);
	assert.deepEqual([rest.content_kind, rest.action_type], ['image', 'create']);
	assert.equal('format' in rest, false);

	const keyOf = async (options) => {
		const { run, sent } = step(options);
		await run();
		return sent.at(-1).body.idempotency_key;
	};
	assert.equal(await keyOf({ files, parameters }), rest.idempotency_key);
	const other = { ...files, data: { ...PNG, bytes: Buffer.from('other') } };
	assert.notEqual(await keyOf({ files: other, parameters }), rest.idempotency_key);
});

test('a post is a caption with its picture, and a spreadsheet is CSV', async () => {
	const post = step({ files: { data: PNG }, parameters: { kind: 'post', file: 'data' } });
	await post.run();
	const { after, content_kind } = post.sent.at(-1).body;
	assert.equal(content_kind, 'post');
	assert.deepEqual(Object.keys(after), ['caption', 'image']);
	assert.deepEqual(Object.keys(after.image), ['upload_ref', 'sha256']);

	const csv = step({ parameters: { kind: 'csv', text: 'a,b\n1,2' } });
	await csv.run();
	const { body } = csv.sent[0];
	assert.deepEqual(
		[body.content_kind, body.format, body.after],
		['spreadsheet', 'csv', 'a,b\n1,2'],
	);
});

test('fields and code go for a review too, and code keeps its every character', async () => {
	const fields = {
		kind: 'json',
		change: 'update',
		content: { a: 'b' },
		currentContent: '{"a":"c"}',
	};
	const json = step({ parameters: fields });
	await json.run();
	const { body } = json.sent[0];
	assert.deepEqual(
		[body.mode, body.content_kind, body.format, body.after, body.before],
		['review_only', 'structured', 'markdown', { a: 'b' }, { a: 'c' }],
	);
	const code = step({ parameters: { kind: 'code', text: '# no heading\n```' } });
	await code.run();
	assert.equal(code.sent[0].body.after, '````\n# no heading\n```\n````');
});

test('a file Geckno does not take, or that is not there, submits nothing', async () => {
	const parameters = { kind: 'image', file: 'data' };
	const problems = [{ message: 'We take pictures' }];
	for (const [options, message] of [
		[{}, /no file in data/],
		[
			{ files: { data: PDF }, reservation: { statusCode: 422, body: { problems } } },
			/file in "data": We take pictures/,
		],
	]) {
		const { run, sent, waits } = step({ ...options, parameters });
		await assert.rejects(run(), message);
		assert.equal(waits.length, 0);
		assert.equal(sent.filter(({ url }) => url.endsWith('/submit')).length, 0);
	}
});

test('a busy answer is waited out, and one without a wait or with a long one stops the step', async (t) => {
	t.mock.method(Math, 'random', () => 0);
	const parameters = { kind: 'image', file: 'data' };
	const files = { data: { mimeType: 'image/png', bytes: Buffer.from('x') } };
	const short = { message: 'over its limit', retry_after_seconds: 0.001 };

	const patient = step({ parameters, files, busy: [short, short] });
	await patient.run();
	assert.deepEqual(
		patient.sent.map(({ method }) => method),
		['POST', 'POST', 'POST', 'PUT', 'POST'],
	);
	assert.equal(patient.waits.length, 1);

	for (const seconds of [undefined, 3600]) {
		const problem = { message: 'over its limit', retry_after_seconds: seconds };
		const stopped = step({ parameters, files, busy: [problem] });
		await assert.rejects(stopped.run(), /over its limit/);
	}
	const endless = step({ parameters, files, busy: Array(20).fill(short) });
	await assert.rejects(endless.run(), /over its limit/);
	assert.equal(endless.sent.length, 11);
});
