import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeHelpers, NodeApiError, NodeOperationError } from 'n8n-workflow';
import type {
	IDataObject,
	IExecuteFunctions,
	ILoadOptionsFunctions,
	INodeParameters,
} from 'n8n-workflow';
import { PoYo } from '../nodes/PoYo/PoYo.node';
import { PoYoApi } from '../credentials/PoYoApi.credentials';
import { matchesModel } from '../nodes/PoYo/Models';

const node = new PoYo();
const job = {
	resource: 'jobs',
	operation: 'submit',
	model: 'gpt-image-2',
	inputMode: 'generic',
	inputJson: { prompt: 'A cup', size: '1:1' },
	timeoutSeconds: 30,
	pollInterval: 3,
};
const submitted = { code: 200, data: { task_id: 'abc', status: 'not_started' } };
const finished = {
	code: 200,
	data: { task_id: 'abc', status: 'finished', files: [], output: { text: 'hello' } },
};

function mock(parameters: IDataObject, tool = false, keepGoing = false) {
	const request = vi.fn();
	const context = {
		helpers: { httpRequestWithAuthentication: request },
		getCredentials: async () => ({ baseUrl: 'https://example.invalid/', webhookSecret: 'fake' }),
		getNode: () => ({ name: 'PoYo', type: 'n8n-nodes-poyo.poYo', typeVersion: 1.1, parameters }),
		getInputData: () => (keepGoing ? [{ json: { i: 1 } }, { json: { i: 2 } }] : [{ json: {} }]),
		getNodeParameter: (key: string, _index: number, fallback: unknown) =>
			parameters[key] ?? fallback,
		getCurrentNodeParameter: (key: string) => parameters[key],
		isToolExecution: () => tool,
		continueOnFail: () => keepGoing,
	};
	return {
		request,
		run: () => node.execute.call(context as unknown as IExecuteFunctions),
		search: () =>
			node.methods.listSearch.searchModels.call(
				context as unknown as ILoadOptionsFunctions,
				'query',
			),
	};
}

afterEach(() => {
	vi.useRealTimers();
});

describe('Parameter visibility and catalog', () => {
	function visible(values: INodeParameters, typeVersion = 1.1, tool = false) {
		return NodeHelpers.getNodeParameters(
			node.description.properties,
			values,
			true,
			false,
			{ typeVersion },
			{ ...node.description, name: tool ? 'poYoTool' : 'poYo' },
		);
	}
	it('keeps the v1 ID and filter fields and offers list and ID on new nodes', () => {
		expect(visible({ resource: 'jobs', model: 'gpt-image-2' }, 1)?.model).toBe('gpt-image-2');
		expect(visible({ resource: 'models', query: 'cat' }, 1)?.query).toBe('cat');
		expect(visible({ resource: 'models' })?.filters).toEqual({});
		expect(visible({ resource: 'jobs' })?.model).toMatchObject({ __rl: true, mode: 'list' });
		expect(visible({ resource: 'chat' })).toMatchObject({
			protocol: 'openai-chat',
			simplify: false,
		});
		expect(visible({ resource: 'jobs', operation: 'wait' })?.model).toBeUndefined();
		expect(visible({ resource: 'jobs', operation: 'wait' })?.resultEndpoint).toBe('standard');
		expect(visible({ resource: 'chat', output: 'selected' }, 1.1, true)).toMatchObject({
			fields: [],
		});
		expect(visible({ resource: 'chat' }, 1.1, true)?.simplify).toBeUndefined();
	});
	it('masks both secrets and tests balance with GET', () => {
		const c = new PoYoApi();
		for (const name of ['apiKey', 'webhookSecret'])
			expect(c.properties.find((p) => p.name === name)?.typeOptions?.password).toBe(true);
		expect(c.test.request).toMatchObject({ method: 'GET', url: '/api/user/balance' });
	});
	it('follows cursors, filters chat protocols and forwards search terms', async () => {
		const { request, search } = mock({ resource: 'chat', protocol: 'openai-responses' });
		request
			.mockResolvedValueOnce({
				data: {
					items: [{ model_id: 'gpt-image-2', service_type: 'generate' }],
					next_cursor: 'next',
				},
			})
			.mockResolvedValueOnce({
				data: {
					items: [
						{ model_id: 'gpt-5-6-sol' },
						{ model_id: 'gemini-4-neon' },
						{ model_id: 'new', service_type: 'chat', supported_protocols: ['gemini'] },
					],
				},
			});
		expect((await search()).results.map((m) => m.value)).toEqual(['gpt-5-6-sol']);
		expect(request.mock.calls[1][1].qs).toMatchObject({ cursor: 'next', q: 'query' });
	});
	it('stops repeated cursors and preserves filters', async () => {
		const { request, run } = mock({
			resource: 'models',
			operation: 'list',
			returnAll: true,
			filters: { category: 'video', query: 'seedance' },
		});
		request.mockResolvedValue({ data: { items: [], next_cursor: 'same' } });
		await expect(run()).rejects.toThrow(/repeated/);
		expect(request.mock.calls[0][1].qs).toMatchObject({ category: 'video', q: 'seedance' });
	});
	it('escapes namespaced model IDs and keeps schema fields', async () => {
		const { request, run } = mock({
			resource: 'models',
			operation: 'get',
			model: { mode: 'id', value: 'poyo-ai/image-translator' },
		});
		request.mockResolvedValue({ data: { input_schema: { required: ['image_url'] } } });
		expect((await run())[0][0].json.input_schema).toBeDefined();
		expect(request.mock.calls[0][1].url).toMatch(/poyo-ai%2Fimage-translator$/);
	});
	it.each([
		['d3', '3d'],
		['tools', 'tools'],
		['audio', 'audio'],
		['image', 'image'],
		['video', 'video'],
	])('includes %s in %s', (category, mode) => {
		expect(matchesModel({ category, model_id: 'future' }, 'jobs', mode)).toBe(true);
		expect(matchesModel({ category: 'chat', model_id: 'future' }, 'jobs', 'generic')).toBe(false);
	});
});

