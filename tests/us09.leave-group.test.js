// US 09: Leaving Shopping List Groups — API tests (Jest + Supertest)
// POST /api/groups/:groupId/leave  { confirmed: true, acknowledgeDeletion?: true }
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
const ItemHistory = require("../src/models/ItemHistory");


const app = express();
app.use(express.json());
app.use("/api/groups", groupRoutes);


let mongo;

const tokenFor = (user) => `Bearer ${jwt.sign(
	{ id: user._id, handleName: user.handleName, phoneNumber: user.phoneNumber },
	process.env.JWT_SECRET
)}`;

let phoneSeq = 0;
async function makeUsers(names) {
	return Promise.all(names.map((handleName) =>
		User.create({ handleName, phoneNumber: `+96655${String(++phoneSeq).padStart(7, "0")}` })
	));
}

// members: [[user, role], ...]; the first entry is the creator
const makeGroup = (members, name = "Family groceries") => Group.create({
	name,
	createdBy: members[0][0]._id,
	members: members.map(([user, role]) => ({ user: user._id, role })),
});

// G1: Sara (creator), Omar (admin), Ali (member); Noura is outside the group
async function setup() {
	const [creator, admin, member, outsider] = await makeUsers(["Sara", "Omar", "Ali", "Noura"]);
	const group = await makeGroup([[creator, "creator"], [admin, "admin"], [member, "member"]]);
	return { creator, admin, member, outsider, group };
}

const addItem = (group, user, name = "Milk") =>
	ListItem.create({ group: group._id, customName: name, quantity: 1, unit: "piece", addedBy: user._id });

// sends { confirmed: true } unless a body (or no body at all) is given
const leave = (groupId, user, ...body) => {
	const req = request(app).post(`/api/groups/${groupId}/leave`);
	if (user) req.set("Authorization", tokenFor(user));
	if (body.length === 0) return req.send({ confirmed: true });
	return body[0] === undefined ? req : req.send(body[0]);
};

const leaveAndDelete = (groupId, user) => leave(groupId, user, { confirmed: true, acknowledgeDeletion: true });

const myGroupIds = async (user) => {
	const res = await request(app).get("/api/groups").set("Authorization", tokenFor(user));
	expect(res.status).toBe(200);
	return [...res.body.created, ...res.body.shared].map((g) => g.id);
};

const roles = async (group) => {
	const g = await Group.findById(group._id).lean();
	return Object.fromEntries(g.members.map((m) => [String(m.user), m.role]));
};


beforeAll(async () => {
	let uri = process.env.TEST_MONGO_URI;
	if (!uri) {
		mongo = await MongoMemoryServer.create();
		uri = mongo.getUri();
	}
	await mongoose.connect(uri, { dbName: "qadhely_test_us09" });
});

afterAll(async () => {
	await mongoose.connection.dropDatabase().catch(() => {});
	await mongoose.disconnect();
	if (mongo) await mongo.stop();
});

beforeEach(async () => {
	await Promise.all([User.deleteMany({}), Group.deleteMany({}), ListItem.deleteMany({}), ItemHistory.deleteMany({})]);
});


describe("AC-01: a member or an admin leaves the group", () => {

	test("a member leaves: 200, removed, and the group is no longer visible to them", async () => {
		const { creator, admin, member, group } = await setup();

		const res = await leave(group._id, member);

		expect(res.status).toBe(200);
		expect(res.body).toEqual({ message: "You left the group", groupId: String(group._id), outcome: "left" });
		expect(await myGroupIds(member)).not.toContain(String(group._id));
		expect(await roles(group)).toEqual({ [creator.id]: "creator", [admin.id]: "admin" });
	});

	test("an admin leaves: only they are removed and the creator is unchanged", async () => {
		const { creator, admin, member, group } = await setup();

		const res = await leave(group._id, admin);

		expect(res.status).toBe(200);
		expect(res.body.outcome).toBe("left");
		expect(await roles(group)).toEqual({ [creator.id]: "creator", [member.id]: "member" });
		expect(String((await Group.findById(group._id)).createdBy)).toBe(creator.id);
	});

	test("the other members still see the group and its list", async () => {
		const { creator, admin, member, group } = await setup();
		await addItem(group, member);

		await leave(group._id, member);

		for (const user of [creator, admin]) {
			expect(await myGroupIds(user)).toContain(String(group._id));
		}
		expect(await ListItem.countDocuments({ group: group._id })).toBe(1);
	});

	test("leaving one group does not touch the user's other groups", async () => {
		const { creator, member, group } = await setup();
		const other = await makeGroup([[creator, "creator"], [member, "member"]], "Work snacks");

		await leave(group._id, member);

		expect(await myGroupIds(member)).toEqual([String(other._id)]);
	});

	test("a user who already left gets 403 when trying again", async () => {
		const { member, group } = await setup();

		await leave(group._id, member);
		const res = await leave(group._id, member);

		expect(res.status).toBe(403);
	});
});


