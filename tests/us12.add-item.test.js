// US 12: Add Item — API tests (Jest + Supertest)
// Run from src/:  npm test
// Uses an in-memory MongoDB. Set TEST_MONGO_URI to use another TEST database instead.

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
const { buildListItemIndexes } = require("../src/config/db");


// small app with only the group routes (index.js starts a server, so we don't import it)
const app = express();
app.use(express.json());
app.use("/api/groups", groupRoutes);


let mongo;

// same token shape as the login response
const tokenFor = (user) => `Bearer ${jwt.sign(
	{ id: user._id, handleName: user.handleName, phoneNumber: user.phoneNumber },
	process.env.JWT_SECRET
)}`;

async function makeUsers(names) {
	return User.insertMany(names.map((handleName, i) => ({
		handleName,
		phoneNumber: `+96655${String(i).padStart(7, "0")}`,
	})));
}

// creator + one admin + one regular member, plus someone outside the group
async function setup() {
	const [creator, admin, member, outsider] = await makeUsers(["Sara", "Omar", "Ali", "Noura"]);
	const group = await Group.create({
		name: "Family groceries",
		createdBy: creator._id,
		members: [
			{ user: creator._id, role: "creator" },
			{ user: member._id, role: "member" },
			{ user: admin._id, role: "admin" },
		],
	});
	return { creator, admin, member, outsider, group };
}

const CATALOG_ITEM_ID = "tamimi-137805";

const addItem = (groupId, user, body) => {
	const req = request(app).post(`/api/groups/${groupId}/items`);
	if (user) req.set("Authorization", tokenFor(user));
	return req.send(body);
};


const validItem = { catalogItemId: CATALOG_ITEM_ID, quantity: 2, unit: "piece" };


beforeAll(async () => {
	let uri = process.env.TEST_MONGO_URI;
	if (!uri) {
		mongo = await MongoMemoryServer.create();
		uri = mongo.getUri();
	}
	await mongoose.connect(uri, { dbName: "qadhely_test_us12" });

	// US 12: the rule is a unique index, so this suite waits for the index to exist before it
	// asserts anything about it — otherwise a test could run before MongoDB has built it
	await ListItem.init();
});

afterAll(async () => {
	await mongoose.connection.dropDatabase().catch(() => {});
	await mongoose.disconnect();
	if (mongo) await mongo.stop();
});

beforeEach(async () => {
	await Promise.all([User.deleteMany({}), Group.deleteMany({}), ListItem.deleteMany({})]);
});


