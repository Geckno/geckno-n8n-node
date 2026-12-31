import { createHmac } from 'crypto';
import type {
	ICredentialDataDecryptedObject,
	ICredentialTestRequest,
	ICredentialType,
	Icon,
	IHttpRequestOptions,
	INodeProperties,
} from 'n8n-workflow';

/** Geckno's signature: HMAC-SHA256 over the timestamp, a full stop, and the body, the path of a GET, or the path and the file. */
export function sign(secret: string, timestamp: number, message: string | Buffer): string {
	return `v1=${createHmac('sha256', secret).update(`${timestamp}.`).update(message).digest('hex')}`;
}

/** A signed request. `url` is the published path, `/webhook/v1/...`, and that is what a GET signs. */
export async function signed(
	credentials: ICredentialDataDecryptedObject,
	options: IHttpRequestOptions,
): Promise<IHttpRequestOptions> {
	const base = String(credentials.baseUrl).trim().replace(/\/+$/, '');
	if (!/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(base)) {
		throw new Error('The address of Geckno must start with https://');
	}
	const timestamp = Math.floor(Date.now() / 1000);
	// After a 401 n8n signs the same options once more, so the path is read back from a full address too.
	const path = options.url
		.slice(options.url.search(/\/webhook[/-]v1\//))
		.replace(/^\/webhook-v1/, '/webhook/v1');
	// Supabase serves the same door under its own function name.
	const served = base.endsWith('/functions/v1')
		? path.replace(/^\/webhook\/v1/, '/webhook-v1')
		: path;
	const { body } = options;
	const message = Buffer.isBuffer(body)
		? Buffer.concat([Buffer.from(`${path}\n`), body])
		: typeof body === 'string'
			? body
			: path;
	return {
		...options,
		baseURL: undefined,
		url: base + served,
		headers: {
			...options.headers,
			'X-Geckno-Key': String(credentials.keyId).trim(),
			'X-Geckno-Timestamp': String(timestamp),
			'X-Geckno-Signature': sign(String(credentials.keySecret).trim(), timestamp, message),
		},
	};
}

export class GecknoApi implements ICredentialType {
	name = 'gecknoApi';

	displayName = 'Geckno API';

	icon: Icon = { light: 'file:../icons/geckno.svg', dark: 'file:../icons/geckno.dark.svg' };

	documentationUrl = 'https://github.com/Geckno/geckno-n8n-node#sign-in';

	properties: INodeProperties[] = [
		{
			displayName: 'Key ID',
			name: 'keyId',
			type: 'string',
			required: true,
			default: '',
			description: 'Made in Geckno, in Settings, on the API keys page',
		},
		{
			displayName: 'Key Secret',
			name: 'keySecret',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			description: 'Geckno shows it once, when you make the key',
		},
		{
			displayName: 'Address',
			name: 'baseUrl',
			type: 'string',
			required: true,
			default: 'https://api.geckno.com',
			description: 'Leave this as it is, unless Geckno gave you another address',
		},
	];

	authenticate = signed;

	test: ICredentialTestRequest = {
		request: { url: '/webhook/v1/targets' },
		rules: [
			{
				type: 'responseCode',
				properties: { value: 401, message: 'Geckno does not know this key ID and secret' },
			},
		],
	};
}
