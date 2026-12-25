import type { IDataObject } from 'n8n-workflow';
import { validateUrl } from './GenericFunctions';

// Routing exceptions from the PoYo music-series and chat-series overviews, 2026-12-25.
// Unknown IDs remain usable as the live catalog grows.
export const sunoModels = new Set([
	'generate-music',
	'generate-midi',
	'generate-mashup',
	'generate-sounds',
	'extend-music',
	'upload-and-cover-audio',
	'upload-and-extend-audio',
	'add-instrumental',
	'add-vocals',
	'get-timestamped-lyrics',
	'boost-music-style',
	'generate-music-cover',
	'replace-section',
	'generate-persona',
	'generate-lyrics',
	'convert-to-wav',
	'separate-vocals',
	'stem-split',
	'upload-and-separate-vocals',
	'suno-voice-validate',
	'suno-voice-generate',
	'suno-voice-regenerate',
	'suno-voice-check',
	'create-music-video',
]);

const chatProtocols = new Map<string, string[]>([
	['gpt-6.3-astra', ['openai-chat', 'openai-responses']],
	['gpt-6.2-astra', ['openai-chat', 'openai-responses']],
	['gpt-6.2-sol', ['openai-chat', 'openai-responses']],
	['gpt-6.1-sol', ['openai-chat', 'openai-responses']],
	['gpt-6.1-terra', ['openai-chat', 'openai-responses']],
	['gpt-6-astra', ['openai-chat', 'openai-responses']],
	['gpt-6-sol', ['openai-chat', 'openai-responses']],
	['gpt-6-luna', ['openai-chat', 'openai-responses']],
	['gpt-5-6-sol', ['openai-responses']],
	['gpt-5-6-terra', ['openai-responses']],
	['gpt-5-6-luna', ['openai-responses']],
	['gpt-5.5', ['openai-chat', 'openai-responses']],
	['gpt-5.4', ['openai-chat', 'openai-responses']],
	['claude-opus-5-6', ['openai-chat', 'anthropic']],
	['claude-sonnet-5-6', ['openai-chat', 'anthropic']],
	['claude-opus-5-5', ['openai-chat', 'anthropic']],
	['claude-sonnet-5-5', ['openai-chat', 'anthropic']],
	['claude-haiku-5-5', ['openai-chat', 'anthropic']],
	['claude-fable-5-2', ['openai-chat', 'anthropic']],
	['claude-fable-5-1', ['openai-chat', 'anthropic']],
	['claude-opus-5', ['openai-chat', 'anthropic']],
	['claude-sonnet-5', ['openai-chat', 'anthropic']],
	['claude-opus-4-8', ['openai-chat', 'anthropic']],
	['claude-opus-4-7', ['openai-chat', 'anthropic']],
	['claude-opus-4-6', ['openai-chat', 'anthropic']],
	['claude-sonnet-4-6', ['openai-chat', 'anthropic']],
	['claude-opus-4-5-20251101', ['openai-chat', 'anthropic']],
	['claude-sonnet-4-5-20250929', ['openai-chat', 'anthropic']],
	['claude-haiku-4-5-20251001', ['openai-chat', 'anthropic']],
	['gemini-helium', ['openai-chat', 'gemini']],
	['gemini-4-neon', ['openai-chat', 'gemini']],
	['gemini-4-argon', ['openai-chat', 'gemini']],
	['gemini-4-carbon', ['openai-chat', 'gemini']],
	['gemini-3.8-flash', ['openai-chat', 'gemini']],
	['gemini-3.7-flash', ['openai-chat', 'gemini']],
	['gemini-3.5-flash', ['openai-chat', 'gemini']],
	['gemini-3.1-pro-preview', ['openai-chat', 'gemini']],
	['gemini-3-pro-preview', ['openai-chat', 'gemini']],
	['gemini-3-flash-preview', ['openai-chat', 'gemini']],
	['deepseek-v4.1-flash-1214', ['openai-chat', 'anthropic']],
	['deepseek-flash', ['openai-chat', 'openai-responses']],
	['deepseek-v4-pro', ['openai-chat']],
	['deepseek-v4-flash', ['openai-chat']],
	['grok-4.7', ['openai-chat']],
	['grok-4.6', ['openai-chat', 'openai-responses']],
	['kimi-k3', ['openai-chat']],
]);

const protocolNames: Record<string, string> = {
	'openai-chat': 'OpenAI Chat',
	'openai-responses': 'OpenAI Responses',
	anthropic: 'Anthropic',
	gemini: 'Gemini',
};

