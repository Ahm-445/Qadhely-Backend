// Saved lists: keep the active list under a name, and put a saved one back on it (Jest + Supertest)
// Run from src/:  npm test -- us31
// Uses an in-memory MongoDB. Expo's push service is replaced by a mock: nothing real is sent.
//
// AC-1 the admin saves the active list under a name the group does not use yet
// AC-2 the admin picks a saved list and reorders it in one action
// AC-3 every item, its quantity and its store go onto the active list
// AC-4 the status a saved list had is not carried over: what a reorder puts on the list is pending
// AC-5 the reorder takes the list as the admin reviewed it (edited quantities, removed items)

process.env.JWT_SECRET = "test-secret";

const express = require("express");
const request = require("supertest");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

const groupRoutes = require("../src/routes/groupRoutes");
const User = require("../src/models/User");
const Group = require("../src/models/Group");
const ListItem = require("../src/models/ListItem");
const SavedList = require("../src/models/SavedList");
const ItemHistory = require("../src/models/ItemHistory");
const { whenNotificationsIdle } = require("../src/services/pushNotifications");


const app = express();
app.use(express.json());
app.use("/api/groups", groupRoutes);

const realFetch = global.fetch;

let mongo;

const tokenFor = (user) => `Bearer ${jwt.sign(
	{ id: user._id, handleName: user.handleName, phoneNumber: user.phoneNumber },
	process.env.JWT_SECRET
)}`;

const tok = (n) => `ExponentPushToken[${String(n).padStart(22, "0")}]`;

let phoneCounter = 0;

const makeUser = (handleName, pushTokens = []) => {
	phoneCounter += 1;
	return User.create({ handleName, phoneNumber: `+96655${String(phoneCounter).padStart(7, "0")}`, pushTokens });
};

// creator Sara, admin Omar, member Ali
async function setup() {
	const creator = await makeUser("Sara", [tok(1)]);
	const admin = await makeUser("Omar", [tok(2)]);
	const member = await makeUser("Ali", [tok(3)]);

	const group = await Group.create({
		name: "Family groceries",
		createdBy: creator._id,
		members: [
			{ user: creator._id, role: "creator" },
			{ user: admin._id, role: "admin" },
			{ user: member._id, role: "member" },
		],
	});

	return { creator, admin, member, group };
}

// real catalog ids, so the response carries a name, an image and a store
const CATALOG_MILK = "tamimi-1196";
const CATALOG_RICE = "tamimi-154850";
const CATALOG_EGGS = "tamimi-154868";

const makeItem = (group, user, fields = {}) => ListItem.create({
	group: group._id, catalogItemId: CATALOG_MILK, quantity: 1, unit: "piece", addedBy: user._id, ...fields,
});

const saveList = (group, user, body) =>
	request(app).post(`/api/groups/${group._id}/saved-lists`).set("Authorization", tokenFor(user)).send(body);

const getSavedLists = (group, user) =>
	request(app).get(`/api/groups/${group._id}/saved-lists`).set("Authorization", tokenFor(user));

const getSavedList = (group, user, savedListId) =>
	request(app).get(`/api/groups/${group._id}/saved-lists/${savedListId}`).set("Authorization", tokenFor(user));

const reorder = (group, user, savedListId, body) =>
	request(app).post(`/api/groups/${group._id}/saved-lists/${savedListId}/reorder`)
		.set("Authorization", tokenFor(user))
		.send(body ?? {});

const removeSavedList = (group, user, savedListId, body) =>
	request(app).delete(`/api/groups/${group._id}/saved-lists/${savedListId}`)
		.set("Authorization", tokenFor(user))
		.send(body ?? {});

const acceptAll = async (url, options) => {
	const messages = JSON.parse(options.body);
	return {
		ok: true,
		json: async () => ({ data: messages.map((message) => ({ status: "ok", id: message.to })) }),
	};
};


beforeAll(async () => {
	mongo = await MongoMemoryServer.create();
	await mongoose.connect(mongo.getUri());

	global.fetch = jest.fn(acceptAll);
});

