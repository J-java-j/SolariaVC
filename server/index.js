// Solaria Capital production server.
// Serves the built React app from /dist and exposes:
//   GET  /api/quotes?symbols=AAPL,MSFT,^GSPC   -> Yahoo Finance (server-side, no CORS)
//   GET  /api/crypto?ids=bitcoin,ethereum      -> CoinGecko
//   POST /api/contact                          -> emails the partner inbox via Resend
//   /api/sign/*, /sign, /s                     -> Solaria Sign (see server/sign/)
//
// Same-origin from the browser, so the live ticker stops paying the CORS tax
// and the contact form never exposes the partner email address to the DOM.

import http from 'node:http';
import { promises as fs, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CARD_PROFILES, getCardProfile } from './card-profiles.js';
import { guardTeamDestination } from './team-access.mjs';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(__dirname, '..', 'dist');
// The one address the site is listed under in search.
const SITE_HOST = 'solariavc.com';

// Optional local .env (Cloud Run sets env vars directly; this is for `npm run server`).
function loadDotEnv() {
  const envPath = path.resolve(__dirname, '..', '.env');
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}
loadDotEnv();

// An image built with Team Login (the Dockerfile records its tenant in TEAM_BROWSER_TENANT) serves
// the portal page, and Terminal sends every signed-out visit to it. Stop before listening if the
// staff API behind that page would be off or would check a different tenant than the page signs
// people in to: a revision that never starts never gets traffic, where a running one would lock
// everyone out.
const builtTenant = process.env.TEAM_BROWSER_TENANT;
if (builtTenant && process.env.TEAM_PORTAL_ENABLED !== 'true') {
  throw new Error('This image serves Team Login, so TEAM_PORTAL_ENABLED must stay true.');
}

// Bind internal guards only to loopback. Public traffic gets the explicitly
// supported browser routes on the website origin, never the verifier surface.
// The Team Portal's page script as this build names it (dist/staff.html). It goes out with every answer of the portal's
// API so a tab left open across an update can tell it is running an older one and offer a reload
// (src/staff/portal/localApi.ts, noteBuild). On 2026-11-29 an open tab hid a new panel from the Owner for hours.
let portalBuild = null;
try { portalBuild = /\/assets\/(staff-[A-Za-z0-9_-]+\.js)/.exec(readFileSync(path.join(DIST, 'staff.html'), 'utf8'))?.[1] ?? null; }
catch { /* a build with no portal page */ }
let staffApi, staffOrigin;
if (process.env.TEAM_PORTAL_ENABLED === 'true') {
  if (!['staging', 'production'].includes(process.env.TEAM_AUTH_MODE)) throw new Error('Configure hosted Team Login.');
  if (builtTenant && builtTenant !== process.env.TEAM_FIREBASE_TENANT) {
    throw new Error(`The sign-in page was built for Team Login tenant ${builtTenant}, but TEAM_FIREBASE_TENANT is ${process.env.TEAM_FIREBASE_TENANT || 'unset'}.`);
  }
  const { configuredProvider } = await import('../staff-service/provider.js');
  const { staffServer } = await import('../staff-service/api.js');
  staffApi = staffServer(configuredProvider());
  await new Promise((resolve, reject) => staffApi.once('error', reject).listen(0, '127.0.0.1', resolve));
  staffOrigin = 'http://127.0.0.1:' + staffApi.address().port;
}

const PORT = parseInt(process.env.PORT || '8080', 10);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.mjs':  'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
  '.pdf':  'application/pdf',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif':  'image/gif',
  '.webp': 'image/webp',
  '.ico':  'image/x-icon',
  '.woff': 'font/woff',
  '.woff2':'font/woff2',
  '.ttf':  'font/ttf',
  '.txt':  'text/plain; charset=utf-8',
  '.map':  'application/json; charset=utf-8',
  '.xml':  'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

// ---- tiny in-memory TTL cache --------------------------------------------
const cache = new Map();
function cacheGet(key, ttlMs) {
  const e = cache.get(key);
  if (!e) return null;
  if (Date.now() - e.t > ttlMs) {
    cache.delete(key);
    return null;
  }
  return e.v;
}
function cacheSet(key, v) {
  cache.set(key, { t: Date.now(), v });
}

