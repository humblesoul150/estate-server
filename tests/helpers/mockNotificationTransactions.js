const mongoose = require("mongoose");
const NotificationOutboxEvent = require("../../models/notificationOutboxEvent");

module.exports = () => {
  const originals = {
    startSession: mongoose.startSession,
    findOne: NotificationOutboxEvent.findOne,
    create: NotificationOutboxEvent.create,
  };
  mongoose.startSession = async () => {
    let active = false;
    return {
      startTransaction() {
        active = true;
      },
      inTransaction() {
        return active;
      },
      async commitTransaction() {
        active = false;
      },
      async abortTransaction() {
        active = false;
      },
      async endSession() {},
    };
  };
  NotificationOutboxEvent.findOne = () => ({
    session: async () => null,
  });
  NotificationOutboxEvent.create = async (documents) =>
    documents.map((document) => ({ _id: new mongoose.Types.ObjectId(), ...document }));

  return () => {
    mongoose.startSession = originals.startSession;
    NotificationOutboxEvent.findOne = originals.findOne;
    NotificationOutboxEvent.create = originals.create;
  };
};
