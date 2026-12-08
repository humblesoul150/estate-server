module.exports = (submission) => ({
  feedback: submission.feedback,
  datePosted: new Date(submission.createdAt).toISOString(),
  userId: String(submission.userId),
  userProfile: {
    name: submission.userProfile.name,
    email: submission.userProfile.email,
    avatar: submission.userProfile.avatar,
  },
});
