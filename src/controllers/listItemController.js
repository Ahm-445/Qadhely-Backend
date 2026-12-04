const mongoose = require("mongoose");

const Group = require("../models/Group");
const ListItem = require("../models/ListItem");
const { notifyItemsAdded, notifyItemModified, resetListCompleted } = require("../services/pushNotifications");
const { recordAddition } = require("../services/itemHistory");
const { UNITS, ITEM_STATUSES, CATALOG_ITEM_ID_PATTERN, CATALOG_ITEM_ID_MAX } = ListItem;
const { getCatalogItem } = require("../services/catalog");


// shape sent to the app
function toListItemResponse(item, groupId) {
	return {
		id: String(item._id),
		groupId: String(groupId),
		catalogItemId: item.catalogItemId ?? null,
		quantity: item.quantity,
		unit: item.unit,
		addedBy: String(item.addedBy),
		customName: item.customName,
		customImage: item.customImage,
		customStore: item.customStore,
		// US 15: the name, image and store the list shows; null for a custom request
		catalogItem: item.catalogItemId ? getCatalogItem(item.catalogItemId) : null,
		createdAt: item.createdAt,
		// US 16: found / not found and the suggested replacement
		...ListItem.statusFields(item),
	};
}


// US 12 AC-03 and US 14 AC-04: null when the unit and quantity are valid, otherwise the message
function quantityError(quantity, unit) {
	if (!Object.values(UNITS).includes(unit)) {
		return `Unit must be one of ${Object.values(UNITS).join(", ")}.`;
	}

	// an item with nothing to buy is not an item, so a quantity is above 0
	if (typeof quantity !== "number" || !Number.isFinite(quantity) || quantity <= 0) {
		return "Enter a quantity above 0.";
	}

	// a decimal point is allowed only by weight
	if (unit !== UNITS.KG && !Number.isInteger(quantity)) {
		return "Quantity must be a whole number unless the unit is kg.";
	}

	return null;
}


// US 12: one list holds one live row per catalog product. The rule is enforced here, on the server,
// rather than in the app, so a stale search result, a double tap, or a Telegram addition cannot add the
// second row either — the member edits the row that is already there (US 14) instead.
//
// A row with status "replaced" is US 22 history: its product was superseded by the replacement, so it is
// not a live row and does not block the product from being added again.
async function findOnList(groupId, catalogItemId, exceptId = null) {
	const query = {
		group: groupId,
		catalogItemId,
		status: { $ne: ITEM_STATUSES.REPLACED },
	};

	// the replace flow checks its own row: replacing an item with the same product is not a duplicate
	if (exceptId) {
		query._id = { $ne: exceptId };
	}

	return ListItem.findOne(query).select("_id").lean();
}


// "Milk is already on the list. Edit its quantity instead of adding it again."
function alreadyOnListError(catalogItemId, advice = "Edit its quantity instead of adding it again.") {
	const name = getCatalogItem(catalogItemId)?.name_en ?? "This item";

	return `${name} is already on the list. ${advice}`;
}


// POST /api/groups/:groupId/items
// body: { catalogItemId: string, quantity: number, unit?: "kg" | "piece" | "box" }
// US 12 AC-01: stores the catalog item on the group's list.
// US 12 AC-02: only the Group Creator and admins can add; everyone else gets 403.
// US 12 AC-03: a whole number unless the unit is kg; the unit is one of the three.
// US 12 AC-04: the group has to exist.
const addListItem = async (req, res) => {
	try {

		const { groupId } = req.params;
		const userId = String(req.user.id);
		const { catalogItemId, quantity, unit = UNITS.PIECE } = req.body || {};

		if (!mongoose.isValidObjectId(groupId)) {
			return res.status(400).json({ error: "Invalid group ID." });
		}

		const group = await Group.findById(groupId).select("members");

		if (!group) {
			return res.status(404).json({ error: "Group not found." });
		}

		// US 12 AC-02: the same rule as the Add Items tab
		const role = group.roleOf(userId);

		if (!role) {
			return res.status(403).json({ error: "You are not a member of this group." });
		}

		if (!Group.isAdminRole(role)) {
			return res.status(403).json({ error: "Only group admins can add items." });
		}

		// the catalog teammate owns the catalog; here the id only has to be well formed
		const catalogId = typeof catalogItemId === "string" ? catalogItemId.trim() : "";

		if (!CATALOG_ITEM_ID_PATTERN.test(catalogId) || catalogId.length > CATALOG_ITEM_ID_MAX) {
			return res.status(400).json({ error: "A valid catalog item is required." });
		}

		const invalid = quantityError(quantity, unit);

		if (invalid) {
			return res.status(400).json({ error: invalid });
		}

		// US 12: the product is on this list already, so the member edits that row instead
		if (await findOnList(group._id, catalogId)) {
			return res.status(409).json({ error: alreadyOnListError(catalogId) });
		}

		const item = await ListItem.create({
			group: group._id,
			catalogItemId: catalogId,
			quantity,
			unit,
			addedBy: userId,
		});

		// the append-only history the AI suggestions read: this item was added, with no trip yet
		await recordAddition(item);

		// US 21: a new pending item reopens a completed list
		await resetListCompleted(group._id);

		// US 18: tell the other members if this is the first item in over 5 minutes. Started only now
		// that the item is saved, and not awaited: it never throws, and a slow or failing push
		// service must not delay or fail this response.
		notifyItemsAdded(group._id, userId);

		return res.status(201).json({
			message: "Item added",
			item: toListItemResponse(item, group._id),
		});

	}
	catch (err) {
		console.log(err);

		// US 12: the unique index refused the row, so a request that arrived at the same moment
		// stored the product first — the same 409 the check above gives, not a 500
		if (err.code === 11000) {
			const attempted = typeof req.body?.catalogItemId === "string" ? req.body.catalogItemId : "";

			return res.status(409).json({ error: alreadyOnListError(attempted) });
		}

		if (err.name === "ValidationError") {
			return res.status(400).json({ error: err.message });
		}

		res.status(500).json({ error: "Failed to add the item." });
	}
};


