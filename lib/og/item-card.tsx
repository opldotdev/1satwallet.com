import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ImageResponse } from "next/og";

// The link preview for one item (/outpoint/…), in the site card's language
// (share-card.tsx): black, Inter, the 1Sat mark and a gold accent. The art
// sits on the left; the right names the item and, when it is for sale, its
// price, so a shared listing reads as "what it is and how much".

export const itemCardSize = { width: 1200, height: 630 };
export const itemCardContentType = "image/png";

const gold = "#F0BB00";
const artSize = 630;
const maxNameLength = 60;

const fontDir = join(process.cwd(), "lib/og");
const fonts = Promise.all([
	readFile(join(fontDir, "inter-700.woff")),
	readFile(join(fontDir, "inter-500.woff")),
]);

const cacheHeaders = {
	"Cache-Control":
		"public, max-age=300, s-maxage=300, stale-while-revalidate=3600",
};

export const shortName = (name: string) =>
	name.length > maxNameLength
		? `${name.slice(0, maxNameLength - 1).trimEnd()}…`
		: name;

function Mark({ size }: { size: number }) {
	return (
		<div
			style={{
				width: size,
				height: size,
				borderRadius: size,
				background: "#fff",
				display: "flex",
				alignItems: "center",
				justifyContent: "center",
			}}
		>
			<div
				style={{
					width: size * 0.76,
					height: size * 0.76,
					borderRadius: size,
					background: "#000",
					display: "flex",
					alignItems: "center",
					justifyContent: "center",
				}}
			>
				<div
					style={{
						width: size * 0.59,
						height: size * 0.59,
						borderRadius: size,
						background: gold,
					}}
				/>
			</div>
		</div>
	);
}

export async function itemCard({
	name,
	price,
	imageSrc,
}: {
	name: string;
	/** "0.1 BSV" when the item is for sale. */
	price?: string;
	/** A PNG of the item's art, when it is an image. */
	imageSrc?: string;
}) {
	const [bold, medium] = await fonts;
	return new ImageResponse(
		<div
			style={{
				width: "100%",
				height: "100%",
				display: "flex",
				background: "#000",
				fontFamily: "Inter",
			}}
		>
			<div
				style={{
					width: artSize,
					height: artSize,
					display: "flex",
					alignItems: "center",
					justifyContent: "center",
					background: "#0a0a0a",
				}}
			>
				{imageSrc ? (
					<img src={imageSrc} alt="" width={artSize} height={artSize} />
				) : (
					<Mark size={220} />
				)}
			</div>
			<div
				style={{
					flex: 1,
					display: "flex",
					flexDirection: "column",
					justifyContent: "center",
					padding: "0 56px",
				}}
			>
				<div
					style={{
						fontSize: name.length > 28 ? 52 : 64,
						fontWeight: 700,
						color: "#fff",
						letterSpacing: "-0.03em",
						lineHeight: 1.08,
					}}
				>
					{shortName(name)}
				</div>
				{price ? (
					<div
						style={{
							marginTop: 28,
							fontSize: 48,
							fontWeight: 700,
							color: gold,
							letterSpacing: "-0.02em",
						}}
					>
						{price}
					</div>
				) : null}
				<div
					style={{
						marginTop: price ? 14 : 28,
						fontSize: 30,
						fontWeight: 500,
						color: "#a1a1a6",
					}}
				>
					{price ? "For sale on 1Sat Wallet" : "On 1Sat Wallet"}
				</div>
				<div
					style={{
						marginTop: 36,
						width: 72,
						height: 8,
						borderRadius: 8,
						background: gold,
					}}
				/>
			</div>
		</div>,
		{
			...itemCardSize,
			headers: cacheHeaders,
			fonts: [
				{ name: "Inter", data: bold, weight: 700, style: "normal" },
				{ name: "Inter", data: medium, weight: 500, style: "normal" },
			],
		},
	);
}
