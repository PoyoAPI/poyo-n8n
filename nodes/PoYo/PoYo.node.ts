import { randomUUID } from 'node:crypto';
import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	INodeExecutionData,
	INodePropertyOptions,
	INodeType,
	INodeTypeDescription,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError, sleep } from 'n8n-workflow';
import {
	buildGenerateInput,
	encodeModelPath,
	isWaitingStatus,
	parseJsonObject,
	poYoApiRequest,
	taskStatus,
	unwrapData,
	verifyWebhookSignature,
} from './GenericFunctions';

function errorStatusCode(error: unknown): number {
	if (!error || typeof error !== 'object') return 0;
	const candidate = error as {
		statusCode?: number;
		httpCode?: number;
		response?: { status?: number };
	};
	return Number(candidate.statusCode || candidate.httpCode || candidate.response?.status || 0);
}

async function requestWithRetry(
	context: IExecuteFunctions,
	method: IHttpRequestMethods,
	path: string,
	options: Partial<IHttpRequestOptions> = {},
): Promise<unknown> {
	let lastError: unknown;
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			return await poYoApiRequest.call(context, method, path, options);
		} catch (error) {
			lastError = error;
			const statusCode = errorStatusCode(error);
			const isNonRetryableClientError =
				statusCode >= 400 && statusCode < 500 && statusCode !== 429;
			if (attempt === 2 || isNonRetryableClientError) {
				throw new NodeApiError(context.getNode(), error as JsonObject);
			}
			await sleep(1000 * 2 ** attempt);
		}
	}
	throw new NodeApiError(context.getNode(), lastError as JsonObject);
}

async function getCatalogModels(
	context: IExecuteFunctions | ILoadOptionsFunctions,
	returnAll = true,
	limit = 100,
	query = '',
	category = '',
): Promise<IDataObject[]> {
	const models: IDataObject[] = [];
	let cursor = '';
	for (let pageNumber = 0; pageNumber < 20; pageNumber++) {
		const qs: IDataObject = { limit: Math.min(100, Math.max(1, limit)) };
		if (cursor) qs.cursor = cursor;
		if (query) qs.q = query;
		if (category) qs.category = category;
		const response = unwrapData(
			await poYoApiRequest.call(context, 'GET', '/v1/catalog/models', { qs }),
		);
		const items = Array.isArray(response.items) ? (response.items as IDataObject[]) : [];
		models.push(...items);
		cursor = String(response.next_cursor || '');
		if (!returnAll || !cursor || models.length >= limit) break;
	}
	return returnAll ? models : models.slice(0, limit);
}

async function waitForTask(
	context: IExecuteFunctions,
	taskId: string,
	pollIntervalSeconds: number,
	timeoutSeconds: number,
): Promise<IDataObject> {
	const startedAt = Date.now();
	while (true) {
		const response = await requestWithRetry(
			context,
			'GET',
			`/api/generate/status/${encodeURIComponent(taskId)}`,
		);
		const task = unwrapData(response);
		const status = taskStatus(task);
		if (status === 'finished') return task;
		if (status === 'failed') {
			throw new NodeOperationError(
				context.getNode(),
				String(task.error_message || `PoYo task ${taskId} failed`),
			);
		}
		if (!isWaitingStatus(status)) {
			throw new NodeOperationError(
				context.getNode(),
				`Unexpected PoYo task status: ${status || '(empty)'}`,
			);
		}
		if (Date.now() - startedAt >= timeoutSeconds * 1000) {
			throw new NodeOperationError(context.getNode(), `Timed out waiting for PoYo task ${taskId}`);
		}
		await sleep(pollIntervalSeconds * 1000);
	}
}

