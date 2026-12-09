/**
 * Which images a markdown inscription may load. Any other URL would let
 * whoever minted the inscription see who opened it, so only OrdFS content is
 * drawn: an absolute URL under the OrdFS `/content/` path, or a relative
 * `/content/` path, which is read from OrdFS rather than from this site.
 * Anything else returns null and is not requested.
 *
 * `sampleContentUrl` is any OrdFS content URL (`stackContentUrl(origin)`).
 */
export function allowedMarkdownImageSrc(
	src: string | undefined,
	sampleContentUrl: string,
): string | null {
	if (!src) return null;
	let contentBase: URL;
	try {
		contentBase = new URL(sampleContentUrl);
	} catch {
		return null;
	}
	const prefix = "/content/";
	// A protocol-relative or backslash form could name another host.
	if (src.startsWith("//") || src.includes("\\")) return null;
	let url: URL;
	try {
		url = src.startsWith("/") ? new URL(src, contentBase.origin) : new URL(src);
	} catch {
		return null;
	}
	return url.origin === contentBase.origin &&
		url.pathname.startsWith(prefix) &&
		!url.username &&
		!url.password
		? url.toString()
		: null;
}
