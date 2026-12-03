// US 06 — the page a shared invite link opens (GET /api/groups/join/:inviteToken)
//
// The link carries the server's address, so the person who receives it opens it in a browser without the
// app or a session: the page says which group it is and offers to open the app, which finishes the join.
// It is public, it never joins anyone by itself, and the group name it shows is escaped.
//
// Run from src/:  npm test -- us06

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


// a group with one member and an invite token, made the way the app makes one
async function setup(name = "Family groceries") {
	const admin = await User.create({ handleName: "Sara", phoneNumber: "+966550000001" });

	const created = await request(app)
		.post("/api/groups")
		.set("Authorization", tokenFor(admin))
		.send({ name });

	const invite = await request(app)
		.post(`/api/groups/${created.body.group.id}/invite`)
		.set("Authorization", tokenFor(admin));

	return {
		admin,
		group: created.body.group,
		token: invite.body.inviteLink.split("/").pop(),
	};
}

const page = (token) => request(app).get(`/api/groups/join/${token}`);


beforeAll(async () => {
	let uri = process.env.TEST_MONGO_URI;
	if (!uri) {
		mongo = await MongoMemoryServer.create();
		uri = mongo.getUri();
	}
	await mongoose.connect(uri, { dbName: "qadhely_test_us06" });
});

afterAll(async () => {
	await mongoose.connection.dropDatabase().catch(() => {});
	await mongoose.disconnect();
	if (mongo) await mongo.stop();
});

beforeEach(async () => {
	await Promise.all([User.deleteMany({}), Group.deleteMany({})]);
});


describe("the page opens without a session", () => {

	test("no token is needed: the person it is sent to is usually not signed in", async () => {
		const { token } = await setup();

		const res = await page(token);

		expect(res.status).toBe(200);
		expect(res.headers["content-type"]).toMatch(/text\/html/);
	});

	test("it offers to open the app with the same token", async () => {
		const { token } = await setup();

		const res = await page(token);

		expect(res.text).toContain(`qadhelyfrontend://join/${token}`);
	});

	test("an old or mistyped token gets a page that says so, not a JSON error", async () => {
		await setup();

		const res = await page("a".repeat(48));

		expect(res.status).toBe(404);
		expect(res.headers["content-type"]).toMatch(/text\/html/);
		expect(res.text).toContain("not valid");
	});

});


describe("the page leaks nothing about the group", () => {

	test("it never names the group, in the page or in the title a chat preview reads", async () => {
		const { token } = await setup("Zahra private gathering list");

		const res = await page(token);

		// whoever holds the link can open the page: the name is for the group's members, and the
		// app shows it after the join
		expect(res.text).not.toContain("Zahra");
		expect(res.text).not.toContain("private gathering");
		expect(res.text).toMatch(/<title>[^<]*Shopping list invite[^<]*<\/title>/);
	});

	test("a name that holds HTML never reaches the page, escaped or not", async () => {
		const { token } = await setup("<script>alert(1)</script>");

		const res = await page(token);

		expect(res.text).not.toContain("<script>alert(1)</script>");
		expect(res.text).not.toContain("alert(1)");
	});

	test("it does not say how many members the group has", async () => {
		const { token } = await setup();

		const res = await page(token);

		expect(res.text).not.toMatch(/\d+ members?/);
	});

	test("it is kept out of search engines, because the link is for one person", async () => {
		const { token } = await setup();

		const res = await page(token);

		expect(res.text).toContain('<meta name="robots" content="noindex, nofollow">');
	});

	test("opening the page joins nobody: the join still needs the app and a session", async () => {
		const { group, token } = await setup();

		await page(token);

		const saved = await Group.findById(group.id).lean();
		expect(saved.members).toHaveLength(1);
	});

});