// PATCH /api/groups/:groupId/items/:itemId
// body: { quantity: number, unit: "kg" | "piece" | "box" }
// US 14 AC-02: saves the new quantity and unit of an item on the group's list.
// US 14 AC-04: an invalid quantity or unit gets 400 and changes nothing.
// Only the Group Creator and admins can modify (NFR-10); an item of another group is "not found".
const updateListItem = async (req, res) => {
	try {

		const { groupId, itemId } = req.params;
		const userId = String(req.user.id);
		const { quantity, unit } = req.body || {};

		if (!mongoose.isValidObjectId(groupId)) {
			return res.status(400).json({ error: "Invalid group ID." });
		}

		if (!mongoose.isValidObjectId(itemId)) {
			return res.status(400).json({ error: "Invalid item ID." });
		}

		const group = await Group.findById(groupId).select("members");

		if (!group) {
			return res.status(404).json({ error: "Group not found." });
		}

		const role = group.roleOf(userId);

		if (!role) {
			return res.status(403).json({ error: "You are not a member of this group." });
		}

		if (!Group.isAdminRole(role)) {
			return res.status(403).json({ error: "Only group admins can modify items." });
		}

		const invalid = quantityError(quantity, unit);

		if (invalid) {
			return res.status(400).json({ error: invalid });
		}

		// the group is part of the filter, so an id from another group cannot be modified through this one
		const item = await ListItem.findOne({ _id: itemId, group: group._id });

		if (!item) {
			return res.status(404).json({ error: "Item not found on this list." });
		}

		// save() rather than an update query, so the model's quantity-by-unit validator still runs
		const previous = { quantity: item.quantity, unit: item.unit };
		const changed = quantity !== previous.quantity || unit !== previous.unit;

		item.quantity = quantity;
		item.unit = unit;

		// US 24 AC-4: a different amount is a different thing to check, so an item a member
		// had marked goes back to pending and is marked again. A replaced row is history
		// (US 22) and stays as it is.
		const marked = item.status === ITEM_STATUSES.FOUND || item.status === ITEM_STATUSES.NOT_FOUND;

		if (changed && marked) {
			item.status = ITEM_STATUSES.PENDING;
			item.replacementText = null;
			item.statusUpdatedBy = null;
			item.statusUpdatedAt = null;
		}

		await item.save();

		// US 21: an item that went back to pending reopens the list
		if (changed && marked) await resetListCompleted(group._id);

		// US 20: tell the other members (not awaited, and sent only when something changed)
		notifyItemModified(group._id, userId, item, previous);

		return res.status(200).json({
			message: "Item updated",
			item: toListItemResponse(item, group._id),
		});

	}
	catch (err) {
		console.log(err);

		if (err.name === "ValidationError") {
			return res.status(400).json({ error: err.message });
		}

		res.status(500).json({ error: "Failed to update the item." });
	}
};


module.exports = {
	addListItem,
	updateListItem,
	quantityError,
	toListItemResponse,
	// US 12: shared with the replace flow and the Telegram bot, so every way of adding a row obeys it
	findOnList,
	alreadyOnListError,
};
