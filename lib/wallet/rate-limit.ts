/** True for an error carrying an HTTP 429, as the SDK's auth transport reports one. */
export function isRateLimited(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const details = (error as { details?: { status?: unknown } }).details;
	if (details?.status === 429) return true;
	const message = (error as { message?: unknown }).message;
	return typeof message === "string" && /\bHTTP 429\b/.test(message);
}
