/**
 * Quishing (QR-code phishing) scanner.
 *
 * Decodes every QR code in an image or PDF on the server, classifies each payload and
 * runs decoded URLs through the URL safety pipeline (services/urlSafety.js).
 *
 * Safety rule: this module NEVER makes a network request to a decoded link. Every check is
 * static (string, domain and structure analysis), so scanning a malicious QR cannot
 * touch the attacker's server or confirm to them that the code was scanned.
 *
 * Verdicts are "SAFE" (no red flags found), "SUSPICIOUS" or "MALICIOUS". A QR code can never
 * be proven authentic, so SAFE only means nothing suspicious was detected.
 */
const crypto = require('crypto');
const sharp = require('sharp');
const jsQR = require('jsqr');
const { assessUrl } = require('./urlSafety');

const MAX_PAGES = 10;          // PDF pages rendered per scan
const MAX_QR_PER_IMAGE = 12;   // stop after this many codes in one image/page
const MAX_DIM = 2400;          // longest side analysed, keeps memory bounded on small hosts

class QuishingError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/* ---------- File type ---------- */

function detectFileType(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf.slice(0, 4).toString('latin1') === '%PDF') return 'pdf';
  if (buf[0] === 0x89 && buf.slice(1, 4).toString() === 'PNG') return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'webp';
  return null;
}

/* ---------- QR decoding ---------- */

async function toRaw(input, opts = {}) {
  let img = sharp(input, { failOn: 'none', limitInputPixels: 80e6 }).rotate();
  img = img.flatten({ background: '#ffffff' });
  const meta = await img.metadata();
  const longest = Math.max(meta.width || 0, meta.height || 0);
  if (longest > MAX_DIM) img = img.resize({ width: meta.width >= meta.height ? MAX_DIM : undefined, height: meta.height > meta.width ? MAX_DIM : undefined });
  if (opts.upscale) img = img.resize({ width: Math.min(MAX_DIM, Math.round((meta.width || 800) * opts.upscale)) });
  if (opts.grey) img = img.greyscale().normalise();
  if (opts.sharpen) img = img.sharpen();
  if (opts.threshold) img = img.greyscale().normalise().threshold(opts.threshold);
  const { data, info } = await img.raw().toBuffer({ resolveWithObject: true });
  // jsQR needs RGBA. sharp may return 1 (grey), 2, 3 or 4 channels, so expand by hand.
  const px = info.width * info.height;
  const rgba = new Uint8ClampedArray(px * 4);
  for (let i = 0; i < px; i++) {
    const o = i * info.channels;
    const r = data[o], g = info.channels >= 3 ? data[o + 1] : r, b = info.channels >= 3 ? data[o + 2] : r;
    rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = b; rgba[i * 4 + 3] = 255;
  }
  return { data: rgba, width: info.width, height: info.height };
}

function bbox(loc) {
  const xs = [loc.topLeftCorner.x, loc.topRightCorner.x, loc.bottomRightCorner.x, loc.bottomLeftCorner.x];
  const ys = [loc.topLeftCorner.y, loc.topRightCorner.y, loc.bottomRightCorner.y, loc.bottomLeftCorner.y];
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x: Math.round(x), y: Math.round(y), w: Math.round(Math.max(...xs) - x), h: Math.round(Math.max(...ys) - y) };
}

function whiteOut(raw, box) {
  const pad = Math.round(Math.max(box.w, box.h) * 0.08);
  const x0 = Math.max(0, box.x - pad), y0 = Math.max(0, box.y - pad);
  const x1 = Math.min(raw.width, box.x + box.w + pad), y1 = Math.min(raw.height, box.y + box.h + pad);
  for (let y = y0; y < y1; y++) {
    raw.data.fill(255, (y * raw.width + x0) * 4, (y * raw.width + x1) * 4);
  }
}

function overlap(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  return (w * h) / Math.min(a.w * a.h, b.w * b.h);
}

function cropRaw(raw, x, y, w, h) {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let r = 0; r < h; r++) out.set(raw.data.subarray(((y + r) * raw.width + x) * 4, ((y + r) * raw.width + x + w) * 4), r * w * 4);
  return { data: out, width: w, height: h };
}

/** Overlapping tiles (halves, quarters, ninths). jsQR tends to lose a code when several share one frame. */
function tilesOf(w, h) {
  const out = [];
  [[2, 1], [1, 2], [2, 2], [3, 3]].forEach(([cols, rows]) => {
    const tw = Math.ceil(w / cols), th = Math.ceil(h / rows);
    if (tw < 120 || th < 120) return;
    const ox = Math.round(tw * 0.3), oy = Math.round(th * 0.3);
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const x = Math.max(0, Math.min(w - tw, c * tw - (c ? ox : 0)));
      const y = Math.max(0, Math.min(h - th, r * th - (r ? oy : 0)));
      out.push({ x, y, w: Math.min(w - x, tw + ox), h: Math.min(h - y, th + oy) });
    }
  });
  return out;
}

