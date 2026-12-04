// US 19: Item Removed From List Notification, US 20: Item Quantity or Unit Modified Notification
// The other members of the group are told which item was removed or changed, whether the admin
// used the app or the Telegram bot, and tapping the notification opens the group.
// Run from src/:  npm test -- us19-us20

process.env.JWT_SECRET = "test-secret";
process.env.TELEGRAM_WEBHOOK_SECRET = "test-webhook-secret";

jest.mock("../src/services/telegramService", () => ({
	sendTelegramMessage: jest.fn(async () => ({ ok: true })),
	answerCallbackQuery: jest.fn(async () => {}),
}));

const express = require("express");
const request = require("supertest");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

const groupRoutes = require("../src/routes/groupRoutes");
const telegramWebhook = require("../src/webhooks/telegramWebhook");
const User = require("../src/models/User");
const Group = require("../src/models/Group");
const ListItem = require("../src/models/ListItem");
const { whenNotificationsIdle, NOTIFICATION_TYPES, EXPO_PUSH_URL } = require("../src/services/pushNotifications");

const app = express();
app.use(express.json());
app.use("/api/groups", groupRoutes);
app.use("/webhooks/telegram", telegramWebhook);

const realFetch = global.fetch;

let mongo;
let fetchMock;
let phoneCounter = 0;

const CHAT_ID = 5550001;
const EGGS = "tamimi-137805";            // "Large White Eggs Plastic Packaging" in the catalog
const EGGS_NAME = "Large White Eggs Plastic Packaging";

const tok = (n) => `ExponentPushToken[${String(n).padStart(22, "0")}]`;

const tokenFor = (user) => `Bearer ${jwt.sign(
	{ id: user._id, handleName: user.handleName, phoneNumber: user.phoneNumber },
	process.env.JWT_SECRET
)}`;

const acceptAll = async (url, options) => {
	const messages = JSON.parse(options.body);
	return { ok: true, status: 200, json: async () => ({ data: messages.map(() => ({ status: "ok", id: "ticket" })) }) };
};

const sent = (type) => fetchMock.mock.calls
	.filter(([url]) => url === EXPO_PUSH_URL)
	.flatMap(([, options]) => JSON.parse(options.body))
	.filter((m) => m.data.type === type);

const tokensOf = (messages) => messages.map((m) => m.to).sort();

async function makeUser(handleName, pushTokens, extra = {}) {
	phoneCounter += 1;
	return User.create({ handleName, phoneNumber: `+96655${String(phoneCounter).padStart(7, "0")}`, pushTokens, ...extra });
}

// creator (Sara) and admin (Omar, linked to Telegram) can change the list; Ali is a member
async function setup() {
	const creator = await makeUser("Sara", [tok(1)]);
	const admin = await makeUser("Omar", [tok(2)], { telegramChatId: String(CHAT_ID) });
	const member = await makeUser("Ali", [tok(3)]);
	const outsider = await makeUser("Noura", [tok(4)]);

	const group = await Group.create({
		name: "Family groceries",
		createdBy: creator._id,
		members: [
			{ user: creator._id, role: "creator" },
			{ user: admin._id, role: "admin" },
			{ user: member._id, role: "member" },
		],
	});

	admin.selectedGroupId = group._id;
	await admin.save();

	const eggs = await ListItem.create({ group: group._id, catalogItemId: EGGS, quantity: 2, unit: "box", addedBy: creator._id });

	return { creator, admin, member, outsider, group, eggs };
}

const remove = async (group, item, user) => {
	const res = await request(app).delete(`/api/groups/${group._id}/items/${item._id}`).set("Authorization", tokenFor(user));
	await whenNotificationsIdle();
	return res;
};

const modify = async (group, item, user, body) => {
	const res = await request(app).patch(`/api/groups/${group._id}/items/${item._id}`).set("Authorization", tokenFor(user)).send(body);
	await whenNotificationsIdle();
	return res;
};

