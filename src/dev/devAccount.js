// TEMPORARY — the development accounts. Remove this file, its two blocks in
// controllers/authController.js and tests/dev-account.test.js once the app has been
// tested with other accounts.
//
// The app signs in with a phone number and a code from Authentica, so a second account for testing
// needs a second number that can receive an SMS. This lets the app sign in as a few fixed accounts with one
// fixed code instead.
//
// It is dead unless NODE_ENV is exactly "development", which is what src/.env sets on a development
// machine. Not "anything but production": a deploy that forgot to set NODE_ENV would then be open to it, and
// that is the one mistake nobody would notice.

const OTP = "000000";

// phone number -> handle name. In the app: 0500000000, 0500000001, and the code 000000.
const ACCOUNTS = {
	"+966500000000": "Dev Tester",
	"+966500000001": "Dev Tester 2",
};

// the first account, kept under its old names for the tests
const PHONE_NUMBER = "+966500000000";
const HANDLE_NAME = ACCOUNTS[PHONE_NUMBER];


// true only for those numbers, and only when this is a development machine
function isDevPhone(phoneNumber) {
	return process.env.NODE_ENV === "development" && Object.hasOwn(ACCOUNTS, phoneNumber);
}


// true only for those numbers with the fixed code
function isDevCode(phoneNumber, otp) {
	return isDevPhone(phoneNumber) && String(otp) === OTP;
}


// the account, made the first time the app signs in with it
async function findOrCreateDevUser(phoneNumber = PHONE_NUMBER) {
	const User = require("../models/User");

	const existing = await User.findOne({ phoneNumber });

	if (existing) return existing;

	try {
		return await User.create({ handleName: ACCOUNTS[phoneNumber], phoneNumber });
	}
	catch (err) {
		// two requests at once: the other one made it
		if (err.code !== 11000) throw err;

		return User.findOne({ phoneNumber });
	}
}


module.exports = { PHONE_NUMBER, OTP, HANDLE_NAME, ACCOUNTS, isDevPhone, isDevCode, findOrCreateDevUser };
