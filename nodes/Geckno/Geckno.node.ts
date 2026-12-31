import { randomUUID } from 'crypto';
import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestMethods,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
} from 'n8n-workflow';
import * as n8nWorkflow from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError, WAIT_INDEFINITELY } from 'n8n-workflow';
import { idempotencyKeyOf, outputOf, OUTPUTS, refusalOf } from './review';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

interface Answer {
	statusCode: number;
	body: IDataObject;
}

async function ask(
	context: IExecuteFunctions | IWebhookFunctions,
	method: IHttpRequestMethods,
	url: string,
	body?: string,
): Promise<Answer> {
	return (await context.helpers.httpRequestWithAuthentication.call(context, 'gecknoApi', {
		method,
		url,
		body,
		headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
		returnFullResponse: true,
		ignoreHttpStatusErrors: true,
		timeout: 30_000,
	})) as Answer;
}

/** Hands the text in and returns once Geckno holds it. Throws when it does not. */
async function submit(context: IExecuteFunctions): Promise<void> {
	const node = context.getNode();
	// n8n 2.39.0 is the first to pass on every output of a woken step, and the first with this export.
	if (!('checkNodesApiVersion' in n8nWorkflow)) {
		throw new NodeOperationError(node, 'Geckno needs n8n 2.39.0 or newer', {
			description:
				'Nothing was sent. An older n8n goes on only after an accept, and drops a reject without a word.',
		});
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

	const change = context.getNodeParameter('change', 0) as string;
	const options = context.getNodeParameter('options', 0, {}) as IDataObject;
	const content: IDataObject = {
		mode: 'review_only',
		content_type: context.getNodeParameter('contentType', 0) as string,
		content_kind: 'text',
		action_type: change,
		format: context.getNodeParameter('format', 0) as string,
		after: context.getNodeParameter('text', 0) as string,
		ai_vendor: context.getNodeParameter('aiVendor', 0) as string,
		ai_model: context.getNodeParameter('aiModel', 0) as string,
		submitted_by: (options.submittedBy as string) || context.getWorkflow().name || 'n8n',
	};
	if (change === 'update') content.before = context.getNodeParameter('currentText', 0) as string;
	if (options.title) content.title = options.title;
	if (options.aiNote) content.ai_note = options.aiNote;
	if (options.briefing) content.briefing = options.briefing;
	if (options.threadKey) content.thread_key = options.threadKey;

	// The address names this n8n, this run and this step. The run index tells the rounds of a loop apart.
	const round = String(context.evaluateExpression('{{ $runIndex }}', 0));
	const key = idempotencyKeyOf(address, round, JSON.stringify(content));

	const hours = Number(options.timeLimit ?? 0);
	if (!Number.isFinite(hours) || hours < 0) {
		throw new NodeOperationError(node, 'The time limit must be a number of hours, 0 or more');
	}

	const answer = await ask(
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
		throw new NodeOperationError(node, 'Geckno already has this exact text on this thread', {
			description:
				'It still waits for an answer, or it was just rejected. Only the step that sent it first hears the answer. Send another text or use another thread key.',
		});
	}
	if (answer.statusCode !== 200 || (status !== 'accepted' && status !== 'queued')) {
		throw new NodeOperationError(
			node,
			`Geckno did not take this text: ${refusalOf(answer.statusCode, answer.body)}`,
		);
	}
}

export class Geckno implements INodeType {
	// A visible Operation would make n8n offer this as an agent's approval tool, which it is not.
	// eslint-disable-next-line @n8n/community-nodes/resource-operation-pattern
	description: INodeTypeDescription = {
		displayName: 'Geckno',
		name: 'geckno',
		icon: { light: 'file:../../icons/geckno.svg', dark: 'file:../../icons/geckno.dark.svg' },
		group: ['transform'],
		version: 1,
		subtitle: 'Wait for a review',
		description: 'Let a person accept or reject AI-made text before the workflow goes on',
		defaults: { name: 'Geckno' },
		// Off on purpose: as an agent's tool the run cannot pause, and the agent would read "sent" as "approved".
		usableAsTool: undefined,
		inputs: [NodeConnectionTypes.Main],
		outputs: OUTPUTS.map((displayName) => ({ type: NodeConnectionTypes.Main, displayName })),
		credentials: [{ name: 'gecknoApi', required: true }],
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
				displayName:
					'The workflow waits here until a person decides in Geckno. Geckno publishes nothing: what happens after an accept is up to the next steps. Your n8n must be reachable over public https.',
				name: 'notice',
				type: 'notice',
				default: '',
			},
			{
				displayName: 'Text',
				name: 'text',
				type: 'string',
				typeOptions: { rows: 6 },
				required: true,
				default: '',
				description: 'The text a person reviews, up to 30,000 characters',
			},
			{
				displayName: 'Format',
				name: 'format',
				type: 'options',
				required: true,
				options: [
					{ name: 'HTML', value: 'html' },
					{ name: 'Markdown or Plain Text', value: 'markdown' },
				],
				default: 'markdown',
			},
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
					{ name: 'New Text', value: 'create' },
					{
						name: 'Change to Existing Text',
						value: 'update',
						description: 'The reviewer sees what changed, word by word',
					},
				],
				default: 'create',
			},
			{
				displayName: 'Current Text',
				name: 'currentText',
				type: 'string',
				typeOptions: { rows: 6 },
				required: true,
				default: '',
				displayOptions: { show: { change: ['update'] } },
				description: 'The text as it is now, in the same format',
			},
			{
				displayName: 'AI Vendor',
				name: 'aiVendor',
				type: 'string',
				required: true,
				default: '',
				placeholder: 'e.g. Anthropic',
				description: 'The company behind the AI that wrote the text. Geckno keeps it in the log.',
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
						description: 'Why the AI wrote it this way. The reviewer sees it below the text.',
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
							'Use the same key again and the new text is the next attempt at the same item. Needed when the AI rewrites after a reject.',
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
			// Geckno repeats its answer to a request signed in the same second, so every read is its own.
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

		const input = this.evaluateExpression('{{ $json }}') as unknown as IDataObject;
		const outputs: INodeExecutionData[][] = OUTPUTS.map(() => []);
		outputs[output].push({ json: { ...input, geckno: answer.body }, pairedItem: { item: 0 } });
		return { webhookResponse: { message: 'Thank you' }, workflowData: outputs };
	}
}
