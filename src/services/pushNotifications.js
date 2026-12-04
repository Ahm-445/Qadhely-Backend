const User = require("../models/User");
const Group = require("../models/Group");
const ListItem = require("../models/ListItem");
const { getCatalogItem } = require("./catalog");


// Expo push service. The app registers "ExponentPushToken[...]" tokens through POST /api/devices
// (see devicesController), and they live in User.pushTokens.
const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const EXPO_BATCH_MAX = 100; // Expo accepts at most 100 messages per request
const EXPO_TIMEOUT_MS = 10000;

// A ticket only says Expo accepted the message. Whether Firebase accepted it is in the receipt,
// which Expo says to read about 15 minutes after sending and keeps for 24 hours.
const EXPO_RECEIPTS_URL = "https://exp.host/--/api/v2/push/getReceipts";
const EXPO_RECEIPTS_MAX = 1000; // Expo accepts at most 1000 ids per request
const RECEIPT_DELAY_MS = 15 * 60 * 1000;

// the Android channel the app creates (services/pushNotifications.ts in the app)
const ANDROID_CHANNEL_ID = "default";

// US 21: the roles that get "list completed" (the Group Creator has admin privileges)
const ADMIN_ROLES = [Group.ROLES.CREATOR, Group.ROLES.ADMIN];
const { ITEM_STATUSES } = ListItem;

// only well-formed Expo tokens are sent to; anything else would just come back as an error
const EXPO_TOKEN_PATTERN = /^(Exponent|Expo)PushToken\[.+\]$/;

// US 18: members are told about new items only if more than this long has passed
// since the previous item was added to the same group
const ITEMS_ADDED_WINDOW_MS = 5 * 60 * 1000;

const NOTIFICATION_TYPES = Object.freeze({
        ITEMS_ADDED: "items_added",
        LIST_COMPLETED: "list_completed",
        ITEM_NOT_FOUND: "item_not_found",
	// US 19, US 20
	ITEM_REMOVED: "item_removed",
	ITEM_MODIFIED: "item_modified",
});

// US 21: a replacement is created a moment after the item it replaces is marked "replaced". Within
// this long, a replaced item whose replacement is not there yet counts as still open.
const REPLACEMENT_GRACE_MS = 30 * 1000;


// Notification jobs run after the request that started them has been answered. They are tracked
// so that a test (or a graceful shutdown) can wait until every one of them has finished.
const pendingJobs = new Set();

function track(job) {
	pendingJobs.add(job);

	const done = () => pendingJobs.delete(job);
	job.then(done, done);

	return job;
}

async function whenNotificationsIdle() {
	while (pendingJobs.size > 0) {
		await Promise.allSettled([...pendingJobs]);
	}
}


// POSTs JSON to Expo and returns { ok, status, body }. Rejects on a network error or a timeout.
async function postToExpo(url, payload) {

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), EXPO_TIMEOUT_MS);

	try {
		const response = await fetch(url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json",
			},
			body: JSON.stringify(payload),
			signal: controller.signal,
		});

		return { ok: response.ok, status: response.status, body: await response.json().catch(() => null) };
	}
	finally {
		clearTimeout(timer);
	}
}


// the app was uninstalled or the token expired: stop sending to it
async function removeDeadTokens(tokens) {
	await User.updateMany(
		{ pushTokens: { $in: tokens } },
		{ $pull: { pushTokens: { $in: tokens } } }
	);
}


/**
 * Reads the receipts of accepted messages (a Map of ticket id -> push token). Tokens reported as
 * DeviceNotRegistered are removed; every other error (InvalidCredentials or MismatchSenderId mean
 * the Firebase setup is wrong) is logged. Never throws.
 */
