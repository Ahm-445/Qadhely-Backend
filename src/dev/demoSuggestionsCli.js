// Development only: npm run demo:suggestions -- "<group name or id>"
//
// Fills the group's AI suggestions tab by moving the dates of its completed trips (dev/demoSuggestions.js
// says how). Run it after testing, or before a demo; the group's next completed list counts as bought
// today, so the tab may empty again and this can simply be run again.

require("dotenv").config({ path: require("node:path").join(__dirname, "..", ".env"), quiet: true });

const dns = require("node:dns");
const mongoose = require("mongoose");

const Group = require("../models/Group");
const { getSuggestions } = require("../services/suggestions");
const { getCatalogItem } = require("../services/catalog");
const { assertDevelopment, prepareDemo, DemoRefused } = require("./demoSuggestions");


async function main(groupArg) {

	// before connecting: on anything but a development machine, nothing is touched
	assertDevelopment();

	if (!groupArg) throw new DemoRefused('Name the group: npm run demo:suggestions -- "My groceries"');

	if (process.env.DNS_SERVERS) dns.setServers(process.env.DNS_SERVERS.split(",").map((s) => s.trim()));

	await mongoose.connect(process.env.MONGO_URI);

	const byId = mongoose.isValidObjectId(groupArg) ? await Group.findById(groupArg).lean() : null;
	const matches = byId ? [byId] : await Group.find({ name: groupArg }).lean();

	if (matches.length === 0) throw new DemoRefused(`No group named "${groupArg}" in ${mongoose.connection.db.databaseName}.`);
	if (matches.length > 1) {
		throw new DemoRefused(`${matches.length} groups are named "${groupArg}"; give the id instead: ${matches.map((g) => g._id).join(", ")}`);
	}

	const group = matches[0];
	const done = await prepareDemo(group._id);

	console.log(`"${group.name}": ${done.tripCount} completed lists, now ${done.spacingDays} days apart, the last ${done.daysAgo} days ago.`);

	const { suggestions } = await getSuggestions(group._id);

	if (suggestions.length === 0) {
		console.log("The model still suggests nothing: the group's history is too irregular. Complete a few more lists with the same items.");
		return;
	}

	console.log("The AI suggestions tab now shows:");
	for (const s of suggestions) {
		console.log(`  - ${getCatalogItem(s.catalogItemId)?.name_en || s.catalogItemId}: ${s.reason}`);
	}
}


main(process.argv[2])
	.catch((err) => {
		console.error(err instanceof DemoRefused ? err.message : err);
		process.exitCode = 1;
	})
	.finally(() => mongoose.disconnect());
