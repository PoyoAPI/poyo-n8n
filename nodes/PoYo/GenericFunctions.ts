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

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

export function parseJsonObject(value: string | IDataObject, label = 'JSON'): IDataObject {
	let parsed: unknown = value;
	if (typeof value === 'string') {
		if (!value.trim()) return {};
		parsed = parseJson(value);
	}
	if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
		throw new Error(`${label} must be a JSON object`);
	}
	return { ...(parsed as IDataObject) };
}

export function parseMediaUrls(value: string): string[] {
	const trimmed = value.trim();
	if (!trimmed) return [];
	if (trimmed.startsWith('[')) {
		const parsed = parseJson(trimmed);
		if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
			throw new Error("Enter a JSON array of URL strings in 'Media URLs'");
		}
		return parsed.map((item) => item.trim()).filter(Boolean);
	}
	return trimmed
		.split(/[\n,]/)
		.map((item) => item.trim())
		.filter(Boolean);
}

export function validateUrl(value: string, label: string): string {
	if (!URL.canParse(value)) {
		throw new Error(`Enter an HTTP or HTTPS URL in '${label}'`);
	}
	const url = new URL(value);
	if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
		throw new Error(`Use an HTTP or HTTPS URL without credentials in '${label}'`);
	}
	return value.trim();
}

export function buildGenerateInput(options: {
	inputJson: string | IDataObject;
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
	if (urls.length > 0) {
		if (
			!mediaField ||
			!/^[a-z][a-z0-9_]*$/i.test(mediaField) ||
			['constructor', 'prototype'].includes(mediaField)
		) {
			throw new Error("Set 'Media Input Field' to the field name shown in the model schema");
		}
		urls.forEach((url) => validateUrl(url, 'Media URLs'));
		if (mediaField.endsWith('_url') && urls.length > 1)
			throw new Error(`Use one URL for '${mediaField}' or choose an array field`);
		input[mediaField] = mediaField.endsWith('_urls') || urls.length > 1 ? urls : urls[0];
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
	if (
		!Number.isSafeInteger(timestampNumber) ||
		!Number.isFinite(maxAgeSeconds) ||
		maxAgeSeconds < 1 ||
		maxAgeSeconds > 3600
	)
		return false;
	const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
	if (Math.abs(nowSeconds - timestampNumber) > maxAgeSeconds) return false;

	const supplied = options.signature.replace(/^sha256=/i, '').trim();
	const expected = createHmac('sha256', secret).update(`${taskId}.${timestamp}`).digest('base64');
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
	const result: unknown = await this.helpers.httpRequestWithAuthentication.call(
		this,
		'poYoApi',
		requestOptions,
	);

	if (!result || typeof result !== 'object' || Array.isArray(result))
		throw new Error('PoYo returned an invalid response. Check the API base URL');
	const payload = result as IDataObject;
	// Native chat responses have no PoYo envelope.
	if (path.startsWith('/api/') || path.startsWith('/v1/catalog/')) {
		if (payload.code !== undefined && Number(payload.code) !== 200) {
			const detail = payload.error as IDataObject | undefined;
			throw Object.assign(
				new Error(String(detail?.message || payload.message || 'PoYo rejected the request')),
				{ statusCode: Number(payload.code) },
			);
		}
		if (
			path.startsWith('/api/') &&
			(!payload.data || typeof payload.data !== 'object' || Array.isArray(payload.data))
		) {
			throw new Error('PoYo returned no data. Check the response before retrying');
		}
	}
	return payload;
}

export function encodeModelPath(model: string): string {
	return encodeURIComponent(model);
}