/** Decode all QR codes in one image buffer. Returns [{ data, box, enhanced }]. */
async function decodeImage(input) {
  const found = [];
  const add = (code, enhanced, scale, off) => {
    const k = 1 / scale;
    const b = bbox(code.location);
    const box = { x: Math.round((b.x + off.x) * k), y: Math.round((b.y + off.y) * k), w: Math.round(b.w * k), h: Math.round(b.h * k) };
    if (found.some((f) => f.data === code.data && overlap(f.box, box) > 0.3)) return false;
    found.push({ data: code.data, binary: code.binaryData, box, enhanced });
    return true;
  };
  const sweep = (raw, enhanced, scale, off) => {
    for (let i = 0; i < MAX_QR_PER_IMAGE && found.length < MAX_QR_PER_IMAGE; i++) {
      const code = jsQR(raw.data, raw.width, raw.height, { inversionAttempts: 'attemptBoth' });
      if (!code) break;
      add(code, enhanced, scale, off);
      whiteOut(raw, bbox(code.location));   // blank it out so the next QR in the same image can be found
    }
  };

  // Passes run from cleanest to most aggressive. A code only found by an enhancement pass is
  // reported as distorted (blurred, skewed, low contrast or partly covered).
  const passes = [
    { enhanced: false, opts: {} },
    { enhanced: true, opts: { grey: true, sharpen: true } },
    { enhanced: true, opts: { threshold: 128 } },
    { enhanced: true, opts: { upscale: 2, grey: true, sharpen: true } }
  ];
  for (const pass of passes) {
    const scale = pass.opts.upscale || 1;
    const raw = await toRaw(input, pass.opts);
    const pristine = { data: new Uint8ClampedArray(raw.data), width: raw.width, height: raw.height };
    sweep(raw, pass.enhanced, scale, { x: 0, y: 0 });
    // Tile sweep on the clean and the sharpened pass finds extra codes in multi-QR images.
    if (!pass.opts.threshold && !pass.opts.upscale) {
      for (const t of tilesOf(pristine.width, pristine.height)) {
        if (found.length >= MAX_QR_PER_IMAGE) break;
        sweep(cropRaw(pristine, t.x, t.y, t.w, t.h), pass.enhanced, scale, { x: t.x, y: t.y });
      }
    }
  }
  return found;
}

/* ---------- PDF rendering ---------- */

let pdfjsPromise;
function loadPdfjs() {
  if (!pdfjsPromise) pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjsPromise;
}

async function renderPdfPages(buf) {
  const pdfjs = await loadPdfjs();
  const { createCanvas } = require('@napi-rs/canvas');
  let doc;
  try {
    doc = await pdfjs.getDocument({
      data: new Uint8Array(buf), useSystemFonts: false, disableFontFace: true, isEvalSupported: false, verbosity: 0
    }).promise;
  } catch (err) {
    throw new QuishingError('CORRUPTED_FILE', 'This PDF is damaged or password protected and could not be opened.', 422);
  }
  const total = doc.numPages;
  const pages = [];
  for (let n = 1; n <= Math.min(total, MAX_PAGES); n++) {
    const page = await doc.getPage(n);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(3, Math.max(1.5, 1600 / Math.max(base.width, base.height)));
    const viewport = page.getViewport({ scale });
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    try {
      await page.render({ canvasContext: ctx, viewport, canvas }).promise;
      pages.push({ page: n, png: canvas.toBuffer('image/png') });
    } catch (err) {
      pages.push({ page: n, error: true });
    }
    page.cleanup();
  }
  await doc.destroy();
  return { pages, total };
}

/* ---------- Payload classification ---------- */

const PAYMENT_SCHEMES = /^(upi|bitcoin|ethereum|litecoin|monero|dogecoin|bitcoincash|tron|solana|ripple|xrp|stellar|cardano|binance|wc|paytmmp|phonepe|gpay|tez|bhim):/i;
const PAYMENT_HOSTS = /(^|\.)(paypal\.me|cash\.app|venmo\.com|pay\.google\.com|rzp\.io|razorpay\.com|paytm\.me|upi\.me|wa\.me\/pay)$/i;
const CRYPTO_ADDR = /^(0x[a-fA-F0-9]{40}|bc1[a-z0-9]{25,62}|[13][a-km-zA-HJ-NP-Z1-9]{25,34}|T[A-Za-z1-9]{33})$/;

function normalizeUrl(text) {
  const t = text.trim();
  if (/^hxxps?:\/\//i.test(t)) return t.replace(/^hxxp/i, 'http');
  if (/^https?:\/\//i.test(t)) return t;
  if (/^www\.[^\s]+\.[a-z]{2,}/i.test(t)) return `http://${t}`;
  // bare domain/path with a plausible TLD and no spaces
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/\S*)?$/i.test(t) && /\.[a-z]{2,}(?::\d+)?(\/|$)/i.test(t)) return `http://${t}`;
  return null;
}

