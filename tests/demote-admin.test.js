// Demote an admin to a regular member — API tests (Jest + Supertest)
// POST /api/groups/:groupId/members/:memberId/demote  { confirmed: true }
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

// Sara (creator), Omar and Reem (admins), Ali (member); Noura is outside the group
async function setup() {
	const [creator, admin, admin2, member, outsider] = await makeUsers(["Sara", "Omar", "Reem", "Ali", "Noura"]);
	const group = await makeGroup([[creator, "creator"], [admin, "admin"], [admin2, "admin"], [member, "member"]]);
	return { creator, admin, admin2, member, outsider, group };
}

// sends { confirmed: true } unless a body (or no body at all) is given
const demote = (groupId, memberId, user, ...body) => {
	const req = request(app).post(`/api/groups/${groupId}/members/${memberId}/demote`);
	if (user) req.set("Authorization", tokenFor(user));
	if (body.length === 0) return req.send({ confirmed: true });
	return body[0] === undefined ? req : req.send(body[0]);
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
	await mongoose.connect(uri, { dbName: "qadhely_test_demote_admin" });
});

afterAll(async () => {
	await mongoose.connection.dropDatabase().catch(() => {});
	await mongoose.disconnect();
	if (mongo) await mongo.stop();
});

beforeEach(async () => {
	await Promise.all([User.deleteMany({}), Group.deleteMany({})]);
});


describe("AC-01: an admin makes another admin a regular member of this group", () => {

	test.each(["creator", "admin2"])("the %s demotes an admin: 200, and only that admin changes", async (by) => {
		const users = await setup();
		const { creator, admin, admin2, member, group } = users;

		const res = await demote(group._id, admin._id, users[by]);

		expect(res.status).toBe(200);
		expect(res.body).toEqual({
			message: "The admin is now a regular member",
			groupId: String(group._id),
			memberId: String(admin._id),
			role: "member",
		});
		expect(await roles(group)).toEqual({
			[String(creator._id)]: "creator",
			[String(admin._id)]: "member",
			[String(admin2._id)]: "admin",
			[String(member._id)]: "member",
		});
	});

	test("the demoted admin loses admin privileges: they can no longer see the members (US 30)", async () => {
		const { creator, admin, group } = await setup();

		const before = await request(app).get(`/api/groups/${group._id}/members`).set("Authorization", tokenFor(admin));
		expect(before.status).toBe(200);

		await demote(group._id, admin._id, creator);

		const after = await request(app).get(`/api/groups/${group._id}/members`).set("Authorization", tokenFor(admin));
		expect(after.status).toBe(403);
	});

	test("the demoted admin can no longer demote others", async () => {
		const { creator, admin, admin2, group } = await setup();

		await demote(group._id, admin._id, creator);
		const res = await demote(group._id, admin2._id, admin);

		expect(res.status).toBe(403);
		expect((await roles(group))[String(admin2._id)]).toBe("admin");
	});

	test("only for that group: the same user stays an admin in another group", async () => {
		const { creator, admin, group } = await setup();
		const other = await makeGroup([[creator, "creator"], [admin, "admin"]], "Office");

		await demote(group._id, admin._id, creator);

		expect((await roles(group))[String(admin._id)]).toBe("member");
		expect((await roles(other))[String(admin._id)]).toBe("admin");
	});

	test("the demoted member keeps their place and join date", async () => {
		const { creator, admin, group } = await setup();
		const before = (await Group.findById(group._id).lean()).members.find((m) => String(m.user) === String(admin._id));

		await demote(group._id, admin._id, creator);

		const g = await Group.findById(group._id).lean();
		expect(g.members).toHaveLength(4);
		expect(g.members.find((m) => String(m.user) === String(admin._id)).joinedAt).toEqual(before.joinedAt);
	});

	test("a regular member cannot be demoted: 409 NOT_ADMIN", async () => {
		const { creator, member, group } = await setup();

		const res = await demote(group._id, member._id, creator);

		expect(res.status).toBe(409);
		expect(res.body.code).toBe("NOT_ADMIN");
	});

});


