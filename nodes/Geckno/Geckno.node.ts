import { createHash, randomUUID } from 'crypto';
import type {
	IBinaryKeyData,
	IDataObject,
	IExecuteFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	INodeExecutionData,
	INodeProperties,
	INodePropertyOptions,
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
	ResourceMapperFields,
} from 'n8n-workflow';
import * as n8nWorkflow from 'n8n-workflow';
import {
	NodeConnectionTypes,
	NodeOperationError,
	sleep,
	UserError,
	WAIT_INDEFINITELY,
} from 'n8n-workflow';
import { signed } from '../../credentials/GecknoApi.credentials';
import {
	addressFields,
	addressOf,
	contentFields,
	filledIn,
	type Input,
	type Job,
	jobOf,
	jobsOf,
	type ModelField,
	shaped,
	type Target,
} from './publish';
import { idempotencyKeyOf, outputOf, OUTPUTS, refusalOf } from './review';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// A key gets room for one more request about every minute, so this is some ten minutes.
const MAX_WAITS = 10;

interface Answer {
	statusCode: number;
	body: IDataObject;
}

type Context = IExecuteFunctions | IWebhookFunctions | ILoadOptionsFunctions;

async function ask(
	context: Context,
	method: IHttpRequestMethods,
	url: string,
	body?: string | Buffer,
	contentType = 'application/json',
): Promise<Answer> {
	const options: IHttpRequestOptions = {
		method,
		url,
		body,
		headers: { Accept: 'application/json', 'Content-Type': contentType },
		returnFullResponse: true,
		ignoreHttpStatusErrors: true,
		timeout: 30_000,
	};
	if (context.getNode().parameters.authentication === 'apiKey') {
		return (await context.helpers.httpRequestWithAuthentication.call(
			context,
			'gecknoApi',
			options,
		)) as Answer;
	}
	const { baseUrl, oauthTokenData } = await context.getCredentials('gecknoOAuth2Api');
	const token = String((oauthTokenData as IDataObject | undefined)?.access_token ?? '');
	const [keyId, keySecret] = token.split('.');
	if (!keySecret) {
		throw new NodeOperationError(context.getNode(), 'This Geckno login is not connected yet', {
			description: 'Open the credential and press Connect.',
		});
	}
	// n8n's own OAuth2 helper would send the token along. The secret in it only signs.
	return (await context.helpers.httpRequest(
		await signed({ baseUrl, keyId, keySecret }, options),
	)) as Answer;
}

/** A signed read, or Geckno's own words on why not. */
async function read(context: Context, path: string): Promise<IDataObject> {
	// Two reads signed in the same second are one request to Geckno, so every read is its own.
	const url = `${path}${path.includes('?') ? '&' : '?'}read=${randomUUID()}`;
	const { statusCode, body } = await ask(context, 'GET', url);
	if (statusCode !== 200) {
		throw new NodeOperationError(context.getNode(), refusalOf(statusCode, body));
	}
	return body;
}

async function targetsOf(context: Context): Promise<Target[]> {
	return (await read(context, '/webhook/v1/targets')).targets as unknown as Target[];
}

async function modelOf(context: Context, job: Job): Promise<ModelField[]> {
	const query = new URLSearchParams({ ...job.target, ...job.model } as Record<string, string>);
	return (await read(context, `/webhook/v1/targets/${job.connector}/model?${query}`))
		.fields as unknown as ModelField[];
}

/** A signed write. A few files spend what a key may send at once, so a busy answer is waited out. */
async function send(...request: Parameters<typeof ask>): Promise<Answer> {
	for (let waits = 0; ; waits++) {
		const answer = await ask(...request);
		const [problem] = (answer.body?.problems ?? []) as Array<{ retry_after_seconds?: number }>;
		const seconds = problem?.retry_after_seconds;
		// A longer wait is a key that is switched off, and waiting changes nothing about that.
		if (answer.statusCode !== 429 || !seconds || seconds > 120 || waits === MAX_WAITS)
			return answer;
		// Runs that were refused together do not all come back in the same second.
		await sleep((seconds + Math.random() * 5) * 1000);
	}
}

