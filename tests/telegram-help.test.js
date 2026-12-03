// Telegram /help: the list of every command the bot understands.
// Run from src/:  npm test -- telegram-help

process.env.JWT_SECRET = "test-secret";
process.env.TELEGRAM_WEBHOOK_SECRET = "test-webhook-secret";

jest.mock("../src/services/telegramService", () => ({
	sendTelegramMessage: jest.fn(async () => ({ ok: true })),
	answerCallbackQuery: jest.fn(async () => {}),
}));

const express = require("express");
const request = require("supertest");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

const telegramWebhook = require("../src/webhooks/telegramWebhook");
const { HELP_TEXT, isHelpCommand } = require("../src/webhooks/telegramWebhook");
const { sendTelegramMessage } = require("../src/services/telegramService");
const User = require("../src/models/User");
const Group = require("../src/models/Group");
const ListItem = require("../src/models/ListItem");

const app = express();
app.use(express.json());
app.use("/webhooks/telegram", telegramWebhook);

let mongo;

const CHAT_ID = 5550001;

const say = (text, secret = process.env.TELEGRAM_WEBHOOK_SECRET) => request(app)
	.post("/webhooks/telegram")
	.set("X-Telegram-Bot-Api-Secret-Token", secret)
	.send({ message: { chat: { id: CHAT_ID, type: "private" }, from: { id: CHAT_ID }, text } });

const replies = () => sendTelegramMessage.mock.calls.map(([, text]) => text);


beforeAll(async () => {
	mongo = await MongoMemoryServer.create();
	await mongoose.connect(mongo.getUri(), { dbName: "qadhely_test_telegram_help" });
});

afterAll(async () => {
	await mongoose.disconnect();
	await mongo.stop();
});

beforeEach(async () => {
	await Promise.all([User.deleteMany({}), Group.deleteMany({}), ListItem.deleteMany({})]);
	sendTelegramMessage.mockClear();
});


describe("/help", () => {

	test("lists every command the bot understands", () => {
		for (const command of ["/start", "/items", "/group", "/add", "/modify", "/remove", "/cancel", "/help"]) {
			expect(HELP_TEXT).toContain(`${command} - `);
		}
	});

	test("works before the account is connected", async () => {
		const res = await say("/help");

		expect(res.status).toBe(200);
		expect(replies()).toEqual([HELP_TEXT]);
	});

	test("works with the bot's name after it, and in capitals", async () => {
		await say("/help@QadhelyApp_bot");
		await say("/HELP");

		expect(replies()).toEqual([HELP_TEXT, HELP_TEXT]);
	});

	test("does not end a step in progress", async () => {
		const owner = await User.create({ handleName: "Sara", phoneNumber: "+966550000001", telegramChatId: String(CHAT_ID) });
		const group = await Group.create({ name: "Family groceries", createdBy: owner._id, members: [{ user: owner._id, role: "creator" }] });
		owner.selectedGroupId = group._id;
		await owner.save();
		await ListItem.create({ group: group._id, catalogItemId: "tamimi-137805", quantity: 2, unit: "box", addedBy: owner._id });

		await say("/remove");
		await say("/help");

		const user = await User.findById(owner._id).lean();
		expect(replies().at(-1)).toBe(HELP_TEXT);
		expect(user).toMatchObject({ telegramStep: "select_item", telegramAction: "remove" });
	});

	test("is still protected by the webhook secret", async () => {
		const res = await say("/help", "wrong-secret");

		expect(res.status).toBe(401);
		expect(replies()).toEqual([]);
	});

	test("only the exact command counts", () => {
		expect(["/help", " /help ", "/Help", "/help@QadhelyApp_bot"].every(isHelpCommand)).toBe(true);
		expect(["help", "/helpme", "/help me", "/start", "", null, undefined].some(isHelpCommand)).toBe(false);
	});

});
