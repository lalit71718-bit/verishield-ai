// Runs the quishing scanner on the sample files. Run: node tests/run_quishing_test.js
const fs = require('fs'); const path = require('path');
const { scanForQr } = require('../services/quishingService');
const dir = path.join(__dirname, 'fixtures', 'qr');
(async () => {
  let failed = 0;
  const expect = { 'safe_url.png': 'SAFE', 'phish_microsoft.png': 'MALICIOUS', 'shortened.png': 'SUSPICIOUS|MALICIOUS', 'upi_collect.png': 'MALICIOUS', 'multi.png': 'MALICIOUS', 'phish_sbi.pdf': 'MALICIOUS', 'multi_page.pdf': 'MALICIOUS' };
  for (const f of fs.readdirSync(dir).filter((x) => /\.(png|pdf)$/.test(x))) {
    try {
      const r = await scanForQr(fs.readFileSync(path.join(dir, f)), { fileName: f });
      const ok = !expect[f] || new RegExp(`^(${expect[f]})$`).test(r.overallVerdict);
      if (!ok) failed++;
      console.log(`${ok ? 'PASS' : 'FAIL'} ${f}: qr=${r.qrCount} verdict=${r.overallVerdict} risk=${r.overallRiskScore}`);
      r.results.forEach((x) => console.log(`   #${x.index} p${x.page} ${x.payloadType} ${x.verdict}(${x.riskScore}) ${x.payload}\n     flags: ${x.flags.map((y) => y.code).join(', ')}`));
    } catch (e) { console.log(`ERR  ${f}: ${e.code || ''} ${e.message}`); }
  }
  process.exitCode = failed ? 1 : 0;
})();
