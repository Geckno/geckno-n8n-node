import { createHash } from 'crypto';
import type { IDataObject } from 'n8n-workflow';

/** The node's outputs, in order. The last one is there only when Geckno publishes. */
export const OUTPUTS = ['Accepted', 'Rejected', 'No Decision', 'Publish Failed'];

// `completed` ends a review-only item after its last accept, `published` one that Geckno put live.
const OUTPUT_OF_STATE = new Map([
	['completed', 0],
	['published', 0],
	['rejected', 1],
	['expired', 2],
	['discarded', 2],
]);

/** The output an item belongs on, or null while its review goes on or is about another submission. */
export function outputOf(item: IDataObject, idempotencyKey: string): number | null {
	if (!idempotencyKey || item.idempotency_key !== idempotencyKey) return null;
	const ended = OUTPUT_OF_STATE.get(String(item.state));
	if (ended !== undefined) return ended;
	// A publish that gave up puts the item back in review, so no state of its own says so.
	return (item.publish as IDataObject | undefined)?.status === 'failed' ? 3 : null;
}

/** The same step in the same run with the same content gives the same key, so a retry never makes a second item. */
export function idempotencyKeyOf(...parts: string[]): string {
	const hex = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
	const variant = ((parseInt(hex[16], 16) & 3) | 8).toString(16);
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** What Geckno said about a submission it did not take, in its own words. */
export function refusalOf(status: number, body: unknown): string {
	const problems = (body as { problems?: Array<{ message?: string }> } | undefined)?.problems;
	const messages = Array.isArray(problems) ? problems.map((p) => p?.message).filter(Boolean) : [];
	return messages.length > 0 ? messages.join('\n') : `Geckno answered with HTTP ${status}.`;
}
