/**
 * lib/concierge.js — the admin-only backend for sponsor keepsake events (Lane B).
 *
 * These events are NOT self-serve. Ticklore builds them by hand: define the
 * sponsors and how many tickets each one backs (their block), and the tool
 * creates the event on-chain (V3, which stores the sponsor list) and generates
 * one claim code per ticket, each tagged with its sponsor. Nothing mints yet —
 * tickets lazy-mint when attendees claim their codes (see lib/claims.js and the
 * /claim route). Usually free to the attendee; the sponsor funds it.
 *
 * Gated by ADMIN_PASSWORD, separate from the organizer password — only Ticklore
 * reaches this.
 */

const express = require("express");
const crypto = require("crypto");
const QRCode = require("qrcode");
const events = require("./events");
const claims = require("./claims");
const moderation = require("./moderation");
const names = require("./names");
const magic = require("./magic");
const txq = require("./txqueue");
const ticklorev3 = require("./ticklore-v3");
const ticklorev4 = require("./ticklore-v4");
const ticklorev5 = require("./ticklore-v5");
const ticklorev6 = require("./ticklore-v6");
const privyLib = require("./privy");

function mountConcierge(app, { chainV3, chainV4, chainV5, chainV6 }) {
  const PASSWORD = process.env.ADMIN_PASSWORD;
  const PUBLIC_URL = process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3000}`;

  // The newest configured event-model contract does the work. V4 adds named
  // sections + the price-display switch; V3 (multi-sponsor only) is the
  // fallback until the flip.
  const activeChain = chainV6 || chainV5 || chainV4 || chainV3;

  // Every chain write goes through the queue in ./txqueue: one signer means
  // one nonce counter, and two overlapping sends fight over it. Same call
  // shape as the library functions, so call sites read unchanged.
  const mint = (lib, contract, args) => txq.run(() => lib.mintTicket(contract, args));
  const redeem = (lib, contract, tokenId) => txq.run(() => lib.redeemTicket(contract, tokenId));
  const activeLib = chainV6 ? ticklorev6 : (chainV5 ? ticklorev5 : (chainV4 ? ticklorev4 : ticklorev3));
  const activeVersion = chainV6 ? 6 : (chainV5 ? 5 : (chainV4 ? 4 : 3));
  // A token's ids only mean anything on the contract that created it.
  const chainByVersion = { 6: chainV6, 5: chainV5, 4: chainV4, 3: chainV3 };
  const libByVersion = { 6: ticklorev6, 5: ticklorev5, 4: ticklorev4, 3: ticklorev3 };

  // Privy (optional, env-gated like every other flip — see lib/privy.js).
  // When configured, the claim flow upgrades: email OTP proves the claimant
  // owns the address, and the keepsake mints straight into THEIR embedded
  // wallet. Without the env vars, claims keep the custodial email flow.
  const PRIVY = privyLib.config;
  const privyClient = !!PRIVY;
  const privyWalletFromToken = privyLib.walletFromToken;

  function checkPassword(req, res, next) {
    if (!PASSWORD) {
      return res.status(500).json({ error: "Concierge access is not configured (ADMIN_PASSWORD unset)." });
    }
    const given = req.get("x-admin-password") || "";
    const a = Buffer.from(given), b = Buffer.from(PASSWORD);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ error: "Wrong password." });
    }
    next();
  }

  /** Create a sponsor event: record it on-chain (V3, with the sponsor list),
   *  store it as a sponsor-mode event, and generate one claim code per ticket. */
  app.post("/admin/create", express.json(), checkPassword, async (req, res) => {
    try {
      if (!activeChain) {
        throw new Error("Sponsor events need the V3+ contract — set TICKLORE_CONTRACT_V4 (or _V3).");
      }
      const body = req.body || {};

      // Turn the block rows [{leadIn, name, count, priceDollars, section}] into
      // the on-chain sponsor + section lists and the blocks that drive code
      // generation. Refs are 1-based, in on-chain order.
      // THE BATCH IS THE PRODUCT: a block may have NO sponsor (plain tickets the
      // organizer sells however they like — sponsorRef 0), each block can carry
      // a price (what the buyer pays the ORGANIZER directly, engraved), and on
      // V4 a block can name its SECTION ("Table 7") — the seat as memory.
      const rawBlocks = Array.isArray(body.blocks) ? body.blocks : [];
      const sponsors = [];
      const sections = [];
      const blocks = [];
      for (const b of rawBlocks) {
        const count = Math.max(0, Math.floor(Number(b.count) || 0));
        if (count < 1) continue; // skip empty rows
        const name = String(b.name || "").trim();
        const leadIn = String(b.leadIn || "").trim();
        const dollars = Number(b.priceDollars) || 0;
        if (dollars < 0) throw new Error("A block price can't be negative.");
        if (dollars > 100000) throw new Error("A block price seems too high — is that right?");
        const priceCents = Math.round(dollars * 100);

        // Sections dedup: two blocks naming "Table 7" share one on-chain entry.
        const section = String(b.section || "").trim().slice(0, 32);
        let sectionRef = 0;
        if (section) {
          const existing = sections.findIndex((s) => s.toLowerCase() === section.toLowerCase());
          sectionRef = existing >= 0 ? existing + 1 : sections.push(section);
        }

        // Online blocks are sold through the card payment gate — their codes
        // are never printed; the webhook emails them out one per payment.
        const online = b.online === true || b.online === "true";

        // Stub labels: "BLUE 105" → BLUE 105, BLUE 106… (start honored, zero-
        // padding preserved: "BLUE 07" pads to 2). Plain "BLUE" starts at 1.
        // Labels are for humans — inventory, reconciliation, matching stock
        // already printed; the claim CODE stays the machine's random key.
        const labelRaw = String(b.label || "").trim().slice(0, 20);
        const lm = labelRaw ? labelRaw.match(/^(.*?)[\s\-#]*(\d+)?$/) : null;
        const labelPrefix = lm ? lm[1].trim().toUpperCase() : "";
        const labelStart = lm && lm[2] ? parseInt(lm[2], 10) : (labelRaw ? 1 : null);
        const labelPad = lm && lm[2] ? lm[2].length : 2;

        if (name) {
          sponsors.push({ leadIn, name });
          blocks.push({ sponsorRef: sponsors.length, count, sponsorName: name, priceCents, sectionRef, section, online, labelPrefix, labelStart, labelPad });
        } else {
          blocks.push({ sponsorRef: 0, count, sponsorName: "", priceCents, sectionRef, section, online, labelPrefix, labelStart, labelPad });
        }
      }
      if (!blocks.length) throw new Error("Add at least one block with a ticket count of 1 or more.");
      if (sections.length && activeVersion < 4) throw new Error("Sections need the V4 contract — set TICKLORE_CONTRACT_V4.");

      const totalTickets = blocks.reduce((s, b) => s + b.count, 0);
      if (totalTickets > 1000) throw new Error("That's over 1000 tickets — split it into more than one event for now.");

      const showPrice = !(body.showPrice === false || body.showPrice === "false");

      // Discreet event (privacy defaults, docs/privacy-defaults.md): one flag
      // sets the whole posture — soulbound keepsakes (can never leave the
      // community), holders-only vault viewing AND submissions. The on-chain
      // name should be neutral; the form reminds the admin before creating.
      const discreet = body.discreet === true || body.discreet === "true";

      // 1) On-chain event (records the sponsor + section lists, permanent).
      const ev = await activeLib.createEvent(activeChain.contract, {
        name: body.name, venue: body.venue, date: body.date, palette: body.palette,
        sponsors, sections, showPrice, inscriptionsAllowed: false, soulbound: discreet,
      });

      // 2) Store it as a sponsor-mode event (free; not shown in the public shop).
      const activationRequired = body.activationRequired === true || body.activationRequired === "true";
      const { key } = events.create({
        name: body.name, venue: body.venue, date: body.date, palette: body.palette,
        priceDollars: 0, sponsors, sections, showPrice, mode: "sponsor", blocks,
        onChainEventId: ev.eventId, onChainVersion: activeVersion,
        allowInscription: false, soulbound: discreet,
        redemptionEnabled: body.redemptionEnabled === true || body.redemptionEnabled === "true",
        vaultSubmissions: discreet ? "holders" : body.vaultSubmissions,
        // Visibility v2: fail closed. Discreet forces private; otherwise the
        // organizer's explicit choice (events.js validates; default private).
        vaultVisibility: discreet ? "private" : body.vaultVisibility,
        activationRequired,
      });
      const stored = events.get(key);

      // 3) One claim code per ticket in every block (print codes start dormant
      //    when activation is on; online codes are born active).
      const codes = claims.generate(key, blocks, { activationRequired });

      res.json({
        ok: true, key, eventId: ev.eventId, codeCount: codes.length,
        sellerPin: stored ? stored.sellerPin : null,
        doorPin: stored ? stored.doorPin : null,
        onlineCount: codes.filter((c) => c.channel === "online").length,
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  /** List sponsor events with claim stats, for the admin console. */
  app.get("/admin/events", checkPassword, (req, res) => {
    const sponsorEvents = events.list()
      .filter((e) => e.mode === "sponsor")
      .map((e) => ({
        key: e.key, name: e.name, venue: e.venue, date: e.date,
        onChainEventId: e.onChainEventId, blocks: e.blocks || [],
        // The read-only share link for the committee chair (counts, no names).
        dashUrl: `/organizer/${encodeURIComponent(e.key)}?t=${e.orgToken || events.ensureOrgToken(e.key) || ""}`,
        stripeConnected: !!e.stripeAccountId,
        // Minted on read for any event with a door, including ones created
        // before door PINs existed and ones that gained redemption later.
        doorPin: e.redemptionEnabled ? (e.doorPin || events.ensureDoorPin(e.key)) : null,
        // Does this event have a card lane at all? A block marked "online" is
        // what creates one — without it there is no /buy page to link to.
        hasOnline: (e.blocks || []).some((b) => b.online),
        ...claims.statsByEvent(e.key),
      }));
    res.json({ events: sponsorEvents });
  });

  /** Revoke & reissue an event's organizer-dashboard link. The old URL stops
   *  working the moment this returns. */
  app.post("/admin/event/:key/rotate-dash", checkPassword, (req, res) => {
    const token = events.rotateOrgToken(req.params.key);
    if (!token) return res.status(404).json({ ok: false, error: "No such event." });
    res.json({ ok: true, dashUrl: `/organizer/${encodeURIComponent(req.params.key)}?t=${token}` });
  });

  /** Delete a sponsor event and its claim codes. */
  /**
   * Add a block of CASH (print-channel) tickets to an event that was created
   * online-only. Three things have to happen together or the stubs are useless:
   * seller activation gets switched on, the desk gets a PIN, and the codes are
   * born dormant. A printed sheet should be worthless until someone takes money
   * for it — activation is what turns paper into a ticket.
   *
   * Pairs with the retire-on-activate hook: selling a cash ticket removes one
   * unsold online seat, so the room is never sold twice over.
   */
  app.post("/admin/event/:key/add-cash", express.json(), checkPassword, (req, res) => {
    try {
      const e = events.get(req.params.key);
      if (!e || e.mode !== "sponsor") return res.status(404).json({ ok: false, error: "No such sponsor event." });
      const body = req.body || {};
      const count = Math.max(1, Math.min(500, Math.floor(Number(body.count) || 0)));
      const priceCents = Math.max(0, Math.round(Number(body.priceCents) || 0));
      const labelPrefix = String(body.labelPrefix || "").trim().slice(0, 20);
      const sellerPin = events.enableActivation(req.params.key);
      const codes = claims.generate(req.params.key, [{
        count, priceCents, online: false, labelPrefix, labelStart: 1, labelPad: 2,
      }], { activationRequired: true });
      res.json({ ok: true, added: codes.length, sellerPin });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  /**
   * Orphan cleanup — codes whose event no longer resolves.
   *
   * Listing is read-only and safe to hit whenever. Removal is deliberately
   * awkward: one dead key per call, and the caller has to echo back the exact
   * count it was shown. A stale tab cannot purge a group that grew after it
   * was rendered, and a wrong key removes nothing rather than something.
   */
  app.get("/admin/orphans", checkPassword, (req, res) => {
    res.json({ ok: true, groups: claims.orphans((k) => !!events.get(k)) });
  });

  app.post("/admin/orphans/purge", express.json(), checkPassword, (req, res) => {
    const eventKey = String((req.body && req.body.eventKey) || "");
    const expect = Number(req.body && req.body.expect);
    if (!eventKey) return res.status(400).json({ ok: false, error: "eventKey is required." });
    const live = (k) => !!events.get(k);
    const group = claims.orphans(live).find((g) => g.eventKey === eventKey);
    if (!group) return res.status(404).json({ ok: false, error: "Nothing stranded under that key." });
    if (!Number.isFinite(expect) || expect !== group.total) {
      return res.status(409).json({ ok: false, error: "Count has moved — re-read the list first.", actual: group.total });
    }
    const removed = claims.removeOrphans(live, eventKey);
    console.log("✓ purged " + removed + " stranded code(s) from " + eventKey);
    res.json({ ok: true, removed });
  });

  /** A face for the two endpoints above. Nobody should delete records they
   *  have not looked at, so the list comes first and the button carries the
   *  count it was rendered with. */
  app.get("/admin/cleanup", (req, res) => {
    res.type("html").send(`<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Stranded tickets</title>