export function matchesModel(model: IDataObject, resource: string, mode: string): boolean {
	const id = String(model.model_id);
	const category = String(model.category || '').toLowerCase();
	const chat = model.service_type === 'chat' || category === 'chat' || chatProtocols.has(id);
	if (resource === 'chat') {
		if (!chat) return false;
		const protocols = chatProtocols.get(id) ?? model.supported_protocols;
		return (
			!Array.isArray(protocols) ||
			!protocols.some((p) => Object.hasOwn(protocolNames, String(p))) ||
			protocols.includes(mode)
		);
	}
	if (resource !== 'jobs') return true;
	if (chat) return false;
	switch (mode) {
		case 'image':
			return /image|img/.test(category);
		case 'video':
			return /video|vid/.test(category);
		case 'audio':
			return /audio|music|voice|speech/.test(category) || sunoModels.has(id);
		case '3d':
			return /3d|d3/.test(category);
		case 'tools':
			return /tool|moderation/.test(category);
		default:
			return true;
	}
}

export function getModelId(value: unknown, resource: string): string {
	const id = typeof value === 'string' ? value : (value as IDataObject)?.value;
	if (
		typeof id !== 'string' ||
		!id.trim() ||
		id.split('/').some((s) => !s.trim() || ['.', '..'].includes(s.trim()))
	) {
		throw new Error('Choose a model from the list or enter a valid model ID');
	}
	const model = id.trim();
	if (resource === 'jobs' && chatProtocols.has(model))
		throw new Error("Choose the 'Chat' resource for this model");
	return model;
}

export function buildChatRequest(model: string, protocol: string, input: IDataObject) {
	const supported = chatProtocols.get(model);
	if (supported && !supported.includes(protocol)) {
		throw new Error(
			`For ${model}, set 'Protocol' to ${supported.map((p) => protocolNames[p]).join(' or ')}`,
		);
	}
	const body = { ...input };
	if (protocol === 'gemini') {
		if (!Array.isArray(body.contents) || !body.contents.length)
			throw new Error("Add a nonempty 'contents' array to 'Request JSON' for Gemini");
		delete body.model;
		delete body.stream;
		return { path: `/v1beta/models/${encodeURIComponent(model)}:generateContent`, body };
	}
	const paths: Record<string, string> = {
		'openai-chat': '/v1/chat/completions',
		'openai-responses': '/v1/responses',
		anthropic: '/v1/messages',
	};
	if (!Object.hasOwn(paths, protocol)) throw new Error("Choose a supported 'Protocol'");
	if (protocol === 'openai-responses') {
		if (typeof body.input !== 'string' && !Array.isArray(body.input))
			throw new Error("Set 'input' to a string or array in 'Request JSON' for Responses");
	} else if (!Array.isArray(body.messages) || !body.messages.length) {
		throw new Error("Add a nonempty 'messages' array to 'Request JSON'");
	}
	return { path: paths[protocol], body: { ...body, model, stream: false } };
}

// Validate common mode-dependent requirements before a billable request. Leave
// provider-specific optional fields intact, including future catalog additions.
export function validateInput(model: string, input: IDataObject): void {
	const prompt = typeof input.prompt === 'string' && input.prompt.trim();
	const images = Array.isArray(input.image_urls) ? input.image_urls : [];
	const video = ['seedance-2.6', 'seedance-2.6-flash'].includes(model);
	if (
		(video || ['gpt-image-2', 'gpt-image-2-edit', 'meshy-7.5-text-to-3d'].includes(model)) &&
		!prompt
	) {
		throw new Error(`Set 'prompt' in 'Input JSON' or fill in 'Prompt' for ${model}`);
	}
	if (
		video &&
		(!Number.isInteger(input.duration) || Number(input.duration) < 4 || Number(input.duration) > 30)
	) {
		throw new Error(`Set 'duration' in 'Input JSON' to a whole number from 4 to 30 for ${model}`);
	}
	if (model === 'gpt-image-2-edit' && !images.length)
		throw new Error("Add a reference image to 'image_urls' for GPT Image 2 Edit");
	if (model === 'meshy-7.5-image-to-3d' && images.length !== 1)
		throw new Error("Provide one image in 'image_urls' for Meshy 7.5 Image to 3D");
	if (model === 'meshy-7.5-multi-image-to-3d' && (!images.length || images.length > 4))
		throw new Error("Provide one to four images in 'image_urls' for Meshy 7.5 Multi-Image to 3D");
	if (model === 'elevenlabs-scribe-v2') validateUrl(String(input.audio_url ?? ''), 'audio_url');
	if (
		model === 'omni-moderation-latest' &&
		((!prompt && !images.length) ||
			images.length > 1 ||
			images.some((url) => typeof url !== 'string' || !url.startsWith('https://')))
	) {
		throw new Error("Provide 'prompt' or one HTTPS image in 'image_urls' for Omni Moderation");
	}
}
