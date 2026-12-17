const QuishingScan = require('../models/QuishingScan');
const { scanForQr, QuishingError } = require('../services/quishingService');

// POST /api/quishing/scan   multipart: file (image or PDF), source = "upload" | "camera" (optional)
const scanQr = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Attach an image (PNG, JPG, WebP) or a PDF to scan.', code: 'NO_FILE' });
    const result = await scanForQr(req.file.buffer, { fileName: req.file.originalname });

    if (result.qrCount === 0) {
      return res.status(422).json({
        success: false, code: 'NO_QR_FOUND', fileHash: result.fileHash, warnings: result.warnings,
        error: 'No QR code was found. Try a sharper, well-lit, straight-on image where the whole code is visible.'
      });
    }

    let scanId = null;
    try {
      const saved = await QuishingScan.create({
        user: req.user._id,
        fileName: result.fileName, fileType: result.fileType, fileHash: result.fileHash,
        qrCount: result.qrCount,
        decodedPayloads: result.results.map((r) => r.payload),
        urlRiskResults: result.results.map((r) => ({
          index: r.index, page: r.page, payloadType: r.payloadType, verdict: r.verdict, riskScore: r.riskScore,
          url: r.url ? r.url.url : null, host: r.url ? r.url.host : null, flags: r.flags.map((f) => f.code), reasons: r.reasons.slice(0, 6)
        })),
        overallVerdict: result.overallVerdict, overallRiskScore: result.overallRiskScore, reasons: result.reasons,
        source: req.body && req.body.source === 'camera' ? 'camera' : 'upload'
      });
      scanId = saved._id;
    } catch (dbErr) {
      // A database outage must not block a safety check.
      console.warn('Quishing scan save warning:', dbErr.message);
    }
    return res.status(200).json({ success: true, scanId, saved: !!scanId, ...result });
  } catch (err) {
    if (err instanceof QuishingError) return res.status(err.status).json({ success: false, code: err.code, error: err.message });
    console.error('Quishing scan error:', err);
    return res.status(500).json({ success: false, code: 'SCAN_FAILED', error: 'Could not scan this file for QR codes.' });
  }
};

// GET /api/quishing/history
const history = async (req, res) => {
  try {
    const scans = await QuishingScan.find({ user: req.user._id }).sort({ timestamp: -1 }).limit(50);
    return res.status(200).json({ success: true, scans });
  } catch (err) {
    return res.status(500).json({ error: 'Could not load your QR scan history.' });
  }
};

module.exports = { scanQr, history };
