import { randomUUID } from 'node:crypto';
import type {
	IDataObject,
	IExecuteFunctions,
	ILoadOptionsFunctions,
	INodeExecutionData,
	INodePropertyOptions,
	INodeListSearchResult,
	INodeProperties,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import {
	buildGenerateInput,
	encodeModelPath,
	parseJsonObject,
	unwrapData,
	verifyWebhookSignature,
	validateUrl,
} from './GenericFunctions';

import { getCatalogModels, getTask, requestWithRetry, waitForTask } from './Requests';
import { buildChatRequest, getModelId, matchesModel, sunoModels, validateInput } from './Models';
import { modelFields, modelFilters, outputProperties, projectOutput } from './Properties';

function multipartFileBody(options: { buffer: Buffer; fileName: string; mimeType: string }): {
	body: Buffer;
	contentType: string;
} {
	const boundary = `----poyo-n8n-${randomUUID()}`;
	const safeName = options.fileName.replace(/["\r\n]/g, '_');
	const prefix = Buffer.from(
		`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: ${options.mimeType}\r\n\r\n`,
	);
	const suffix = Buffer.from(`\r\n--${boundary}--\r\n`);
	return {
		body: Buffer.concat([prefix, options.buffer, suffix]),
		contentType: `multipart/form-data; boundary=${boundary}`,
	};
}

async function downloadPublicFile(context: IExecuteFunctions, fileUrl: string): Promise<Buffer> {
	const response = await context.helpers.httpRequest({
		method: 'GET',
		url: fileUrl,
		encoding: 'arraybuffer',
	});
	return Buffer.isBuffer(response) ? response : Buffer.from(response as ArrayBuffer);
}

async function verifyConfiguredWebhook(
	context: IExecuteFunctions,
	options: { taskId: string; timestamp: string; signature: string; maxAgeSeconds: number },
): Promise<boolean> {
	const credentials = await context.getCredentials('poYoApi');
	return verifyWebhookSignature({
		secret: String(credentials.webhookSecret || ''),
		...options,
	});
}

async function listModels(
	context: ILoadOptionsFunctions,
	query = '',
): Promise<INodePropertyOptions[]> {
	const resource = String(context.getCurrentNodeParameter('resource'));
	const mode =
		resource === 'chat'
			? String(context.getCurrentNodeParameter('protocol') || 'openai-chat')
			: resource === 'jobs'
				? String(context.getCurrentNodeParameter('inputMode') || 'generic')
				: '';
	const models = await getCatalogModels(context, true, 100, query);
	return models
		.filter((model) => model.model_id && matchesModel(model, resource, mode))
		.map((model) => ({
			name: model.title
				? `${String(model.title)} (${String(model.model_id)})`
				: String(model.model_id),
			value: String(model.model_id),
			description: String(model.description || ''),
		}))
		.sort((a, b) => a.name.localeCompare(b.name));
}

function jobProperties(): INodeProperties[] {
	return [
		{
			displayName: 'Operation',
			name: 'operation',
			type: 'options' as const,
			noDataExpression: true,
			displayOptions: { show: { resource: ['jobs'] } },
			options: [
				{
					name: 'Get Status',
					value: 'getStatus',
					action: 'Get job status',
					description: 'Retrieve the current job status without waiting',
				},
				{
					name: 'Run and Wait',
					value: 'runWait',
					action: 'Run job and wait',
					description: 'Submit a job and return the completed result',
				},
				{
					name: 'Submit',
					value: 'submit',
					action: 'Submit job',
					description: 'Start a job and return its task ID',
				},
				{
					name: 'Wait Until Done',
					value: 'wait',
					action: 'Wait for job',
					description: 'Poll a submitted job until it finishes',
				},
			],
			default: 'runWait',
		},
		{
			displayName: 'Input Mode',
			name: 'inputMode',
			required: true,
			type: 'options' as const,
			displayOptions: { show: { resource: ['jobs'], operation: ['submit', 'runWait'] } },
			options: [
				{ name: 'Generic JSON', value: 'generic' },
				{ name: 'Image', value: 'image' },
				{ name: 'Video', value: 'video' },
				{ name: 'Audio', value: 'audio' },
				{ name: '3D', value: '3d' },
				{ name: 'AI Tools', value: 'tools' },
			],
			default: 'generic',
		},
		...modelFields('jobs', ['submit', 'runWait']),
		{
			displayName: 'Prompt',
			name: 'prompt',
			type: 'string' as const,
			typeOptions: { rows: 4 },
			displayOptions: {
				show: {
					resource: ['jobs'],
					operation: ['submit', 'runWait'],
					inputMode: ['image', 'video', 'audio', '3d', 'tools'],
				},
			},
			default: '',
		},
		{
			displayName: 'Media Input Field',
			name: 'mediaField',
			type: 'string' as const,
			displayOptions: {
				show: {
					resource: ['jobs'],
					operation: ['submit', 'runWait'],
					inputMode: ['image', 'video', 'audio', '3d', 'tools'],
				},
			},
			default: 'image_urls',
			description: 'Exact model input field that receives the media URL or URL array',
		},
		{
			displayName: 'Media URLs',
			name: 'mediaUrls',
			type: 'string' as const,
			typeOptions: { rows: 3 },
			displayOptions: {
				show: {
					resource: ['jobs'],
					operation: ['submit', 'runWait'],
					inputMode: ['image', 'video', 'audio', '3d', 'tools'],
				},
			},
			default: '',
			description: 'One URL per line, comma-separated URLs, or a JSON string array',
		},
		{
			displayName: 'Input JSON',
			name: 'inputJson',
			type: 'json' as const,
			displayOptions: { show: { resource: ['jobs'], operation: ['submit', 'runWait'] } },
			default: '{}',
			required: true,
			description: 'Complete model input object. Friendly fields override matching keys.',
		},
		{
			displayName: 'Callback URL',
			name: 'callbackUrl',
			placeholder: 'e.g. https://example.com/webhook/poyo',
			type: 'string' as const,
			displayOptions: { show: { resource: ['jobs'], operation: ['submit'] } },
			default: '',
		},
		{
			displayName: 'Result Endpoint',
			name: 'resultEndpoint',
			type: 'options',
			required: true,
			default: 'standard',
			displayOptions: { show: { resource: ['jobs'], operation: ['getStatus', 'wait'] } },
			options: [
				{ name: 'Task Status', value: 'standard' },
				{ name: 'Suno Music Detail', value: 'music' },
			],
			description: 'Choose Suno Music Detail for a Suno task ID',
		},
		{
			displayName: 'Task ID',
			name: 'taskId',
			type: 'string' as const,
			displayOptions: { show: { resource: ['jobs'], operation: ['getStatus', 'wait'] } },
			default: '',
			required: true,
		},
		{
			displayName: 'Idempotency Key',
			name: 'idempotencyKey',
			type: 'string' as const,
			displayOptions: { show: { resource: ['jobs'], operation: ['submit', 'runWait'] } },
			default: '',
			description:
				'Leave empty to generate a unique request key. Check task history before resubmitting.',
		},
		{
			displayName: 'Poll Interval (Seconds)',
			name: 'pollInterval',
			required: true,
			type: 'number' as const,
			displayOptions: { show: { resource: ['jobs'], operation: ['runWait', 'wait'] } },
			default: 3,
			typeOptions: { minValue: 1, maxValue: 60 },
		},
		{
			displayName: 'Timeout (Seconds)',
			name: 'timeoutSeconds',
			required: true,
			type: 'number' as const,
			displayOptions: { show: { resource: ['jobs'], operation: ['runWait', 'wait'] } },
			default: 3600,
			typeOptions: { minValue: 1, maxValue: 86400 },
		},
	];
}

export class PoYo implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'PoYo',
		name: 'poYo',
		icon: { light: 'file:poyo.svg', dark: 'file:poyo.dark.svg' },
		group: ['input'],
		version: [1, 1.1],
		codex: {
			categories: ['AI'],
			subcategories: { AI: ['Root Nodes'] },
			resources: {
				primaryDocumentation: [{ url: 'https://github.com/PoyoAPI/poyo-n8n#readme' }],
				credentialDocumentation: [{ url: 'https://docs.poyo.ai/integrations/n8n' }],
			},
		},
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description: 'Use the PoYo AI model catalog, generation jobs, files, and chat APIs',
		defaults: { name: 'PoYo' },
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'poYoApi', required: true }],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Account', value: 'account' },
					{ name: 'Chat', value: 'chat' },
					{ name: 'File', value: 'files' },
					{ name: 'Job', value: 'jobs' },
					{ name: 'Model', value: 'models' },
					{ name: 'Webhook', value: 'webhook' },
				],
				default: 'jobs',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['account'] } },
				options: [
					{
						name: 'Get Balance',
						value: 'getBalance',
						action: 'Get account balance',
						description: 'Retrieve the available credits for the account',
					},
				],
				default: 'getBalance',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['models'] } },
				options: [
					{
						name: 'Get',
						value: 'get',
						action: 'Get model schema',
						description: 'Retrieve model inputs and examples',
					},
					{
						name: 'Get Many',
						value: 'list',
						action: 'Get many models',
						description: 'Find models by category or search query',
					},
				],
				default: 'list',
			},
			...modelFields('models', ['get']),
			...modelFilters,
			{
				displayName: 'Return All',
				name: 'returnAll',
				type: 'boolean',
				displayOptions: { show: { resource: ['models'], operation: ['list'] } },
				default: true,
				description: 'Whether to return all results or only up to a given limit',
			},
			{
				displayName: 'Limit',
				name: 'limit',
				type: 'number',
				displayOptions: {
					show: { resource: ['models'], operation: ['list'], returnAll: [false] },
				},
				typeOptions: { minValue: 1, maxValue: 100 },
				default: 50,
				description: 'Max number of results to return',
			},
			...jobProperties(),
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['files'] } },
				options: [
					{
						name: 'Download',
						value: 'download',
						action: 'Download file',
						description: 'Save a file from a result URL as binary data',
					},
					{
						name: 'Upload Binary',
						value: 'upload',
						action: 'Upload binary file',
						description: 'Upload a binary file to PoYo',
					},
				],
				default: 'upload',
			},
			{
				displayName: 'Input Binary Field',
				name: 'binaryPropertyName',
				type: 'string',
				displayOptions: { show: { resource: ['files'], operation: ['upload'] } },
				default: 'data',
				required: true,
			},
			{
				displayName: 'File URL',
				placeholder: 'e.g. https://example.com/image.png',
				name: 'fileUrl',
				type: 'string',
				displayOptions: { show: { resource: ['files'], operation: ['download'] } },
				default: '',
				required: true,
				description: 'Public HTTP or HTTPS URL from the task result',
			},
			{
				displayName: 'Output Binary Field',
				name: 'outputBinaryProperty',
				type: 'string',
				displayOptions: { show: { resource: ['files'], operation: ['download'] } },
				default: 'data',
				required: true,
			},
			{
				displayName: 'File Name',
				name: 'fileName',
				required: true,
				type: 'string',
				displayOptions: { show: { resource: ['files'], operation: ['download'] } },
				default: 'poyo-result',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['chat'] } },
				options: [
					{
						name: 'Create Completion',
						value: 'create',
						action: 'Create chat completion',
						description: 'Send a non-streaming chat request',
					},
				],
				default: 'create',
			},
			{
				displayName: 'Protocol',
				name: 'protocol',
				required: true,
				type: 'options',
				displayOptions: { show: { resource: ['chat'] } },
				options: [
					{ name: 'OpenAI Chat', value: 'openai-chat' },
					{ name: 'OpenAI Responses', value: 'openai-responses' },
					{ name: 'Anthropic', value: 'anthropic' },
					{ name: 'Gemini', value: 'gemini' },
				],
				default: 'openai-chat',
			},
			...modelFields('chat'),
			{
				displayName: 'Request JSON',
				description:
					"Use 'messages' for Chat or Anthropic, 'input' for Responses and 'contents' for Gemini. The node sets the model and disables streaming.",
				name: 'chatInputJson',
				type: 'json',
				displayOptions: { show: { resource: ['chat'] } },
				default: '{"messages":[{"role":"user","content":"Hello"}]}',
				required: true,
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['webhook'] } },
				options: [
					{
						name: 'Verify Signature',
						value: 'verify',
						action: 'Verify webhook signature',
						description: 'Check the webhook signature and timestamp',
					},
				],
				default: 'verify',
			},
			{
				displayName: 'Task ID',
				name: 'webhookTaskId',
				type: 'string',
				displayOptions: { show: { resource: ['webhook'] } },
				default: '={{$json.body.task_id}}',
				required: true,
			},
			{
				displayName: 'Timestamp',
				name: 'webhookTimestamp',
				type: 'string',
				displayOptions: { show: { resource: ['webhook'] } },
				default: '={{$json.headers["x-webhook-timestamp"]}}',
				required: true,
			},
			{
				displayName: 'Signature',
				name: 'webhookSignature',
				type: 'string',
				displayOptions: { show: { resource: ['webhook'] } },
				default: '={{$json.headers["x-webhook-signature"]}}',
				required: true,
			},
			{
				displayName: 'Maximum Age (Seconds)',
				name: 'maxAgeSeconds',
				required: true,
				type: 'number',
				displayOptions: { show: { resource: ['webhook'] } },
				default: 300,
				typeOptions: { minValue: 1, maxValue: 3600 },
			},
			...outputProperties,
		],
	};
	methods = {
		loadOptions: {
			async getModels(this: ILoadOptionsFunctions) {
				return await listModels(this);
			},
		},
		listSearch: {
			async searchModels(
				this: ILoadOptionsFunctions,
				filter?: string,
			): Promise<INodeListSearchResult> {
				return { results: await listModels(this, filter) };
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
			try {
				const resource = this.getNodeParameter('resource', itemIndex) as string;
				const operation = this.getNodeParameter('operation', itemIndex) as string;
				const addResult = (data: IDataObject) => {
					const mode = this.isToolExecution?.()
						? String(this.getNodeParameter('output', itemIndex, 'raw'))
						: this.getNodeParameter('simplify', itemIndex, false)
							? 'simplified'
							: 'raw';
					const fields =
						mode === 'selected' ? (this.getNodeParameter('fields', itemIndex, []) as string[]) : [];
					returnData.push({
						json: projectOutput(data, mode, fields),
						pairedItem: { item: itemIndex },
					});
				};

				if (resource === 'account') {
					const data = unwrapData(await requestWithRetry(this, 'GET', '/api/user/balance'));
					addResult(data);
					continue;
				}

				if (resource === 'models') {
					if (operation === 'get') {
						const model = getModelId(this.getNodeParameter('model', itemIndex), resource);
						const data = unwrapData(
							await requestWithRetry(this, 'GET', `/v1/catalog/models/${encodeModelPath(model)}`),
						);
						addResult(data);
					} else {
						const returnAll = this.getNodeParameter('returnAll', itemIndex) as boolean;
						const limit = returnAll ? 100 : (this.getNodeParameter('limit', itemIndex) as number);
						const filters = this.getNodeParameter('filters', itemIndex, {}) as IDataObject;
						const query = String(filters.query ?? this.getNodeParameter('query', itemIndex, ''));
						const category = String(
							filters.category ?? this.getNodeParameter('category', itemIndex, ''),
						);
						const models = await getCatalogModels(this, returnAll, limit, query, category);
						for (const model of models) {
							addResult(model);
						}
					}
					continue;
				}

				if (resource === 'jobs') {
					const polling = operation === 'wait' || operation === 'runWait';
					const interval = polling ? Number(this.getNodeParameter('pollInterval', itemIndex)) : 0;
					const timeout = polling ? Number(this.getNodeParameter('timeoutSeconds', itemIndex)) : 0;
					if (
						polling &&
						(!Number.isFinite(interval) ||
							interval < 1 ||
							interval > 60 ||
							!Number.isFinite(timeout) ||
							timeout < 1 ||
							timeout > 86400)
					) {
						throw new NodeOperationError(
							this.getNode(),
							"Check 'Poll Interval (Seconds)' and 'Timeout (Seconds)'",
							{
								itemIndex,
								description:
									'Use an interval of 1 to 60 seconds and a timeout of 1 to 86400 seconds.',
							},
						);
					}
					if (operation === 'getStatus' || operation === 'wait') {
						const taskId = this.getNodeParameter('taskId', itemIndex) as string;
						const music =
							this.getNodeParameter('resultEndpoint', itemIndex, 'standard') === 'music';
						addResult(
							operation === 'wait'
								? await waitForTask(this, taskId, music, interval, timeout)
								: await getTask(this, taskId, music),
						);
						continue;
					}

					const mode = this.getNodeParameter('inputMode', itemIndex) as string;
					const model = getModelId(this.getNodeParameter('model', itemIndex), resource);
					const input = buildGenerateInput({
						inputJson: this.getNodeParameter('inputJson', itemIndex) as string,
						mode,
						prompt: this.getNodeParameter('prompt', itemIndex, '') as string,
						mediaField: this.getNodeParameter('mediaField', itemIndex, '') as string,
						mediaUrls: this.getNodeParameter('mediaUrls', itemIndex, '') as string,
					});
					validateInput(model, input);
					const body: IDataObject = { model, input };
					if (operation === 'submit') {
						const callbackUrl = this.getNodeParameter('callbackUrl', itemIndex, '') as string;
						if (callbackUrl) body.callback_url = validateUrl(callbackUrl, 'Callback URL');
					}
					const configuredKey = this.getNodeParameter('idempotencyKey', itemIndex, '') as string;
					const idempotencyKey = configuredKey || randomUUID();
					const submitted = unwrapData(
						await requestWithRetry(this, 'POST', '/api/generate/submit', {
							body,
							headers: { 'Idempotency-Key': idempotencyKey },
						}),
					);
					const taskId = String(submitted.task_id || '');
					if (!taskId)
						throw new NodeOperationError(
							this.getNode(),
							'PoYo returned no task ID. Check task history before submitting again',
						);
					if (operation === 'runWait') {
						const completed = await waitForTask(
							this,
							taskId,
							sunoModels.has(model),
							interval,
							timeout,
						);
						addResult(completed);
					} else {
						addResult(submitted);
					}
					continue;
				}

				if (resource === 'files') {
					if (operation === 'upload') {
						const binaryPropertyName = this.getNodeParameter(
							'binaryPropertyName',
							itemIndex,
						) as string;
						const binaryData = this.helpers.assertBinaryData(itemIndex, binaryPropertyName);
						const buffer = await this.helpers.getBinaryDataBuffer(itemIndex, binaryPropertyName);
						const multipart = multipartFileBody({
							buffer,
							fileName: binaryData.fileName || 'upload',
							mimeType: binaryData.mimeType,
						});
						const data = unwrapData(
							await requestWithRetry(this, 'POST', '/api/common/upload/stream', {
								body: multipart.body,
								headers: { 'Content-Type': multipart.contentType },
							}),
						);
						returnData.push({ json: data, pairedItem: { item: itemIndex } });
					} else {
						const fileUrl = this.getNodeParameter('fileUrl', itemIndex) as string;
						const outputField = this.getNodeParameter('outputBinaryProperty', itemIndex) as string;
						const fileName = this.getNodeParameter('fileName', itemIndex) as string;
						const buffer = await downloadPublicFile(this, validateUrl(fileUrl, 'File URL'));
						const prepared = await this.helpers.prepareBinaryData(buffer, fileName);
						returnData.push({
							json: { file_url: fileUrl },
							binary: { [outputField]: prepared },
							pairedItem: { item: itemIndex },
						});
					}
					continue;
				}

				if (resource === 'chat') {
					const model = getModelId(this.getNodeParameter('model', itemIndex), resource);
					const protocol = this.getNodeParameter('protocol', itemIndex) as string;
					const body = parseJsonObject(
						this.getNodeParameter('chatInputJson', itemIndex) as string,
						'Request JSON',
					);
					const request = buildChatRequest(model, protocol, body);
					const data = await requestWithRetry(this, 'POST', request.path, { body: request.body });
					addResult(data as IDataObject);
					continue;
				}

				if (resource === 'webhook') {
					const taskId = this.getNodeParameter('webhookTaskId', itemIndex) as string;
					const timestamp = this.getNodeParameter('webhookTimestamp', itemIndex) as string;
					const signature = this.getNodeParameter('webhookSignature', itemIndex) as string;
					const maxAgeSeconds = this.getNodeParameter('maxAgeSeconds', itemIndex) as number;
					const valid = await verifyConfiguredWebhook(this, {
						taskId,
						timestamp,
						signature,
						maxAgeSeconds,
					});
					if (!valid) {
						throw new NodeOperationError(
							this.getNode(),
							'Invalid or expired PoYo webhook signature',
							{
								itemIndex,
								description:
									"Check 'Webhook Secret', both signature headers and the clock on the receiver.",
							},
						);
					}
					returnData.push({
						json: { valid: true, task_id: taskId, timestamp },
						pairedItem: { item: itemIndex },
					});
				}
			} catch (error) {
				if (this.continueOnFail()) {
					returnData.push({
						json: { ...items[itemIndex].json, error: String(error?.message || error) },
						pairedItem: { item: itemIndex },
					});
					continue;
				}
				if (error instanceof NodeApiError) {
					throw new NodeApiError(
						this.getNode(),
						{ message: error.message },
						{
							itemIndex,
							message: error.message,
							description: error.description ?? undefined,
							httpCode: error.httpCode ?? undefined,
						},
					);
				}
				if (error instanceof NodeOperationError) error.context.itemIndex = itemIndex;
				throw new NodeOperationError(this.getNode(), error as Error, {
					itemIndex,
					description: error?.message?.endsWith('must be a JSON object')
						? 'Use braces around the fields. Remove any surrounding array or code block.'
						: undefined,
				});
			}
		}

		return [returnData];
	}
}
