import type { ICredentialType, Icon, INodeProperties } from 'n8n-workflow';

// The key comes back over this address, so plain http gives no address at all, except on this machine.
const door = (path: string) =>
	`={{ /^https:\\/\\/|^http:\\/\\/(localhost|127\\.0\\.0\\.1)(:\\d+)?(\\/|$)/i.test($self["baseUrl"].trim()) ? $self["baseUrl"].trim().replace(/\\/+$/, "").replace(/(\\/functions\\/v1)?$/, (served) => served ? served + "/webhook-v1" : "/webhook/v1") + "${path}" : "" }}`;

/** The Connect button. Geckno answers with an ordinary key, `<key ID>.<secret>`, which signs requests and is never sent. */
export class GecknoOAuth2Api implements ICredentialType {
	name = 'gecknoOAuth2Api';

	extends = ['oAuth2Api'];

	displayName = 'Geckno OAuth2 API';

	icon: Icon = { light: 'file:../icons/geckno.svg', dark: 'file:../icons/geckno.dark.svg' };

	documentationUrl = 'https://github.com/Geckno/geckno-n8n-node#sign-in';

	properties: INodeProperties[] = [
		{
			displayName: 'Address',
			name: 'baseUrl',
			type: 'string',
			required: true,
			default: 'https://api.geckno.com',
			description: 'Leave this as it is, unless Geckno gave you another address',
		},
		{ displayName: 'Grant Type', name: 'grantType', type: 'hidden', default: 'pkce' },
		{
			displayName: 'Authorization URL',
			name: 'authUrl',
			type: 'hidden',
			default: door('/connect'),
		},
		{
			displayName: 'Access Token URL',
			name: 'accessTokenUrl',
			type: 'hidden',
			default: door('/connect/token'),
		},
		{ displayName: 'Client ID', name: 'clientId', type: 'hidden', default: 'n8n' },
		{
			displayName: 'Client Secret',
			name: 'clientSecret',
			type: 'hidden',
			typeOptions: { password: true },
			default: '',
		},
		{ displayName: 'Scope', name: 'scope', type: 'hidden', default: '' },
		{
			displayName: 'Auth URI Query Parameters',
			name: 'authQueryParameters',
			type: 'hidden',
			default: '',
		},
		{ displayName: 'Authentication', name: 'authentication', type: 'hidden', default: 'body' },
		{
			// n8n's HTTP Request step would send the secret itself, so it may not use this login.
			displayName: 'Allowed HTTP Request Domains',
			name: 'allowedHttpRequestDomains',
			type: 'hidden',
			default: 'none',
		},
	];
}
