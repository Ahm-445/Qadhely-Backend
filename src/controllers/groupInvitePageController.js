const Group = require("../models/Group");
const { appJoinLinkFor } = require("../config/links");


// US 06 — the page a shared invite link opens in a browser.
//
// The link carries the server's address, so the person who receives it can open it without the app being
// installed or a session existing: this page says which group the link is for and offers to open the app, which
// finishes the join on /join/[token]. It is public on purpose — the person opening it is usually not signed in
// here — and it never joins anyone by itself: the join still needs a session and the app's own request.

// the group name is typed by a member, so it is escaped before it is written into the page
function escapeHtml(value) {
	return String(value)
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}


// `description` is what a chat app shows in its preview of the link, so it is a default here:
// a page that is previewed before it is opened must say nothing that its members only know
function layout({ title, body, description = "A shared shopping list on Qadhely." }) {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(description)}">
<!-- the link is a secret for one person, so the page is not offered to search engines -->
<meta name="robots" content="noindex, nofollow">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<style>
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
         font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
         background: #f8fafc; color: #0f172a; }
  main { width: min(28rem, calc(100% - 2rem)); padding: 2rem 1.5rem; border-radius: 1.25rem;
         background: #ffffff; box-shadow: 0 10px 30px rgba(15, 23, 42, 0.08); text-align: center; }
  h1 { margin: 0 0 0.5rem; font-size: 1.35rem; }
  p { margin: 0 0 1.5rem; color: #475569; line-height: 1.5; }
  a.button { display: block; padding: 0.9rem 1rem; border-radius: 0.9rem; background: #006c1e;
              color: #ffffff; font-weight: 600; text-decoration: none; }
  p.hint { margin: 1rem 0 0; font-size: 0.85rem; color: #64748b; }
  @media (prefers-color-scheme: dark) {
    body { background: #0b1220; color: #e2e8f0; }
    main { background: #111a2e; box-shadow: none; }
    p { color: #94a3b8; }
  }
</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>`;
}


// GET /api/groups/join/:inviteToken — public: the page the shared link opens
const invitePage = async (req, res) => {
	try {
		const { inviteToken } = req.params;

		// The token is looked up, not validated: an old or mistyped one has to say so, not fail.
		// Only the token is read, never the name or the members: whoever holds this link can open the
		// page, and the group's name and size are for its members, which the app shows after the join.
		// Selecting them here would also let a later change put them back on the page by accident.
		const group = await Group.findOne({ inviteToken }).select("inviteToken").lean();

		if (!group) {
			return res.status(404).type("html").send(layout({
				title: "Invite not valid · Qadhely",
				body: `<h1>This invite link is not valid</h1>
					<p>Ask an admin of the group for a new link.</p>`,
			}));
		}

		const openLink = escapeHtml(appJoinLinkFor(group.inviteToken));

		// The title and the description are generic too: a link pasted into a chat is previewed by
		// reading them, so a name here would be shown to everyone in that chat, member or not.
		return res.status(200).type("html").send(layout({
			title: "Shopping list invite · Qadhely",
			description: "Open this link in the Qadhely app to join a shared shopping list.",
			body: `<h1>You are invited to a shopping list</h1>
					<p>Open this link in the Qadhely app to see the list and join it.</p>
					<a class="button" href="${openLink}">Open in Qadhely</a>
					<p class="hint">Nothing happens? The app has to be installed on this phone,
					and this link opened on the phone rather than on a computer.</p>`,
		}));
	}
	catch (err) {
		console.log(err);

		return res.status(500).type("html").send(layout({
			title: "Invite · Qadhely",
			body: `<h1>Something went wrong</h1><p>Open the link again in a moment.</p>`,
		}));
	}
};


module.exports = { invitePage, escapeHtml };
