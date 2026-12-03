const mongoose = require("mongoose");

const Group = require("../models/Group");
const ListItem = require("../models/ListItem");
const SavedList = require("../models/SavedList");
const { getCatalogItem } = require("../services/catalog");
const { recordAddition } = require("../services/itemHistory");
const { notifyItemsAdded, resetListCompleted } = require("../services/pushNotifications");
const { quantityError } = require("./listItemController");

const { UNITS, ITEM_STATUSES, CATALOG_ITEM_ID_PATTERN } = ListItem;
const { SAVED_LIST_NAME_MAX } = SavedList;


// Saving the list under a name, and putting a saved list back on the active one.
//
// US 12: the Group Creator and admins only, the same rule as the rest of the group's actions, and
// the same quantity rule. The active list holds one live row per catalog product, so an item already on
// it is not added twice: its quantity grows by the saved one instead.


// the group, the person and their role, or the answer that says why not
async function adminGroup(req, res) {

	const { groupId } = req.params;
	const userId = String(req.user.id);

	if (!mongoose.isValidObjectId(groupId)) {
		res.status(400).json({ error: "Invalid group ID." });
		return null;
	}

	const group = await Group.findById(groupId).select("members");

	if (!group) {
		res.status(404).json({ error: "Group not found." });
		return null;
	}

	const role = group.roleOf(userId);

	if (!role) {
		res.status(403).json({ error: "You are not a member of this group." });
		return null;
	}

	if (!Group.isAdminRole(role)) {
		res.status(403).json({ error: "Only group admins can save and reorder lists." });
		return null;
	}

	return { group, userId };
}


function toSummary(savedList) {
	return {
		id: String(savedList._id),
		name: savedList.name,
		itemCount: Array.isArray(savedList.items) ? savedList.items.length : 0,
		createdAt: savedList.createdAt,
	};
}


// POST /api/groups/:groupId/saved-lists
// body: { name: string }
// AC-1: the active list is kept under a name the group does not use yet.
const saveList = async (req, res) => {
	try {

		const found = await adminGroup(req, res);

		if (!found) return;

		const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";

		if (name === "") {
			return res.status(400).json({ error: "Give the saved list a name." });
		}

		if (name.length > SAVED_LIST_NAME_MAX) {
			return res.status(400).json({ error: `Name must be ${SAVED_LIST_NAME_MAX} characters or less.` });
		}

		// only the rows that are on the list to buy: a replaced row is history, not something to
		// shop again, and a snapshot of it would only be put back as a crossed-out row
		const rows = await ListItem.find({
			group: found.group._id,
			status: { $ne: ITEM_STATUSES.REPLACED },
		}).sort({ createdAt: 1 }).lean();

		if (rows.length === 0) {
			return res.status(400).json({ error: "There is nothing on the list to save.", code: "LIST_EMPTY" });
		}

		// AC-1: the name is the group's own, capitals and spaces aside. The unique index is what
		// guarantees it; this answers first, so a fresh database answers 409 before the index is built.
		const taken = await SavedList.exists({ group: found.group._id, nameKey: name.toLowerCase() });

		if (taken) {
			return res.status(409).json({ error: "This group already has a saved list with that name.", code: "NAME_TAKEN" });
		}

		const saved = await SavedList.create({
			group: found.group._id,
			name,
			createdBy: found.userId,
			items: rows.map((row) => ({
				catalogItemId: row.catalogItemId ?? undefined,
				customName: row.customName ?? undefined,
				customImage: row.customImage ?? undefined,
				customStore: row.customStore ?? undefined,
				quantity: row.quantity,
				unit: row.unit,
				status: row.status ?? ITEM_STATUSES.PENDING,
			})),
		});

		return res.status(201).json({
			message: "List saved",
			savedList: toSummary(saved),
		});

	}
	catch (err) {
		console.log(err);

		// AC-1: the unique index refused the name, so the group already has it
		if (err.code === 11000) {
			return res.status(409).json({ error: "This group already has a saved list with that name.", code: "NAME_TAKEN" });
		}

		if (err.name === "ValidationError") {
			return res.status(400).json({ error: err.message });
		}

		return res.status(500).json({ error: "Failed to save the list." });
	}
};