function multipartFileBody(options: {
	buffer: Buffer;
	fileName: string;
	mimeType: string;
}): { body: Buffer; contentType: string } {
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

function modelMatchesMode(model: IDataObject, mode: string): boolean {
	if (mode === 'generic') return true;
	const searchable = `${String(model.service_type || '')} ${String(model.category || '')}`.toLowerCase();
	if (mode === 'image') return searchable.includes('image') || searchable.includes('img');
	if (mode === 'video') return searchable.includes('video') || searchable.includes('vid');
	if (mode === 'audio') return searchable.includes('audio') || searchable.includes('music');
	return true;
}

function jobProperties() {
	return [
		{
			displayName: 'Operation',
			name: 'operation',
			type: 'options' as const,
			noDataExpression: true,
			displayOptions: { show: { resource: ['jobs'] } },
			options: [
				{ name: 'Get Status', value: 'getStatus', action: 'Get a task status' },
				{ name: 'Run and Wait', value: 'runWait', action: 'Run a model and wait' },
				{ name: 'Submit', value: 'submit', action: 'Submit a model task' },
				{ name: 'Wait Until Done', value: 'wait', action: 'Wait for a task' },
			],
			default: 'runWait',
		},
		{
			displayName: 'Input Mode',
			name: 'inputMode',
			type: 'options' as const,
			displayOptions: { show: { resource: ['jobs'], operation: ['submit', 'runWait'] } },
			options: [
				{ name: 'Generic JSON', value: 'generic' },
				{ name: 'Image', value: 'image' },
				{ name: 'Video', value: 'video' },
				{ name: 'Audio', value: 'audio' },
			],
			default: 'generic',
		},
		{
			displayName: 'Model Name or ID',
			name: 'model',
			type: 'options' as const,
			typeOptions: { loadOptionsMethod: 'getModels' },
			displayOptions: {
				show: {
					resource: ['jobs'],
					operation: ['submit', 'runWait'],
				},
			},
			default: '',
			required: true,
			description: 'Choose from the live catalog or use an expression with a model ID',
		},
		{
			displayName: 'Prompt',
			name: 'prompt',
			type: 'string' as const,
			typeOptions: { rows: 4 },
			displayOptions: {
				show: {
					resource: ['jobs'],
					operation: ['submit', 'runWait'],
					inputMode: ['image', 'video', 'audio'],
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
					inputMode: ['image', 'video', 'audio'],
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
					inputMode: ['image', 'video', 'audio'],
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
			type: 'string' as const,
			displayOptions: { show: { resource: ['jobs'], operation: ['submit'] } },
			default: '',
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
			description: 'Leave empty to generate a unique key for this item execution',
		},
		{
			displayName: 'Poll Interval (Seconds)',
			name: 'pollInterval',
			type: 'number' as const,
			displayOptions: { show: { resource: ['jobs'], operation: ['runWait', 'wait'] } },
			default: 3,
			typeOptions: { minValue: 1, maxValue: 60 },
		},
		{
			displayName: 'Timeout (Seconds)',
			name: 'timeoutSeconds',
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
		version: 1,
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
				options: [{ name: 'Get Balance', value: 'getBalance', action: 'Get account balance' }],
				default: 'getBalance',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['models'] } },
				options: [
					{ name: 'Get', value: 'get', action: 'Get a model schema' },
					{ name: 'List', value: 'list', action: 'List models' },
				],
				default: 'list',
			},
			{
				displayName: 'Model Name or ID',
				name: 'model',
				type: 'options',
				typeOptions: { loadOptionsMethod: 'getModels' },
				displayOptions: { show: { resource: ['models'], operation: ['get'] } },
				default: '',
				required: true,
				description:
					'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
			},
			{
				displayName: 'Category',
				name: 'category',
				type: 'string',
				displayOptions: { show: { resource: ['models'], operation: ['list'] } },
				default: '',
			},
			{
				displayName: 'Search Query',
				name: 'query',
				type: 'string',
				displayOptions: { show: { resource: ['models'], operation: ['list'] } },
				default: '',
			},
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
					{ name: 'Download', value: 'download', action: 'Download a file' },
					{ name: 'Upload Binary', value: 'upload', action: 'Upload a binary file' },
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
				name: 'fileUrl',
				type: 'string',
				displayOptions: { show: { resource: ['files'], operation: ['download'] } },
				default: '',
				required: true,
				description:
					'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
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
					{ name: 'Create Completion', value: 'create', action: 'Create a chat completion' },
				],
				default: 'create',
			},
			{
				displayName: 'Model Name or ID',
				name: 'model',
				type: 'options',
				typeOptions: { loadOptionsMethod: 'getModels' },
				displayOptions: { show: { resource: ['chat'] } },
				default: '',
				required: true,
				description:
					'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
			},
			{
				displayName: 'Protocol',
				name: 'protocol',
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
			{
				displayName: 'Request JSON',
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
					{ name: 'Verify Signature', value: 'verify', action: 'Verify a webhook signature' },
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
				type: 'number',
				displayOptions: { show: { resource: ['webhook'] } },
				default: 300,
				typeOptions: { minValue: 1, maxValue: 3600 },
			},
		],
	};

	methods = {
		loadOptions: {
			async getModels(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				let inputMode = 'generic';
				try {
					inputMode = String(this.getCurrentNodeParameter('inputMode') || 'generic');
				} catch {
					// The parameter is absent for Model and Chat resources.
				}
				const models = await getCatalogModels(this, true, 1000);
				return models
					.filter((model) => modelMatchesMode(model, inputMode))
					.map((model) => ({
						name: `${String(model.title || model.model_id)} (${String(model.model_id)})`,
						value: String(model.model_id),
						description: String(model.description || ''),
					}));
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

				if (resource === 'account') {
					const data = unwrapData(await requestWithRetry(this, 'GET', '/api/user/balance'));
					returnData.push({ json: data, pairedItem: { item: itemIndex } });
					continue;
				}

				if (resource === 'models') {
					if (operation === 'get') {
						const model = this.getNodeParameter('model', itemIndex) as string;
						const data = unwrapData(
							await requestWithRetry(
								this,
								'GET',
								`/v1/catalog/models/${encodeModelPath(model)}`,
							),
						);
						returnData.push({ json: data, pairedItem: { item: itemIndex } });
					} else {
						const returnAll = this.getNodeParameter('returnAll', itemIndex) as boolean;
						const limit = returnAll
							? 1000
							: (this.getNodeParameter('limit', itemIndex) as number);
						const query = this.getNodeParameter('query', itemIndex, '') as string;
						const category = this.getNodeParameter('category', itemIndex, '') as string;
						const models = await getCatalogModels(this, returnAll, limit, query, category);
						for (const model of models) {
							returnData.push({ json: model, pairedItem: { item: itemIndex } });
						}
					}
					continue;
				}

				if (resource === 'jobs') {
					if (operation === 'getStatus' || operation === 'wait') {
						const taskId = this.getNodeParameter('taskId', itemIndex) as string;
						const task =
							operation === 'wait'
								? await waitForTask(
										this,
										taskId,
										this.getNodeParameter('pollInterval', itemIndex) as number,
										this.getNodeParameter('timeoutSeconds', itemIndex) as number,
									)
								: unwrapData(
										await requestWithRetry(
											this,
											'GET',
											`/api/generate/status/${encodeURIComponent(taskId)}`,
										),
									);
						returnData.push({ json: task, pairedItem: { item: itemIndex } });
						continue;
					}

					const mode = this.getNodeParameter('inputMode', itemIndex) as string;
					const model = this.getNodeParameter('model', itemIndex) as string;
					const input = buildGenerateInput({
						inputJson: this.getNodeParameter('inputJson', itemIndex) as string,
						mode,
						prompt: this.getNodeParameter('prompt', itemIndex, '') as string,
						mediaField: this.getNodeParameter('mediaField', itemIndex, '') as string,
						mediaUrls: this.getNodeParameter('mediaUrls', itemIndex, '') as string,
					});
					const body: IDataObject = { model, input };
					if (operation === 'submit') {
						const callbackUrl = this.getNodeParameter('callbackUrl', itemIndex, '') as string;
						if (callbackUrl) body.callback_url = callbackUrl;
					}
					const configuredKey = this.getNodeParameter('idempotencyKey', itemIndex, '') as string;
					const idempotencyKey = configuredKey || randomUUID();
					const submitted = unwrapData(
						await requestWithRetry(this, 'POST', '/api/generate/submit', {
							body,
							headers: { 'Idempotency-Key': idempotencyKey },
						}),
					);
					if (operation === 'runWait') {
						const taskId = String(submitted.task_id || '');
						if (!taskId) {
							throw new NodeOperationError(
								this.getNode(),
								'PoYo submit response did not include task_id',
							);
						}
						const completed = await waitForTask(
							this,
							taskId,
							this.getNodeParameter('pollInterval', itemIndex) as number,
							this.getNodeParameter('timeoutSeconds', itemIndex) as number,
						);
						returnData.push({ json: completed, pairedItem: { item: itemIndex } });
					} else {
						returnData.push({ json: submitted, pairedItem: { item: itemIndex } });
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
						const outputField = this.getNodeParameter(
							'outputBinaryProperty',
							itemIndex,
						) as string;
						const fileName = this.getNodeParameter('fileName', itemIndex) as string;
						const buffer = await downloadPublicFile(this, fileUrl);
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
					const model = this.getNodeParameter('model', itemIndex) as string;
					const protocol = this.getNodeParameter('protocol', itemIndex) as string;
					const body = parseJsonObject(
						this.getNodeParameter('chatInputJson', itemIndex) as string,
						'Request JSON',
					);
					body.model = model;
					body.stream = false;
					const paths: Record<string, string> = {
						'openai-chat': '/v1/chat/completions',
						'openai-responses': '/v1/responses',
						anthropic: '/v1/messages',
						gemini: `/v1beta/models/${encodeURIComponent(model)}:generateContent`,
					};
					const data = await requestWithRetry(this, 'POST', paths[protocol], {
						body,
						headers: { 'Idempotency-Key': randomUUID() },
					});
					returnData.push({ json: data as IDataObject, pairedItem: { item: itemIndex } });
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
				throw new NodeOperationError(this.getNode(), error as Error, { itemIndex });
			}
		}

		return [returnData];
	}
}