// ---- Stooq (primary): single CSV call, no key, US equities + indexes ------
// Returns intraday session change (close vs open today). Real prices.
const STOOQ_OVERRIDES = {
  '^GSPC': '^spx',
  '^NDX':  '^ndx',
  '^DJI':  '^dji',
};
function toStooqSymbol(s) {
  if (STOOQ_OVERRIDES[s]) return STOOQ_OVERRIDES[s];
  if (s.startsWith('^')) return s.toLowerCase();
  return `${s.toLowerCase()}.us`;
}

async function fetchStooqQuotes(symbols) {
  const cacheKey = `stq:${symbols.join(',')}`;
  const cached = cacheGet(cacheKey, 30_000);
  if (cached) return cached;

  const stooqSyms = symbols.map(toStooqSymbol);
  const reverse = new Map();
  symbols.forEach((s, i) => reverse.set(stooqSyms[i].toLowerCase(), s));

  // Stooq uses literal '+' to separate symbols in the `s=` param —
  // encode each symbol individually but keep the '+' separators raw.
  const url =
    `https://stooq.com/q/l/?s=${stooqSyms.map(encodeURIComponent).join('+')}` +
    `&f=sd2t2ohlc&h&e=csv`;

  const res = await fetch(url, {
    signal: AbortSignal.timeout(7000),
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 ' +
        '(KHTML, like Gecko) Version/17.0 Safari/605.1.15',
      'Accept': 'text/csv,text/plain,*/*',
    },
  });
  if (!res.ok) throw new Error(`stooq http ${res.status}`);
  const text = await res.text();
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) throw new Error(`stooq no rows; body=${text.slice(0, 200)}`);

  const quotes = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',');
    if (cols.length < 7) continue;
    // Symbol, Date, Time, Open, High, Low, Close
    const stooqSym = cols[0].toLowerCase();
    const open = parseFloat(cols[3]);
    const close = parseFloat(cols[6]);
    if (!isFinite(open) || !isFinite(close) || open <= 0) continue;
    const canonical = reverse.get(stooqSym);
    if (!canonical) continue;
    const change = close - open;
    const changePct = (change / open) * 100;
    quotes.push({
      symbol: canonical,
      price: close,
      change,
      changePct,
      prevClose: open, // intraday session change (open as reference)
      currency: 'USD',
      isLive: true,
    });
  }
  if (quotes.length > 0) cacheSet(cacheKey, quotes);
  return quotes;
}

// ---- Yahoo Finance (fallback): per-symbol chart endpoint -----------------
const YAHOO_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 ' +
    '(KHTML, like Gecko) Version/17.0 Safari/605.1.15',
  'Accept': 'application/json,text/plain,*/*',
  'Accept-Language': 'en-US,en;q=0.9',
};