// the admin types in the private chat with the bot
const say = async (text) => {
	const res = await request(app)
		.post("/webhooks/telegram")
		.set("X-Telegram-Bot-Api-Secret-Token", process.env.TELEGRAM_WEBHOOK_SECRET)
		.send({ message: { chat: { id: CHAT_ID, type: "private" }, from: { id: CHAT_ID }, text } });
	await whenNotificationsIdle();
	return res;
};


beforeAll(async () => {
	mongo = await MongoMemoryServer.create();
	await mongoose.connect(mongo.getUri(), { dbName: "qadhely_test_us19_us20" });
	await Promise.all([User.init(), Group.init(), ListItem.init()]);
});

afterAll(async () => {
	global.fetch = realFetch;
	await mongoose.connection.dropDatabase().catch(() => {});
	await mongoose.disconnect();
	await mongo.stop();
});

beforeEach(async () => {
	await Promise.all([User.deleteMany({}), Group.deleteMany({}), ListItem.deleteMany({})]);
	fetchMock = jest.fn(acceptAll);
	global.fetch = fetchMock;
	delete process.env.PUSH_NOTIFY_SELF;
	jest.spyOn(console, "error").mockImplementation(() => {});
	jest.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
	jest.restoreAllMocks();
	// put it back, so the US 20 tests below still see the actor skipped
	process.env.NODE_ENV = "test";
});


describe("US 19 — removing an item from the app", () => {

	test("every other member is told which item was removed; the admin who removed it is not", async () => {
		const { creator, group, eggs } = await setup();

		const res = await remove(group, eggs, creator);

		expect(res.status).toBe(200);
		expect(tokensOf(sent(NOTIFICATION_TYPES.ITEM_REMOVED))).toEqual([tok(2), tok(3)]);
	});

	test("the message names the item; its data opens the group for each recipient", async () => {
		const { creator, admin, group, eggs } = await setup();

		await remove(group, eggs, creator);

		const [message] = sent(NOTIFICATION_TYPES.ITEM_REMOVED).filter((m) => m.to === tok(2));
		expect(message).toMatchObject({ title: "Family groceries", body: `${EGGS_NAME} was removed from the list.` });
		expect(message.data).toEqual({
			type: "item_removed",
			groupId: String(group._id),
			groupName: "Family groceries",
			myRole: "admin",
			memberCount: 3,
			itemId: String(eggs._id),
			itemName: EGGS_NAME,
		});
		expect(admin).toBeTruthy();
	});

	test("a custom request is named by its own name", async () => {
		const { creator, group } = await setup();
		const bread = await ListItem.create({ group: group._id, customName: "Homemade bread", quantity: 1, unit: "piece", addedBy: creator._id });

		await remove(group, bread, creator);

		expect(sent(NOTIFICATION_TYPES.ITEM_REMOVED)[0].body).toBe("Homemade bread was removed from the list.");
	});

	test("nothing is sent when the removal is refused", async () => {
		const { member, outsider, group, eggs } = await setup();

		expect((await remove(group, eggs, member)).status).toBe(403);
		expect((await remove(group, eggs, outsider)).status).toBe(403);
		expect(sent(NOTIFICATION_TYPES.ITEM_REMOVED)).toHaveLength(0);
		expect(await ListItem.exists({ _id: eggs._id })).toBeTruthy();
	});

	test("the item is removed even when the push service is down", async () => {
		const { creator, group, eggs } = await setup();
		fetchMock.mockImplementation(async () => { throw new Error("network down"); });

		const res = await remove(group, eggs, creator);

		expect(res.status).toBe(200);
		expect(await ListItem.exists({ _id: eggs._id })).toBeNull();
	});

	test("PUSH_NOTIFY_SELF also tells the admin who removed it", async () => {
		const { creator, group, eggs } = await setup();
		process.env.PUSH_NOTIFY_SELF = "true";
		// it is dead outside development, so the test says which environment it means
		process.env.NODE_ENV = "development";

		await remove(group, eggs, creator);

		expect(tokensOf(sent(NOTIFICATION_TYPES.ITEM_REMOVED))).toEqual([tok(1), tok(2), tok(3)]);
	});

});