/** Puts a file that came in with the item in Geckno's upload, and names it the way a submission does. */
async function upload(context: IExecuteFunctions, field: string): Promise<IDataObject> {
	const { mimeType } = context.helpers.assertBinaryData(0, field);
	const file = await context.helpers.getBinaryDataBuffer(0, field);
	const mediaType = mimeType.split(';')[0].trim().toLowerCase().replace('image/jpg', 'image/jpeg');
	const sha256 = createHash('sha256').update(file).digest('hex');
	// In n8n's combined mode an expression can give the file itself.
	const named = typeof field === 'string' ? ` in "${field}"` : '';
	const refused = ({ statusCode, body }: Answer) =>
		new NodeOperationError(
			context.getNode(),
			`Geckno did not take the file${named}: ${refusalOf(statusCode, body)}`,
		);

	const reserved = await send(
		context,
		'POST',
		'/webhook/v1/uploads',
		// The same file reserved twice in one second would be one request to Geckno, as in `read`.
		JSON.stringify({
			media_type: mediaType,
			byte_size: file.length,
			sha256,
			request: randomUUID(),
		}),
	);
	const id = String(reserved.body?.upload_id ?? '');
	if (!UUID.test(id)) throw refused(reserved);
	const stored = await send(context, 'PUT', `/webhook/v1/uploads/${id}`, file, mediaType);
	if (stored.body?.status !== 'stored') throw refused(stored);
	return { upload_ref: id, sha256 };
}

/** Uploads every picture the content names as `{ "upload_ref": "<binary field>" }`, and puts its reference there. */
async function withPictures<Content>(
	context: IExecuteFunctions,
	value: Content,
	uploaded = new Map<string, IDataObject>(),
): Promise<Content> {
	if (typeof value !== 'object' || value === null) return value;
	if (Array.isArray(value)) {
		const list = [];
		for (const entry of value) list.push(await withPictures(context, entry, uploaded));
		return list as Content;
	}
	const { upload_ref: field, ...rest } = value as IDataObject;
	if (typeof field === 'string') {
		const extra = Object.keys(rest).find((name) => name !== 'sha256');
		if (extra) {
			throw new UserError(`The picture ${field} has ${extra} beside upload_ref`, {
				description:
					'An upload_ref stands alone in its object. Put the rest one level up, or in the field the platform has for it.',
			});
		}
		const picture = uploaded.get(field) ?? (await upload(context, field));
		uploaded.set(field, picture);
		return picture as Content;
	}
	const filled: Array<[string, unknown]> = [];
	for (const [name, part] of Object.entries(value)) {
		filled.push([name, await withPictures(context, part, uploaded)]);
	}
	return Object.fromEntries(filled) as Content;
}

const FILES: Input[] = ['image', 'document', 'post'];

/** The part of a submission that says where it lands and what it holds. */
async function contentOf(context: IExecuteFunctions): Promise<IDataObject> {
	const parameter = (name: string) => context.getNodeParameter(name, 0);
	const job = parameter('afterAccept') === 'publish' ? jobOf(parameter('job') as string) : null;
	const input = job?.input ?? (parameter('kind') as Input);
	const action = job?.action ?? (FILES.includes(input) ? 'create' : parameter('change'));
	const content: IDataObject = {
		...(job
			? {
					connector: job.connector,
					target: {
						...job.target,
						...addressOf(parameter('address') as IDataObject),
						...job.model,
					},
				}
			: { mode: 'review_only' }),
		action_type: action as string,
	};
	// What goes out or goes away is what is there now. A send says so twice, and a delete has nothing after it.
	const standing = (now: string | IDataObject): IDataObject =>
		action === 'send' ? { before: now, after: now } : { before: now };
	const asItStands = action === 'send' || action === 'delete';
	const words = (kind: string, format: string, written = (text: string) => text): IDataObject => ({
		content_kind: kind,
		format,
		...(asItStands ? {} : { after: written(parameter('text') as string) }),
		...(action === 'create' ? {} : standing(written(parameter('currentText') as string))),
	});

	switch (input) {
		case 'text':
			return { ...content, ...words('text', parameter('format') as string) };
		case 'csv':
			return { ...content, ...words('spreadsheet', 'csv') };
		case 'code':
			// Geckno draws what it gets as Markdown, so without a fence a reviewer would not see every character.
			return { ...content, ...words('code', 'markdown', fenced) };
		case 'image':
		case 'document':
			return {
				...content,
				content_kind: input,
				after: await upload(context, parameter('file') as string),
			};
		case 'post':
			return {
				...content,
				content_kind: 'post',
				after: {
					caption: parameter('text') as string,
					image: await upload(context, parameter('file') as string),
				},
			};
	}

	Object.assign(content, { content_kind: 'structured', format: parameter('format') });
	if (job && input === 'fields') {
		const values = filledIn(parameter('fields') as IDataObject);
		content.after = await withPictures(context, shaped(values, await modelOf(context, job)));
		return content;
	}
	if (action !== 'create') {
		Object.assign(content, standing(jsonOf(parameter('currentContent'), 'Current Content')));
	}
	if (!asItStands) {
		content.after = await withPictures(context, jsonOf(parameter('content'), 'Content'));
	}
	return content;
}

