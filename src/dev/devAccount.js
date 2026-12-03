// TEMPORARY — the development account. Remove this file, its two blocks in
// controllers/authController.js and tests/dev-account.test.js once the app has been
// tested with a second account.
//
// The app signs in with a phone number and a code from Authentica, so a second account for testing
// needs a second number that can receive an SMS. This lets the app sign in as one fixed account with one
// fixed code instead.
//
// It is dead unless NODE_ENV is exactly "development", which is what src/.env sets on a development
// machine. Not "anything but production": a deploy that forgot to set NODE_ENV would then be open to it, and
// that is the one mistake nobody would notice.

const PHONE_NUMBER = "+966500000000";
const OTP = "000000";
const HANDLE_NAME = "Dev Tester";


// true only for that one number, and only when this is a development machine
function isDevPhone(phoneNumber) {
	return process.env.NODE_ENV === "development" && phoneNumber === PHONE_NUMBER;
}


// true only for that one number with the fixed code
function isDevCode(phoneNumber, otp) {
	return isDevPhone(phoneNumber) && String(otp) === OTP;
}


// the account, made the first time the app signs in with it
async function findOrCreateDevUser() {
	const User = require("../models/User");

	const existing = await User.findOne({ phoneNumber: PHONE_NUMBER });

	if (existing) return existing;

	try {
		return await User.create({ handleName: HANDLE_NAME, phoneNumber: PHONE_NUMBER });
	}
	catch (err) {
		// two requests at once: the other one made it
		if (err.code !== 11000) throw err;

		return User.findOne({ phoneNumber: PHONE_NUMBER });
	}
}


module.exports = { PHONE_NUMBER, OTP, HANDLE_NAME, isDevPhone, isDevCode, findOrCreateDevUser };