afterAll(async () => {
	await mongoose.disconnect();
	await mongo.stop();
	global.fetch = realFetch;
});

beforeEach(async () => {
	await Promise.all([
		User.deleteMany({}),
		Group.deleteMany({}),
		ListItem.deleteMany({}),
		SavedList.deleteMany({}),
		ItemHistory.deleteMany({}),
	]);
	global.fetch = jest.fn(acceptAll);
});


describe("AC-1 saving the active list under a name", () => {

	test("keeps every item with its quantity and unit, and answers 201", async () => {
		const { admin, group } = await setup();

		await makeItem(group, admin, { catalogItemId: CATALOG_MILK, quantity: 2, unit: "piece" });
		await makeItem(group, admin, { catalogItemId: CATALOG_RICE, quantity: 1.5, unit: "kg" });

		const res = await saveList(group, admin, { name: "Weekly shop" });

		expect(res.status).toBe(201);
		expect(res.body.savedList.name).toBe("Weekly shop");
		expect(res.body.savedList.itemCount).toBe(2);

		const saved = await SavedList.findOne({ group: group._id }).lean();

		expect(saved.items).toHaveLength(2);
		expect(saved.items.map((item) => item.catalogItemId).sort()).toEqual([CATALOG_MILK, CATALOG_RICE].sort());
		expect(saved.items.find((item) => item.catalogItemId === CATALOG_RICE)).toMatchObject({ quantity: 1.5, unit: "kg" });
	});

	test("the creator can save a list too", async () => {
		const { creator, group } = await setup();

		await makeItem(group, creator);

		const res = await saveList(group, creator, { name: "Weekly shop" });

		expect(res.status).toBe(201);
	});

	test("a regular member cannot save a list", async () => {
		const { member, group } = await setup();

		await makeItem(group, member);

		const res = await saveList(group, member, { name: "Weekly shop" });

		expect(res.status).toBe(403);
		expect(await SavedList.countDocuments({})).toBe(0);
	});

	test("a name the group already has is refused, capitals and spaces included", async () => {
		const { admin, group } = await setup();

		await makeItem(group, admin);
		expect((await saveList(group, admin, { name: "Weekly shop" })).status).toBe(201);

		const again = await saveList(group, admin, { name: "  weekly SHOP  " });

		expect(again.status).toBe(409);
		expect(again.body.code).toBe("NAME_TAKEN");
		expect(await SavedList.countDocuments({ group: group._id })).toBe(1);
	});

	test("two groups may each have a list of the same name", async () => {
		const first = await setup();
		const second = await setup();

		await makeItem(first.group, first.admin);
		await makeItem(second.group, second.admin);

		expect((await saveList(first.group, first.admin, { name: "Weekly shop" })).status).toBe(201);
		expect((await saveList(second.group, second.admin, { name: "Weekly shop" })).status).toBe(201);
	});

	test("a name is required", async () => {
		const { admin, group } = await setup();

		await makeItem(group, admin);

		expect((await saveList(group, admin, { name: "" })).status).toBe(400);
		expect((await saveList(group, admin, { name: "   " })).status).toBe(400);
		expect((await saveList(group, admin, {})).status).toBe(400);
		expect((await saveList(group, admin, { name: "x".repeat(61) })).status).toBe(400);
	});

	test("an empty list has nothing to save", async () => {
		const { admin, group } = await setup();

		const res = await saveList(group, admin, { name: "Weekly shop" });

		expect(res.status).toBe(400);
		expect(res.body.code).toBe("LIST_EMPTY");
	});

	test("a replaced item is left out: it is history, not something to shop again", async () => {
		const { admin, group } = await setup();

		await makeItem(group, admin, { catalogItemId: CATALOG_MILK });
		await makeItem(group, admin, { catalogItemId: CATALOG_RICE, status: "replaced" });

		const res = await saveList(group, admin, { name: "Weekly shop" });

		expect(res.status).toBe(201);
		expect(res.body.savedList.itemCount).toBe(1);

		const saved = await SavedList.findOne({ group: group._id }).lean();
		expect(saved.items[0].catalogItemId).toBe(CATALOG_MILK);
	});

	test("an invalid group id is refused", async () => {
		const { admin } = await setup();

		const res = await request(app)
			.post("/api/groups/not-an-id/saved-lists")
			.set("Authorization", tokenFor(admin))
			.send({ name: "Weekly shop" });

		expect(res.status).toBe(400);
	});
});


