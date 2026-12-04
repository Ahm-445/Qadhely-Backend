const mongoose = require("mongoose");


// US 12 — one row on a group's shopping list.
//
// The catalog item is stored by id ("tamimi-137805"), not copied. The catalog stays the single
// source of truth for the name, the image and the store, so a row costs a few dozen bytes and a
// renamed or re-priced catalog item is picked up everywhere at once.
//
// A custom request (an item that is not in the catalog) has no catalogItemId and carries its own
// display fields instead. Rows for catalog items leave those empty, so the feature costs nothing
// for the common case.

const UNITS = Object.freeze({
	KG: "kg",
	PIECE: "piece",
	BOX: "box",
});

const CATALOG_ITEM_ID_MAX = 64;
const CUSTOM_NAME_MAX = 100;

// US 16 — in-store status a group member sets while shopping
const ITEM_STATUSES = Object.freeze({
	PENDING: "pending",
	FOUND: "found",
	NOT_FOUND: "notFound",
	// US 22: the admin replaced this not-found item with another item; kept on the list, crossed out
	REPLACED: "replaced",
});

const REPLACEMENT_TEXT_MAX = 100;

// a catalog id is a store slug and a number, e.g. "tamimi-137805"
const CATALOG_ITEM_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;


const listItemSchema = new mongoose.Schema({

	group: {
		type: mongoose.Schema.Types.ObjectId,
		ref: "Group",
		required: true,
		index: true
	},

	// the catalog teammate's id; absent only for a custom request
	catalogItemId: {
		type: String,
		trim: true,
		maxlength: [CATALOG_ITEM_ID_MAX, `Catalog item id must be ${CATALOG_ITEM_ID_MAX} characters or less`],
		required: [function () { return !this.customName; }, "A catalog item id is required"],
		match: [CATALOG_ITEM_ID_PATTERN, "Invalid catalog item id"]
	},

	quantity: {
		type: Number,
		required: [true, "Quantity is required"],
		min: [0, "Quantity cannot be negative"]
	},

	unit: {
		type: String,
		enum: {
			values: Object.values(UNITS),
			message: `Unit must be one of ${Object.values(UNITS).join(", ")}`
		},
		default: UNITS.PIECE
	},

	addedBy: {
		type: mongoose.Schema.Types.ObjectId,
		ref: "User",
		required: true
	},

	// custom request only: filled in when catalogItemId is absent
	customName: {
		type: String,
		trim: true,
		maxlength: [CUSTOM_NAME_MAX, `Item name must be ${CUSTOM_NAME_MAX} characters or less`]
	},

	customImage: {
		type: String,
		trim: true
	},

	customStore: {
		type: String,
		trim: true
	},

	// US 16 AC-01 / AC-02: found or not found, shared with the whole group
	status: {
		type: String,
		enum: {
			values: Object.values(ITEM_STATUSES),
			message: `Status must be one of ${Object.values(ITEM_STATUSES).join(", ")}`
		},
		default: ITEM_STATUSES.PENDING
	},

	// US 16 AC-03: optional text recommending a replacement, only for a not-found item
	replacementText: {
		type: String,
		trim: true,
		maxlength: [REPLACEMENT_TEXT_MAX, `Replacement text must be ${REPLACEMENT_TEXT_MAX} characters or less`],
		default: null
	},

	statusUpdatedBy: {
		type: mongoose.Schema.Types.ObjectId,
		ref: "User",
		default: null
	},

	statusUpdatedAt: {
		type: Date,
		default: null
	},

	// US 22: on a replaced item, the item that took its place; on the new item, the one it replaced
	replacedBy: {
		type: mongoose.Schema.Types.ObjectId,
		ref: "ListItem",
		default: null
	},

	replacementFor: {
		type: mongoose.Schema.Types.ObjectId,
		ref: "ListItem",
		default: null
	},

}, { timestamps: true });


// a decimal quantity only makes sense by weight (US 12 AC-03)
listItemSchema.path("quantity").validate(function (value) {
	return this.unit === UNITS.KG || Number.isInteger(value);
}, "Quantity must be a whole number unless the unit is kg");

// an item with nothing to buy is not an item: a quantity is above 0, whatever the unit
listItemSchema.path("quantity").validate(function (value) {
	return value > 0;
}, "Quantity must be above 0");


// the list view reads one group's rows, newest first
listItemSchema.index({ group: 1, createdAt: -1 });


// US 12: one live row per product per list, guaranteed by the database and not only by the check in
// the controller. Without this, two requests that arrive together can both pass that check and both be
// stored; the database refuses the second one with a duplicate-key error, which the controllers turn into
// the same 409 the check gives.
//
// Only live rows are in the index. A row with status "replaced" is US 22 history and must not block the
// product from being added again, and a custom request has no catalogItemId at all: without $exists every
// custom row of a group would collide on the same missing id, and only one could ever be stored.
listItemSchema.index(
	{ group: 1, catalogItemId: 1 },
	{
		unique: true,
		partialFilterExpression: {
			catalogItemId: { $exists: true },
			status: { $in: [ITEM_STATUSES.PENDING, ITEM_STATUSES.FOUND, ITEM_STATUSES.NOT_FOUND] },
		},
	}
);


// US 21: a new item is pending, so the group's list is no longer complete and the next time it
// completes must notify again. The controllers (add, replace) and the complete-list action clear
// the group's completion marker themselves; this is the safety net for any other way an item is
// created (for example the Telegram bot), so none can leave a stale marker that would silence the
// next "list completed" notification. It never fails the save and is a no-op when nothing is set.
listItemSchema.pre("save", function () {
	this.$locals.wasNew = this.isNew;
});

listItemSchema.post("save", async function (item) {
	if (!item.$locals.wasNew) return;

	try {
		const Group = mongoose.models.Group;

		if (!Group) return;

		await Group.updateOne(
			{ _id: item.group, listCompletedNotifiedAt: { $ne: null } },
			{ $set: { listCompletedNotifiedAt: null } },
			{ timestamps: false }
		);
	}
	catch (err) {
		console.log("[list-completed] could not clear the completion marker:", err.message);
	}
});


const ListItem = mongoose.models.ListItem || mongoose.model("ListItem", listItemSchema);

module.exports = ListItem;
module.exports.UNITS = UNITS;
module.exports.CATALOG_ITEM_ID_PATTERN = CATALOG_ITEM_ID_PATTERN;
module.exports.CATALOG_ITEM_ID_MAX = CATALOG_ITEM_ID_MAX;
module.exports.CUSTOM_NAME_MAX = CUSTOM_NAME_MAX;
module.exports.ITEM_STATUSES = ITEM_STATUSES;
module.exports.REPLACEMENT_TEXT_MAX = REPLACEMENT_TEXT_MAX;

// US 16: the status fields every item response carries (rows saved before US 16 read as pending)
module.exports.statusFields = (item) => ({
	status: item.status ?? ITEM_STATUSES.PENDING,
	replacementText: item.replacementText ?? null,
	statusUpdatedBy: item.statusUpdatedBy ? String(item.statusUpdatedBy) : null,
	statusUpdatedAt: item.statusUpdatedAt ?? null,
	// US 22
	replacedBy: item.replacedBy ? String(item.replacedBy) : null,
	replacementFor: item.replacementFor ? String(item.replacementFor) : null,
});
