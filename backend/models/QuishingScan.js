const mongoose = require('mongoose');

// A saved QR / quishing scan. The file itself is never stored, only its SHA-256 and the decoded results.
const quishingScanSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  fileName: { type: String, default: '', maxlength: 200 },
  fileType: { type: String, default: '' },
  fileHash: { type: String, required: true },
  qrCount: { type: Number, default: 0 },
  decodedPayloads: { type: [String], default: [] },
  urlRiskResults: { type: [mongoose.Schema.Types.Mixed], default: [] },
  overallVerdict: { type: String, enum: ['SAFE', 'SUSPICIOUS', 'MALICIOUS'], required: true },
  overallRiskScore: { type: Number, default: 0 },
  reasons: { type: [String], default: [] },
  source: { type: String, enum: ['upload', 'camera'], default: 'upload' },
  timestamp: { type: Date, default: Date.now, index: true }
});

module.exports = mongoose.model('QuishingScan', quishingScanSchema);