async function checkReceipts(tokensByTicket) {

	const ids = [...tokensByTicket.keys()];
	const deadTokens = new Set();

	for (let start = 0; start < ids.length; start += EXPO_RECEIPTS_MAX) {

		try {

			const { ok, status, body } = await postToExpo(EXPO_RECEIPTS_URL, { ids: ids.slice(start, start + EXPO_RECEIPTS_MAX) });

			if (!ok) {
				console.error("Expo receipt request failed:", status);
				continue;
			}

			for (const [id, receipt] of Object.entries(body?.data || {})) {

				if (receipt?.status !== "error") continue;

				if (receipt.details?.error === "DeviceNotRegistered" && tokensByTicket.has(id)) {
					deadTokens.add(tokensByTicket.get(id));
				}
				else {
					console.error("Expo push receipt error:", receipt.details?.error || receipt.message || "unknown");
				}
			}
		}
		catch (err) {
			console.error("Expo receipt check failed:", err.message);
		}
	}

	try {
		if (deadTokens.size > 0) await removeDeadTokens([...deadTokens]);
	}
	catch (err) {
		console.error("Failed to remove dead push tokens:", err.message);
	}

	return { deadTokens: deadTokens.size };
}


// Kept in memory on purpose: a restart loses the pending checks, and a dead token is then
// found the next time something is sent to it. unref: a waiting check never keeps Node running.
function scheduleReceiptCheck(tokensByTicket) {

	if (tokensByTicket.size === 0) return;

	setTimeout(() => track(checkReceipts(tokensByTicket)), RECEIPT_DELAY_MS).unref();
}


// Sends messages to Expo in batches of 100 and returns the tokens Expo says are no longer valid.
// A batch that fails (network, timeout, HTTP error, unreadable answer) is logged and skipped:
// the other batches are still sent, and nothing here throws.
async function sendToExpo(messages) {

	const deadTokens = new Set();
	const tokensByTicket = new Map();

	for (let start = 0; start < messages.length; start += EXPO_BATCH_MAX) {

		const batch = messages.slice(start, start + EXPO_BATCH_MAX);

		try {

			const { ok, status, body } = await postToExpo(EXPO_PUSH_URL, batch);

			if (!ok) {
				console.error("Expo push request failed:", status);
				continue;
			}

			// tickets come back in the same order as the messages of the batch
			const tickets = Array.isArray(body?.data) ? body.data : [];

			tickets.forEach((ticket, index) => {

				if (ticket?.status === "ok" && typeof ticket.id === "string" && batch[index]) {
					tokensByTicket.set(ticket.id, batch[index].to);
				}

				if (ticket?.status !== "error") return;

				if (ticket.details?.error === "DeviceNotRegistered" && batch[index]) {
					deadTokens.add(batch[index].to);
				}
				else {
					console.error("Expo push ticket error:", ticket.details?.error || ticket.message || "unknown");
				}
			});

		}
		catch (err) {
			console.error("Expo push batch failed:", err.message);
		}
	}

	scheduleReceiptCheck(tokensByTicket);

	return [...deadTokens];
}


/**
 * For testing with a single phone: PUSH_NOTIFY_SELF=true in .env also sends a notification to the
 * person who made the change (US 18 normally skips them). It is dead unless NODE_ENV is exactly
 * "development", which is what src/.env sets on a development machine: not "anything but
 * production", because a deploy that forgot NODE_ENV would then be open to it, and a phone
 * must never be told about its own action.
 * Read on every call, so a test can turn it on and off.
 */
function notifiesSelfForTesting() {
	return process.env.PUSH_NOTIFY_SELF === "true" && process.env.NODE_ENV === "development";
}


/**
 * Sends one push message to every registered device of every member of the group except the
 * person who made the change (actorId), unless notifiesSelfForTesting() is on.
 *
 * `data` is what travels with the notification (the app reads it when the notification is
 * tapped). Pass a function to build it per recipient from the member ({ user, role }).
 * `roles` (optional) limits the recipients to members with one of those roles; by default every
 * member is a recipient.
 *
 * Tokens are deduplicated, and tokens Expo reports as DeviceNotRegistered are removed from the
 * users who held them. Never throws: a failed notification must not fail the request behind it.
 * `group` is a plain object: { name, members: [{ user, role }] }.
 */
