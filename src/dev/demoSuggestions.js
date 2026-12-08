// Development only: fill a group's AI suggestions tab for testing or a demo.
//
// Suggestions learn from the days between completed trips. Testing completes several lists within
// minutes, so to the model everything was just bought and the tab stays empty. This moves the dates
// of a group's completed trips, and nothing else: they are spaced evenly, then moved back until enough
// items are due for the model to suggest them.
//
// Run from src/:  npm run demo:suggestions -- "My groceries"
//
// Like the development accounts, it refuses to run unless NODE_ENV is exactly "development", which only
// src/.env on a development machine sets. Render runs with NODE_ENV=production and never runs this
// script at all: it only starts the server (npm start).

const mongoose = require("mongoose");

const ItemHistory = require("../models/ItemHistory");
const ListItem = require("../models/ListItem");
const { getCatalogItem } = require("../services/catalog");
const { tripRows, candidateFeatures, score, MODEL } = require("../services/suggestions");

const DAY_MS = 86_400_000;

// how many suggestions to aim for, the days between trips, and how far back the last trip may go
const DEFAULTS = { want: 3, spacingDays: 5, maxDaysAgo: 120 };


class DemoRefused extends Error {}


function assertDevelopment(env = process.env) {
	if (env.NODE_ENV !== "development") {
		throw new DemoRefused(
			`Refused: this changes the database and only runs on a development machine (NODE_ENV is "${env.NODE_ENV ?? ""}", not "development").`
		);
	}
}


// the trip times when the last trip is `daysAgo` days before `nowMs`, oldest first
function spacedTimes(tripCount, nowMs, daysAgo, spacingDays) {
	return Array.from({ length: tripCount }, (_, index) =>
		nowMs - (daysAgo + (tripCount - 1 - index) * spacingDays) * DAY_MS
	);
}


// the items the model would suggest if the trips sat at `times`: the same filters as getSuggestions
function suggestedAt(trips, times, nowMs, onList, model) {
	const moved = trips.map((trip, index) => ({ ...trip, time: times[index] }));

	return candidateFeatures(moved, nowMs, model.fallbackMedianInterval)
		.filter((candidate) => !onList.has(candidate.catalogItemId) && getCatalogItem(candidate.catalogItemId))
		.filter((candidate) => score(candidate.features, model) >= model.threshold)
		.map((candidate) => candidate.catalogItemId);
}


/**
 * The closest "last trip N days ago" that gives at least `want` suggestions, or the one that gives the
 * most when none reaches `want`. Pure: reads nothing and writes nothing.
 */
function planDates(trips, { nowMs, onList, model = MODEL, want, spacingDays, maxDaysAgo }) {
	let best = null;

	for (let daysAgo = spacingDays; daysAgo <= maxDaysAgo; daysAgo += 1) {
		const times = spacedTimes(trips.length, nowMs, daysAgo, spacingDays);
		const items = suggestedAt(trips, times, nowMs, onList, model);

		if (!best || items.length > best.items.length) best = { daysAgo, times, items };
		if (items.length >= want) return best;
	}

	return best;
}


/**
 * Moves the group's completed trips so its suggestions tab shows items. Resolves to what it did:
 * { tripCount, daysAgo, spacingDays, items }.
 */
async function prepareDemo(groupId, { now = Date.now(), model = MODEL, ...options } = {}) {
	assertDevelopment();

	const { want, spacingDays, maxDaysAgo } = { ...DEFAULTS, ...options };

	const [history, list] = await Promise.all([
		ItemHistory.find({ group: groupId, tripId: { $ne: null }, catalogItemId: { $ne: null } })
			.select("tripId catalogItemId createdAt")
			.lean(),
		ListItem.find({ group: groupId }).select("catalogItemId").lean(),
	]);

	const trips = tripRows(history);

	if (trips.length < model.minTrips) {
		throw new DemoRefused(
			`The group has ${trips.length} completed list${trips.length === 1 ? "" : "s"}; suggestions need ${model.minTrips}. Complete more lists first.`
		);
	}

	const onList = new Set(list.map((item) => item.catalogItemId).filter(Boolean));
	const plan = planDates(trips, { nowMs: now, onList, model, want, spacingDays, maxDaysAgo });

	// every row of a trip, custom items included, moves with it, so a trip keeps one time.
	// Straight to the collection: Mongoose treats createdAt as fixed and would drop the $set quietly.
	// tripRows keys trips by the id as text, so the row's own ObjectId is the one to match on.
	await ItemHistory.collection.bulkWrite(trips.map((trip, index) => ({
		updateMany: {
			filter: { group: new mongoose.Types.ObjectId(String(groupId)), tripId: trip.rows[0].tripId },
			update: { $set: { createdAt: new Date(plan.times[index]) } },
		},
	})));

	return { tripCount: trips.length, daysAgo: plan.daysAgo, spacingDays, items: plan.items };
}


module.exports = { assertDevelopment, planDates, prepareDemo, spacedTimes, DemoRefused, DEFAULTS };
