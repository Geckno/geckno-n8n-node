import type {
	IDataObject,
	INodePropertyOptions,
	ResourceMapperField,
	ResourceMapperValue,
} from 'n8n-workflow';
import { UserError } from 'n8n-workflow';

/** One thing Geckno can do on a connected platform, as `GET /webhook/v1/targets` lists it. */
export interface Target {
	capability: string;
	name: string;
	environment?: string;
	known: boolean;
	action?: string;
	content_kinds?: string[];
	target?: IDataObject;
	params?: Array<{ name: string; required: boolean; example: string }>;
	described_by?: string;
	settings?: IDataObject | null;
	content_models?: Array<{ model_key: string }>;
}

/** A field of the customer's own content, as `GET /webhook/v1/targets/{capability}/model` describes it. */
export interface ModelField {
	name: string;
	type: string;
	title?: string;
	required: boolean;
	example: unknown;
	allowed: Array<{ value: string; label: string | null }> | null;
	/** What a list may hold, in the platform's own words. */
	members?: string[] | null;
}

/** Which boxes the content comes from. For a review only, the step itself asks. */
export type Input = 'text' | 'fields' | 'json' | 'csv' | 'code' | 'image' | 'document' | 'post';

/** What a job does. A send and a delete work on what is there, so they take it as it is now and nothing new. */
const ACTIONS = ['create', 'update', 'send', 'delete'] as const;

/** What the Job list hands the step. */
export interface Job {
	action: (typeof ACTIONS)[number];
	input: Input;
	connector: string;
	/** The kind of content, as the address part that names it. Only with `fields`. */
	model?: Record<string, string>;
	target: IDataObject;
}

/** The kinds a job can take besides fields, with the box each one comes from and how the list tells them apart. */
const INPUTS: Array<[kind: string, input: Input, label: string]> = [
	['text', 'text', 'text'],
	['spreadsheet', 'csv', 'spreadsheet'],
	['image', 'image', 'picture'],
	['document', 'document', 'Office file'],
	['post', 'post', 'text with a picture'],
];

export function jobsOf(targets: Target[]): INodePropertyOptions[] {
	return targets.flatMap((entry) => {
		const { target, content_kinds: kinds = [], described_by: part } = entry;
		const action = ACTIONS.find((known) => known === entry.action);
		if (!target || !action) return [];
		const name = `${entry.name}${entry.environment ? ` (${entry.environment})` : ''}: ${entry.capability}`;
		const settings = Object.entries(entry.settings ?? {}).map(([key, value]) => `${key}: ${value}`);
		const option = (label: string, input: Job['input'], model?: Job['model']) => {
			const job: Job = { action, input, connector: entry.capability, model, target };
			return {
				name: label,
				value: JSON.stringify(job),
				description: settings.join(', ') || undefined,
			};
		};
		const inputs = INPUTS.filter(([kind]) => kinds.includes(kind));
		if (inputs.length > 0) {
			return inputs.map(([, input, label]) =>
				option(inputs.length > 1 ? `${name}, ${label}` : name, input),
			);
		}
		if (!kinds.includes('structured')) return [];
		const models = action === 'create' && part ? (entry.content_models ?? []) : [];
		// Without a kind that Geckno has read there are no names for the boxes, so the content is JSON.
		if (!part || models.length === 0) return [option(name, 'json')];
		return models.map(({ model_key: key }) => option(`${name}, ${key}`, 'fields', { [part]: key }));
	});
}

export function jobOf(value: string): Job {
	try {
		const job = JSON.parse(value) as Job;
		if (job.connector && job.target) return job;
	} catch {
		// Said below, in words a person can use.
	}
	throw new UserError('Pick a job from the list');
}

function sameJob(entry: Target, job: Job): boolean {
	return (
		entry.capability === job.connector &&
		JSON.stringify(entry.target) === JSON.stringify(job.target)
	);
}

const shown = { defaultMatch: false, canBeUsedToMatch: false, display: true };

/** Where on the platform: the address parts the sender names. */
export function addressFields(targets: Target[], job: Job): ResourceMapperField[] {
	const entry = targets.find((candidate) => sameJob(candidate, job));
	return (entry?.params ?? [])
		.filter(({ name }) => !job.model?.[name])
		.map(({ name, required, example }) => ({
			...shown,
			id: name,
			displayName: example ? `${name} (e.g. ${example})` : name,
			required,
			type: 'string',
		}));
}

/** What to write: the fields of the kind of content the job names. */
export function contentFields(model: ModelField[]): ResourceMapperField[] {
	return model.map(({ name, title, type, required, example, allowed }) => {
		const simple = typeof example === 'boolean' || typeof example === 'number';
		const choices = allowed && !Array.isArray(example) ? allowed : [];
		return {
			...shown,
			id: name,
			displayName: `${title && title !== name ? `${title} (${name})` : name}${type === 'image' ? ': Input Binary Field' : ''}`,
			required,
			removed: !required,
			type:
				choices.length > 0
					? 'options'
					: simple
						? (typeof example as 'boolean' | 'number')
						: 'string',
			options: choices.map(({ value, label }) => ({ name: label ?? value, value })),
		};
	});
}