async function notifyGroupMembers(group, actorId, { title, body, data, roles }) {

	try {

		const includeActor = notifiesSelfForTesting();

		const recipients = (group.members || []).filter((member) =>
			(includeActor || String(member.user) !== String(actorId)) && (!roles || roles.includes(member.role))
		);

		if (recipients.length === 0) return { messages: 0, deadTokens: 0 };

		const users = await User.find({ _id: { $in: recipients.map((member) => member.user) } })
			.select("pushTokens")
			.lean();

		const tokensByUser = new Map(users.map((user) => [String(user._id), user.pushTokens || []]));

		const seen = new Set();
		const messages = [];

		for (const member of recipients) {

			for (const token of tokensByUser.get(String(member.user)) || []) {

				if (typeof token !== "string" || !EXPO_TOKEN_PATTERN.test(token) || seen.has(token)) continue;

				seen.add(token);

				messages.push({
					to: token,
					title,
					body,
					data: typeof data === "function" ? data(member) : data,
					sound: "default",
					channelId: ANDROID_CHANNEL_ID,
					priority: "high",
				});
			}
		}

		if (messages.length === 0) return { messages: 0, deadTokens: 0 };

		const deadTokens = await sendToExpo(messages);

		if (deadTokens.length > 0) await removeDeadTokens(deadTokens);

		return { messages: messages.length, deadTokens: deadTokens.length };

	}
	catch (err) {
		console.error("Failed to send group notification:", err.message);
		return { messages: 0, deadTokens: 0, failed: true };
	}
}


/**
 * US 18 AC-01: "more than 5 minutes since the last addition". The very first addition always
 * qualifies, and exactly 5 minutes does not.
 */
function isItemsAddedNotificationDue(previousAddedAt, now) {

	if (!previousAddedAt) return true;

	const previous = new Date(previousAddedAt).getTime();

	if (Number.isNaN(previous)) return true;

	return now.getTime() - previous > ITEMS_ADDED_WINDOW_MS;
}


async function runItemsAdded(groupId, actorId, now) {

	try {

		// One atomic step records this addition AND returns the group as it was just before it, so
		// the previous timestamp decides eligibility. MongoDB applies updates to a single document
		// one at a time: of several additions at once, only the first sees an old timestamp, and
		// every other one sees the timestamp the first just wrote. $max keeps the timestamp from
		// ever moving backwards. updatedAt is left alone: an addition is not an edit of the group.
		const group = await Group.findOneAndUpdate(
			{ _id: groupId },
			{ $max: { lastItemAddedAt: now } },
			{ returnDocument: "before", projection: "name members lastItemAddedAt", lean: true, timestamps: false }
		);

		if (!group) return { eligible: false, messages: 0, deadTokens: 0 };

		if (!isItemsAddedNotificationDue(group.lastItemAddedAt, now)) {
			return { eligible: false, messages: 0, deadTokens: 0 };
		}

		const memberCount = group.members.length;

		const result = await notifyGroupMembers(group, actorId, {
			title: group.name,
			body: "New items were added to the shopping list.",
			// US 18 AC-02: what the app needs to open this group for this recipient
			data: (member) => ({
				type: NOTIFICATION_TYPES.ITEMS_ADDED,
				groupId: String(group._id),
				groupName: group.name,
				myRole: member.role,
				memberCount,
			}),
		});

		return { eligible: true, ...result };

	}
	catch (err) {
		console.error("Failed to process the items-added notification:", err.message);
		return { eligible: false, messages: 0, deadTokens: 0, failed: true };
	}
}


/**
 * US 18: call this after an item has been saved to the group's list. It decides whether the
 * other members are due a notification, and sends it. Never rejects and never throws, so the
 * caller can start it without waiting for it. `now` is only for tests.
 */
function notifyItemsAdded(groupId, actorId, now = new Date()) {
	return track(runItemsAdded(groupId, actorId, now));
}


/**
 * US 21: the list is complete when every item has been marked: found, not found, or replaced (a
 * replaced item is resolved; its replacement is an item of its own and has to be marked too). It
 * needs at least one found or not-found item, so an empty list, or one holding only replaced items,
 * is never complete. Pending and old status-less items keep it open. This is the same rule as
 * Complete list. Returns { complete, notFound }, notFound being how many items were not found.
 */