describe('Requests and responses', () => {
	it('keeps nested input, callback and one-element media arrays', async () => {
		const { run, request } = mock({
			...job,
			model: 'seedance-2.6',
			inputMode: 'video',
			prompt: 'A lake',
			mediaField: 'image_urls',
			mediaUrls: 'https://example.org/frame.png',
			inputJson: { duration: 5, generate_audio: false },
			callbackUrl: 'https://example.org/hook',
		});
		request.mockResolvedValue(submitted);
		expect((await run())[0][0].json).toEqual(submitted.data);
		expect(request.mock.calls[0][1]).toMatchObject({
			method: 'POST',
			url: 'https://example.invalid/api/generate/submit',
			body: {
				model: 'seedance-2.6',
				input: {
					prompt: 'A lake',
					image_urls: ['https://example.org/frame.png'],
					duration: 5,
					generate_audio: false,
				},
				callback_url: 'https://example.org/hook',
			},
		});
	});
	it.each([
		{ inputJson: '{' },
		{ inputJson: '[]' },
		{ callbackUrl: 'ftp://example.org' },
		{ model: 'gpt-5-6-sol' },
		{ inputMode: 'audio', mediaField: 'audio_url', mediaUrls: 'https://a.test,https://b.test' },
	])('rejects invalid input before sending %j', async (params) => {
		const { run, request } = mock({ ...job, ...params });
		await expect(run()).rejects.toBeInstanceOf(NodeOperationError);
		expect(request).not.toHaveBeenCalled();
	});
	it('uses music detail for Suno, keeping voice fields', async () => {
		const { run, request } = mock({ ...job, operation: 'runWait', model: 'suno-voice-check' });
		request.mockResolvedValueOnce(submitted).mockResolvedValueOnce({
			code: 200,
			data: { status: 'finished', files: [{ is_available: true }] },
		});
		expect((await run())[0][0].json.files).toEqual([{ is_available: true }]);
		expect(request.mock.calls[1][1]).toMatchObject({
			url: 'https://example.invalid/api/generate/detail/music',
			qs: { task_id: 'abc' },
		});
	});
	it('supports standalone music detail and failed status inspection', async () => {
		const { run, request } = mock({
			resource: 'jobs',
			operation: 'getStatus',
			resultEndpoint: 'music',
			taskId: 'previous',
		});
		request.mockResolvedValue({
			code: 200,
			data: { status: 'failed', error_message: 'Unsupported file' },
		});
		expect((await run())[0][0].json.status).toBe('failed');
		expect(request.mock.calls[0][1].qs.task_id).toBe('previous');
	});
	it('polls through running and preserves structured results', async () => {
		vi.useFakeTimers();
		const { run, request } = mock({ ...job, operation: 'runWait' });
		request
			.mockResolvedValueOnce(submitted)
			.mockResolvedValueOnce({ code: 200, data: { status: 'running' } })
			.mockResolvedValueOnce(finished);
		const pending = run();
		await vi.advanceTimersByTimeAsync(3000);
		expect((await pending)[0][0].json).toEqual(finished.data);
		expect(request.mock.calls[2][1]).toMatchObject({
			url: 'https://example.invalid/api/generate/status/abc',
			timeout: 27000,
		});
	});
	it.each([
		['failed', 'Rejected input'],
		['other', 'Unexpected'],
	])('stops polling on %s', async (status, message) => {
		const { run, request } = mock({ ...job, operation: 'wait', taskId: 'abc' });
		request.mockResolvedValue({ data: { status, error_message: 'Rejected input' } });
		await expect(run()).rejects.toThrow(message);
		expect(request).toHaveBeenCalledTimes(1);
	});
	it('never polls past the deadline', async () => {
		vi.useFakeTimers();
		const { run, request } = mock({
			...job,
			operation: 'wait',
			taskId: 'abc',
			timeoutSeconds: 1,
			pollInterval: 60,
		});
		request.mockResolvedValue(submitted);
		const pending = expect(run()).rejects.toThrow('Timed out');
		await vi.advanceTimersByTimeAsync(1000);
		await pending;
		expect(request).toHaveBeenCalledTimes(1);
	});
	it.each([400, 401, 402, 403, 429, 500])(
		'detects business code %i even on HTTP success and never replays submit',
		async (code) => {
			const { run, request } = mock(job);
			request.mockResolvedValue({ code, error: { message: 'Rejected input' } });
			await expect(run()).rejects.toMatchObject({
				httpCode: String(code),
				message: 'Rejected input',
				description: expect.any(String),
				context: { itemIndex: 0 },
			});
			expect(request).toHaveBeenCalledTimes(1);
		},
	);
	it('keeps transport failures distinct and avoids replaying a lost submit', async () => {
		const { run, request } = mock(job);
		request.mockRejectedValue({ response: { status: 503 } });
		await expect(run()).rejects.toBeInstanceOf(NodeApiError);
		expect(request).toHaveBeenCalledTimes(1);
	});
	it('retries throttled reads only', async () => {
		vi.useFakeTimers();
		const { run, request } = mock({ resource: 'account' });
		request
			.mockRejectedValueOnce({ response: { status: 429 } })
			.mockResolvedValue({ code: 200, data: { balance: 9 } });
		const pending = run();
		await vi.advanceTimersByTimeAsync(1000);
		expect((await pending)[0][0].json.balance).toBe(9);
		expect(request).toHaveBeenCalledTimes(2);
	});
	it('keeps item links on continue-on-fail and rejects missing task IDs', async () => {
		const { run, request } = mock(job, false, true);
		request.mockResolvedValueOnce({ code: 200, data: {} }).mockResolvedValueOnce(submitted);
		expect((await run())[0]).toMatchObject([
			{ json: { i: 1, error: expect.stringContaining('no task ID') }, pairedItem: { item: 0 } },
			{ json: submitted.data, pairedItem: { item: 1 } },
		]);
	});
	it('rejects invalid webhook signatures locally', async () => {
		const { run, request } = mock({
			resource: 'webhook',
			webhookTaskId: 'abc',
			webhookTimestamp: String(Math.floor(Date.now() / 1000)),
			webhookSignature: 'invalid',
			maxAgeSeconds: 300,
		});
		await expect(run()).rejects.toThrow(/signature/);
		expect(request).not.toHaveBeenCalled();
	});
});