function classifyPayload(text) {
  const t = (text || '').trim();
  if (!t) return { type: 'UNKNOWN', note: 'The QR code was readable but empty.' };
  if (/^(javascript|data|vbscript|file|blob):/i.test(t)) return { type: 'UNKNOWN', dangerousScheme: true };
  if (/^WIFI:/i.test(t)) return { type: 'WIFI' };
  if (PAYMENT_SCHEMES.test(t) || /^000201\d{2}/.test(t) || /^BCD\r?\n/.test(t) || CRYPTO_ADDR.test(t)) return { type: 'PAYMENT_OR_CRYPTO' };
  const url = normalizeUrl(t);
  if (url) {
    try {
      const u = new URL(url);
      if (PAYMENT_HOSTS.test(u.hostname + (u.pathname.startsWith('/pay') ? '' : ''))) return { type: 'PAYMENT_OR_CRYPTO', url };
    } catch (e) { /* fall through */ }
    return { type: 'URL', url };
  }
  if (/^(mailto|tel|sms|smsto|geo|mecard|vcard|begin:vcard|bizcard|market|intent|otpauth):/i.test(t)) return { type: 'UNKNOWN', note: 'This QR triggers an app action rather than opening a page.' };
  // Printable text (no control characters other than whitespace)?
  if (/^[\p{L}\p{N}\p{P}\p{S}\p{Zs}\r\n\t]+$/u.test(t)) return { type: 'TEXT' };
  return { type: 'UNKNOWN', note: 'The payload is binary or uses an unrecognised format.' };
}

/* ---------- URL intelligence (static only) ---------- */

const SHORTENERS = new Set(['bit.ly', 'tinyurl.com', 't.co', 'goo.gl', 'ow.ly', 'is.gd', 'cutt.ly', 'rb.gy', 'shorturl.at', 'tiny.cc', 'buff.ly', 'rebrand.ly', 'bl.ink', 't.ly', 'lnkd.in', 's.id', 'v.gd', 'qrco.de', 'qr.page', 'q-r.to', 'l.ead.me', 'adf.ly', 'bit.do', 'shorte.st', 'urlz.fr', 'x.co', 'j.mp', 'trib.al', 'soo.gd', 'clck.ru', 'tr.ee', 'han.gl', 'gg.gg', 'short.io', 'zpr.io', 'lnk.to', 'linktr.ee', 'bitly.com', 'wa.link']);
const OPEN_REDIRECTS = [/^google\.[a-z.]+\/url/i, /^l\.facebook\.com\/l\.php/i, /^l\.instagram\.com/i, /^out\.reddit\.com/i, /^t\.umblr\.com\/redirect/i, /^bing\.com\/ck\/a/i, /^click\.[^/]+\/.*(url|redirect)/i];
const REDIRECT_PARAMS = /[?&](url|u|redirect|redirect_uri|redirect_url|return|returnurl|next|continue|dest|destination|target|goto|link|r|q|to|forward)=([^&]*)/i;
const BAD_TLDS = new Set(['zip', 'mov', 'top', 'xyz', 'click', 'icu', 'tk', 'gq', 'ml', 'cf', 'ga', 'cam', 'rest', 'country', 'monster', 'quest', 'sbs', 'cyou', 'buzz', 'work', 'support', 'loan', 'men', 'bid', 'link', 'shop', 'live', 'vip']);
const CRED_WORDS = /(log-?in|sign-?in|verif|secure|account|passw|otp|kyc|suspend|unlock|update|confirm|auth|validate|billing|refund|claim|reward|wallet|recover)/i;
const TWO_PART = new Set(['co.in', 'gov.in', 'nic.in', 'org.in', 'net.in', 'ac.in', 'res.in', 'co.uk', 'org.uk', 'gov.uk', 'ac.uk', 'com.au', 'gov.au', 'com.br', 'co.jp', 'co.nz', 'com.sg', 'com.cn', 'co.za', 'com.mx', 'com.pk', 'com.bd']);