async function listCompletion(groupId, now = new Date()) {

	const open = { complete: false, notFound: 0 };
	const items = await ListItem.find({ group: groupId }).select("status replacedBy statusUpdatedAt").lean();
	const ids = new Set(items.map((item) => String(item._id)));

	let marked = 0;
	let notFound = 0;

	for (const item of items) {

		if (item.status === ITEM_STATUSES.FOUND || item.status === ITEM_STATUSES.NOT_FOUND) {
			marked += 1;
			if (item.status === ITEM_STATUSES.NOT_FOUND) notFound += 1;
			continue;
		}

		if (item.status !== ITEM_STATUSES.REPLACED) return open;

		// replaced a moment ago and the replacement has not been saved yet: not resolved
		const replacementMissing = !item.replacedBy || !ids.has(String(item.replacedBy));
		const recent = !item.statusUpdatedAt || now.getTime() - new Date(item.statusUpdatedAt).getTime() < REPLACEMENT_GRACE_MS;

		if (replacementMissing && recent) return open;
	}

	return marked > 0 ? { complete: true, notFound } : open;
}


async function isListComplete(groupId, now = new Date()) {
	return (await listCompletion(groupId, now)).complete;
}


// "The shopping list is completed." and, when some items were not found, what to do about them
function completedText(notFound) {
	if (notFound === 0) return "The shopping list is completed.";
	const one = notFound === 1;
	return `The shopping list is completed. ${notFound} item${one ? " was" : "s were"} not found: replace or remove ${one ? "it" : "them"}.`;
}


/**
 * US 21: the list is no longer complete (an item was added, replaced or marked again), so the next
 * completion may notify again. Call it after the change has been saved. Never throws.
 */
async function resetListCompleted(groupId) {

	try {
		await Group.updateOne(
			{ _id: groupId, listCompletedNotifiedAt: { $ne: null } },
			{ $set: { listCompletedNotifiedAt: null } },
			{ timestamps: false }
		);
	}
	catch (err) {
		console.error("Failed to reset the list-completed marker:", err.message);
	}
}


async function runListCompleted(groupId, now) {

	let claimed = false;

	try {

		if (!(await isListComplete(groupId, now))) return { eligible: false, messages: 0, deadTokens: 0 };

		// One atomic step claims this completion: of several final marks at once only one finds the
		// marker empty. The marker is cleared again by every change that reopens the list.
		const group = await Group.findOneAndUpdate(
			{ _id: groupId, listCompletedNotifiedAt: null },
			{ $set: { listCompletedNotifiedAt: now } },
			{ returnDocument: "after", projection: "name members", lean: true, timestamps: false }
		);

		if (!group) return { eligible: false, messages: 0, deadTokens: 0 };

		claimed = true;

		// a change that reopened the list between the first check and the claim may have cleared the
		// marker before we set it: look again, and give the claim back if the list is open
		const completion = await listCompletion(groupId, now);

		if (!completion.complete) {
			await Group.updateOne({ _id: groupId, listCompletedNotifiedAt: now }, { $set: { listCompletedNotifiedAt: null } }, { timestamps: false });
			return { eligible: false, messages: 0, deadTokens: 0 };
		}

		const memberCount = group.members.length;

		const result = await notifyGroupMembers(group, null, {
			title: group.name,
			body: completedText(completion.notFound),
			roles: ADMIN_ROLES,
			data: (member) => ({
				type: NOTIFICATION_TYPES.LIST_COMPLETED,
				groupId: String(group._id),
				groupName: group.name,
				myRole: member.role,
				memberCount,
				notFoundCount: completion.notFound,
			}),
		});

		return { eligible: true, ...result };

	}
	catch (err) {
		console.error("Failed to process the list-completed notification:", err.message);

		if (claimed) {
			await Group.updateOne({ _id: groupId, listCompletedNotifiedAt: now }, { $set: { listCompletedNotifiedAt: null } }, { timestamps: false }).catch(() => {});
		}

		return { eligible: false, messages: 0, deadTokens: 0, failed: true };
	}
}


/**
 * US 21: call this after an item has been marked found or not found. If that completed the list,
 * the group's creator and admins (the person who marked it included) are told once; the message
 * says how many items were not found. Never rejects, so the
 * caller can start it without waiting. `now` is only for tests.
 */
function notifyListCompleted(groupId, now = new Date()) {
	return track(runListCompleted(groupId, now));
}