// GET /api/groups/:groupId/saved-lists
const getSavedLists = async (req, res) => {
	try {

		const found = await adminGroup(req, res);

		if (!found) return;

		// newest first; the id breaks a tie, so two lists saved in the same millisecond keep a stable order
		const lists = await SavedList.find({ group: found.group._id }).sort({ createdAt: -1, _id: -1 }).lean();

		return res.status(200).json({
			groupId: String(found.group._id),
			savedLists: lists.map(toSummary),
		});

	}
	catch (err) {
		console.log(err);
		return res.status(500).json({ error: "Failed to read the saved lists." });
	}
};


// GET /api/groups/:groupId/saved-lists/:savedListId
// AC-2 / AC-5: the list the admin picks, with what the review screen shows before it is put back
const getSavedList = async (req, res) => {
	try {

		const found = await adminGroup(req, res);

		if (!found) return;

		const { savedListId } = req.params;

		if (!mongoose.isValidObjectId(savedListId)) {
			return res.status(400).json({ error: "Invalid saved list ID." });
		}

		// the group is part of the filter, so an id from another group cannot be read through this one
		const savedList = await SavedList.findOne({ _id: savedListId, group: found.group._id }).lean();

		if (!savedList) {
			return res.status(404).json({ error: "Saved list not found." });
		}

		return res.status(200).json({
			id: String(savedList._id),
			name: savedList.name,
			createdAt: savedList.createdAt,
			// the same fields the active list sends, so the app draws it with the same card
			items: savedList.items.map((item) => ({
				catalogItemId: item.catalogItemId ?? null,
				customName: item.customName ?? null,
				customImage: item.customImage ?? null,
				customStore: item.customStore ?? null,
				quantity: item.quantity,
				unit: item.unit,
				catalogItem: item.catalogItemId ? getCatalogItem(item.catalogItemId) : null,
				status: item.status ?? ITEM_STATUSES.PENDING,
			})),
		});

	}
	catch (err) {
		console.log(err);
		return res.status(500).json({ error: "Failed to read the saved list." });
	}
};