describe("reading the saved lists", () => {

	test("AC-2 the group's saved lists come newest first, with their item counts", async () => {
		const { admin, group } = await setup();

		await makeItem(group, admin, { catalogItemId: CATALOG_MILK });
		await saveList(group, admin, { name: "First" });

		await makeItem(group, admin, { catalogItemId: CATALOG_RICE });
		await saveList(group, admin, { name: "Second" });

		const res = await getSavedLists(group, admin);

		expect(res.status).toBe(200);
		// newest first, and each carries how many items it holds: the second was saved with two on the list
		expect(res.body.savedLists.map((list) => list.name)).toEqual(["Second", "First"]);
		expect(res.body.savedLists.map((list) => list.itemCount)).toEqual([2, 1]);
	});

	test("the list the admin picks carries the catalog's name, image and store", async () => {
		const { admin, group } = await setup();

		await makeItem(group, admin, { catalogItemId: CATALOG_MILK, quantity: 3 });
		const saved = (await saveList(group, admin, { name: "Weekly shop" })).body.savedList;

		const res = await getSavedList(group, admin, saved.id);

		expect(res.status).toBe(200);
		expect(res.body.name).toBe("Weekly shop");
		expect(res.body.items).toHaveLength(1);
		expect(res.body.items[0]).toMatchObject({ catalogItemId: CATALOG_MILK, quantity: 3, unit: "piece" });
		expect(res.body.items[0].catalogItem.store).toBeTruthy();
	});

	test("a saved list of another group is not reachable through this one", async () => {
		const first = await setup();
		const second = await setup();

		await makeItem(first.group, first.admin);
		const saved = (await saveList(first.group, first.admin, { name: "Weekly shop" })).body.savedList;

		// an admin of the other group cannot read it, or put it back, through their own group
		expect((await getSavedList(second.group, second.admin, saved.id)).status).toBe(404);
		expect((await reorder(second.group, second.admin, saved.id)).status).toBe(404);
	});

	test("a regular member cannot read the saved lists", async () => {
		const { admin, member, group } = await setup();

		await makeItem(group, admin);
		await saveList(group, admin, { name: "Weekly shop" });

		expect((await getSavedLists(group, member)).status).toBe(403);
	});

	test("an unknown saved list is a 404", async () => {
		const { admin, group } = await setup();

		const res = await getSavedList(group, admin, String(new mongoose.Types.ObjectId()));

		expect(res.status).toBe(404);
	});
});


