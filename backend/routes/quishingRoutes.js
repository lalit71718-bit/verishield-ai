const express = require('express');
const router = express.Router();
const multer = require('multer');
const upload = require('../middleware/uploadMiddleware');
const protect = require('../middleware/authMiddleware');
const { scanQr, history } = require('../controllers/quishingController');

// Turns Multer failures (oversized file, bad field) into clear JSON errors.
const takeFile = (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ success: false, code: 'FILE_TOO_LARGE', error: 'File is too large. The limit is 15 MB.' });
    }
    return res.status(400).json({ success: false, code: 'UPLOAD_FAILED', error: 'The upload could not be read. Send one file in the "file" field.' });
  });
};

router.post('/scan', protect, takeFile, scanQr);
router.get('/history', protect, history);

module.exports = router;
