// Development only: npm run demo:suggestions (src/dev/demoSuggestions.js)
//
// It moves the dates of a group's completed trips so its AI suggestions tab shows items after testing.
// It must refuse to run anywhere but a development machine, and it must touch nothing but that group's
// trip dates.
//
// Run from src/:  npm test -- demo-suggestions

const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

const User = require("../src/models/User");
const Group = require("../src/models/Group");
const ListItem = require("../src/models/ListItem");
const ItemHistory = require("../src/models/ItemHistory");
const { getSuggestions, MODEL } = require("../src/services/suggestions");
const { prepareDemo, DemoRefused, DEFAULTS } = require("../src/dev/demoSuggestions");
const fixture = require("../ml/out/criterion3_fixture.json");

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

// three real catalog items, so the suggestions are not dropped as missing from the catalog
const ITEMS = [...new Set(fixture.trips.flatMap((trip) => trip.items.map((item) => item.catalogItemId)))].slice(0, 3);

let mongo;
let user;
const savedEnv = process.env.NODE_ENV;


async function makeGroup(name) {
	return Group.create({ name, createdBy: user._id, members: [{ user: user._id, role: "creator" }] });
}

// what testing leaves behind: `count` lists with the same items, all completed in the last few minutes
async function completeListsJustNow(group, count) {
	const now = Date.now();
	const rows = [];

	for (let trip = 0; trip < count; trip += 1) {
		const tripId = new mongoose.Types.ObjectId();
		const completed = new Date(now - (count - trip) * MINUTE_MS);

		for (const catalogItemId of ITEMS) {
			rows.push({ group: group._id, tripId, catalogItemId, quantity: 1, unit: "piece", addedBy: user._id, createdAt: completed, status: "found" });
		}
	}

	await ItemHistory.insertMany(rows);
}

const tripDates = async (group) => {
	const rows = await ItemHistory.find({ group: group._id, tripId: { $ne: null } }).sort({ createdAt: 1 }).lean();
	return [...new Map(rows.map((row) => [String(row.tripId), row.createdAt.getTime()])).values()];
};


beforeAll(async () => {
	mongo = await MongoMemoryServer.create();
	await mongoose.connect(process.env.TEST_MONGO_URI || mongo.getUri(), { dbName: "demo-suggestions" });
});

afterAll(async () => {
	process.env.NODE_ENV = savedEnv;
	await mongoose.disconnect();
	await mongo.stop();
});

beforeEach(async () => {
	process.env.NODE_ENV = "development";
	await Promise.all([User.deleteMany({}), Group.deleteMany({}), ListItem.deleteMany({}), ItemHistory.deleteMany({})]);
	user = await User.create({ handleName: "Sara", phoneNumber: "+966550000000" });
});


test("after lists completed minutes apart, it fills the suggestions tab", async () => {
	const group = await makeGroup("Family groceries");
	await completeListsJustNow(group, 8);

	const done = await prepareDemo(group._id);
	const { suggestions } = await getSuggestions(group._id);

	expect(done.tripCount).toBe(8);
	expect(done.items.length).toBeGreaterThan(0);
	expect(suggestions.map((s) => s.catalogItemId).sort()).toEqual([...done.items].sort());
});


test("the trips end up evenly spaced, the last one daysAgo days back", async () => {
	const group = await makeGroup("Family groceries");
	await completeListsJustNow(group, 6);

	const before = Date.now();
	const done = await prepareDemo(group._id);
	const dates = await tripDates(group);

	expect(dates).toHaveLength(6);
	for (let i = 1; i < dates.length; i += 1) {
		expect(dates[i] - dates[i - 1]).toBe(DEFAULTS.spacingDays * DAY_MS);
	}
	expect(Math.round((before - dates[5]) / DAY_MS)).toBe(done.daysAgo);
});


test("it refuses anywhere but a development machine, and changes nothing", async () => {
	const group = await makeGroup("Family groceries");
	await completeListsJustNow(group, 6);
	const before = await tripDates(group);

	for (const env of ["production", "test", undefined]) {
		if (env === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = env;

		await expect(prepareDemo(group._id)).rejects.toThrow(DemoRefused);
	}

	expect(await tripDates(group)).toEqual(before);
});


test("a group with too few completed lists is refused", async () => {
	const group = await makeGroup("Family groceries");
	await completeListsJustNow(group, MODEL.minTrips - 1);

	await expect(prepareDemo(group._id)).rejects.toThrow(`suggestions need ${MODEL.minTrips}`);
});


test("only that group's trips move: other groups and unfinished additions keep their dates", async () => {
	const group = await makeGroup("Family groceries");
	const other = await makeGroup("Office snacks");
	await completeListsJustNow(group, 6);
	await completeListsJustNow(other, 6);

	const added = new Date();
	await ItemHistory.create({ group: group._id, tripId: null, catalogItemId: ITEMS[0], quantity: 1, unit: "piece", addedBy: user._id, createdAt: added, status: "pending" });

	const otherBefore = await tripDates(other);
	await prepareDemo(group._id);

	expect(await tripDates(other)).toEqual(otherBefore);
	const unfinished = await ItemHistory.findOne({ group: group._id, tripId: null }).lean();
	expect(unfinished.createdAt.getTime()).toBe(added.getTime());
});


test("an item already on the list is not counted as a suggestion", async () => {
	const group = await makeGroup("Family groceries");
	await completeListsJustNow(group, 8);
	await ListItem.create({ group: group._id, catalogItemId: ITEMS[0], quantity: 1, unit: "piece", addedBy: user._id });

	const done = await prepareDemo(group._id);

	expect(done.items).not.toContain(ITEMS[0]);
});
