/** Canonical HTTPS base URL accepted by the MessageBox transport. */
export function messageboxBaseUrl(value: unknown): string {
	if (
		typeof value !== "string" ||
		value.length > 2048 ||
		value.trim() !== value ||
		[...value].some((char) => {
			const code = char.charCodeAt(0);
			return code < 32 || (code >= 127 && code <= 159);
		})
	) {
		throw new Error("Invalid MessageBox base URL");
	}
	const url = new URL(value);
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	) {
		throw new Error(
			"MessageBox requires an HTTPS base URL without credentials, query or fragment",
		);
	}
	return url.origin + url.pathname.replace(/\/+$/, "");
}