describe("AC-02: the admin must confirm", () => {

	test.each([
		["no body", undefined],
		["an empty body", {}],
		["confirmed: false", { confirmed: false }],
		["confirmed as a string", { confirmed: "true" }],
	])("%s: 400 CONFIRMATION_REQUIRED and nothing changes", async (_, body) => {
		const { creator, admin, group } = await setup();

		const res = await demote(group._id, admin._id, creator, body);

		expect(res.status).toBe(400);
		expect(res.body.code).toBe("CONFIRMATION_REQUIRED");
		expect((await roles(group))[String(admin._id)]).toBe("admin");
	});

});


describe("AC-03: the creator cannot be demoted", () => {

	test("an admin tries to demote the creator: 403 CANNOT_DEMOTE_CREATOR and nothing changes", async () => {
		const { creator, admin, group } = await setup();

		const res = await demote(group._id, creator._id, admin);

		expect(res.status).toBe(403);
		expect(res.body.code).toBe("CANNOT_DEMOTE_CREATOR");
		expect((await roles(group))[String(creator._id)]).toBe("creator");
	});

	test("the creator cannot demote themselves either", async () => {
		const { creator, group } = await setup();

		const res = await demote(group._id, creator._id, creator);

		expect(res.status).toBe(403);
		expect(res.body.code).toBe("CANNOT_DEMOTE_CREATOR");
	});

});


describe("who can demote, and whom", () => {

	test("an admin cannot demote themselves: 400 CANNOT_DEMOTE_SELF", async () => {
		const { admin, group } = await setup();

		const res = await demote(group._id, admin._id, admin);

		expect(res.status).toBe(400);
		expect(res.body.code).toBe("CANNOT_DEMOTE_SELF");
		expect((await roles(group))[String(admin._id)]).toBe("admin");
	});

	test("a regular member cannot demote: 403", async () => {
		const { member, admin, group } = await setup();

		const res = await demote(group._id, admin._id, member);

		expect(res.status).toBe(403);
		expect((await roles(group))[String(admin._id)]).toBe("admin");
	});

	test("someone outside the group cannot demote: 403", async () => {
		const { outsider, admin, group } = await setup();

		const res = await demote(group._id, admin._id, outsider);

		expect(res.status).toBe(403);
	});

	test("a user who is not in the group: 404", async () => {
		const { creator, outsider, group } = await setup();

		const res = await demote(group._id, outsider._id, creator);

		expect(res.status).toBe(404);
	});

	test("no token: 401", async () => {
		const { admin, group } = await setup();

		const res = await demote(group._id, admin._id, null);

		expect(res.status).toBe(401);
	});

	test("invalid ids: 400, unknown group: 404", async () => {
		const { creator, admin } = await setup();

		expect((await demote("nope", admin._id, creator)).status).toBe(400);
		expect((await demote(new mongoose.Types.ObjectId(), "nope", creator)).status).toBe(400);
		expect((await demote(new mongoose.Types.ObjectId(), admin._id, creator)).status).toBe(404);
	});

	test("two admins demoting each other at once: only one succeeds, one admin is left", async () => {
		const { admin, admin2, group } = await setup();

		const [a, b] = await Promise.all([
			demote(group._id, admin2._id, admin),
			demote(group._id, admin._id, admin2),
		]);

		const statuses = [a.status, b.status].sort();
		const after = await roles(group);
		const admins = [after[String(admin._id)], after[String(admin2._id)]].filter((r) => r === "admin");

		// the loser either read the group after the winner wrote (403: no longer an admin) or before
		// (409 GROUP_CHANGED: the conditional update let only one through)
		expect(statuses[0]).toBe(200);
		expect([403, 409]).toContain(statuses[1]);
		expect(admins).toHaveLength(1);
	});

});
