// US 10: Member Role Elevation — API tests (Jest + Supertest)
// POST /api/groups/:groupId/members/:memberId/promote  { confirmed: true }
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

// G1: Sara (creator), Omar (admin), Ali and Huda (members); Noura is outside the group
async function setup() {
	const [creator, admin, member, member2, outsider] = await makeUsers(["Sara", "Omar", "Ali", "Huda", "Noura"]);
	const group = await makeGroup([[creator, "creator"], [admin, "admin"], [member, "member"], [member2, "member"]]);
	return { creator, admin, member, member2, outsider, group };
}

// sends { confirmed: true } unless a body (or no body at all) is given
const promote = (groupId, memberId, user, ...body) => {
	const req = request(app).post(`/api/groups/${groupId}/members/${memberId}/promote`);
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
	await mongoose.connect(uri, { dbName: "qadhely_test_us10" });
});

afterAll(async () => {
	await mongoose.connection.dropDatabase().catch(() => {});
	await mongoose.disconnect();
	if (mongo) await mongo.stop();
});

beforeEach(async () => {
	await Promise.all([User.deleteMany({}), Group.deleteMany({})]);
});


describe("AC-01: an admin makes a member an admin of this group", () => {

	test.each(["admin", "creator"])("the %s promotes a member: 200, and only that member changes", async (by) => {
		const users = await setup();
		const { member, group } = users;

		const res = await promote(group._id, member._id, users[by]);

		expect(res.status).toBe(200);
		expect(res.body).toEqual({
			message: "The member is now an admin",
			groupId: String(group._id),
			memberId: member.id,
			role: "admin",
		});
		expect(await roles(group)).toEqual({
			[users.creator.id]: "creator",
			[users.admin.id]: "admin",
			[member.id]: "admin",
			[users.member2.id]: "member",
		});
	});

	test("the new admin gets admin privileges: they can see the members (US 30)", async () => {
		const { member, admin, group } = await setup();

		const before = await request(app).get(`/api/groups/${group._id}/members`).set("Authorization", tokenFor(member));
		expect(before.status).toBe(403);

		await promote(group._id, member._id, admin);

		const after = await request(app).get(`/api/groups/${group._id}/members`).set("Authorization", tokenFor(member));
		expect(after.status).toBe(200);
		expect(after.body.members.find((m) => m.id === member.id).role).toBe("admin");
	});

	test("only for that group: the same user stays a member in another group", async () => {
		const { creator, member, group } = await setup();
		const other = await makeGroup([[creator, "creator"], [member, "member"]], "Work snacks");

		await promote(group._id, member._id, creator);

		expect((await roles(other))[member.id]).toBe("member");
	});

});


describe("AC-02: the admin must confirm", () => {

	test.each([
		["no body", undefined],
		["an empty body", {}],
		["confirmed: false", { confirmed: false }],
		["confirmed as a string", { confirmed: "true" }],
	])("%s: 400 CONFIRMATION_REQUIRED and nothing changes", async (_label, body) => {
		const { admin, member, group } = await setup();

		const res = await promote(group._id, member._id, admin, body);

		expect(res.status).toBe(400);
		expect(res.body.code).toBe("CONFIRMATION_REQUIRED");
		expect((await roles(group))[member.id]).toBe("member");
	});

});


describe("who can promote, and whom", () => {

	test("a regular member cannot promote: 403", async () => {
		const { member, member2, group } = await setup();

		const res = await promote(group._id, member2._id, member);

		expect(res.status).toBe(403);
		expect((await roles(group))[member2.id]).toBe("member");
	});

	test("someone outside the group cannot promote: 403", async () => {
		const { outsider, member, group } = await setup();

		expect((await promote(group._id, member._id, outsider)).status).toBe(403);
	});

	test("a user who is not in the group cannot be promoted: 404", async () => {
		const { admin, outsider, group } = await setup();

		const res = await promote(group._id, outsider._id, admin);

		expect(res.status).toBe(404);
		expect(await roles(group)).not.toHaveProperty(outsider.id);
	});

	test.each(["admin", "creator"])("the %s cannot be promoted again: 409 ALREADY_ADMIN", async (target) => {
		const users = await setup();

		const res = await promote(users.group._id, users[target]._id, users.admin);

		expect(res.status).toBe(409);
		expect(res.body.code).toBe("ALREADY_ADMIN");
		expect((await roles(users.group))[users[target].id]).toBe(target);
	});

	test("no token: 401", async () => {
		const { member, group } = await setup();

		expect((await promote(group._id, member._id, null)).status).toBe(401);
	});

	test("invalid ids: 400, unknown group: 404", async () => {
		const { admin, member } = await setup();

		expect((await promote("not-an-id", member._id, admin)).status).toBe(400);
		expect((await promote(new mongoose.Types.ObjectId(), "not-an-id", admin)).status).toBe(400);
		expect((await promote(new mongoose.Types.ObjectId(), member._id, admin)).status).toBe(404);
	});

});
