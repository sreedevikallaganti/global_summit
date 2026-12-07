/**
 * Invest Telangana Global Summit 2026 — registration backend.
 *
 * Serves the site (index.html + images) and accepts form posts at
 * POST /api/register, then adds the row to the sheet through the SheetPilot API.
 * The SheetPilot key lives only in backend/.env and never reaches the browser.
 *
 * Run:  cd backend && node --env-file=.env server.js
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { parsePhoneNumberFromString } = require('libphonenumber-js/max');

const PORT = Number(process.env.PORT) || 3000;
const API_URL = process.env.SHEETPILOT_URL;
const API_KEY = process.env.SHEETPILOT_KEY;
const SITE_DIR = path.join(__dirname, '..');

if (!API_URL || !API_KEY) {
  console.error('Missing SHEETPILOT_URL or SHEETPILOT_KEY. Add them to backend/.env.');
  process.exit(1);
}

// Sheet header → [individual form field, business form field].
// Header names must match row 1 of the sheet exactly.
const COLUMNS = [
  ['Name', 'fullName', 'contactPerson'],
  ['Organization / Company', 'organization', 'companyName'],
  ['Email Address', 'email', 'email'],
  ['Phone Number', 'phone', 'phone'],
  ['Designation', 'designation', 'designation'],
  ['Purpose of Visit', 'purpose', null],
  ['Website', null, 'website'],
  ['Business Type', null, 'businessType'],
];
const TYPES = { individual: 'Individual', business: 'Business' };
const REQUIRED = {
  individual: ['fullName', 'email', 'phone'],
  business: ['companyName', 'contactPerson', 'email', 'phone', 'designation', 'businessType'],
};

// Same rules as the form's pattern attributes (index.html), checked again here
const PATTERNS = {
  name: /^(?=(?:.*\p{L}){2})[\p{L}\p{M}]+(?: [\p{L}\p{M}]+)*$/u, // letters only (at least 2), single spaces between words
  organization: /^(?=.*\p{L})(?=(?:.*[\p{L}\p{M}0-9]){2})[\p{L}\p{M}0-9]+(?: [\p{L}\p{M}0-9]+)*$/u, // letters and numbers, at least 2 characters, at least one letter
  email: /^[A-Za-z0-9_%+\-]+(?:\.[A-Za-z0-9_%+\-]+)*@[A-Za-z0-9](?:[A-Za-z0-9\-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9\-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}$/,
};
const FIELD_RULES = {
  fullName: 'name', contactPerson: 'name', designation: 'name',
  organization: 'organization', companyName: 'organization', email: 'email',
};
// Dropdowns: only the options the form offers (index.html). Empty is fine where the field is optional.
const CHOICES = {
  purpose: ['Business Networking', 'Investment', 'Partnership', 'General Visit'],
  businessType: ['Private Company', 'Government', 'Investor', 'Startup', 'Other'],
};

// Website: http(s)://domain.tld with an optional path (the page adds https:// if the user leaves it out)
const WEBSITE = /^https?:\/\/[A-Za-z0-9](?:[A-Za-z0-9\-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9\-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}(?::\d{1,5})?(?:[\/?#]\S*)?$/;

// What the visitor sees when a field is missing or wrong (the page shows it under the button and marks the field red)
const MESSAGES = {
  fullName: 'Please enter your full name using letters only (at least 2 letters).',
  contactPerson: 'Please enter the contact person’s name using letters only (at least 2 letters).',
  companyName: 'Company name can contain letters and numbers only (at least 2 characters, including a letter).',
  organization: 'Organization name can contain letters and numbers only (at least 2 characters, including a letter).',
  designation: 'Designation can contain letters only (at least 2 letters).',
  purpose: 'Please select a purpose of visit from the list.',
  termsAccepted: 'Please accept the Terms & Conditions to continue.',
  email: 'Please enter a valid email address, e.g. name@company.com.',
  phone: 'Please enter a valid phone number for the selected country code.',
  website: 'Please enter a valid website, e.g. mychoice.com.',
  businessType: 'Please select a business type.',
};

// A problem with what the visitor typed: shown to them as-is, with the field to highlight
class UserError extends Error {
  constructor(field, message) { super(message || MESSAGES[field] || 'Please check the form and try again.'); this.field = field; }
}

const sheetHeaders = {
  Authorization: `Bearer ${API_KEY}`,
  'Content-Type': 'application/json',
};

function clean(v) {
  const s = String(v == null ? '' : v).trim().slice(0, 500);
  return /^[=+\-@]/.test(s) ? "'" + s : s; // block spreadsheet formula injection
}

// ---- People already in the sheet: used by the duplicate check and the "Already registered?" search ----
// Loaded from SheetPilot when needed and refreshed every 30 minutes (so rows deleted in the sheet
// are forgotten), plus every new registration is added straight away.
const REFRESH_MS = 30 * 60 * 1000;
const PAGE = 500; // SheetPilot sends at most 500 rows per request
// emails / phones -> how they registered ('Individual' or 'Business'), so the message can say which form was used
// people -> everyone in the sheet, for the "Already registered?" search
const seen = { emails: new Map(), phones: new Map(), people: [], loadedAt: 0 };
const emailKey = e => String(e || '').trim().toLowerCase();
// The same number written differently ("+91 98765 43210", "9876543210") gives the same key "919876543210"
function phoneKey(raw, country = 'IN') {
  const s = String(raw || '').trim();
  const p = parsePhoneNumberFromString(s, country);
  return p && p.isValid() ? p.number.replace(/\D/g, '') : s.replace(/\D/g, '');
}
const nameKey = n => String(n || '').trim().replace(/\s+/g, ' ').toLowerCase();

// One sheet row -> the details the search shows
const cell = (row, col) => String(row[col] || '').replace(/^'/, '').trim(); // ' is the sheet's "keep as text" mark
function personFromRow(row) {
  return {
    name: cell(row, 'Name'),
    type: cell(row, 'Registration Type'),
    email: cell(row, 'Email Address'),
    phone: cell(row, 'Phone Number'),
    organization: cell(row, 'Organization / Company'),
    designation: cell(row, 'Designation'),
    purpose: cell(row, 'Purpose of Visit'),
    businessType: cell(row, 'Business Type'),
    website: cell(row, 'Website'),
  };
}

function remember(person) {
  if (person.email) seen.emails.set(emailKey(person.email), person.type);
  if (person.phone) seen.phones.set(phoneKey(person.phone), person.type);
  seen.people.push(person);
}

async function loadExisting() {
  if (Date.now() - seen.loadedAt < REFRESH_MS) return;
  // Read every row, a page at a time. (Without paging SheetPilot sends a plain list; with it, { data: [...] }.)
  const rows = [];
  for (let offset = 0; ; offset += PAGE) {
    const r = await fetch(`${API_URL}?limit=${PAGE}&offset=${offset}`, { headers: sheetHeaders, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(`SheetPilot read failed (${r.status})`);
    const body = await r.json();
    const page = Array.isArray(body) ? body : Array.isArray(body && body.data) ? body.data : [];
    rows.push(...page);
    if (Array.isArray(body) || page.length < PAGE) break;
  }
  seen.emails = new Map(); seen.phones = new Map(); seen.people = [];
  for (const row of rows) remember(personFromRow(row));
  seen.loadedAt = Date.now();
}

// ---- "Already registered?" search: is this person in the sheet? ----

async function findPeople(by, q) {
  q = String(q || '').trim();
  // "All": work out what was typed (an email has @, a phone number is mostly digits, anything else is a name)
  if (by === 'all') by = q.includes('@') ? 'email' : /^[+\d\s()-]+$/.test(q) ? 'phone' : 'name';
  let match;
  if (!q) throw new UserError('q', 'Please enter a mobile number, email or name to search.');
  if (by === 'email') {
    if (!PATTERNS.email.test(q)) throw new UserError('q', 'Please enter a valid email address, e.g. name@company.com.');
    match = person => emailKey(person.email) === emailKey(q);
  } else if (by === 'phone') {
    if (q.replace(/\D/g, '').length < 7) throw new UserError('q', 'Please enter a valid phone number.');
    // Typed without a +code it could be Indian or UAE, so try both
    const keys = new Set([phoneKey(q, 'IN'), phoneKey(q, 'AE')]);
    match = person => person.phone && keys.has(phoneKey(person.phone));
  } else if (by === 'name') {
    const n = nameKey(q);
    if ((n.match(/\p{L}/gu) || []).length < 3) throw new UserError('q', 'Please enter at least 3 letters of the name.');
    match = person => nameKey(person.name).includes(n);
  } else {
    throw new UserError('by', 'Please choose to search by name, email or phone number.');
  }
  // Sheet can't be read right now: use the copy loaded earlier. If there is none, report an error:
  // we must never tell a registered person they are "not found".
  try {
    await loadExisting();
  } catch (err) {
    if (!seen.loadedAt) throw err;
    console.warn(new Date().toISOString(), 'Search used the earlier copy of the sheet:', err.message);
  }
  // The page shows these as the person's registration details
  return seen.people.filter(match).slice(0, 10).map(person => ({ ...person }));
}

// Submissions are handled one at a time, so rows are added in order and two people
// with the same email/phone can't both slip past the duplicate check at the same moment.
let queue = Promise.resolve();
function serial(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => { });
  return run;
}

async function addRegistration(p) {
  const type = p.formType;
  if (!TYPES[type]) throw new UserError(null, 'Please choose Individual or Business registration and try again.');
  for (const k of REQUIRED[type]) if (!clean(p[k])) throw new UserError(k);
  // Terms must be ticked (the page sends "Yes" only when the box is checked)
  if (p.termsAccepted !== 'Yes') throw new UserError('termsAccepted');
  // Dropdowns: only the listed options (or empty, for the optional ones)
  for (const [k, options] of Object.entries(CHOICES)) {
    const v = String(p[k] || '').trim();
    if (v && !options.includes(v)) throw new UserError(k);
  }
  // Text fields: tidy spaces, then check filled-in ones against their rule
  for (const [k, rule] of Object.entries(FIELD_RULES)) {
    const v = String(p[k] == null ? '' : p[k]).trim().replace(/\s+/g, ' ');
    if (v && (v.length > 100 || !PATTERNS[rule].test(v))) throw new UserError(k);
    p[k] = v;
  }
  // Website (optional): add https:// if missing, then check it
  if (type === 'business' && String(p.website || '').trim()) {
    let w = String(p.website).trim();
    if (!/^https?:\/\//i.test(w)) w = 'https://' + w;
    if (w.length > 200 || !WEBSITE.test(w)) throw new UserError('website');
    p.website = w;
  }
  // Phone must be valid for its country (the page sends it with the code, e.g. "+91 98765 43210")
  // India / UAE are checked against that country; "Other" numbers must carry their own +code
  const dialCountry = ['IN', 'AE'].includes(p.phoneCountry) ? p.phoneCountry : undefined;
  const phone = parsePhoneNumberFromString(String(p.phone).trim(), dialCountry);
  if (!phone || !phone.isValid()) throw new UserError('phone');
  // India: mobile numbers only (10 digits starting 6-9); the library also accepts landlines like 1234567890
  if (phone.country === 'IN' && !/^[6-9]\d{9}$/.test(phone.nationalNumber)) throw new UserError('phone');
  p.phone = phone.formatInternational();

  // Already registered? (same email or same phone number, in either form)
  // If the sheet can't be read right now, don't block the visitor: skip the check (using whatever was
  // loaded before) and save anyway. A rare duplicate is better than a lost registration.
  try {
    await loadExisting();
  } catch (err) {
    console.warn(new Date().toISOString(), 'Duplicate check skipped, could not read the sheet:', err.message);
  }
  const asWhat = how => (how === 'Individual' ? ' as an Individual' : how === 'Business' ? ' as a Business' : '');
  const emailHow = seen.emails.get(emailKey(p.email));
  if (emailHow !== undefined) throw new UserError('email', `This email address is already registered${asWhat(emailHow)}.`);
  const phoneHow = seen.phones.get(phoneKey(p.phone));
  if (phoneHow !== undefined) throw new UserError('phone', `This phone number is already registered${asWhat(phoneHow)}.`);

  // No 'S.No' here: column A is a formula in the sheet that numbers the rows 1, 2, 3...
  // and renumbers by itself when a row is deleted.
  const idx = type === 'individual' ? 1 : 2;
  const row = { 'Registration Type': TYPES[type] };
  for (const col of COLUMNS) row[col[0]] = col[idx] ? clean(p[col[idx]]) : '';

  // Time limit, so one slow SheetPilot reply can't freeze the queue for everyone after it
  const res = await fetch(API_URL, { method: 'POST', headers: sheetHeaders, body: JSON.stringify(row), signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`SheetPilot write failed (${res.status}): ${await res.text()}`);
  remember(personFromRow(row));
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.css': 'text/css', '.js': 'text/javascript',
};

// The phone-number library for the browser, straight from node_modules
const VENDOR = {
  '/vendor/libphonenumber.js': path.join(__dirname, 'node_modules/libphonenumber-js/bundle/libphonenumber-max.js'),
};

function serveStatic(req, res) {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    res.writeHead(400).end('Bad request'); // malformed address, e.g. "/%E0%A4%A"
    return;
  }
  if (VENDOR[urlPath]) {
    const stream = fs.createReadStream(VENDOR[urlPath]);
    stream.on('error', () => { if (!res.headersSent) res.writeHead(500); res.end(); }); // e.g. node_modules missing
    stream.once('open', () => {
      res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'public, max-age=86400' });
      stream.pipe(res);
    });
    return;
  }
  // Serve ONLY the page and the assets folder. Everything else (backend/.env, server.js, ...) is 404,
  // whatever the capitalisation (Windows file names ignore case, so a deny-list is not safe).
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const file = path.normalize(path.join(SITE_DIR, rel));
  const assetsDir = path.join(SITE_DIR, 'assets') + path.sep;
  const allowed = rel === 'index.html' || (file.startsWith(assetsDir) && !/[\\/]\./.test(rel));
  if (!allowed) {
    res.writeHead(404).end('Not found');
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) return res.writeHead(404).end('Not found');
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, ...(type.startsWith('text/html') ? { 'Cache-Control': 'no-cache' } : {}) });
    res.end(data);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(obj));
}

// Pages opened from somewhere else (e.g. VS Code Live Server on port 5500) that may call this backend.
// Each entry is an exact origin: http(s)://host:port, no path, no spaces.
// Add more in .env:  ALLOWED_ORIGINS=http://172.21.0.155:5500,http://another-host:5500
const DEV_ORIGINS = [
  'http://127.0.0.1:5500',
  'http://localhost:5500',
  ...String(process.env.ALLOWED_ORIGINS || '').split(',').map(o => o.trim().replace(/\/+$/, '')).filter(Boolean),
];

http.createServer((req, res) => {
  // Basic browser protections: no showing the page inside another site's frame, no guessing file types
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (DEV_ORIGINS.includes(req.headers.origin)) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
  if (req.url === '/api/register' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 20000) req.destroy();
    });
    req.on('end', async () => {
      try {
        const p = Object.fromEntries(new URLSearchParams(body));
        // Honeypot: a field hidden from people. Only bots fill it in. Pretend it worked, save nothing.
        if (String(p.hp || '').trim()) return sendJson(res, 200, { ok: true });
        await serial(() => addRegistration(p));
        sendJson(res, 200, { ok: true });
      } catch (err) {
        if (err instanceof UserError) {
          // Something the visitor can fix: tell them exactly what, and which field
          sendJson(res, 400, { ok: false, field: err.field, error: err.message });
        } else {
          // Our side (SheetPilot down, timeout, ...): log the details, show a calm message
          console.error(new Date().toISOString(), err);
          const timedOut = err.name === 'TimeoutError';
          sendJson(res, 502, {
            ok: false,
            error: timedOut
              ? 'The registration service is taking too long to respond. Please try again in a minute.'
              : 'We could not save your registration right now. Please try again in a minute.',
          });
        }
      }
    });
    return;
  }
  if (req.url === '/api/lookup' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 2000) req.destroy();
    });
    req.on('end', async () => {
      try {
        const p = Object.fromEntries(new URLSearchParams(body));
        sendJson(res, 200, { ok: true, matches: await findPeople(p.by, p.q) });
      } catch (err) {
        if (err instanceof UserError) return sendJson(res, 400, { ok: false, field: err.field, error: err.message });
        console.error(new Date().toISOString(), err);
        sendJson(res, 502, { ok: false, error: 'We could not check the registrations right now. Please try again in a minute.' });
      }
    });
    return;
  }
  if (req.method === 'GET') {
    try {
      return serveStatic(req, res);
    } catch (err) {
      // Never let one bad request take the whole server down
      console.error(new Date().toISOString(), err);
      if (!res.headersSent) res.writeHead(500);
      return res.end();
    }
  }
  res.writeHead(405).end();
}).on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use: the server is probably already running in another terminal.`);
    console.error(`Close that one, or start on another port: set PORT=3001 in .env`);
  } else {
    console.error(err);
  }
  process.exit(1);
}).listen(PORT, () => console.log(`Running at http://localhost:${PORT}`));