describe('Chat', () => {
	it.each([
		[
			'gpt-6.3-astra',
			'openai-chat',
			'/v1/chat/completions',
			{ messages: [{ role: 'user', content: 'Hi' }] },
		],
		['gpt-5-6-sol', 'openai-responses', '/v1/responses', { input: 'Hi' }],
		[
			'claude-opus-5-6',
			'anthropic',
			'/v1/messages',
			{ messages: [{ role: 'user', content: 'Hi' }], max_tokens: 50 },
		],
		[
			'gemini-4-neon',
			'gemini',
			'/v1beta/models/gemini-4-neon:generateContent',
			{ contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] },
		],
	] as const)('sends %s in native format', async (model, protocol, path, input) => {
		const { run, request } = mock({
			resource: 'chat',
			model,
			protocol,
			chatInputJson: JSON.stringify(input),
		});
		request.mockResolvedValue({ id: 'a', choices: [] });
		expect((await run())[0][0].json).toEqual({ id: 'a', choices: [] });
		expect(request.mock.calls[0][1].url).toBe('https://example.invalid' + path);
		expect(request.mock.calls[0][1].body).toEqual(
			protocol === 'gemini' ? input : { ...input, model, stream: false },
		);
	});
	it.each(['openai-chat', 'openai-responses'])(
		'catches incompatible protocol or payload for Responses-only models (%s)',
		async (protocol) => {
			const { run, request } = mock({
				resource: 'chat',
				model: 'gpt-5-6-sol',
				protocol,
				chatInputJson: '{"messages":[]}',
			});
			await expect(run()).rejects.toThrow(/Responses/);
			expect(request).not.toHaveBeenCalled();
		},
	);
	it('limits simplified output and preserves identifiers for tool selections', async () => {
		const params = {
			resource: 'chat',
			model: 'gpt-5-6-sol',
			protocol: 'openai-responses',
			chatInputJson: '{"input":"Hi"}',
			simplify: true,
			output: 'selected',
			fields: ['output'],
		};
		const payload = {
			...Object.fromEntries(Array.from({ length: 20 }, (_, i) => ['extra' + i, i])),
			id: 'a',
			output: ['result'],
		};
		for (const tool of [true, false]) {
			const { run, request } = mock(params, tool);
			request.mockResolvedValue(payload);
			const data = (await run())[0][0].json;
			if (tool) expect(data).toEqual({ id: 'a', output: ['result'] });
			else expect(Object.keys(data)).toHaveLength(10);
		}
	});
});