<style>
  :root{--ink:#0E262B;--deep:#081619;--gold:#C9A227;--bright:#E3C25E;--paper:#F1E9DD;--line:rgba(241,233,221,.16)}
  *{box-sizing:border-box}
  body{margin:0;background:var(--deep);color:var(--paper);font:16px/1.5 system-ui,sans-serif;padding:18px;max-width:780px}
  h1{font-size:1.2rem;margin:0 0 6px}
  .sub{color:rgba(241,233,221,.6);font-size:.88rem;margin-bottom:16px}
  .grp{border:1px solid var(--line);border-radius:10px;padding:14px;margin-top:12px;background:var(--ink)}
  .key{font-weight:600;word-break:break-all}
  .meta{font-size:.82rem;color:rgba(241,233,221,.62);margin-top:4px}
  .warn{color:#E3A55E}
  table{width:100%;border-collapse:collapse;margin-top:10px;font-size:.8rem}
  td{padding:5px 6px;border-top:1px solid var(--line);color:rgba(241,233,221,.72);word-break:break-all}
  button{font:inherit;margin-top:12px;padding:10px 14px;border-radius:8px;cursor:pointer;
    border:1px solid rgba(227,120,120,.5);background:transparent;color:#E89090}
  button:hover{background:rgba(227,120,120,.12)}
  .ok{color:var(--bright)}
</style>
<h1>Stranded tickets</h1>
<div class="sub">Codes pointing at an event that no longer exists. They cannot be claimed &mdash; the guest signs in, types the code, and only then gets turned away &mdash; and they clutter the door desk.</div>
<div id="out">Loading&hellip;</div>
<script>
var PW = sessionStorage.getItem('tl_admin_pw') || prompt('Admin password');
if (PW) sessionStorage.setItem('tl_admin_pw', PW);
var out = document.getElementById('out');
function esc(s){ return String(s==null?'':s).replace(/[&<>"]/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]; }); }
function load(){
  out.textContent = 'Loading...';
  fetch('/admin/orphans', { headers: { 'x-admin-password': PW } })
    .then(function(r){ return r.json(); })
    .then(function(d){
      var g = (d && d.groups) || [];
      if (!g.length) { out.innerHTML = '<div class="grp ok">Nothing stranded. Every code points at a live event.</div>'; return; }
      out.innerHTML = g.map(function(x){
        var rows = x.samples.map(function(s){
          return '<tr><td>' + esc(s.code) + '</td><td>' + esc(s.who) + '</td><td>' + esc(s.status) + '</td><td>' + esc(s.channel) + '</td></tr>';
        }).join('');
        var more = x.total > x.samples.length ? '<div class="meta">and ' + (x.total - x.samples.length) + ' more</div>' : '';
        var minted = x.minted ? '<div class="meta warn">' + x.minted + ' already minted on-chain. The keepsake itself survives &mdash; only this bookkeeping row goes.</div>' : '';
        return '<div class="grp"><div class="key">' + esc(x.eventKey) + '</div>' +
          '<div class="meta">' + x.total + ' code(s), ' + x.claimed + ' claimed</div>' + minted +
          '<table>' + rows + '</table>' + more +
          '<button data-key="' + esc(x.eventKey) + '" data-n="' + x.total + '">Remove these ' + x.total + '</button></div>';
      }).join('');
    })
    .catch(function(){ out.textContent = 'Could not load - wrong password?'; });
}
document.addEventListener('click', function(ev){
  var b = ev.target && ev.target.closest ? ev.target.closest('button[data-key]') : null;
  if (!b) return;
  var key = b.getAttribute('data-key'), n = Number(b.getAttribute('data-n'));
  if (!confirm('Permanently remove ' + n + ' code(s) from "' + key + '"? This cannot be undone.')) return;
  b.disabled = true; b.textContent = 'Removing...';
  fetch('/admin/orphans/purge', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-password': PW },
    body: JSON.stringify({ eventKey: key, expect: n }) })
    .then(function(r){ return r.json(); })
    .then(function(d){ if (d && d.ok) { load(); } else { b.disabled = false; b.textContent = 'Failed: ' + ((d && d.error) || 'unknown'); } })
    .catch(function(){ b.disabled = false; b.textContent = 'Failed - try again'; });
});
load();
</script>`);
  });

  /**
   * FINISHING THE NIGHT — mint the keepsakes nobody claimed.
   *
   * A pilot ends with a long tail: people who paid, came, danced, and never
   * once opened the email. Their ticket is real and their seat was real; only
   * the keepsake is missing. This walks that tail and mints it for them.
   *
   * Two populations, deliberately separate:
   *   attended — attendedAt is set but no tokenId. Their door settle never
   *              finished. Re-running settleAdmission mints AND stamps
   *              ADMITTED, which is what the night actually was.
   *   sold     — paid or rostered, never came, never claimed. Mint only. No
   *              stamp: they were not there, and the keepsake should not say
   *              they were.
   *
   * Survey is read-only. Nothing mints until someone presses a button, and
   * then only in small batches so a slow chain cannot time out a request and
   * leave the ledger guessing.
   */
  function finishSurvey(key) {
    const out = { attended: [], sold: [], stuck: [], done: 0, dormant: 0, total: 0 };
    for (const c of claims.listByEvent(key)) {
      out.total++;
      if (c.tokenId) { out.done++; continue; }
      if (c.status === "claiming") { out.stuck.push(c.code); continue; }
      // Never sold: a printed card that the desk never activated is paper,
      // not a guest. Minting it would invent an attendee.
      const channel = c.channel || "print";
      const isSold =
        channel === "roster" ||
        (channel === "online" && !!c.assignedTo) ||
        (channel === "print" && c.active !== false);
      if (!isSold) { out.dormant++; continue; }
      const row = { code: c.code, who: c.email || c.assignedTo || c.label || "", channel };
      if (c.attendedAt || c.redeemedAt) out.attended.push(row);
      else out.sold.push(row);
    }
    return out;
  }

  app.get("/admin/finish/:key", checkPassword, async (req, res) => {
    const e = events.get(req.params.key);
    if (!e) return res.status(404).json({ ok: false, error: "No such event." });
    const survey = finishSurvey(req.params.key);
    let gasEth = null;
    try {
      const { formatEther } = require("ethers");
      const ch = chainByVersion[e.onChainVersion] || activeChain;
      if (ch) gasEth = Number(formatEther(await ch.provider.getBalance(ch.signer.address))).toFixed(6);
    } catch (_) { gasEth = null; }
    res.json({ ok: true, event: e.name, gasEth, ...survey });
  });

  app.post("/admin/finish/:key", express.json(), checkPassword, async (req, res) => {
    const key = req.params.key;
    const details = events.get(key);
    if (!details) return res.status(404).json({ ok: false, error: "No such event." });
    if (!details.onChainEventId) return res.status(400).json({ ok: false, error: "This event has no on-chain id." });

    const scope = String((req.body && req.body.scope) || "");
    if (scope !== "attended" && scope !== "sold") {
      return res.status(400).json({ ok: false, error: "scope must be attended or sold." });
    }
    const limit = Math.min(Math.max(Number((req.body && req.body.limit) || 5), 1), 20);

    const chain = chainByVersion[details.onChainVersion] || chainV3;
    const lib = libByVersion[details.onChainVersion] || ticklorev3;
    if (!chain) return res.status(400).json({ ok: false, error: "No chain configured for this event's contract." });

    // Stop before the tank runs dry rather than halfway through a batch: a
    // failed mint costs a retry, but a run that dies mid-list costs trust in
    // the numbers on the screen.
    try {
      const { formatEther } = require("ethers");
      const eth = Number(formatEther(await chain.provider.getBalance(chain.signer.address)));
      if (eth < 0.0002) {
        return res.status(400).json({ ok: false, error: `Gas too low (${eth.toFixed(6)} ETH). Top up the minter first.` });
      }
    } catch (_) { /* if we cannot read it, try anyway and let the mint speak */ }

    const queue = finishSurvey(key)[scope].slice(0, limit);
    const minted = [], failed = [];

    for (const row of queue) {
      const rec = claims.get(row.code);
      if (!rec || rec.tokenId) continue;
      try {
        if (scope === "attended") {
          // Exactly what the door would have done, finished late.
          await settleAdmission(row.code, rec.label || "");
          const after = claims.get(row.code);
          if (after && after.tokenId) minted.push({ code: row.code, tokenId: after.tokenId });
          else failed.push({ code: row.code, error: "settle did not produce a ticket" });
        } else {
          if (!claims.reserve(row.code)) { failed.push({ code: row.code, error: "already being claimed" }); continue; }
          try {
            const r = await mint(lib, chain.contract, {
              eventId: details.onChainEventId,
              to: chain.signer.address,
              price: rec.priceCents || 0,
              buyerName: "",
              inscription: "",
              sponsorRef: rec.sponsorRef,
              sectionRef: rec.sectionRef || 0,
            });
            claims.finalize(row.code, { email: rec.assignedTo || rec.email || "", tokenId: r.tokenId, address: null });
            minted.push({ code: row.code, tokenId: r.tokenId });
            console.log(`  \u2713 finish mint ${row.code} \u2192 #${r.tokenId}`);
          } catch (err) {
            claims.release(row.code);
            failed.push({ code: row.code, error: err.message });
            console.error(`  \u26a0 finish mint failed for ${row.code}: ${err.message}`);
          }
        }
      } catch (err) {
        failed.push({ code: row.code, error: err.message });
      }
    }

    const after = finishSurvey(key);
    res.json({ ok: true, minted, failed, remaining: after[scope].length });
  });

  /** Release codes a crashed attempt left mid-claim, so they can mint again. */
  app.post("/admin/finish/:key/unstick", express.json(), checkPassword, (req, res) => {
    const stuck = finishSurvey(req.params.key).stuck;
    for (const code of stuck) claims.release(code);
    res.json({ ok: true, released: stuck.length });
  });

  /** The face for the finisher. Survey first, always; minting is a button. */
  app.get("/admin/finish", (req, res) => {
    res.type("html").send(`<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Finish the night</title>
<style>
  :root{--ink:#0E262B;--deep:#081619;--gold:#C9A227;--bright:#E3C25E;--paper:#F1E9DD;--sage:#7FB3A6;--line:rgba(241,233,221,.16)}
  *{box-sizing:border-box}
  body{margin:0;background:var(--deep);color:var(--paper);font:16px/1.55 system-ui,sans-serif;padding:20px;max-width:760px}
  h1{font-size:1.25rem;margin:0 0 4px}
  .sub{color:rgba(241,233,221,.6);font-size:.88rem;margin-bottom:18px}
  .card{border:1px solid var(--line);border-radius:12px;padding:16px;margin-top:14px;background:var(--ink)}
  .n{font-size:1.9rem;font-weight:600;line-height:1.1}
  .lbl{font-size:.82rem;color:rgba(241,233,221,.62)}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:14px}
  button{font:inherit;margin-top:12px;padding:12px 16px;border-radius:9px;cursor:pointer;width:100%;
    border:1px solid rgba(201,162,39,.55);background:rgba(201,162,39,.12);color:var(--bright)}
  button:disabled{opacity:.5;cursor:default}
  .log{font:12.5px/1.6 ui-monospace,monospace;color:rgba(241,233,221,.72);margin-top:12px;white-space:pre-wrap;word-break:break-all}
  .ok{color:var(--sage)} .bad{color:#E89090} .warn{color:#E3A55E}
  a{color:var(--bright)}
</style>
<h1>Finish the night</h1>
<div class="sub">Mint the keepsakes nobody claimed. Survey first &mdash; nothing is minted until you press a button.</div>
<div id="out">Loading&hellip;</div>
<script>
var PW = sessionStorage.getItem('tl_admin_pw') || prompt('Admin password');
if (PW) sessionStorage.setItem('tl_admin_pw', PW);
var KEY = new URLSearchParams(location.search).get('key') || '';
var out = document.getElementById('out');
function esc(s){ return String(s==null?'':s).replace(/[&<>"]/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]; }); }
function H(){ return { 'Content-Type':'application/json', 'x-admin-password': PW }; }

function pickEvent(){
  fetch('/admin/events', { headers: { 'x-admin-password': PW } })
    .then(function(r){ return r.json(); })
    .then(function(d){
      var evs = (d && d.events) || [];
      if (!evs.length) { out.textContent = 'No events found.'; return; }
      out.innerHTML = '<div class="card">Pick an event:<br>' + evs.map(function(e){
        return '<div style="margin-top:9px"><a href="?key=' + encodeURIComponent(e.key) + '">' + esc(e.name) + '</a></div>';
      }).join('') + '</div>';
    })
    .catch(function(){ out.textContent = 'Could not load events - wrong password?'; });
}

function survey(){
  out.textContent = 'Loading...';
  fetch('/admin/finish/' + encodeURIComponent(KEY), { headers: H() })
    .then(function(r){ return r.json(); })
    .then(function(d){
      if (!d.ok) { out.textContent = d.error || 'Could not survey.'; return; }
      var gas = d.gasEth == null ? 'unknown' : d.gasEth + ' ETH';
      var low = d.gasEth != null && Number(d.gasEth) < 0.0005;
      out.innerHTML =
        '<div class="card"><div style="font-weight:600;margin-bottom:12px">' + esc(d.event) + '</div>' +
        '<div class="grid">' +
          '<div><div class="n ok">' + d.done + '</div><div class="lbl">keepsakes made</div></div>' +
          '<div><div class="n">' + d.attended.length + '</div><div class="lbl">came, no keepsake</div></div>' +
          '<div><div class="n">' + d.sold.length + '</div><div class="lbl">paid, never came</div></div>' +
          '<div><div class="n">' + d.dormant + '</div><div class="lbl">unsold cards</div></div>' +
        '</div>' +
        '<div class="lbl" style="margin-top:14px">Minter gas: <b class="' + (low ? 'warn' : 'ok') + '">' + gas + '</b>' +
        (low ? ' &mdash; low, top up before a long run' : '') + '</div></div>' +

        (d.stuck.length ? '<div class="card"><b class="warn">' + d.stuck.length + ' stuck mid-claim</b>' +
          '<div class="lbl">A crashed attempt left these reserved. Release them before minting.</div>' +
          '<button id="b-unstick">Release ' + d.stuck.length + '</button></div>' : '') +

        (d.attended.length ? '<div class="card"><b>' + d.attended.length + ' came but have no keepsake</b>' +
          '<div class="lbl">Their door check-in never finished minting. This mints it and stamps ADMITTED &mdash; what the night actually was.</div>' +
          '<button id="b-attended">Finish these ' + d.attended.length + '</button></div>' : '') +

        (d.sold.length ? '<div class="card"><b>' + d.sold.length + ' paid but never came</b>' +
          '<div class="lbl">Mint only, no ADMITTED stamp &mdash; they were not there and the keepsake should not say they were.</div>' +
          '<button id="b-sold">Mint these ' + d.sold.length + '</button></div>' : '') +

        (!d.attended.length && !d.sold.length && !d.stuck.length
          ? '<div class="card ok">Nothing left. Every sold ticket has its keepsake.</div>' : '') +
        '<div class="log" id="log"></div>';

      wire('b-unstick', unstick);
      wire('b-attended', function(b){ run(b, 'attended'); });
      wire('b-sold', function(b){ run(b, 'sold'); });
    })
    .catch(function(){ out.textContent = 'Could not survey - wrong password?'; });
}
function wire(id, fn){ var b = document.getElementById(id); if (b) b.onclick = function(){ fn(b); }; }
// Every button on this page sends a transaction from the same signer. Two
// batches at once collide on the nonce and one mint is thrown away, so only
// one runs at a time 2014 disabling the button that was pressed is not enough.
function lock(on){
  ['b-attended','b-sold','b-unstick'].forEach(function(id){
    var b = document.getElementById(id); if (b) b.disabled = !!on;
  });
}
function say(cls, msg){
  var l = document.getElementById('log');
  l.innerHTML += '<div class="' + cls + '">' + esc(msg) + '</div>';
  l.scrollIntoView({ block: 'end' });
}
function unstick(b){
  lock(true);
  fetch('/admin/finish/' + encodeURIComponent(KEY) + '/unstick', { method:'POST', headers:H(), body:'{}' })
    .then(function(r){ return r.json(); })
    .then(function(d){ say('ok', 'Released ' + (d.released || 0) + '.'); survey(); })
    .catch(function(){ lock(false); say('bad', 'Could not release.'); });
}
// Small batches on purpose: each mint is a chain transaction, and one long
// request that times out leaves the screen lying about what happened.
function run(b, scope){
  lock(true);
  var total = 0;
  (function step(){
    fetch('/admin/finish/' + encodeURIComponent(KEY), {
      method:'POST', headers:H(), body: JSON.stringify({ scope: scope, limit: 5 })
    })
      .then(function(r){ return r.json(); })
      .then(function(d){
        if (!d.ok) { say('bad', d.error || 'Stopped.'); lock(false); return; }
        (d.minted || []).forEach(function(m){ total++; say('ok', 'minted ' + m.code + ' -> #' + m.tokenId); });
        (d.failed || []).forEach(function(f){ say('bad', 'failed ' + f.code + ': ' + f.error); });
        if (d.remaining > 0 && (d.minted || []).length > 0) { say('', d.remaining + ' to go...'); step(); }
        else {
          say('ok', 'Done. ' + total + ' keepsake(s) made.');
          if ((d.failed || []).length) say('warn', 'Some failed - press again to retry just those.');
          survey();
        }
      })
      .catch(function(){ say('bad', 'Lost the server. Press again to resume.'); lock(false); });
  })();
}
if (KEY) survey(); else pickEvent();
</script>`);
  });

  /**
   * THE DOOR DESK. "I cannot find my ticket" is the most common thing that will
   * be said on the night, and until now the only answer was a CSV on somebody's
   * laptop. Search by email, stub label or code; resend the claim link; or walk
   * straight to the door page for that code.
   *
   * Password-gated like everything else under /admin, because the results carry
   * guest emails.
   */
  app.get("/admin/guest/search", checkPassword, (req, res) => {
    const rows = claims.search(req.query.q || "").map((c) => ({
      code: c.code,
      label: c.label || "",
      email: c.email || c.assignedTo || "",
      also: c.alsoEmails || [],
      channel: c.channel || "print",
      status: c.status,
      active: c.active !== false,
      eventKey: c.eventKey,
    }));
    res.json({ rows });
  });

  /** Vouch for someone who came on a gifted ticket. The keepsake stays where
   *  it is; their address is added to it, so both open the vault. */
  app.post("/admin/guest/alias", express.json(), checkPassword, (req, res) => {
    try {
      const code = String((req.body && req.body.code) || "").trim();
      const email = String((req.body && req.body.email) || "").trim();
      if (!claims.get(code)) return res.status(404).json({ ok: false, error: "No such code." });
      const also = (req.body && req.body.remove)
        ? claims.removeAlias(code, email)
        : claims.addAlias(code, email);
      console.log("\u2713 " + code + " now also opens for " + ((also || []).length) + " address(es)");
      res.json({ ok: true, also: also || [] });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  /** Resend the claim link to whatever address is on the code. */
  app.post("/admin/guest/resend", express.json(), checkPassword, async (req, res) => {
    try {
      const code = String((req.body && req.body.code) || "").trim();
      const rec = claims.get(code);
      if (!rec) return res.status(404).json({ ok: false, error: "No such code." });
      const to = rec.email || rec.assignedTo;
      if (!to) return res.status(400).json({ ok: false, error: "No email on this code - it was never sold online." });
      const details = events.get(rec.eventKey);
      const r = await require("./email").sendCodeEmail({
        to,
        eventName: details ? details.name : "your event",
        claimUrl: PUBLIC_URL + "/claim/" + encodeURIComponent(code),
        priceCents: rec.priceCents || 0,
      });
      if (!r.sent) return res.status(502).json({ ok: false, error: r.reason || "Email failed." });
      res.json({ ok: true, to });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  /** The desk page itself. */
  app.get("/admin/guest", (req, res) => {
    res.type("html").send(`<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Door desk</title>
<style>
  :root{--ink:#0E262B;--deep:#081619;--gold:#C9A227;--bright:#E3C25E;--paper:#F1E9DD;--line:rgba(241,233,221,.16)}
  *{box-sizing:border-box}
  body{margin:0;background:var(--deep);color:var(--paper);font:16px/1.5 system-ui,sans-serif;padding:18px}
  h1{font-size:1.2rem;letter-spacing:.02em;margin:0 0 14px}
  input,button{font:inherit}
  input{width:100%;padding:13px 14px;border-radius:8px;border:1px solid var(--line);background:var(--ink);color:var(--paper)}
  .row{border:1px solid var(--line);border-radius:10px;padding:13px;margin-top:11px;background:var(--ink)}
  .who{font-weight:600;word-break:break-all}
  .meta{font-size:.82rem;color:rgba(241,233,221,.6);margin-top:3px}
  .acts{margin-top:10px;display:flex;gap:9px;flex-wrap:wrap}
  a.btn,button.btn{display:inline-block;padding:10px 14px;border-radius:8px;border:1px solid rgba(201,162,39,.5);
    background:transparent;color:var(--bright);text-decoration:none;cursor:pointer}
  button.btn:hover,a.btn:hover{background:rgba(201,162,39,.12)}
  .msg{margin-top:9px;font-size:.86rem}
  .hint{color:rgba(241,233,221,.55);font-size:.85rem;margin-top:14px}
</style>
<h1>Door desk &mdash; find a guest</h1>
<input id="q" placeholder="Email, stub label, or code" autocomplete="off" autofocus>
<div id="out"></div>
<p class="hint">Type at least two characters. Searches paid-but-unclaimed buyers too.</p>
<script>
var PW = sessionStorage.getItem('tl_admin_pw') || prompt('Admin password');
if (PW) sessionStorage.setItem('tl_admin_pw', PW);
var q = document.getElementById('q'), out = document.getElementById('out'), t;
function esc(s){ return String(s==null?'':s).replace(/[&<>"]/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]; }); }
function draw(rows){
  if (!rows.length) { out.innerHTML = '<p class="hint">Nothing matches.</p>'; return; }
  out.innerHTML = rows.map(function(r){
    return '<div class="row"><div class="who">' + esc(r.email || r.label || r.code) + '</div>'
      + '<div class="meta">' + esc(r.code) + (r.label ? ' &middot; ' + esc(r.label) : '')
      + ' &middot; ' + esc(r.channel) + ' &middot; ' + esc(r.status)
      + (r.active ? '' : ' &middot; NOT ACTIVATED') + '</div>'
      + ((r.also && r.also.length) ? '<div class="meta">also opens for: ' + r.also.map(esc).join(', ') + '</div>' : '')
      + '<div class="acts">'
      + '<button class="btn" data-act="admit" data-code="' + esc(r.code) + '" style="border-color:rgba(127,179,166,.65);color:#7FB3A6">Admit</button>'
      + '<a class="btn" href="/door/' + encodeURIComponent(r.code) + '" target="_blank">Door check-in</a>'
      + '<a class="btn" href="/claim/' + encodeURIComponent(r.code) + '" target="_blank">Claim page</a>'
      + (r.email ? '<button class="btn" data-act="resend" data-code="' + esc(r.code) + '">Resend email</button>' : '')
      + '<button class="btn" data-act="alias" data-code="' + esc(r.code) + '">+ Add another email</button>'
      + '</div><div class="msg" id="m-' + esc(r.code) + '"></div></div>';
  }).join('');
}
function go(){
  var v = q.value.trim();
  if (v.length < 2) { out.innerHTML = ''; return; }
  fetch('/admin/guest/search?q=' + encodeURIComponent(v), { headers: { 'x-admin-password': PW } })
    .then(function(r){ return r.ok ? r.json() : { rows: [] }; })
    .then(function(d){ draw(d.rows || []); });
}
// One delegated listener rather than inline onclick attributes. The buttons
// are built inside a template literal inside a JS string, and getting a quoted
// code through three layers of escaping intact is a bug waiting to happen —
// it already was one. Data attributes carry it without any quoting at all.
out.addEventListener('click', function(e){
  var b = e.target.closest('button[data-act]');
  if (!b) return;
  var act = b.getAttribute('data-act');
  if (act === 'admit') admit(b, b.getAttribute('data-code'));
  else if (act === 'alias') alias(b, b.getAttribute('data-code'));
  else resend(b, b.getAttribute('data-code'));
});

function alias(btn, code){
  var m = document.getElementById('m-' + code);
  var email = prompt('Email of the person who actually came. They will be able to open this vault.');
  if (!email) return;
  btn.disabled = true; m.textContent = 'Adding...';
  fetch('/admin/guest/alias', { method:'POST', headers:{ 'Content-Type':'application/json','x-admin-password':PW }, body: JSON.stringify({ code: code, email: email }) })
    .then(function(r){ return r.json(); })
    .then(function(d){
      btn.disabled = false;
      if (d.ok) { m.style.color = '#7FB3A6'; m.textContent = 'Added - also opens for ' + d.also.join(', '); go(); }
      else m.textContent = d.error || 'Failed';
    })
    .catch(function(){ btn.disabled = false; m.textContent = 'Failed.'; });
}
function admit(btn, code){
  var m = document.getElementById('m-' + code);
  var pin = sessionStorage.getItem('tl_door_pin');
  if (!pin) { pin = prompt('Door PIN'); if (!pin) return; sessionStorage.setItem('tl_door_pin', pin); }
  btn.disabled = true; m.textContent = 'Admitting...';
  fetch('/door/' + encodeURIComponent(code) + '/admit', { method:'POST', headers:{ 'Content-Type':'application/json' }, body: JSON.stringify({ password: pin }) })
    .then(function(r){ return r.json(); })
    .then(function(d){
      if (d.ok) { m.textContent = 'ADMITTED' + (d.alreadyClaimed ? '' : ' - keepsake minting behind them'); m.style.color = '#7FB3A6'; }
      else {
        m.textContent = d.error || 'Failed'; btn.disabled = false;
        if (/PIN/i.test(d.error || '')) sessionStorage.removeItem('tl_door_pin');
      }
    })
    .catch(function(){ m.textContent = 'Failed.'; btn.disabled = false; });
}
function resend(btn, code){
  var m = document.getElementById('m-' + code);
  btn.disabled = true; m.textContent = 'Sending...';
  fetch('/admin/guest/resend', { method:'POST', headers:{ 'Content-Type':'application/json','x-admin-password':PW }, body: JSON.stringify({ code: code }) })
    .then(function(r){ return r.json(); })
    .then(function(d){ m.textContent = d.ok ? ('Sent to ' + d.to) : ('Failed: ' + (d.error||'unknown')); btn.disabled = false; })
    .catch(function(){ m.textContent = 'Failed.'; btn.disabled = false; });
}
q.addEventListener('input', function(){ clearTimeout(t); t = setTimeout(go, 220); });
</script>`);
  });

  /** Point an event's vault hero at a banner image (or clear it with null). */
  app.post("/admin/event/:key/banner", express.json(), checkPassword, (req, res) => {
    try {
      const e = events.get(req.params.key);
      if (!e) return res.status(404).json({ ok: false, error: "No such event." });
      const url = events.setBanner(req.params.key, (req.body && req.body.url) || null);
      res.json({ ok: true, bannerUrl: url });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post("/admin/delete", express.json(), checkPassword, (req, res) => {
    const key = (req.body && req.body.key) || "";
    if (!key) return res.status(400).json({ ok: false, error: "Missing event key." });
    const removed = events.remove(key);
    claims.removeByEvent(key);
    if (!removed) return res.status(404).json({ ok: false, error: "No such event." });
    res.json({ ok: true, key });
  });

  /** JSON: an event's codes with their claim URLs + a QR SVG each, for the
   *  printable sheet. QR is rendered server-side (no external calls at print). */
  app.get("/admin/event/:key/codes", checkPassword, async (req, res) => {
    const e = events.get(req.params.key);
    if (!e || e.mode !== "sponsor") return res.status(404).json({ error: "No such sponsor event." });
    const codes = await Promise.all(
      // Only print-channel codes go on the sheet — online and roster codes
      // are delivered by email and must never exist on paper.
      claims.listByEvent(req.params.key).filter((c) => (c.channel || "print") === "print").map(async (c) => {
        const url = `${PUBLIC_URL}/claim/${c.code}`;
        let qr = "";
        try { qr = await QRCode.toString(url, { type: "svg", margin: 1 }); } catch { /* leave blank */ }
        return { code: c.code, label: c.label || "", sponsorRef: c.sponsorRef, sponsorName: c.sponsorName, priceCents: c.priceCents || 0, section: c.section || "", status: c.status, url, qr };
      })
    );
    res.json({ name: e.name, venue: e.venue, date: e.date, codes });
  });

  /** The "who came?" list — every code's full story as a CSV the organizer can
   *  open in Excel. Contains emails/addresses, so it's admin-gated like the
   *  backup and downloaded via fetch+blob from the console. */
  app.get("/admin/event/:key/claims.csv", checkPassword, (req, res) => {
    const e = events.get(req.params.key);
    if (!e || e.mode !== "sponsor") return res.status(404).json({ error: "No such sponsor event." });
    const cell = (v) => {
      const s = String(v == null ? "" : v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const rows = [[
      "code", "label", "channel", "status", "active", "sponsor", "section", "price",
      "email", "wallet", "ticket", "claimedAt", "admittedAt", "soldOnlineTo",
    ].join(",")];
    for (const c of claims.listByEvent(req.params.key)) {
      rows.push([
        c.code, c.label || "", c.channel || "print", c.status, c.active === false ? "dormant" : "active",
        c.sponsorName || "", c.section || "", c.priceCents ? (c.priceCents / 100).toFixed(2) : "0",
        c.email || "", c.address || "", c.tokenId || "", c.claimedAt || "", c.redeemedAt || "",
        c.assignedTo || "",
      ].map(cell).join(","));
    }
    res.type("text/csv").send(rows.join("\n"));
  });

  /** The printable code sheet — a client-gated page (opened in a new tab, so it
   *  can't carry the admin header; it asks for the password, then fetches). */
  app.get("/admin/event/:key/sheet", (req, res) => {
    res.type("html").send(sheetPage(req.params.key));
  });

  // --- Public claim flow (Lane B tickets lazy-mint here) --------------------

  /** The claim page for one code. Public — the code itself is the credential. */
  /**
   * A claim link as a scannable PNG, for the purchase email.
   *
   * Email clients strip data: URIs, so a QR has to be fetched over https like
   * any other image. Public by design: the code is already the credential, and
   * anybody who can read this URL is already holding the ticket.
   *
   * This exists because of real feedback from the first fifteen buyers — older
   * guests tapping a link inside their mail app, being sent to a page that
   * wants a code from their mail app, and getting stuck in the loop. A QR lets
   * a second device do the opening.
   */
  app.get("/qr/:code", async (req, res) => {
    try {
      const code = String(req.params.code || "").replace(/\.png$/i, "");
      if (!claims.get(code)) return res.status(404).end();
      // Carry the one-tap token only when the caller already had a valid one.
      // The QR lives in the buyer's own email, so it may skip the OTP; minting
      // one on demand would hand the same shortcut to anyone who had merely
      // seen a printed code.
      const t = String(req.query.t || "");
      const suffix = magic.verify(code, t) ? `?t=${t}` : "";
      const png = await QRCode.toBuffer(`${PUBLIC_URL}/claim/${encodeURIComponent(code)}${suffix}`, {
        type: "png", margin: 1, width: 560,
        color: { dark: "#081619", light: "#F1E9DD" },
      });
      // A tokenised QR is a one-tap credential; keep it out of shared caches.
      res.type("png").set("Cache-Control", suffix ? "private, max-age=86400" : "public, max-age=86400").send(png);
    } catch (err) {
      res.status(500).end();
    }
  });

  app.get("/claim/:code", (req, res) => {
    const rec = claims.get(req.params.code);
    const details = rec ? events.get(rec.eventKey) : null;
    // Prefill personalization typed earlier (e.g. on the shop's buy form) —
    // display-only convenience; the POST is the moderated source of truth.
    const prefill = { name: String(req.query.name || "").slice(0, 32), msg: String(req.query.msg || "").slice(0, 42) };
    // A link we mailed to the buyer skips the OTP entirely (see lib/magic.js).
    const magicOk = magic.verify(req.params.code, String(req.query.t || ""));
    res.type("html").send(claimPage({ code: req.params.code, rec, details, privy: PRIVY, prefill, magicOk }));
  });

  /** Claim a code: lazy-mint the ticket (with its sponsor + section) on the
   *  contract version its event was created on. Reserve→mint→finalize so one
   *  code mints once. */
  app.post("/claim/:code", express.json(), async (req, res) => {
    const code = req.params.code;
    try {
      if (!activeChain) throw new Error("Claiming isn't available right now.");
      const rec = claims.get(code);
      if (!rec) return res.status(404).json({ ok: false, error: "That claim code isn't valid." });
      if (rec.status === "claimed") return res.status(409).json({ ok: false, error: "already claimed", tokenId: rec.tokenId });
      // Seller activation: a dormant card hasn't been sold yet — no mint until
      // the desk activates it. A photographed card is worthless paper.
      if (rec.active === false) {
        return res.status(403).json({ ok: false, error: "This ticket hasn't been activated yet — see the ticket desk." });
      }

      const details = events.get(rec.eventKey);
      if (!details || !details.onChainEventId) throw new Error("This event is no longer available.");

      // Personalization at claim — only when the organizer allowed it, and
      // ALWAYS through the moderation gate before anything mints (engravings
      // are forever; a rejected line costs a rephrase, not a claim). Privacy
      // default: full surnames never reach the chain — "Alex Winfield"
      // becomes "Alex W." right here at the seam (see lib/names.js).
      const buyerName = details.allowInscription
        ? names.keepsakeName(String((req.body && req.body.buyerName) || "").trim().slice(0, 32))
        : "";
      const inscription = details.allowInscription ? String((req.body && req.body.inscription) || "").trim().slice(0, 42) : "";
      const mod = moderation.checkInscription({ buyerName, inscription });
      if (!mod.ok) return res.status(400).json({ ok: false, error: mod.reason });

      // Who gets the ticket? With Privy configured, the claimant proves their
      // login (OTP) and the mint goes to THEIR embedded wallet. Without it,
      // platform custody against a typed email (the original flow).
      let to = activeChain.signer.address;
      let email = String((req.body && req.body.email) || "").trim();
      let owned = false;
      // One tap from the buyer's own email. The link was delivered to that
      // inbox, which proves the same thing an emailed code proves, so there is
      // nothing left to verify. Nobody proved a wallet, so the keepsake is held
      // in custody against the address the ticket was bought under; they can
      // take ownership whenever they like from /wallet.
      const oneTap = magic.verify(code, String((req.body && req.body.magic) || ""));
      if (privyClient && !oneTap) {
        const token = String((req.body && req.body.privyToken) || "");
        if (!token) return res.status(401).json({ ok: false, error: "Sign in to claim this keepsake." });
        const w = await privyWalletFromToken(token); // throws on a bad/expired token
        to = w.address;
        email = w.email || email;
        owned = true;
      }

      // An SMS login carries no email address. Fall back to the one the ticket
      // was bought under, or the custody ledger loses the only field the door
      // desk searches on, and the guest becomes unfindable on the night.
      if (!email) email = rec.assignedTo || "";

      const reserved = claims.reserve(code);
      if (!reserved) return res.status(409).json({ ok: false, error: "That code is already being claimed." });

      try {
        // An event's ids only mean anything on the contract that created it —
        // mint on that version, not blindly on the newest.
        const mintChain = chainByVersion[details.onChainVersion] || chainV3;
        const mintLib = libByVersion[details.onChainVersion] || ticklorev3;
        if (!mintChain) throw new Error("This event's contract isn't configured right now.");
        const r = await mint(mintLib, mintChain.contract, {
          eventId: details.onChainEventId,
          to,
          price: rec.priceCents || 0, // what the buyer pays the organizer; 0 renders "Free"
          buyerName,
          inscription,
          sponsorRef: rec.sponsorRef,
          sectionRef: rec.sectionRef || 0,
        });
        claims.finalize(code, { email, tokenId: r.tokenId, address: owned ? to : null });
        res.json({ ok: true, tokenId: r.tokenId, owned, address: owned ? to : undefined, version: details.onChainVersion || undefined });

        // Claim receipt — after the response on purpose. The keepsake already
        // exists on-chain; a mail failure costs a notification, never a claim.
        require("./email").sendClaimEmail({
          to: email,
          eventName: details.name,
          ticketId: r.tokenId,
          claimUrl: `${PUBLIC_URL}/claim/${code}`,
          // Private plaques need their token — the slug alone opens nothing.
          vaultUrl: `${PUBLIC_URL}/vault/${encodeURIComponent(rec.eventKey)}` +
            (details.vaultVisibility === "private" ? `?k=${details.vaultToken || events.ensureVaultToken(rec.eventKey) || ""}` : ""),
          owned,
        }).then((m) => console.log(m.sent
          ? `  ✉ claim receipt → ${email} (${m.id})`
          : `  ⚠ claim receipt not sent: ${m.reason}`));
      } catch (err) {
        claims.release(code); // mint never landed — the code stays claimable
        throw err;
      }
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // --- Door check-in (redemption) -------------------------------------------
  // Per-event opt-in. Staff (Ticklore, at concierge events) opens the same
  // claim link the attendee holds, follows "Door check-in", enters the admin
  // password, and the server flips the contract's redeem flag — the keepsake
  // gains its ADMITTED stamp on-chain. Never a burn.

  // --- Seller activation (cash sales, gift-card model) ----------------------
  // When an event requires activation, printed cards are DORMANT until the
  // desk activates them at the moment of sale — with the event's seller PIN,
  // not the admin password, so volunteers never hold the master key.

  /** The activation page for one code. Public page; the ACTION needs the PIN. */
  app.get("/activate/:code", (req, res) => {
    const rec = claims.get(req.params.code);
    const details = rec ? events.get(rec.eventKey) : null;
    res.type("html").send(activatePage({ code: req.params.code, rec, details }));
  });

  /** Activate a dormant code at the point of sale. */
  app.post("/activate/:code", express.json(), (req, res) => {
    try {
      const rec = claims.get(req.params.code);
      if (!rec) return res.status(404).json({ ok: false, error: "That code isn't valid." });
      const details = events.get(rec.eventKey);
      if (!details || !details.activationRequired || !details.sellerPin) {
        return res.status(400).json({ ok: false, error: "This event doesn't use activation." });
      }
      if (rec.active) return res.json({ ok: true, already: true });

      const given = String((req.body && req.body.pin) || "").trim();
      const a = Buffer.from(given), b = Buffer.from(String(details.sellerPin));
      if (!given || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return res.status(401).json({ ok: false, error: "Wrong PIN." });
      }
      claims.activate(req.params.code);
      // A cash sale just happened. Retire one unsold online seat so the same
      // chair cannot be sold twice. Bookkeeping must never fail a sale, so a
      // failure here is swallowed deliberately.
      let retired = 0;
      if ((rec.channel || "print") === "print") {
        try { retired = claims.retireOnline(rec.eventKey, 1); } catch (e) { retired = 0; }
      }
      res.json({ ok: true, retired });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  /** The door page for one code. Public page; the redeem ACTION is gated. */
  app.get("/door/:code", (req, res) => {
    const rec = claims.get(req.params.code);
    const details = rec ? events.get(rec.eventKey) : null;
    res.type("html").send(doorPage({ code: req.params.code, rec, details }));
  });

  /** Redeem a claimed ticket at the door.
   *
   *  Gated by THIS EVENT'S door PIN — not ADMIN_PASSWORD. A volunteer working
   *  a door needs to admit guests to one event for one night; the admin
   *  password opens the console, every other event, the claim codes, the
   *  custody ledger and the backups. Those are not the same permission, and
   *  the day you hand the second one to a stranger at a folding table is the
   *  day the distinction stops being theoretical.
   *
   *  ADMIN_PASSWORD still works, so the founder is never locked out of his own
   *  door — but it is the fallback, not the instrument. */
  app.post("/door/:code", express.json(), async (req, res) => {
    try {
      const rec = claims.get(req.params.code);
      if (!rec) return res.status(404).json({ ok: false, error: "That code isn't valid." });
      const details = events.get(rec.eventKey);
      if (!details || !details.redemptionEnabled) {
        return res.status(400).json({ ok: false, error: "Door check-in isn't enabled for this event." });
      }

      // Check the PIN only once the event is known — it is per-event by design.
      const given = String((req.body && req.body.password) || "");
      const pin = details.doorPin || events.ensureDoorPin(details.key);
      const matches = (secret) => {
        if (!secret) return false;
        const a = Buffer.from(given), b = Buffer.from(String(secret));
        return a.length === b.length && crypto.timingSafeEqual(a, b);
      };
      if (!matches(pin) && !matches(PASSWORD)) {
        return res.status(401).json({ ok: false, error: "Wrong door PIN." });
      }
      if (rec.status !== "claimed" || !rec.tokenId) {
        return res.status(400).json({ ok: false, error: "This ticket hasn't been claimed yet — claim it first, then check in." });
      }
      if (rec.redeemedAt) {
        return res.status(409).json({ ok: false, error: "Already admitted.", redeemedAt: rec.redeemedAt });
      }
      const redeemChain = chainByVersion[details.onChainVersion] || chainV3;
      const redeemLib = libByVersion[details.onChainVersion] || ticklorev3;
      if (!redeemChain) throw new Error("Check-in isn't available right now.");

      try {
        await redeem(redeemLib, redeemChain.contract, rec.tokenId);
      } catch (err) {
        // The chain is the truth: if it says already redeemed, mirror and accept.
        if (/already redeemed/i.test(String(err?.shortMessage || err?.reason || err?.message || ""))) {
          claims.markRedeemed(req.params.code);
          return res.status(409).json({ ok: false, error: "Already admitted." });
        }
        throw err;
      }
      claims.markRedeemed(req.params.code);
      res.json({ ok: true, tokenId: rec.tokenId });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  /**
   * ADMIT AT THE DOOR, CLAIMED OR NOT.
   *
   * /door/:code refuses anything unclaimed, because redemption is a flag on a
   * token and an unclaimed ticket has no token yet. Meanwhile the gala page
   * promises a stub gets you in whether you claimed it or not, and a good
   * number of buyers never finish the claim. On the night that gap is a queue.
   *
   * So attendance is recorded off-chain and the guest walks in immediately.
   * The chain catches up behind them: mint the keepsake custodially against
   * the address they bought under, then redeem it. If any of that fails the
   * guest is still inside and correctly marked attended — it is reconciled
   * afterwards, which is an afternoon in January rather than a queue on the
   * thirty-first.
   */
  app.post("/door/:code/admit", express.json(), (req, res) => {
    try {
      const code = req.params.code;
      const rec = claims.get(code);
      if (!rec) return res.status(404).json({ ok: false, error: "That code isn't valid." });
      const details = events.get(rec.eventKey);
      if (!details || !details.redemptionEnabled) {
        return res.status(400).json({ ok: false, error: "Door check-in isn't enabled for this event." });
      }

      const given = String((req.body && req.body.password) || "");
      const pin = details.doorPin || events.ensureDoorPin(details.key);
      const matches = (secret) => {
        if (!secret) return false;
        const a = Buffer.from(given), b = Buffer.from(String(secret));
        return a.length === b.length && crypto.timingSafeEqual(a, b);
      };
      if (!matches(pin) && !matches(PASSWORD)) {
        return res.status(401).json({ ok: false, error: "Wrong door PIN." });
      }

      if (rec.redeemedAt || rec.attendedAt) {
        return res.status(409).json({ ok: false, error: "Already admitted.", at: rec.redeemedAt || rec.attendedAt });
      }

      // Let them in first. Everything after this is bookkeeping.
      claims.markAttended(code, (req.body && req.body.by) || "door");
      res.json({ ok: true, admitted: true, alreadyClaimed: !!rec.tokenId, name: rec.label || "" });

      settleAdmission(code, String((req.body && req.body.name) || "")).catch((e) => {
        console.error(`  ⚠ admission settle failed for ${code}: ${e.message}`);
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  /** The chain half of an admission, run after the guest has already walked in. */
  async function settleAdmission(code, buyerName) {
    const rec = claims.get(code);
    if (!rec) return;
    const details = events.get(rec.eventKey);
    if (!details) return;
    const chain = chainByVersion[details.onChainVersion] || chainV3;
    const lib = libByVersion[details.onChainVersion] || ticklorev3;
    if (!chain) { console.error(`  ⚠ no chain for ${code}; left for reconciliation`); return; }

    let tokenId = rec.tokenId;
    if (!tokenId) {
      // Custodial mint: nobody proved a wallet at the door, so the keepsake is
      // held against the address the ticket was bought under. They can take
      // ownership later from /wallet.
      if (!claims.reserve(code)) { console.log(`  · ${code} already being claimed; skipping mint`); return; }
      try {
        const r = await mint(lib, chain.contract, {
          eventId: details.onChainEventId,
          to: chain.signer.address,
          price: rec.priceCents || 0,
          buyerName: buyerName || "",
          inscription: "",
          sponsorRef: rec.sponsorRef,
          sectionRef: rec.sectionRef || 0,
        });
        tokenId = r.tokenId;
        claims.finalize(code, { email: rec.assignedTo || rec.email || "", tokenId, address: null });
        console.log(`  ✓ door mint ${code} → #${tokenId}`);
      } catch (e) {
        claims.release(code, e.message);
        console.error(`  ⚠ door mint failed for ${code}: ${e.message}`);
        return;
      }
    }

    try {
      await redeem(lib, chain.contract, tokenId);
      claims.markRedeemed(code);
      console.log(`  ✓ door redeem ${code} → #${tokenId}`);
    } catch (e) {
      if (/already redeemed/i.test(String(e?.shortMessage || e?.reason || e?.message || ""))) {
        claims.markRedeemed(code);
        return;
      }
      console.error(`  ⚠ door redeem failed for ${code}: ${e.message}`);
    }
  }

  /** The concierge console page. Password gate is client-side (in-memory). */
  app.get("/admin", (req, res) => {
    res.type("html").send(adminPage());
  });
}

function adminPage() {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ticklore — Concierge</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Fraunces:ital,opsz,wght@0,9..144,400;0,9..144,600;1,9..144,500&family=IBM+Plex+Mono:wght@400;500&family=Work+Sans:wght@400;500&display=swap" rel="stylesheet">
<style>
  :root{--ink:#0E262B;--ink-deep:#081619;--parchment:#F1E9DD;--gold:#C9A227;--gold-bright:#E3C25E;
    --teal:#2FAF93;--sage:#7FB3A6;--line:rgba(241,233,221,.14);--field:rgba(241,233,221,.05)}
  *{margin:0;padding:0;box-sizing:border-box}
  body{background:var(--ink);color:var(--parchment);font-family:'Work Sans',sans-serif;line-height:1.5}
  .mono{font-family:'IBM Plex Mono',monospace}
  .gate{position:fixed;inset:0;background:var(--ink-deep);z-index:50;display:flex;align-items:center;justify-content:center;padding:24px}
  .gate.hidden{display:none}
  .gate__box{max-width:380px;width:100%;text-align:center}
  .gate h1{font-family:'Fraunces',serif;font-weight:600;font-size:1.6rem;margin-bottom:6px}
  .gate p{color:rgba(241,233,221,.6);font-size:.92rem;margin-bottom:22px}
  .gate input{width:100%;background:var(--field);border:1px solid var(--line);color:var(--parchment);
    padding:13px 15px;border-radius:6px;font-size:1rem;text-align:center;margin-bottom:12px}
  .gate button{width:100%;background:var(--gold);color:var(--ink-deep);border:0;border-radius:6px;padding:13px;font-weight:600;cursor:pointer}
  .gate .err{color:#E38A8A;font-size:.85rem;min-height:1.2em;margin-top:8px}
  header{padding:40px 24px 6px;text-align:center}
  .brand{font-family:'Fraunces',serif;font-size:1.7rem;font-weight:600}
  .brand em{font-style:italic;color:var(--gold-bright)}
  .tag{font-family:'IBM Plex Mono',monospace;font-size:.72rem;letter-spacing:.22em;text-transform:uppercase;color:var(--gold);margin-top:6px}
  .wrap{max-width:760px;margin:0 auto;padding:20px 24px 80px}
  .field{margin-bottom:16px}
  label{display:block;font-size:.8rem;letter-spacing:.04em;color:var(--sage);margin-bottom:6px;text-transform:uppercase}
  input[type=text],input[type=number],input[type=date],select{width:100%;background:var(--field);
    border:1px solid var(--line);color:var(--parchment);padding:11px 14px;border-radius:6px;font-size:.98rem;font-family:'Work Sans',sans-serif}
  input:focus,select:focus{outline:none;border-color:var(--gold)}
  select option{background:#0b1c20}
  .row{display:grid;grid-template-columns:1fr 1fr;gap:14px}
  .section-label{font-family:'IBM Plex Mono',monospace;font-size:.72rem;letter-spacing:.16em;text-transform:uppercase;
    color:var(--gold);margin:24px 0 12px;padding-top:16px;border-top:1px solid var(--line)}
  .block-row{display:grid;grid-template-columns:1fr 1.2fr 62px 78px 100px 105px 68px 40px;gap:7px;margin-bottom:10px;align-items:center}
  .b-online{display:flex;align-items:center;gap:5px;font-size:.74rem;color:var(--sage);white-space:nowrap;cursor:pointer}
  .b-online input{width:auto;margin:0}
  .block-row input{width:100%}
  .blk-h{font-family:'IBM Plex Mono',monospace;font-size:.62rem;letter-spacing:.08em;text-transform:uppercase;color:var(--sage);opacity:.85}
  .blk-del{background:transparent;border:1px solid rgba(227,138,138,.4);color:#E38A8A;border-radius:6px;height:42px;padding:0 12px;cursor:pointer}
  .blk-del:hover{background:rgba(227,138,138,.12)}
  .add-block{background:transparent;border:1px dashed var(--line);color:var(--gold-bright);border-radius:6px;
    padding:9px 14px;font-size:.86rem;cursor:pointer;font-family:'IBM Plex Mono',monospace}
  .add-block:hover{border-color:var(--gold)}
  .hint{font-size:.78rem;color:rgba(241,233,221,.45);margin-top:5px}
  .total{font-family:'IBM Plex Mono',monospace;color:var(--sage);font-size:.85rem;margin-top:8px}
  .create{width:100%;background:var(--gold);color:var(--ink-deep);border:0;border-radius:6px;padding:14px;
    font-weight:600;font-size:1rem;cursor:pointer;margin-top:18px}
  .create:hover{background:var(--gold-bright)}
  .create:disabled{opacity:.6;cursor:wait}
  .result{margin-top:14px;font-size:.92rem;min-height:1.2em}
  .result a{color:var(--gold-bright)}
  .result.err{color:#E38A8A}
  .ev{display:flex;align-items:center;gap:14px;padding:12px 14px;border:1px solid var(--line);border-radius:8px;margin-bottom:10px;background:var(--field)}
  .ev__main{flex:1;min-width:0}
  .ev__name{font-family:'Fraunces',serif;font-size:1.02rem}
  .ev__meta{font-size:.78rem;color:rgba(241,233,221,.55);font-family:'IBM Plex Mono',monospace}
  .ev__sheet{font-size:.82rem;color:var(--gold-bright);text-decoration:none;white-space:nowrap}
  .ev__sheet:hover{text-decoration:underline}
  .ev__del{background:transparent;border:1px solid rgba(227,138,138,.4);color:#E38A8A;border-radius:6px;padding:7px 12px;font-size:.82rem;cursor:pointer}
</style></head>
<body>
<div class="gate" id="gate">
  <div class="gate__box">
    <h1>Concierge access</h1>
    <p>Ticklore-only. Enter the admin password.</p>
    <input id="pw" type="password" placeholder="Admin password" autofocus>
    <button onclick="unlock()">Enter</button>
    <div class="err" id="gate-err"></div>
  </div>
</div>

<header>
  <div class="brand">Tick<em>lore</em></div>
  <div class="tag">Concierge · Sponsor Keepsakes · <a href="/admin/overview" style="color:var(--gold-bright);text-decoration:none">Mission Control &rarr;</a></div>
</header>

<div class="wrap">
  <div class="row">
    <div class="field"><label for="f-name">Event name</label><input type="text" id="f-name" placeholder="The Founders Cup Scramble"></div>
    <div class="field"><label for="f-venue">Venue</label><input type="text" id="f-venue" placeholder="Pinehurst, NC" maxlength="60"></div>
  </div>
  <div class="row">
    <div class="field"><label for="f-date">Event date</label><input type="date" id="f-date"></div>
    <div class="field"><label for="f-palette">Color</label><select id="f-palette"></select></div>
  </div>

  <div class="section-label">Ticket blocks</div>
  <div class="block-row" style="margin-bottom:4px">
    <span class="blk-h">Sponsor lead-in</span><span class="blk-h">Sponsor name</span>
    <span class="blk-h">Qty</span><span class="blk-h">Price $</span>
    <span class="blk-h">Section</span><span class="blk-h">Stub label</span>
    <span class="blk-h"></span><span class="blk-h"></span>
  </div>
  <div id="block-list"></div>
  <button type="button" class="add-block" onclick="addBlock()">+ Add a block</button>
  <div class="hint">Each row is a block of tickets. <b>Sponsor is optional</b> — leave it blank for plain
  tickets the organizer sells themselves. <b>Price</b> is what the buyer pays the organizer directly
  (engraved on the keepsake); blank or 0 shows "Free". <b>Section</b> ("Table 7", "VIP") is engraved as
  part of the memory — blocks naming the same section share it. Ticklore never touches ticket money.</div>
  <div class="total" id="total"></div>

  <div class="field" style="margin-top:14px">
    <label class="toggle" style="display:flex;align-items:center;gap:10px;cursor:pointer">
      <input type="checkbox" id="f-showprice" checked style="width:auto">
      <span style="font-size:.9rem;color:rgba(241,233,221,.8)">Show prices on the keepsakes</span>
    </label>
    <div class="hint">On: each ticket shows its true price ($25 / Free). Off: no price appears at all — right for gifts and fully sponsored events.</div>
  </div>

  <div class="section-label">Door check-in — optional</div>
  <label style="display:flex;align-items:center;gap:10px;cursor:pointer;user-select:none">
    <input type="checkbox" id="f-redemption" style="width:auto">
    <span style="font-size:.9rem;color:rgba(241,233,221,.8)">Enable door check-in (redeem at the gate)</span>
  </label>
  <div class="hint">Off = keepsake only. On = staff can mark each claimed ticket admitted at the door — the keepsake gains its permanent ADMITTED stamp. Never deletes or burns anything.</div>

  <div class="section-label">Privacy</div>
  <div class="field">
    <label for="f-visibility">Event page visibility</label>
    <select id="f-visibility">
      <option value="private" selected>Private — only ticket holders can even find the page (default)</option>
      <option value="unlisted">Unlisted — reachable by direct link, never indexed</option>
      <option value="public">Public — findable in search engines (permanent)</option>
    </select>
    <div class="hint">This governs the EVENT PAGE only — the plaque: name, date, venue, sponsors.
    The vault interior (photos, faces, memories) is ticket-gated in <b>every</b> state. There is no
    setting that makes people's faces public.</div>
  </div>
  <label style="display:flex;align-items:center;gap:10px;cursor:pointer;user-select:none;margin-top:14px">
    <input type="checkbox" id="f-discreet" style="width:auto">
    <span style="font-size:.9rem;color:rgba(241,233,221,.8)"><b>Discreet event</b> — privacy-first posture, one tap</span>
  </label>
  <div class="hint">Sets everything at once: keepsakes are <b>permanently non-transferable</b> (they can
  never leave the community), and the vault — photos AND write-ups — is <b>visible only to keepsake
  holders</b>, never indexed, with holder-only submissions. Keepsake names always render first name +
  last initial. <b>⚠ Use a NEUTRAL event name</b> — the name is engraved on a public ledger forever;
  let the vault carry the meaning, not the chain.</div>

  <label style="display:flex;align-items:center;gap:10px;cursor:pointer;user-select:none;margin-top:14px">
    <input type="checkbox" id="f-activation" style="width:auto">
    <span style="font-size:.9rem;color:rgba(241,233,221,.8)">Require desk activation for printed cards (gift-card model)</span>
  </label>
  <div class="hint">On = printed cards are DORMANT until the seller activates each one at the moment of sale
  with a per-event seller PIN (shown after you create — give it to the desk, never the admin password).
  A stolen or photographed card is worthless paper. Online-sold codes are always active.</div>

  <div class="section-label">Vault memories</div>
  <label style="display:flex;align-items:center;gap:10px;cursor:pointer;user-select:none">
    <input type="checkbox" id="f-holders" style="width:auto">
    <span style="font-size:.9rem;color:rgba(241,233,221,.8)">Holders-only submissions (verified keepsake holders)</span>
  </label>
  <div class="hint">Off (default) = anyone with the vault link can submit a memory — nothing publishes without
  your approval either way. On = submitters must sign in and hold a keepsake from this event; for
  sensitive gatherings, same instinct as soulbound.</div>

  <button class="create" id="create" onclick="create()">Create event &amp; generate codes</button>
  <div class="result" id="result"></div>

  <div class="section-label">Your sponsor events</div>
  <div id="ev-list"><div class="hint">None yet.</div></div>

  <div class="section-label">Housekeeping</div>
  <button type="button" class="add-block" onclick="downloadBackup(this)">&#8681; Download full backup (stores + vault media)</button>
  <div class="hint" id="backup-hint">Everything off-chain in one archive — the custody ledger, claim codes, events, vault.
  A nightly snapshot also emails automatically when BACKUP_EMAIL is set in the environment.</div>
</div>

<script>
  var PW = "";
  function unlock(){
    PW = document.getElementById('pw').value;
    fetch('/admin/events', { headers: { 'x-admin-password': PW } })
      .then(function(r){ if(r.ok){ document.getElementById('gate').classList.add('hidden'); loadEvents(); } else { document.getElementById('gate-err').textContent='Wrong password.'; } })
      .catch(function(){ document.getElementById('gate-err').textContent='Could not reach the server.'; });
  }
  document.getElementById('pw').addEventListener('keydown', function(e){ if(e.key==='Enter') unlock(); });

  function esc(s){ return String(s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c];}); }

  var PALETTES = { teal:'Teal & Gold', midnight:'Midnight & Silver', burgundy:'Burgundy & Gold', forest:'Forest & Cream', plum:'Plum & Rose' };
  (function(){ var s=document.getElementById('f-palette'); for(var k in PALETTES){var o=document.createElement('option');o.value=k;o.textContent=PALETTES[k];s.appendChild(o);} })();

  function addBlock(leadIn, name, count, price, section){
    var row = document.createElement('div');
    row.className = 'block-row';
    row.innerHTML =
      '<input type="text" class="b-lead" placeholder="Supported by (optional)" maxlength="28" oninput="tally()">' +
      '<input type="text" class="b-name" placeholder="Sponsor (optional)" maxlength="44" oninput="tally()">' +
      '<input type="number" class="b-count" placeholder="Qty" min="1" step="1" oninput="tally()">' +
      '<input type="number" class="b-price" placeholder="Price $" min="0" step="1" oninput="tally()">' +
      '<input type="text" class="b-section" placeholder="Section (opt.)" maxlength="32" oninput="tally()">' +
      '<input type="text" class="b-label" placeholder="Label (opt.)" maxlength="20" title="Stub labels for this block, e.g. BLUE 105 → BLUE 105, BLUE 106… Numbers continue from your start; plain BLUE starts at 1.">' +
      '<label class="b-online" title="Sold through the card payment gate — never printed"><input type="checkbox" class="b-onl" onchange="tally()">online</label>' +
      '<button type="button" class="blk-del" title="Remove" onclick="removeBlock(this)">&#10005;</button>';
    document.getElementById('block-list').appendChild(row);
    if (leadIn) row.querySelector('.b-lead').value = leadIn;
    if (name) row.querySelector('.b-name').value = name;
    if (count) row.querySelector('.b-count').value = count;
    if (price) row.querySelector('.b-price').value = price;
    if (section) row.querySelector('.b-section').value = section;
    tally();
  }
  function removeBlock(btn){ var r=btn.closest('.block-row'); if(r) r.remove(); tally(); }
  function collectBlocks(){
    var rows = document.querySelectorAll('#block-list .block-row'), out=[];
    for (var i=0;i<rows.length;i++){
      var name=rows[i].querySelector('.b-name').value.trim();
      var count=parseInt(rows[i].querySelector('.b-count').value,10)||0;
      var leadIn=rows[i].querySelector('.b-lead').value.trim();
      var price=parseFloat(rows[i].querySelector('.b-price').value)||0;
      var section=rows[i].querySelector('.b-section').value.trim();
      var online=rows[i].querySelector('.b-onl').checked;
      var label=rows[i].querySelector('.b-label').value.trim();
      if (count>0) out.push({ leadIn:leadIn, name:name, count:count, priceDollars:price, section:section, online:online, label:label });
    }
    return out;
  }
  function tally(){
    var b=collectBlocks(), tickets=b.reduce(function(s,x){return s+x.count;},0);
    var sponsored=b.filter(function(x){return x.name;}).length;
    var online=b.filter(function(x){return x.online;}).reduce(function(s,x){return s+x.count;},0);
    document.getElementById('total').textContent = b.length
      ? (tickets + ' ticket' + (tickets===1?'':'s') + ' in ' + b.length + ' block' + (b.length===1?'':'s')
         + (sponsored ? ' · ' + sponsored + ' sponsored' : ' · no sponsors')
         + (online ? ' · ' + online + ' sold online' : ''))
      : '';
  }

  function create(){
    var btn=document.getElementById('create'), out=document.getElementById('result');
    out.className='result'; out.textContent='';
    var blocks=collectBlocks();
    if (!blocks.length){ out.className='result err'; out.textContent='Add at least one block with a ticket count.'; return; }
    // The one-way door, stated plainly at the moment of choice (spec: this
    // friction is deliberate — do not smooth it out).
    if (document.getElementById('f-visibility').value === 'public' && !document.getElementById('f-discreet').checked) {
      if (!confirm('PUBLIC is effectively permanent.\\n\\nOnce search engines and archives index this event page, switching back to private later does NOT un-publish it — caches and archives keep copies forever.\\n\\nThe page will show: event name, date, venue, and sponsor names. Never attendee photos, names, or memories — those stay ticket-gated regardless.\\n\\nMake this event page public?')) return;
    }
    if (document.getElementById('f-discreet').checked && document.getElementById('f-visibility').value === 'public') {
      out.className='result err'; out.textContent='A discreet event cannot have a public page — pick one.'; return;
    }
    var body = {
      name: document.getElementById('f-name').value,
      venue: document.getElementById('f-venue').value,
      date: document.getElementById('f-date').value,
      palette: document.getElementById('f-palette').value,
      blocks: blocks,
      redemptionEnabled: document.getElementById('f-redemption').checked,
      activationRequired: document.getElementById('f-activation').checked,
      discreet: document.getElementById('f-discreet').checked,
      vaultVisibility: document.getElementById('f-visibility').value,
      showPrice: document.getElementById('f-showprice').checked,
      vaultSubmissions: document.getElementById('f-holders').checked ? 'holders' : 'open'
    };
    btn.disabled=true; btn.textContent='Creating on-chain…';
    fetch('/admin/create',{method:'POST',headers:{'Content-Type':'application/json','x-admin-password':PW},body:JSON.stringify(body)})
      .then(function(r){return r.json()}).then(function(d){
        if (d.ok){
          btn.textContent='Created \\u2713';
          out.className='result';
          out.innerHTML='Created <span class="mono">'+esc(d.key)+'</span> — event #'+d.eventId+', '+d.codeCount+' claim codes'
            + (d.onlineCount ? ' ('+d.onlineCount+' reserved for online sale)' : '') + '. '
            + (d.sellerPin ? '<br><b style="color:var(--gold-bright)">Seller PIN: <span class="mono">'+esc(d.sellerPin)+'</span></b> — write it down for the ticket desk; it activates cards at sale. ' : '')
            + (d.doorPin ? '<br><b style="color:var(--gold-bright)">Door PIN: <span class="mono">'+esc(d.doorPin)+'</span></b> — this is what the door staff use. Never give them the admin password. ' : '')
            + (d.onlineCount
                ? '<br><b style="color:var(--gold-bright)">Card sales:</b> <a class="mono" href="/buy/'+encodeURIComponent(d.key)+'" target="_blank" style="color:var(--gold-bright)">/buy/'+esc(d.key)+'</a> — the public page for a poster QR or a website button. '
                : '<br><span style="color:rgba(241,233,221,.55)">No card lane on this event — tick <b>online</b> on a block to create one.</span>')
            + '<a href="/admin/event/'+encodeURIComponent(d.key)+'/sheet" target="_blank">Open the code sheet &rarr;</a>'
            + ' &nbsp;<a href="#" onclick="resetForm();return false;">New event &rarr;</a>';
          loadEvents();
        } else {
          btn.disabled=false; btn.textContent='Create event & generate codes';
          out.className='result err'; out.textContent=d.error || 'Something went wrong.';
        }
      }).catch(function(){ btn.disabled=false; btn.textContent='Create event & generate codes'; out.className='result err'; out.textContent='Could not reach the server.'; });
  }
  function resetForm(){
    ['f-name','f-venue','f-date'].forEach(function(id){ document.getElementById(id).value=''; });
    document.getElementById('f-redemption').checked=false;
    document.getElementById('f-activation').checked=false;
    document.getElementById('f-discreet').checked=false;
    document.getElementById('f-visibility').value='private';
    document.getElementById('f-holders').checked=false;
    document.getElementById('f-showprice').checked=true;
    document.getElementById('block-list').innerHTML='';
    document.getElementById('f-palette').selectedIndex=0;
    document.getElementById('total').textContent='';
    var out=document.getElementById('result'); out.textContent=''; out.className='result';
    var btn=document.getElementById('create'); btn.disabled=false; btn.textContent='Create event & generate codes';
  }

  function loadEvents(){
    fetch('/admin/events',{headers:{'x-admin-password':PW}}).then(function(r){return r.ok?r.json():{events:[]}}).then(function(d){
      var evs=d.events||[], list=document.getElementById('ev-list');
      if(!evs.length){ list.innerHTML='<div class="hint">None yet.</div>'; return; }
      list.innerHTML = evs.map(function(e){
        return '<div class="ev" data-key="'+esc(e.key)+'">'
          + '<div class="ev__main"><div class="ev__name">'+esc(e.name)+'</div>'
          + '<div class="ev__meta">'+esc(e.date||'')+' &middot; '+e.claimed+'/'+e.total+' claimed &middot; event #'+esc(String(e.onChainEventId||'?'))+(e.stripeConnected?' &middot; &#128179; connected':'')
          + (e.doorPin?' &middot; &#128682; door PIN <b style="color:var(--gold-bright)" class="mono">'+esc(e.doorPin)+'</b>':'')+'</div></div>'
          + (e.hasOnline
              ? '<a class="ev__sheet" href="/buy/'+encodeURIComponent(e.key)+'" target="_blank" title="The public card-payment page — this is the link for a poster QR or a website button">&#128179; Buy page &rarr;</a>'
              : '')
          + '<a class="ev__sheet" href="/admin/event/'+encodeURIComponent(e.key)+'/sheet" target="_blank">Codes &rarr;</a>'
          + '<a class="ev__sheet" href="/admin/vault/'+encodeURIComponent(e.key)+'" target="_blank">Vault &rarr;</a>'
          + '<a class="ev__sheet" href="/admin/roster/'+encodeURIComponent(e.key)+'" target="_blank">Roster &rarr;</a>'
          + '<a class="ev__sheet" href="'+esc(e.dashUrl||'#')+'" target="_blank" title="Read-only share link for the organizer — counts, never names">Live &rarr;</a>'
          + '<a class="ev__sheet" href="#" data-dash="'+esc(e.dashUrl||'')+'" onclick="copyInvite(this);return false;" title="Copy the organizer dashboard link to send them">Invite &#128203;</a>'
          + '<a class="ev__sheet" href="#" onclick="rotateInvite(this);return false;" title="Revoke the old dashboard link and issue a fresh one">&#8635;</a>'
          + '<a class="ev__sheet" href="#" onclick="downloadCsv(this);return false;">CSV &darr;</a>'
          + '<button class="ev__del" type="button" onclick="delEvent(this)">Delete</button></div>';
      }).join('');
    });
  }
  function copyInvite(link){
    var url = location.origin + link.getAttribute('data-dash');
    navigator.clipboard.writeText(url).then(function(){
      var old = link.innerHTML; link.textContent = 'Copied ✓';
      setTimeout(function(){ link.innerHTML = old; }, 1600);
    }).catch(function(){ prompt('Copy the invite link:', url); });
  }

  function rotateInvite(link){
    var row = link.closest('.ev'), key = row.getAttribute('data-key');
    if (!confirm('Revoke this event\\u2019s dashboard link and issue a fresh one?\\n\\nThe OLD link stops working immediately \\u2014 anyone holding it loses access until you send the new one.')) return;
    fetch('/admin/event/' + encodeURIComponent(key) + '/rotate-dash', { method: 'POST', headers: { 'x-admin-password': PW } })
      .then(function(r){ return r.json(); }).then(function(d){
        if (d.ok){
          navigator.clipboard.writeText(location.origin + d.dashUrl).catch(function(){});
          alert('New link issued and copied to your clipboard — send it to the organizer.');
          loadEvents();
        } else { alert(d.error || 'Could not rotate.'); }
      }).catch(function(){ alert('Could not reach the server.'); });
  }

  function downloadCsv(link){
    var key = link.closest('.ev').getAttribute('data-key');
    fetch('/admin/event/'+encodeURIComponent(key)+'/claims.csv', { headers: { 'x-admin-password': PW } })
      .then(function(r){ if (!r.ok) throw 0; return r.blob(); })
      .then(function(blob){
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = key + '-claims.csv';
        document.body.appendChild(a); a.click(); a.remove();
      })
      .catch(function(){ alert('Could not download the CSV.'); });
  }

  function downloadBackup(btn){
    btn.disabled = true; btn.textContent = 'Building archive…';
    fetch('/admin/backup', { headers: { 'x-admin-password': PW } })
      .then(function(r){ if (!r.ok) throw 0; return r.blob(); })
      .then(function(blob){
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'ticklore-backup-' + new Date().toISOString().slice(0,10) + '.tar.gz';
        document.body.appendChild(a); a.click(); a.remove();
        btn.disabled = false; btn.textContent = '\\u21E9 Download full backup (stores + vault media)';
        document.getElementById('backup-hint').textContent = 'Downloaded \\u2713 — stash it somewhere safe (it contains emails and custody records).';
      })
      .catch(function(){ btn.disabled = false; btn.textContent = '\\u21E9 Download full backup (stores + vault media)'; alert('Backup failed — is anything in the stores yet?'); });
  }

  function delEvent(btn){
    var row=btn.closest('.ev'), key=row.getAttribute('data-key');
    if(!confirm('Delete this sponsor event and its unclaimed codes? Minted tickets stay on-chain.')) return;
    btn.disabled=true; btn.textContent='Deleting…';
    fetch('/admin/delete',{method:'POST',headers:{'Content-Type':'application/json','x-admin-password':PW},body:JSON.stringify({key:key})})
      .then(function(r){return r.json()}).then(function(d){ if(d.ok){loadEvents();} else {btn.disabled=false;btn.textContent='Delete';alert(d.error||'Could not delete.');} });
  }
</script>
</body></html>`;
}

/** Minimal server-side HTML escaping for values we render into pages. */
function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/** The printable code sheet. Client-gated (own password prompt), then fetches
 *  the codes and lays them out grouped by sponsor for printing / cutting up. */
function sheetPage(key) {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ticklore — Claim codes</title>
<style>
  :root{--ink:#0E262B;--parchment:#F1E9DD;--gold:#C9A227;--gold-bright:#E3C25E;--sage:#7FB3A6;--line:rgba(0,0,0,.14)}
  *{margin:0;padding:0;box-sizing:border-box}
  body{background:#12303670;color:#0E262B;font-family:system-ui,'Segoe UI',sans-serif;line-height:1.4}
  .gate{position:fixed;inset:0;background:#081619;color:#F1E9DD;z-index:50;display:flex;align-items:center;justify-content:center;padding:24px}
  .gate.hidden{display:none}
  .gate__box{max-width:360px;width:100%;text-align:center}
  .gate input{width:100%;padding:12px;border-radius:6px;border:1px solid #444;margin:14px 0 10px;text-align:center;font-size:1rem}
  .gate button{width:100%;padding:12px;border:0;border-radius:6px;background:var(--gold);color:#081619;font-weight:600;cursor:pointer}
  .gate .err{color:#E38A8A;font-size:.85rem;min-height:1.2em;margin-top:8px}
  .page{max-width:900px;margin:0 auto;padding:24px;background:#F1E9DD;min-height:100vh}
  .head{display:flex;align-items:baseline;justify-content:space-between;border-bottom:2px solid var(--gold);padding-bottom:10px;margin-bottom:6px}
  .head h1{font-size:1.4rem}
  .head .meta{color:#555;font-size:.85rem}
  .noprint{margin:14px 0}
  .noprint button{background:var(--gold);color:#081619;border:0;border-radius:6px;padding:9px 16px;font-weight:600;cursor:pointer}
  .sponsor{margin-top:22px}
  .sponsor h2{font-size:1rem;color:#7a5c00;border-bottom:1px solid var(--line);padding-bottom:4px;margin-bottom:12px}
  .cards{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}
  .card{border:1px dashed #999;border-radius:8px;padding:12px;text-align:center;page-break-inside:avoid}
  .card .spn{font-size:.72rem;letter-spacing:.08em;text-transform:uppercase;color:#7a5c00;margin-bottom:6px}
  .card svg{width:132px;height:132px;display:block;margin:0 auto 8px}
  .card .code{font-family:ui-monospace,monospace;font-weight:700;font-size:1.05rem;margin-bottom:4px;word-break:break-all}
  .card .url{font-family:ui-monospace,monospace;font-size:.62rem;color:#555;word-break:break-all}
  .card.claimed{opacity:.4}
  .card .tag{font-size:.62rem;color:#2FAF93;margin-top:4px}
  @media print{ body{background:#fff} .noprint{display:none} .page{max-width:none;padding:0} }
</style></head>
<body>
<div class="gate" id="gate"><div class="gate__box">
  <div>Enter the admin password to view the codes.</div>
  <input id="pw" type="password" placeholder="Admin password" autofocus>
  <button onclick="unlock()">View codes</button>
  <div class="err" id="err"></div>
</div></div>
<div class="page" id="page" style="display:none">
  <div class="head"><h1 id="title">Claim codes</h1><div class="meta" id="meta"></div></div>
  <div class="noprint"><button onclick="window.print()">Print</button> &nbsp;<span id="count" style="color:#555;font-size:.85rem"></span></div>
  <div id="groups"></div>
</div>
<script>
  var KEY = ${JSON.stringify(key)};
  function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
  function unlock(){
    var pw=document.getElementById('pw').value;
    fetch('/admin/event/'+encodeURIComponent(KEY)+'/codes',{headers:{'x-admin-password':pw}})
      .then(function(r){ if(!r.ok) throw 0; return r.json(); })
      .then(function(d){ render(d); document.getElementById('gate').classList.add('hidden'); document.getElementById('page').style.display='block'; })
      .catch(function(){ document.getElementById('err').textContent='Wrong password (or event not found).'; });
  }
  document.getElementById('pw').addEventListener('keydown',function(e){ if(e.key==='Enter') unlock(); });
  function render(d){
    document.getElementById('title').textContent = d.name + ' — Claim codes';
    document.getElementById('meta').textContent = (d.venue||'') + (d.date? ' · '+d.date : '');
    var groups={}, order=[];
    (d.codes||[]).forEach(function(c){
      var price = c.priceCents ? ' — $' + (c.priceCents/100).toFixed(2).replace(/\\.00$/,'') : '';
      var sect = c.section ? ' — ' + c.section : '';
      var k = (c.sponsorName || 'General') + sect + price;
      if(!groups[k]){groups[k]=[];order.push(k);} groups[k].push(c);
    });
    var claimed=(d.codes||[]).filter(function(c){return c.status==='claimed';}).length;
    document.getElementById('count').textContent = (d.codes||[]).length+' codes · '+claimed+' claimed';
    document.getElementById('groups').innerHTML = order.map(function(k){
      return '<div class="sponsor"><h2>'+esc(k)+' — '+groups[k].length+' ticket'+(groups[k].length===1?'':'s')+'</h2><div class="cards">'
        + groups[k].map(function(c){
            return '<div class="card'+(c.status==='claimed'?' claimed':'')+'"><div class="spn">'+esc(k)+'</div>'
              + (c.label ? '<div style="font-weight:800;font-size:1.15rem;letter-spacing:.06em;margin-bottom:4px">'+esc(c.label)+'</div>' : '')
              + (c.qr||'')
              + '<div class="code">'+esc(c.code)+'</div><div class="url">'+esc(c.url)+'</div>'
              + (c.status==='claimed'?'<div class="tag">claimed</div>':'')+'</div>';
          }).join('')
        + '</div></div>';
    }).join('');
  }
</script>
</body></html>`;
}

/** The public claim page for one code. */
function claimPage({ code, rec, details, privy, prefill, magicOk }) {
  // WHERE THE GUEST GOES NEXT.
  //
  // Claiming used to end at a ticket number and a picture — a wall. The two
  // things a guest actually wants at that exact moment are the vault (the
  // reason the keepsake is interesting before the night) and something to show
  // at the door. Both are computed here, server-side, so they're ready the
  // instant the claim returns.
  //
  // Private vaults are the default, so the link carries its token. ENSURE it —
  // the token is minted lazily, and reading a missing one produced the dead
  // link this page is meant to open.
  const vaultKey = details && details.key;
  const vaultHref = vaultKey
    ? "/vault/" + encodeURIComponent(vaultKey) +
      (details.vaultVisibility === "private"
        ? "?k=" + encodeURIComponent(events.ensureVaultToken(vaultKey) || "")
        : "")
    : "";
  const doorOpen = !!(details && details.redemptionEnabled);

  /** Shown the moment a claim succeeds, on both the OTP and the email path. */
  const nextSteps = `
<div id="next" hidden style="margin-top:20px;border-top:1px solid var(--line);padding-top:18px">
  ${vaultHref ? `<a href="${vaultHref}" style="display:block;background:var(--gold);color:var(--ink-deep);
     text-decoration:none;padding:14px;border-radius:8px;font-weight:600">Open the memory vault &rarr;</a>` : ""}
  ${doorOpen ? `<button type="button" onclick="togglePass(this)" style="width:100%;margin-top:10px;background:transparent;
     color:var(--gold-bright);border:1px solid var(--line);border-radius:8px;padding:13px;font:inherit;cursor:pointer">Show door pass</button>
  <div id="passwrap" hidden style="background:#fff;border-radius:10px;padding:14px;margin-top:10px">
    <img src="/pass/${encodeURIComponent(code)}.svg" alt="Door pass" style="display:block;width:100%;max-width:230px;margin:0 auto;height:auto">
    <div style="color:#4a4a4a;font-size:.75rem;margin-top:9px;line-height:1.5">Show this at the door on the night.</div>
  </div>` : ""}
  <a href="/wallet" style="display:block;margin-top:14px;color:rgba(241,233,221,.6);font-size:.85rem">It&rsquo;s saved in your wallet too &mdash; sign in the same way you just did &rarr;</a>
</div>`;

  const nextScript = `
  function showNext(){ var n=document.getElementById('next'); if(n) n.hidden=false; }
  function togglePass(btn){ var w=document.getElementById('passwrap');
    w.hidden=!w.hidden; btn.textContent = w.hidden ? 'Show door pass' : 'Hide door pass'; }`;
  // Optional personalization fields — only when the organizer allowed
  // inscriptions. Values are set via attributes (escaped); the server
  // re-validates and moderates on POST regardless.
  const allowIns = !!(details && details.allowInscription);
  const pfName = esc((prefill && prefill.name) || "");
  const pfMsg = esc((prefill && prefill.msg) || "");
  const inscriptionFields = allowIns ? `
<div id="insc" style="margin-bottom:2px">
  <input id="in-name" type="text" maxlength="32" placeholder="Your name (optional) — first name is plenty" value="${pfName}">
  <input id="in-msg" type="text" maxlength="42" placeholder="A line for the keepsake (optional)" value="${pfMsg}">
  <div style="font-size:.74rem;color:rgba(241,233,221,.45);margin:-4px 0 10px">Engraved on the keepsake forever — keep it kind.</div>
</div>` : "";
  const inscriptionJs = `
  function inscriptionBody(){
    var n = document.getElementById('in-name'), m = document.getElementById('in-msg');
    return { buyerName: n ? n.value : '', inscription: m ? m.value : '' };
  }
  function hideInscription(){ var b = document.getElementById('insc'); if (b) b.style.display = 'none'; }`;
  const head = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Claim your keepsake — Ticklore</title>
<style>
  :root{--ink:#0E262B;--ink-deep:#081619;--parchment:#F1E9DD;--gold:#C9A227;--gold-bright:#E3C25E;--sage:#7FB3A6;--line:rgba(241,233,221,.14);--field:rgba(241,233,221,.05)}
  *{margin:0;padding:0;box-sizing:border-box}
  body{background:var(--ink);color:var(--parchment);font-family:system-ui,'Segoe UI',sans-serif;line-height:1.5;
    min-height:100vh;display:flex;align-items:center;justify-content:center;padding:28px}
  .box{max-width:520px;width:100%;text-align:center}
  .brand{font-family:Georgia,serif;font-size:1.5rem;font-weight:600}
  .brand em{font-style:italic;color:var(--gold-bright)}
  .tag{font-style:italic;color:var(--gold-bright);font-size:.95rem;margin:2px 0 24px}
  h1{font-family:Georgia,serif;font-weight:600;font-size:1.7rem;margin-bottom:6px}
  .venue{color:var(--sage);font-size:.95rem;margin-bottom:6px}
  .sponsor{font-family:ui-monospace,monospace;font-size:.82rem;color:var(--gold);letter-spacing:.03em;margin-bottom:22px}
  input{width:100%;background:var(--field);border:1px solid var(--line);color:var(--parchment);padding:13px 15px;border-radius:6px;font-size:1rem;text-align:center;margin-bottom:12px}
  button{width:100%;background:var(--gold);color:var(--ink-deep);border:0;border-radius:6px;padding:14px;font-weight:600;font-size:1rem;cursor:pointer}
  button:disabled{opacity:.6;cursor:wait}
  .err{color:#E38A8A;font-size:.9rem;min-height:1.2em;margin-top:10px}
  .hint{color:rgba(241,233,221,.55);font-size:.85rem;margin-top:14px}
  .ticket img{width:100%;max-width:480px;border-radius:12px;box-shadow:0 30px 70px -26px rgba(0,0,0,.85);margin-top:10px}
  .headline{font-family:Georgia,serif;font-weight:600;font-size:1.5rem;margin:6px 0 14px}
</style></head><body><div class="box">
<div class="brand">Tick<em>lore</em></div><div class="tag">Every ticket has a story.</div>`;
  const foot = `</div></body></html>`;

  if (!rec) {
    return head + `<h1>Code not found</h1><div class="hint">This claim link isn't valid. Check with whoever gave it to you.</div>` + foot;
  }
  const evName = esc(details ? details.name : "Your event");
  const venue = details && details.venue ? `<div class="venue">${esc(details.venue)}</div>` : "";
  const sponsor = rec.sponsorName ? `<div class="sponsor">Presented with ${esc(rec.sponsorName)}</div>` : "";

  // A dormant card: printed but not yet sold. Friendly wall for the curious,
  // discreet door for the desk.
  if (rec.active === false && rec.status !== "claimed") {
    return head + `<h1>${evName}</h1>${venue}${sponsor}
<div class="headline">Almost yours.</div>
<p style="color:rgba(241,233,221,.75)">This ticket hasn't been activated yet — once it's purchased at the
ticket desk, this page becomes your keepsake claim.</p>
<div class="hint" style="margin-top:22px"><a href="/activate/${esc(rec.code)}" style="color:var(--gold-bright)">Ticket desk: activate this card &rarr;</a> <span style="opacity:.7">(staff only)</span></div>` + foot;
  }

  if (rec.status === "claimed" && rec.tokenId) {
    const admitted = !!rec.redeemedAt;
    const headline = admitted ? "Admitted ✓" : "This keepsake is claimed.";
    // Pin the token's contract version (ids collide across versions) and
    // cache-bust after redemption so the freshly stamped on-chain art shows.
    const vq = details && details.onChainVersion ? `v=${details.onChainVersion}` : "";
    const rq = admitted ? "r=1" : "";
    const q = [vq, rq].filter(Boolean).join("&");
    const imgSrc = `/ticket/${esc(rec.tokenId)}/image${q ? "?" + q : ""}`;
    const doorLink = !admitted && details && details.redemptionEnabled
      ? `<div class="hint" style="margin-top:18px"><a href="/door/${esc(rec.code)}" style="color:var(--gold-bright)">Door check-in &rarr;</a> <span style="opacity:.7">(staff only)</span></div>`
      : "";
    return head + `<h1>${evName}</h1>${venue}${sponsor}
<div class="headline">${headline}</div>
<div class="ticket"><img src="${imgSrc}" alt="Your keepsake"></div>
<div class="hint">Ticket #${esc(rec.tokenId)} — held for you.</div>
${doorLink}` + foot;
  }

  // ONE TAP. Reached only from the link in the buyer's own purchase email
  // (lib/magic.js), which proves that inbox as well as a mailed code does —
  // without the trip out to the mail app that buyers kept getting lost on.
  // Nobody proves a wallet here, so the keepsake mints into custody and waits
  // for them; the line underneath is for anyone who would rather hold it
  // themselves, and drops them into the ordinary sign-in by losing the token.
  if (magicOk && rec.status !== "claimed" && rec.active !== false) {
    return head + `<h1>${evName}</h1>${venue}${sponsor}
<p style="margin-bottom:18px;color:rgba(241,233,221,.75)">Your ticket is ready. One tap and it&rsquo;s yours &mdash; no code to find, no password, no app.</p>
${inscriptionFields}
<div id="step-one"><button id="tap" onclick="claimNow()">Claim your keepsake</button></div>
<div class="err" id="err"></div>
<div class="ticket" id="ticket"></div>
<div class="hint" id="hint"></div>
${nextSteps}
<div class="hint" style="margin-top:18px;opacity:.8">Would you rather hold this in a wallet of your own?
  <a href="/claim/${encodeURIComponent(code)}" style="color:var(--gold-bright)">Sign in instead</a>.</div>
<script>
  ${nextScript}
  ${inscriptionJs}
  var CODE = ${JSON.stringify(code)};
  var MAGIC = new URLSearchParams(location.search).get('t') || '';
  async function claimNow(){
    var err = document.getElementById('err'); err.textContent = '';
    var btn = document.getElementById('tap');
    btn.disabled = true; btn.textContent = 'Writing your chapter\u2026';
    try {
      var ins = inscriptionBody();
      var r = await fetch('/claim/' + encodeURIComponent(CODE), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ magic: MAGIC, buyerName: ins.buyerName, inscription: ins.inscription })
      });
      var d = await r.json();
      if (d.ok) {
        document.getElementById('step-one').style.display = 'none';
        hideInscription();
        document.getElementById('hint').textContent = 'Ticket #' + d.tokenId + ' \u2014 held for you.';
        var img = new Image(); img.src = '/ticket/' + d.tokenId + '/image' + (d.version ? '?v=' + d.version : '');
        img.onload = function(){ document.getElementById('ticket').appendChild(img); };
        showNext();
      } else {
        btn.disabled = false; btn.textContent = 'Claim your keepsake';
        err.textContent = d.error || 'Could not claim.';
      }
    } catch (e) {
      btn.disabled = false; btn.textContent = 'Claim your keepsake';
      err.textContent = 'Could not reach the server (' + String((e && e.message) || 'unknown').slice(0, 90) + '). Try again in a moment.';
    }
  }
</script>` + foot;
  }

  if (privy) {
    // Privy flow: email OTP proves the claimant owns the address, an embedded
    // wallet is created silently, and the keepsake mints into THEIR wallet.
    return head + `<h1>${evName}</h1>${venue}${sponsor}
<p style="margin-bottom:18px;color:rgba(241,233,221,.75)">Claim your keepsake — verify your email and it's yours, permanently.</p>
${inscriptionFields}
<div id="step-email">
  <div style="display:flex;gap:8px;margin-bottom:12px">
    <button type="button" id="m-email" onclick="setMethod('email')"
      style="flex:1;padding:11px 8px;border-radius:8px;cursor:pointer;font:inherit;font-size:.9rem;
             border:1px solid var(--gold);background:rgba(201,162,39,.16);color:var(--paper)">Email me a code</button>
    <button type="button" id="m-sms" onclick="setMethod('sms')"
      style="flex:1;padding:11px 8px;border-radius:8px;cursor:pointer;font:inherit;font-size:.9rem;
             border:1px solid var(--line);background:transparent;color:rgba(241,233,221,.7)">Text me a code</button>
  </div>
  <input id="email" type="email" placeholder="you@email.com" autocomplete="email">
  <input id="phone" type="tel" placeholder="(757) 555-0123" autocomplete="tel" style="display:none">
  <button id="send" onclick="sendCode()">Send my code</button>
  <div id="m-note" style="font-size:.78rem;color:rgba(241,233,221,.5);margin-top:9px;line-height:1.5"></div>
</div>
<div id="step-code" style="display:none">
  <input id="otp" type="text" inputmode="numeric" placeholder="6-digit code" autocomplete="one-time-code" maxlength="6">
  <button id="verify" onclick="verifyAndClaim()">Verify &amp; claim</button>
</div>
<div class="err" id="err"></div>
<div class="ticket" id="ticket"></div>
<div class="hint" id="hint">No app, no seed phrase — your email is your key.</div>
${nextSteps}
<script src="/privy.js"></script>
<script>
  ${nextScript}
  var CODE = ${JSON.stringify(code)};
  var PRIVY_CFG = ${JSON.stringify(privy)};
  var privy = null, booted = false, bootErr = null;
${inscriptionJs}

  // Boot the SDK + mount the hidden wallet iframe as soon as the page loads,
  // so key setup overlaps with the human typing their email.
  (async function boot(){
    try {
      privy = new TickPrivy.Privy({ appId: PRIVY_CFG.appId, clientId: PRIVY_CFG.clientId, storage: new TickPrivy.LocalStorage() });
      if (privy.initialize) await privy.initialize();
      var f = document.createElement('iframe');
      f.src = await Promise.resolve(privy.embeddedWallet.getURL());
      f.style.display = 'none';
      document.body.appendChild(f);
      privy.setMessagePoster(f.contentWindow);
      window.addEventListener('message', function(e){ try { privy.embeddedWallet.onMessage(e.data); } catch(_){} });
      booted = true;
    } catch (e) { bootErr = e; }
  })();

  // Which code do we send? Two paths only. Each extra login method is a
  // separate Privy identity with its own wallet, and a guest who claims one
  // way and returns another finds an empty wallet and believes the ticket is
  // gone — so the page offers email or text, and nothing else.
  var METHOD = 'email';
  function setMethod(m){
    METHOD = m;
    var em = document.getElementById('email'), ph = document.getElementById('phone');
    var be = document.getElementById('m-email'), bs = document.getElementById('m-sms');
    em.style.display = (m === 'email') ? '' : 'none';
    ph.style.display = (m === 'sms') ? '' : 'none';
    be.style.borderColor = (m === 'email') ? 'var(--gold)' : 'var(--line)';
    be.style.background  = (m === 'email') ? 'rgba(201,162,39,.16)' : 'transparent';
    bs.style.borderColor = (m === 'sms') ? 'var(--gold)' : 'var(--line)';
    bs.style.background  = (m === 'sms') ? 'rgba(201,162,39,.16)' : 'transparent';
    document.getElementById('m-note').textContent = (m === 'sms')
      ? 'The code arrives in your messages, so you never have to leave this page to go and find it.'
      : '';
    // The key is whatever they verify with. Privy makes a phone login a
    // different identity from an email login, with its own wallet, so telling
    // a texting guest that "your email is your key" would send them back to an
    // empty wallet later looking for a keepsake that is not there.
    document.getElementById('hint').textContent = (m === 'sms')
      ? 'No app, no seed phrase \u2014 your phone number is your key.'
      : 'No app, no seed phrase \u2014 your email is your key.';
    (m === 'email' ? em : ph).focus();
  }

  // US and Canada only — that is what Privy allows without extra approval.
  function phoneE164(){
    var raw = String(document.getElementById('phone').value || '');
    if (raw.replace(/\s/g, '').charAt(0) === '+') return raw.replace(/[^0-9+]/g, '');
    var d = raw.replace(/[^0-9]/g, '');
    if (d.length === 10) return '+1' + d;
    if (d.length === 11 && d.charAt(0) === '1') return '+' + d;
    return '';
  }

  async function sendCode(){
    var err = document.getElementById('err'); err.textContent = '';
    var email = document.getElementById('email').value.trim();
    var phone = phoneE164();
    if (METHOD === 'sms') {
      if (!phone) { err.textContent = 'Enter a 10-digit US or Canadian mobile number.'; return; }
    } else if (!email || email.indexOf('@') < 1) { err.textContent = 'Enter a valid email.'; return; }
    if (!booted) { err.textContent = bootErr ? 'Could not start the secure wallet. Refresh and try again.' : 'One moment — still getting ready…'; return; }
    var btn = document.getElementById('send');
    btn.disabled = true; btn.textContent = 'Sending…';
    // NOT privy.auth.sms — that namespace is MFA, and reading .sendCode off
    // it throws before any request is made. SMS *login* is auth.phone.
    try {
      if (METHOD === 'sms') { await privy.auth.phone.sendCode(phone); } else { await privy.auth.email.sendCode(email); }
      document.getElementById('step-email').style.display = 'none';
      document.getElementById('step-code').style.display = 'block';
      document.getElementById('hint').textContent = (METHOD === 'sms') ? ('We texted a 6-digit code to ' + phone + '.') : ('We emailed a 6-digit code to ' + email + '.');
      document.getElementById('otp').focus();
    } catch (e) {
      btn.disabled = false; btn.textContent = 'Send my code';
      // Say WHY. "Check the address and try again" sent a guest in a loop
      // pressing the same dead button — the number was fine and SMS was off
      // at the provider, two problems that need opposite responses. Privy's
      // own wording is short and readable, so pass it through.
      console.error('[claim] sendCode failed', e);
      // Dig, don't give up at .message. Privy throws a few different shapes
      // (Error, {error}, {body:{...}}, bare string), and the one time it
      // matters is the one time we shrug and print the useless line.
      var why = '';
      try {
        if (typeof e === 'string') why = e;
        else if (e) {
          why = e.message || e.error || (e.body && (e.body.error || e.body.message)) || '';
          if (!why && e.status) why = 'provider returned ' + e.status;
          if (!why) { var j = JSON.stringify(e); if (j && j !== '{}') why = j; }
        }
      } catch (_) { why = ''; }
      why = String(why).slice(0, 160);
      err.textContent = why
        ? 'Could not send the code — ' + why
        : 'Could not send the code — check the address and try again.';
    }
  }

  async function verifyAndClaim(){
    var err = document.getElementById('err'); err.textContent = '';
    var email = document.getElementById('email').value.trim();
    var otp = document.getElementById('otp').value.trim();
    if (otp.length < 6) { err.textContent = 'Enter the 6-digit code from your email.'; return; }
    var btn = document.getElementById('verify');
    btn.disabled = true; btn.textContent = 'Writing your chapter…';

    // VERIFY ON ITS OWN. This used to share one try/catch with the wallet, the
    // token and the claim request, so ANY failure downstream told the guest
    // their code was wrong — blaming them for our problem, and sending them to
    // retype a code that was never the issue. Now only a genuine verification
    // failure says so.
    var session;
    try {
      session = (METHOD === 'sms') ? await privy.auth.phone.loginWithCode(phoneE164(), otp) : await privy.auth.email.loginWithCode(email, otp);
    } catch (e) {
      btn.disabled = false; btn.textContent = 'Verify & claim';
      var vm = String((e && (e.message || e.error || e)) || '');
      err.textContent = /422|invalid|expired|incorrect|already/i.test(vm)
        ? 'That code did not verify. Use the code from the NEWEST email — asking for another voids the one before it. If it still fails, open this page in a private window.'
        : 'Could not reach the sign-in service (' + (vm.slice(0, 90) || 'unknown error') + '). Try again in a moment.';
      return;
    }

    try {
      var user = session && session.user ? session.user : session;
      // Ensure the embedded wallet exists (dashboard usually auto-creates on login).
      if (!TickPrivy.getUserEmbeddedEthereumWallet(user)) {
        try { await privy.embeddedWallet.create({}); } catch (_) { /* server verifies anyway */ }
      }
      var token = await privy.getAccessToken();
      var ins = inscriptionBody();
      var r = await fetch('/claim/' + encodeURIComponent(CODE), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ privyToken: token, buyerName: ins.buyerName, inscription: ins.inscription })
      });
      var d = await r.json();
      if (d.ok) {
        document.getElementById('step-code').style.display = 'none';
        hideInscription();
        var short = d.address ? d.address.slice(0, 6) + '…' + d.address.slice(-4) : '';
        document.getElementById('hint').textContent = d.owned
          ? 'Ticket #' + d.tokenId + ' — minted to YOUR wallet ' + short + '. Yours, permanently.'
          : 'Ticket #' + d.tokenId + ' — held for you.';
        var img = new Image(); img.src = '/ticket/' + d.tokenId + '/image' + (d.version ? '?v=' + d.version : '');
        img.onload = function(){ document.getElementById('ticket').appendChild(img); };
        showNext();
      } else {
        btn.disabled = false; btn.textContent = 'Verify & claim';
        err.textContent = d.error || 'Could not claim.';
      }
    } catch (e) {
      // Signed in fine; something after that broke. Say which, so the next
      // person debugging this is not sent hunting through their inbox.
      btn.disabled = false; btn.textContent = 'Verify & claim';
      err.textContent = 'You are signed in, but the keepsake did not finish minting ('
        + String((e && e.message) || 'unknown error').slice(0, 90)
        + '). Your code was fine — try the button again.';
    }
  }
  document.getElementById('otp').addEventListener('keydown', function(e){ if (e.key === 'Enter') verifyAndClaim(); });
  document.getElementById('email').addEventListener('keydown', function(e){ if (e.key === 'Enter') sendCode(); });
</script>` + foot;
  }

  return head + `<h1>${evName}</h1>${venue}${sponsor}
<p style="margin-bottom:18px;color:rgba(241,233,221,.75)">Claim your keepsake ticket — enter your email and it's yours.</p>
${inscriptionFields}
<input id="email" type="email" placeholder="you@email.com" autocomplete="email">
<button id="go" onclick="claim()">Claim my keepsake</button>
<div class="err" id="err"></div>
<div class="ticket" id="ticket"></div>
<div class="hint" id="hint">Free — no wallet or app needed.</div>
${nextSteps}
<script>
  ${nextScript}
  var CODE = ${JSON.stringify(code)};
${inscriptionJs}
  function claim(){
    var btn=document.getElementById('go'), err=document.getElementById('err');
    err.textContent=''; var email=document.getElementById('email').value.trim();
    if(!email || email.indexOf('@')<1){ err.textContent='Enter a valid email.'; return; }
    btn.disabled=true; btn.textContent='Writing your chapter…';
    var ins = inscriptionBody();
    fetch('/claim/'+encodeURIComponent(CODE),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:email,buyerName:ins.buyerName,inscription:ins.inscription})})
      .then(function(r){return r.json()}).then(function(d){
        if(d.ok || (d.tokenId)){
          document.getElementById('email').style.display='none'; btn.style.display='none'; hideInscription();
          document.getElementById('hint').textContent='Ticket #'+d.tokenId+' — held for you. No wallet needed.';
          var img=new Image(); img.src='/ticket/'+d.tokenId+'/image'+(d.version?'?v='+d.version:'');
          img.onload=function(){ document.getElementById('ticket').appendChild(img); };
          showNext();
        } else { btn.disabled=false; btn.textContent='Claim my keepsake'; err.textContent=d.error||'Could not claim.'; }
      }).catch(function(){ btn.disabled=false; btn.textContent='Claim my keepsake'; err.textContent='Could not reach the server.'; });
  }
</script>` + foot;
}

/** The door check-in page for one code. Staff-facing; the action needs the
 *  admin password, so an attendee stumbling in can look but not redeem. */
function doorPage({ code, rec, details }) {
  const head = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Door check-in — Ticklore</title>
<style>
  :root{--ink:#0E262B;--ink-deep:#081619;--parchment:#F1E9DD;--gold:#C9A227;--gold-bright:#E3C25E;--sage:#7FB3A6;--line:rgba(241,233,221,.14);--field:rgba(241,233,221,.05)}
  *{margin:0;padding:0;box-sizing:border-box}
  body{background:var(--ink-deep);color:var(--parchment);font-family:system-ui,'Segoe UI',sans-serif;line-height:1.5;
    min-height:100vh;display:flex;align-items:center;justify-content:center;padding:28px}
  .box{max-width:440px;width:100%;text-align:center}
  .tag{font-family:ui-monospace,monospace;font-size:.72rem;letter-spacing:.22em;text-transform:uppercase;color:var(--gold);margin-bottom:18px}
  h1{font-family:Georgia,serif;font-weight:600;font-size:1.6rem;margin-bottom:4px}
  .venue{color:var(--sage);font-size:.92rem;margin-bottom:4px}
  .tk{font-family:ui-monospace,monospace;font-size:.85rem;color:rgba(241,233,221,.7);margin-bottom:24px}
  input{width:100%;background:var(--field);border:1px solid var(--line);color:var(--parchment);padding:13px 15px;border-radius:6px;font-size:1rem;text-align:center;margin-bottom:12px}
  button{width:100%;background:var(--gold);color:var(--ink-deep);border:0;border-radius:6px;padding:14px;font-weight:600;font-size:1rem;cursor:pointer}
  button:disabled{opacity:.6;cursor:wait}
  .err{color:#E38A8A;font-size:.9rem;min-height:1.2em;margin-top:10px}
  .big{font-family:Georgia,serif;font-weight:600;font-size:2rem;color:var(--gold-bright);margin:18px 0 8px}
  .hint{color:rgba(241,233,221,.55);font-size:.85rem;margin-top:14px}
</style></head><body><div class="box">
<div class="tag">Ticklore · Door check-in</div>`;
  const foot = `</div></body></html>`;

  if (!rec) return head + `<h1>Code not found</h1><div class="hint">This link isn't a valid ticket code.</div>` + foot;
  const details2 = details || {};
  const evName = esc(details2.name || "Event");
  const venue = details2.venue ? `<div class="venue">${esc(details2.venue)}</div>` : "";

  if (!details2.redemptionEnabled) {
    return head + `<h1>${evName}</h1>${venue}<div class="hint">Door check-in isn't enabled for this event — it's a keepsake-only event.</div>` + foot;
  }
  if (rec.redeemedAt || rec.attendedAt) {
    return head + `<h1>${evName}</h1>${venue}<div class="big">Admitted ✓</div><div class="tk">Ticket #${esc(rec.tokenId || "?")} · checked in</div>` + foot;
  }
  if (rec.status !== "claimed" || !rec.tokenId) {
    // NOT a dead end. On the night, most guests have never opened their
    // email, and telling a volunteer to make someone claim it first is how a
    // queue turns into a scene. POST /door/:code/admit has never required a
    // claim — it records attendance at once and mints behind them — so the
    // scan path offers it too, instead of sending the desk to the door list.
    return head + `<h1>${evName}</h1>${venue}
<div class="tk">${rec.label ? `${esc(rec.label)} &middot; ` : ""}not claimed yet</div>
<input id="pw" type="password" inputmode="numeric" autocomplete="off" placeholder="Door PIN">
<button id="go" onclick="admitOnly()">Admit &mdash; keepsake mints behind them</button>
<div class="err" id="err"></div>
<div class="hint" id="remembered" hidden>PIN remembered on this device &middot; <a href="#" onclick="forget();return false" style="color:var(--gold-bright)">forget it</a></div>
<div class="hint">They never opened their email. Let them in &mdash; the keepsake is made for them now, and their original link will show it.</div>
<div class="hint" style="margin-top:10px"><a href="/claim/${esc(code)}" style="color:var(--gold-bright)">Open the claim page &rarr;</a> <span style="opacity:.7">only if they would rather do it themselves</span></div>
<script>
  var CODE = ${JSON.stringify(code)};
  var EVKEY = ${JSON.stringify((details2 && details2.key) || "")};
  var SLOT = 'tl_door_' + EVKEY;
  function remembered(){ try { return localStorage.getItem(SLOT) || ''; } catch(e) { return ''; } }
  function remember(v){ try { localStorage.setItem(SLOT, v); } catch(e) {} }
  function forget(){
    try { localStorage.removeItem(SLOT); } catch(e) {}
    document.getElementById('remembered').hidden = true;
    document.getElementById('pw').value = '';
    document.getElementById('pw').focus();
  }
  (function(){
    var saved = remembered();
    if (saved) {
      document.getElementById('pw').value = saved;
      document.getElementById('remembered').hidden = false;
      document.getElementById('go').focus();
    } else {
      document.getElementById('pw').focus();
    }
  })();
  function admitOnly(){
    var btn=document.getElementById('go'), err=document.getElementById('err');
    var pin=document.getElementById('pw').value;
    err.textContent='';
    btn.disabled=true; btn.textContent='Admitting\u2026';
    fetch('/door/'+encodeURIComponent(CODE)+'/admit',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:pin,by:'door'})})
      .then(function(r){return r.json()}).then(function(d){
        if(d.ok){
          remember(pin);
          // Confirm in place rather than reload. The mint runs behind them,
          // so a reload can land before it finishes and show this same page
          // again — which reads as "it did not work" to whoever is at the desk.
          document.getElementById('pw').style.display='none';
          btn.style.display='none';
          document.getElementById('remembered').hidden = true;
          err.style.color='#7FB3A6';
          err.innerHTML='<div class="big">Admitted &#10003;</div>Let them through. The keepsake is minting behind them.';
        } else {
          if (/pin/i.test(d.error||'')) { forget(); }
          btn.disabled=false; btn.textContent='Admit \u2014 keepsake mints behind them';
          err.textContent=d.error||'Could not admit.';
        }
      }).catch(function(){ btn.disabled=false; btn.textContent='Admit \u2014 keepsake mints behind them'; err.textContent='Could not reach the server.'; });
  }
  document.getElementById('pw').addEventListener('keydown',function(e){ if(e.key==='Enter') admitOnly(); });
</script>` + foot;
  }

  return head + `<h1>${evName}</h1>${venue}
<div class="tk">Ticket #${esc(rec.tokenId)}${rec.label ? ` · ${esc(rec.label)}` : ""} · claimed, not yet admitted</div>
<input id="pw" type="password" inputmode="numeric" autocomplete="off" placeholder="Door PIN">
<button id="go" onclick="redeem()">Admit &amp; stamp the keepsake</button>
<div class="err" id="err"></div>
<div class="hint" id="remembered" hidden>PIN remembered on this device · <a href="#" onclick="forget();return false" style="color:var(--gold-bright)">forget it</a></div>
<div class="hint">Stamps ADMITTED onto the on-chain keepsake. Permanent, never a burn.</div>
<script>
  var CODE = ${JSON.stringify(code)};
  var EVKEY = ${JSON.stringify((details2 && details2.key) || "")};
  var SLOT = 'tl_door_' + EVKEY;

  // A door scans one guest per page load. Asking a volunteer to retype a PIN
  // for every person is how a queue forms, so the device remembers it for the
  // night — scan, tap, admitted. Kept per-event, and dropped the moment the
  // PIN is refused so a changed PIN can't strand the door.
  function remembered(){ try { return localStorage.getItem(SLOT) || ''; } catch(e) { return ''; } }
  function remember(v){ try { localStorage.setItem(SLOT, v); } catch(e) {} }
  function forget(){
    try { localStorage.removeItem(SLOT); } catch(e) {}
    document.getElementById('remembered').hidden = true;
    document.getElementById('pw').value = '';
    document.getElementById('pw').focus();
  }
  (function(){
    var saved = remembered();
    if (saved) {
      document.getElementById('pw').value = saved;
      document.getElementById('remembered').hidden = false;
      document.getElementById('go').focus();   // one tap away, never automatic
    } else {
      document.getElementById('pw').focus();
    }
  })();

  function redeem(){
    var btn=document.getElementById('go'), err=document.getElementById('err');
    var pin=document.getElementById('pw').value;
    err.textContent='';
    btn.disabled=true; btn.textContent='Stamping…';
    fetch('/door/'+encodeURIComponent(CODE),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:pin})})
      .then(function(r){return r.json()}).then(function(d){
        if(d.ok){ remember(pin); location.reload(); }
        else {
          if (/pin/i.test(d.error||'')) { forget(); }
          btn.disabled=false; btn.textContent='Admit & stamp the keepsake';
          err.textContent=d.error||'Could not check in.';
        }
      }).catch(function(){ btn.disabled=false; btn.textContent='Admit & stamp the keepsake'; err.textContent='Could not reach the server.'; });
  }
  document.getElementById('pw').addEventListener('keydown',function(e){ if(e.key==='Enter') redeem(); });
</script>` + foot;
}

/** The point-of-sale activation page — the gift-card swipe, Ticklore style. */
function activatePage({ code, rec, details }) {
  const head = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Activate — Ticklore</title>
<style>
  :root{--ink:#0E262B;--ink-deep:#081619;--parchment:#F1E9DD;--gold:#C9A227;--gold-bright:#E3C25E;--sage:#7FB3A6;--line:rgba(241,233,221,.14);--field:rgba(241,233,221,.05)}
  *{margin:0;padding:0;box-sizing:border-box}
  body{background:var(--ink-deep);color:var(--parchment);font-family:system-ui,'Segoe UI',sans-serif;line-height:1.5;
    min-height:100vh;display:flex;align-items:center;justify-content:center;padding:28px}
  .box{max-width:440px;width:100%;text-align:center}
  .tag{font-family:ui-monospace,monospace;font-size:.72rem;letter-spacing:.22em;text-transform:uppercase;color:var(--gold);margin-bottom:18px}
  h1{font-family:Georgia,serif;font-weight:600;font-size:1.6rem;margin-bottom:4px}
  .venue{color:var(--sage);font-size:.92rem;margin-bottom:4px}
  .tk{font-family:ui-monospace,monospace;font-size:.85rem;color:rgba(241,233,221,.7);margin-bottom:24px}
  input{width:100%;background:var(--field);border:1px solid var(--line);color:var(--parchment);padding:13px 15px;border-radius:6px;font-size:1.1rem;text-align:center;letter-spacing:.3em;margin-bottom:12px}
  button{width:100%;background:var(--gold);color:var(--ink-deep);border:0;border-radius:6px;padding:14px;font-weight:600;font-size:1rem;cursor:pointer}
  button:disabled{opacity:.6;cursor:wait}
  .err{color:#E38A8A;font-size:.9rem;min-height:1.2em;margin-top:10px}
  .big{font-family:Georgia,serif;font-weight:600;font-size:2rem;color:var(--gold-bright);margin:18px 0 8px}
  .hint{color:rgba(241,233,221,.55);font-size:.85rem;margin-top:14px}
</style></head><body><div class="box">
<div class="tag">Ticklore · Ticket desk</div>`;
  const foot = `</div></body></html>`;

  if (!rec) return head + `<h1>Code not found</h1><div class="hint">This link isn't a valid ticket code.</div>` + foot;
  const d = details || {};
  const evName = esc(d.name || "Event");
  const venue = d.venue ? `<div class="venue">${esc(d.venue)}</div>` : "";
  const price = rec.priceCents ? `$${(rec.priceCents / 100).toFixed(2).replace(/\.00$/, "")}` : "Free";

  if (!d.activationRequired) {
    return head + `<h1>${evName}</h1>${venue}<div class="hint">This event doesn't use desk activation — cards are live as printed.</div>` + foot;
  }
  if (rec.active) {
    return head + `<h1>${evName}</h1>${venue}<div class="big">Active ✓</div>
<div class="tk">${rec.status === "claimed" ? "Already claimed by its owner." : "Sold and ready — the buyer can claim any time."}</div>` + foot;
  }

  return head + `<h1>${evName}</h1>${venue}
<div class="tk">Dormant card${rec.label ? ` · ${esc(rec.label)}` : ""} · ${esc(rec.sponsorName || "General")} · ${esc(price)}</div>
<input id="pin" type="password" inputmode="numeric" placeholder="Seller PIN" autofocus>
<button id="go" onclick="activate()">Mark as sold &amp; activate</button>
<div class="err" id="err"></div>
<div class="hint">Collect the ${esc(price)} first, then activate — the card becomes claimable the moment you do.</div>
<script>
  var CODE = ${JSON.stringify(code)};
  function activate(){
    var btn=document.getElementById('go'), err=document.getElementById('err');
    err.textContent='';
    btn.disabled=true; btn.textContent='Activating…';
    fetch('/activate/'+encodeURIComponent(CODE),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pin:document.getElementById('pin').value})})
      .then(function(r){return r.json()}).then(function(d){
        if(d.ok){ location.reload(); }
        else { btn.disabled=false; btn.textContent='Mark as sold & activate'; err.textContent=d.error||'Could not activate.'; }
      }).catch(function(){ btn.disabled=false; btn.textContent='Mark as sold & activate'; err.textContent='Could not reach the server.'; });
  }
  document.getElementById('pin').addEventListener('keydown',function(e){ if(e.key==='Enter') activate(); });
</script>` + foot;
}

module.exports = { mountConcierge };
