const crypto = require("crypto");
const mongoose = require("mongoose");

const Group = require("../models/Group");
const ListItem = require("../models/ListItem");
const ItemHistory = require("../models/ItemHistory");
const User = require("../models/User");

const { ROLES } = Group;


// US 09 — Leaving Shopping List Groups
//
// POST /api/groups/:groupId/leave   body: { confirmed: true, acknowledgeDeletion?: true }
// AC-01: a member or an admin leaves: only they are removed, and the group is no longer visible to them.
// AC-02: the Group Creator leaves while at least one other admin exists: they are removed and one of
//        the remaining admins, picked at random, becomes the Group Creator.
// AC-03: the Group Creator leaves as the only administrator (no other admin; regular members may
//        remain): the group is deleted for every member, with its list and item history.
// AC-04: the request is refused without confirmed: true.
// AC-05: in the AC-03 case the user must also acknowledge that the group will be deleted and that
//        this is irreversible; without acknowledgeDeletion: true the request is refused with
//        409 LEAVE_DELETES_GROUP, so the app can show that warning.
//
// Every write is conditional on the members it was decided from, so two people leaving or a role
// change at the same moment can never leave a group without its creator; a lost race answers
// 409 GROUP_CHANGED and the app can simply try again.

const OUTCOMES = Object.freeze({
	LEFT: "left",
	CREATOR_TRANSFERRED: "left_creator_transferred",
	GROUP_DELETED: "group_deleted",
});

// Telegram: the bot must stop working on a group the user can no longer see
const TELEGRAM_RESET = {
	selectedGroupId: null,
	telegramStep: "idle",
	telegramAction: null,
	telegramItemId: null,
	telegramSearchResults: [],
	telegramCatalogItemId: null,
};

const groupChanged = (res) => res.status(409).json({
	error: "The group changed while you were leaving. Please try again.",
	code: "GROUP_CHANGED",
});


const leaveGroup = async (req, res) => {
	try {

		const { groupId } = req.params;
		const userId = String(req.user.id);

		if (!mongoose.isValidObjectId(groupId)) {
			return res.status(400).json({ error: "Invalid group ID." });
		}

		// AC-04
		if (!req.body || req.body.confirmed !== true) {
			return res.status(400).json({
				error: "Confirm that you want to leave this group.",
				code: "CONFIRMATION_REQUIRED",
			});
		}

		const group = await Group.findById(groupId).select("members createdBy");

		if (!group) {
			return res.status(404).json({ error: "Group not found." });
		}

		const role = group.roleOf(userId);

		if (!role) {
			return res.status(403).json({ error: "You are not a member of this group." });
		}

		const me = group.members.find((m) => String(m.user) === userId).user;
		const otherAdmins = group.members.filter((m) => m.role === ROLES.ADMIN && String(m.user) !== userId);


		// AC-01: a member or an admin leaves; the group keeps its creator
		if (role !== ROLES.CREATOR) {
			const result = await Group.updateOne(
				{ _id: group._id, members: { $elemMatch: { user: me, role } } },
				{ $pull: { members: { user: me } } }
			);
			if (result.modifiedCount !== 1) return groupChanged(res);

			await User.updateOne({ _id: me, selectedGroupId: group._id }, { $set: TELEGRAM_RESET });

			return res.status(200).json({
				message: "You left the group",
				groupId: String(group._id),
				outcome: OUTCOMES.LEFT,
			});
		}


		// AC-02: the creator leaves and another admin exists: a random admin becomes the Group Creator
		if (otherAdmins.length > 0) {
			const heir = otherAdmins[crypto.randomInt(otherAdmins.length)].user;

			// in one update: remove me, make the heir the creator; only if I am still the creator
			// and the heir is still an admin
			const result = await Group.updateOne(
				{
					_id: group._id,
					members: {
						$all: [
							{ $elemMatch: { user: me, role: ROLES.CREATOR } },
							{ $elemMatch: { user: heir, role: ROLES.ADMIN } },
						],
					},
				},
				[{
					$set: {
						createdBy: heir,
						members: {
							$map: {
								input: { $filter: { input: "$members", cond: { $ne: ["$$this.user", me] } } },
								as: "m",
								in: {
									$cond: [
										{ $eq: ["$$m.user", heir] },
										{ $mergeObjects: ["$$m", { role: ROLES.CREATOR }] },
										"$$m",
									],
								},
							},
						},
					},
				}],
				{ updatePipeline: true }
			);
			if (result.modifiedCount !== 1) return groupChanged(res);

			await User.updateOne({ _id: me, selectedGroupId: group._id }, { $set: TELEGRAM_RESET });

			return res.status(200).json({
				message: "You left the group",
				groupId: String(group._id),
				outcome: OUTCOMES.CREATOR_TRANSFERRED,
				newCreatorId: String(heir),
			});
		}


		// AC-03 / AC-05: the creator is the only administrator: leaving deletes the group
		if (req.body.acknowledgeDeletion !== true) {
			return res.status(409).json({
				error: "You are the only admin of this group. Leaving will permanently delete the group for all its members.",
				code: "LEAVE_DELETES_GROUP",
			});
		}

		// delete only if I am still the creator and nobody became an admin meanwhile
		const deleted = await Group.findOneAndDelete({
			_id: group._id,
			members: { $elemMatch: { user: me, role: ROLES.CREATOR } },
			"members.role": { $ne: ROLES.ADMIN },
		});
		if (!deleted) return groupChanged(res);

		await Promise.all([
			ListItem.deleteMany({ group: group._id }),
			ItemHistory.deleteMany({ group: group._id }),
			User.updateMany({ selectedGroupId: group._id }, { $set: TELEGRAM_RESET }),
		]);

		return res.status(200).json({
			message: "You left the group and it was deleted",
			groupId: String(group._id),
			outcome: OUTCOMES.GROUP_DELETED,
		});

	}
	catch (err) {
		console.log(err);
		return res.status(500).json({ error: "Failed to leave the group." });
	}
};


module.exports = { leaveGroup, OUTCOMES };
