const router = require("express").Router();

const protect = require("../middleware/protected");
const {createGroup,getMyGroups,addGroupMember,generateGroupInvite,joinGroupByInvite,getGroupMembers} = require("../controllers/groupController");
const { addListItem, updateListItem } = require("../controllers/listItemController");
const { getListItems, removeListItem } = require("../controllers/listItemRemoveController");
const { deleteGroup } = require("../controllers/groupDeleteController");
const { leaveGroup } = require("../controllers/groupLeaveController");
const { promoteMember, demoteMember } = require("../controllers/groupRoleController");
const { setItemStatus } = require("../controllers/itemStatusController");
const { replaceListItem } = require("../controllers/itemReplaceController");
const { completeList } = require("../controllers/completeListController");
const { getGroupSuggestions } = require("../controllers/suggestionsController");
const { invitePage } = require("../controllers/groupInvitePageController");
const { saveList, getSavedLists, getSavedList, reorderSavedList, deleteSavedList } = require("../controllers/savedListController");


// US 05 — all group routes need a logged-in user
router.post("/", protect, createGroup);
router.get("/", protect, getMyGroups);
// US 08 — the Group Creator deletes the group
router.delete("/:groupId", protect, deleteGroup);
// US 09 — a member leaves the group (the creator hands over to an admin, or deletes it as the only admin)
router.post("/:groupId/leave", protect, leaveGroup);
// US 06
router.post("/:groupId/members", protect, addGroupMember);
router.post("/:groupId/invite", protect, generateGroupInvite);
// US 06 — the page the shared link opens, public because the person opening it has no session here.
// It has to stay above the /:groupId routes: it is two segments, so only a literal "join" matches it.
router.get("/join/:inviteToken", invitePage);
router.post("/join/:inviteToken", protect, joinGroupByInvite);
// US 30
router.get("/:groupId/members", protect, getGroupMembers);
// US 10 — an admin makes a regular member an admin
router.post("/:groupId/members/:memberId/promote", protect, promoteMember);
// demote an admin back to a regular member (never the creator)
router.post("/:groupId/members/:memberId/demote", protect, demoteMember);
// US 12 — add an item to the group's shopping list
router.post("/:groupId/items", protect, addListItem);
// US 13 — read the list (for the app) and remove an item from it
router.get("/:groupId/items", protect, getListItems);
router.delete("/:groupId/items/:itemId", protect, removeListItem);
// US 14 — modify an item's quantity and unit
router.patch("/:groupId/items/:itemId", protect, updateListItem);
// US 16 — any member marks an item found / not found (with an optional replacement suggestion)
router.patch("/:groupId/items/:itemId/status", protect, setItemStatus);
// US 22 — an admin replaces a not-found item with an item from the catalog
router.post("/:groupId/items/:itemId/replace", protect, replaceListItem);
// AI suggestions — the admin closes the active list: it becomes one trip in the item history
router.post("/:groupId/complete-list", protect, completeList);
// US 23 — the items the model expects on the next list, for the AI suggestions tab
router.get("/:groupId/suggestions", protect, getGroupSuggestions);
// Saved lists - keep the active list under a name, and put a saved one back on it
router.post("/:groupId/saved-lists", protect, saveList);
router.get("/:groupId/saved-lists", protect, getSavedLists);
router.get("/:groupId/saved-lists/:savedListId", protect, getSavedList);
router.post("/:groupId/saved-lists/:savedListId/reorder", protect, reorderSavedList);
router.delete("/:groupId/saved-lists/:savedListId", protect, deleteSavedList);

module.exports = router;