function fenced(code: string): string {
	const longest = Math.max(2, ...(code.match(/`+/g) ?? []).map((run) => run.length));
	const fence = '`'.repeat(longest + 1);
	return `${fence}\n${code}\n${fence}`;
}

function jsonOf(value: unknown, name: string): IDataObject {
	let parsed = value;
	if (typeof value === 'string') {
		try {
			parsed = JSON.parse(value);
		} catch {
			parsed = null;
		}
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		throw new UserError(`${name} must be a JSON object, one name per field`);
	}
	return parsed as IDataObject;
}

/** Hands the work in and returns once Geckno holds it. Throws when it does not. */
async function submit(context: IExecuteFunctions): Promise<void> {
	const node = context.getNode();
	// n8n 2.39.0 is the first to pass on every output of a woken step, and the first with this export.
	if (!('checkNodesApiVersion' in n8nWorkflow)) {
		throw new NodeOperationError(node, 'Geckno needs n8n 2.39.0 or newer', {
			description:
				'Nothing was sent. An older n8n goes on only after an accept, and drops a reject without a word.',
		});
	}
	if (node.alwaysOutputData) {
		throw new NodeOperationError(
			node,
			'Switch off "Always Output Data" in the settings of this step',
			{
				description:
					'Nothing was sent. With it on, n8n also starts the steps after Accepted when somebody rejects.',
			},
		);
	}
	const items = context.getInputData();
	if (items.length !== 1) {
		throw new NodeOperationError(node, `Geckno got ${items.length} items and takes one per run`, {
			description:
				'Nothing was sent. Put this step and every step after it in a workflow of its own. Call that with "Execute Sub-workflow", set to run once for each item, with "Wait for Sub-Workflow Completion" off.',
		});
	}

	const address = context.getSignedResumeUrl();
	if (!address.startsWith('https://')) {
		throw new NodeOperationError(node, 'Geckno cannot call this n8n back', {
			description: `Nothing was sent. Geckno has to reach n8n over public https, and this n8n says its address is ${new URL(address).origin}. If you host n8n yourself, set WEBHOOK_URL to its public https address.`,
		});
	}

	const options = context.getNodeParameter('options', 0, {}) as IDataObject;
	const hours = Number(options.timeLimit ?? 0);
	if (!Number.isFinite(hours) || hours < 0) {
		throw new NodeOperationError(node, 'The time limit must be a number of hours, 0 or more');
	}
	const content: IDataObject = {
		...(await contentOf(context)),
		content_type: context.getNodeParameter('contentType', 0) as string,
		ai_vendor: context.getNodeParameter('aiVendor', 0) as string,
		ai_model: context.getNodeParameter('aiModel', 0) as string,
		submitted_by: (options.submittedBy as string) || context.getWorkflow().name || 'n8n',
	};
	if (options.title) content.title = options.title;
	if (options.aiNote) content.ai_note = options.aiNote;
	if (options.briefing) content.briefing = options.briefing;
	if (options.threadKey) content.thread_key = options.threadKey;
	if (options.preview) content.preview = await upload(context, options.preview as string);

	// The address names this n8n, this run and this step. The run index tells the rounds of a loop apart.
	const round = String(context.evaluateExpression('{{ $runIndex }}', 0));
	// A retry uploads the file again under another reference. Its hash stays, so the key does too.
	const same = JSON.stringify(content, (name, value) =>
		name === 'upload_ref' ? undefined : value,
	);
	const key = idempotencyKeyOf(address, round, same);

	const answer = await send(
		context,
		'POST',
		'/webhook/v1/submit',
		JSON.stringify({
			...content,
			idempotency_key: key,
			callback_url: context.getSignedResumeUrl({ submission: key }),
			...(hours > 0 ? { decide_by: new Date(Date.now() + hours * 3_600_000).toISOString() } : {}),
		}),
	);

	const status = answer.body?.status;
	if (status === 'duplicate') {
		throw new NodeOperationError(node, 'Geckno already has this exact content on this thread', {
			description:
				'It still waits for an answer, or it was just rejected. Only the step that sent it first hears the answer. Send something else or use another thread key.',
		});
	}
	if (answer.statusCode !== 200 || (status !== 'accepted' && status !== 'queued')) {
		throw new NodeOperationError(
			node,
			`Geckno did not take this: ${refusalOf(answer.statusCode, answer.body)}`,
		);
	}
}

const TEXT: INodeProperties = {
	displayName: 'Text',
	name: 'text',
	type: 'string',
	typeOptions: { rows: 6 },
	required: true,
	default: '',
	description: 'The text a person reviews, up to 30,000 characters',
};

const CSV: INodeProperties = {
	...TEXT,
	displayName: 'CSV',
	description: 'The rows as comma separated text, column names first, up to 30,000 characters',
};

const CAPTION: INodeProperties = {
	...TEXT,
	displayName: 'Caption',
	description: 'The words of the post, as plain text',
};

const CONTENT: INodeProperties = {
	displayName: 'Content',
	name: 'content',
	type: 'json',
	required: true,
	default: '{}',
};

const CURRENT_CONTENT: INodeProperties = {
	...CONTENT,
	displayName: 'Current Content',
	name: 'currentContent',
};

const FILE: INodeProperties = {
	displayName: 'Input Binary Field',
	name: 'file',
	type: 'string',
	required: true,
	default: 'data',
	hint: 'The name of the field that holds the file',
	description:
		'A PNG, JPEG, WebP or GIF, or a Word, Excel or PowerPoint file, up to 8 MB (a GIF up to 4 MB)',
};

const CURRENT_TEXT: INodeProperties = {
	...TEXT,
	displayName: 'Current Text',
	name: 'currentText',
	description: 'The same content as it is now, written the same way',
};

const FORMAT: INodeProperties = {
	displayName: 'Format',
	name: 'format',
	type: 'options',
	required: true,
	options: [
		{ name: 'HTML', value: 'html' },
		{ name: 'Markdown or Plain Text', value: 'markdown' },
	],
	default: 'markdown',
};

const PICTURES =
	'Name a picture as {"upload_ref": "data"}, where data is the input binary field that holds it';

/** The jobs that write something new, and the ones that send or remove what is there. */
const WRITES = 'create|update';
const STANDS = 'send|delete';

/** Shown when the step only asks for a review of one of these kinds. */
const reviewing = (kind: Input[], change?: string): INodeProperties['displayOptions'] => ({
	show: { afterAccept: ['nextSteps'], kind, ...(change ? { change: [change] } : {}) },
});

/** Shown when Geckno publishes, and the picked job takes its content this way. */
const publishing = (input: string, action = '\\w+'): INodeProperties['displayOptions'] => ({
	show: {
		afterAccept: ['publish'],
		job: [{ _cnd: { regex: `"action":"(${action})","input":"(${input})"` } }],
	},
});

export class Geckno implements INodeType {
	// A visible Operation would make n8n offer this as an agent's approval tool, which it is not.
	description: INodeTypeDescription = {
		displayName: 'Geckno',
		name: 'geckno',
		icon: { light: 'file:../../icons/geckno.svg', dark: 'file:../../icons/geckno.dark.svg' },
		group: ['transform'],
		version: 1,
		subtitle:
			'={{ $parameter["afterAccept"] === "publish" ? "Review, then publish" : "Wait for a review" }}',
		description: 'Let a person accept or reject AI-made work before the workflow goes on',
		defaults: { name: 'Geckno' },
		// Off on purpose: as an agent's tool the run cannot pause, and the agent would read "sent" as "approved".
		usableAsTool: undefined,
		inputs: [NodeConnectionTypes.Main],
		outputs: `={{ ${JSON.stringify(
			OUTPUTS.map((displayName) => ({ type: NodeConnectionTypes.Main, displayName })),
		)}.slice(0, $parameter["afterAccept"] === "publish" ? 4 : 3) }}`,
		credentials: [
			{
				name: 'gecknoOAuth2Api',
				required: true,
				displayOptions: { show: { authentication: ['oAuth2'] } },
			},
			{
				name: 'gecknoApi',
				required: true,
				displayOptions: { show: { authentication: ['apiKey'] } },
			},
		],
		webhooks: [
			{
				name: 'default',
				httpMethod: 'POST',
				responseMode: 'onReceived',
				responseData: '',
				path: '={{ $nodeId }}',
				restartWebhook: true,
				isFullPath: true,
			},
		],
		properties: [
			{
				// n8n takes its own signed resume address only for a step whose `operation` is this.
				displayName: 'Operation',
				name: 'operation',
				type: 'hidden',
				default: 'sendAndWait',
			},
			{
				displayName: 'Authentication',
				name: 'authentication',
				type: 'options',
				options: [
					{ name: 'Connect With Geckno', value: 'oAuth2' },
					{ name: 'Key ID and Secret', value: 'apiKey' },
				],
				default: 'oAuth2',
			},
			{
				displayName: 'After an Accept',
				name: 'afterAccept',
				type: 'options',
				required: true,
				options: [
					{
						name: 'My Next Steps Take It From There',
						value: 'nextSteps',
						description: 'Geckno publishes nothing. The workflow goes on with the answer.',
					},
					{
						name: 'Geckno Publishes It',
						value: 'publish',
						description:
							'On a platform you connected in Geckno. The workflow goes on when it is done.',
					},
				],
				default: 'nextSteps',
			},
			{
				displayName:
					'The workflow waits here until a person decides in Geckno. Your n8n must be reachable over public https.',
				name: 'notice',
				type: 'notice',
				default: '',
			},
			{
				displayName: 'What to Review',
				name: 'kind',
				type: 'options',
				required: true,
				options: [
					{ name: 'Code', value: 'code' },
					{ name: 'Fields (JSON)', value: 'json' },
					{ name: 'Office File', value: 'document', description: 'Word, Excel or PowerPoint' },
					{ name: 'Picture', value: 'image' },
					{ name: 'Post With a Picture', value: 'post' },
					{ name: 'Spreadsheet (CSV)', value: 'csv' },
					{ name: 'Text', value: 'text' },
				],
				default: 'text',
				displayOptions: { show: { afterAccept: ['nextSteps'] } },
			},
			{
				displayName: 'Job Name or ID',
				name: 'job',
				type: 'options',
				typeOptions: { loadOptionsMethod: 'getJobs' },
				required: true,
				default: '',
				displayOptions: { show: { afterAccept: ['publish'] } },
				description:
					'What Geckno does after the accept, on which connection. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
			},
			{
				displayName: 'Where',
				name: 'address',
				type: 'resourceMapper',
				noDataExpression: true,
				default: { mappingMode: 'defineBelow', value: null },
				required: true,
				typeOptions: {
					loadOptionsDependsOn: ['job'],
					resourceMapper: {
						resourceMapperMethod: 'getAddress',
						valuesLabel: 'Where',
						mode: 'add',
						fieldWords: { singular: 'part', plural: 'parts' },
						addAllFields: true,
						supportAutoMap: false,
						hideNoDataError: true,
					},
				},
				displayOptions: { show: { afterAccept: ['publish'], job: [{ _cnd: { not: '' } }] } },
			},
			{
				displayName: 'Fields',
				name: 'fields',
				type: 'resourceMapper',
				noDataExpression: true,
				default: { mappingMode: 'defineBelow', value: null },
				required: true,
				description:
					'The fields of your own content. A long text may use Markdown headings, lists, bold and links, and a picture as ![what it shows](data), where data is the input binary field that holds it.',
				typeOptions: {
					loadOptionsDependsOn: ['job'],
					resourceMapper: {
						resourceMapperMethod: 'getFields',
						valuesLabel: 'Fields',
						mode: 'add',
						fieldWords: { singular: 'field', plural: 'fields' },
						addAllFields: false,
						supportAutoMap: false,
					},
				},
				displayOptions: publishing('fields'),
			},
			{
				...CONTENT,
				displayOptions: publishing('json', WRITES),
				description:
					'The fields to write, by name. The names are in the guide of the platform on <a href="https://docs.geckno.com">docs.geckno.com</a>.',
				hint: PICTURES,
			},
			{
				...CURRENT_CONTENT,
				displayOptions: publishing('json', 'update'),
				description:
					'The same fields as they are now on the platform. Geckno publishes only if they are still like this.',
			},
			{
				...CURRENT_CONTENT,
				displayOptions: publishing('json', STANDS),
				description:
					'What goes out or goes away, with its fields as they are now on the platform. Geckno goes on only if they are still like this.',
			},
			{
				...CONTENT,
				displayOptions: reviewing(['json']),
				description: 'The fields a person reviews, one name per field',
				hint: PICTURES,
			},
			{ ...TEXT, displayOptions: reviewing(['text', 'code']) },
			{ ...TEXT, displayOptions: publishing('text', WRITES) },
			{ ...CSV, displayOptions: reviewing(['csv']) },
			{ ...CSV, displayOptions: publishing('csv', WRITES) },
			{ ...CAPTION, displayOptions: reviewing(['post']) },
			{ ...CAPTION, displayOptions: publishing('post') },
			{ ...FILE, displayOptions: reviewing(FILES) },
			{ ...FILE, displayOptions: publishing(FILES.join('|')) },
			{ ...FORMAT, displayOptions: reviewing(['text', 'json']) },
			{ ...FORMAT, displayOptions: publishing('text|fields|json') },
			{
				displayName: 'Content Type',
				name: 'contentType',
				type: 'options',
				required: true,
				options: [
					{ name: 'Blog', value: 'blog' },
					{ name: 'Document', value: 'document' },
					{ name: 'Email', value: 'email' },
					{ name: 'Page', value: 'page' },
					{ name: 'Social', value: 'social' },
				],
				default: 'blog',
				description: 'Decides which checks and which reviewers in Geckno apply',
			},
			{
				displayName: 'Change',
				name: 'change',
				type: 'options',
				required: true,
				options: [
					{ name: 'Something New', value: 'create' },
					{
						name: 'Change to What Is There',
						value: 'update',
						description: 'The reviewer sees what changed, word by word',
					},
				],
				default: 'create',
				displayOptions: reviewing(['text', 'code', 'csv', 'json']),
			},
			{ ...CURRENT_TEXT, displayOptions: reviewing(['text', 'code', 'csv'], 'update') },
			{ ...CURRENT_TEXT, displayOptions: publishing('text|csv', `update|${STANDS}`) },
			{
				...CURRENT_CONTENT,
				displayOptions: reviewing(['json'], 'update'),
				description: 'The same fields as they are now',
			},
			{
				displayName: 'AI Vendor',
				name: 'aiVendor',
				type: 'string',
				required: true,
				default: '',
				placeholder: 'e.g. Anthropic',
				description: 'The company behind the AI that made it. Geckno keeps it in the log.',
			},
			{
				displayName: 'AI Model',
				name: 'aiModel',
				type: 'string',
				required: true,
				default: '',
				placeholder: 'e.g. Claude Opus 5',
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add option',
				default: {},
				options: [
					{
						displayName: 'Briefing',
						name: 'briefing',
						type: 'string',
						typeOptions: { rows: 3 },
						default: '',
						description: 'The instruction the AI got',
					},
					{
						displayName: 'Note From the AI',
						name: 'aiNote',
						type: 'string',
						typeOptions: { rows: 3 },
						default: '',
						description: 'Why the AI wrote it this way. The reviewer sees it with the change.',
					},
					{
						displayName: 'Preview PDF: Input Binary Field',
						name: 'preview',
						type: 'string',
						default: 'data',
						description:
							'The field that holds a PDF of how it will look. The reviewer sees it below the change, and nobody publishes it.',
					},
					{
						displayName: 'Submitted By',
						name: 'submittedBy',
						type: 'string',
						default: '',
						placeholder: 'e.g. Weekly blog workflow',
						description: "Who sent it, for the log. Left empty it is this workflow's name.",
					},
					{
						displayName: 'Thread Key',
						name: 'threadKey',
						type: 'string',
						default: '',
						placeholder: 'e.g. summer-sale-post',
						description:
							'Use the same key again and the new version is the next attempt at the same item. Needed when the AI rewrites after a reject.',
					},
					{
						displayName: 'Time Limit (Hours)',
						name: 'timeLimit',
						type: 'number',
						typeOptions: { minValue: 0 },
						default: 24,
						description:
							'After this many hours nobody can decide any more, and the workflow goes on at No Decision. 0 is no limit.',
					},
					{
						displayName: 'Title',
						name: 'title',
						type: 'string',
						default: '',
						description: 'What reviewers read in their inbox, up to 200 characters',
					},
				],
			},
		],
	};

	methods = {
		loadOptions: {
			async getJobs(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				return jobsOf(await targetsOf(this));
			},
		},
		resourceMapping: {
			async getAddress(this: ILoadOptionsFunctions): Promise<ResourceMapperFields> {
				const job = jobOf(this.getNodeParameter('job', '') as string);
				return { fields: addressFields(await targetsOf(this), job) };
			},
			async getFields(this: ILoadOptionsFunctions): Promise<ResourceMapperFields> {
				const job = jobOf(this.getNodeParameter('job', '') as string);
				return { fields: contentFields(await modelOf(this, job)) };
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		try {
			await submit(this);
		} catch (error) {
			if (!this.continueOnFail()) throw new NodeOperationError(this.getNode(), error);
			// Thrown with "On Error: Continue", n8n would hand the input to the first output, which is Accepted.
			return [[], [], [{ json: { error: error.message }, error, pairedItem: { item: 0 } }]];
		}
		await this.putExecutionToWait(WAIT_INDEFINITELY);
		return [this.getInputData()];
	}

	/** Geckno called: something changed. The call itself decides nothing, the signed read does. */
	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const response = this.getResponseObject();
		// An error thrown here ends the run, so every "not now" answers the call and leaves the run paused.
		const stayPaused = (status: number, message: string): IWebhookResponseData => {
			response.status(status).json({ message });
			return { noWebhookResponse: true };
		};

		const itemId = String(this.getBodyData().item_id ?? '');
		if (!UUID.test(itemId)) return stayPaused(400, 'No item was named');

		let answer: Answer;
		try {
			// Every read is its own, as in `read` above.
			answer = await ask(this, 'GET', `/webhook/v1/items/${itemId}?read=${randomUUID()}`);
		} catch {
			return stayPaused(503, 'The item could not be read, call again later');
		}
		// Anything but 2xx makes Geckno call again later.
		if (answer.statusCode !== 200) {
			return stayPaused(503, 'The item could not be read, call again later');
		}

		const { submission } = this.getQueryData() as IDataObject;
		const output = outputOf(answer.body, String(submission ?? ''));
		if (output === null) return stayPaused(200, 'Still waiting');

		const json = this.evaluateExpression('{{ $json }}') as unknown as IDataObject;
		// A workflow in n8n's combined mode keeps its files inside the JSON.
		const binary =
			this.getWorkflowSettings().binaryMode === 'combined'
				? undefined
				: (this.evaluateExpression('{{ $input.item.binary }}') as unknown as IBinaryKeyData);
		const outputs: INodeExecutionData[][] = OUTPUTS.slice(0, Math.max(3, output + 1)).map(() => []);
		outputs[output].push({
			json: { ...json, geckno: answer.body },
			...(binary && { binary }),
			pairedItem: { item: 0 },
		});
		return { webhookResponse: { message: 'Thank you' }, workflowData: outputs };
	}
}
