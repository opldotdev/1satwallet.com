import {
	DEFAULT_STREAM_CHUNK_SIZE,
	MAX_INSCRIPTION_BYTES,
} from "@1sat/actions";

export const SINGLE_TX_INSCRIPTION_LIMIT = MAX_INSCRIPTION_BYTES;
export const DEFAULT_INSCRIPTION_STREAM_CHUNK = DEFAULT_STREAM_CHUNK_SIZE;

export type InscriptionMode =
	| "file"
	| "text"
	| "collection"
	| "collection-item";

export interface InscriptionDraft {
	mode: InscriptionMode;
	byteLength: number;
	contentType: string;
	stream: boolean;
	signWithBap: boolean;
	metadata?: string;
	name?: string;
	description?: string;
	quantity?: string;
	collectionId?: string;
	mintNumber?: string;
	rank?: string;
}

/** Form fields a validation message can belong to. */
export type InscriptionField =
	| "content"
	| "contentType"
	| "metadata"
	| "signWithBap"
	| "name"
	| "description"
	| "quantity"
	| "collectionId"
	| "mintNumber"
	| "rank";

/** Fields the inscribe page keeps under Advanced. */
export const ADVANCED_INSCRIPTION_FIELDS: readonly InscriptionField[] = [
	"contentType",
	"metadata",
	"signWithBap",
	"mintNumber",
	"rank",
];

export interface DraftValidation {
	valid: boolean;
	errors: string[];
	fieldErrors: Partial<Record<InscriptionField, string>>;
}

const TXID_PATTERN = /^[0-9a-f]{64}$/i;
export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / 1024 ** 2).toFixed(2)} MiB`;
}

export function textByteLength(value: string): number {
	return new TextEncoder().encode(value).byteLength;
}

export function normalizeCollectionId(value: string): string | null {
	const trimmed = value.trim();
	const match = trimmed.match(/^([^._]+)[._](\d+)$/);
	if (!match || !TXID_PATTERN.test(match[1])) return null;
	const vout = Number(match[2]);
	if (!Number.isSafeInteger(vout) || vout < 0 || vout > 0xffffffff) {
		return null;
	}
	return `${match[1].toLowerCase()}_${vout}`;
}

export function parsePositiveInteger(value: string): number | null {
	if (!/^[1-9]\d*$/.test(value.trim())) return null;
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) ? parsed : null;
}

export function parseOptionalNonNegativeInteger(
	value: string,
): number | undefined | null {
	if (value.trim() === "") return undefined;
	if (!/^\d+$/.test(value.trim())) return null;
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * MAP metadata: an optional JSON object whose values are all strings.
 * Returns undefined for an empty draft and throws on anything else.
 */
export function parseInscriptionMetadata(
	value: string,
): Record<string, string> | undefined {
	if (!value.trim()) return undefined;
	const parsed: unknown = JSON.parse(value);
	if (
		!parsed ||
		Array.isArray(parsed) ||
		typeof parsed !== "object" ||
		Object.values(parsed).some((item) => typeof item !== "string")
	) {
		throw new Error("invalid-metadata");
	}
	return parsed as Record<string, string>;
}

export function validateInscriptionDraft(
	draft: InscriptionDraft,
): DraftValidation {
	const fieldErrors: Partial<Record<InscriptionField, string>> = {};
	const collectionMode =
		draft.mode === "collection" || draft.mode === "collection-item";

	if (draft.byteLength < 1) {
		fieldErrors.content =
			draft.mode === "text" ? "Enter some text." : "Choose a file.";
	} else if (collectionMode && draft.byteLength > SINGLE_TX_INSCRIPTION_LIMIT) {
		fieldErrors.content = `Artwork must be ${formatBytes(SINGLE_TX_INSCRIPTION_LIMIT)} or smaller. Collections do not stream.`;
	} else if (
		!collectionMode &&
		!draft.stream &&
		draft.byteLength > SINGLE_TX_INSCRIPTION_LIMIT
	) {
		fieldErrors.content = `Content over ${formatBytes(SINGLE_TX_INSCRIPTION_LIMIT)} must be sent in parts.`;
	}
	if (!draft.contentType.trim()) fieldErrors.contentType = "Enter a file type.";
	if (!collectionMode && draft.stream && draft.signWithBap) {
		fieldErrors.signWithBap = "Signing is not available when sending in parts.";
	}
	if (!collectionMode && draft.metadata?.trim()) {
		try {
			parseInscriptionMetadata(draft.metadata);
		} catch {
			fieldErrors.metadata = "Metadata must be a JSON object of text values.";
		}
	}

	if (collectionMode && !draft.name?.trim()) {
		fieldErrors.name = "Enter a name.";
	}
	if (draft.mode === "collection") {
		if (!draft.description?.trim()) {
			fieldErrors.description = "Enter a description.";
		}
		if (parsePositiveInteger(draft.quantity ?? "") === null) {
			fieldErrors.quantity = "Enter a whole number above 0.";
		}
	}
	if (draft.mode === "collection-item") {
		if (!normalizeCollectionId(draft.collectionId ?? "")) {
			fieldErrors.collectionId = "Enter a collection ID like txid_0.";
		}
		if (parseOptionalNonNegativeInteger(draft.mintNumber ?? "") === null) {
			fieldErrors.mintNumber = "Enter a whole number.";
		}
		if (parseOptionalNonNegativeInteger(draft.rank ?? "") === null) {
			fieldErrors.rank = "Enter a whole number.";
		}
	}

	const errors = Object.values(fieldErrors);
	return { valid: errors.length === 0, errors, fieldErrors };
}

export async function fileToBase64(file: File): Promise<string> {
	const bytes = new Uint8Array(await file.arrayBuffer());
	let binary = "";
	const chunkSize = 0x8000;
	for (let offset = 0; offset < bytes.length; offset += chunkSize) {
		binary += String.fromCharCode(
			...bytes.subarray(offset, offset + chunkSize),
		);
	}
	return btoa(binary);
}

export function textToBase64(value: string): string {
	const bytes = new TextEncoder().encode(value);
	let binary = "";
	const chunkSize = 0x8000;
	for (let offset = 0; offset < bytes.length; offset += chunkSize) {
		binary += String.fromCharCode(
			...bytes.subarray(offset, offset + chunkSize),
		);
	}
	return btoa(binary);
}

export function inscriptionFailureMessage(value: unknown): string {
	const code = typeof value === "string" ? value.toLowerCase() : "";
	if (/denied|declin|reject|permission/.test(code)) {
		return "Your wallet declined. Nothing was sent.";
	}
	if (/insufficient|fund/.test(code)) {
		return "Not enough spendable BSV in your wallet.";
	}
	if (/too large|size|stream/.test(code)) {
		return "This content is too large for this kind of inscription.";
	}
	return "Something went wrong. Your draft is kept, so you can try again.";
}