async function fetchYahooOne(symbol) {
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?interval=1d&range=1d`;
  const res = await fetch(url, {
    headers: YAHOO_HEADERS,
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`yahoo http ${res.status} for ${symbol}`);
  // Yahoo serves rate-limit body as text/html with HTTP 200 — guard it.
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('json')) throw new Error(`yahoo non-json for ${symbol}`);
  const json = await res.json();
  const meta = json?.chart?.result?.[0]?.meta;
  if (!meta || meta.regularMarketPrice == null) {
    throw new Error(`yahoo bad payload for ${symbol}`);
  }
  const price = meta.regularMarketPrice;
  const prev = meta.chartPreviousClose ?? meta.previousClose ?? price;
  const change = price - prev;
  const changePct = prev ? (change / prev) * 100 : 0;
  return {
    symbol,
    price,
    change,
    changePct,
    prevClose: prev,
    currency: meta.currency || 'USD',
    isLive: true,
  };
}

async function fetchYahooQuotes(symbols) {
  const cacheKey = `yh:${symbols.join(',')}`;
  const cached = cacheGet(cacheKey, 30_000);
  if (cached) return cached;
  const settled = await Promise.allSettled(symbols.map(fetchYahooOne));
  const quotes = settled
    .filter((r) => r.status === 'fulfilled')
    .map((r) => r.value);
  if (quotes.length > 0) cacheSet(cacheKey, quotes);
  return quotes;
}

// Combined equity fetcher: Stooq first, Yahoo for any missing symbols.
async function fetchEquityQuotes(symbols) {
  let primary = [];
  try {
    primary = await fetchStooqQuotes(symbols);
  } catch (e) {
    console.warn('[server] stooq failed:', e.message);
  }
  const have = new Set(primary.map((q) => q.symbol));
  const missing = symbols.filter((s) => !have.has(s));
  if (missing.length === 0) return primary;
  let secondary = [];
  try {
    secondary = await fetchYahooQuotes(missing);
  } catch (e) {
    console.warn('[server] yahoo fallback failed:', e.message);
  }
  return [...primary, ...secondary];
}

// ---- CoinGecko ------------------------------------------------------------
async function fetchCoinGecko(ids) {
  const cacheKey = `cg:${ids.join(',')}`;
  const cached = cacheGet(cacheKey, 60_000);
  if (cached) return cached;

  const url =
    `https://api.coingecko.com/api/v3/simple/price` +
    `?ids=${encodeURIComponent(ids.join(','))}` +
    `&vs_currencies=usd&include_24hr_change=true`;
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`coingecko http ${res.status}`);
  const json = await res.json();

  // Map CoinGecko id -> symbol & assemble normalised quote shape
  const symbolByCgId = {
    bitcoin: 'BTC-USD',
    ethereum: 'ETH-USD',
    solana: 'SOL-USD',
    ripple: 'XRP-USD',
  };
  const quotes = [];
  for (const id of ids) {
    const row = json[id];
    if (!row || row.usd == null) continue;
    const price = row.usd;
    const pctChange = row.usd_24h_change ?? 0;
    const prevClose = price / (1 + pctChange / 100);
    quotes.push({
      symbol: symbolByCgId[id] || id.toUpperCase(),
      price,
      change: price - prevClose,
      changePct: pctChange,
      prevClose,
      currency: 'USD',
      isLive: true,
    });
  }
  if (quotes.length > 0) cacheSet(cacheKey, quotes);
  return quotes;
}

// ---- contact form: POST /api/contact → email partner inbox via Resend ---
// To enable real delivery, set RESEND_API_KEY in the Cloud Run service env
// (or in a local .env file — see loadDotEnv below).
// Recipient is fixed — do not read CONTACT_TO_EMAIL (stale Cloud Run overrides
// were still delivering to the old inbox).
const CONTACT_TO = 'contact@solariavc.com';
// Digital-card exchanges go to the owner selected from the server allowlist.
function recipientFor(payload) {
  return payload.kind === 'card' ? getCardProfile(payload.cardId)?.email : CONTACT_TO;
}
const CONTACT_FROM = process.env.CONTACT_FROM_EMAIL || 'Solaria Capital <onboarding@resend.dev>';
const KIND_LABEL = {
  fund: 'Medallion Fund',
  ventures: 'Founder',
  founder: 'Founder',
  investor: 'Investor',
  research: 'Research',
  subscribe: 'Research · Subscribe',
  card: 'Digital card · New connection',
  other: 'General',
};

// Simple in-memory rate limiter: max 5 contact POSTs per IP per 10 min.
const rateLog = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const hits = (rateLog.get(ip) || []).filter((t) => now - t < windowMs);
  if (hits.length >= 5) {
    rateLog.set(ip, hits);
    return true;
  }
  hits.push(now);
  rateLog.set(ip, hits);
  return false;
}

async function readJson(req, limit = 20_000) {
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) throw new Error('payload too large');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf-8');
  if (!raw) return {};
  return JSON.parse(raw);
}

