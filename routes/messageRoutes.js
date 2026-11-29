const express = require("express");
const router = express.Router();

const messageController = require("../controllers/messageController");
const authMiddleware = require("../middleware/authMiddleware");
const restricted = require("../middleware/restriction");

router.post("/", authMiddleware, restricted, messageController.sendMessage);
router.get("/:bookingId", authMiddleware, messageController.getChat);

module.exports = router;
