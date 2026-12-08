const mongoose = require("mongoose");
const Conversation = require("../models/converation");

module.exports = async (req, res, next) => {
  if (!mongoose.isValidObjectId(req.params.conversationId)) {
    return next();
  }
  try {
    const conversation = await Conversation.findOne({
      _id: req.params.conversationId,
      participants: req.user.userId,
    }).select("type");
    if (conversation?.type === "admin_direct") {
      return res.status(403).json({
        code: "CONVERSATION_READ_ONLY",
        message: "This conversation is read-only.",
      });
    }
    return next();
  } catch {
    return res.status(500).json({ message: "Unable to validate conversation access." });
  }
};
