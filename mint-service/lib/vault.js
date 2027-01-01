/**
 * lib/vault.js — the memory vault: the deeper story behind the keepsake.
 *
 * The public page (/vault/:key) is the branded web-page experience Alex
 * described: event hero, the story, the photo gallery, letters, and the
 * sponsor credits panel — where sponsor recognition actually lives (the
 * ticket face carries only the restrained credit line). Reads are OPEN on
 * purpose: gating a view is theater; privacy is what the curator publishes.
 *
 * Submission is concierge-only for now (/admin/vault/:key, ADMIN_PASSWORD):
 * Ticklore adds photos and letters on the organizer's behalf and is the
 * curator. The store already carries a "pending" state for the day attendees
 * submit directly. Content sits behind lib/vault-store.js — the storage seam
 * Arweave fills after the contract freeze (see docs/HANDOFF.md).
 */

const express = require("express");
const crypto = require("crypto");
const events = require("./events");
const vaultStore = require("./vault-store");
const claims = require("./claims");
const moderation = require("./moderation");
const privyLib = require("./privy");
const { head, formatDate, esc } = require("./ui");
const { listEvents } = require("./stripe-routes");

// Submission rate limit — photos are donations, but a leaked link shouldn't be
// able to flood the curator or the disk. In-memory, per IP, pilot-grade.
const SUBMIT_WINDOW_MS = 60 * 60 * 1000;
const SUBMIT_MAX_PER_WINDOW = 6;
const PENDING_CAP_PER_EVENT = 200;
const submitLog = new Map(); // ip -> [timestamps]

function rateLimited(ip) {
  const now = Date.now();
  const log = (submitLog.get(ip) || []).filter((t) => now - t < SUBMIT_WINDOW_MS);
  if (log.length >= SUBMIT_MAX_PER_WINDOW) { submitLog.set(ip, log); return true; }
  log.push(now);
  submitLog.set(ip, log);
  return false;
}