describe("AC-2 to AC-4 reordering a saved list", () => {

	test("every item, quantity and store is copied, and the statuses come back as pending", async () => {
		const { admin, group } = await setup();

		await makeItem(group, admin, { catalogItemId: CATALOG_MILK, quantity: 2, unit: "piece", status: "found" });
		await makeItem(group, admin, { catalogItemId: CATALOG_RICE, quantity: 1.5, unit: "kg", status: "notFound" });

		const saved = (await saveList(group, admin, { name: "Weekly shop" })).body.savedList;

		// the active list is cleared, as it would be after the shop
		await ListItem.deleteMany({ group: group._id });

		const res = await reorder(group, admin, saved.id);

		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ added: 2, merged: 0, kept: [] });

		const items = await ListItem.find({ group: group._id }).lean();

		expect(items).toHaveLength(2);

		const milk = items.find((item) => item.catalogItemId === CATALOG_MILK);
		const rice = items.find((item) => item.catalogItemId === CATALOG_RICE);

		expect(milk).toMatchObject({ quantity: 2, unit: "piece", status: "pending", addedBy: admin._id });
		expect(rice).toMatchObject({ quantity: 1.5, unit: "kg", status: "pending" });

		// AC-3: the store comes with the item, through the catalog
		const listed = await request(app).get(`/api/groups/${group._id}/items`).set("Authorization", tokenFor(admin));
		expect(listed.body.items.every((item) => item.catalogItem.store)).toBe(true);
	});

	test("AC-4 the saved list keeps the statuses it had; only what is put back is pending", async () => {
		const { admin, group } = await setup();

		await makeItem(group, admin, { catalogItemId: CATALOG_MILK, status: "found" });

		const saved = (await saveList(group, admin, { name: "Weekly shop" })).body.savedList;

		await ListItem.deleteMany({ group: group._id });
		await reorder(group, admin, saved.id);

		const stored = await SavedList.findById(saved.id).lean();

		expect(stored.items[0].status).toBe("found");
		expect((await ListItem.findOne({ group: group._id }).lean()).status).toBe("pending");
	});

	test("AC-5 the reviewed list is what is put back: an edited quantity and a removed item", async () => {
		const { admin, group } = await setup();

		await makeItem(group, admin, { catalogItemId: CATALOG_MILK, quantity: 2 });
		await makeItem(group, admin, { catalogItemId: CATALOG_RICE, quantity: 1 });

		const saved = (await saveList(group, admin, { name: "Weekly shop" })).body.savedList;

		await ListItem.deleteMany({ group: group._id });

		// the admin took the rice off the list and asked for four milk
		const res = await reorder(group, admin, saved.id, {
			items: [{ catalogItemId: CATALOG_MILK, quantity: 4, unit: "piece" }],
		});

		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ added: 1, merged: 0 });

		const items = await ListItem.find({ group: group._id }).lean();

		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ catalogItemId: CATALOG_MILK, quantity: 4 });
	});

	test("without a reviewed list, the saved one is put back as it is", async () => {
		const { admin, group } = await setup();

		await makeItem(group, admin, { catalogItemId: CATALOG_MILK, quantity: 2 });
		const saved = (await saveList(group, admin, { name: "Weekly shop" })).body.savedList;

		await ListItem.deleteMany({ group: group._id });

		const res = await reorder(group, admin, saved.id, {});

		expect(res.status).toBe(200);
		expect(res.body.added).toBe(1);
	});

	test("an item already on the active list grows instead of being added twice (US 12)", async () => {
		const { admin, group } = await setup();

		await makeItem(group, admin, { catalogItemId: CATALOG_MILK, quantity: 2 });
		const saved = (await saveList(group, admin, { name: "Weekly shop" })).body.savedList;

		const res = await reorder(group, admin, saved.id);

		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ added: 0, merged: 1 });

		const items = await ListItem.find({ group: group._id }).lean();

		expect(items).toHaveLength(1);
		expect(items[0].quantity).toBe(4);
	});

	test("an item whose amount grew goes back to pending, so it is checked again", async () => {
		const { admin, group } = await setup();

		await makeItem(group, admin, { catalogItemId: CATALOG_MILK, quantity: 2, status: "found", replacementText: "Semi skimmed" });
		const saved = (await saveList(group, admin, { name: "Weekly shop" })).body.savedList;

		const res = await reorder(group, admin, saved.id);

		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ added: 0, merged: 1 });

		const item = await ListItem.findOne({ group: group._id }).lean();

		// the amount changed, so the mark and what came with it are cleared
		expect(item).toMatchObject({ quantity: 4, status: "pending", replacementText: null, statusUpdatedBy: null });
	});

	test("an item whose amount did not change keeps the member's own status", async () => {
		const { admin, group } = await setup();

		await makeItem(group, admin, { catalogItemId: CATALOG_MILK, quantity: 2, status: "found" });
		const saved = (await saveList(group, admin, { name: "Weekly shop" })).body.savedList;

		// nothing is added to the row, so nothing about it changes
		const res = await reorder(group, admin, saved.id, {
			items: [{ catalogItemId: CATALOG_MILK, quantity: 0, unit: "piece" }],
		});

		expect(res.status).toBe(200);

		const item = await ListItem.findOne({ group: group._id }).lean();

		expect(item).toMatchObject({ quantity: 2, status: "found" });
	});

	test("a different unit is left out and reported, because two units cannot be added up", async () => {
		const { admin, group } = await setup();

		await makeItem(group, admin, { catalogItemId: CATALOG_MILK, quantity: 2, unit: "piece" });
		const saved = (await saveList(group, admin, { name: "Weekly shop" })).body.savedList;

		const res = await reorder(group, admin, saved.id, {
			items: [{ catalogItemId: CATALOG_MILK, quantity: 1, unit: "kg" }],
		});

		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ added: 0, merged: 0, kept: [CATALOG_MILK] });

		const items = await ListItem.find({ group: group._id }).lean();

		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ quantity: 2, unit: "piece" });
	});

	test("a reorder is recorded in the item history, so the AI suggestions see it", async () => {
		const { admin, group } = await setup();

		await makeItem(group, admin, { catalogItemId: CATALOG_MILK });
		const saved = (await saveList(group, admin, { name: "Weekly shop" })).body.savedList;

		await ListItem.deleteMany({ group: group._id });
		await ItemHistory.deleteMany({ group: group._id });

		await reorder(group, admin, saved.id);

		const rows = await ItemHistory.find({ group: group._id }).lean();

		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ catalogItemId: CATALOG_MILK, tripId: null });
	});

	test("the other members are told once, when something was added", async () => {
		const { admin, group } = await setup();

		await makeItem(group, admin, { catalogItemId: CATALOG_MILK });
		const saved = (await saveList(group, admin, { name: "Weekly shop" })).body.savedList;

		await ListItem.deleteMany({ group: group._id });
		await reorder(group, admin, saved.id);
		await whenNotificationsIdle();

		const sent = JSON.parse(global.fetch.mock.calls.at(-1)[1].body);

		// the creator and the member, each with one phone: the admin who reordered is left out
		expect(sent).toHaveLength(2);
		expect(sent[0].body).toBe("New items were added to the shopping list.");
	});

	test("nothing is sent when the reorder only grew quantities", async () => {
		const { admin, group } = await setup();

		await makeItem(group, admin, { catalogItemId: CATALOG_MILK });
		const saved = (await saveList(group, admin, { name: "Weekly shop" })).body.savedList;

		await reorder(group, admin, saved.id);
		await whenNotificationsIdle();

		expect(global.fetch).not.toHaveBeenCalled();
	});

	test("a regular member cannot reorder", async () => {
		const { admin, member, group } = await setup();

		await makeItem(group, admin);
		const saved = (await saveList(group, admin, { name: "Weekly shop" })).body.savedList;

		await ListItem.deleteMany({ group: group._id });

		expect((await reorder(group, member, saved.id)).status).toBe(403);
		expect(await ListItem.countDocuments({ group: group._id })).toBe(0);
	});

	test("a reviewed quantity that breaks the addition rule is refused", async () => {
		const { admin, group } = await setup();

		await makeItem(group, admin);
		const saved = (await saveList(group, admin, { name: "Weekly shop" })).body.savedList;

		await ListItem.deleteMany({ group: group._id });

		expect((await reorder(group, admin, saved.id, { items: [{ catalogItemId: CATALOG_MILK, quantity: -1, unit: "piece" }] })).status).toBe(400);
		expect((await reorder(group, admin, saved.id, { items: [{ catalogItemId: CATALOG_MILK, quantity: 1.5, unit: "piece" }] })).status).toBe(400);
		expect((await reorder(group, admin, saved.id, { items: [{ catalogItemId: CATALOG_MILK, quantity: 1, unit: "litre" }] })).status).toBe(400);
		expect((await reorder(group, admin, saved.id, { items: [] })).status).toBe(400);

		expect(await ListItem.countDocuments({ group: group._id })).toBe(0);
	});

	test("an unknown saved list is a 404 and nothing is added", async () => {
		const { admin, group } = await setup();

		const res = await reorder(group, admin, String(new mongoose.Types.ObjectId()));

		expect(res.status).toBe(404);
		expect(await ListItem.countDocuments({ group: group._id })).toBe(0);
	});

	test("a completed list is reopened by the reorder (US 21)", async () => {
		const { admin, group } = await setup();

		await makeItem(group, admin, { catalogItemId: CATALOG_MILK, status: "found" });
		const saved = (await saveList(group, admin, { name: "Weekly shop" })).body.savedList;

		// the list was completed and closed
		await request(app).post(`/api/groups/${group._id}/complete-list`).set("Authorization", tokenFor(admin));
		await whenNotificationsIdle();

		expect(await ListItem.countDocuments({ group: group._id })).toBe(0);

		const res = await reorder(group, admin, saved.id);

		expect(res.status).toBe(200);
		expect(await ListItem.countDocuments({ group: group._id })).toBe(1);
	});
});

