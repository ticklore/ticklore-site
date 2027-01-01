/**
 * lib/events.js — the catalogue of events organizers create.
 *
 * Replaces the hardcoded EVENTS object. Same JSON-file approach as the order
 * store: honest for a single-process pilot, and the shape is what a real
 * database would hold later, so swapping the storage out is a contained change.
 *
 * An event here is the ORGANIZER's configuration. When someone buys, these
 * fields become the on-chain TicketData for their ticket.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { ethers } = require("ethers");

const FILE = process.env.EVENT_STORE || path.join(__dirname, "..", "events.json");
const PLATFORM_MINIMUM_UNLOCK_DAYS = 30;

function read() {
  try {
    return JSON.parse(fs.readFileSync(FILE, "utf8"));
  } catch {
    return { events: {} };
  }
}

function write(data) {
  const tmp = FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, FILE);
}

/** A URL-safe slug from the event name, with a short random suffix so two
 *  "Summer Gala"s don't collide. */
function makeKey(name) {
  const base = String(name).toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "event";
  const suffix = Math.random().toString(36).slice(2, 7);
  return `${base}-${suffix}`;
}

/** Fail-closed migration for records written before visibility v2: the old
 *  "holders" state maps to private; the old open-interior "public" maps to
 *  UNLISTED (its interior is now gated like everyone's, and nothing gets
 *  index-visible without a fresh, deliberate choice); absent means private. */
function normalizeVault(e) {
  if (!e) return e;
  // Records from before visibility v2 carry no vaultToken — that's the tell.
  // Their old "public" meant an OPEN INTERIOR, which no longer exists; it maps
  // to UNLISTED, because nothing becomes index-visible without a fresh,
  // deliberate, confirmed choice. Old "holders" (and anything else) → private.
  const legacy = !e.vaultToken;
  if (legacy || !["private", "unlisted", "public"].includes(e.vaultVisibility)) {
    e.vaultVisibility = legacy && e.vaultVisibility === "public" ? "unlisted" : "private";
    if (!legacy) e.vaultVisibility = "private"; // v2 record with a bad value: fail closed
  }
  return e;
}

function list() {
  const data = read();
  return Object.entries(data.events)
    .map(([key, e]) => normalizeVault({ key, ...e }))
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)); // newest first
}

function get(key) {
  const e = read().events[key] || null;
  return e ? normalizeVault({ ...e, key }) : null;
}

/** The plaque token for a private event, generating one for legacy records
 *  that predate it (persisted so emailed links stay stable). */
/** The door PIN, minted on demand.
 *
 *  Redemption is off-chain and switchable, so an event can gain a door long
 *  after it was created — and every event made before door PINs existed has
 *  none at all. Generating here means turning redemption on is enough; there
 *  is no second step to forget on the day. */
function ensureDoorPin(key) {
  const data = read();
  const e = data.events[key];
  if (!e) return null;
  if (!e.doorPin) {
    e.doorPin = String(crypto.randomInt(100000, 1000000));
    write(data);
  }
  return e.doorPin;
}

function ensureVaultToken(key) {
  const data = read();
  const e = data.events[key];
  if (!e) return null;
  if (!e.vaultToken) {
    e.vaultToken = crypto.randomBytes(9).toString("base64url");
    write(data);
  }
  return e.vaultToken;
}

/** Record (or clear) the organizer's connected Stripe account for an event. */
/**
 * An account that EXISTS but cannot take money yet.
 *
 * Account Links onboarding creates the Stripe account first and fills it in
 * second, so there is a window where we hold an account id that would fail
 * every charge sent to it. `stripeAccountId` is read across the app as "this
 * event's money lands here" — checkout routes to it, donations unlock, the
 * console shows connected — so a half-finished account must not be written
 * there. It waits here until Stripe reports charges_enabled.
 *
 * Kept so a treasurer who abandons the form halfway can resume into the SAME
 * account instead of leaving a trail of empty ones behind her.
 */
function setStripePending(key, accountId) {
  const data = read();
  const e = data.events[key];
  if (!e) return null;
  e.stripePendingAccountId = accountId ? String(accountId) : null;
  write(data);
  return e.stripePendingAccountId;
}

function setStripeAccount(key, accountId) {
  const data = read();
  const e = data.events[key];
  if (!e) return null;
  e.stripeAccountId = accountId ? String(accountId) : null;
  e.stripeConnectedAt = accountId ? new Date().toISOString() : null;
  // Promoted out of pending — the account is real now, nothing left to resume.
  if (accountId) e.stripePendingAccountId = null;
  write(data);
  return e.stripeAccountId;
}

