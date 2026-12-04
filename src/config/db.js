const mongoose = require("mongoose");
const dns = require("dns");

// Optional: some networks can't resolve the Atlas address with their own DNS.
// If yours can't, set DNS_SERVERS in .env (e.g. DNS_SERVERS=1.1.1.1,8.8.8.8).
if (process.env.DNS_SERVERS) {
	dns.setServers(process.env.DNS_SERVERS.split(",").map((s) => s.trim()));
}


// US 12: a database from before this rule can hold more than one live row for the same product on one
// list, because the app used to allow it. The unique index cannot be built until they are gone, so they are
// removed here, once, at startup, and the index is built afterwards.
//
// The row that stays is the first one the member added; the later ones are the duplicates a stale screen or
// a double tap left behind. A "found" mark on a duplicate is carried over to the row that stays, so the
// member's basket is not silently emptied, and every removed row is logged in full, so anything that was not
// a duplicate after all can be put back by hand. Only ListItem rows are touched: ItemHistory is the model's
// data and is never removed here.
async function removeDuplicateListItems() {
	const ListItem = require("../models/ListItem");
	const { ITEM_STATUSES } = ListItem;

	const duplicates = await ListItem.aggregate([
		{ $match: { catalogItemId: { $exists: true }, status: { $in: Object.values(ITEM_STATUSES).filter((status) => status !== ITEM_STATUSES.REPLACED) } } },
		// oldest first, so ids[0] is the row the member added first
		{ $sort: { group: 1, catalogItemId: 1, createdAt: 1, _id: 1 } },
		{ $group: { _id: { group: "$group", catalogItemId: "$catalogItemId" }, ids: { $push: "$_id" }, n: { $sum: 1 } } },
		{ $match: { n: { $gt: 1 } } },
	]);

	let removed = 0;

	for (const duplicate of duplicates) {
		const [keepId, ...extraIds] = duplicate.ids;

		const extras = await ListItem.find({ _id: { $in: extraIds } }).lean();

		// a duplicate the member had marked found is the basket, and that must not be lost
		const found = extras.find((row) => row.status === ITEM_STATUSES.FOUND);

		if (found) {
			await ListItem.updateOne(
				{ _id: keepId },
				{ $set: {
					status: ITEM_STATUSES.FOUND,
					statusUpdatedBy: found.statusUpdatedBy ?? null,
					statusUpdatedAt: found.statusUpdatedAt ?? null,
				} }
			);
		}

		console.error(
			`[US 12] removing ${extraIds.length} duplicate row(s) of ${duplicate._id.catalogItemId} in group ${duplicate._id.group}, kept ${keepId}:`,
			JSON.stringify(extras)
		);

		await ListItem.deleteMany({ _id: { $in: extraIds } });
		removed += extraIds.length;
	}

	if (removed > 0) {
		console.log(`[US 12] removed ${removed} duplicate row(s), so one row per product can be enforced`);
	}

	return removed;
}


// US 12: the unique index behind one live row per product is built here, once the connection is up.
// A database that still holds duplicate rows cannot build it: MongoDB refuses with E11000, so they are
// removed and the build is tried once more. Anything else that stops the build (85 / 86, or no permission
// to create an index) is logged with what to fix, and the server starts anyway: the check in the controller
// still answers 409 for every case except two requests arriving in the same instant.
async function buildListItemIndexes() {
	const ListItem = require("../models/ListItem");

	try {
		await ListItem.createIndexes();
		return;
	}
	catch (err) {
		if (err.code !== 11000) {
			console.error(
				"[US 12] could not build the one-row-per-product index:", err.message, "\n" +
				"         If an index with that name already exists, drop it once:\n" +
				"           db.listitems.dropIndex(\"group_1_catalogItemId_1\")\n" +
				"         Until then only the check in the controller applies."
			);

			return;
		}
	}

	try {
		await removeDuplicateListItems();
		await ListItem.createIndexes();
	}
	catch (err) {
		console.error(
			"[US 12] could not build the one-row-per-product index after removing the duplicates:",
			err.message, "\n         Until then only the check in the controller applies."
		);
	}
}

// US 24: a saved list name is unique inside its group. The collection is new, so it cannot hold
// a name twice; the index is built here too, so the 409 does not wait for a first write.
async function buildSavedListIndexes() {
	const SavedList = require("../models/SavedList");

	try {
		await SavedList.createIndexes();
	}
	catch (err) {
		console.error(
			"[US 24] could not build the saved-list name index:", err.message, "\n" +
			"         Until then only the check in the controller applies."
		);
	}
}




const connectDB = async () => {
	try {
		
		await mongoose.connect(process.env.MONGO_URI);
		console.log("MongoDB atlas connected");

		await buildListItemIndexes();
		await buildSavedListIndexes();
	}
	catch(err) {
		console.error("Failed to connect to DB: ", err);
		process.exit(1);
	}

}

module.exports = connectDB;
// the index build on its own, so the check that it never stops the API can be run directly
module.exports.buildListItemIndexes = buildListItemIndexes;
module.exports.removeDuplicateListItems = removeDuplicateListItems;