describe("AC-02: the creator leaves while another admin exists", () => {

	test("the creator is removed and the only other admin becomes the Group Creator", async () => {
		const { creator, admin, member, group } = await setup();

		const res = await leave(group._id, creator);

		expect(res.status).toBe(200);
		expect(res.body).toEqual({
			message: "You left the group",
			groupId: String(group._id),
			outcome: "left_creator_transferred",
			newCreatorId: admin.id,
		});
		expect(await roles(group)).toEqual({ [admin.id]: "creator", [member.id]: "member" });
		expect(String((await Group.findById(group._id)).createdBy)).toBe(admin.id);
		expect(await myGroupIds(creator)).not.toContain(String(group._id));
	});

	test("the new creator sees the group under Created; the group and its list stay", async () => {
		const { creator, admin, group } = await setup();
		await addItem(group, creator);

		await leave(group._id, creator);

		const res = await request(app).get("/api/groups").set("Authorization", tokenFor(admin));
		expect(res.body.created.map((g) => g.id)).toContain(String(group._id));
		expect(await ListItem.countDocuments({ group: group._id })).toBe(1);
	});

	test("the role goes to an admin, never to a regular member, and the pick is random", async () => {
		const [creator, a1, a2, a3, m1, m2] = await makeUsers(["Sara", "A1", "A2", "A3", "M1", "M2"]);
		const admins = [a1, a2, a3].map((u) => u.id);
		const picked = new Set();

		for (let i = 0; i < 30; i++) {
			const group = await makeGroup([[creator, "creator"], [m1, "member"], [a1, "admin"], [m2, "member"], [a2, "admin"], [a3, "admin"]]);

			const res = await leave(group._id, creator);

			expect(res.status).toBe(200);
			expect(admins).toContain(res.body.newCreatorId);
			picked.add(res.body.newCreatorId);

			const after = await roles(group);
			expect(Object.values(after).filter((r) => r === "creator")).toHaveLength(1);
			expect(after[res.body.newCreatorId]).toBe("creator");
			expect(after[m1.id]).toBe("member");
			expect(after[m2.id]).toBe("member");
			expect(after[creator.id]).toBeUndefined();
		}

		// 30 random picks among 3 admins all landing on one admin has a chance of about 1 in 10^13
		expect(picked.size).toBeGreaterThan(1);
	});

	test("no acknowledgement is needed when another admin will take over", async () => {
		const { creator, group } = await setup();

		const res = await leave(group._id, creator, { confirmed: true });

		expect(res.status).toBe(200);
	});
});


describe("AC-03 and AC-05: the creator is the only administrator", () => {

	async function loneAdminSetup() {
		const [creator, m1, m2] = await makeUsers(["Sara", "Ali", "Huda"]);
		const group = await makeGroup([[creator, "creator"], [m1, "member"], [m2, "member"]]);
		return { creator, m1, m2, group };
	}

	test("without acknowledgeDeletion the request is refused with 409 and nothing changes (AC-05)", async () => {
		const { creator, m1, m2, group } = await loneAdminSetup();

		const res = await leave(group._id, creator);

		expect(res.status).toBe(409);
		expect(res.body.code).toBe("LEAVE_DELETES_GROUP");
		expect(await roles(group)).toEqual({ [creator.id]: "creator", [m1.id]: "member", [m2.id]: "member" });
	});

	test("acknowledgeDeletion must be exactly true", async () => {
		const { creator, group } = await loneAdminSetup();

		for (const value of ["true", 1, false, null]) {
			const res = await leave(group._id, creator, { confirmed: true, acknowledgeDeletion: value });
			expect(res.status).toBe(409);
		}
		expect(await Group.findById(group._id)).not.toBeNull();
	});

	test("with the acknowledgement the group is deleted for every member (AC-03)", async () => {
		const { creator, m1, m2, group } = await loneAdminSetup();

		const res = await leaveAndDelete(group._id, creator);

		expect(res.status).toBe(200);
		expect(res.body).toEqual({ message: "You left the group and it was deleted", groupId: String(group._id), outcome: "group_deleted" });
		expect(await Group.findById(group._id)).toBeNull();
		for (const user of [creator, m1, m2]) {
			expect(await myGroupIds(user)).not.toContain(String(group._id));
		}
	});

	test("the deleted group's list items and item history are removed; other groups keep theirs", async () => {
		const { creator, m1, group } = await loneAdminSetup();
		const other = await makeGroup([[m1, "creator"], [creator, "member"]], "Other");
		await addItem(group, m1);
		await addItem(other, m1);
		await ItemHistory.create({ group: group._id, tripId: new mongoose.Types.ObjectId(), customName: "Milk", quantity: 1, unit: "piece", addedBy: m1._id, addedAt: new Date(), status: "found" });

		await leaveAndDelete(group._id, creator);

		expect(await ListItem.countDocuments({ group: group._id })).toBe(0);
		expect(await ItemHistory.countDocuments({ group: group._id })).toBe(0);
		expect(await ListItem.countDocuments({ group: other._id })).toBe(1);
	});

	test("a creator alone in the group also gets the warning, then the group is deleted", async () => {
		const [creator] = await makeUsers(["Sara"]);
		const group = await makeGroup([[creator, "creator"]]);

		expect((await leave(group._id, creator)).status).toBe(409);
		expect((await leaveAndDelete(group._id, creator)).status).toBe(200);
		expect(await Group.findById(group._id)).toBeNull();
	});

	test("if someone became an admin after the warning, the group is handed over, not deleted", async () => {
		const { creator, m1, group } = await loneAdminSetup();
		await Group.updateOne({ _id: group._id, "members.user": m1._id }, { $set: { "members.$.role": "admin" } });

		// the group now has another admin, so the normal AC-02 hand-over happens instead
		const res = await leaveAndDelete(group._id, creator);

		expect(res.status).toBe(200);
		expect(res.body.outcome).toBe("left_creator_transferred");
		expect(res.body.newCreatorId).toBe(m1.id);
		expect(await Group.findById(group._id)).not.toBeNull();
	});
});


