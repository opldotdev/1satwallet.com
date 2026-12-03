import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ImageResponse } from "next/og";

// The link preview for 1satwallet.com, drawn after the iOS app's splash
// (WalletPrivacyCover in 1sat-wallet-mobile): black, the three-circle 1Sat
// mark, and white rings with the same uneven rhythm around it.

export const shareCardSize = { width: 1200, height: 630 };
export const shareCardContentType = "image/png";

const gold = "#F0BB00";
const markSize = 200;
// Shortest side the app's ring ratios are relative to (mark = 0.32 of it)
const ringBase = markSize / 0.32;
const markCenter = { x: 330, y: 315 };

// diameter and stroke as fractions of ringBase, from ConcentricLockRings
const rings = [
	[0.58, 0.01, 0.95],
	[0.78, 0.022, 1],
	[1.02, 0.009, 0.88],
	[1.28, 0.016, 0.98],
	[1.58, 0.008, 0.82],
	[1.92, 0.021, 1],
	[2.32, 0.01, 0.88],
	[2.78, 0.025, 1],
] as const;

const fontDir = join(process.cwd(), "lib/og");
const fonts = Promise.all([
	readFile(join(fontDir, "inter-700.woff")),
	readFile(join(fontDir, "inter-500.woff")),
]);

export async function shareCard(line: string) {
	const [bold, medium] = await fonts;
	return new ImageResponse(
		<div
			style={{
				width: "100%",
				height: "100%",
				display: "flex",
				position: "relative",
				background: "#000",
				fontFamily: "Inter",
			}}
		>
			{rings.map(([diameter, stroke, opacity]) => {
				const d = ringBase * diameter;
				return (
					<div
						key={diameter}
						style={{
							position: "absolute",
							left: markCenter.x - d / 2,
							top: markCenter.y - d / 2,
							width: d,
							height: d,
							borderRadius: d,
							border: `${Math.max(2, ringBase * stroke)}px solid rgba(255,255,255,${opacity * 0.62})`,
						}}
					/>
				);
			})}
			{/* Fade the rings out under the text */}
			<div
				style={{
					position: "absolute",
					left: 0,
					top: 0,
					width: "100%",
					height: "100%",
					display: "flex",
					backgroundImage:
						"linear-gradient(90deg, rgba(0,0,0,0) 32%, rgba(0,0,0,0.85) 50%, #000 60%)",
				}}
			/>
			<div
				style={{
					position: "absolute",
					left: markCenter.x - markSize / 2,
					top: markCenter.y - markSize / 2,
					width: markSize,
					height: markSize,
					borderRadius: markSize,
					background: "#fff",
					display: "flex",
					alignItems: "center",
					justifyContent: "center",
					boxShadow: "0 18px 48px rgba(0,0,0,0.6)",
				}}
			>
				<div
					style={{
						width: markSize * 0.76,
						height: markSize * 0.76,
						borderRadius: markSize,
						background: "#000",
						display: "flex",
						alignItems: "center",
						justifyContent: "center",
					}}
				>
					<div
						style={{
							width: markSize * 0.59,
							height: markSize * 0.59,
							borderRadius: markSize,
							background: gold,
						}}
					/>
				</div>
			</div>
			<div
				style={{
					position: "absolute",
					left: 640,
					top: 0,
					bottom: 0,
					display: "flex",
					flexDirection: "column",
					justifyContent: "center",
				}}
			>
				<div
					style={{
						fontSize: 92,
						fontWeight: 700,
						color: "#fff",
						letterSpacing: "-0.035em",
						lineHeight: 1,
					}}
				>
					1Sat Wallet
				</div>
				<div
					style={{
						marginTop: 22,
						fontSize: 38,
						fontWeight: 500,
						color: "#a1a1a6",
						letterSpacing: "-0.01em",
					}}
				>
					{line}
				</div>
				<div
					style={{
						marginTop: 40,
						width: 72,
						height: 8,
						borderRadius: 8,
						background: gold,
					}}
				/>
			</div>
		</div>,
		{
			...shareCardSize,
			fonts: [
				{ name: "Inter", data: bold, weight: 700, style: "normal" },
				{ name: "Inter", data: medium, weight: 500, style: "normal" },
			],
		},
	);
}