// Each brand lists the registrable domains it really owns and the words that betray an impersonation.
const BRANDS = [
  { name: 'Microsoft 365', category: 'Microsoft 365', tokens: ['microsoft', 'office365', 'microsoft365', 'outlook', 'onedrive', 'sharepoint', 'msoffice', 'office-365'], legit: ['microsoft.com', 'microsoftonline.com', 'office.com', 'office365.com', 'microsoft365.com', 'live.com', 'outlook.com', 'sharepoint.com', 'onedrive.com', 'msn.com', 'azure.com', 'windows.com', 'sharepoint.cn', 'office.net', 'microsoft.us'] },
  { name: 'Google', category: 'Google', tokens: ['google', 'gmail', 'googledocs', 'googledrive', 'goggle'], legit: ['google.com', 'gmail.com', 'google.co.in', 'googleapis.com', 'googleusercontent.com', 'youtube.com', 'goo.gl', 'g.co', 'withgoogle.com', 'gstatic.com', 'google.co.uk', 'google.com.au'] },
  { name: 'State Bank of India', category: 'Bank', tokens: ['sbi', 'onlinesbi', 'yonosbi', 'statebankofindia'], legit: ['sbi.co.in', 'onlinesbi.sbi', 'onlinesbi.com', 'sbi.bank.in', 'yonosbi.com', 'sbicard.com', 'sbilife.co.in', 'sbimf.com'] },
  { name: 'HDFC Bank', category: 'Bank', tokens: ['hdfc', 'hdfcbank'], legit: ['hdfcbank.com', 'hdfc.com', 'hdfcbank.net', 'hdfcsec.com', 'hdfclife.com', 'hdfcfund.com', 'hdfcergo.com'] },
  { name: 'ICICI Bank', category: 'Bank', tokens: ['icici', 'icicibank'], legit: ['icicibank.com', 'icicidirect.com', 'iciciprulife.com', 'icicilombard.com', 'icicisecurities.com', 'iciciprulife.com'] },
  { name: 'Axis Bank', category: 'Bank', tokens: ['axisbank', 'axis-bank'], legit: ['axisbank.com', 'axisbank.co.in', 'axismf.com', 'axisdirect.in'] },
  { name: 'Kotak Mahindra Bank', category: 'Bank', tokens: ['kotak'], legit: ['kotak.com', 'kotakbank.com', 'kotaksecurities.com', 'kotak.bank.in'] },
  { name: 'Punjab National Bank', category: 'Bank', tokens: ['pnbindia', 'punjabnationalbank'], legit: ['pnbindia.in', 'netpnb.com', 'pnb.bank.in'] },
  { name: 'Paytm', category: 'Bank', tokens: ['paytm'], legit: ['paytm.com', 'paytmbank.com', 'paytm.in', 'paytmmoney.com'] },
  { name: 'PhonePe', category: 'Bank', tokens: ['phonepe'], legit: ['phonepe.com'] },
  { name: 'PayPal', category: 'Bank', tokens: ['paypal', 'paypai'], legit: ['paypal.com', 'paypal.me', 'paypalobjects.com', 'paypal.com.au', 'paypal.co.uk'] },
  { name: 'Chase', category: 'Bank', tokens: ['chase', 'jpmorgan'], legit: ['chase.com', 'jpmorganchase.com', 'jpmorgan.com'] },
  { name: 'Bank of America', category: 'Bank', tokens: ['bankofamerica', 'bofa'], legit: ['bankofamerica.com', 'bofa.com', 'ml.com'] },
  { name: 'Wells Fargo', category: 'Bank', tokens: ['wellsfargo'], legit: ['wellsfargo.com', 'wf.com'] },
  { name: 'Citibank', category: 'Bank', tokens: ['citibank', 'citi'], legit: ['citi.com', 'citibank.com', 'citibank.co.in', 'citigroup.com'] },
  { name: 'HSBC', category: 'Bank', tokens: ['hsbc'], legit: ['hsbc.com', 'hsbc.co.in', 'hsbc.co.uk', 'hsbc.com.hk'] },
  { name: 'Barclays', category: 'Bank', tokens: ['barclays'], legit: ['barclays.com', 'barclays.co.uk', 'barclaycard.co.uk'] },
  { name: 'Income Tax Department (India)', category: 'Tax / government portal', tokens: ['incometax', 'incometaxindia', 'itr-refund', 'taxrefund', 'efiling'], legit: ['incometax.gov.in', 'incometaxindia.gov.in', 'incometaxindiaefiling.gov.in', 'tin-nsdl.com', 'onlineservices.nsdl.com'] },
  { name: 'IRS (US)', category: 'Tax / government portal', tokens: ['irs-', '-irs', 'irsrefund', 'irsgov', 'internalrevenue'], legit: ['irs.gov', 'treasury.gov'] },
  { name: 'HMRC (UK)', category: 'Tax / government portal', tokens: ['hmrc'], legit: ['hmrc.gov.uk', 'gov.uk'] },
  { name: 'UIDAI / Aadhaar', category: 'Tax / government portal', tokens: ['uidai', 'aadhaar', 'aadhar'], legit: ['uidai.gov.in', 'myaadhaar.uidai.gov.in', 'resident.uidai.gov.in'] },
  { name: 'DigiLocker / e-governance', category: 'Tax / government portal', tokens: ['digilocker', 'parivahan', 'echallan', 'epfindia', 'umang'], legit: ['digilocker.gov.in', 'parivahan.gov.in', 'epfindia.gov.in', 'umangapp.in', 'echallan.parivahan.gov.in', 'epfindia.com'] },
  { name: 'Facebook / Meta', category: 'Social media', tokens: ['facebook', 'faceb00k', 'fb-', 'instagram', 'whatsapp', 'meta-'], legit: ['facebook.com', 'fb.com', 'fb.me', 'instagram.com', 'whatsapp.com', 'wa.me', 'meta.com', 'messenger.com', 'fbcdn.net', 'whatsapp.net', 'cdninstagram.com'] },
  { name: 'X / Twitter', category: 'Social media', tokens: ['twitter'], legit: ['twitter.com', 'x.com', 't.co'] },
  { name: 'LinkedIn', category: 'Social media', tokens: ['linkedin'], legit: ['linkedin.com', 'lnkd.in'] },
  { name: 'Amazon', category: 'Shopping', tokens: ['amazon', 'amazn', 'amaz0n'], legit: ['amazon.com', 'amazon.in', 'amazon.co.uk', 'amazon.de', 'amazonaws.com', 'amzn.to', 'amzn.in', 'amazon.ca', 'amazon.com.au', 'primevideo.com', 'media-amazon.com'] },
  { name: 'Flipkart', category: 'Shopping', tokens: ['flipkart'], legit: ['flipkart.com', 'fkrt.it', 'myntra.com'] },
  { name: 'Netflix', category: 'Shopping', tokens: ['netflix'], legit: ['netflix.com', 'nflxext.com'] },
  { name: 'Apple', category: 'Shopping', tokens: ['appleid', 'apple-id', 'icloud'], legit: ['apple.com', 'icloud.com', 'me.com', 'apple.co'] },
  { name: 'eBay', category: 'Shopping', tokens: ['ebay'], legit: ['ebay.com', 'ebay.co.uk', 'ebay.in'] }
];

