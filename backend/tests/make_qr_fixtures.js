// Builds sample QR images and PDFs for the quishing test. Run: node tests/make_qr_fixtures.js
const fs = require('fs'); const path = require('path');
const QRCode = require('qrcode'); const sharp = require('sharp');
const out = path.join(__dirname, 'fixtures', 'qr');
fs.mkdirSync(out, { recursive: true });

async function qr(text, size = 360) { return QRCode.toBuffer(text, { width: size, margin: 4, errorCorrectionLevel: 'M' }); }

async function sheet(texts, name) {   // several QR codes on one white page -> PNG
  const tiles = await Promise.all(texts.map((t) => qr(t, 300)));
  const W = 340 * texts.length, H = 340;
  const png = await sharp({ create: { width: W, height: H, channels: 3, background: '#fff' } })
    .composite(tiles.map((b, i) => ({ input: b, left: 20 + i * 340, top: 20 }))).png().toBuffer();
  fs.writeFileSync(path.join(out, name), png); return png;
}

// Minimal PDF: each page is one JPEG image (the QR sheet).
async function pdfOf(pngs, name) {
  const parts = []; const offsets = []; let pos = 0;
  const push = (b) => { const buf = Buffer.isBuffer(b) ? b : Buffer.from(b, 'latin1'); parts.push(buf); pos += buf.length; };
  const obj = (n, body) => { offsets[n] = pos; push(`${n} 0 obj\n`); push(body); push('\nendobj\n'); };
  push('%PDF-1.4\n');
  const pageIds = pngs.map((_, i) => 4 + i * 3);
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, `<< /Type /Pages /Kids [${pageIds.map((i) => `${i} 0 R`).join(' ')}] /Count ${pngs.length} >>`);
  obj(3, '<< /Producer (FraudScope fixture) >>');
  for (let i = 0; i < pngs.length; i++) {
    const jpg = await sharp(pngs[i]).jpeg({ quality: 92 }).toBuffer(); const m = await sharp(jpg).metadata();
    const id = 4 + i * 3; const w = 500, h = Math.round(500 * m.height / m.width);
    obj(id, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im0 ${id + 1} 0 R >> >> /Contents ${id + 2} 0 R >>`);
    offsets[id + 1] = pos; push(`${id + 1} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${m.width} /Height ${m.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`); push(jpg); push('\nendstream\nendobj\n');
    const c = `q ${w} 0 0 ${h} 40 250 cm /Im0 Do Q`;
    obj(id + 2, `<< /Length ${c.length} >>\nstream\n${c}\nendstream`);
  }
  const n = 4 + pngs.length * 3; const xref = pos;
  push(`xref\n0 ${n}\n0000000000 65535 f \n`);
  for (let i = 1; i < n; i++) push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  push(`trailer\n<< /Size ${n} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  fs.writeFileSync(path.join(out, name), Buffer.concat(parts));
}

(async () => {
  fs.writeFileSync(path.join(out, 'safe_url.png'), await qr('https://www.amazon.in/gp/help'));
  fs.writeFileSync(path.join(out, 'phish_microsoft.png'), await qr('https://micros0ft-365-login.top/verify-account?user=1'));
  fs.writeFileSync(path.join(out, 'shortened.png'), await qr('https://bit.ly/3xYzAbC'));
  fs.writeFileSync(path.join(out, 'upi_collect.png'), await qr('upi://pay?pa=refund@okbank&pn=Refund%20Desk&am=4999&cu=INR'));
  const multi = await sheet(['https://www.amazon.in/', 'https://hdfc-bank-kyc-update.xyz/login'], 'multi.png');
  const one = await qr('https://sbi-onlinebanking-secure.com/login');
  await pdfOf([one], 'phish_sbi.pdf');
  await pdfOf([await qr('https://www.amazon.in/'), multi], 'multi_page.pdf');
  fs.writeFileSync(path.join(out, 'corrupt.png'), Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('not really a png at all')]));
  fs.writeFileSync(path.join(out, 'blank.png'), await sharp({ create: { width: 300, height: 300, channels: 3, background: '#fff' } }).png().toBuffer());
  console.log('fixtures written to', out);
})();
