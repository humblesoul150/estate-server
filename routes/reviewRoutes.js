const express = require('express');
const authMiddleware = require('../middleware/authMiddleware');
const {
  createReview,
  deleteReview,
  getReviewList,
  getReviewSummary,
  updateReview,
} = require('../controllers/reviewController');
const {
  createPropertyReview,
  deletePropertyReview,
  getPropertyReviewList,
  getPropertyReviewSummary,
  moderatePropertyReview,
  updatePropertyReview,
} = require('../controllers/propertyReviewController');

const router = express.Router();
const optionalAuth = (req, res, next) => {
  if (!req.headers.authorization) {
    return next();
  }
  return authMiddleware(req, res, next);
};

router.get('/reviews', authMiddleware, (req, res) => {
  if (req.user && req.user.role === 'admin') {
    return require('../controllers/reviewController').listReviewsAdmin(req, res);
  }
  return res.status(403).json({ message: 'Admin access required' });
});
router.get('/users/:userId/reviews', getReviewList);
router.get('/users/:userId/reviews/summary', getReviewSummary);
router.get('/properties/:propertyId/reviews', optionalAuth, getPropertyReviewList);
router.get('/properties/:propertyId/reviews/summary', getPropertyReviewSummary);
router.post('/properties/:propertyId/reviews', authMiddleware, createPropertyReview);
router.patch('/property-reviews/:reviewId', authMiddleware, updatePropertyReview);
router.patch(
  '/property-reviews/:reviewId/moderate',
  authMiddleware,
  (req, res) => {
    if (req.user && req.user.role === 'admin') {
      return moderatePropertyReview(req, res);
    }
    return res.status(403).json({ message: 'Admin access required' });
  },
);
router.delete('/property-reviews/:reviewId', authMiddleware, deletePropertyReview);
router.post('/reviews', authMiddleware, createReview);
router.patch('/reviews/:reviewId', authMiddleware, updateReview);
router.patch('/reviews/:reviewId/moderate', authMiddleware, (req, res) => {
  if (req.user && req.user.role === 'admin') {
    return require('../controllers/reviewController').moderateReview(req, res);
  }
  return res.status(403).json({ message: 'Admin access required' });
});
router.delete('/reviews/:reviewId', authMiddleware, deleteReview);

module.exports = router;
