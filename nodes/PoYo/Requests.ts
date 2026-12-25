import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
} from 'n8n-workflow';
import { NodeApiError, NodeOperationError, sleep } from 'n8n-workflow';
import { isWaitingStatus, poYoApiRequest, taskStatus, unwrapData } from './GenericFunctions';

const advice: Record<number, string> = {
	400: 'Check the model, protocol and required fields against the model schema.',
	401: 'Check the API key in the PoYo API credential.',
	402: 'Check the PoYo balance and spending limits.',
	403: 'Check API key permissions and IP restrictions.',
	404: 'Check the model ID or task ID and API base URL.',
	422: 'Check the field names and types in your request.',
	429: 'Wait before sending more requests. Reduce workflow concurrency.',
};

type RequestContext = IExecuteFunctions | ILoadOptionsFunctions;

export async function requestWithRetry(
	context: RequestContext,
	method: IHttpRequestMethods,
	path: string,
	options: Partial<IHttpRequestOptions> = {},
	deadline?: number,
): Promise<unknown> {
	for (let attempt = 0; ; attempt++) {
		const remaining = deadline === undefined ? undefined : deadline - Date.now();
		if (remaining !== undefined && remaining <= 0) throw new Error('Polling timed out');
		try {
			return await poYoApiRequest.call(
				context,
				method,
				path,
				remaining === undefined ? options : { ...options, timeout: remaining },
			);
		} catch (error) {
			const status = Number(
				error?.statusCode || error?.httpCode || error?.response?.status || error?.status || 0,
			);
			const delay = 1000 * 2 ** attempt;
			// A lost submit response can mean the task already exists. Never replay a POST.
			if (
				method === 'GET' &&
				attempt < 2 &&
				[408, 429, 500, 502, 503, 504].includes(status) &&
				(deadline === undefined || Date.now() + delay < deadline)
			) {
				await sleep(delay);
				continue;
			}
			const message = String(
				error?.response?.data?.error?.message ||
					error?.error?.error?.message ||
					error?.message ||
					'PoYo did not return a response',
			);
			const description =
				advice[status] ||
				(method === 'POST'
					? 'Check PoYo history before resubmitting to avoid duplicate charges.'
					: 'Check the API base URL and connection, then try again.');
			throw new NodeApiError(
				context.getNode(),
				{ message },
				{ message, description, httpCode: status ? String(status) : undefined },
			);
		}
	}
}

export async function getCatalogModels(
	context: RequestContext,
	returnAll = true,
	limit = 100,
	query = '',
	category = '',
): Promise<IDataObject[]> {
	const models: IDataObject[] = [];
	const seen = new Set<string>();
	let cursor = '';
	do {
		const qs: IDataObject = {
			limit: returnAll ? 100 : Math.min(100, Math.max(1, limit - models.length)),
		};
		if (cursor) qs.cursor = cursor;
		if (query) qs.q = query;
		if (category) qs.category = category;
		const page = unwrapData(await requestWithRetry(context, 'GET', '/v1/catalog/models', { qs }));
		if (!Array.isArray(page.items))
			throw new Error("PoYo returned no model list. Check the 'Base URL' in the credential");
		models.push(...(page.items as IDataObject[]));
		if (!returnAll && models.length >= limit) break;
		cursor = String(page.next_cursor || '');
		if (cursor && seen.has(cursor))
			throw new Error('PoYo repeated a catalog page. Narrow the search and try again');
		seen.add(cursor);
	} while (cursor);
	return returnAll ? models : models.slice(0, limit);
}

export async function getTask(
	context: IExecuteFunctions,
	taskId: string,
	music: boolean,
	deadline?: number,
) {
	if (!taskId.trim() || ['.', '..'].includes(taskId.trim()))
		throw new Error("Enter the 'Task ID' returned by Submit");
	const response = music
		? await requestWithRetry(
				context,
				'GET',
				'/api/generate/detail/music',
				{ qs: { task_id: taskId } },
				deadline,
			)
		: await requestWithRetry(
				context,
				'GET',
				`/api/generate/status/${encodeURIComponent(taskId)}`,
				{},
				deadline,
			);
	const task = unwrapData(response);
	const status = taskStatus(task);
	if (!isWaitingStatus(status) && status !== 'finished' && status !== 'failed') {
		throw new Error(
			`Unexpected PoYo task status '${status || '(empty)'}'. Check 'Task ID' and 'Result Endpoint'`,
		);
	}
	return task;
}

export async function waitForTask(
	context: IExecuteFunctions,
	taskId: string,
	music: boolean,
	interval: number,
	timeout: number,
): Promise<IDataObject> {
	const deadline = Date.now() + timeout * 1000;
	while (Date.now() < deadline) {
		let task: IDataObject;
		try {
			task = await getTask(context, taskId, music, deadline);
		} catch (error) {
			if (Date.now() >= deadline) break;
			if (error instanceof NodeApiError)
				throw new NodeApiError(
					context.getNode(),
					{ message: error.message },
					{
						message: error.message,
						description: `Task ${taskId}. ${error.description || 'Check the task status before resubmitting.'}`,
						httpCode: error.httpCode ?? undefined,
					},
				);
			throw new NodeOperationError(context.getNode(), error as Error);
		}
		if (task.status === 'finished') return task;
		if (task.status === 'failed') {
			throw new NodeOperationError(
				context.getNode(),
				String(task.error_message || `PoYo task ${taskId} failed`),
				{ description: `Check task ${taskId} in PoYo and review the model input.` },
			);
		}
		await sleep(Math.max(0, Math.min(interval * 1000, deadline - Date.now())));
	}
	throw new NodeOperationError(context.getNode(), `Timed out waiting for PoYo task ${taskId}`, {
		description: "Use 'Get Status' with this task ID before submitting another job.",
	});
}