// US 17: notify group creators and admins when an item is marked not found.
async function runItemNotFound(groupId, itemId, itemName, replacementText) {
        try {
                const group = await Group.findById(groupId)
                        .select("name members")
                        .lean();

                if (!group) return { messages: 0, deadTokens: 0 };

                return await notifyGroupMembers(group, null, {
                        title: "Item not found",
                        body: `${itemName} was marked as not found.`,
                        roles: ADMIN_ROLES,
                        // the group fields are what the app needs to open this group on a tap
                        data: (member) => ({
                                type: NOTIFICATION_TYPES.ITEM_NOT_FOUND,
                                groupId: String(groupId),
                                groupName: group.name,
                                myRole: member.role,
                                memberCount: group.members.length,
                                itemId: String(itemId),
                                itemName,
                                replacementText: replacementText || null,
                        }),
                });
        }
        catch (err) {
                console.error("Failed to send item-not-found notification:", err.message);
                return { messages: 0, deadTokens: 0, failed: true };
        }
}

function notifyItemNotFound(groupId, itemId, itemName, replacementText = null) {
        return track(runItemNotFound(groupId, itemId, itemName, replacementText));
}

// ---------------------------------------------------------------- US 19, US 20

// the name the list shows for an item: its catalog name, or the name of a custom request
function itemNameOf(item) {
	return (item.catalogItemId && getCatalogItem(item.catalogItemId)?.name_en) || item.customName || "An item";
}


// every member except the one who made the change, with what the app needs to open the group
async function runItemChange(groupId, actorId, type, body, extra) {

	try {
		const group = await Group.findById(groupId).select("name members").lean();

		if (!group) return { messages: 0, deadTokens: 0 };

		const memberCount = group.members.length;

		return await notifyGroupMembers(group, actorId, {
			title: group.name,
			body,
			data: (member) => ({
				type,
				groupId: String(group._id),
				groupName: group.name,
				myRole: member.role,
				memberCount,
				...extra,
			}),
		});
	}
	catch (err) {
		console.error(`Failed to send the ${type} notification:`, err.message);
		return { messages: 0, deadTokens: 0, failed: true };
	}
}


/**
 * US 19: call after an item was removed from the list (`item` is the removed row). Tells the other
 * members which item it was. Never rejects, so the caller can start it without waiting.
 */
function notifyItemRemoved(groupId, actorId, item) {
	const itemName = itemNameOf(item);

	return track(runItemChange(groupId, actorId, NOTIFICATION_TYPES.ITEM_REMOVED, `${itemName} was removed from the list.`, {
		itemId: String(item._id),
		itemName,
	}));
}


/**
 * US 20: call after an item's quantity or unit changed. `previous` is { quantity, unit } before the
 * change; nothing is sent when neither changed. Never rejects.
 */
function notifyItemModified(groupId, actorId, item, previous) {
	if (previous && Number(previous.quantity) === Number(item.quantity) && previous.unit === item.unit) {
		return track(Promise.resolve({ messages: 0, deadTokens: 0, unchanged: true }));
	}

	const itemName = itemNameOf(item);
	const from = previous ? `${previous.quantity} ${previous.unit}` : null;
	const to = `${item.quantity} ${item.unit}`;

	return track(runItemChange(groupId, actorId, NOTIFICATION_TYPES.ITEM_MODIFIED,
		from ? `${itemName} was changed from ${from} to ${to}.` : `${itemName} was changed to ${to}.`, {
			itemId: String(item._id),
			itemName,
			quantity: item.quantity,
			unit: item.unit,
		}));
}


module.exports = {
	notifyItemsAdded,
	notifyListCompleted,
	notifyItemNotFound,
	notifyItemRemoved,
	notifyItemModified,
	resetListCompleted,
	isListComplete,
	notifyGroupMembers,
	checkReceipts,
	isItemsAddedNotificationDue,
	whenNotificationsIdle,
	NOTIFICATION_TYPES,
	ITEMS_ADDED_WINDOW_MS,
	EXPO_PUSH_URL,
	EXPO_RECEIPTS_URL,
	EXPO_BATCH_MAX,
	EXPO_RECEIPTS_MAX,
	RECEIPT_DELAY_MS,
};
