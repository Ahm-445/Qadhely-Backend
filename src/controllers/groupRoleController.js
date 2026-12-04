const mongoose = require("mongoose");

const Group = require("../models/Group");

const { ROLES } = Group;


// US 10 — Member Role Elevation (SF-26, SF-28)
//
// POST /api/groups/:groupId/members/:memberId/promote   body: { confirmed: true }
// AC-01: a group admin (or the creator) makes a regular member an admin of this group only.
// AC-02: the request is refused without confirmed: true.
//
// The update is conditional on the roles it was decided from (as in US 09), so a role change or
// someone leaving at the same moment answers 409 GROUP_CHANGED and the app can try again.

const promoteMember = async (req, res) => {
	try {

		const { groupId, memberId } = req.params;
		const userId = String(req.user.id);

		if (!mongoose.isValidObjectId(groupId) || !mongoose.isValidObjectId(memberId)) {
			return res.status(400).json({ error: "Invalid group or member ID." });
		}

		// AC-02
		if (!req.body || req.body.confirmed !== true) {
			return res.status(400).json({
				error: "Confirm that you want to make this member an admin.",
				code: "CONFIRMATION_REQUIRED",
			});
		}

		const group = await Group.findById(groupId).select("members");

		if (!group) {
			return res.status(404).json({ error: "Group not found." });
		}

		const myRole = group.roleOf(userId);

		if (!myRole) {
			return res.status(403).json({ error: "You are not a member of this group." });
		}

		if (!Group.isAdminRole(myRole)) {
			return res.status(403).json({ error: "Only group admins can make a member an admin." });
		}

		const memberRole = group.roleOf(memberId);

		if (!memberRole) {
			return res.status(404).json({ error: "This user is not a member of this group." });
		}

		if (memberRole !== ROLES.MEMBER) {
			return res.status(409).json({ error: "This member is already an admin.", code: "ALREADY_ADMIN" });
		}

		// AC-01: only if I am still an admin and they are still a regular member
		const me = group.members.find((m) => String(m.user) === userId).user;
		const member = group.members.find((m) => String(m.user) === memberId).user;

		const result = await Group.updateOne(
			{
				_id: group._id,
				members: {
					$all: [
						{ $elemMatch: { user: me, role: { $in: [ROLES.CREATOR, ROLES.ADMIN] } } },
						{ $elemMatch: { user: member, role: ROLES.MEMBER } },
					],
				},
			},
			{ $set: { "members.$[m].role": ROLES.ADMIN } },
			{ arrayFilters: [{ "m.user": member }] }
		);

		if (result.modifiedCount !== 1) {
			return res.status(409).json({
				error: "The group changed. Please try again.",
				code: "GROUP_CHANGED",
			});
		}

		return res.status(200).json({
			message: "The member is now an admin",
			groupId: String(group._id),
			memberId: String(member),
			role: ROLES.ADMIN,
		});

	}
	catch (err) {
		console.log(err);
		return res.status(500).json({ error: "Failed to make the member an admin." });
	}
};


// Demote an admin — correct an accidental promotion
//
// POST /api/groups/:groupId/members/:memberId/demote   body: { confirmed: true }
// AC-01: a group admin (or the creator) makes another admin a regular member of this group only.
// AC-02: the request is refused without confirmed: true.
// AC-03: the Group Creator can never be demoted.
//
// The target must be an admin other than the caller, so the group has at least two admins when this
// runs, and the creator always keeps admin privileges. The update is conditional on the roles it was
// decided from, as in promoteMember.

const demoteMember = async (req, res) => {
	try {

		const { groupId, memberId } = req.params;
		const userId = String(req.user.id);

		if (!mongoose.isValidObjectId(groupId) || !mongoose.isValidObjectId(memberId)) {
			return res.status(400).json({ error: "Invalid group or member ID." });
		}

		// AC-02
		if (!req.body || req.body.confirmed !== true) {
			return res.status(400).json({
				error: "Confirm that you want to make this admin a regular member.",
				code: "CONFIRMATION_REQUIRED",
			});
		}

		const group = await Group.findById(groupId).select("members");

		if (!group) {
			return res.status(404).json({ error: "Group not found." });
		}

		const myRole = group.roleOf(userId);

		if (!myRole) {
			return res.status(403).json({ error: "You are not a member of this group." });
		}

		if (!Group.isAdminRole(myRole)) {
			return res.status(403).json({ error: "Only group admins can demote an admin." });
		}

		const memberRole = group.roleOf(memberId);

		if (!memberRole) {
			return res.status(404).json({ error: "This user is not a member of this group." });
		}

		// AC-03
		if (memberRole === ROLES.CREATOR) {
			return res.status(403).json({ error: "The group creator cannot be demoted.", code: "CANNOT_DEMOTE_CREATOR" });
		}

		// the story is about other admins; leaving the admin role yourself is not part of it
		if (memberId === userId) {
			return res.status(400).json({ error: "You cannot demote yourself.", code: "CANNOT_DEMOTE_SELF" });
		}

		if (memberRole !== ROLES.ADMIN) {
			return res.status(409).json({ error: "This member is not an admin.", code: "NOT_ADMIN" });
		}

		// AC-01: only if I am still an admin and they are still an admin
		const me = group.members.find((m) => String(m.user) === userId).user;
		const member = group.members.find((m) => String(m.user) === memberId).user;

		const result = await Group.updateOne(
			{
				_id: group._id,
				members: {
					$all: [
						{ $elemMatch: { user: me, role: { $in: [ROLES.CREATOR, ROLES.ADMIN] } } },
						{ $elemMatch: { user: member, role: ROLES.ADMIN } },
					],
				},
			},
			{ $set: { "members.$[m].role": ROLES.MEMBER } },
			{ arrayFilters: [{ "m.user": member }] }
		);

		if (result.modifiedCount !== 1) {
			return res.status(409).json({
				error: "The group changed. Please try again.",
				code: "GROUP_CHANGED",
			});
		}

		return res.status(200).json({
			message: "The admin is now a regular member",
			groupId: String(group._id),
			memberId: String(member),
			role: ROLES.MEMBER,
		});

	}
	catch (err) {
		console.log(err);
		return res.status(500).json({ error: "Failed to demote the admin." });
	}
};


module.exports = { promoteMember, demoteMember };
