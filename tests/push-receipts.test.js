// Push receipts — what happens after Expo has accepted a message.
//
// Run from src/:  npm test -- push-receipts

const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

const User = require("../src/models/User");
const {
	checkReceipts,
	notifyGroupMembers,
	whenNotificationsIdle,
	EXPO_PUSH_URL,
	EXPO_RECEIPTS_URL,
	EXPO_RECEIPTS_MAX,
	RECEIPT_DELAY_MS,
} = require("../src/services/pushNotifications");

const realFetch = global.fetch;

let mongo;
let fetchMock;
let timeouts;

const tok = (n) => `ExponentPushToken[${String(n).padStart(22, "0")}]`;
const answer = (data, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => ({ data }) });
const error = (code) => ({ status: "error", message: "failed", details: { error: code } });

const makeUser = (pushTokens) =>
	User.create({ handleName: "Sara", phoneNumber: "+966550000001", pushTokens });

const pushTokensOf = async (user) => (await User.findById(user._id).lean()).pushTokens;


beforeAll(async () => {
	mongo = await MongoMemoryServer.create();
	await mongoose.connect(mongo.getUri(), { dbName: "qadhely_test_receipts" });
	await User.init();
});

afterAll(async () => {
	global.fetch = realFetch;
	await mongoose.disconnect();
	await mongo.stop();
});

beforeEach(async () => {
	await User.deleteMany({});
	fetchMock = jest.fn();
	global.fetch = fetchMock;
	jest.spyOn(console, "error").mockImplementation(() => {});

	// only the 15-minute receipt timer is held back; every other timer stays real
	const realSetTimeout = global.setTimeout;
	timeouts = [];
	jest.spyOn(global, "setTimeout").mockImplementation((callback, delay, ...args) => {
		if (delay !== RECEIPT_DELAY_MS) return realSetTimeout(callback, delay, ...args);
		const timer = { callback, unref: jest.fn() };
		timeouts.push(timer);
		return timer;
	});
});

afterEach(() => {
	jest.restoreAllMocks();
});


describe("reading receipts", () => {

	test("a token Firebase no longer knows is removed, and the others are kept", async () => {
		const user = await makeUser([tok(1), tok(2)]);
		fetchMock.mockResolvedValue(answer({ a: error("DeviceNotRegistered"), b: { status: "ok" } }));

		const result = await checkReceipts(new Map([["a", tok(1)], ["b", tok(2)]]));

		expect(fetchMock.mock.calls[0][0]).toBe(EXPO_RECEIPTS_URL);
		expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ ids: ["a", "b"] });
		expect(result).toEqual({ deadTokens: 1 });
		expect(await pushTokensOf(user)).toEqual([tok(2)]);
	});

	test.each(["InvalidCredentials", "MismatchSenderId"])("%s is logged and keeps the token", async (code) => {
		const user = await makeUser([tok(1)]);
		fetchMock.mockResolvedValue(answer({ a: error(code) }));

		await checkReceipts(new Map([["a", tok(1)]]));

		expect(console.error).toHaveBeenCalledWith("Expo push receipt error:", code);
		expect(await pushTokensOf(user)).toEqual([tok(1)]);
	});

	test.each([
		["a network error", () => fetchMock.mockRejectedValue(new Error("network down"))],
		["an HTTP error", () => fetchMock.mockResolvedValue(answer(null, false))],
		["an unreadable answer", () => fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => { throw new Error("bad json"); } })],
	])("%s never throws and removes nothing", async (label, arrange) => {
		const user = await makeUser([tok(1)]);
		arrange();

		await expect(checkReceipts(new Map([["a", tok(1)]]))).resolves.toEqual({ deadTokens: 0 });
		expect(await pushTokensOf(user)).toEqual([tok(1)]);
	});

	test("ids are sent in batches Expo accepts", async () => {
		fetchMock.mockResolvedValue(answer({}));

		await checkReceipts(new Map(Array.from({ length: EXPO_RECEIPTS_MAX + 1 }, (_, i) => [`t${i}`, tok(i)])));

		expect(fetchMock.mock.calls.map(([, options]) => JSON.parse(options.body).ids.length)).toEqual([EXPO_RECEIPTS_MAX, 1]);
	});

});


describe("PUSH_NOTIFY_SELF, for testing with one phone", () => {

	const sendAsActor = async () => {
		const actor = await makeUser([tok(1)]);
		fetchMock.mockResolvedValue(answer([{ status: "ok", id: "t" }]));
		await notifyGroupMembers({ name: "G", members: [{ user: actor._id, role: "creator" }] }, actor._id, { title: "T", body: "B", data: {} });
		return fetchMock.mock.calls.filter(([url]) => url === EXPO_PUSH_URL).flatMap(([, options]) => JSON.parse(options.body)).map((m) => m.to);
	};

	afterEach(() => {
		delete process.env.PUSH_NOTIFY_SELF;
		process.env.NODE_ENV = "test";
	});

	test("off by default: the person who made the change is not notified", async () => {
		expect(await sendAsActor()).toEqual([]);
	});

	test("on, in development: the person who made the change is notified too", async () => {
		process.env.PUSH_NOTIFY_SELF = "true";
		process.env.NODE_ENV = "development";
		expect(await sendAsActor()).toEqual([tok(1)]);
	});

	test("dead when NODE_ENV is unset, so a deploy that forgot it is safe", async () => {
		process.env.PUSH_NOTIFY_SELF = "true";
		delete process.env.NODE_ENV;
		expect(await sendAsActor()).toEqual([]);
	});

	test("ignored in production", async () => {
		process.env.PUSH_NOTIFY_SELF = "true";
		process.env.NODE_ENV = "production";
		expect(await sendAsActor()).toEqual([]);
	});

});


describe("scheduling the check", () => {

	const send = async (tickets) => {
		const user = await makeUser([tok(1)]);
		fetchMock.mockResolvedValueOnce(answer(tickets));
		await notifyGroupMembers({ name: "G", members: [{ user: user._id, role: "member" }] }, null, { title: "T", body: "B", data: {} });
		return user;
	};

	test("an accepted message is checked 15 minutes later, without keeping Node running", async () => {
		const user = await send([{ status: "ok", id: "ticket-1" }]);

		expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([EXPO_PUSH_URL]);
		expect(timeouts).toHaveLength(1);
		expect(timeouts[0].unref).toHaveBeenCalled();

		fetchMock.mockResolvedValueOnce(answer({ "ticket-1": error("DeviceNotRegistered") }));
		timeouts[0].callback();
		await whenNotificationsIdle();

		expect(await pushTokensOf(user)).toEqual([]);
	});

	test("nothing is scheduled when Expo rejected every message", async () => {
		await send([error("MessageTooBig")]);

		expect(timeouts).toHaveLength(0);
	});

});
