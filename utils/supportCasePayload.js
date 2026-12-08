module.exports = (supportCase) => ({
  id: supportCase.caseId,
  subject: supportCase.subject,
  priority: supportCase.priority,
  user: {
    id: supportCase.user.id,
    firstName: supportCase.user.firstName,
    lastName: supportCase.user.lastName,
    email: supportCase.user.email,
    phoneNumber: supportCase.user.phoneNumber,
    gender: supportCase.user.gender,
    avatar: supportCase.user.avatar,
  },
  assignee: null,
  messages: supportCase.messages.map((message) => ({
    id: message.id,
    sender: message.sender,
    body: message.body,
    createdAt: new Date(message.createdAt).toISOString(),
  })),
  attachments: [...supportCase.attachments],
  createdAt: new Date(supportCase.createdAt).toISOString(),
  updatedAt: new Date(supportCase.createdAt).toISOString(),
});
