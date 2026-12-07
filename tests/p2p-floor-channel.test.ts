import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	FLOOR_CHANNEL_KEY,
	floorChannelFromSearch,
	floorChannelLink,
	normalizeFloorChannel,
	randomFloorChannel,
	readFloorChannel,
	withoutFloorChannel,
	writeFloorChannel,
} from "../lib/p2p-floor";
import {
	floorChannelRoomId,
	GENERAL_FLOOR_CHANNEL,
	getWalletPresenceUserId,
	isAnnouncedForRoom,
	isFloorRoomId,
	PRESENCE_ROOM_ID,
	parsePresenceAnnouncementPayload,
} from "../lib/p2p-presence";

function memoryStorage() {
	const values = new Map<string, string>();
	return {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => void values.set(key, value),
		removeItem: (key: string) => void values.delete(key),
		values,
	};
}

describe("trading floor channels", () => {
	it("keeps general in the floor's original room and gives each name its own", () => {
		assert.equal(floorChannelRoomId(GENERAL_FLOOR_CHANNEL), PRESENCE_ROOM_ID);
		assert.equal(floorChannelRoomId("desk-42"), "channel:desk-42");
		assert.throws(() => floorChannelRoomId("No Spaces"));
	});

	it("accepts only general's room and valid channel rooms on the server", () => {
		assert.equal(isFloorRoomId("landing"), true);
		assert.equal(isFloorRoomId("channel:desk-42"), true);
		assert.equal(isFloorRoomId("channel:general"), false);
		assert.equal(isFloorRoomId("channel:ab"), false);
		assert.equal(isFloorRoomId(`channel:${"a".repeat(33)}`), false);
		assert.equal(isFloorRoomId("channel:-desk"), false);
		assert.equal(isFloorRoomId("channel:de--sk"), false);
		assert.equal(isFloorRoomId("channel:Desk"), false);
		assert.equal(isFloorRoomId("other"), false);
	});

	it("binds a wallet's presence to the channel it signed for", () => {
		const key = `02${"a".repeat(64)}`;
		const sessionId = "11111111-1111-4111-8111-111111111111";
		const base = {
			chain: "main",
			sessionId,
			userId: getWalletPresenceUserId(key, "main", sessionId),
		};
		assert.equal(parsePresenceAnnouncementPayload(base, key).roomId, undefined);
		assert.equal(
			parsePresenceAnnouncementPayload(
				{ ...base, roomId: "channel:desk-42" },
				key,
			).roomId,
			"channel:desk-42",
		);
		for (const roomId of ["channel:general", "elsewhere", 7]) {
			assert.throws(() =>
				parsePresenceAnnouncementPayload({ ...base, roomId }, key),
			);
		}
		// Before channels, an announcement meant general.
		assert.equal(isAnnouncedForRoom({}, PRESENCE_ROOM_ID), true);
		assert.equal(isAnnouncedForRoom({}, "channel:desk-42"), false);
		assert.equal(
			isAnnouncedForRoom({ roomId: "channel:desk-42" }, "channel:desk-42"),
			true,
		);
		assert.equal(
			isAnnouncedForRoom({ roomId: "channel:desk-42" }, PRESENCE_ROOM_ID),
			false,
		);
		assert.equal(isAnnouncedForRoom(null, PRESENCE_ROOM_ID), false);
	});

	it("turns a typed name into a channel, or refuses it", () => {
		assert.equal(normalizeFloorChannel("#My Desk"), "my-desk");
		assert.equal(normalizeFloorChannel("  trade_room "), "trade-room");
		assert.equal(normalizeFloorChannel("General"), "general");
		assert.equal(normalizeFloorChannel("ab"), null);
		assert.equal(normalizeFloorChannel("café"), null);
		assert.equal(normalizeFloorChannel("a/b/c"), null);
	});

	it("makes random names that are valid and hard to guess", () => {
		assert.equal(
			randomFloorChannel(new Uint8Array([0, 1, 0xab, 0xcd, 0xef, 0xff])),
			"room-0001abcdefff",
		);
		const name = randomFloorChannel();
		assert.match(name, /^room-[0-9a-f]{12}$/);
		assert.equal(normalizeFloorChannel(name), name);
	});

	it("reads a channel from a link and writes the share link", () => {
		assert.equal(floorChannelFromSearch("?floor=desk-42"), "desk-42");
		assert.equal(floorChannelFromSearch("?floor=general"), "general");
		assert.equal(floorChannelFromSearch("?floor=%3Cb%3E"), null);
		assert.equal(floorChannelFromSearch("?tab=tokens"), null);
		// Only the channel: never the query of the page it was copied from.
		assert.equal(
			floorChannelLink("https://1satwallet.com", "desk-42"),
			"https://1satwallet.com/?floor=desk-42",
		);
	});

	it("clears only the channel from the address when leaving", () => {
		assert.equal(
			withoutFloorChannel(
				"https://1satwallet.com/wallet?tab=a&floor=desk-42#x",
			),
			"/wallet?tab=a#x",
		);
		assert.equal(withoutFloorChannel("https://1satwallet.com/?floor=x1y"), "/");
		assert.equal(withoutFloorChannel("https://1satwallet.com/wallet"), null);
	});

	it("keeps the tab's channel, and general clears it", () => {
		const storage = memoryStorage();
		assert.equal(readFloorChannel(storage), "general");
		writeFloorChannel("desk-42", storage);
		assert.equal(storage.values.get(FLOOR_CHANNEL_KEY), "desk-42");
		assert.equal(readFloorChannel(storage), "desk-42");
		writeFloorChannel("general", storage);
		assert.equal(storage.values.has(FLOOR_CHANNEL_KEY), false);
		storage.setItem(FLOOR_CHANNEL_KEY, "<bad>");
		assert.equal(readFloorChannel(storage), "general");
	});

	it("joins, reads and moves cursors only in the tab's channel", () => {
		const read = (path: string) =>
			readFileSync(join(process.cwd(), path), "utf8");
		const server = read("convex/presence.ts");
		const schema = read("convex/schema.ts");
		const presence = read("components/landing/shared-presence.tsx");
		assert.match(server, /!isFloorRoomId\(roomId\)/);
		assert.match(
			server,
			/args: \{ userId: v\.string\(\), roomId: v\.optional\(v\.string\(\)\) \}/,
		);
		assert.match(server, /room\.roomId === roomId/);
		assert.doesNotMatch(server, /q\.eq\("roomId", ROOM_ID\)/);
		assert.match(
			schema,
			/p2pFloorRooms: defineTable\(\{\s*roomId: v\.string\(\)/,
		);
		assert.match(presence, /usePresence\(api\.presence, roomId, userId/);
		assert.match(
			presence,
			/useQuery\(api\.presence\.floor, \{ userId, roomId \}\)/,
		);
		assert.match(presence, /updateCursor\(\{ roomId, userId/);
		assert.match(
			presence,
			/key=\{`\$\{floor\.userId\}:\$\{floor\.channel\}`\}/,
		);
	});
});