function esc(s = '') {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderContactHtml(p) {
  const kindLabel = KIND_LABEL[p.kind] || KIND_LABEL.other;
  const card = p.kind === 'card' ? getCardProfile(p.cardId) : null;
  return `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #04080a; color: #e5e7eb; padding: 28px 24px; max-width: 620px; margin: 0 auto;">
      <div style="border-left: 3px solid #10b981; padding-left: 12px; margin-bottom: 22px;">
        <div style="font-size: 11px; letter-spacing: 0.22em; text-transform: uppercase; color: #34d399;">Solaria Capital · ${p.kind === 'card' ? 'New connection' : 'New inquiry'}</div>
        <div style="font-size: 22px; font-weight: 600; margin-top: 6px;">${esc(kindLabel)}</div>
      </div>
      <table style="width: 100%; border-collapse: collapse;">
        <tr><td style="padding: 6px 0; color: #9ca3af; width: 140px;">From</td><td style="padding: 6px 0;">${esc(p.name)} &lt;${esc(p.email)}&gt;</td></tr>
        ${p.phone ? `<tr><td style="padding: 6px 0; color: #9ca3af;">Phone</td><td style="padding: 6px 0;"><a href="tel:${esc(p.phone.replace(/[^+\d]/g, ''))}" style="color: #6ee7b7;">${esc(p.phone)}</a></td></tr>` : ''}
        ${p.organization ? `<tr><td style="padding: 6px 0; color: #9ca3af;">Organization</td><td style="padding: 6px 0;">${esc(p.organization)}</td></tr>` : ''}
        <tr><td style="padding: 6px 0; color: #9ca3af;">Inquiry</td><td style="padding: 6px 0;">${esc(kindLabel)}</td></tr>
        <tr><td style="padding: 6px 0; color: #9ca3af;">Submitted</td><td style="padding: 6px 0;">${new Date().toISOString()}</td></tr>
      </table>
      <div style="margin-top: 22px; padding-top: 18px; border-top: 1px solid #1f2937;">
        <div style="font-size: 11px; letter-spacing: 0.18em; text-transform: uppercase; color: #9ca3af;">Message</div>
        <div style="margin-top: 10px; white-space: pre-wrap; line-height: 1.55;">${esc(p.message)}</div>
      </div>
      <div style="margin-top: 28px; font-size: 11px; color: #6b7280;">
        Sent from ${card ? `${esc(card.first)}'s digital card` : 'the Solaria Capital contact form'}. Reply directly to this email to respond to ${esc(p.name)}.
      </div>
    </div>
  `;
}

function renderContactText(p) {
  const kindLabel = KIND_LABEL[p.kind] || KIND_LABEL.other;
  const card = p.kind === 'card' ? getCardProfile(p.cardId) : null;
  return [
    `Solaria Capital — ${p.kind === 'card' ? 'new connection via digital card' : `new ${kindLabel} inquiry`}`,
    '',
    `From:         ${p.name} <${p.email}>`,
    p.phone ? `Phone:        ${p.phone}` : null,
    p.organization ? `Organization: ${p.organization}` : null,
    `Inquiry:      ${kindLabel}`,
    `Submitted:    ${new Date().toISOString()}`,
    '',
    '---',
    '',
    p.message,
    card ? `Sent from ${card.first}'s digital card (${card.page}).` : null,
  ]
    .filter(Boolean)
    .join('\n');
}

async function sendViaResend(payload) {
  const apiKey = process.env.RESEND_API_KEY;
  const to = recipientFor(payload);
  if (!to) throw new Error('card recipient is not configured');
  if (!apiKey) {
    console.error('[contact] RESEND_API_KEY not set — cannot send email');
    console.error(`[contact] submission (to ${to}):`, JSON.stringify(payload, null, 2));
    throw new Error('email delivery is not configured');
  }
  const kindLabel = KIND_LABEL[payload.kind] || KIND_LABEL.other;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: CONTACT_FROM,
      to: [to],
      reply_to: payload.email,
      subject: `[Solaria Capital · ${kindLabel}] ${payload.name}`,
      html: renderContactHtml(payload),
      text: renderContactText(payload),
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`resend http ${res.status}: ${body.slice(0, 200)}`);
  }
  return { sent: true };
}

