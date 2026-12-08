const multer = require("multer");

const allowedMimeTypes = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 5 },
  fileFilter: (req, file, callback) => {
    if (!allowedMimeTypes.has(file.mimetype)) {
      return callback(new Error("Only supported image attachments are allowed."));
    }
    return callback(null, true);
  },
});

module.exports = (req, res, next) => {
  upload.array("attachments", 5)(req, res, (error) => {
    if (!error) return next();
    const status = error instanceof multer.MulterError ? 413 : 415;
    return res.status(status).json({ message: error.message });
  });
};