// POST /api/groups/:groupId/saved-lists/:savedListId/reorder
// body: { items?: [{ catalogItemId, customName, quantity, unit }] } - the list after the review
//
// AC-3 / AC-4: every item, its quantity and its store go onto the active list, and the status the
// saved list had is not carried over: what a reorder puts there is pending, because it is to shop again.
const reorderSavedList = async (req, res) => {
	try {

		const found = await adminGroup(req, res);

		if (!found) return;

		const { savedListId } = req.params;

		if (!mongoose.isValidObjectId(savedListId)) {
			return res.status(400).json({ error: "Invalid saved list ID." });
		}

		const savedList = await SavedList.findOne({ _id: savedListId, group: found.group._id }).lean();

		if (!savedList) {
			return res.status(404).json({ error: "Saved list not found." });
		}

		// AC-5: the list as the admin reviewed it, or the saved one when the app sends none
		const reviewed = Array.isArray(req.body?.items) ? req.body.items : savedList.items;

		if (reviewed.length === 0) {
			return res.status(400).json({ error: "There is nothing to put on the list.", code: "LIST_EMPTY" });
		}

		const changes = [];

		for (const entry of reviewed) {

			const catalogItemId = typeof entry?.catalogItemId === "string" ? entry.catalogItemId.trim() : "";
			const customName = typeof entry?.customName === "string" ? entry.customName.trim() : "";
			const unit = entry?.unit ?? UNITS.PIECE;

			// the same rules an addition has (US 12 AC-03)
			const invalid = quantityError(entry?.quantity, unit);

			if (invalid) {
				return res.status(400).json({ error: invalid });
			}

			if (catalogItemId === "" && customName === "") {
				return res.status(400).json({ error: "Every item needs a catalog item or a name." });
			}

			if (catalogItemId !== "" && !CATALOG_ITEM_ID_PATTERN.test(catalogItemId)) {
				return res.status(400).json({ error: "A valid catalog item is required." });
			}

			changes.push({
				catalogItemId: catalogItemId || undefined,
				customName: customName || undefined,
				customImage: catalogItemId ? undefined : entry?.customImage ?? undefined,
				customStore: catalogItemId ? undefined : entry?.customStore ?? undefined,
				quantity: entry.quantity,
				unit,
			});
		}

		const existing = await ListItem.find({ group: found.group._id }).lean();
		const byCatalogId = new Map(
			existing.filter((row) => row.catalogItemId).map((row) => [row.catalogItemId, row])
		);

		let added = 0;
		let merged = 0;
		const kept = [];

		for (const change of changes) {

			const already = change.catalogItemId ? byCatalogId.get(change.catalogItemId) : undefined;

			if (already) {
				// the one row per product rule (US 12): a second row is not added. Two different
				// units cannot be added up, so that one is left out and counted instead.
				if (already.unit !== change.unit) {
					kept.push(change.catalogItemId);
					continue;
				}

				// US 31 AC-4: a bigger amount is a different thing to check, so the row goes back to
				// pending and is marked again. What came with the mark is cleared with it.
				const update = { $inc: { quantity: change.quantity } };

				if (change.quantity > 0) {
					update.$set = {
						status: ITEM_STATUSES.PENDING,
						replacementText: null,
						statusUpdatedBy: null,
						statusUpdatedAt: null,
					};
				}

				await ListItem.updateOne({ _id: already._id }, update);
				merged += 1;
				continue;
			}

			const row = await ListItem.create({
				group: found.group._id,
				catalogItemId: change.catalogItemId,
				customName: change.customName,
				customImage: change.customImage,
				customStore: change.customStore,
				quantity: change.quantity,
				unit: change.unit,
				addedBy: found.userId,
			});

			// the same history an addition records, so the AI suggestions see it too
			await recordAddition(row);
			added += 1;
		}

		// US 21: a new pending item reopens a completed list
		await resetListCompleted(found.group._id);

		// US 18: tell the other members, and only when something was added
		if (added > 0) notifyItemsAdded(found.group._id, found.userId);

		return res.status(200).json({
			message: "List reordered",
			added,
			merged,
			kept,
			itemCount: added + merged,
		});

	}
	catch (err) {
		console.log(err);

		if (err.code === 11000) {
			return res.status(409).json({ error: "This item is already on the list." });
		}

		if (err.name === "ValidationError") {
			return res.status(400).json({ error: err.message });
		}

		return res.status(500).json({ error: "Failed to reorder the list." });
	}
};

// DELETE /api/groups/:groupId/saved-lists/:savedListId
// body: { confirmed: true }
//
// The saved list is a snapshot of a past list, so deleting one never touches the active list: only the
// name it was kept under goes. Like deleting a group (US 08), the app must have asked first and the answer
// is refused without confirmed: true.
const deleteSavedList = async (req, res) => {
	try {

		const found = await adminGroup(req, res);

		if (!found) return;

		const { savedListId } = req.params;

		if (!mongoose.isValidObjectId(savedListId)) {
			return res.status(400).json({ error: "Invalid saved list ID." });
		}

		if (!req.body || req.body.confirmed !== true) {
			return res.status(400).json({
				error: "Confirm that you want to delete this saved list.",
				code: "CONFIRMATION_REQUIRED",
			});
		}

		// the group is part of the filter, so an id from another group cannot be deleted through this one
		const deleted = await SavedList.findOneAndDelete({ _id: savedListId, group: found.group._id }).lean();

		if (!deleted) {
			return res.status(404).json({ error: "Saved list not found." });
		}

		return res.status(200).json({
			message: "Saved list deleted",
			name: deleted.name,
		});

	}
	catch (err) {
		console.log(err);
		return res.status(500).json({ error: "Failed to delete the saved list." });
	}
};


module.exports = { saveList, getSavedLists, getSavedList, reorderSavedList, deleteSavedList };