function jsonRes(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function handleContact(req, res) {
  // Cloud Run appends the address it received the request from, so only the last entry is
  // trustworthy; the caller can put anything earlier in the list. Solaria Sign keys its limits
  // the same way (server/sign/index.js). solariavc.com reaches Cloud Run through a domain mapping,
  // so no load balancer adds a hop after it.
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  const ip = forwarded.at(-1) || req.socket.remoteAddress || 'unknown';

  if (rateLimited(ip)) {
    return jsonRes(res, 429, { error: 'rate limited — try again shortly' });
  }

  let p;
  try {
    p = await readJson(req);
  } catch {
    return jsonRes(res, 400, { error: 'invalid json' });
  }

  if (!p || typeof p !== 'object' || Array.isArray(p)) {
    return jsonRes(res, 400, { error: 'invalid json object' });
  }

  // Honeypot: a hidden field bots happily fill but humans don't.
  if (p.website) {
    console.log('[contact] honeypot triggered, silently accepting');
    return jsonRes(res, 200, { ok: true });
  }

  const name = String(p.name || '').trim();
  const email = String(p.email || '').trim();
  const organization = String(p.organization || '').trim().slice(0, 200);
  const phone = String(p.phone || '').trim().slice(0, 40);
  const message = String(p.message || '').trim();
  const kind = [
    'fund',
    'ventures',
    'founder',
    'investor',
    'research',
    'subscribe',
    'card',
    'other',
  ].includes(p.kind)
    ? p.kind
    : 'other';
  const card = kind === 'card' ? getCardProfile(p.cardId) : null;

  if (kind === 'card' && !card) {
    return jsonRes(res, 400, { error: 'unknown digital card' });
  }

  if (!name || name.length > 120) {
    return jsonRes(res, 400, { error: 'name required' });
  }
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) {
    return jsonRes(res, 400, { error: 'valid email required' });
  }
  if (!message || message.length < 3 || message.length > 8000) {
    return jsonRes(res, 400, { error: 'message required (3–8000 chars)' });
  }
  if (card && !card.email) {
    return jsonRes(res, 503, {
      ok: false,
      error: `${card.first}'s contact exchange is not available yet. Please try again later.`,
    });
  }

  try {
    const result = await sendViaResend({
      name, email, phone, organization, message, kind,
      ...(card ? { cardId: card.id } : {}),
    });
    return jsonRes(res, 200, { ok: true, ...result });
  } catch (err) {
    console.error('[contact] send failed:', err);
    return jsonRes(res, 502, {
      ok: false,
      error: 'Could not send your message. Please try again shortly.',
    });
  }
}

// ---- digital business cards: GET /card/:profile-id.vcf ------------------
// The card page links straight to this URL. Served as a real text/vcard
// response, iOS Safari opens the native "Create New Contact" sheet on the
// spot, and Android / desktop download a correctly named .vcf. (A Blob
// download built in the page can't do that on iOS — it lands in Files.)
// No Content-Disposition on purpose: "attachment" makes iOS save to Files
// instead of opening Contacts; browsers that can't render vCards download
// anyway, naming the file after the URL.
const CARD_VCF_ROUTES = new Map(
  Object.values(CARD_PROFILES).map((card) => [`/card/${card.id}.vcf`, card]),
);

function vcfEscape(v) {
  return String(v)
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}

// RFC 2426 line folding: 75 chars, continuation lines start with a space.
function vcfFold(line) {
  const out = [line.slice(0, 75)];
  let rest = line.slice(75);
  while (rest.length) {
    out.push(' ' + rest.slice(0, 74));
    rest = rest.slice(74);
  }
  return out.join('\r\n');
}

// `saved` is the recipient's local calendar date (YYYY-MM-DD), sent by the
// page so the note records when they saved the card, without implying a meeting.
function buildCardVcf(card, savedParam) {
  const fmt = { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' };
  let saved = '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(savedParam || '')) {
    const d = new Date(`${savedParam}T12:00:00Z`);
    // Date normalizes impossible days (for example February 30); reject them.
    if (!Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === savedParam) {
      saved = d.toLocaleDateString('en-US', { ...fmt, timeZone: 'UTC' });
    }
  }
  if (!saved) saved = new Date().toLocaleDateString('en-US', { ...fmt, timeZone: 'America/Los_Angeles' });

  const lines = [
    'BEGIN:VCARD',
    'VERSION:3.0',
    `N:${vcfEscape(card.last)};${vcfEscape(card.first)};;;`,
    `FN:${vcfEscape(`${card.first} ${card.last}`)}`,
    `ORG:${vcfEscape(card.org)}`,
    `TITLE:${vcfEscape(card.title)}`,
    ...(card.tel ? [`TEL;TYPE=CELL,VOICE:${card.tel}`] : []),
    ...(card.email ? [`EMAIL;TYPE=INTERNET,WORK:${card.email}`] : []),
    `item1.URL:${card.site}`,
    'item1.X-ABLabel:Website',
    ...(card.linkedin ? [
      `item2.URL:${card.linkedin}`,
      'item2.X-ABLabel:LinkedIn',
      `X-SOCIALPROFILE;TYPE=linkedin:${card.linkedin}`,
    ] : []),
    `NOTE:${vcfEscape(`Saved on ${saved} — Solaria Capital digital card (${card.page}).`)}`,
    `REV:${new Date().toISOString().replace(/[-:]/g, '').split('.')[0]}Z`,
  ];
  lines.push('END:VCARD');
  return lines.map(vcfFold).join('\r\n') + '\r\n';
}

