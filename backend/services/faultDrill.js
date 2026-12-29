/**
 * A controlled fault for testing the monitoring. OFF unless somebody with access to the server switches it on.
 *
 * It works only when FAULT_DRILL_FILE names a file and that file exists, and never with NODE_ENV=production.
 * No request can create the file, so visitors cannot switch it on. See tests/fault_drill.js.
 *
 * What it does: one scoring rule arrives empty, as after a broken rule update. Scoring then fails before
 * anything is saved, so no stored data is changed.
 */
const fs = require('fs');

const isActive = () => !!process.env.FAULT_DRILL_FILE
  && process.env.NODE_ENV !== 'production'
  && fs.existsSync(process.env.FAULT_DRILL_FILE);

const scoringRules = (rules) => (isActive() ? [...rules, undefined] : rules);

module.exports = { scoringRules };