function mountVault(app) {
  const PASSWORD = process.env.ADMIN_PASSWORD;

  function checkPassword(req, res, next) {
    if (!PASSWORD) return res.status(500).json({ error: "Vault admin is not configured (ADMIN_PASSWORD unset)." });
    const given = req.get("x-admin-password") || "";
    const a = Buffer.from(given), b = Buffer.from(PASSWORD);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ error: "Wrong password." });
    }
    next();
  }

  function findEvent(key) {
    return events.get(key) || listEvents().find((x) => x.key === key) || null;
  }

  /** The public vault page. Open reads, curated content. */
  app.get("/vault/:key", (req, res) => {
    const e = findEvent(req.params.key);
    // Visibility v2 (docs/vault-urls-privacy-seo.md): this route ONLY ever
    // serves the PLAQUE — the interior (photos, faces, memories) lives behind
    // the holder check in /view, in every state, with no exceptions.
    //   private (default): the slug alone is never enough — the plaque needs
    //     the event's unguessable token, and a miss looks like nothing exists.
    //   unlisted/public: the plaque is reachable by link.
    if (!e || e.vaultVisibility === "private") {
      const token = e ? (e.vaultToken || events.ensureVaultToken(e.key)) : null;
      const given = String(req.query.k || "");
      const okToken = !!(e && token && given &&
        given.length === token.length &&
        crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token)));
      if (!okToken) {
        return res.status(404).type("html").send(nothingHerePage());
      }
    }
    res.type("html").send(plaquePage(e, { vaultKey: req.params.key, privy: privyLib.config }));
  });

  /** Holder-verified vault view: prove your login (Privy token) holds a
   *  keepsake from THIS event, receive the full vault page. The address/email
   *  comes from Privy's server API — never from the client. */
  app.post("/vault/:key/view", express.json(), async (req, res) => {
    try {
      const e = findEvent(req.params.key);
      if (!e) return res.status(404).json({ ok: false, error: "No such event." });
      // The interior door for EVERY visibility state — the ticket is the key.
      if (!privyLib.config) return res.status(403).json({ ok: false, error: "Sign-in isn't available right now." });

      const token = String((req.body && req.body.privyToken) || "");
      if (!token) return res.status(401).json({ ok: false, error: "Sign in to open this vault." });
      const who = await privyLib.walletFromToken(token); // throws on a bad/expired token
      const held = claims.listByOwner({ email: who.email, address: who.address })
        .some((c) => c.eventKey === req.params.key);
      if (!held) {
        return res.status(403).json({ ok: false, error: "This vault is private to the people who were there." });
      }

      const entries = vaultStore.listByEvent(req.params.key, { publishedOnly: true });
      res.json({ ok: true, html: vaultPage(e, entries, { vaultKey: req.params.key, privy: privyLib.config, gated: true }) });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  /** Attendee memory submission — lands PENDING; the curator publishes.
   *  "open" events accept anyone with the link (name/email optional,
   *  unverified — provenance without a toll booth). "holders" events require
   *  a Privy sign-in AND a claim record for this event. */
  app.post("/vault/:key/submit", express.json({ limit: "10mb" }), async (req, res) => {
    try {
      const e = findEvent(req.params.key);
      if (!e) return res.status(404).json({ ok: false, error: "No such event." });

      const ip = req.ip || req.socket.remoteAddress || "?";
      if (rateLimited(ip)) {
        return res.status(429).json({ ok: false, error: "That's a lot of memories at once — try again in a little while." });
      }
      const pending = vaultStore.listByEvent(req.params.key, { publishedOnly: false })
        .filter((x) => x.status === "pending").length;
      if (pending >= PENDING_CAP_PER_EVENT) {
        return res.status(429).json({ ok: false, error: "The curation queue for this event is full for now." });
      }

      const b = req.body || {};
      let submitter = { name: b.name || "", email: b.email || "", verified: false };

      if ((e.vaultSubmissions || "open") === "holders") {
        if (!privyLib.config) return res.status(403).json({ ok: false, error: "Submissions for this event need sign-in, which isn't available right now." });
        const token = String(b.privyToken || "");
        if (!token) return res.status(401).json({ ok: false, error: "Sign in to add a memory to this vault." });
        const who = await privyLib.walletFromToken(token); // throws on bad token
        const held = claims.listByOwner({ email: who.email, address: who.address })
          .some((t) => t.eventKey === req.params.key);
        if (!held) return res.status(403).json({ ok: false, error: "This vault accepts memories from its keepsake holders — we couldn't find one on your account." });
        submitter = { name: b.name || "", email: who.email || "", verified: true };
      }

      // Same checkpoint as inscriptions — words headed for the curator should
      // already be clean, and links/contact-info aren't memories. Letters are
      // multi-line, so their body is checked line by line (checkText treats a
      // newline as an inscription violation, which doesn't apply here).
      for (const field of [b.title, b.credit, b.name]) {
        const mod = moderation.checkText(field);
        if (!mod.ok) return res.status(400).json({ ok: false, error: mod.reason });
      }
      for (const line of String(b.text || "").split(/\r?\n/)) {
        const mod = moderation.checkText(line);
        if (!mod.ok) return res.status(400).json({ ok: false, error: mod.reason });
      }

      const entry = vaultStore.add(req.params.key, {
        type: b.type, title: b.title, text: b.text,
        // Their name becomes the credit line unless they wrote one — shortened
        // to first name + last initial (privacy default; full surnames never
        // publish). A deliberate credit they typed is normalized the same way.
        credit: require("./names").keepsakeName(b.credit || b.name),
        imageData: b.imageData, publish: false, submitter,
      });
      res.json({ ok: true, pending: true, id: entry.id });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  /** Stored vault media (photos). Names are unguessable and format-checked. */
  app.get("/vault-media/:name", (req, res) => {
    const p = vaultStore.mediaPath(req.params.name);
    if (!p) return res.status(404).send("Not found");
    res.sendFile(p, { maxAge: "7d" });
  });

  // --- Concierge curation ----------------------------------------------------

  app.get("/admin/vault/:key/entries", checkPassword, (req, res) => {
    const e = findEvent(req.params.key);
    if (!e) return res.status(404).json({ error: "No such event." });
    res.json({
      name: e.name, date: e.date,
      visibility: e.vaultVisibility || "private",
      bannerUrl: e.bannerUrl || "",
      // Behind checkPassword already; the curator needs it to build the
      // guest link while the vault is still private.
      vaultToken: e.vaultToken || events.ensureVaultToken(req.params.key) || "",
      entries: vaultStore.listByEvent(req.params.key, { publishedOnly: false }),
    });
  });

  /** Add a photo or letter. Concierge path publishes immediately — the admin
   *  IS the curator. Raised body limit for the base64 photo payload. */
  app.post("/admin/vault/:key/add", express.json({ limit: "10mb" }), checkPassword, (req, res) => {
    try {
      const e = findEvent(req.params.key);
      if (!e) return res.status(404).json({ ok: false, error: "No such event." });
      const b = req.body || {};
      const entry = vaultStore.add(req.params.key, {
        type: b.type, title: b.title, text: b.text, credit: b.credit,
        imageData: b.imageData, publish: true,
      });
      res.json({ ok: true, id: entry.id, type: entry.type });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  /** Open or close the plaque. The interior is untouched by this: holders
   *  still sign in, and a non-holder still sees nothing but the plaque. */
  /** The header poster. setBanner only ever stored a URL, which is no use to
   *  someone holding a JPEG, so an upload is saved beside the vault photos
   *  on the persistent disk and the banner points at it. Pass url:null or
   *  imageData:null to take it down. */
  app.post("/admin/vault/:key/banner", express.json({ limit: "10mb" }), checkPassword, (req, res) => {
    try {
      const e = findEvent(req.params.key);
      if (!e) return res.status(404).json({ ok: false, error: "No such event." });
      const b = req.body || {};
      let url = null;
      if (b.imageData) url = "/vault-media/" + vaultStore.saveMedia(b.imageData);
      else if (b.url) url = String(b.url);
      const saved = events.setBanner(req.params.key, url);
      console.log(saved ? "\u2713 banner set for " + req.params.key : "\u2713 banner cleared for " + req.params.key);
      res.json({ ok: true, bannerUrl: saved });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post("/admin/vault/:key/visibility", express.json(), checkPassword, (req, res) => {
    const e = findEvent(req.params.key);
    if (!e) return res.status(404).json({ ok: false, error: "No such event." });
    const want = String((req.body && req.body.visibility) || "");
    const set = events.setVaultVisibility(req.params.key, want);
    if (!set) return res.status(400).json({ ok: false, error: "Pick private, unlisted or public." });
    console.log("\u2713 vault " + req.params.key + " is now " + set);
    res.json({ ok: true, visibility: set });
  });

  app.post("/admin/vault/publish", express.json(), checkPassword, (req, res) => {
    const e = vaultStore.publish((req.body || {}).id);
    if (!e) return res.status(404).json({ ok: false, error: "No such entry." });
    res.json({ ok: true, id: e.id });
  });

  app.post("/admin/vault/remove", express.json(), checkPassword, (req, res) => {
    const removed = vaultStore.remove((req.body || {}).id);
    if (!removed) return res.status(404).json({ ok: false, error: "No such entry." });
    res.json({ ok: true });
  });

  /** The curation console — client-gated like the code sheet. */
  app.get("/admin/vault/:key", (req, res) => {
    res.type("html").send(consolePage(req.params.key));
  });
}

// ---------------------------------------------------------------------------
// The public vault page — the wallpaper test applies here too.
// ---------------------------------------------------------------------------

function vaultPage(e, entries, { vaultKey, privy, gated } = {}) {
  const photos = entries.filter((x) => x.type === "photo");
  const letters = entries.filter((x) => x.type === "letter");
  const sponsors = Array.isArray(e.sponsors) ? e.sponsors.filter((s) => s && s.name) : [];
  const holdersOnly = (e.vaultSubmissions || "open") === "holders";
  const canSubmit = !holdersOnly || !!privy; // holders-only needs Privy to verify

  // No cover photograph up top any more. Cropping whichever picture
  // happened to be first into a header band made the header a row of
  // people's midsections. The hero uses the event's banner or nothing.

  const photoCards = photos.map((p) => `
      <figure class="ph">
        <img src="/vault-media/${esc(p.media)}" alt="${esc(p.title || e.name)}" loading="lazy">
        ${p.title || p.credit ? `<figcaption>${esc(p.title)}${p.title && p.credit ? " — " : ""}${p.credit ? `<span>${esc(p.credit)}</span>` : ""}</figcaption>` : ""}
      </figure>`).join("");

  const letterCards = letters.map((l) => `
      <blockquote class="letter">
        ${l.title ? `<div class="letter__title">${esc(l.title)}</div>` : ""}
        <p>${esc(l.text).replace(/\n{2,}/g, "</p><p>").replace(/\n/g, "<br>")}</p>
        ${l.credit ? `<cite>— ${esc(l.credit)}</cite>` : ""}
      </blockquote>`).join("");

  const sponsorRows = sponsors.map((s) => `
      <div class="sp"><span class="sp__lead">${esc(s.leadIn || "With thanks to")}</span><span class="sp__name">${esc(s.name)}</span></div>`).join("");

  const empty = !photos.length && !letters.length;

  return `<!doctype html>
<html lang="en"><head>${head("The Vault — " + e.name)}
<meta name="theme-color" content="#081619">
${gated ? `<meta name="robots" content="noindex, nofollow">` : ""}
<style>
  *{box-sizing:border-box}
  body{background:var(--ink-deep,#081619)}
  .vnav{padding:16px 20px;position:sticky;top:0;z-index:5;
    background:linear-gradient(rgba(8,22,25,.95),rgba(8,22,25,.75));backdrop-filter:blur(8px)}
  .vnav a{color:rgba(241,233,221,.7);text-decoration:none;font-size:.9rem}
  /* Wider than the old 760 so three columns of photographs have room. Prose
     is re-narrowed below — a gallery wants width, a paragraph wants a measure. */
  .vault{max-width:1040px;margin:0 auto;padding:26px 22px 90px}

  /* THE COVER. A memory vault whose first impression is a headline is arguing
     against itself. Full-bleed photograph, darkened enough that the name sits
     on it cleanly, with the page's own ink bleeding back in at the bottom so
     the image doesn't end on a hard line. */
  .vhero{position:relative;isolation:isolate;padding:clamp(64px,16vw,150px) 22px clamp(40px,8vw,74px);
    text-align:center;overflow:hidden;border-bottom:1px solid var(--line)}
  .vhero--img::before{content:"";position:absolute;inset:0;z-index:-2;
    background-image:var(--cover);background-size:cover;background-position:center}
  .vhero--img::after{content:"";position:absolute;inset:0;z-index:-1;
    background:linear-gradient(rgba(8,22,25,.58),rgba(8,22,25,.80) 55%,var(--ink-deep,#081619))}
  /* Artwork mode: a poster already carries the event's name, so the page
     does not print it again, and nothing is laid over the image. The date
     line stays live underneath, because baked-in type that size is
     unreadable on a phone. */
  /* The poster keeps to the same column as the photographs below it.
     Run full-bleed it was wider than everything else on the page and
     swamped the night it was meant to introduce. 996px is .vault's
     1040px less its 22px gutters, so the edges line up exactly. */
  .vhero--banner{padding:clamp(20px,3vw,30px) 22px clamp(18px,3.5vw,28px)}
  .vbanner{display:block;width:100%;max-width:996px;height:auto;margin:0 auto;
    border-radius:10px;box-shadow:0 26px 60px -30px rgba(0,0,0,.85)}
  .vhero--banner .hero__tag{margin-top:clamp(16px,3vw,24px);margin-bottom:8px}
  .hero__tag{font-family:'IBM Plex Mono',monospace;font-size:.72rem;letter-spacing:.26em;
    text-transform:uppercase;color:var(--gold);margin-bottom:16px}
  .hero__name{font-family:'Fraunces',serif;font-weight:600;font-size:clamp(2rem,6vw,3.4rem);
    line-height:1.06;margin-bottom:10px;text-shadow:0 2px 30px rgba(0,0,0,.55)}
  .hero__meta{font-family:'IBM Plex Mono',monospace;font-size:.82rem;color:var(--sage);
    text-shadow:0 1px 16px rgba(0,0,0,.6)}
  /* Prose keeps a readable measure even though the frame grew. */
  .story,.letter,.empty p{max-width:64ch;margin-left:auto;margin-right:auto}
  .sect{margin-top:44px}
  .sect__label{font-family:'IBM Plex Mono',monospace;font-size:.72rem;letter-spacing:.2em;
    text-transform:uppercase;color:var(--gold);margin-bottom:18px}
  .story{font-family:'Fraunces',serif;font-style:italic;font-size:1.22rem;line-height:1.65;color:rgba(241,233,221,.85)}
  /* Three columns, not two. At the old width every photo was enormous: you
     scrolled a long way to see four pictures. Three lets the varied heights
     read as a collage rather than a stack of slabs. */
  .gallery{columns:3;column-gap:12px}
  @media (max-width:900px){.gallery{columns:2}}
  @media (max-width:560px){.gallery{columns:1}}
  .sect__count{font-family:'IBM Plex Mono',monospace;font-size:.72rem;letter-spacing:.14em;
    text-transform:uppercase;color:rgba(241,233,221,.4);margin-left:10px}
  .ph{break-inside:avoid;margin:0 0 14px;border-radius:12px;overflow:hidden;border:1px solid var(--line);
    background:rgba(241,233,221,.02);box-shadow:0 18px 40px -26px rgba(0,0,0,.8)}
  .ph img{display:block;width:100%;height:auto}
  .ph figcaption{padding:10px 13px;font-size:.82rem;color:rgba(241,233,221,.75);font-family:'Fraunces',serif}
  .ph figcaption span{color:var(--sage);font-family:'IBM Plex Mono',monospace;font-size:.72rem}
  .letter{margin:0 0 18px;border:1px solid var(--line);border-left:3px solid var(--gold);border-radius:10px;
    padding:22px 24px;background:rgba(241,233,221,.03)}
  .letter__title{font-family:'IBM Plex Mono',monospace;font-size:.72rem;letter-spacing:.16em;
    text-transform:uppercase;color:var(--gold-bright);margin-bottom:10px}
  .letter p{font-family:'Fraunces',serif;font-style:italic;font-size:1.08rem;line-height:1.7;
    color:rgba(241,233,221,.88);margin:0 0 10px}
  .letter cite{font-style:normal;font-family:'IBM Plex Mono',monospace;font-size:.78rem;color:var(--sage)}
  .sp{display:flex;align-items:baseline;justify-content:space-between;gap:16px;
    padding:13px 4px;border-bottom:1px solid var(--line)}
  .sp__lead{font-family:'IBM Plex Mono',monospace;font-size:.72rem;letter-spacing:.14em;
    text-transform:uppercase;color:var(--sage)}
  .sp__name{font-family:'Fraunces',serif;font-size:1.12rem;color:var(--gold-bright)}
  .empty{border:1px dashed var(--line);border-radius:16px;padding:44px 26px;text-align:center;
    background:rgba(241,233,221,.02);margin-top:44px}
  .empty h2{font-family:'Fraunces',serif;font-weight:600;font-size:1.2rem;margin-bottom:12px}
  .empty p{color:rgba(241,233,221,.6);line-height:1.6;font-size:.98rem}
  .vfoot{text-align:center;margin-top:60px;font-family:'IBM Plex Mono',monospace;font-size:.68rem;
    letter-spacing:.24em;text-transform:uppercase;color:rgba(241,233,221,.35)}
  .ph img{cursor:zoom-in}
  .lb{position:fixed;inset:0;z-index:60;display:none;flex-direction:column;align-items:center;
    justify-content:center;padding:26px;background:rgba(8,22,25,.95);backdrop-filter:blur(6px);cursor:zoom-out}
  .lb.on{display:flex}
  .lb img{max-width:94vw;max-height:80vh;border-radius:10px;box-shadow:0 40px 90px -30px rgba(0,0,0,.9)}
  .lb__cap{margin-top:16px;font-family:'Fraunces',serif;font-size:1rem;color:rgba(241,233,221,.85);text-align:center}
  .lb__cap span{font-family:'IBM Plex Mono',monospace;font-size:.74rem;color:var(--sage)}
  .lb__hint{margin-top:8px;font-family:'IBM Plex Mono',monospace;font-size:.64rem;letter-spacing:.18em;
    text-transform:uppercase;color:rgba(241,233,221,.35)}
  /* Arrows turn the lightbox from "zoom this one" into "look through the night". */
  .lb__nav{position:absolute;top:50%;transform:translateY(-50%);background:rgba(8,22,25,.55);
    border:1px solid var(--line);color:var(--parchment);width:46px;height:46px;border-radius:50%;
    font-size:1.4rem;line-height:1;cursor:pointer;display:flex;align-items:center;justify-content:center}
  .lb__nav:hover{background:rgba(201,162,39,.22);border-color:var(--gold)}
  .lb__nav--prev{left:16px} .lb__nav--next{right:16px}
  .lb__count{position:absolute;top:18px;right:20px;font-family:'IBM Plex Mono',monospace;
    font-size:.72rem;letter-spacing:.16em;color:rgba(241,233,221,.6)}
  @media (max-width:560px){ .lb__nav{width:40px;height:40px} .lb__nav--prev{left:6px} .lb__nav--next{right:6px} }
  .add{margin-top:52px;border:1px dashed var(--line);border-radius:16px;padding:26px;text-align:center}
  .add__open{background:transparent;border:1px solid var(--gold);color:var(--gold-bright);border-radius:8px;
    padding:12px 22px;font-family:'IBM Plex Mono',monospace;font-size:.82rem;letter-spacing:.08em;cursor:pointer}
  .add__open:hover{background:rgba(201,162,39,.1)}
  .add__note{margin-top:10px;font-size:.8rem;color:rgba(241,233,221,.45)}
  .add form,.add .step{text-align:left;max-width:440px;margin:16px auto 0}
  .add label{display:block;font-size:.74rem;letter-spacing:.06em;color:var(--sage);margin:12px 0 6px;text-transform:uppercase;font-family:'IBM Plex Mono',monospace}
  .add input[type=text],.add input[type=email],.add textarea{width:100%;background:rgba(241,233,221,.05);
    border:1px solid var(--line);color:var(--parchment);padding:11px 13px;border-radius:6px;font-size:.95rem}
  .add textarea{min-height:100px;resize:vertical}
  .add input[type=file]{margin-top:4px;color:var(--sage);width:100%}
  /* The control a browser draws for a file input is a small grey button
     that guests look straight past. The dashed panel is the tap target;
     the real input is tucked away behind it. */
  .picker{display:block;border:1.5px dashed var(--line);border-radius:12px;padding:22px 16px;
    text-align:center;cursor:pointer;background:var(--field);margin-top:4px;
    text-transform:none;letter-spacing:0;font-family:inherit;font-size:inherit;
    transition:border-color .15s,background .15s}
  .picker:hover,.picker:focus-within{border-color:var(--gold);background:rgba(201,162,39,.07)}
  .picker__big{font-size:1.05rem;color:var(--gold-bright);margin-bottom:5px}
  .picker__hint{font-size:.8rem;color:rgba(241,233,221,.55);line-height:1.5}
  .add input[type=file].tucked{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none}
  .pcount{font-size:.82rem;color:var(--sage);margin-top:9px;line-height:1.5;text-align:center}
  .again{background:transparent;border:1px solid var(--gold);color:var(--gold-bright);
    border-radius:8px;padding:11px 18px;cursor:pointer;font-size:.95rem;margin-top:14px;width:100%}
  .again:hover{background:rgba(201,162,39,.1)}
  .add .msg.ok{color:var(--sage)}
  .add .tabs{display:flex;gap:8px;max-width:440px;margin:16px auto 0}
  .add .tabs button{flex:1;padding:9px;border-radius:6px;border:1px solid var(--line);background:transparent;color:var(--parchment);cursor:pointer;font-size:.86rem}
  .add .tabs button.on{background:var(--gold);color:var(--ink-deep);border-color:var(--gold);font-weight:600}
  .add .send{width:100%;margin-top:16px;background:var(--gold);color:var(--ink-deep);border:0;border-radius:6px;padding:12px;font-weight:600;font-size:.95rem;cursor:pointer}
  .add .send:disabled{opacity:.6;cursor:wait}
  .add .msg{min-height:1.3em;margin-top:10px;font-size:.88rem;text-align:center}
  .add .msg.err{color:#E38A8A}
  .add .msg.ok{color:var(--sage)}
</style></head>
<body>
  <nav class="vnav"><a href="/wallet">← Your keepsakes</a></nav>

  <header class="vhero${e.bannerUrl ? " vhero--banner" : ""}">
    ${e.bannerUrl ? `<img class="vbanner" src="${esc(e.bannerUrl)}" alt="${esc(e.name)}">` : ""}
    <div class="hero__tag">The Memory Vault</div>
    ${e.bannerUrl ? "" : `<div class="hero__name">${esc(e.name)}</div>`}
    <div class="hero__meta">${e.venue ? esc(e.venue) : ""}${e.venue && e.date ? " · " : ""}${e.date ? formatDate(e.date) : ""}</div>
  </header>

  <main class="vault">
    ${e.blurb ? `<section class="sect"><div class="sect__label">The Story</div><div class="story">${esc(e.blurb)}</div></section>` : ""}

    ${photos.length ? `<section class="sect"><div class="sect__label">From the night itself<span class="sect__count">${photos.length} ${photos.length === 1 ? "photograph" : "photographs"}</span></div><div class="gallery">${photoCards}</div></section>` : ""}

    ${letters.length ? `<section class="sect"><div class="sect__label">Letters &amp; memories</div>${letterCards}</section>` : ""}

    ${sponsors.length ? `<section class="sect"><div class="sect__label">The patrons of this night</div>${sponsorRows}</section>` : ""}

    ${empty ? `<div class="empty"><h2>Forever, from the night itself.</h2><p>Photos and memories from this event will live here — permanently, tied to your ticket. The story is still being written.</p></div>` : ""}

    ${canSubmit ? `
    <div class="add" id="add">
      <div id="add-cta">
        <button class="add__open" onclick="openAdd()">+ Add your memory</button>
        <div class="add__note">${holdersOnly
          ? "This vault accepts memories from its keepsake holders — you'll sign in with the email you claimed with."
          : "Were you there? Share a photo or a few words — the curator adds it to the story."}</div>
      </div>

      ${holdersOnly ? `
      <div class="step" id="add-auth" style="display:none">
        <label>Your email (the one you claimed with)</label>
        <input type="email" id="a-email" autocomplete="email" placeholder="you@email.com">
        <button class="send" id="a-send" onclick="authSend()">Send my code</button>
        <div id="a-otp-wrap" style="display:none">
          <label>6-digit code</label>
          <input type="text" id="a-otp" inputmode="numeric" maxlength="6" autocomplete="one-time-code">
          <button class="send" id="a-verify" onclick="authVerify()">Verify</button>
        </div>
        <div class="msg" id="a-msg"></div>
      </div>` : ""}

      <div class="step" id="add-form" style="display:none">
        <div class="tabs">
          <button id="t-photo" class="on" onclick="setKind('photo')">A photo</button>
          <button id="t-letter" onclick="setKind('letter')">A few words</button>
        </div>
        <div id="k-photo">
          <label class="picker" for="s-file">
            <div class="picker__big">&#128247; Choose your photos</div>
            <div class="picker__hint">Tap here to pick from your phone.<br>You can choose as many as you like at once.</div>
          </label>
          <input type="file" class="tucked" id="s-file" accept="image/*" multiple onchange="countPhotos()">
          <div class="pcount" id="s-count"></div>
          <div id="s-cap-wrap">
            <label>Caption (optional)</label>
            <input type="text" id="s-title" maxlength="80" placeholder="Cousins, reunited">
          </div>
        </div>
        <div id="k-letter" style="display:none">
          <label>Your words</label>
          <textarea id="s-text" maxlength="4000" placeholder="What I'll remember about that night…"></textarea>
        </div>
        <label>Your name (optional — for the credit)</label>
        <input type="text" id="s-name" maxlength="60" placeholder="Aunt May">
        ${holdersOnly ? "" : `<label>Your email (optional)</label><input type="email" id="s-email" maxlength="120" placeholder="you@email.com">`}
        <div style="font-size:.76rem;color:rgba(241,233,221,.5);line-height:1.5;margin:10px 0 4px">
          By sharing, you confirm you have the right to share this photo or note, and that anyone
          pictured is okay appearing in this event's vault. The curator reviews everything before
          it's published.
        </div>
        <button class="send" id="s-send" onclick="submitMemory()">Send to the curator</button>
        <div class="msg" id="s-msg"></div>
        <div id="again-wrap"></div>
      </div>
    </div>` : ""}

    <div class="vfoot">Every ticket has a story</div>
  </main>

  <div class="lb" id="lb">
    <div class="lb__count" id="lb-count"></div>
    <button class="lb__nav lb__nav--prev" id="lb-prev" aria-label="Previous photograph">&#8249;</button>
    <button class="lb__nav lb__nav--next" id="lb-next" aria-label="Next photograph">&#8250;</button>
    <img id="lb-img" alt="">
    <div class="lb__cap" id="lb-cap"></div>
    <div class="lb__hint">Arrow keys or swipe &middot; Esc to close</div>
  </div>
  <script>
    (function(){
      var lb = document.getElementById('lb'),
          lbImg = document.getElementById('lb-img'),
          lbCap = document.getElementById('lb-cap'),
          lbCount = document.getElementById('lb-count');
      var figs = Array.prototype.slice.call(document.querySelectorAll('.ph'));
      if (!figs.length) return;
      var at = 0;

      function show(i){
        // Wrap around: reaching the end of the night returns you to its start,
        // which is friendlier than a dead arrow.
        at = (i + figs.length) % figs.length;
        var fig = figs[at], img = fig.querySelector('img');
        lbImg.src = img.src;
        lbImg.alt = img.alt || '';
        var cap = fig.querySelector('figcaption');
        lbCap.innerHTML = cap ? cap.innerHTML : '';
        lbCount.textContent = (at + 1) + ' / ' + figs.length;
      }
      function open(i){ show(i); lb.classList.add('on'); }
      function close(){ lb.classList.remove('on'); }

      figs.forEach(function(fig, i){
        var img = fig.querySelector('img');
        if (img) img.addEventListener('click', function(){ open(i); });
      });

      // Clicking the backdrop closes; clicking the photo or an arrow must not.
      lb.addEventListener('click', function(ev){
        if (ev.target === lb || ev.target === lbCap) close();
      });
      document.getElementById('lb-prev').addEventListener('click', function(){ show(at - 1); });
      document.getElementById('lb-next').addEventListener('click', function(){ show(at + 1); });

      document.addEventListener('keydown', function(ev){
        if (!lb.classList.contains('on')) return;
        if (ev.key === 'Escape') close();
        else if (ev.key === 'ArrowLeft') show(at - 1);
        else if (ev.key === 'ArrowRight') show(at + 1);
      });

      // Swipe, because most of these will be read on a phone.
      var x0 = null;
      lb.addEventListener('touchstart', function(ev){ x0 = ev.touches[0].clientX; }, { passive: true });
      lb.addEventListener('touchend', function(ev){
        if (x0 === null) return;
        var dx = ev.changedTouches[0].clientX - x0;
        if (Math.abs(dx) > 40) show(dx < 0 ? at + 1 : at - 1);
        x0 = null;
      }, { passive: true });
    })();
  </script>
  ${canSubmit && holdersOnly ? `<script src="/privy.js"></script>` : ""}
  ${canSubmit ? `
  <script>
    var VKEY = ${JSON.stringify(vaultKey || e.key || "")};
    var HOLDERS = ${holdersOnly ? "true" : "false"};
    var PRIVY_CFG = ${holdersOnly && privy ? JSON.stringify(privy) : "null"};
    var KIND = 'photo', privy = null, privyToken = null;

    function openAdd(){
      document.getElementById('add-cta').style.display = 'none';
      if (HOLDERS && !privyToken) {
        document.getElementById('add-auth').style.display = 'block';
        bootPrivy();
      } else {
        document.getElementById('add-form').style.display = 'block';
      }
    }
    function setKind(k){
      KIND = k;
      document.getElementById('t-photo').className = k === 'photo' ? 'on' : '';
      document.getElementById('t-letter').className = k === 'letter' ? 'on' : '';
      document.getElementById('k-photo').style.display = k === 'photo' ? 'block' : 'none';
      document.getElementById('k-letter').style.display = k === 'letter' ? 'block' : 'none';
    }

    async function bootPrivy(){
      if (privy || !PRIVY_CFG) return;
      try {
        privy = new TickPrivy.Privy({ appId: PRIVY_CFG.appId, clientId: PRIVY_CFG.clientId, storage: new TickPrivy.LocalStorage() });
        if (privy.initialize) await privy.initialize();
        var f = document.createElement('iframe');
        f.src = await Promise.resolve(privy.embeddedWallet.getURL());
        f.style.display = 'none';
        document.body.appendChild(f);
        privy.setMessagePoster(f.contentWindow);
        window.addEventListener('message', function(ev){ try { privy.embeddedWallet.onMessage(ev.data); } catch(_){} });
        // Live session? Skip the code dance.
        try {
          var u = await privy.user.get();
          if (u && (u.user || u.id)) { privyToken = await privy.getAccessToken(); showForm(); }
        } catch(_){}
      } catch (err) {
        document.getElementById('a-msg').className = 'msg err';
        document.getElementById('a-msg').textContent = 'Could not start sign-in. Refresh and try again.';
      }
    }
    function showForm(){
      var a = document.getElementById('add-auth'); if (a) a.style.display = 'none';
      document.getElementById('add-form').style.display = 'block';
    }
    async function authSend(){
      var m = document.getElementById('a-msg'); m.className = 'msg'; m.textContent = '';
      var email = document.getElementById('a-email').value.trim();
      if (!email || email.indexOf('@') < 1) { m.className = 'msg err'; m.textContent = 'Enter a valid email.'; return; }
      var btn = document.getElementById('a-send'); btn.disabled = true; btn.textContent = 'Sending…';
      try {
        await privy.auth.email.sendCode(email);
        document.getElementById('a-otp-wrap').style.display = 'block';
        m.textContent = 'Code sent — check your email.';
      } catch (err) { m.className = 'msg err'; m.textContent = 'Could not send the code.'; }
      btn.disabled = false; btn.textContent = 'Send my code';
    }
    async function authVerify(){
      var m = document.getElementById('a-msg'); m.className = 'msg'; m.textContent = '';
      var email = document.getElementById('a-email').value.trim();
      var otp = document.getElementById('a-otp').value.trim();
      var btn = document.getElementById('a-verify'); btn.disabled = true; btn.textContent = 'Verifying…';
      try {
        await privy.auth.email.loginWithCode(email, otp);
        privyToken = await privy.getAccessToken();
        showForm();
      } catch (err) { m.className = 'msg err'; m.textContent = 'That code did not verify.'; }
      btn.disabled = false; btn.textContent = 'Verify';
    }

    /* A phone photo runs 3-8MB. The server caps at 8MB, so the biggest ones
       were refused outright, and on hotel wifi even a 5MB upload takes long
       enough that a guest assumes it broke. Shrink before sending: 2000px is
       far past anything the gallery shows. */
    function shrinkPhoto(file){
      return new Promise(function(resolve, reject){
        var url = URL.createObjectURL(file);
        var img = new Image();
        img.onload = function(){
          URL.revokeObjectURL(url);
          var max = 2000, w = img.naturalWidth, h = img.naturalHeight;
          if (!w || !h) { reject(new Error('came through empty')); return; }
          var scale = Math.min(1, max / Math.max(w, h));
          var c = document.createElement('canvas');
          c.width = Math.round(w * scale); c.height = Math.round(h * scale);
          c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
          try { resolve(c.toDataURL('image/jpeg', 0.85)); }
          catch (e) { reject(new Error('could not be read')); }
        };
        img.onerror = function(){ URL.revokeObjectURL(url); reject(new Error('is not a picture this phone can open')); };
        img.src = url;
      });
    }
    function countPhotos(){
      var n = (document.getElementById('s-file').files || []).length;
      document.getElementById('s-count').textContent =
        n === 0 ? '' : (n === 1 ? 'One photo ready to send.' : n + ' photos ready to send.');
      var cap = document.getElementById('s-cap-wrap');
      if (cap) cap.style.display = n > 1 ? 'none' : 'block';
    }
    /* Nobody should have to reload the page to add a second memory. */
    function addAnother(){
      var t = document.getElementById('s-title'); if (t) t.value = '';
      var ta = document.getElementById('s-text'); if (ta) ta.value = '';
      document.getElementById('s-file').value = '';
      countPhotos();
      var m = document.getElementById('s-msg'); m.className = 'msg'; m.textContent = '';
      document.getElementById('again-wrap').innerHTML = '';
      document.getElementById('add-form').style.display = 'block';
    }
    function offerAnother(label){
      document.getElementById('again-wrap').innerHTML =
        '<button class="again" onclick="addAnother()">+ ' + label + '</button>';
    }
    function submitMemory(){
      var m = document.getElementById('s-msg'); m.className = 'msg'; m.textContent = '';
      var btn = document.getElementById('s-send');
      var body = { type: KIND, name: document.getElementById('s-name').value };
      var emailEl = document.getElementById('s-email');
      if (emailEl) body.email = emailEl.value;
      if (HOLDERS) body.privyToken = privyToken;
      function send(){
        btn.disabled = true; btn.textContent = 'Sending…';
        fetch('/vault/' + encodeURIComponent(VKEY) + '/submit', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
        }).then(function(r){ return r.json(); }).then(function(d){
          btn.disabled = false; btn.textContent = 'Send to the curator';
          if (d.ok) {
            m.className = 'msg ok';
            m.textContent = 'Sent ' + String.fromCharCode(10003) + '  Your words are with the curator. They appear here once approved.';
            var ta = document.getElementById('s-text'); if (ta) ta.value = '';
            offerAnother('Add something else');
          } else { m.className = 'msg err'; m.textContent = d.error || 'Could not send.'; }
        }).catch(function(){ btn.disabled = false; btn.textContent = 'Send to the curator'; m.className = 'msg err'; m.textContent = 'Could not reach the server.'; });
      }
      if (KIND === 'photo') {
        var files = Array.prototype.slice.call(document.getElementById('s-file').files || []);
        if (!files.length) { m.className = 'msg err'; m.textContent = 'Choose a photo first.'; return; }
        var only = files.length === 1 ? document.getElementById('s-title').value : '';
        var sent = 0, failed = [];
        btn.disabled = true;
        (function next(n){
          if (n >= files.length) {
            btn.disabled = false; btn.textContent = 'Send to the curator';
            if (failed.length) { m.className = 'msg err'; m.textContent = failed.join(' '); }
            else { m.className = 'msg ok'; m.textContent = 'Sent ' + String.fromCharCode(10003) + '  ' +
              (sent === 1 ? 'Your photo is' : sent + ' photos are') + ' with the curator. They appear here once approved.'; }
            document.getElementById('s-file').value = '';
            var t = document.getElementById('s-title'); if (t) t.value = '';
            countPhotos();
            offerAnother('Add more photos');
            return;
          }
          btn.textContent = files.length > 1 ? ('Sending ' + (n + 1) + ' of ' + files.length + '...') : 'Sending...';
          shrinkPhoto(files[n]).then(function(dataUrl){
            var one = {}; for (var k in body) one[k] = body[k];
            one.imageData = dataUrl; one.title = only;
            return fetch('/vault/' + encodeURIComponent(VKEY) + '/submit', {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(one)
            }).then(function(r){ return r.json(); });
          }).then(function(d){
            if (d && d.ok) sent++; else failed.push(files[n].name + ': ' + ((d && d.error) || 'did not send.'));
            next(n + 1);
          }).catch(function(err){
            failed.push(files[n].name + ' ' + ((err && err.message) || 'did not send.'));
            next(n + 1);
          });
        })(0);
      } else {
        body.text = document.getElementById('s-text').value;
        if (!body.text.trim()) { m.className = 'msg err'; m.textContent = 'A memory needs some words.'; return; }
        send();
      }
    }
  </script>` : ""}
</body></html>`;
}

/** A 404 that confirms nothing: private plaques without the token look
 *  exactly like addresses where nothing ever existed. */
function nothingHerePage() {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ticklore</title><meta name="robots" content="noindex, nofollow">
<style>body{background:#081619;color:rgba(241,233,221,.55);font-family:system-ui,sans-serif;min-height:100vh;
display:flex;align-items:center;justify-content:center}</style></head>
<body><div>There's nothing at this address.</div></body></html>`;
}

/** THE PLAQUE — the Event Page. Name, date, venue, sponsor credits: the
 *  outside of the building, in every visibility state. The interior (photos,
 *  faces, memories) is NEVER here — holders sign in (or are remembered) and
 *  the interior replaces the page in place. Open-submission events also get a
 *  "leave a memory at the door" form; entries land pending for the curator. */
function plaquePage(e, { vaultKey, privy } = {}) {
  const isPublic = e.vaultVisibility === "public";
  const sponsors = Array.isArray(e.sponsors) ? e.sponsors.filter((s) => s && s.name) : [];
  const openSubmit = (e.vaultSubmissions || "open") === "open";
  // Head discipline (§6): full, descriptive head ONLY for public plaques —
  // link previews are a leak vector for everything else.
  const title = isPublic ? `${e.name} — Ticklore` : "The Vault — Ticklore";
  const desc = isPublic
    ? `<meta name="description" content="The permanent record of ${esc(e.name)}${e.date ? ", " + esc(formatDate(e.date)) : ""}.">`
    : "";
  const sponsorRows = sponsors.length ? `
    <div class="plq-sect">
      <div class="plq-label">The patrons of this night</div>
      ${sponsors.map((s) => `<div class="sp"><span class="sp__lead">${esc(s.leadIn || "With thanks to")}</span><span class="sp__name">${esc(s.name)}</span></div>`).join("")}
    </div>` : "";

  return `<!doctype html>
<html lang="en"><head>${head(title)}
${desc}
<meta name="theme-color" content="#081619">
${isPublic ? "" : `<meta name="robots" content="noindex, nofollow">`}
<style>
  *{box-sizing:border-box}
  /* The plaque is the outside of the building. It should feel like arriving
     somewhere, not like filling in a form. The depth comes from two warm
     washes rather than a picture, because the interior's photographs are
     never shown out here — that is the whole point of the plaque. */
  body{background:var(--ink-deep,#081619);min-height:100vh;margin:0;
    display:flex;align-items:center;justify-content:center;padding:34px 20px;
    background-image:
      radial-gradient(118% 78% at 50% -12%, rgba(201,162,39,.17), transparent 60%),
      radial-gradient(90% 58% at 50% 116%, rgba(127,179,166,.09), transparent 68%);
    background-attachment:fixed}
  .box{max-width:476px;width:100%;text-align:center}
  /* A hairline of gold, a breath of parchment, a deep shadow: a plate mounted
     on a wall, rather than a panel floating in the dark. */
  .plate{border:1px solid rgba(201,162,39,.30);border-radius:3px;padding:36px 28px 32px;
    background:linear-gradient(180deg,rgba(241,233,221,.05),rgba(241,233,221,.014));
    box-shadow:0 32px 72px -30px rgba(0,0,0,.9), inset 0 1px 0 rgba(241,233,221,.07)}
  .banner{width:100%;aspect-ratio:16/7;object-fit:cover;border-radius:2px;margin:-6px 0 24px;
    filter:saturate(.82) brightness(.74);
    -webkit-mask-image:linear-gradient(180deg,#000 58%,transparent);
            mask-image:linear-gradient(180deg,#000 58%,transparent)}
  .seal{width:44px;height:44px;margin:0 auto 16px;border:1px solid rgba(201,162,39,.45);
    border-radius:50%;display:flex;align-items:center;justify-content:center;
    font-family:'Fraunces',serif;font-size:1rem;color:var(--gold-bright)}
  .tag{font-family:'IBM Plex Mono',monospace;font-size:.66rem;letter-spacing:.3em;
    text-transform:uppercase;color:var(--gold);margin-bottom:13px}
  h1{font-family:'Fraunces',serif;font-weight:600;font-size:2.1rem;line-height:1.08;
    margin:0 0 10px;text-wrap:balance}
  .meta{font-family:'IBM Plex Mono',monospace;font-size:.75rem;letter-spacing:.06em;
    color:var(--sage);margin-bottom:22px}
  .rule{display:flex;align-items:center;gap:13px;margin:0 0 20px;color:rgba(201,162,39,.38)}
  .rule::before,.rule::after{content:"";flex:1;height:1px;background:currentColor}
  .rule span{font-size:.68rem;line-height:1}
  .lockline{font-family:'Fraunces',serif;font-style:italic;color:rgba(241,233,221,.84);
    font-size:1.08rem;line-height:1.5;margin-bottom:9px}
  .sublock{color:rgba(241,233,221,.52);font-size:.85rem;line-height:1.65;margin-bottom:24px}
  input{width:100%;background:rgba(241,233,221,.05);border:1px solid var(--line);color:var(--parchment);
    padding:13px 15px;border-radius:5px;font-size:1rem;text-align:center;margin-bottom:11px}
  input:focus{outline:0;border-color:rgba(201,162,39,.55);background:rgba(241,233,221,.07)}
  button{width:100%;background:var(--gold);color:var(--ink-deep);border:0;border-radius:5px;
    padding:14px;font-weight:600;font-size:1rem;cursor:pointer}
  button:hover{background:var(--gold-bright)}
  button:disabled{opacity:.6;cursor:wait}
  .err{color:#E38A8A;font-size:.9rem;min-height:1.2em;margin-top:10px}
  .hint{color:rgba(241,233,221,.5);font-size:.83rem;margin-top:15px;line-height:1.6}
  .plq-sect{margin:28px 0 4px;text-align:left;border-top:1px solid var(--line);padding-top:20px}
  .plq-label{font-family:'IBM Plex Mono',monospace;font-size:.66rem;letter-spacing:.2em;
    text-transform:uppercase;color:var(--gold);margin-bottom:12px;text-align:center}
  .sp{display:flex;align-items:baseline;justify-content:space-between;gap:14px;padding:10px 2px;border-bottom:1px solid var(--line)}
  .sp:last-child{border-bottom:0}
  .sp__lead{font-family:'IBM Plex Mono',monospace;font-size:.66rem;letter-spacing:.12em;text-transform:uppercase;color:var(--sage)}
  .sp__name{font-family:'Fraunces',serif;font-size:1.05rem;color:var(--gold-bright)}
  .door-form{display:none;text-align:left;margin-top:14px}
  .door-form.on{display:block}
  .door-form label{display:block;font-size:.7rem;letter-spacing:.06em;text-transform:uppercase;color:var(--sage);margin:10px 0 5px}
  .door-form textarea{width:100%;min-height:90px;background:rgba(241,233,221,.05);border:1px solid var(--line);color:var(--parchment);padding:10px;border-radius:5px;font-size:.94rem;resize:vertical}
  .door-form input[type=text],.door-form input[type=email]{text-align:left}
  .ghostbtn{width:100%;background:transparent;border:1px dashed var(--line);color:var(--gold-bright);border-radius:5px;padding:11px;font-size:.87rem;cursor:pointer;margin-top:24px}
  .ghostbtn:hover{background:rgba(241,233,221,.03);border-style:solid}
  .msg{min-height:1.2em;font-size:.88rem;margin-top:8px}
  .msg.ok{color:var(--sage)} .msg.err{color:#E38A8A}
  .footseal{margin-top:22px;font-family:'IBM Plex Mono',monospace;font-size:.6rem;
    letter-spacing:.26em;text-transform:uppercase;color:rgba(241,233,221,.26)}
</style></head>
<body><div class="box"><div class="plate">
  ${e.bannerUrl ? `<img class="banner" src="${esc(e.bannerUrl)}" alt="">` : ""}
  <div class="seal">&#10022;</div>
  <div class="tag">The Memory Vault</div>
  <h1>${esc(e.name)}</h1>
  <div class="meta">${e.venue ? esc(e.venue) : ""}${e.venue && e.date ? " · " : ""}${e.date ? formatDate(e.date) : ""}</div>
  <div class="rule"><span>&#10022;</span></div>
  <div class="lockline">Photographs, letters, and the night as it was.</div>
  <div class="sublock">Kept for the people who were there. Open it with the email that holds your keepsake.</div>
  ${privy ? `
  <div id="step-email">
    <input id="email" type="email" placeholder="you@email.com" autocomplete="email">
    <button id="send" onclick="sendCode()">Sign in to open</button>
  </div>
  <div id="step-code" style="display:none">
    <input id="otp" type="text" inputmode="numeric" placeholder="6-digit code" autocomplete="one-time-code" maxlength="6">
    <button id="verify" onclick="verifyAndOpen()">Open the vault</button>
  </div>
  <div class="err" id="err"></div>
  <div class="hint" id="hint">Use the email that holds your keepsake. Nothing here is public.</div>
  <script src="/privy.js"></script>
  <script>
    var KEY = ${JSON.stringify(vaultKey)};
    var PRIVY_CFG = ${JSON.stringify(privy)};
    var privy = null, booted = false, bootErr = null;

    (async function boot(){
      try {
        privy = new TickPrivy.Privy({ appId: PRIVY_CFG.appId, clientId: PRIVY_CFG.clientId, storage: new TickPrivy.LocalStorage() });
        if (privy.initialize) await privy.initialize();
        var f = document.createElement('iframe');
        f.src = await Promise.resolve(privy.embeddedWallet.getURL());
        f.style.display = 'none';
        document.body.appendChild(f);
        privy.setMessagePoster(f.contentWindow);
        window.addEventListener('message', function(ev){ try { privy.embeddedWallet.onMessage(ev.data); } catch(_){} });
        booted = true;
        // A remembered session opens the door without ceremony.
        try {
          var u = await privy.user.get();
          if (u && (u.user || u.id)) { openVault(); }
        } catch(_){}
      } catch (er) { bootErr = er; }
    })();

    async function sendCode(){
      var err = document.getElementById('err'); err.textContent = '';
      var email = document.getElementById('email').value.trim();
      if (!email || email.indexOf('@') < 1) { err.textContent = 'Enter a valid email.'; return; }
      if (!booted) { err.textContent = bootErr ? 'Could not start sign-in. Refresh and try again.' : 'One moment…'; return; }
      var btn = document.getElementById('send');
      btn.disabled = true; btn.textContent = 'Sending…';
      try {
        await privy.auth.email.sendCode(email);
        document.getElementById('step-email').style.display = 'none';
        document.getElementById('step-code').style.display = 'block';
        document.getElementById('hint').textContent = 'We emailed a 6-digit code to ' + email + '.';
        document.getElementById('otp').focus();
      } catch (er) {
        btn.disabled = false; btn.textContent = 'Sign in to open';
        err.textContent = 'Could not send the code — check the address and try again.';
      }
    }

    async function verifyAndOpen(){
      var err = document.getElementById('err'); err.textContent = '';
      var email = document.getElementById('email').value.trim();
      var otp = document.getElementById('otp').value.trim();
      if (otp.length < 6) { err.textContent = 'Enter the 6-digit code from your email.'; return; }
      var btn = document.getElementById('verify');
      btn.disabled = true; btn.textContent = 'Opening…';
      try {
        await privy.auth.email.loginWithCode(email, otp);
        await openVault();
        btn.disabled = false; btn.textContent = 'Open the vault';
      } catch (er) {
        btn.disabled = false; btn.textContent = 'Open the vault';
        err.textContent = 'That code did not verify — check it and try again.';
      }
    }

    async function openVault(){
      var err = document.getElementById('err');
      try {
        var token = await privy.getAccessToken();
        var r = await fetch('/vault/' + encodeURIComponent(KEY) + '/view', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ privyToken: token })
        });
        var d = await r.json();
        if (d.ok && d.html) {
          document.open(); document.write(d.html); document.close();
        } else if (err) {
          err.textContent = d.error || 'Could not open the vault.';
        }
      } catch (er) { if (err) err.textContent = 'Could not reach the server.'; }
    }
    document.getElementById('otp').addEventListener('keydown', function(ev){ if (ev.key === 'Enter') verifyAndOpen(); });
    document.getElementById('email').addEventListener('keydown', function(ev){ if (ev.key === 'Enter') sendCode(); });
  </script>` : `
  <div class="hint">Sign-in isn't available right now — check back soon.</div>`}
  ${sponsorRows}
  ${openSubmit ? `
  <button class="ghostbtn" id="door-open" onclick="document.getElementById('door-form').classList.add('on');this.style.display='none'">Leave a memory at the door &rarr;</button>
  <div class="door-form" id="door-form">
    <label>A photo</label>
    <input type="file" id="d-file" accept="image/*">
    <label>Or a few words</label>
    <textarea id="d-text" maxlength="4000" placeholder="What I'll remember about that night…"></textarea>
    <label>Your name (optional)</label>
    <input type="text" id="d-name" maxlength="60" placeholder="Aunt May">
    <div class="hint" style="text-align:left">By sharing, you confirm you have the right to share this photo
    or note, and that anyone pictured is okay appearing in this event's vault. The curator reviews
    everything before it's published — nothing appears immediately.</div>
    <button id="d-go" style="margin-top:12px" onclick="doorSubmit()">Send to the curator</button>
    <div class="msg" id="d-msg"></div>
  </div>
  <script>
    function doorSubmit(){
      var msg = document.getElementById('d-msg'); msg.className = 'msg'; msg.textContent = '';
      var btn = document.getElementById('d-go');
      var f = document.getElementById('d-file').files[0];
      var text = document.getElementById('d-text').value.trim();
      var name = document.getElementById('d-name').value.trim();
      if (!f && !text) { msg.className = 'msg err'; msg.textContent = 'Add a photo or a few words first.'; return; }
      if (f && f.size > 8 * 1024 * 1024) { msg.className = 'msg err'; msg.textContent = 'Photos are capped at 8 MB for now.'; return; }
      function send(payload){
        btn.disabled = true; btn.textContent = 'Sending…';
        fetch('/vault/' + encodeURIComponent(${JSON.stringify(vaultKey)}) + '/submit', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
        }).then(function(r){ return r.json(); }).then(function(d){
          btn.disabled = false; btn.textContent = 'Send to the curator';
          if (d.ok) {
            msg.className = 'msg ok'; msg.textContent = 'Sent \\u2713 — it appears once the curator approves it.';
            document.getElementById('d-file').value = ''; document.getElementById('d-text').value = '';
          } else { msg.className = 'msg err'; msg.textContent = d.error || 'Could not send.'; }
        }).catch(function(){ btn.disabled = false; btn.textContent = 'Send to the curator'; msg.className = 'msg err'; msg.textContent = 'Could not reach the server.'; });
      }
      if (f) {
        var reader = new FileReader();
        reader.onload = function(){ send({ type: 'photo', imageData: reader.result, title: text.slice(0, 80), name: name }); };
        reader.readAsDataURL(f);
      } else {
        send({ type: 'letter', text: text, name: name });
      }
    }
  </script>` : ""}
  <div class="footseal">Ticklore</div>
</div></div></body></html>`;
}

// ---------------------------------------------------------------------------
// The curation console (concierge-only).
// ---------------------------------------------------------------------------

function consolePage(key) {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Vault curation — Ticklore</title>
<style>
  :root{--ink:#0E262B;--ink-deep:#081619;--parchment:#F1E9DD;--gold:#C9A227;--gold-bright:#E3C25E;
    --sage:#7FB3A6;--line:rgba(241,233,221,.14);--field:rgba(241,233,221,.05)}
  *{margin:0;padding:0;box-sizing:border-box}
  body{background:var(--ink);color:var(--parchment);font-family:system-ui,'Segoe UI',sans-serif;line-height:1.5}
  .gate{position:fixed;inset:0;background:var(--ink-deep);z-index:50;display:flex;align-items:center;justify-content:center;padding:24px}
  .gate.hidden{display:none}
  .gate__box{max-width:360px;width:100%;text-align:center}
  .gate input{width:100%;padding:12px;border-radius:6px;border:1px solid var(--line);background:var(--field);
    color:var(--parchment);margin:14px 0 10px;text-align:center;font-size:1rem}
  .gate button{width:100%;padding:12px;border:0;border-radius:6px;background:var(--gold);color:var(--ink-deep);font-weight:600;cursor:pointer}
  .gate .err{color:#E38A8A;font-size:.85rem;min-height:1.2em;margin-top:8px}
  .wrap{max-width:640px;margin:0 auto;padding:28px 20px 80px}
  h1{font-family:Georgia,serif;font-size:1.4rem;margin-bottom:4px}
  .sub{color:var(--sage);font-size:.85rem;margin-bottom:24px;font-family:ui-monospace,monospace}
  .sub a{color:var(--gold-bright)}
  .tabs{display:flex;gap:8px;margin-bottom:16px}
  .tabs button{flex:1;padding:10px;border-radius:6px;border:1px solid var(--line);background:transparent;
    color:var(--parchment);cursor:pointer;font-size:.9rem}
  .tabs button.on{background:var(--gold);color:var(--ink-deep);border-color:var(--gold);font-weight:600}
  label{display:block;font-size:.78rem;letter-spacing:.05em;color:var(--sage);margin:14px 0 6px;text-transform:uppercase}
  input[type=text],textarea{width:100%;background:var(--field);border:1px solid var(--line);color:var(--parchment);
    padding:11px 13px;border-radius:6px;font-size:.96rem}
  textarea{min-height:110px;resize:vertical}
  input[type=file]{margin-top:4px;color:var(--sage)}
  .fcount{font-size:.76rem;color:var(--sage);margin-top:7px;line-height:1.5}
  .go{width:100%;margin-top:18px;background:var(--gold);color:var(--ink-deep);border:0;border-radius:6px;
    padding:13px;font-weight:600;font-size:.98rem;cursor:pointer}
  .go:disabled{opacity:.6;cursor:wait}
  .msg{min-height:1.3em;margin-top:10px;font-size:.9rem}
  .msg.err{color:#E38A8A}
  .msg.ok{color:var(--sage)}
  .bnow{margin-bottom:10px}
  .bnow img{display:block;width:100%;max-width:420px;border-radius:6px;border:1px solid var(--line)}
  .vis{border:1px solid var(--line);border-radius:8px;padding:14px 15px;margin-bottom:20px;background:var(--field)}
  .vis__label{font-size:.72rem;letter-spacing:.12em;text-transform:uppercase;color:var(--gold);margin-bottom:10px}
  .vis select{width:100%;background:var(--ink-deep);border:1px solid var(--line);color:var(--parchment);
    padding:10px;border-radius:6px;font-size:.9rem}
  .vis .go{margin-top:10px;padding:10px}
  .vis__link{margin-top:12px;font-size:.74rem;color:var(--sage);line-height:1.6}
  .vis__link code{display:block;word-break:break-all;color:var(--gold-bright);font-size:.72rem;margin:4px 0 8px}
  .vis__link button{background:transparent;border:1px solid var(--line);color:var(--parchment);
    border-radius:5px;padding:6px 12px;font-size:.78rem;cursor:pointer;width:auto}
  .entries{margin-top:34px;border-top:1px solid var(--line);padding-top:20px}
  .entry{display:flex;align-items:center;gap:12px;padding:10px 12px;border:1px solid var(--line);
    border-radius:8px;margin-bottom:10px;background:var(--field)}
  .entry img{width:52px;height:52px;object-fit:cover;border-radius:6px}
  .entry__main{flex:1;min-width:0}
  .entry__t{font-size:.92rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .entry__m{font-size:.72rem;color:var(--sage);font-family:ui-monospace,monospace}
  .entry button{background:transparent;border:1px solid rgba(227,138,138,.4);color:#E38A8A;border-radius:6px;
    padding:6px 11px;font-size:.8rem;cursor:pointer}
</style></head>
<body>
<div class="gate" id="gate"><div class="gate__box">
  <div>Enter the admin password to curate this vault.</div>
  <input id="pw" type="password" placeholder="Admin password" autofocus>
  <button onclick="unlock()">Open curation</button>
  <div class="err" id="gerr"></div>
</div></div>

<div class="wrap" id="main" style="display:none">
  <h1 id="title">Vault curation</h1>
  <div class="sub" id="sub"></div>

  <div class="vis">
    <div class="vis__label">Who can reach this vault</div>
    <select id="f-vis">
      <option value="private">Private &mdash; only the long secret link opens it</option>
      <option value="unlisted">Unlisted &mdash; the plain link opens it, never in search</option>
      <option value="public">Public &mdash; the plain link opens it, search engines may list it</option>
    </select>
    <button class="go" onclick="saveVis()">Save</button>
    <div class="msg" id="vis-msg"></div>
    <div class="vis__link">The link to give your guests
      <code id="vis-url">&mdash;</code>
      <button onclick="copyUrl()">Copy link</button></div>
  </div>

  <div class="vis">
    <div class="vis__label">The header across the top of the vault</div>
    <div class="bnow" id="b-now">&mdash;</div>
    <input type="file" id="f-banner" accept="image/*">
    <button class="go" onclick="saveBanner()">Use this image</button>
    <button onclick="clearBanner()">Remove</button>
    <div class="msg" id="b-msg"></div>
    <div class="vis__link">A poster works best at about 2400px wide and no taller
      than half its width. The vault prints the date underneath it, so artwork
      that already carries the date is fine.</div>
  </div>

  <div class="tabs">
    <button id="tab-photo" class="on" onclick="setTab('photo')">Add a photo</button>
    <button id="tab-letter" onclick="setTab('letter')">Add a letter</button>
  </div>

  <div id="pane-photo">
    <label>Photos</label>
    <input type="file" id="f-file" accept="image/*" multiple onchange="countFiles()">
    <div class="fcount" id="f-count">Pick as many as you like &mdash; they go up one after another.</div>
    <label>Caption (optional)</label>
    <input type="text" id="f-ptitle" maxlength="80" placeholder="The whole family, one frame">
    <label>Credit (optional)</label>
    <input type="text" id="f-pcredit" maxlength="60" placeholder="Photo: Aunt May">
  </div>
  <div id="pane-letter" style="display:none">
    <label>Title (optional)</label>
    <input type="text" id="f-ltitle" maxlength="80" placeholder="A note from the organizers">
    <label>The letter</label>
    <textarea id="f-ltext" maxlength="4000" placeholder="What a night it was…"></textarea>
    <label>Signed (optional)</label>
    <input type="text" id="f-lcredit" maxlength="60" placeholder="The Sullivan family">
  </div>

  <button class="go" id="go" onclick="submitEntry()">Publish to the vault</button>
  <div class="msg" id="msg"></div>

  <div class="entries">
    <div style="font-size:.8rem;letter-spacing:.1em;text-transform:uppercase;color:var(--gold);margin-bottom:12px">Published entries</div>
    <div id="list"><span style="color:var(--sage);font-size:.9rem">None yet.</span></div>
  </div>
</div>

<script>
  var KEY = ${JSON.stringify(key)};
  var PW = "", TAB = "photo";

  function unlock(){
    PW = document.getElementById('pw').value;
    fetch('/admin/vault/' + encodeURIComponent(KEY) + '/entries', { headers: { 'x-admin-password': PW } })
      .then(function(r){ if (!r.ok) throw 0; return r.json(); })
      .then(function(d){
        document.getElementById('gate').classList.add('hidden');
        document.getElementById('main').style.display = 'block';
        document.getElementById('title').textContent = 'Vault — ' + d.name;
        // Link to the page a guest would actually reach: while the vault is
        // private the bare path serves the deliberate 404, so carry the token.
        document.getElementById('sub').innerHTML = 'Curating the memory vault · <a href="' +
          guestUrl(d.visibility || 'private', d.vaultToken || '') +
          '" target="_blank">view the page your guests see &rarr;</a>';
        renderList(d.entries);
        // unlock() renders the list itself, so without this the visibility
        // control and the guest link stayed blank until something was published.
        paintVis(d); paintBanner(d);
        countFiles();
      })
      .catch(function(){ document.getElementById('gerr').textContent = 'Wrong password (or event not found).'; });
  }
  document.getElementById('pw').addEventListener('keydown', function(e){ if (e.key === 'Enter') unlock(); });

  function setTab(t){
    TAB = t;
    document.getElementById('tab-photo').className = t === 'photo' ? 'on' : '';
    document.getElementById('tab-letter').className = t === 'letter' ? 'on' : '';
    document.getElementById('pane-photo').style.display = t === 'photo' ? 'block' : 'none';
    document.getElementById('pane-letter').style.display = t === 'letter' ? 'block' : 'none';
  }

  function esc(s){ return String(s==null?'':s).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }

  function renderList(entries){
    var list = document.getElementById('list');
    if (!entries.length) { list.innerHTML = '<span style="color:var(--sage);font-size:.9rem">None yet.</span>'; return; }
    var pending = entries.filter(function(e){ return e.status === 'pending'; }).length;
    document.getElementById('title').textContent = document.getElementById('title').textContent.replace(/ · \\d+ awaiting$/, '') + (pending ? ' · ' + pending + ' awaiting' : '');
    list.innerHTML = entries.map(function(e){
      var thumb = e.type === 'photo' && e.media ? '<img src="/vault-media/' + esc(e.media) + '">' : '';
      var t = e.type === 'photo' ? (e.title || 'Photo') : (e.title || (e.text || '').slice(0, 40) + '…');
      var who = e.submitter && (e.submitter.name || e.submitter.email)
        ? ' · from ' + esc(e.submitter.name || e.submitter.email) + (e.submitter.verified ? ' \\u2713holder' : '')
        : '';
      var pub = e.status === 'pending'
        ? '<button style="border-color:rgba(201,162,39,.6);color:var(--gold-bright)" onclick="publishEntry(this)">Publish</button>'
        : '';
      return '<div class="entry" data-id="' + esc(e.id) + '"' + (e.status === 'pending' ? ' style="border-color:rgba(201,162,39,.45)"' : '') + '>' + thumb
        + '<div class="entry__main"><div class="entry__t">' + esc(t) + '</div>'
        + '<div class="entry__m">' + e.type + ' · ' + (e.status) + (e.credit ? ' · ' + esc(e.credit) : '') + who + '</div></div>'
        + pub
        + '<button onclick="removeEntry(this)">Remove</button></div>';
    }).join('');
  }

  function publishEntry(btn){
    var id = btn.closest('.entry').getAttribute('data-id');
    fetch('/admin/vault/publish', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-password': PW }, body: JSON.stringify({ id: id }) })
      .then(function(r){ return r.json(); }).then(function(){ refresh(); });
  }

  function refresh(){
    fetch('/admin/vault/' + encodeURIComponent(KEY) + '/entries', { headers: { 'x-admin-password': PW } })
      .then(function(r){ return r.json(); }).then(function(d){ renderList(d.entries || []); paintVis(d); paintBanner(d); });
  }

  // The guest link is only worth showing if it is the one that actually
  // opens: a private vault needs its token, an open one must not carry it.
  function guestUrl(vis, token){
    var u = location.origin + '/vault/' + encodeURIComponent(KEY);
    return (vis === 'private' && token) ? (u + '?k=' + encodeURIComponent(token)) : u;
  }
  function paintVis(d){
    var vis = d.visibility || 'private';
    document.getElementById('f-vis').value = vis;
    document.getElementById('vis-url').textContent = guestUrl(vis, d.vaultToken || '');
  }
  /** A poster is not a photograph. shrink() re-encodes to JPEG at 0.85 and
   *  caps at 2000px, which is right for a guest's snapshot and wrong for
   *  hard-edged type on black: it rings around every letter. So send the
   *  file untouched when it is already a sensible size, and re-encode only
   *  when it is genuinely too big, at a gentler quality. */
  function prepBanner(file){
    var MAX = 2400, ASIS = 4000000;
    return new Promise(function(resolve, reject){
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function(){
        var w = img.naturalWidth, h = img.naturalHeight;
        if (!w || !h) { URL.revokeObjectURL(url); reject(new Error('came through empty')); return; }
        if (Math.max(w, h) <= MAX && file.size <= ASIS) {
          var fr = new FileReader();
          fr.onload = function(){ URL.revokeObjectURL(url); resolve(fr.result); };
          fr.onerror = function(){ URL.revokeObjectURL(url); reject(new Error('could not be read')); };
          fr.readAsDataURL(file);
          return;
        }
        URL.revokeObjectURL(url);
        var scale = Math.min(1, MAX / Math.max(w, h));
        var c = document.createElement('canvas');
        c.width = Math.round(w * scale); c.height = Math.round(h * scale);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        try { resolve(c.toDataURL('image/jpeg', 0.92)); }
        catch (e) { reject(new Error('could not be converted')); }
      };
      img.onerror = function(){ URL.revokeObjectURL(url); reject(new Error('is not an image this browser can open')); };
      img.src = url;
    });
  }
  function paintBanner(d){
    var box = document.getElementById('b-now');
    if (d.bannerUrl) { box.innerHTML = ''; var im = new Image(); im.src = d.bannerUrl; im.alt = 'Current header'; box.appendChild(im); }
    else box.textContent = 'No header image yet - the vault shows the event name instead.';
  }
  function saveBanner(){
    var msg = document.getElementById('b-msg');
    var file = (document.getElementById('f-banner').files || [])[0];
    if (!file) { msg.className = 'msg err'; msg.textContent = 'Choose an image first.'; return; }
    msg.className = 'msg'; msg.textContent = 'Reading the image...';
    prepBanner(file).then(function(dataUrl){
      msg.textContent = 'Uploading...';
      return fetch('/admin/vault/' + encodeURIComponent(KEY) + '/banner', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-password': PW },
        body: JSON.stringify({ imageData: dataUrl })
      });
    }).then(function(r){ return r.json(); }).then(function(d){
      if (d.ok) { msg.className = 'msg ok'; msg.textContent = 'Header set \u2713'; document.getElementById('f-banner').value = ''; refresh(); }
      else { msg.className = 'msg err'; msg.textContent = d.error || 'Could not set the header.'; }
    }).catch(function(err){ msg.className = 'msg err'; msg.textContent = (err && err.message) || 'Could not reach the server.'; });
  }
  function clearBanner(){
    var msg = document.getElementById('b-msg'); msg.className = 'msg'; msg.textContent = 'Removing...';
    fetch('/admin/vault/' + encodeURIComponent(KEY) + '/banner', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-password': PW },
      body: JSON.stringify({ url: null })
    }).then(function(r){ return r.json(); }).then(function(d){
      if (d.ok) { msg.className = 'msg ok'; msg.textContent = 'Header removed \u2713'; refresh(); }
      else { msg.className = 'msg err'; msg.textContent = d.error || 'Could not remove it.'; }
    }).catch(function(){ msg.className = 'msg err'; msg.textContent = 'Could not reach the server.'; });
  }
  function saveVis(){
    var want = document.getElementById('f-vis').value;
    var msg = document.getElementById('vis-msg'); msg.className = 'msg'; msg.textContent = 'Saving...';
    fetch('/admin/vault/' + encodeURIComponent(KEY) + '/visibility', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-password': PW },
      body: JSON.stringify({ visibility: want })
    }).then(function(r){ return r.json(); }).then(function(d){
      if (d.ok) { msg.className = 'msg ok'; msg.textContent = 'Saved \u2713'; refresh(); }
      else { msg.className = 'msg err'; msg.textContent = d.error || 'Could not save.'; }
    }).catch(function(){ msg.className = 'msg err'; msg.textContent = 'Could not reach the server.'; });
  }
  function copyUrl(){
    var t = document.getElementById('vis-url').textContent;
    var msg = document.getElementById('vis-msg');
    navigator.clipboard.writeText(t).then(function(){
      msg.className = 'msg ok'; msg.textContent = 'Link copied \u2713';
    }).catch(function(){ msg.className = 'msg err'; msg.textContent = 'Copy failed - select it by hand.'; });
  }

  function submitEntry(){
    var msg = document.getElementById('msg'); msg.className = 'msg'; msg.textContent = '';
    var btn = document.getElementById('go');
    var body = { type: TAB };
    if (TAB === 'letter') {
      body.title = document.getElementById('f-ltitle').value;
      body.text = document.getElementById('f-ltext').value;
      body.credit = document.getElementById('f-lcredit').value;
      if (!body.text.trim()) { msg.className = 'msg err'; msg.textContent = 'A letter needs some words.'; return; }
      send(body);
    } else {
      var files = Array.prototype.slice.call(document.getElementById('f-file').files || []);
      if (!files.length) { msg.className = 'msg err'; msg.textContent = 'Choose at least one photo.'; return; }
      uploadMany(files);
    }
    function send(payload){
      btn.disabled = true; btn.textContent = 'Publishing…';
      fetch('/admin/vault/' + encodeURIComponent(KEY) + '/add', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-password': PW },
        body: JSON.stringify(payload)
      }).then(function(r){ return r.json(); }).then(function(d){
        btn.disabled = false; btn.textContent = 'Publish to the vault';
        if (d.ok) {
          msg.className = 'msg ok'; msg.textContent = 'Published \\u2713';
          ['f-file','f-ptitle','f-pcredit','f-ltitle','f-ltext','f-lcredit'].forEach(function(id){ var el = document.getElementById(id); if (el) el.value = ''; });
          refresh();
        } else { msg.className = 'msg err'; msg.textContent = d.error || 'Could not publish.'; }
      }).catch(function(){ btn.disabled = false; btn.textContent = 'Publish to the vault'; msg.className = 'msg err'; msg.textContent = 'Could not reach the server.'; });
    }
  }


  // A phone photo is 3-5 MB and the store refuses anything over 8 MB, so
  // shrink in the browser first. The longest edge goes to 2000px, which is
  // still more than any screen shows, and the file drops to a few hundred KB.
  function shrink(file){
    return new Promise(function(resolve, reject){
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function(){
        URL.revokeObjectURL(url);
        var max = 2000, w = img.naturalWidth, h = img.naturalHeight;
        if (!w || !h) { reject(new Error("came through empty")); return; }
        var scale = Math.min(1, max / Math.max(w, h));
        var c = document.createElement("canvas");
        c.width = Math.round(w * scale); c.height = Math.round(h * scale);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        try { resolve(c.toDataURL("image/jpeg", 0.85)); }
        catch (e) { reject(new Error("could not be converted")); }
      };
      img.onerror = function(){
        URL.revokeObjectURL(url);
        reject(new Error("is not an image this browser can open"));
      };
      img.src = url;
    });
  }

  // One request per photo. A 40-photo batch in a single body would blow the
  // limit, and a single unreadable file would take the whole batch with it;
  // this way a bad one is named and the rest still land.
  function uploadMany(files){
    var btn = document.getElementById("go");
    var msg = document.getElementById("msg");
    var tick = String.fromCharCode(10003);
    var credit = document.getElementById("f-pcredit").value;
    // A caption describes one picture; across a batch it would be wrong on
    // all but one. Captions for a batch are added afterwards, one at a time.
    var title = files.length === 1 ? document.getElementById("f-ptitle").value : "";
    var done = 0, failed = [];
    btn.disabled = true;
    (function next(n){
      if (n >= files.length) {
        btn.disabled = false; btn.textContent = "Publish to the vault";
        if (failed.length) {
          msg.className = "msg err";
          msg.textContent = done + " published, " + failed.length + " skipped - " + failed.join("; ");
        } else {
          msg.className = "msg ok";
          msg.textContent = done + (done === 1 ? " photo published " : " photos published ") + tick;
        }
        ["f-file","f-ptitle","f-pcredit"].forEach(function(id){
          var el = document.getElementById(id); if (el) el.value = "";
        });
        countFiles(); refresh();
        return;
      }
      var file = files[n];
      btn.textContent = "Publishing " + (n + 1) + " of " + files.length + "...";
      msg.className = "msg"; msg.textContent = file.name;
      shrink(file).then(function(dataUrl){
        return fetch("/admin/vault/" + encodeURIComponent(KEY) + "/add", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-admin-password": PW },
          body: JSON.stringify({ type: "photo", imageData: dataUrl, title: title, credit: credit })
        }).then(function(r){ return r.json(); }).then(function(d){
          if (d.ok) { done++; } else { failed.push(file.name + " (" + (d.error || "refused") + ")"); }
        });
      }).catch(function(e){
        failed.push(file.name + " (" + (e && e.message ? e.message : "failed") + ")");
      }).then(function(){ next(n + 1); });
    })(0);
  }

  function countFiles(){
    var el = document.getElementById("f-file");
    var n = (el && el.files) ? el.files.length : 0;
    var c = document.getElementById("f-count");
    if (c) {
      c.textContent = n === 0 ? "Pick as many as you like - they go up one after another."
        : n === 1 ? "1 photo ready." : n + " photos ready.";
    }
    var t = document.getElementById("f-ptitle");
    if (t) {
      t.disabled = n > 1;
      t.placeholder = n > 1 ? "Add captions afterwards, one photo at a time"
                            : "The whole family, one frame";
    }
  }

  function removeEntry(btn){
    var id = btn.closest('.entry').getAttribute('data-id');
    if (!confirm('Remove this entry from the vault?')) return;
    fetch('/admin/vault/remove', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-password': PW }, body: JSON.stringify({ id: id }) })
      .then(function(r){ return r.json(); }).then(function(){ refresh(); });
  }
</script>
</body></html>`;
}

module.exports = { mountVault, vaultPage };