/** Revoke & reissue the organizer-dashboard link: the old URL dies the moment
 *  this runs (leaked link, changed chair — one click, clean slate). */
function rotateOrgToken(key) {
  const data = read();
  const e = data.events[key];
  if (!e) return null;
  e.orgToken = crypto.randomBytes(9).toString("base64url");
  write(data);
  return e.orgToken;
}

/** The organizer-dashboard token, generating one for legacy records. */
function ensureOrgToken(key) {
  const data = read();
  const e = data.events[key];
  if (!e) return null;
  if (!e.orgToken) {
    e.orgToken = crypto.randomBytes(9).toString("base64url");
    write(data);
  }
  return e.orgToken;
}

/**
 * Validate and store a new event. Returns { key } or throws with a message
 * safe to show the organizer.
 *
 * Note what is NOT validated away: ampersands, quotes, and angle brackets in
 * the name. The contract escapes those at render time, so "Mom & Dad's 50th"
 * is a perfectly good event name and must survive intact.
 */
function create(input) {
  const name = String(input.name || "").trim();
  if (!name) throw new Error("Event name is required.");
  if (name.length > 80) throw new Error("Event name is a bit long — keep it under 80 characters.");

  const tier = String(input.tier || "General Admission").trim().slice(0, 40);
  const blurb = String(input.blurb || "").trim().slice(0, 200);

  // Price arrives as dollars from the form; store whole cents to match the
  // contract. Guard against the classic floating-point cents error.
  const dollars = Number(input.priceDollars);
  if (Number.isNaN(dollars) || dollars < 0) throw new Error("Price must be zero or a positive number.");
  if (dollars > 100000) throw new Error("Price seems too high — is that right?");
  const priceCents = Math.round(dollars * 100);

  const date = String(input.date || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Please choose an event date.");
  if (Number.isNaN(new Date(date + "T12:00:00").getTime())) throw new Error("That date doesn't look valid.");

  // Unlock window: how long after the event before a ticket can be transferred.
  // Platform floor is 30 days; an organizer may go longer, never shorter.
  let unlockDays = Number(input.unlockDays);
  if (Number.isNaN(unlockDays)) unlockDays = PLATFORM_MINIMUM_UNLOCK_DAYS;
  unlockDays = Math.max(unlockDays, PLATFORM_MINIMUM_UNLOCK_DAYS);

  const nonTransferable = input.nonTransferable === true || input.nonTransferable === "true";

  // Sponsor credits (optional) — V3 allows a LIST; each ticket carries one and
  // they rotate across the run. Backward compatible with the old single
  // sponsorLabel/sponsorName pair. Stored raw; escaped at render time.
  let sponsors = Array.isArray(input.sponsors) ? input.sponsors : null;
  if (!sponsors) {
    const nm = String(input.sponsorName || "").trim();
    sponsors = nm ? [{ leadIn: String(input.sponsorLabel || "").trim(), name: nm }] : [];
  }
  sponsors = sponsors
    .map((s) => ({
      leadIn: String(s.leadIn ?? s.sponsorLabel ?? "").trim().slice(0, 28),
      name: String(s.name ?? s.sponsorName ?? "").trim().slice(0, 44),
    }))
    .filter((s) => s.name.length > 0)
    .slice(0, 128);
  // A single lead-in/name mirror (the first sponsor) so the V2 render path and
  // any preview that still reads the single pair keep working.
  const sponsorLabel = sponsors[0]?.leadIn || "";
  const sponsorName = sponsors[0]?.name || "";

  // Lane: "standard" (public, self-serve) or "sponsor" (concierge, admin-only,
  // claim-distributed). Sponsor events also carry their blocks — how many
  // tickets each sponsor backs — which drives claim-code generation.
  const mode = input.mode === "sponsor" ? "sponsor" : "standard";
  const blocks = Array.isArray(input.blocks)
    ? input.blocks.map((b) => ({
        sponsorRef: Number(b.sponsorRef) || 0,
        count: Math.max(0, Math.floor(Number(b.count) || 0)),
        sponsorName: String(b.sponsorName || "").slice(0, 44),
        priceCents: Math.max(0, Math.round(Number(b.priceCents) || 0)),
        sectionRef: Number(b.sectionRef) || 0,
        section: String(b.section || "").slice(0, 32),
        // Online blocks are sold through the card payment gate: their codes are
        // never printed — the webhook hands them out by email, one per payment.
        online: b.online === true || b.online === "true",
        // Stub-label scheme for this block ("BLUE" starting at 105, padded).
        labelPrefix: String(b.labelPrefix || "").slice(0, 16),
        labelStart: b.labelStart != null ? Number(b.labelStart) : null,
        labelPad: Number(b.labelPad) || 2,
      }))
    : [];

  // Seller activation (optional, for cash sales): printed codes start DORMANT
  // and the desk activates each one at the moment of sale with this PIN — the
  // gift-card model. A photographed or stolen card is worthless paper. The PIN
  // is per-event and deliberately NOT the admin password: desk volunteers never
  // hold the master key.
  // Vault visibility v2 (docs/vault-urls-privacy-seo.md): three states, and
  // they govern ONLY the Event Page — the plaque. The interior (photos, faces,
  // memories) is ticket-gated in every state; no configuration makes it public.
  //   private (DEFAULT, fail closed) — plaque unreachable without the token
  //   unlisted — plaque reachable by direct link, never indexed
  //   public   — plaque indexable (a deliberate, confirmed, one-way choice)
  const vaultVisibility = ["private", "unlisted", "public"].includes(input.vaultVisibility)
    ? input.vaultVisibility
    : "private";
  // The plaque key for private events: a slug must never be enough on its own.
  const vaultToken = crypto.randomBytes(9).toString("base64url");
  // The organizer dashboard share-link key: a read-only window (counts, never
  // names) Alex hands the committee chair. A link, not a login.
  const orgToken = crypto.randomBytes(9).toString("base64url");

  const activationRequired = input.activationRequired === true || input.activationRequired === "true";
  const sellerPin = activationRequired
    ? (String(input.sellerPin || "").trim().slice(0, 12) || String(crypto.randomInt(100000, 1000000)))
    : null;
  // V4 fields: named sections ("Table 7") the tickets reference, and whether
  // the keepsake shows its price at all (default ON; hiding is deliberate).
  const sections = Array.isArray(input.sections)
    ? input.sections.map((s) => String(s || "").trim().slice(0, 32)).filter(Boolean)
    : [];
  const showPrice = !(input.showPrice === false || input.showPrice === "false");
  // Door check-in (redemption) — per-event opt-in, off by default. When on, a
  // claimed ticket can be redeemed at the door (flips the contract's redeem
  // flag; the keepsake gains its ADMITTED stamp). Keepsake-only events leave it off.
  const redemptionEnabled = input.redemptionEnabled === true || input.redemptionEnabled === "true";
  // The door's own key. Volunteers working a door must never hold
  // ADMIN_PASSWORD — that one opens the whole console, every event, the
  // backups and the custody ledger. This PIN admits guests to THIS event and
  // does nothing else, so it can be handed to whoever is standing at the door.
  const doorPin = redemptionEnabled
    ? (String(input.doorPin || "").trim().slice(0, 12) || String(crypto.randomInt(100000, 1000000)))
    : null;

  // Who may SUBMIT memories to the vault. "open" (default): anyone with the
  // vault link — photos are donations, and the curation gate is the real
  // protection. "holders": only verified keepsake holders (Privy sign-in +
  // a claim record for this event) — for sensitive events, same instinct as
  // soulbound. Publishing always requires the curator either way.
  const vaultSubmissions = input.vaultSubmissions === "holders" ? "holders" : "open";

  // Ticket design — whitelisted so a bad value can't reach the renderer.
  const PALETTES = ["teal", "midnight", "burgundy", "forest", "plum"];
  const STYLES = ["classic", "modern", "elegant"];
  const palette = PALETTES.includes(input.palette) ? input.palette : "teal";
  const style = STYLES.includes(input.style) ? input.style : "classic";

  // Buyer personalization is OFF unless the organizer opts in. When off, the
  // buy page never shows the name/message fields.
  const allowInscription = input.allowInscription === true || input.allowInscription === "true";

  // V2 event-model fields.
  const venue = String(input.venue || "").trim().slice(0, 60);
  const soulbound = input.soulbound === true || input.soulbound === "true";
  // The on-chain event id, set once the event is created on-chain, plus which
  // contract version created it (2 or 3) so a later buy mints on the matching
  // one across a flip. Undefined version = a legacy V2 event.
  const onChainEventId = input.onChainEventId != null ? String(input.onChainEventId) : null;
  const onChainVersion = input.onChainVersion != null ? Number(input.onChainVersion) : null;

  const data = read();

  // Guard against accidental double-submits (double-click, a network retry that
  // still reached the server, an impatient second tap): if an identical event
  // was created in the last minute, return that one instead of making a twin.
  // Older identical events are left alone — legitimately re-creating the same
  // event another day should still work.
  const RECENT_MS = 60_000;
  const nowMs = Date.now();
  for (const [k, e] of Object.entries(data.events)) {
    if (e.name === name && e.tier === tier && e.priceCents === priceCents &&
        e.date === date && e.blurb === blurb && e.unlockDays === unlockDays &&
        e.nonTransferable === nonTransferable &&
        nowMs - new Date(e.createdAt).getTime() < RECENT_MS) {
      return { key: k, duplicate: true };
    }
  }

  const key = makeKey(name);
  data.events[key] = {
    name, tier, blurb, priceCents, date, unlockDays, nonTransferable,
    sponsorLabel, sponsorName, sponsors, palette, style, allowInscription,
    venue, soulbound, onChainEventId, onChainVersion, mintedCount: 0,
    mode, blocks, redemptionEnabled, sections, showPrice, vaultSubmissions,
    vaultVisibility, vaultToken, orgToken, activationRequired, sellerPin, doorPin,
    // Stripe Connect: when set, card sales run ON the organizer's own Stripe
    // (they are merchant of record; our fee peels off automatically). Null =
    // platform-collect pilot mode or a free event.
    stripeAccountId: null,
    createdAt: new Date().toISOString(),
  };
  write(data);
  return { key };
}

/** Count one more mint against an event and return the new running total
 *  (1-based). Used to rotate ticket sponsor assignments across the run. Returns
 *  0 for an unknown key (e.g. a seed event, which isn't in this store). */
function recordMint(key) {
  const data = read();
  const e = data.events[key];
  if (!e) return 0;
  e.mintedCount = (e.mintedCount || 0) + 1;
  write(data);
  return e.mintedCount;
}

/** Remove an event by key. Returns true if it existed, false if not found.
 *  Only affects organizer-created events; the seed events live in code and are
 *  not in this store, so they can't be deleted here. */
function remove(key) {
  const data = read();
  if (!data.events[key]) return false;
  delete data.events[key];
  write(data);
  return true;
}

module.exports = { list, get, create, remove, recordMint, ensureVaultToken, ensureDoorPin, enableActivation, setBanner, setVaultVisibility, ensureOrgToken, rotateOrgToken, setStripeAccount, setStripePending, PLATFORM_MINIMUM_UNLOCK_DAYS };

/**
 * Turn on seller activation for an event that was created without it, and mint
 * the desk's PIN if it has none. Needed when a CASH block is added after the
 * fact: printed stubs must be worthless until someone takes money for them, and
 * the activate route refuses to work unless the event carries both of these.
 * Idempotent — safe to call on an event that already has activation.
 */
function enableActivation(key) {
  const data = read();
  const e = data.events[key];
  if (!e) return null;
  if (!e.activationRequired) e.activationRequired = true;
  if (!e.sellerPin) e.sellerPin = String(crypto.randomInt(100000, 1000000));
  write(data);
  return e.sellerPin;
}

/**
 * Set (or clear) a vault banner for an event. When present the vault hero
 * renders the artwork full-width and undimmed with no text over it — a
 * commissioned banner already carries the name and the date, and printing the
 * hero copy on top of it gives you both twice.
 */
/** Change who can reach an event's vault PLAQUE after it is created.
 *  The interior never moves: photographs and letters stay behind the
 *  holder check in /vault/:key/view in every state. This only decides
 *  whether the plaque itself needs the secret token in the URL.
 *    private  - the token is required; a miss looks like nothing exists
 *    unlisted - the link alone opens the plaque; never indexed
 *    public   - as unlisted, plus a descriptive head and indexing
 */
function setVaultVisibility(key, value) {
  if (!["private", "unlisted", "public"].includes(value)) return null;
  const data = read();
  const e = data.events[key];
  if (!e) return null;
  e.vaultVisibility = value;
  write(data);
  // Keep the token alive even while the plaque is open, so the link still
  // works if this is ever set back to private.
  ensureVaultToken(key);
  return value;
}

function setBanner(key, url) {
  const data = read();
  const e = data.events[key];
  if (!e) return null;
  e.bannerUrl = url ? String(url).slice(0, 300) : null;
  write(data);
  return e.bannerUrl;
}
