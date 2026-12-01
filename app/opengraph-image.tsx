import {
	shareCard,
	shareCardContentType,
	shareCardSize,
} from "@/lib/og/share-card";

export const alt = "1Sat Wallet: Your accounts. Your keys.";
export const size = shareCardSize;
export const contentType = shareCardContentType;

export default function Image() {
	return shareCard("Your accounts. Your keys.");
}
