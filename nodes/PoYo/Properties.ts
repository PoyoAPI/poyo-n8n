import type { IDataObject, INodeProperties } from 'n8n-workflow';

export function modelFields(resource: string, operations?: string[]): INodeProperties[] {
	const show = { resource: [resource], ...(operations ? { operation: operations } : {}) };
	const depends = resource === 'jobs' ? ['inputMode'] : resource === 'chat' ? ['protocol'] : [];
	return [
		{
			displayName: 'Model Name or ID',
			name: 'model',
			type: 'options',
			typeOptions: { loadOptionsMethod: 'getModels', loadOptionsDependsOn: depends },
			displayOptions: { show: { ...show, '@version': [1] } },
			default: '',
			required: true,
			description:
				'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
		},
		{
			displayName: 'Model',
			name: 'model',
			type: 'resourceLocator',
			required: true,
			default: { mode: 'list', value: '' },
			displayOptions: { show: { ...show, '@version': [1.1] } },
			typeOptions: { loadOptionsDependsOn: depends },
			modes: [
				{
					displayName: 'From List',
					name: 'list',
					type: 'list',
					typeOptions: { searchListMethod: 'searchModels', searchable: true },
				},
				{
					displayName: 'By ID',
					name: 'id',
					type: 'string',
					placeholder: resource === 'chat' ? 'e.g. gpt-5-6-sol' : 'e.g. gpt-image-2',
				},
			],
		},
	];
}

const filters: INodeProperties[] = [
	{
		displayName: 'Category',
		name: 'category',
		type: 'string',
		default: '',
		placeholder: 'e.g. image',
	},
	{
		displayName: 'Search Query',
		name: 'query',
		type: 'string',
		default: '',
		placeholder: 'e.g. seedance',
	},
];

export const modelFilters: INodeProperties[] = [
	...filters.map((field) => ({
		...field,
		displayOptions: { show: { resource: ['models'], operation: ['list'], '@version': [1] } },
	})),
	{
		displayName: 'Additional Options',
		name: 'filters',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: { show: { resource: ['models'], operation: ['list'], '@version': [1.1] } },
		options: filters,
	},
];

const idFields = ['id', 'task_id', 'model_id', 'responseId'];
const outputFields = [
	...idFields,
	'status',
	'files',
	'output',
	'error_message',
	'progress',
	'credits_amount',
	'created_time',
	'finished_time',
	'model',
	'choices',
	'content',
	'candidates',
	'usage',
	'usageMetadata',
	'stop_reason',
	'finish_reason',
	'output_text',
	'error',
	'title',
	'category',
	'service_type',
	'description',
	'supported_protocols',
	'input_schema',
	'output_schema',
	'examples',
	'tags',
	'billing',
	'execution_mode',
	'supports_streaming',
	'supports_callback',
	'tool_name',
];
const resources = ['jobs', 'models', 'chat'];
export const outputProperties: INodeProperties[] = [
	{
		displayName: 'Simplify',
		name: 'simplify',
		type: 'boolean',
		default: false,
		displayOptions: { show: { resource: resources, '@tool': [false] } },
		description: 'Whether to return a simplified version of the response instead of the raw data',
	},
	{
		displayName: 'Output',
		name: 'output',
		type: 'options',
		required: true,
		default: 'raw',
		displayOptions: { show: { resource: resources, '@tool': [true] } },
		options: [
			{ name: 'Simplified', value: 'simplified' },
			{ name: 'Raw', value: 'raw' },
			{ name: 'Selected Fields', value: 'selected' },
		],
	},
	{
		displayName: 'Fields',
		name: 'fields',
		type: 'multiOptions',
		required: true,
		default: [],
		displayOptions: { show: { resource: resources, '@tool': [true], output: ['selected'] } },
		options: outputFields
			.filter((field) => !idFields.includes(field))
			.sort()
			.map((value) => ({
				name: value
					.replace(/_/g, ' ')
					.replace(/([A-Z])/g, ' $1')
					.replace(/\b\w/g, (c) => c.toUpperCase()),
				value,
			})),
		description: 'Response fields to return alongside the identifier',
	},
];

export function projectOutput(data: IDataObject, mode: string, fields: string[]): IDataObject {
	if (mode === 'raw') return data;
	const keys =
		mode === 'selected'
			? [...idFields, ...fields]
			: [...new Set([...outputFields, ...Object.keys(data)])]
					.filter((k) => Object.hasOwn(data, k))
					.slice(0, 10);
	return Object.fromEntries(keys.filter((k) => Object.hasOwn(data, k)).map((k) => [k, data[k]]));
}