function handleCardVcf(req, res, url, card) {
  // Keep links from earlier versions of the card working; `saved` takes priority.
  const body = buildCardVcf(card, url.searchParams.get('saved') ?? url.searchParams.get('met'));
  res.writeHead(200, {
    'Content-Type': 'text/vcard; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

// ---- static file serving --------------------------------------------------
// The public site is one page, so an address with no file behind it is a 404 with a small page of
// its own. It used to answer 200 with the home page, which made every mistyped, probed or long-gone
// address (this domain once held a WordPress site) a copy of the home page to search engines.
let notFoundPage;
async function serveNotFound(res) {
  notFoundPage ??= await fs.readFile(path.join(DIST, '404.html')).catch(() => Buffer.from(
    '<!doctype html><meta charset="UTF-8"><title>Page not found</title><h1>Page not found</h1><a href="/">Go to Solaria Capital</a>'));
  res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Robots-Tag': 'noindex' });
  res.end(notFoundPage);
}

// Addresses browsers and phones ask for by habit, sent for good to the files the pages name.
const MOVED = new Map([
  ['/index.html', '/'],
  ['/favicon.ico', '/favicon.svg'],
  ['/apple-touch-icon.png', '/logo.png'],
  ['/apple-touch-icon-precomposed.png', '/logo.png'],
]);

// The pages meant for search: the home page and each research paper. Each is dated by when its file
// last changed, so the dates stay true without anyone editing them.
async function serveSitemap(res) {
  const day = async (file) => {
    const changed = (await fs.stat(path.join(DIST, file))).mtime;
    return (changed.getFullYear() < 2020 ? new Date() : changed).toISOString().slice(0, 10);
  };
  const entries = [{ loc: '/', lastmod: await day('index.html') }];
  const papers = (await fs.readdir(path.join(DIST, 'research')).catch(() => [])).filter((name) => name.endsWith('.pdf')).sort();
  for (const name of papers) entries.push({ loc: '/research/' + encodeURI(name), lastmod: await day(path.join('research', name)) });
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    entries.map((e) => `  <url>\n    <loc>https://${SITE_HOST}${e.loc}</loc>\n    <lastmod>${e.lastmod}</lastmod>\n  </url>\n`).join('') +
    '</urlset>\n';
  res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.end(xml);
}

async function serveStatic(req, res, urlPath) {
  const moved = MOVED.get(urlPath);
  if (moved) {
    res.writeHead(301, { Location: moved, 'Cache-Control': 'public, max-age=86400' });
    res.end();
    return;
  }
  let safe = path.normalize(urlPath).replace(/^(\.\.[\\/])+/, '');
  if (safe === '/' || safe === '') safe = '/index.html';
  let filePath = path.join(DIST, safe);

  let data;
  try {
    const st = await fs.stat(filePath);
    if (st.isDirectory()) filePath = path.join(filePath, 'index.html');
    data = await fs.readFile(filePath);
  } catch {
    await serveNotFound(res);
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME[ext] || 'application/octet-stream';
  const isAsset = safe.startsWith('/assets/');
  const cacheControl = isAsset
    ? 'public, max-age=31536000, immutable'
    : 'no-cache';

  res.writeHead(200, {
    'Content-Type': contentType,
    ...(ext === '.pdf' ? { 'Content-Disposition': 'inline' } : {}),
    'Cache-Control': cacheControl,
  });
  res.end(data);
}

// ---- Solaria Sign pages ---------------------------------------------------
// Signing pages hold private documents, so they load nothing from any other
// origin and can't be framed. wasm-unsafe-eval lets pdf.js decode JPEG 2000 scans.
const SIGN_CSP = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const isSignPage = (pathname) =>
  pathname === '/s' || pathname === '/sign' || pathname === '/sign.html' || pathname.startsWith('/sign/');

async function serveSignPage(res) {
  const data = await fs.readFile(path.join(DIST, 'sign.html'));
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Content-Security-Policy': SIGN_CSP,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow',
  });
  res.end(data);
}

// ---- staff page -----------------------------------------------------------
// A launcher for the team's tools. Each tool signs people in itself; this page is
// only kept out of search results.
async function serveStaffPage(res) {
  const data = await fs.readFile(path.join(DIST, 'staff.html'));
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache',
    'X-Robots-Tag': 'noindex, nofollow',
  });
  res.end(data);
}