describe("long press to delete a saved list", () => {

	test("the admin deletes one, and the others stay", async () => {
		const { admin, group } = await setup();

		await makeItem(group, admin, { catalogItemId: CATALOG_MILK });
		const first = (await saveList(group, admin, { name: "First" })).body.savedList;

		await makeItem(group, admin, { catalogItemId: CATALOG_RICE });
		const second = (await saveList(group, admin, { name: "Second" })).body.savedList;

		const res = await removeSavedList(group, admin, first.id, { confirmed: true });

		expect(res.status).toBe(200);
		expect(res.body.name).toBe("First");
		expect(await SavedList.countDocuments({ group: group._id })).toBe(1);

		const left = await getSavedLists(group, admin);

		expect(left.body.savedLists.map((list) => list.id)).toEqual([second.id]);
	});

	test("it asks first: without confirmed, nothing is deleted", async () => {
		const { admin, group } = await setup();

		await makeItem(group, admin);
		const saved = (await saveList(group, admin, { name: "Weekly shop" })).body.savedList;

		const res = await removeSavedList(group, admin, saved.id);

		expect(res.status).toBe(400);
		expect(res.body.code).toBe("CONFIRMATION_REQUIRED");
		expect(await SavedList.countDocuments({ group: group._id })).toBe(1);
	});

	test("the active list is not touched", async () => {
		const { admin, group } = await setup();

		await makeItem(group, admin, { catalogItemId: CATALOG_MILK, quantity: 2 });
		const saved = (await saveList(group, admin, { name: "Weekly shop" })).body.savedList;

		await removeSavedList(group, admin, saved.id, { confirmed: true });

		const items = await ListItem.find({ group: group._id }).lean();

		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ catalogItemId: CATALOG_MILK, quantity: 2 });
	});

	test("a regular member cannot delete one", async () => {
		const { admin, member, group } = await setup();

		await makeItem(group, admin);
		const saved = (await saveList(group, admin, { name: "Weekly shop" })).body.savedList;

		expect((await removeSavedList(group, member, saved.id, { confirmed: true })).status).toBe(403);
		expect(await SavedList.countDocuments({ group: group._id })).toBe(1);
	});

	test("a saved list of another group is not reachable through this one", async () => {
		const first = await setup();
		const second = await setup();

		await makeItem(first.group, first.admin);
		const saved = (await saveList(first.group, first.admin, { name: "Weekly shop" })).body.savedList;

		expect((await removeSavedList(second.group, second.admin, saved.id, { confirmed: true })).status).toBe(404);
		expect(await SavedList.countDocuments({ group: first.group._id })).toBe(1);
	});

	test("an unknown saved list is a 404", async () => {
		const { admin, group } = await setup();

		const res = await removeSavedList(group, admin, String(new mongoose.Types.ObjectId()), { confirmed: true });

		expect(res.status).toBe(404);
	});

	test("a malformed id is a 400", async () => {
		const { admin, group } = await setup();

		expect((await removeSavedList(group, admin, "not-an-id", { confirmed: true })).status).toBe(400);
	});

});