function registrable(host) {
  const labels = host.split('.');
  if (labels.length <= 2) return host;
  const last2 = labels.slice(-2).join('.');
  return TWO_PART.has(last2) ? labels.slice(-3).join('.') : last2;
}

function normaliseLookalike(s) {
  return s.toLowerCase().replace(/rn/g, 'm').replace(/vv/g, 'w').replace(/[01!|]/g, (c) => ({ 0: 'o', 1: 'l', '!': 'i', '|': 'l' }[c])).replace(/[^a-z0-9]/g, '');
}

function editDistance(a, b) {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 2) return 3;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}

function isIp(host) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || /^0x[0-9a-f]+$/i.test(host) || /^\d{8,10}$/.test(host) || host.includes(':');
}

function brandCheck(host, fullUrl) {
  const reg = registrable(host);
  const label = reg.split('.')[0];
  const hostFlat = host.replace(/[^a-z0-9.-]/g, '');
  const flatNorm = normaliseLookalike(host);
  const hits = [];
  for (const b of BRANDS) {
    const owns = b.legit.some((d) => host === d || host.endsWith(`.${d}`));
    if (owns) continue;
    const parts = host.split(/[.-]/);
    const tokenIn = b.tokens.find((t) => {
      if (t.length <= 4) return parts.includes(t) || parts.map(normaliseLookalike).includes(t);
      return hostFlat.includes(t) || flatNorm.includes(t);
    });
    const sub = host.slice(0, Math.max(0, host.length - reg.length));
    const inSub = tokenIn && sub.includes(tokenIn);
    const lookLabel = normaliseLookalike(label);
    const near = b.legit.some((d) => {
      const dl = normaliseLookalike(d.split('.')[0]);
      return dl.length >= 4 && (lookLabel === dl ? label !== d.split('.')[0] : editDistance(lookLabel, dl) <= (dl.length >= 8 ? 2 : 1));
    });
    if (tokenIn || near) hits.push({ brand: b, kind: near && !tokenIn ? 'lookalike' : inSub ? 'subdomain' : 'keyword' });
  }
  return hits;
}