describe("AC-04: the user must confirm", () => {

	test.each([
		["no body", undefined],
		["empty body", {}],
		["confirmed: false", { confirmed: false }],
		["confirmed as a string", { confirmed: "true" }],
	])("%s gets 400 CONFIRMATION_REQUIRED and nothing changes", async (_label, body) => {
		const { creator, admin, member, group } = await setup();

		const res = await leave(group._id, member, body);

		expect(res.status).toBe(400);
		expect(res.body.code).toBe("CONFIRMATION_REQUIRED");
		expect(await roles(group)).toEqual({ [creator.id]: "creator", [admin.id]: "admin", [member.id]: "member" });
	});
});


describe("Telegram: the bot stops using a group the user left", () => {

	const linkTelegram = (user, group, chatId) =>
		User.updateOne({ _id: user._id }, { $set: { telegramChatId: chatId, selectedGroupId: group._id, telegramStep: "enter_quantity", telegramAction: "modify" } });

	test("the leaver's selected group is cleared; other members keep theirs", async () => {
		const { creator, admin, group } = await setup();
		await linkTelegram(admin, group, "111");
		await linkTelegram(creator, group, "222");

		await leave(group._id, admin);

		const leaver = await User.findById(admin._id).lean();
		expect(leaver.selectedGroupId).toBeNull();
		expect(leaver.telegramStep).toBe("idle");
		expect(leaver.telegramAction).toBeNull();
		expect(leaver.telegramChatId).toBe("111");	// still connected to the bot
		expect(String((await User.findById(creator._id)).selectedGroupId)).toBe(String(group._id));
	});

	test("a selected different group is not cleared", async () => {
		const { creator, member, group } = await setup();
		const other = await makeGroup([[creator, "creator"], [member, "member"]], "Other");
		await linkTelegram(member, other, "333");

		await leave(group._id, member);

		expect(String((await User.findById(member._id)).selectedGroupId)).toBe(String(other._id));
	});

	test("when the group is deleted every member's selection of it is cleared", async () => {
		const [creator, m1] = await makeUsers(["Sara", "Ali"]);
		const group = await makeGroup([[creator, "creator"], [m1, "member"]]);
		await linkTelegram(m1, group, "444");

		await leaveAndDelete(group._id, creator);

		expect((await User.findById(m1._id)).selectedGroupId).toBeNull();
	});
});


describe("Errors", () => {

	test("no token gets 401", async () => {
		const { group } = await setup();
		expect((await leave(group._id, null)).status).toBe(401);
	});

	test("an invalid group id gets 400", async () => {
		const { member } = await setup();
		expect((await leave("not-an-id", member)).status).toBe(400);
	});

	test("an unknown group gets 404", async () => {
		const { member } = await setup();
		expect((await leave(new mongoose.Types.ObjectId(), member)).status).toBe(404);
	});

	test("a user outside the group gets 403 and nothing changes", async () => {
		const { creator, admin, member, outsider, group } = await setup();

		const res = await leave(group._id, outsider);

		expect(res.status).toBe(403);
		expect(await roles(group)).toEqual({ [creator.id]: "creator", [admin.id]: "admin", [member.id]: "member" });
	});

	test("two admins leaving at the same time both succeed and the creator stays", async () => {
		const [creator, a1, a2] = await makeUsers(["Sara", "A1", "A2"]);
		const group = await makeGroup([[creator, "creator"], [a1, "admin"], [a2, "admin"]]);

		const results = await Promise.all([leave(group._id, a1), leave(group._id, a2)]);

		expect(results.map((r) => r.status)).toEqual([200, 200]);
		expect(await roles(group)).toEqual({ [creator.id]: "creator" });
	});
});