describe("US 20 — changing an item's quantity or unit in the app", () => {

	test("every other member is told what changed", async () => {
		const { creator, group, eggs } = await setup();

		const res = await modify(group, eggs, creator, { quantity: 3, unit: "piece" });

		expect(res.status).toBe(200);
		const messages = sent(NOTIFICATION_TYPES.ITEM_MODIFIED);
		expect(tokensOf(messages)).toEqual([tok(2), tok(3)]);
		expect(messages[0].body).toBe(`${EGGS_NAME} was changed from 2 box to 3 piece.`);
		expect(messages[0].data).toMatchObject({
			type: "item_modified",
			groupId: String(group._id),
			groupName: "Family groceries",
			memberCount: 3,
			itemId: String(eggs._id),
			itemName: EGGS_NAME,
			quantity: 3,
			unit: "piece",
		});
	});

	test("changing only the quantity, or only the unit, notifies too", async () => {
		const { creator, group, eggs } = await setup();

		await modify(group, eggs, creator, { quantity: 5, unit: "box" });
		await modify(group, eggs, creator, { quantity: 5, unit: "piece" });

		expect(sent(NOTIFICATION_TYPES.ITEM_MODIFIED).map((m) => m.body)).toEqual([
			`${EGGS_NAME} was changed from 2 box to 5 box.`,
			`${EGGS_NAME} was changed from 2 box to 5 box.`,
			`${EGGS_NAME} was changed from 5 box to 5 piece.`,
			`${EGGS_NAME} was changed from 5 box to 5 piece.`,
		]);
	});

	test("saving the same quantity and unit sends nothing", async () => {
		const { creator, group, eggs } = await setup();

		const res = await modify(group, eggs, creator, { quantity: 2, unit: "box" });

		expect(res.status).toBe(200);
		expect(sent(NOTIFICATION_TYPES.ITEM_MODIFIED)).toHaveLength(0);
	});

	test("an invalid change or a regular member sends nothing", async () => {
		const { creator, member, group, eggs } = await setup();

		expect((await modify(group, eggs, creator, { quantity: 1.5, unit: "box" })).status).toBe(400);
		expect((await modify(group, eggs, member, { quantity: 3, unit: "box" })).status).toBe(403);
		expect(sent(NOTIFICATION_TYPES.ITEM_MODIFIED)).toHaveLength(0);
	});

});


describe("US 19, US 20 — the same notifications from the Telegram bot", () => {

	test("/remove: the other members are told which item was removed", async () => {
		const { group } = await setup();

		await say("/remove");
		await say("1");

		expect(await ListItem.countDocuments({ group: group._id })).toBe(0);
		const messages = sent(NOTIFICATION_TYPES.ITEM_REMOVED);
		expect(tokensOf(messages)).toEqual([tok(1), tok(3)]);
		expect(messages[0].body).toBe(`${EGGS_NAME} was removed from the list.`);
	});

	test("/modify: the other members are told what changed", async () => {
		await setup();

		await say("/modify");
		await say("1");
		await say("4 piece");

		const messages = sent(NOTIFICATION_TYPES.ITEM_MODIFIED);
		expect(tokensOf(messages)).toEqual([tok(1), tok(3)]);
		expect(messages[0].body).toBe(`${EGGS_NAME} was changed from 2 box to 4 piece.`);
	});

	test("/modify with the same quantity and unit sends nothing", async () => {
		await setup();

		await say("/modify");
		await say("1");
		await say("2 box");

		expect(sent(NOTIFICATION_TYPES.ITEM_MODIFIED)).toHaveLength(0);
	});

	test("cancelling sends nothing", async () => {
		await setup();

		await say("/remove");
		await say("/cancel");

		expect(sent(NOTIFICATION_TYPES.ITEM_REMOVED)).toHaveLength(0);
	});

});
