import { createHmac, timingSafeEqual } from 'node:crypto';
import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
} from 'n8n-workflow';

type PoYoRequestContext = IExecuteFunctions | ILoadOptionsFunctions;

export const WAITING_STATUSES = new Set(['not_started', 'running']);
export const TERMINAL_STATUSES = new Set(['finished', 'failed']);

export function parseJsonObject(value: string, label = 'JSON'): IDataObject {
	if (!value.trim()) return {};
	const parsed: unknown = JSON.parse(value);
	if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
		throw new Error(`${label} must be a JSON object`);
	}
	return parsed as IDataObject;
}

export function parseMediaUrls(value: string): string[] {
	const trimmed = value.trim();
	if (!trimmed) return [];
	if (trimmed.startsWith('[')) {
		const parsed: unknown = JSON.parse(trimmed);
		if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
			throw new Error('Media URLs JSON must be an array of strings');
		}
		return parsed.map((item) => item.trim()).filter(Boolean);
	}
	return trimmed
		.split(/[\n,]/)
		.map((item) => item.trim())
		.filter(Boolean);
}

export function buildGenerateInput(options: {
	inputJson: string;
	mode: string;
	prompt?: string;
	mediaField?: string;
	mediaUrls?: string;
}): IDataObject {
	const input = parseJsonObject(options.inputJson || '{}', 'Input JSON');
	if (options.mode === 'generic') return input;

	if (options.prompt?.trim()) input.prompt = options.prompt.trim();
	const urls = parseMediaUrls(options.mediaUrls || '');
	const mediaField = options.mediaField?.trim();
	if (mediaField && urls.length > 0) {
		input[mediaField] = mediaField.endsWith('_urls') ? urls : urls.length === 1 ? urls[0] : urls;
	}
	return input;
}

export function unwrapData(response: unknown): IDataObject {
	if (!response || typeof response !== 'object' || Array.isArray(response)) return {};
	const payload = response as IDataObject;
	const data = payload.data;
	if (data && typeof data === 'object' && !Array.isArray(data)) return data as IDataObject;
	return payload;
}

export function taskStatus(task: IDataObject): string {
	return String(task.status || '');
}

export function isWaitingStatus(status: string): boolean {
	return WAITING_STATUSES.has(status);
}

export function isTerminalStatus(status: string): boolean {
	return TERMINAL_STATUSES.has(status);
}

export function verifyWebhookSignature(options: {
	secret: string;
	taskId: string;
	timestamp: string;
	signature: string;
	maxAgeSeconds: number;
	nowSeconds?: number;
}): boolean {
	const { secret, taskId, timestamp, maxAgeSeconds } = options;
	if (!secret || !taskId || !timestamp || !options.signature) return false;
	const timestampNumber = Number(timestamp);
	if (!Number.isFinite(timestampNumber)) return false;
	const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
	if (Math.abs(nowSeconds - timestampNumber) > maxAgeSeconds) return false;

	const supplied = options.signature.replace(/^sha256=/i, '').trim();
	const expected = createHmac('sha256', secret)
		.update(`${taskId}.${timestamp}`)
		.digest('base64');
	const expectedBuffer = Buffer.from(expected);
	const suppliedBuffer = Buffer.from(supplied);
	return (
		expectedBuffer.length === suppliedBuffer.length &&
		timingSafeEqual(expectedBuffer, suppliedBuffer)
	);
}

function baseUrl(value: unknown): string {
	return String(value || 'https://api.poyo.ai').replace(/\/+$/, '');
}

export async function poYoApiRequest(
	this: PoYoRequestContext,
	method: IHttpRequestMethods,
	path: string,
	options: Partial<IHttpRequestOptions> = {},
): Promise<unknown> {
	const credentials = await this.getCredentials('poYoApi');
	const requestOptions: IHttpRequestOptions = {
		method,
		url: `${baseUrl(credentials.baseUrl)}${path}`,
		json: true,
		...options,
	};
	return await this.helpers.httpRequestWithAuthentication.call(
		this,
		'poYoApi',
		requestOptions,
	);
}

export function encodeModelPath(model: string): string {
	return model
		.split('/')
		.map((segment) => encodeURIComponent(segment))
		.join('/');
}
