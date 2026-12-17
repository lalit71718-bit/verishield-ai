const UrlScan = require('../models/UrlScan');
const { assessUrl } = require('../services/urlSafety');

const analyzeUrl = async (req, res) => {
  try {
    const { targetUrl } = req.body;
    if (!targetUrl || !targetUrl.trim()) {
      return res.status(400).json({ error: 'Please provide a valid URL to analyze.' });
    }

    const cleanUrl = targetUrl.trim();
    const { domain, trustScore, riskScore, status, verdict, summary, reasons } = assessUrl(cleanUrl);

    // Save scan result to MongoDB
    let savedScan = null;
    try {
      savedScan = await UrlScan.create({
        user: req.user ? req.user._id : undefined,
        userId: req.user ? req.user._id : undefined,
        targetUrl: cleanUrl,
        domain,
        trustScore,
        riskScore,
        status,
        verdict,
        summary,
        reasons
      });
    } catch (dbErr) {
      console.warn('URL Scan DB Save Warning:', dbErr.message);
    }

    const payload = savedScan ? savedScan.toObject() : { targetUrl: cleanUrl, domain, trustScore, riskScore, status, verdict, summary, reasons };

    return res.status(200).json({
      success: true,
      ...payload,
      scan: payload,
      data: payload
    });
  } catch (err) {
    console.error('URL Check Error:', err);
    return res.status(500).json({ error: err.message || 'URL inspection failed on server' });
  }
};

const getUserUrlScans = async (req, res) => {
  try {
    if (!req.user) {
      return res.status(401).json({ error: 'Not authorized' });
    }
    const query = { $or: [{ user: req.user._id }, { userId: req.user._id }] };
    const urlScans = await UrlScan.find(query).sort({ createdAt: -1 });
    return res.status(200).json({ success: true, scans: urlScans, history: urlScans, data: urlScans });
  } catch (err) {
    console.error('Get URL Vault Error:', err);
    return res.status(500).json({ error: 'Failed to load URL scan history' });
  }
};

module.exports = { analyzeUrl, getUserUrlScans };