// ---- request router -------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const startedAt = Date.now();
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    // solariavc.com is the one address for search. www goes to it for good, and Cloud Run's own
    // addresses for this service, which show the same pages, ask not to be listed.
    const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
    if (host === 'www.' + SITE_HOST && (req.method === 'GET' || req.method === 'HEAD')) {
      res.writeHead(301, { Location: `https://${SITE_HOST}${pathname}${url.search}`, 'Cache-Control': 'public, max-age=3600' });
      res.end();
      return;
    }
    if (host.endsWith('.run.app')) res.setHeader('X-Robots-Tag', 'noindex');
    if (staffApi) {
      const api = /^\/staff\/local-api\/(recovery|code|session|me|terminal-admin(?:\/mode)?|join(?:\/check)?|join-link|join-requests\/[a-f0-9]{64}|accounts(?:\/[A-Za-z0-9_-]+(?:\/invite)?)?)$/.exec(pathname);
      if (api || /^\/staff\/launch\/[A-Za-z0-9-]+$/.test(pathname)) {
        if (api) req.url = '/' + api[1];
        if (api && portalBuild) res.setHeader('X-Portal-Build', portalBuild);
        staffApi.emit('request', req, res);
        return;
      }
      if (/^\/(?:internal|guard|staff\/(?:outbox|launch|local-api))(?:\/|$)/.test(pathname)) {
        res.writeHead(404, { 'Cache-Control': 'no-store' }).end();
        return;
      }
      if (await guardTeamDestination(req, res, '', staffOrigin)) return;
    } else if (process.env.NODE_ENV !== 'production' && await guardTeamDestination(req, res, 'http://127.0.0.1:5173')) return;

    if (pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }

    // Imported on first use, so the marketing site never pays its cold-start cost.
    if (pathname.startsWith('/api/sign/')) {
      const { handleSignApi } = await import('./sign/index.js');
      await handleSignApi(req, res, url);
      return;
    }

    // The old signers' page is now /sign itself. Browsers carry a link's #code
    // across the redirect, so links already in inboxes still open.
    if (pathname === '/sign/my' || pathname === '/sign/my/') {
      res.writeHead(301, { Location: '/sign', 'Cache-Control': 'no-cache' });
      res.end();
      return;
    }

    if (isSignPage(pathname)) {
      await serveSignPage(res);
      return;
    }

    if (pathname === '/staff' || pathname === '/staff/' || pathname === '/staff.html') {
      await serveStaffPage(res);
      return;
    }

    if (pathname === '/api/quotes') {
      const symbols = String(url.searchParams.get('symbols') || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 25);
      if (symbols.length === 0) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'symbols query param required' }));
        return;
      }
      const quotes = await fetchEquityQuotes(symbols);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=15, s-maxage=15',
      });
      res.end(JSON.stringify({ quotes, fetchedAt: new Date().toISOString() }));
      return;
    }

    if (pathname === '/api/contact' && req.method === 'POST') {
      await handleContact(req, res);
      return;
    }

    const card = CARD_VCF_ROUTES.get(pathname);
    if (card) {
      handleCardVcf(req, res, url, card);
      return;
    }

    if (pathname === '/api/crypto') {
      const ids = String(url.searchParams.get('ids') || 'bitcoin,ethereum')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 10);
      const quotes = await fetchCoinGecko(ids);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=30, s-maxage=30',
      });
      res.end(JSON.stringify({ quotes, fetchedAt: new Date().toISOString() }));
      return;
    }

    if (pathname === '/sitemap.xml') {
      await serveSitemap(res);
      return;
    }

    await serveStatic(req, res, pathname);
  } catch (err) {
    console.error('[server] error:', err);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: String(err.message || err) }));
  } finally {
    const ms = Date.now() - startedAt;
    if (ms > 200) console.log(`[server] ${req.method} ${req.url} ${ms}ms`);
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Solaria Capital server listening on :${PORT}, serving ${DIST}`);
});