describe('Model-specific input checks', () => {
	it.each([
		['gpt-image-2-edit', { prompt: 'Edit' }],
		['seedance-2.6', { prompt: 'Sunrise', duration: 3 }],
		['seedance-2.6-flash', { prompt: 'Sunrise', duration: '10' }],
		['elevenlabs-scribe-v2', { audio_url: 'local-file' }],
		['omni-moderation-latest', { image_urls: ['http://example.org/a.jpg'] }],
		['meshy-7.5-image-to-3d', { image_urls: [] }],
		['meshy-7.5-multi-image-to-3d', { image_urls: Array(5).fill('https://example.org/a.jpg') }],
	] as [string, IDataObject][])('does not submit invalid %s input', async (model, inputJson) => {
		const { request, run } = mock({ ...job, model, inputJson });
		await expect(run()).rejects.toBeInstanceOf(NodeOperationError);
		expect(request).not.toHaveBeenCalled();
	});
	it.each([
		[
			'elevenlabs-scribe-v2',
			{ audio_url: 'https://example.org/a.mp3', diarize: true, keyterms: ['PoYo'] },
		],
		['meshy-7.5-image-to-3d', { image_urls: ['https://example.org/a.jpg'] }],
		['omni-moderation-latest', { prompt: 'A new bicycle' }],
		['future-model', { custom: { items: [1, 2] } }],
	] as [string, IDataObject][])('passes through %s fields', async (model, inputJson) => {
		const { request, run } = mock({ ...job, model, inputJson });
		request.mockResolvedValue(submitted);
		await run();
		expect(request.mock.calls[0][1].body.input).toEqual(inputJson);
	});
});

it('rejects invalid polling expressions before submitting a job', async () => {
	const { request, run } = mock({ ...job, operation: 'runWait', timeoutSeconds: -1 });
	await expect(run()).rejects.toThrow('Timeout');
	expect(request).not.toHaveBeenCalled();
});