function analyseUrl(rawUrl) {
  const flags = [];
  const flag = (code, severity, message, points) => flags.push({ code, severity, message, points });
  let u;
  try { u = new URL(rawUrl); } catch (e) {
    return { valid: false, flags: [{ code: 'MALFORMED_URL', severity: 'medium', message: 'The decoded link is malformed and cannot be parsed safely.', points: 40 }], riskScore: 40 };
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  const reg = registrable(host);
  const tld = host.split('.').pop();
  const full = u.href;
  const hostPath = `${host}${u.pathname}`;

  if (u.protocol === 'http:') flag('NO_TLS', 'low', 'The link is not encrypted (http://). Never enter passwords or payment details on it.', 12);
  if (u.username || u.password || /@/.test(rawUrl.split('?')[0].split('/').slice(0, 3).join('/'))) flag('USERINFO_IN_URL', 'high', 'The link hides its real destination behind an "@" sign, a classic obfuscation trick.', 45);
  if (isIp(host)) flag('IP_HOST', 'high', 'The link points to a raw IP address instead of a named website.', 40);
  if (host.startsWith('xn--') || host.includes('.xn--')) flag('PUNYCODE', 'high', 'The domain uses punycode (xn--), often used for lookalike characters from other alphabets.', 45);
  if (/[^\x00-\x7f]/.test(decodeURIComponent(rawUrl.split('/')[2] || ''))) flag('NON_ASCII_HOST', 'high', 'The domain contains non-English look-alike characters.', 45);
  if (u.port && !['80', '443'].includes(u.port)) flag('ODD_PORT', 'medium', `The link uses an unusual port (${u.port}).`, 20);
  if (host.split('.').length > 5) flag('MANY_SUBDOMAINS', 'medium', 'The link has an unusually long chain of subdomains, which hides the real domain.', 20);
  if (BAD_TLDS.has(tld)) flag('RISKY_TLD', 'medium', `The ".${tld}" domain ending is heavily abused for scams.`, 18);
  if (full.length > 200) flag('LONG_URL', 'low', 'The link is very long, which can be used to hide the real destination.', 10);
  if ((rawUrl.match(/%[0-9a-f]{2}/gi) || []).length > 8) flag('HEAVY_ENCODING', 'medium', 'The link is heavily percent-encoded, a sign of obfuscation.', 20);

  // Shortened links hide the destination; we do not follow them.
  const shortened = SHORTENERS.has(host) || SHORTENERS.has(reg);
  if (shortened) flag('SHORTENED_URL', 'high', `${reg} is a link shortener. The real destination is hidden and was NOT followed. Do not open it.`, 45);

  // Multi-hop / open-redirect hints.
  const redirect = u.search.match(REDIRECT_PARAMS);
  let nested = false;
  if (redirect) {
    let val = redirect[2];
    try { val = decodeURIComponent(val); } catch (e) { /* keep raw */ }
    if (/^(https?:)?\/\//i.test(val) || /^[a-z0-9-]+(\.[a-z0-9-]+)+\//i.test(val)) nested = true;
  }
  if (/https?(:|%3a)(\/\/|%2f%2f)/i.test(u.pathname + u.search + u.hash) && !nested) nested = true;
  const openRedirect = OPEN_REDIRECTS.some((re) => re.test(hostPath));
  if (nested || openRedirect) {
    flag('REDIRECT_CHAIN', 'high', shortened || openRedirect ? 'The link redirects through another site (multi-hop redirect), so the final destination is hidden.' : 'The link carries another web address inside it, so it may redirect you somewhere else.', 40);
  }
  if (shortened && nested) flag('MULTI_HOP', 'high', 'A shortener combined with an embedded redirect suggests two or more hops before the real page.', 15);

  // Brand impersonation.
  const brands = brandCheck(host, full);
  const cred = CRED_WORDS.test(u.pathname + u.search) || CRED_WORDS.test(host);
  const impersonated = [];
  brands.forEach(({ brand, kind }) => {
    impersonated.push(brand.name);
    const how = kind === 'lookalike' ? 'is a misspelled / look-alike of' : kind === 'subdomain' ? 'uses the name of' : 'mentions';
    flag('BRAND_IMPERSONATION', 'high', `${host} ${how} ${brand.name} (${brand.category}) but is not an official ${brand.name} domain. Real address: ${brand.legit.slice(0, 2).join(' / ')}.`, kind === 'lookalike' ? 60 : 45);
  });
  if (brands.length && cred) flag('CREDENTIAL_HARVESTING', 'critical', 'This look-alike site also asks for a login, verification or account update, the pattern of a credential-harvesting page.', 25);
  else if (cred && !brands.length && /(log-?in|sign-?in|passw|otp|kyc|verif)/i.test(u.pathname + u.search)) flag('LOGIN_PAGE_UNKNOWN_SITE', 'medium', 'The link opens a login or verification page on an unrecognised site.', 15);

  const score = Math.min(100, flags.reduce((s, f) => s + f.points, 0));
  return { valid: true, host, registrableDomain: reg, protocol: u.protocol, flags, impersonated, shortened, riskScore: score };
}

function verdictFromScore(score) {
  if (score >= 60) return 'MALICIOUS';
  if (score >= 30) return 'SUSPICIOUS';
  return 'SAFE';
}

const SEVERITY_ORDER = { SAFE: 0, SUSPICIOUS: 1, MALICIOUS: 2 };
const worst = (a, b) => (SEVERITY_ORDER[b] > SEVERITY_ORDER[a] ? b : a);

/* ---------- Per-payload assessment ---------- */

function assessPayload(text, cls) {
  const reasons = [];
  const flags = [];
  let riskScore = 0;
  let verdict = 'SAFE';
  let urlInfo = null;

  if (cls.dangerousScheme) {
    flags.push({ code: 'DANGEROUS_SCHEME', severity: 'critical', message: 'The QR holds an executable or embedded-content link (javascript:/data:/file:), which can run code or show a fake page.' });
    return { riskScore: 95, verdict: 'MALICIOUS', flags, reasons: flags.map((f) => f.message), url: null };
  }

  if (cls.type === 'URL') {
    const a = analyseUrl(cls.url);
    const pipeline = assessUrl(cls.url);
    // Existing pipeline: PHISHING -> malicious-grade score; unverified -> mild caution.
    const pipeScore = pipeline.status === 'PHISHING' ? Math.max(pipeline.riskScore, 65) : pipeline.status === 'SUSPICIOUS' ? 32 : pipeline.riskScore;
    riskScore = Math.max(a.riskScore, pipeScore);
    if (a.flags.length >= 3 && a.riskScore < 100) riskScore = Math.min(100, riskScore + 10);
    a.flags.forEach((f) => flags.push({ code: f.code, severity: f.severity, message: f.message }));
    verdict = verdictFromScore(riskScore);
    if (pipeline.status !== 'SAFE') reasons.push(`URL safety pipeline: ${pipeline.verdict}.`);
    reasons.push(...a.flags.map((f) => f.message));
    if (!a.flags.length && pipeline.status === 'SAFE') reasons.push('No red flags found in the link. This is not proof the site is genuine; check the address before signing in.');
    urlInfo = {
      url: cls.url, host: a.host || null, registrableDomain: a.registrableDomain || null, impersonatedBrands: a.impersonated || [],
      shortened: !!a.shortened,
      pipeline: { status: pipeline.status, riskScore: pipeline.riskScore, trustScore: pipeline.trustScore, verdict: pipeline.verdict, summary: pipeline.summary, reasons: pipeline.reasons }
    };
  } else if (cls.type === 'PAYMENT_OR_CRYPTO') {
    const amount = /[?&;]am=([\d.]+)/i.exec(text) || /[?&]amount=([\d.]+)/i.exec(text);
    const isUpi = /^upi:/i.test(text);
    const collect = /^upi:\/\/collect/i.test(text);
    const crypto_ = /^(bitcoin|ethereum|litecoin|monero|dogecoin|tron|solana|xrp|ripple|stellar|cardano|binance|wc):/i.test(text) || CRYPTO_ADDR.test(text.trim());
    riskScore = 55;
    flags.push({ code: 'PAYMENT_TRAP', severity: 'high', message: crypto_ ? 'This QR is a cryptocurrency payment/wallet request. Crypto transfers cannot be reversed.' : 'This QR starts a payment. Scanning a QR code is only ever needed to PAY someone, never to receive money.' });
    if (collect) { riskScore = 85; flags.push({ code: 'UPI_COLLECT', severity: 'critical', message: 'This is a UPI "collect" request, a common scam where you approve money leaving your account.' }); }
    if (amount) { riskScore += 10; flags.push({ code: 'PRESET_AMOUNT', severity: 'medium', message: `A preset amount (${amount[1]}) is embedded. Confirm it matches what you owe.` }); }
    if (isUpi) { const pn = /[?&]pn=([^&]*)/i.exec(text); flags.push({ code: 'CHECK_PAYEE', severity: 'medium', message: `Check the payee name in your payment app${pn ? ` (this QR claims: ${decodeURIComponent(pn[1].replace(/\+/g, ' '))})` : ''} matches the person or shop you intend to pay.` }); }
    verdict = verdictFromScore(riskScore);
    if (verdict === 'SAFE') verdict = 'SUSPICIOUS';
    reasons.push(...flags.map((f) => f.message));
    if (cls.url) {
      const a = analyseUrl(cls.url);
      a.flags.forEach((f) => flags.push({ code: f.code, severity: f.severity, message: f.message }));
      reasons.push(...a.flags.map((f) => f.message));
      riskScore = Math.max(riskScore, a.riskScore);
      verdict = worst(verdict, verdictFromScore(riskScore));
    }
  } else if (cls.type === 'WIFI') {
    const open = /T:\s*nopass/i.test(text) || !/P:/i.test(text);
    const wep = /T:\s*WEP/i.test(text);
    riskScore = open || wep ? 40 : 15;
    if (open) flags.push({ code: 'OPEN_WIFI', severity: 'medium', message: 'This QR joins an open (no password) Wi-Fi network, where traffic can be intercepted.' });
    if (wep) flags.push({ code: 'WEAK_WIFI', severity: 'medium', message: 'This QR joins a network using obsolete WEP security.' });
    flags.push({ code: 'WIFI_JOIN', severity: 'low', message: 'Joining a Wi-Fi network from an unknown QR code can expose your traffic to its owner.' });
    verdict = verdictFromScore(riskScore);
    reasons.push(...flags.map((f) => f.message));
  } else if (cls.type === 'TEXT') {
    riskScore = 5;
    reasons.push('Plain text. It cannot open a website on its own.');
  } else {
    riskScore = 25;
    flags.push({ code: 'UNKNOWN_FORMAT', severity: 'low', message: cls.note || 'The QR format is not recognised.' });
    reasons.push(cls.note || 'The QR format is not recognised.');
  }
  return { riskScore: Math.min(100, riskScore), verdict, flags, reasons: [...new Set(reasons)], url: urlInfo };
}

/* ---------- Main entry ---------- */

function decodeText(c) {
  return c.data || (c.binary ? Buffer.from(c.binary).toString('latin1') : '');
}

/**
 * @param {Buffer} buffer file bytes (PNG/JPG/WebP/PDF)
 * @returns structured result. Throws QuishingError for user-facing failures.
 */
async function scanForQr(buffer, { fileName = '' } = {}) {
  const type = detectFileType(buffer);
  if (!type) throw new QuishingError('UNSUPPORTED_TYPE', 'Unsupported file type. Upload a PNG, JPG, WebP image or a PDF.', 415);
  const fileHash = crypto.createHash('sha256').update(buffer).digest('hex');
  const warnings = [];
  const sources = [];   // [{ page, buf }]
  let pagesTotal = 1;

  if (type === 'pdf') {
    const r = await renderPdfPages(buffer);
    pagesTotal = r.total;
    r.pages.forEach((p) => (p.error ? warnings.push({ code: 'PAGE_UNREADABLE', message: `Page ${p.page} could not be rendered and was not scanned.` }) : sources.push({ page: p.page, buf: p.png })));
    if (r.total > MAX_PAGES) warnings.push({ code: 'PAGES_SKIPPED', message: `Only the first ${MAX_PAGES} of ${r.total} pages were scanned.` });
  } else {
    try { await sharp(buffer, { failOn: 'error', limitInputPixels: 80e6 }).metadata(); } catch (e) {
      throw new QuishingError('CORRUPTED_FILE', 'The image is corrupted or incomplete and could not be read.', 422);
    }
    sources.push({ page: 1, buf: buffer });
  }

  const codes = [];
  for (const s of sources) {
    let found;
    try { found = await decodeImage(s.buf); } catch (e) {
      if (type !== 'pdf') throw new QuishingError('CORRUPTED_FILE', 'The image is corrupted or incomplete and could not be read.', 422);
      warnings.push({ code: 'PAGE_UNREADABLE', message: `Page ${s.page} could not be analysed.` });
      continue;
    }
    found.forEach((f) => codes.push({ ...f, page: s.page }));
  }

  const results = codes.map((c, i) => {
    const payload = decodeText(c);
    const cls = classifyPayload(payload);
    const a = assessPayload(payload, cls);
    const flags = [...a.flags];
    if (c.enhanced) flags.push({ code: 'DISTORTED_QR', severity: 'low', message: 'This QR code was only readable after image enhancement. It is blurred, skewed, low-contrast or partly covered; a sticker pasted over a real code looks like this.' });
    return {
      index: i + 1, page: codes[i].page, location: c.box, payload, payloadType: cls.type,
      riskScore: a.riskScore, verdict: a.verdict, flags, reasons: a.reasons, url: a.url
    };
  });

  // Overlapping codes on the same page: a second QR stuck over the original is a known quishing trick.
  for (let i = 0; i < results.length; i++) {
    for (let j = i + 1; j < results.length; j++) {
      if (results[i].page === results[j].page && overlap(results[i].location, results[j].location) > 0) {
        const msg = `QR codes #${results[i].index} and #${results[j].index} overlap. A QR pasted over another is a common tampering trick.`;
        [results[i], results[j]].forEach((r) => { r.flags.push({ code: 'OVERLAPPING_QR', severity: 'high', message: msg }); r.riskScore = Math.max(r.riskScore, 60); r.verdict = worst(r.verdict, 'SUSPICIOUS'); });
        warnings.push({ code: 'OVERLAPPING_QR', message: msg });
      }
    }
  }
  const distorted = results.filter((r) => r.flags.some((f) => f.code === 'DISTORTED_QR'));
  if (distorted.length) warnings.push({ code: 'DISTORTED_QR', message: `${distorted.length} QR code(s) were only readable after enhancement (distorted or partly covered).` });
  if (results.length > 1) warnings.push({ code: 'MULTIPLE_QR', message: `${results.length} QR codes were found${type === 'pdf' ? ` across ${new Set(results.map((r) => r.page)).size} page(s)` : ''}. Each one was checked separately.` });

  let overallVerdict = 'SAFE';
  let overallRiskScore = 0;
  results.forEach((r) => { overallVerdict = worst(overallVerdict, r.verdict); overallRiskScore = Math.max(overallRiskScore, r.riskScore); });
  if (results.length > 1 && overallVerdict === 'SAFE' && results.some((r) => r.payloadType === 'URL')) { /* several safe links: still fine */ }

  const reasons = [];
  results.forEach((r) => r.reasons.filter((x) => r.verdict !== 'SAFE' || r.url).slice(0, 4).forEach((x) => reasons.push(`QR #${r.index}: ${x}`)));

  return {
    fileHash, fileType: type, fileName, pages: pagesTotal, qrCount: results.length,
    results, overallVerdict, overallRiskScore,
    reasons: reasons.slice(0, 20), warnings,
    note: 'Decoded links were analysed statically and never opened or fetched. SAFE means no red flags were found; it cannot prove a QR code is genuine.',
    scannedAt: new Date().toISOString()
  };
}

/** Compact version for embedding into other reports (document tamper check). */
function summarise(r) {
  return {
    qrCount: r.qrCount, overallVerdict: r.overallVerdict, overallRiskScore: r.overallRiskScore,
    codes: r.results.map((x) => ({ page: x.page, payload: x.payload.slice(0, 500), payloadType: x.payloadType, verdict: x.verdict, riskScore: x.riskScore, reasons: x.reasons.slice(0, 3) })),
    warnings: r.warnings.map((w) => w.message)
  };
}

module.exports = { scanForQr, summarise, classifyPayload, analyseUrl, QuishingError, detectFileType };