describe("POST /api/groups/:groupId/items — AC-01 (an admin stores an item on the group's list)", () => {

	test("the creator stores a catalog item and the row is in the database", async () => {
		const { creator, group } = await setup();

		const res = await addItem(group._id, creator, validItem);

		expect(res.status).toBe(201);
		expect(res.body.item).toMatchObject({
			groupId: String(group._id),
			catalogItemId: CATALOG_ITEM_ID,
			quantity: 2,
			unit: "piece",
			addedBy: String(creator._id),
		});
		expect(res.body.item.catalogItem).toMatchObject({ id: CATALOG_ITEM_ID, name_en: "Large White Eggs Plastic Packaging" });

		const stored = await ListItem.findById(res.body.item.id).lean();
		expect(stored).toMatchObject({
			group: group._id,
			catalogItemId: CATALOG_ITEM_ID,
			quantity: 2,
			unit: "piece",
			addedBy: creator._id,
		});
	});

	test("an admin stores an item too", async () => {
		const { admin, group } = await setup();

		const res = await addItem(group._id, admin, validItem);

		expect(res.status).toBe(201);
		expect(await ListItem.countDocuments({ group: group._id })).toBe(1);
	});

	test("a quantity of 0 is refused: an item with nothing to buy is not an item", async () => {
		const { creator, group } = await setup();

		const res = await addItem(group._id, creator, { ...validItem, quantity: 0 });

		expect(res.status).toBe(400);
		expect(await ListItem.countDocuments({ group: group._id })).toBe(0);
	});

	test("a decimal quantity is stored when the unit is kg", async () => {
		const { creator, group } = await setup();

		const res = await addItem(group._id, creator, { ...validItem, quantity: 1.5, unit: "kg" });

		expect(res.status).toBe(201);
		expect(res.body.item).toMatchObject({ quantity: 1.5, unit: "kg" });
	});

	test("box is accepted as a unit", async () => {
		const { creator, group } = await setup();

		const res = await addItem(group._id, creator, { ...validItem, quantity: 3, unit: "box" });

		expect(res.status).toBe(201);
		expect(res.body.item.unit).toBe("box");
	});

	test("the same catalog item twice gets 409 and one row", async () => {
		const { creator, group } = await setup();

		const first = await addItem(group._id, creator, validItem);
		expect(first.status).toBe(201);

		// US 12: the row is on the list already, so the member edits its quantity (US 14) instead
		const res = await addItem(group._id, creator, { ...validItem, quantity: 6 });

		expect(res.status).toBe(409);
		expect(res.body.error).toMatch(/already on the list/);
		expect(await ListItem.countDocuments({ group: group._id })).toBe(1);
	});

	test("the database itself refuses a second live row for the same product", async () => {
		const { creator, group } = await setup();

		await ListItem.create({
			group: group._id, catalogItemId: CATALOG_ITEM_ID, quantity: 1, unit: "piece", addedBy: creator._id,
		});

		// the controller's check is skipped on purpose here: the index has to refuse the row itself,
		// which is what closes the window between the check and the insert
		await expect(ListItem.create({
			group: group._id, catalogItemId: CATALOG_ITEM_ID, quantity: 2, unit: "piece", addedBy: creator._id,
		})).rejects.toMatchObject({ code: 11000 });
	});

	test("two simultaneous additions of the same product store one row", async () => {
		const { creator, group } = await setup();

		// both requests pass the controller's check before either row exists: only the index can stop
		// the second one, and it has to come back as the same 409 rather than a 500
		const responses = await Promise.all([
			addItem(group._id, creator, validItem),
			addItem(group._id, creator, validItem),
		]);

		expect(responses.map((res) => res.status).sort()).toEqual([201, 409]);
		expect(await ListItem.countDocuments({ group: group._id })).toBe(1);
	});

	test("two custom requests in one group are both stored", async () => {
		const { creator, group } = await setup();

		await ListItem.create({
			group: group._id, customName: "Mom's birthday cake", quantity: 1, unit: "piece", addedBy: creator._id,
		});
		await ListItem.create({
			group: group._id, customName: "Gift wrap", quantity: 1, unit: "piece", addedBy: creator._id,
		});

		// a custom row has no catalogItemId, so the index leaves it out and two cannot collide
		expect(await ListItem.countDocuments({ group: group._id })).toBe(2);
	});

	test("the same catalog item on another group's list is accepted", async () => {
		const { creator, group } = await setup();

		const other = await Group.create({
			name: "Work groceries",
			createdBy: creator._id,
			members: [{ user: creator._id, role: "creator" }],
		});

		await addItem(group._id, creator, validItem);
		const res = await addItem(other._id, creator, validItem);

		// the rule is one row per product per list, not per product overall
		expect(res.status).toBe(201);
	});

	test("a replaced row does not block the product", async () => {
		const { creator, group } = await setup();

		// US 22: a crossed-out row is history, not a live row on the list
		await ListItem.create({
			group: group._id,
			catalogItemId: CATALOG_ITEM_ID,
			quantity: 1,
			unit: "piece",
			addedBy: creator._id,
			status: "replaced",
		});

		const res = await addItem(group._id, creator, validItem);

		expect(res.status).toBe(201);
	});

	test("the response does not include a custom name for a catalog item", async () => {
		const { creator, group } = await setup();

		const res = await addItem(group._id, creator, validItem);

		expect(res.body.item.customName).toBeUndefined();
	});

});


describe("POST /api/groups/:groupId/items — AC-02 (only the Group Creator and admins can add)", () => {

	test("a regular member gets 403 and nothing is stored", async () => {
		const { member, group } = await setup();

		const res = await addItem(group._id, member, validItem);

		expect(res.status).toBe(403);
		expect(await ListItem.countDocuments({ group: group._id })).toBe(0);
	});

	test("someone outside the group gets 403 and nothing is stored", async () => {
		const { outsider, group } = await setup();

		const res = await addItem(group._id, outsider, validItem);

		expect(res.status).toBe(403);
		expect(await ListItem.countDocuments({ group: group._id })).toBe(0);
	});

	test("a request without a token gets 401", async () => {
		const { group } = await setup();

		const res = await addItem(group._id, null, validItem);

		expect(res.status).toBe(401);
	});

});


