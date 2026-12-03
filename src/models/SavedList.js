const mongoose = require("mongoose");

const ListItem = require("./ListItem");

const { UNITS, ITEM_STATUSES, CATALOG_ITEM_ID_PATTERN, CATALOG_ITEM_ID_MAX, CUSTOM_NAME_MAX } = ListItem;


// A saved shopping list: the group's active list, kept under a name so it can be put back later.
//
// It is a snapshot, not a reference: each item keeps its own quantity and unit, so editing the active
// list afterwards does not change what was saved. The catalog is still the source of the name, the image and
// the store, so a renamed or re-priced product is picked up everywhere at once.

const SAVED_LIST_NAME_MAX = 60;

const SAVED_LIST_NAME_REQUIRED = "A name is required";


const savedItemSchema = new mongoose.Schema({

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

	// The status the item had when it was saved. A reorder does not carry it over: what it puts on the
	// active list is pending, because it is a list to shop again.
	status: {
		type: String,
		enum: {
			values: Object.values(ITEM_STATUSES),
			message: `Status must be one of ${Object.values(ITEM_STATUSES).join(", ")}`
		},
		default: ITEM_STATUSES.PENDING
	},

}, { _id: false });


const savedListSchema = new mongoose.Schema({

	group: {
		type: mongoose.Schema.Types.ObjectId,
		ref: "Group",
		required: true,
		index: true
	},

	name: {
		type: String,
		required: [true, SAVED_LIST_NAME_REQUIRED],
		trim: true,
		maxlength: [SAVED_LIST_NAME_MAX, `Name must be ${SAVED_LIST_NAME_MAX} characters or less`]
	},

	// The name as it is compared: "Family" and "family" are the same name for a group, so the unique
	// index cannot be talked round by a capital letter.
	nameKey: {
		type: String,
		required: true,
		select: false
	},

	items: {
		type: [savedItemSchema],
		default: []
	},

	createdBy: {
		type: mongoose.Schema.Types.ObjectId,
		ref: "User",
		required: true
	},

}, { timestamps: true });


// AC-1: one name per group, guaranteed by the database and not only by the check in the controller.
// It is a new collection, so it cannot hold rows from before this rule.
savedListSchema.index({ group: 1, nameKey: 1 }, { unique: true });


// a decimal quantity only makes sense by weight (US 12 AC-03)
savedItemSchema.path("quantity").validate(function (value) {
	return this.unit === UNITS.KG || Number.isInteger(value);
}, "Quantity must be a whole number unless the unit is kg");


savedListSchema.pre("validate", function () {
	if (typeof this.name === "string") this.nameKey = this.name.trim().toLowerCase();
});


const SavedList = mongoose.models.SavedList || mongoose.model("SavedList", savedListSchema);

module.exports = SavedList;
module.exports.SAVED_LIST_NAME_MAX = SAVED_LIST_NAME_MAX;
