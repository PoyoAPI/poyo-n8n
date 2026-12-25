import type {
	IAuthenticateGeneric,
	ICredentialTestRequest,
	ICredentialType,
	Icon,
	INodeProperties,
} from 'n8n-workflow';

export class PoYoApi implements ICredentialType {
	name = 'poYoApi';

	displayName = 'PoYo API';

	icon: Icon = {
		light: 'file:../nodes/PoYo/poyo.svg',
		dark: 'file:../nodes/PoYo/poyo.dark.svg',
	};

	documentationUrl = 'https://github.com/PoyoAPI/poyo-n8n#readme';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			default: 'https://api.poyo.ai',
			required: true,
		},
		{
			displayName: 'Webhook Secret',
			name: 'webhookSecret',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			description: 'Optional secret used to verify PoYo task callbacks',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials?.apiKey}}',
				'X-PoYo-Source': 'n8n',
			},
		},
	};

	test: ICredentialTestRequest = {
		rules: [
			{
				type: 'responseSuccessBody',
				properties: {
					key: 'code',
					value: 500,
					message: 'PoYo could not check the balance. Try again later.',
				},
			},
			{
				type: 'responseSuccessBody',
				properties: { key: 'code', value: 401, message: 'Check the PoYo API key.' },
			},
			{
				type: 'responseSuccessBody',
				properties: {
					key: 'code',
					value: 403,
					message: 'Check the API key permissions and IP restrictions.',
				},
			},
			{
				type: 'responseSuccessBody',
				properties: {
					key: 'code',
					value: 429,
					message: 'Wait before testing the PoYo API key again.',
				},
			},
		],
		request: {
			baseURL: '={{$credentials?.baseUrl}}',
			url: '/api/user/balance',
			method: 'GET',
		},
	};
}