/** The values a person filled in. An empty box is a field that was not sent. */
export function filledIn(mapper: ResourceMapperValue | IDataObject | undefined): IDataObject {
	const values = (mapper?.value ?? {}) as IDataObject;
	return Object.fromEntries(
		Object.entries(values).filter(
			([, value]) => value !== null && value !== undefined && value !== '',
		),
	);
}

/** The address parts as text, which an ID from an earlier step often is not. */
export function addressOf(mapper: ResourceMapperValue | IDataObject | undefined): IDataObject {
	return Object.fromEntries(
		Object.entries(filledIn(mapper)).map(([name, value]) => [name, String(value)]),
	);
}

/** The typed values in the shape the platform keeps them, read off its own example of each field. */
export function shaped(values: IDataObject, model: ModelField[]): IDataObject {
	const fields = new Map(model.map((field) => [field.name, field]));
	return Object.fromEntries(
		Object.entries(values).map(([name, value]) => [name, shape(value, fields.get(name))]),
	) as IDataObject;
}

/** Not every platform gives an example of a text. Without one, anything else is JSON. */
const isText = ({ type, example }: ModelField) =>
	typeof example === 'string' ||
	((example ?? null) === null && /^(string|text|symbol|url|date|datetime)$/i.test(type));

function shape(value: unknown, field: ModelField | undefined): unknown {
	if (!field || typeof value === 'object') return value;
	const { name, example } = field;
	const typed = String(value);
	if (isText(field)) return typed;
	if (typeof example === 'number' || /^(integer|number)$/i.test(field.type)) {
		if (typed.trim() !== '' && Number.isFinite(Number(typed))) return Number(typed);
		throw new UserError(`The field ${name} takes a number`);
	}
	if (typeof example === 'boolean') {
		if (typed === 'true' || typed === 'false') return typed === 'true';
		throw new UserError(`The field ${name} takes true or false`);
	}
	if (/^\s*[[{]/.test(typed)) {
		try {
			return JSON.parse(typed);
		} catch {
			// A text may start with a bracket too, so it goes on as text where text will do.
		}
	}
	if (Array.isArray(example) && isObject(example[0]) && example[0]._type === 'block') {
		return blocksOf(typed, field.members?.includes('image'));
	}
	if (field.type === 'image') return pictureOf(typed);
	if (isObject(example)) {
		// A web address name, for one, is `{ _type: 'slug', current: '...' }`: one text in a wrapper.
		const { _type, ...parts } = example;
		const [part, ...more] = Object.keys(parts);
		if (_type && part && more.length === 0 && typeof parts[part] === 'string') {
			return { _type, [part]: typed };
		}
	}
	const shown = example ? `, for example ${JSON.stringify(example)}` : '';
	throw new UserError(`The field ${name} takes JSON${shown}`);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

/** A picture in a Sanity document. The upload fills in the reference, see `withPictures`. */
const pictureOf = (field: string) => ({ _type: 'image', asset: { upload_ref: field.trim() } });

/** Plain text or simple Markdown as Portable Text: headings, lists, paragraphs, bold and links, and pictures where they may stand. */
export function blocksOf(text: string, pictures = false): IDataObject[] {
	const lines = text
		.replace(/\r\n?/g, '\n')
		// A heading, a list item or a picture stands on its own, whether or not an empty line sets it apart.
		.replace(/^(#{1,6} .*|\s*(?:[-*]|\d+\.) .*|!\[[^\]]*\]\([\w.-]+\) *)$/gm, '\n$1\n')
		.split(/\n\s*\n/)
		.map((part) => part.replace(/^\n+|\s+$/g, ''))
		.filter((part) => part.trim() !== '');
	return lines.map((part, index) => {
		const [, hashes, heading] = /^(#{1,6}) (.*)$/.exec(part) ?? [];
		const [, indent, bullet, item] = /^(\s*)([-*]|\d+\.) (.*)$/.exec(part) ?? [];
		const key = `b${index}`;
		// The name of a binary field, and not a web address: nobody downloads that one.
		const [, alt, file] = (pictures && /^!\[([^\]]*)\]\(([\w.-]+)\)$/.exec(part)) || [];
		if (file) return { ...pictureOf(file), _key: key, ...(alt ? { alt } : {}) };
		return {
			_type: 'block',
			_key: key,
			style: hashes ? `h${hashes.length}` : 'normal',
			...(bullet
				? {
						listItem: /\d/.test(bullet) ? 'number' : 'bullet',
						level: indent.length >= 2 ? 2 : 1,
					}
				: {}),
			...spansOf(heading ?? item ?? part, key),
		};
	});
}

function spansOf(text: string, key: string): { markDefs: IDataObject[]; children: IDataObject[] } {
	const markDefs: IDataObject[] = [];
	const children: IDataObject[] = [];
	const add = (words: string, marks: string[]) => {
		if (words)
			children.push({ _type: 'span', _key: `${key}s${children.length}`, text: words, marks });
	};
	let from = 0;
	for (const found of text.matchAll(
		/\*\*([^*]+)\*\*|(?<!!)\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
	)) {
		add(text.slice(from, found.index), []);
		const [whole, bold, words, href] = found;
		if (href) {
			markDefs.push({ _type: 'link', _key: `${key}l${markDefs.length}`, href });
			add(words, [String(markDefs[markDefs.length - 1]._key)]);
		} else {
			add(bold, ['strong']);
		}
		from = found.index + whole.length;
	}
	add(text.slice(from), []);
	return { markDefs, children };
}
