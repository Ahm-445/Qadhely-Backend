// TEMPORARY — the development account, removed with src/dev/devAccount.js and the two blocks
// marked "TEMP dev account" in controllers/authController.js once the app has been tested.
//
// It must never send a code to Authentica, and it must be dead in production.
//
// Run from src/:  npm test -- dev-account

process.env.JWT_SECRET = "test-secret";
delete process.env.JWT_EXPIRE;
// the account only works on a development machine, which is what src/.env sets
process.env.NODE_ENV = "development";

const express = require("express");
const request = require("supertest");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

const authRoutes = require("../src/routes/authRoutes");
const User = require("../src/models/User");
const { PHONE_NUMBER, OTP, HANDLE_NAME, ACCOUNTS } = require("../src/dev/devAccount");

const app = express();
app.use(express.json());
app.use("/api/auth", authRoutes);

let mongo;

// what Authentica answers; the controller only reads ok, status and the JSON body
const stubAuthentica = ({ ok = true, body = { success: true, status: true } } = {}) => {
	global.fetch = jest.fn().mockResolvedValue({ ok, status: 200, json: async () => body });
	return global.fetch;
};

const sendOtp = (body) => request(app).post("/api/auth/loginSendOTP").send(body);
const verifyOtp = (body) => request(app).post("/api/auth/loginRecieveOTP").send(body);


beforeAll(async () => {
	let uri = process.env.TEST_MONGO_URI;
	if (!uri) {
		mongo = await MongoMemoryServer.create();
		uri = mongo.getUri();
	}
	await mongoose.connect(uri, { dbName: "qadhely_test_dev_account" });
});

afterAll(async () => {
	await mongoose.connection.dropDatabase().catch(() => {});
	await mongoose.disconnect();
	if (mongo) await mongo.stop();
});

beforeEach(async () => {
	await User.deleteMany({});
});


describe("the development account sends no code to Authentica", () => {

	test("asking for a code reaches no provider and makes the account once", async () => {
		const fetchMock = stubAuthentica();

		const first = await sendOtp({ phoneNumber: PHONE_NUMBER });
		const second = await sendOtp({ phoneNumber: PHONE_NUMBER });

		expect(first.status).toBe(200);
		expect(first.body.sent).toBe(true);
		expect(second.status).toBe(200);

		// no SMS, so no tokens spent, and a second ask does not make a second account
		expect(fetchMock).not.toHaveBeenCalled();
		expect(await User.countDocuments({ phoneNumber: PHONE_NUMBER })).toBe(1);
	});

	test("the fixed code signs in and returns a working token", async () => {
		const fetchMock = stubAuthentica();

		const res = await verifyOtp({ phoneNumber: PHONE_NUMBER, otp: OTP });

		expect(res.status).toBe(200);
		expect(fetchMock).not.toHaveBeenCalled();
		expect(res.body.handleName).toBe(HANDLE_NAME);
		expect(res.body.phoneNumber).toBe(PHONE_NUMBER);

		const decoded = jwt.verify(res.body.token, process.env.JWT_SECRET);
		expect(String(decoded.id)).toBe(String(res.body.id));
	});

	test("a wrong code for that number still goes to Authentica, and is refused", async () => {
		const fetchMock = stubAuthentica({ ok: false, body: { status: false, message: "Invalid code" } });

		await sendOtp({ phoneNumber: PHONE_NUMBER });
		const res = await verifyOtp({ phoneNumber: PHONE_NUMBER, otp: "123456" });

		// the fixed code is one code only: anything else is checked by the provider
		expect(fetchMock).toHaveBeenCalled();
		expect(res.status).toBe(401);
	});

	test("the second account signs in as itself, not as the first", async () => {
		const fetchMock = stubAuthentica();
		const second = "+966500000001";

		const first = await verifyOtp({ phoneNumber: PHONE_NUMBER, otp: OTP });
		const res = await verifyOtp({ phoneNumber: second, otp: OTP });

		expect(res.status).toBe(200);
		expect(fetchMock).not.toHaveBeenCalled();
		expect(res.body).toMatchObject({ handleName: ACCOUNTS[second], phoneNumber: second });
		expect(res.body.id).not.toBe(first.body.id);
	});

	test("a number next to them is not a development account", async () => {
		const fetchMock = stubAuthentica();
		await User.create({ handleName: "Someone", phoneNumber: "+966500000002" });

		await sendOtp({ phoneNumber: "+966500000002" });

		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

});


describe("the development account is dead outside development", () => {

	test("with NODE_ENV unset it is dead too, so a deploy that forgot it is safe", async () => {
		const was = process.env.NODE_ENV;
		delete process.env.NODE_ENV;

		try {
			const fetchMock = stubAuthentica();
			await User.create({ handleName: HANDLE_NAME, phoneNumber: PHONE_NUMBER });

			await sendOtp({ phoneNumber: PHONE_NUMBER });

			expect(fetchMock).toHaveBeenCalledTimes(1);
		}
		finally {
			process.env.NODE_ENV = was;
		}
	});

	test("in production that number goes through Authentica like any other", async () => {
		const was = process.env.NODE_ENV;
		process.env.NODE_ENV = "production";

		try {
			const fetchMock = stubAuthentica();
			await User.create({ handleName: HANDLE_NAME, phoneNumber: PHONE_NUMBER });

			await sendOtp({ phoneNumber: PHONE_NUMBER });

			expect(fetchMock).toHaveBeenCalledTimes(1);
		}
		finally {
			process.env.NODE_ENV = was;
		}
	});

});