describe("POST /api/groups/:groupId/items — AC-03 (the quantity and the unit are validated)", () => {

	test("a decimal quantity is rejected when the unit is a piece", async () => {
		const { creator, group } = await setup();

		const res = await addItem(group._id, creator, { ...validItem, quantity: 1.5, unit: "piece" });

		expect(res.status).toBe(400);
		expect(await ListItem.countDocuments({ group: group._id })).toBe(0);
	});

	test("a decimal quantity is rejected when the unit is a box", async () => {
		const { creator, group } = await setup();

		const res = await addItem(group._id, creator, { ...validItem, quantity: 2.5, unit: "box" });

		expect(res.status).toBe(400);
	});

	test("a negative quantity is rejected", async () => {
		const { creator, group } = await setup();

		const res = await addItem(group._id, creator, { ...validItem, quantity: -1 });

		expect(res.status).toBe(400);
	});

	test("a quantity that is not a number is rejected", async () => {
		const { creator, group } = await setup();

		const res = await addItem(group._id, creator, { ...validItem, quantity: "2" });

		expect(res.status).toBe(400);
	});

	test("a missing quantity is rejected", async () => {
		const { creator, group } = await setup();

		const res = await addItem(group._id, creator, { catalogItemId: CATALOG_ITEM_ID, unit: "piece" });

		expect(res.status).toBe(400);
	});

	test("a unit outside kg / piece / box is rejected", async () => {
		const { creator, group } = await setup();

		const res = await addItem(group._id, creator, { ...validItem, unit: "litre" });

		expect(res.status).toBe(400);
	});

	test("a missing catalog item id is rejected", async () => {
		const { creator, group } = await setup();

		const res = await addItem(group._id, creator, { quantity: 2, unit: "piece" });

		expect(res.status).toBe(400);
	});

	test("a catalog item id with a bad shape is rejected", async () => {
		const { creator, group } = await setup();

		const res = await addItem(group._id, creator, { ...validItem, catalogItemId: "tamimi 137805/../" });

		expect(res.status).toBe(400);
	});

});


describe("POST /api/groups/:groupId/items — AC-04 (the group is validated)", () => {

	test("an unknown group gets 404", async () => {
		const { creator } = await setup();

		const res = await addItem(new mongoose.Types.ObjectId(), creator, validItem);

		expect(res.status).toBe(404);
	});

	test("a group id that is not an object id gets 400", async () => {
		const { creator } = await setup();

		const res = await addItem("not-an-id", creator, validItem);

		expect(res.status).toBe(400);
	});

});

describe("ListItem — a custom request carries its own name instead of a catalog id", () => {

	test("a custom item is stored without a catalog id", async () => {
		const { creator, group } = await setup();

		const item = await ListItem.create({
			group: group._id,
			customName: "Mom's birthday cake",
			quantity: 1,
			unit: "piece",
			addedBy: creator._id,
		});

		expect(item.catalogItemId).toBeUndefined();
		expect(item.customName).toBe("Mom's birthday cake");
	});

	test("an item with neither a catalog id nor a custom name is rejected", async () => {
		const { creator, group } = await setup();

		await expect(ListItem.create({
			group: group._id,
			quantity: 1,
			unit: "piece",
			addedBy: creator._id,
		})).rejects.toThrow(/catalog item id/i);
	});

});

describe("a database from before US 12 is cleaned, not left broken", () => {

	// the suite builds the index in beforeAll, so a duplicate can only be seeded once it is gone
	const dropIndex = async () => {
		try {
			await ListItem.collection.dropIndex("group_1_catalogItemId_1");
		}
		catch {
			// not built yet
		}
	};

	test("duplicate rows are removed and the index is built", async () => {
		const { creator, group } = await setup();

		await dropIndex();

		// the old rule allowed these two: a stale screen or a double tap left the second one behind
		await ListItem.collection.insertMany([
			{ group: group._id, catalogItemId: CATALOG_ITEM_ID, quantity: 1, unit: "piece", addedBy: creator._id, status: "pending", createdAt: new Date(), updatedAt: new Date() },
			{ group: group._id, catalogItemId: CATALOG_ITEM_ID, quantity: 6, unit: "piece", addedBy: creator._id, status: "pending", createdAt: new Date(Date.now() + 1000), updatedAt: new Date() },
		]);

		await buildListItemIndexes();

		// the row the member added first stays, and the index exists afterwards
		expect(await ListItem.countDocuments({ group: group._id })).toBe(1);
		expect((await ListItem.findOne({ group: group._id }).lean()).quantity).toBe(1);
		expect(await ListItem.collection.indexExists("group_1_catalogItemId_1")).toBe(true);
	});

	test("a found mark on a duplicate is carried over, so the basket is not emptied", async () => {
		const { creator, group } = await setup();

		await dropIndex();

		await ListItem.collection.insertMany([
			{ group: group._id, catalogItemId: CATALOG_ITEM_ID, quantity: 1, unit: "piece", addedBy: creator._id, status: "pending", createdAt: new Date(), updatedAt: new Date() },
			{ group: group._id, catalogItemId: CATALOG_ITEM_ID, quantity: 1, unit: "piece", addedBy: creator._id, status: "found", createdAt: new Date(Date.now() + 1000), updatedAt: new Date() },
		]);

		await buildListItemIndexes();

		expect((await ListItem.findOne({ group: group._id }).lean()).status).toBe("found");
	});

	test("an index that cannot be built at all is reported, not thrown", async () => {
		// 85: an index with that name and other options already exists, or no permission
		jest.spyOn(ListItem, "createIndexes").mockRejectedValueOnce(
			Object.assign(new Error("An existing index has the same name"), { code: 85 })
		);

		await expect(buildListItemIndexes()).resolves.toBeUndefined();
	});

});
