import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
	buildGenerateInput,
	isTerminalStatus,
	isWaitingStatus,
	parseJsonObject,
	verifyWebhookSignature,
} from '../nodes/PoYo/GenericFunctions';

describe('PoYo helpers', () => {
	it('keeps the four existing task statuses', () => {
		expect(isWaitingStatus('not_started')).toBe(true);
		expect(isWaitingStatus('running')).toBe(true);
		expect(isTerminalStatus('finished')).toBe(true);
		expect(isTerminalStatus('failed')).toBe(true);
		expect(isTerminalStatus('succeeded')).toBe(false);
	});

	it('merges friendly input fields over JSON', () => {
		expect(
			buildGenerateInput({
				mode: 'image',
				inputJson: '{"prompt":"old","steps":20}',
				prompt: 'new prompt',
				mediaField: 'image_urls',
				mediaUrls: 'https://example.test/a.png\nhttps://example.test/b.png',
			}),
		).toEqual({
			prompt: 'new prompt',
			steps: 20,
			image_urls: ['https://example.test/a.png', 'https://example.test/b.png'],
		});
	});

	it('rejects non-object JSON', () => {
		expect(() => parseJsonObject('[]')).toThrow('must be a JSON object');
	});

	it('verifies the existing PoYo webhook signature format', () => {
		const taskId = 'task-123';
		const timestamp = '1700000000';
		const secret = 'webhook-secret';
		const signature = createHmac('sha256', secret)
			.update(`${taskId}.${timestamp}`)
			.digest('base64');
		expect(
			verifyWebhookSignature({
				secret,
				taskId,
				timestamp,
				signature,
				maxAgeSeconds: 300,
				nowSeconds: 1700000000,
			}),
		).toBe(true);
		expect(
			verifyWebhookSignature({
				secret,
				taskId,
				timestamp,
				signature,
				maxAgeSeconds: 300,
				nowSeconds: 1700000400,
			}),
		).toBe(false);
	});
});
