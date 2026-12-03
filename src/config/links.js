// US 06 — the address a shared invite link starts with.
//
// The link is sent to someone who is not on this machine, so a path on its own is useless to them: it has
// to name the server the app talks to. There are two addresses, because the development server is reached on
// this machine's address on the local network and the deployed one does not exist yet:
//
//   INVITE_LINK_DEV    this machine on the LAN, e.g. http://192.168.1.20:3000
//   INVITE_LINK_PROD   the deployed address, empty until we deploy
//
// NODE_ENV picks one: production uses INVITE_LINK_PROD, anything else uses INVITE_LINK_DEV. An address that
// is empty or is not an http(s) address is not guessed at: the link keeps the path only, which still works on
// this machine, and the log says which value to set.

const INVITE_PATH = "/api/groups/join/";

// The app's own scheme, the "scheme" in Qadhely_Frontend/app.json. The invite page's button opens the app
// with it, and the app routes it to /join/<token>, which finishes the join. It has to stay the same as app.json:
// a scheme that no app registers opens nothing, and the page cannot tell, so a test cannot catch it either.
const APP_SCHEME = "qadhelyfrontend";

// an http(s) origin, optionally under a path for a deployment that is not at the root
const ORIGIN_PATTERN = /^https?:\/\/[^/\s]+(\/[^\s]*)?$/i;

// said once per process: a log line for every shared link would bury everything else
let warned = false;


function warnOnce(message) {
	if (warned) return;

	warned = true;
	console.warn(message);
}


// the address for the environment this process runs in, or "" when there is none to use
function inviteOrigin() {
	const name = process.env.NODE_ENV === "production" ? "INVITE_LINK_PROD" : "INVITE_LINK_DEV";
	const value = (process.env[name] ?? "").trim().replace(/\/+$/, "");

	if (value === "") {
		warnOnce(`[US 06] ${name} is empty, so a shared invite link keeps the path only and will not open from another phone.`);

		return "";
	}

	if (!ORIGIN_PATTERN.test(value)) {
		warnOnce(`[US 06] ${name} is "${value}", which is not an http(s) address, so a shared invite link keeps the path only.`);

		return "";
	}

	return value;
}


// the link the app shares for a group: the server's address, then the path the join endpoint answers on
function inviteLinkFor(inviteToken) {
	return `${inviteOrigin()}${INVITE_PATH}${inviteToken}`;
}


// the address the invite page's button opens: the app itself, not the API
function appJoinLinkFor(inviteToken) {
	return `${APP_SCHEME}://join/${inviteToken}`;
}


module.exports = { inviteLinkFor, inviteOrigin, appJoinLinkFor, INVITE_PATH, APP_SCHEME };
