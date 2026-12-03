import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { arrivalAlertOf } from "@/lib/wallet/arrival-alerts";

const A = "02".padEnd(66, "a");

describe("arrival alerts", () => {
	it("says nothing when the inbox took nothing", () => {
		assert.equal(arrivalAlertOf({ peerPay: [], paymail: 0, tokens: 0 }), null);
	});

	it("names the amount of a PeerPay payment", () => {
		const alert = arrivalAlertOf({
			peerPay: [{ sender: A, satoshis: 1500 }],
			paymail: 0,
			tokens: 0,
		});
		assert.equal(alert?.title, "Payment received");
		assert.equal(alert?.body, "1,500 sats");
	});

	it("counts payments and leaves out a total it can't know", () => {
		const alert = arrivalAlertOf({
			peerPay: [{ sender: A, satoshis: 1000 }],
			paymail: 1,
			tokens: 0,
		});
		assert.equal(alert?.title, "2 payments received");
		assert.equal(alert?.body, "Added to your wallet.");
	});

	it("announces token deliveries", () => {
		const alert = arrivalAlertOf({ peerPay: [], paymail: 0, tokens: 1 });
		assert.equal(alert?.title, "Tokens received");
	});

	it("gives the same alert the same tag, so two tabs show it once", () => {
		const receipt = {
			peerPay: [{ sender: A, satoshis: 7 }],
			paymail: 0,
			tokens: 0,
		};
		assert.equal(arrivalAlertOf(receipt)?.tag, arrivalAlertOf(receipt)?.tag);
	});
});
