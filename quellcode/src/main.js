// Schuhkarton Steuer – Oberfläche und Ablauf
import {
  VERSION, CONFIG_FILE, JOURNAL_FILE, BELEGE_FOLDER, KI_MODELLE, KI_STANDARD, VERBINDUNGEN_FILE, REDIRECT_URI,
  KATEGORIEN_AUSGABE, KATEGORIEN_EINNAHME, EIGENBELEG_GRUENDE,
  KM_PAUSCHALE_CENT, HOMEOFFICE_TAG_CENT, HOMEOFFICE_MAX_CENT,
  GWG_GRENZE_BRUTTO_CENT, KU_GRENZE_VORJAHR_CENT, KU_GRENZE_LAUFEND_CENT, VORLAGEN_FILE, FAHRT_ERSTATTUNG_STANDARD_CENT, LOESCHPROTOKOLL_FILE,
  NUR_REISE_KATEGORIEN,
} from "./config.js";
import { aufteilen, migriereKategorien, euer, ergebnis, gesellschafterUebersicht, faelligePerioden, zahlJahr, fahrtenUebersicht, verpflegungTage } from "./euer.js";
import * as G from "./graph.js";
import {
  esc, safeUrl, heute, uuid, euro, betragText, parseBetrag, datumDE, dateiname,
  compressImage, bilderZuPdf, eigenbelegPdf, journalExcel, kiAuslesen, kiTest, euerPdf,
} from "./util.js";

// ---------------------------------------------------------------------------
// Zustand
// ---------------------------------------------------------------------------
const ls = {
  get: (k, d) => { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (_) { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) {} },
};

const S = {
  account: null,
  view: "erfassen",
  betriebe: ls.get("sk_betriebe", []),
  active: ls.get("sk_active", null),
  data: {},            // key -> { config, journal, etag }
  jahr: String(new Date().getFullYear()),
  filter: { monat: "", art: "", person: "", q: "", storno: false },
  draft: null,
  queue: [],
  browser: null,
};

const app = document.getElementById("app");
const modalEl = document.getElementById("modal");
const toastEl = document.getElementById("toast");
const busyEl = document.getElementById("busy");

const aktiv = () => S.betriebe.find((b) => b.key === S.active) || null;
const aktivData = () => (aktiv() ? S.data[aktiv().key] : null);
const ichBin = () => (S.account && (S.account.name || S.account.username)) || "unbekannt";
const istGbR = () => aktivData() && aktivData().config.typ === "gbr";

// Personen über Namen zuordnen (voller Name oder gleicher Vorname)
const normName = (n) => String(n || "").trim().toLowerCase();
const gleichePerson = (a, b) => !!normName(a) && !!normName(b) && (normName(a) === normName(b) || normName(a).split(/\s+/)[0] === normName(b).split(/\s+/)[0]);
// Gesellschafterin, die zum angemeldeten Microsoft-Konto passt (sonst die erste)
function meinePerson(cfg) {
  const namen = ((cfg && cfg.gesellschafter) || []).map((g) => g.name).filter(Boolean);
  const ich = (S.account && S.account.name) || "";
  return namen.find((n) => gleichePerson(n, ich)) || namen[0] || "";
}
const fahrtSatz = (cfg) => (cfg && Number.isFinite(cfg.fahrtErstattungCent) ? cfg.fahrtErstattungCent : FAHRT_ERSTATTUNG_STANDARD_CENT);

function speichereBetriebe() {
  ls.set("sk_betriebe", S.betriebe);
  ls.set("sk_active", S.active);
}

// --- Rollen ------------------------------------------------------------------
const meineMail = () => ((S.account && S.account.username) || "").toLowerCase();
// Ohne festgelegte Admins (ältere Betriebsdaten) dürfen alle verwalten, bis Admins eingetragen sind
const istAdmin = (cfg) => !!cfg && (!Array.isArray(cfg.admins) || !cfg.admins.length || cfg.admins.map((x) => x.toLowerCase()).includes(meineMail()));
const cfgVon = (b) => (S.data[b.key] ? S.data[b.key].config : null);

// --- Verbindungen geräteübergreifend im persönlichen App-Ordner -----------------
const verbindungsDaten = () =>
  S.betriebe.map(({ driveId, itemId, ordnerName, name, kurz, typ }) => ({ driveId, itemId, ordnerName, name, kurz, typ }));

async function ladeVerbindungen() {
  try {
    const r = await G.appRoot();
    const j = await G.readJson(r.driveId, r.id, VERBINDUNGEN_FILE);
    if (j.data && Array.isArray(j.data.betriebe)) {
      S.betriebe = j.data.betriebe.map((x) => {
        const lokal = S.betriebe.find((l) => l.itemId === x.itemId);
        return { ...x, key: lokal ? lokal.key : uuid() };
      });
      if (!aktiv()) S.active = S.betriebe[0] ? S.betriebe[0].key : null;
      speichereBetriebe();
    } else if (S.betriebe.length) {
      await speichereVerbindungen();
    }
  } catch (e) {
    console.warn("Verbindungen konnten nicht synchronisiert werden", e);
  }
}

async function speichereVerbindungen() {
  try {
    const r = await G.appRoot();
    await G.writeJson(r.driveId, r.id, VERBINDUNGEN_FILE, { betriebe: verbindungsDaten(), stand: new Date().toISOString() }, null);
  } catch (e) {
    console.warn("Verbindungen konnten nicht gespeichert werden", e);
  }
}

// --- Einladungslinks -----------------------------------------------------------
const b64url = (s) => btoa(unescape(encodeURIComponent(s))).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
const unb64url = (s) => decodeURIComponent(escape(atob(s.replace(/-/g, "+").replace(/_/g, "/"))));
function einladungsLink(b, shareUrl) {
  const code = b64url(JSON.stringify({ d: b.driveId, i: b.itemId, n: b.name, s: shareUrl || undefined }));
  return `${REDIRECT_URI}?einladung=${code}`;
}

// Einladung streng prüfen: nur erwartete Felder und Formate (der Link kommt von außen)
const ID_MUSTER = /^[A-Za-z0-9!._-]{1,200}$/;
const FREIGABE_HOSTS = /(^|\.)(1drv\.ms|onedrive\.live\.com|live\.com|onedrive\.com|sharepoint\.com)$/i;
function pruefeEinladung(x) {
  if (!x || typeof x !== "object" || Array.isArray(x)) throw new Error("ungültig");
  const inv = { d: x.d, i: x.i, n: x.n, s: x.s };
  if (typeof inv.d !== "string" || !ID_MUSTER.test(inv.d)) throw new Error("ungültig");
  if (typeof inv.i !== "string" || !ID_MUSTER.test(inv.i)) throw new Error("ungültig");
  if (typeof inv.n !== "string" || !inv.n.trim() || inv.n.length > 120) throw new Error("ungültig");
  // Freigabelink nur übernehmen, wenn er eindeutig zu OneDrive gehört; sonst ohne ihn weiter
  if (inv.s !== undefined) {
    try {
      const u = new URL(String(inv.s));
      inv.s = u.protocol === "https:" && FREIGABE_HOSTS.test(u.hostname) ? u.href : undefined;
    } catch (_) { inv.s = undefined; }
  }
  return inv;
}

// Beim Öffnen eines Einladungslinks den Code merken (überlebt die Anmeldung)
(function merkeEinladung() {
  const p = new URLSearchParams(location.search);
  const code = p.get("einladung");
  if (code && code.length <= 3000 && /^[A-Za-z0-9_-]+$/.test(code)) {
    ls.set("sk_einladung", code);
  }
  if (code) history.replaceState(null, "", location.pathname);
})();

async function einladungAnnehmen() {
  const code = ls.get("sk_einladung", null);
  if (!code) return;
  let inv;
  try { inv = pruefeEinladung(JSON.parse(unb64url(code))); } catch (_) {
    ls.set("sk_einladung", null);
    return toast("Der Einladungslink ist ungültig.", "fehler");
  }
  busy(`Verbinde „${inv.n}“ …`);
  try {
    let ziel = { driveId: inv.d, id: inv.i, name: inv.n };
    if (inv.s) {
      try { ziel = await G.resolveShareLink(inv.s); } catch (e) { console.warn(e); }
    }
    const cfg = await G.readJson(ziel.driveId, ziel.id, CONFIG_FILE);
    if (!cfg.data) throw new Error("Dieser Betrieb ist noch nicht eingerichtet. Bitte die Admin fragen.");
    let b = S.betriebe.find((x) => x.itemId === ziel.id);
    if (!b) {
      b = { key: uuid(), driveId: ziel.driveId, itemId: ziel.id, ordnerName: ziel.name, name: cfg.data.name, kurz: cfg.data.kurz, typ: cfg.data.typ };
      S.betriebe.push(b);
    }
    S.active = b.key;
    speichereBetriebe();
    await speichereVerbindungen();
    await ladeBetrieb(b, true);
    ls.set("sk_einladung", null);
    busy(null);
    closeModal();
    S.view = "erfassen";
    toast(`„${b.name}“ ist verbunden`);
    render();
  } catch (e) {
    busy(null);
    if ([401, 403, 404].includes(e.status)) zeigeEinladungHilfe(inv);
    else fehler(e);
  }
}

function zeigeEinladungHilfe(inv) {
  modal(`
    <div class="kopf"><h2>Noch kein Zugriff</h2></div>
    <p>Du wurdest für <b>„${esc(inv.n)}“</b> eingeladen, aber OneDrive hat den Zugriff noch nicht freigegeben.</p>
    <ol class="schritte">
      <li>Öffne die E-Mail von OneDrive („… hat einen Ordner mit Ihnen geteilt“) und tippe auf <b>Öffnen</b>.</li>
      <li>Melde dich dort mit demselben Microsoft-Konto an wie hier: <b>${esc(S.account.username)}</b></li>
      <li>Komm zurück und tippe auf <b>Erneut versuchen</b>.</li>
    </ol>
    <div class="aktionen">
      <button class="primary" data-act="einladung-retry">Erneut versuchen</button>
      <button class="sekundaer" data-act="einladung-abbrechen">Abbrechen</button>
    </div>`);
}

// ---------------------------------------------------------------------------
// UI-Helfer
// ---------------------------------------------------------------------------
let toastTimer = null;
function toast(msg, typ = "ok") {
  toastEl.textContent = msg;
  toastEl.className = "toast show " + typ;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastEl.className = "toast"), typ === "fehler" ? 7000 : 3500);
}
function busy(text) {
  if (text) { busyEl.querySelector("span").textContent = text; busyEl.classList.add("show"); }
  else busyEl.classList.remove("show");
}
function fehler(e) {
  console.error(e);
  busy(null);
  toast(e && e.message ? e.message : String(e), "fehler");
}
function modal(html) {
  modalEl.innerHTML = `<div class="modal-box">${html}</div>`;
  modalEl.classList.add("show");
}
function closeModal() {
  modalEl.classList.remove("show");
  modalEl.innerHTML = "";
  S.browser = null;
}
modalEl.addEventListener("click", (e) => { if (e.target === modalEl) closeModal(); });

const opt = (val, label, sel) => `<option value="${esc(val)}" ${val === sel ? "selected" : ""}>${esc(label)}</option>`;

// ---------------------------------------------------------------------------
// Daten laden/speichern
// ---------------------------------------------------------------------------
async function ladeBetrieb(b, force = false) {
  if (S.data[b.key] && !force) return S.data[b.key];
  const cfg = await G.readJson(b.driveId, b.itemId, CONFIG_FILE);
  const jr = await G.readJson(b.driveId, b.itemId, JOURNAL_FILE);
  const vl = await G.readJson(b.driveId, b.itemId, VORLAGEN_FILE).catch(() => ({ data: null, etag: null }));
  const d = {
    config: cfg.data || { name: b.name, kurz: b.kurz || b.name, typ: b.typ || "einzel", gesellschafter: [] },
    configEtag: cfg.etag,
    journal: jr.data || { version: 1, eintraege: [] },
    etag: jr.etag,
    vorlagen: (vl.data && vl.data.vorlagen) || [],
    vorlagenEtag: vl.etag,
  };
  S.data[b.key] = d;
  // Kategorien aus Version 1.1 einmalig umstellen
  if (jr.data && migriereKategorien({ eintraege: jr.data.eintraege.map((e) => ({ ...e })) })) {
    try {
      await updateJournal(b, (j) => { migriereKategorien(j); });
    } catch (e) { console.warn("Kategorien-Umstellung fehlgeschlagen", e); }
  }
  // Anzeigename lokal aktuell halten
  b.name = d.config.name; b.kurz = d.config.kurz; b.typ = d.config.typ;
  speichereBetriebe();
  return d;
}

async function updateJournal(b, mutate) {
  for (let i = 0; i < 4; i++) {
    const jr = await G.readJson(b.driveId, b.itemId, JOURNAL_FILE);
    const data = jr.data || { version: 1, eintraege: [] };
    const result = mutate(data);
    try {
      const item = await G.writeJson(b.driveId, b.itemId, JOURNAL_FILE, data, jr.etag);
      S.data[b.key].journal = data;
      S.data[b.key].etag = item && item.eTag;
      return result;
    } catch (e) {
      if (e.status === 412) continue; // gleichzeitig geändert → neu lesen
      throw e;
    }
  }
  throw new Error("Das Journal wurde gleichzeitig geändert. Bitte noch einmal speichern.");
}

async function excelSpiegeln(b) {
  try {
    const d = S.data[b.key];
    const blob = journalExcel(d.journal, d.config);
    await G.uploadFile(b.driveId, b.itemId, `Journal_${d.config.kurz}.xlsx`, blob, { overwrite: true });
  } catch (e) {
    console.warn(e);
    toast("Hinweis: Die Excel-Kopie konnte nicht aktualisiert werden (ist sie gerade geöffnet?). Das Journal ist gespeichert.", "warn");
  }
}

function naechsteBelegnr(journal, jahr) {
  let max = 0;
  for (const e of journal.eintraege) {
    if (e.belegnr && e.belegnr.startsWith(jahr + "-")) max = Math.max(max, parseInt(e.belegnr.slice(5), 10) || 0);
  }
  return `${jahr}-${String(max + 1).padStart(3, "0")}`;
}

// ---------------------------------------------------------------------------
// Rendern
// ---------------------------------------------------------------------------
function render() {
  if (!S.account) return renderLogin();
  const b = aktiv();
  app.innerHTML = `
    <header class="top">
      <div class="brand"><img src="icons/icon-192.png" alt=""><span>Schuhkarton Steuer</span></div>
      ${S.betriebe.length ? `
        <div class="seg" role="tablist">
          ${S.betriebe.map((x) => `<button data-act="betrieb" data-key="${esc(x.key)}" class="${x.key === S.active ? "on" : ""}">${esc(x.name)}</button>`).join("")}
        </div>` : ""}
    </header>
    <div id="update-hinweis" class="update-hinweis" ${neueVersion ? "" : "hidden"}><span>Neue Version ${esc(neueVersion || "")} verfügbar.</span> <button class="primary" data-act="neu-laden">Jetzt laden</button></div>
    <main id="main"></main>
    <nav class="tabs">
      ${[["erfassen", "＋", "Erfassen"], ["journal", "☰", "Journal"], ["auswertung", "▤", "Auswertung"], ["einstellungen", "⚙︎", "Einstellungen"]]
        .map(([v, i, l]) => `<button data-act="view" data-view="${v}" class="${S.view === v ? "on" : ""}"><b>${i}</b><span>${l}</span></button>`).join("")}
    </nav>`;
  const main = document.getElementById("main");
  if (!b && S.view !== "einstellungen") {
    main.innerHTML = `<section class="card leer">
      <h2>Willkommen</h2>
      <p>Verbinde zuerst einen Betriebsordner in OneDrive.</p>
      <button class="primary" data-act="view" data-view="einstellungen">Zu den Einstellungen</button></section>`;
    return;
  }
  if (S.view === "erfassen") renderErfassen(main);
  else if (S.view === "journal") renderJournal(main);
  else if (S.view === "auswertung") renderAuswertung(main);
  else renderEinstellungen(main);
}

function renderLogin() {
  app.innerHTML = `
    <section class="login">
      <img src="icons/icon-512.png" alt="" class="logo">
      <h1>Schuhkarton Steuer</h1>
      <p>Belege fotografieren, ablegen und die EÜR vorbereiten.</p>
      ${ls.get("sk_einladung", null) ? `<p class="hinweis">Du wurdest eingeladen. Melde dich mit deinem Microsoft-Konto an – der Betrieb wird danach automatisch verbunden.</p>` : ""}
      <button class="primary big" data-act="login">Mit Microsoft anmelden</button>
      <p class="klein">Tipp: Fragt Microsoft „Angemeldet bleiben?“, mit <b>Ja</b> bestätigen – dann musst du dich seltener anmelden.</p>
      <p class="klein">Die Belege bleiben in deinem OneDrive.</p>
    </section>`;
}

// ---------------------------------------------------------------------------
// Erfassen
// ---------------------------------------------------------------------------
function renderErfassen(main) {
  const d = S.draft;
  if (!d) {
    main.innerHTML = `
      <section class="card">
        <h2>Neuer Beleg</h2>
        <div class="bigbtns">
          <button data-act="foto"><b>📷</b>Beleg fotografieren</button>
          <button data-act="datei"><b>📄</b>PDF oder Bild wählen</button>
          <button data-act="ohne"><b>✍️</b>Ohne Beleg<small>Eigenbeleg, Pauschale${istGbR() ? ", Einlage/Entnahme" : ""}</small></button>
          <button data-act="reise"><b>🧳</b>Reise<small>Pkw, Ticket, Hotel, Verpflegung</small></button>
        </div>
        ${S.queue.length ? `<p class="hinweis">Noch ${S.queue.length} Datei(en) in der Warteschlange.</p>` : ""}
      </section>`;
    return;
  }
  if (d.mode === "reise") {
    main.innerHTML = `
      <section class="card">
        <div class="kopf"><h2>${d.edit ? "Reise bearbeiten" : "Reise erfassen"}</h2><button class="link" data-act="verwerfen">Verwerfen</button></div>
        ${formularReise(d)}
      </section>`;
    bindReise(main.querySelector("form"), d);
    return;
  }
  const ki = d.ki || {};
  const vorschau = d.pdfBlob
    ? `<div class="pdfname">📄 ${esc(d.pdfName)}</div>`
    : d.pages.length
      ? `<div class="thumbs">${d.pages.map((p, i) => `<div class="thumb"><img src="${p.dataUrl}" alt="Seite ${i + 1}"><button data-act="seite-weg" data-i="${i}" title="Seite entfernen">×</button></div>`).join("")}
         <button class="thumb add" data-act="foto">＋<small>Seite</small></button></div>`
      : "";
  main.innerHTML = `
    <section class="card">
      <div class="kopf">
        <h2>${d.mode === "ohne" ? "Buchung ohne Beleg" : "Beleg erfassen"}${d.queueInfo ? ` <small>(${esc(d.queueInfo)})</small>` : ""}</h2>
        <button class="link" data-act="verwerfen">Verwerfen</button>
      </div>
      ${vorschau}
      ${d.mode !== "ohne" ? kiLeiste(ki) : ""}
      ${formular(d.values || {}, { neu: true, ohne: d.mode === "ohne", unsicher: ki.unsicher || [] })}
    </section>`;
  bindFormular(main.querySelector("form"), d.values || {});
}

function kiLeiste(ki) {
  const key = ls.get("sk_apikey", "");
  if (!key) return `<p class="hinweis">Tipp: Mit einem API-Schlüssel in den Einstellungen liest die KI den Beleg automatisch aus.</p>`;
  if (ki.status === "laeuft") return `<div class="ki laeuft"><span class="spinner"></span> KI liest den Beleg …</div>`;
  if (ki.status === "ok") return `<div class="ki ok">✓ Von der KI ausgefüllt – bitte prüfen.${ki.begruendung ? `<br><small>${esc(ki.begruendung)}</small>` : ""}${ki.unsicher && ki.unsicher.length ? `<br><small>Unsicher: ${esc(ki.unsicher.join(", "))}</small>` : ""}</div>`;
  if (ki.status === "fehler") return `<div class="ki fehler">KI konnte nicht auslesen: ${esc(ki.info)} <button class="link" data-act="ki">Nochmal</button></div>`;
  return `<button class="sekundaer" data-act="ki">🔍 Mit KI auslesen</button>`;
}

// Lieferant bei Pauschalen: die Person, die die Kosten trägt
function pauschalePartner(typ, cfg, bezahltVon) {
  const person = cfg.typ === "gbr"
    ? (bezahltVon && bezahltVon !== "betrieb" ? bezahltVon : meinePerson(cfg))
    : cfg.inhaber || (S.account && S.account.name) || ichBin();
  return `${person} (${typ === "km" ? "eigener Pkw" : "Homeoffice"})`;
}

function formular(v, { neu, ohne, unsicher = [] }) {
  const cfg = aktivData().config;
  const gbr = cfg.typ === "gbr";
  const art = v.art || "ausgabe";
  const ges = (cfg.gesellschafter || []).map((g) => g.name).filter(Boolean);
  const u = (f) => (unsicher.includes(f) ? "unsicher" : "");
  const arten = [["ausgabe", "Ausgabe"], ["einnahme", "Einnahme"]];
  if (gbr) arten.push(["einlage", "Geldeinlage aufs GbR-Konto"], ["entnahme", "Entnahme / Erstattung an Gesellschafterin"]);
  return `
  <form id="f" autocomplete="off">
    <label>Art<select name="art">${arten.map(([a, l]) => opt(a, l, art)).join("")}</select></label>
    <div class="zwei">
      <label class="${u("belegdatum")}">Belegdatum<input type="date" name="belegdatum" value="${esc(v.belegdatum || heute())}" required></label>
      <label class="${u("betrag")}"><span data-lbl="betrag">Betrag (€)</span><input name="betrag" inputmode="decimal" placeholder="0,00" value="${(v.gesamtCent || v.betragCent) ? betragText(v.gesamtCent || v.betragCent) : esc(v.betrag || "")}" required></label>
    </div>
    <div data-show="anteil" class="anteil">
      <label>Betrieblicher Anteil (%)<input name="anteil" inputmode="decimal" value="${esc(v.anteilProzent ?? v.anteil ?? 100)}"></label>
      <p class="klein" data-lbl="anteil"></p>
    </div>
    <div data-show="pauschale" class="pauschale">
      <label>Pauschale berechnen<select name="pauschaleTyp">
        ${opt("", "– keine –", v.pauschaleTyp)}${opt("km", "Fahrtkosten: km × 0,30 €", v.pauschaleTyp)}${opt("ho", "Homeoffice: Tage × 6 € (max. 1.260 €/Jahr)", v.pauschaleTyp)}
      </select></label>
      <label data-show="pauschaleMenge">Anzahl (km bzw. Tage)<input name="pauschaleMenge" inputmode="decimal" value="${esc(v.pauschaleMenge || "")}"></label>
    </div>
    <label data-show="partner" class="${u("partner")}"><span data-lbl="partner">Lieferant</span><input name="partner" value="${esc(v.partner || "")}"></label>
    <label data-show="gesellschafterin">Gesellschafterin<select name="gesellschafterin">${ges.map((n) => opt(n, n, v.gesellschafterin)).join("")}${ges.length > 1 ? opt("__alle", "Aufteilen auf alle Gesellschafterinnen", v.aufteilung ? "__alle" : "") : ""}</select></label>
    <div data-show="aufteilung" class="aufteilung">
      ${ges.map((n, i) => `<label>${esc(vorname(n))} (€)<input name="auf${i}" inputmode="decimal" value="${v.aufteilung && v.aufteilung.at(i) ? betragText(v.aufteilung.at(i).cent) : ""}"></label>`).join("")}
      <p class="klein" data-lbl="aufteilung"></p>
    </div>
    <label data-show="entnahmeArt">Art der Entnahme<select name="entnahmeArt">
      ${opt("erstattung", "Erstattung vorgestreckter Ausgaben", v.entnahmeArt)}${opt("privat", "Privatentnahme", v.entnahmeArt)}${opt("gewinn", "Gewinnauszahlung", v.entnahmeArt)}
    </select></label>
    <label data-show="kategorie" class="${u("kategorie")}">Kategorie<select name="kategorie"></select></label>
    <label>Beschreibung<input name="beschreibung" value="${esc(v.beschreibung || "")}" placeholder="z. B. Jahresabo Zoom"></label>
    <p data-show="bewHinweis" class="hinweis neutral klein">Gebucht wird der volle Rechnungsbetrag. Die steuerlichen 70 % rechnet die App selbst.</p>
    <p data-show="bewNurGes" class="hinweis gruen klein">Nur Gesellschafterinnen dabei? Dann ist es keine Bewirtung, sondern privat. <button type="button" class="link" data-act="als-entnahme">Als private Entnahme aufteilen</button></p>
    <fieldset data-show="bewirtung" class="bewirtung">
      <legend>Angaben zur Bewirtung (Pflicht)</legend>
      <label>Anlass<input name="bewAnlass" value="${esc(v.bewAnlass || "")}" placeholder="z. B. Projektbesprechung Kooperation"></label>
      <label>Teilnehmende<input name="bewTeilnehmende" value="${esc(v.bewTeilnehmende || "")}" placeholder="Namen, inkl. dir selbst"></label>
      <label>Ort<input name="bewOrt" value="${esc(v.bewOrt || "")}" placeholder="Restaurant, Stadt"></label>
    </fieldset>
    <label data-show="rechnungsnr" class="${u("rechnungsnr")}">Rechnungs-Nr. (optional)<input name="rechnungsnr" value="${esc(v.rechnungsnr || "")}"></label>
    <div class="zwei" data-show="status">
      <label>Status<select name="status">${opt("bezahlt", "bezahlt", v.status || "bezahlt")}${opt("offen", "noch offen", v.status)}</select></label>
      <label data-show="zahlungsdatum" class="${u("zahlungsdatum")}">Zahlungsdatum<input type="date" name="zahlungsdatum" value="${esc(v.zahlungsdatum || v.belegdatum || heute())}"></label>
    </div>
    <label data-show="bezahltVon">Bezahlt von<select name="bezahltVon">
      ${opt("betrieb", "GbR-Konto", v.bezahltVon || "betrieb")}${ges.map((n) => opt(n, `${n} privat`, v.bezahltVon)).join("")}
    </select></label>
    <label data-show="behandlung">Behandlung<select name="behandlung">
      ${opt("einlage", "Einlage (Standard)", v.behandlung || "einlage")}${opt("erstattung", "Wird vom GbR-Konto erstattet", v.behandlung)}${opt("sonderbetriebsausgabe", "Sonderbetriebsausgabe (trägt sie allein)", v.behandlung)}
    </select></label>
    <p data-show="hoHinweis" class="hinweis neutral">Die Homeoffice-Pauschale gehört zur Gesellschafterin, in deren Wohnung gearbeitet wurde: „Bezahlt von: … privat“ und „Sonderbetriebsausgabe“ wählen. Als GbR-Ausgabe würde sie auf beide verteilt.</p>
    <label data-show="eigenbeleg">Grund für Eigenbeleg<select name="eigenbelegGrund">${EIGENBELEG_GRUENDE.map((g) => opt(g, g, v.eigenbelegGrund)).join("")}</select></label>
    <input type="hidden" name="ohne" value="${ohne ? "1" : ""}">
    <div class="aktionen">
      <button type="submit" class="primary big">${neu ? "Speichern" : "Änderungen speichern"}</button>
    </div>
  </form>`;
}

// Aufteilung einer Privatentnahme: Felder je Gesellschafterin, vorbelegt nach Anteilen, Summe prüfen
function aufteilungAnzeigen(form, cfg) {
  const ges = (cfg.gesellschafter || []).filter((g) => g.name);
  const total = parseBetrag(form.betrag.value);
  const felder = ges.map((_, i) => form.elements[`auf${i}`]);
  const leer = felder.every((f) => !f.value);
  const neuerBetrag = form.dataset.aufTotal !== String(total) && felder.every((f) => !f.value || f.dataset.auto === "1");
  form.dataset.aufTotal = String(total);
  if (total > 0 && (leer || neuerBetrag)) {
    aufteilen(total, ges).forEach((c, i) => { felder.at(i).value = betragText(c); felder.at(i).dataset.auto = "1"; });
  }
  const summe = felder.reduce((a, f) => a + (parseBetrag(f.value) || 0), 0);
  form.querySelector('[data-lbl="aufteilung"]').textContent = total > 0
    ? (summe === total ? "Summe stimmt." : `Summe ${euro(summe)} – Rechnung ${euro(total)}: Differenz ${euro(total - summe)}.`)
    : "Erst den Gesamtbetrag eintragen.";
}

function bindFormular(form, v) {
  const cfg = aktivData().config;
  const gbr = cfg.typ === "gbr";
  const ohne = form.ohne.value === "1";
  const katSel = form.kategorie;
  let letzteArt = null;

  const update = () => {
    const art = form.art.value;
    const handel = art === "ausgabe" || art === "einnahme";
    // Kategorien zuerst füllen, damit die Anzeige (z. B. Bewirtung) schon beim Öffnen stimmt
    if (art !== letzteArt && handel) {
      const liste = art === "einnahme" ? KATEGORIEN_EINNAHME : KATEGORIEN_AUSGABE.filter((k) => !NUR_REISE_KATEGORIEN.includes(k) || k === v.kategorie);
      const sel = liste.includes(v.kategorie) ? v.kategorie : katSel.value;
      katSel.innerHTML = `<option value="">– bitte wählen –</option>` + liste.map((k) => opt(k, k, sel)).join("");
    }
    const show = {
      partner: handel,
      kategorie: handel,
      rechnungsnr: handel && !ohne,
      status: handel,
      zahlungsdatum: handel && form.status.value === "bezahlt",
      gesellschafterin: art === "einlage" || art === "entnahme",
      aufteilung: art === "entnahme" && form.gesellschafterin.value === "__alle",
      entnahmeArt: art === "entnahme",
      bewNurGes: gbr && !ohne && art === "ausgabe" && form.kategorie.value === "Bewirtung" && (cfg.gesellschafter || []).filter((g) => g.name).length > 1,
      bezahltVon: gbr && art === "ausgabe",
      behandlung: gbr && art === "ausgabe" && form.bezahltVon.value !== "betrieb",
      eigenbeleg: ohne,
      pauschale: ohne && art === "ausgabe",
      pauschaleMenge: ohne && art === "ausgabe" && form.pauschaleTyp.value !== "",
      anteil: art === "ausgabe" && !form.pauschaleTyp.value && form.kategorie.value !== "Bewirtung",
      bewHinweis: art === "ausgabe" && form.kategorie.value === "Bewirtung",
      bewirtung: art === "ausgabe" && form.kategorie.value === "Bewirtung",
      hoHinweis: gbr && art === "ausgabe" && (form.pauschaleTyp.value === "ho" || form.kategorie.value === "Homeoffice-Pauschale") &&
        !(form.bezahltVon.value !== "betrieb" && form.behandlung.value === "sonderbetriebsausgabe"),
    };
    form.querySelectorAll("[data-show]").forEach((el) => (el.style.display = show[el.dataset.show] ? "" : "none"));
    if (!show.anteil && art === "ausgabe" && form.kategorie.value === "Bewirtung") form.anteil.value = "100";
    if (show.aufteilung) aufteilungAnzeigen(form, cfg);
    const lbl = form.querySelector('[data-lbl="partner"]');
    if (lbl) lbl.textContent = art === "einnahme" ? "Kunde / Zahlende:r" : "Lieferant / Empfänger:in";
    const anteilP = parseFloat(String(form.anteil.value).replace(",", "."));
    const teil = art === "ausgabe" && anteilP > 0 && anteilP < 100;
    form.querySelector('[data-lbl="betrag"]').textContent = teil ? "Rechnungsbetrag (€)" : "Betrag (€)";
    const gesamt = parseBetrag(form.betrag.value);
    form.querySelector('[data-lbl="anteil"]').textContent = teil && gesamt > 0 ? `Gebucht wird: ${euro(Math.round((gesamt * anteilP) / 100))} (${String(anteilP).replace(".", ",")} % von ${euro(gesamt)})` : "100 % = ganze Rechnung ist betrieblich";
    letzteArt = art;
  };
  const pauschale = (geaendertFeld) => {
    const typ = form.pauschaleTyp.value;
    if (typ && geaendertFeld === "pauschaleTyp") {
      // Homeoffice liegt in der Wohnung der Gesellschafterin → in der GbR ihre Sonderbetriebsausgabe
      if (gbr && typ === "ho") {
        const ich = meinePerson(cfg);
        if (form.bezahltVon.value === "betrieb" && ich) form.bezahltVon.value = ich;
        form.behandlung.value = "sonderbetriebsausgabe";
      }
      // Lieferant automatisch (überschreibbar), solange nicht selbst eingetragen
      if (!form.partner.value.trim() || form.dataset.partnerAuto === "1") {
        form.partner.value = pauschalePartner(typ, cfg, form.bezahltVon.value);
        form.dataset.partnerAuto = "1";
      }
    }
    const n = parseFloat(String(form.pauschaleMenge.value).replace(",", ".")) || 0;
    if (!typ || !n) return;
    if (typ === "km") {
      form.betrag.value = betragText(Math.round(n * KM_PAUSCHALE_CENT));
      form.kategorie.value = "Fahrtkosten eigener Pkw";
    } else {
      form.betrag.value = betragText(Math.min(Math.round(n * HOMEOFFICE_TAG_CENT), HOMEOFFICE_MAX_CENT));
      form.kategorie.value = "Homeoffice-Pauschale";
    }
    form.eigenbelegGrund.value = EIGENBELEG_GRUENDE[0];
  };
  form.addEventListener("change", (e) => {
    if (e.target.name === "belegdatum" && form.status.value === "bezahlt" && !form.dataset.zdGeaendert) form.zahlungsdatum.value = form.belegdatum.value;
    if (e.target.name === "zahlungsdatum") form.dataset.zdGeaendert = "1";
    if (e.target.name === "pauschaleTyp" || e.target.name === "pauschaleMenge") pauschale(e.target.name);
    if (e.target.name === "bezahltVon" && form.dataset.partnerAuto === "1" && form.pauschaleTyp.value) form.partner.value = pauschalePartner(form.pauschaleTyp.value, cfg, form.bezahltVon.value);
    if (e.target.name === "partner") form.dataset.partnerAuto = "";
    update();
  });
  form.partner.addEventListener("input", () => (form.dataset.partnerAuto = ""));
  form.querySelectorAll('[name^="auf"]').forEach((f) => f.addEventListener("input", () => { f.dataset.auto = ""; aufteilungAnzeigen(form, cfg); }));
  form.betrag.addEventListener("input", () => { if (form.gesellschafterin.value === "__alle") aufteilungAnzeigen(form, cfg); });
  const umstellen = form.querySelector('[data-act="als-entnahme"]');
  if (umstellen) umstellen.addEventListener("click", (ev) => {
    ev.preventDefault(); ev.stopPropagation();
    form.art.value = "entnahme";
    form.entnahmeArt.value = "privat";
    form.gesellschafterin.value = "__alle";
    if (!form.beschreibung.value.trim() && form.partner.value.trim()) form.beschreibung.value = `Essen ${form.partner.value.trim()}, privat`;
    update();
  });
  form.pauschaleMenge.addEventListener("input", () => pauschale("pauschaleMenge"));
  form.betrag.addEventListener("input", update);
  form.anteil.addEventListener("input", update);
  update();
}

function leseFormular(form) {
  const f = Object.fromEntries(new FormData(form).entries());
  const art = f.art;
  const handel = art === "ausgabe" || art === "einnahme";
  const gesamtCent = parseBetrag(f.betrag);
  if (!f.belegdatum) throw new Error("Bitte ein Belegdatum angeben.");
  if (!(gesamtCent > 0)) throw new Error("Bitte einen gültigen Betrag angeben.");
  let anteilProzent = art === "ausgabe" && !f.pauschaleTyp ? parseFloat(String(f.anteil || "100").replace(",", ".")) : 100;
  if (!(anteilProzent > 0 && anteilProzent <= 100)) throw new Error("Der betriebliche Anteil muss zwischen 1 und 100 % liegen.");
  const betragCent = Math.round((gesamtCent * anteilProzent) / 100);
  const bewirtung = art === "ausgabe" && f.kategorie === "Bewirtung";
  if (bewirtung && (!f.bewAnlass.trim() || !f.bewTeilnehmende.trim() || !f.bewOrt.trim())) throw new Error("Bitte bei Bewirtungen Anlass, Teilnehmende und Ort angeben – das verlangt das Finanzamt.");
  if (handel && !f.kategorie) throw new Error("Bitte eine Kategorie wählen.");
  if (NUR_REISE_KATEGORIEN.includes(f.kategorie) && !(form.dataset.editId && (aktivData().journal.eintraege.find((x) => x.id === form.dataset.editId) || {}).reise)) throw new Error("Verpflegungsmehraufwand bitte über „Erfassen → Reise“ buchen. Restaurantbelege auf Reisen sind nicht absetzbar – dafür gibt es die Pauschale.");
  const mitPauschale = art === "ausgabe" && f.ohne === "1" && !!f.pauschaleTyp;
  if (mitPauschale && !f.partner.trim()) f.partner = pauschalePartner(f.pauschaleTyp, aktivData().config, f.bezahltVon);
  if (handel && !f.partner.trim()) throw new Error(art === "einnahme" ? "Bitte Kunde/Zahlende:n angeben." : "Bitte Lieferant/Empfänger:in angeben.");
  if (!handel && !f.gesellschafterin) throw new Error("Bitte in den Betriebsdaten Gesellschafterinnen eintragen.");
  let aufteilung = null;
  if (art === "entnahme" && f.gesellschafterin === "__alle") {
    if (f.entnahmeArt === "erstattung") throw new Error("Eine Erstattung geht an eine Person – bitte die Gesellschafterin wählen.");
    const ges = (aktivData().config.gesellschafter || []).filter((g) => g.name);
    aufteilung = ges.map((g, i) => ({ name: g.name, cent: parseBetrag(f[`auf${i}`]) || 0 }));
    const summe = aufteilung.reduce((a, x) => a + x.cent, 0);
    if (aufteilung.some((x) => x.cent < 0)) throw new Error("Ein Anteil ist negativ.");
    if (summe !== parseBetrag(f.betrag)) throw new Error(`Die Aufteilung (${euro(summe)}) ergibt nicht den Gesamtbetrag (${euro(parseBetrag(f.betrag))}).`);
  }
  const status = handel ? f.status : "bezahlt";
  const gbrAusgabe = istGbR() && art === "ausgabe";
  const bezahltVon = gbrAusgabe ? f.bezahltVon : null;
  let pauschale = null;
  if (f.pauschaleTyp && f.pauschaleMenge) {
    pauschale = f.pauschaleTyp === "km" ? `${f.pauschaleMenge} km × 0,30 €` : `${f.pauschaleMenge} Tage × 6,00 € (Homeoffice)`;
  }
  return {
    art,
    belegdatum: f.belegdatum,
    betragCent,
    partner: handel ? f.partner.trim() : "",
    kategorie: handel ? f.kategorie : "",
    beschreibung: (f.beschreibung || "").trim(),
    rechnungsnr: handel ? (f.rechnungsnr || "").trim() : "",
    status,
    zahlungsdatum: status === "bezahlt" ? (handel ? f.zahlungsdatum || f.belegdatum : f.belegdatum) : null,
    bezahltVon,
    behandlung: bezahltVon && bezahltVon !== "betrieb" ? f.behandlung : null,
    gesellschafterin: handel ? "" : aufteilung ? aufteilung.map((x) => x.name).join(" / ") : f.gesellschafterin,
    aufteilung,
    entnahmeArt: art === "entnahme" ? f.entnahmeArt : null,
    eigenbelegGrund: f.ohne === "1" ? f.eigenbelegGrund : null,
    pauschale,
    gesamtCent: anteilProzent < 100 ? gesamtCent : null,
    anteilProzent: anteilProzent < 100 ? anteilProzent : null,
    bewAnlass: bewirtung ? f.bewAnlass.trim() : null,
    bewTeilnehmende: bewirtung ? f.bewTeilnehmende.trim() : null,
    bewOrt: bewirtung ? f.bewOrt.trim() : null,
  };
}

// Duplikat- und Anlagegut-Prüfung vor dem Speichern; false = abbrechen
function pruefeVorSpeichern(e, eigeneId) {
  const liste = aktivData().journal.eintraege.filter((x) => !x.storniert && x.id !== eigeneId);
  const norm = (s) => String(s || "").trim().toLowerCase();
  const dup = liste.find(
    (x) => (x.betragCent === e.betragCent && x.belegdatum === e.belegdatum && norm(x.partner) === norm(e.partner)) ||
      (e.rechnungsnr && norm(x.rechnungsnr) === norm(e.rechnungsnr) && norm(x.partner) === norm(e.partner)),
  );
  if (dup && !confirm(`Möglicherweise doppelt erfasst:\n${dup.belegnr} · ${datumDE(dup.belegdatum)} · ${dup.partner || ""} · ${euro(dup.betragCent)}\n\nTrotzdem speichern?`)) return false;
  const brutto = e.gesamtCent || e.betragCent;
  if (e.art === "ausgabe" && brutto > GWG_GRENZE_BRUTTO_CENT && e.kategorie !== "Software, Abos, Lizenzen" &&
    !confirm(`Betrag über ${euro(GWG_GRENZE_BRUTTO_CENT)} (≈ 800 € netto): Möglicherweise ein Anlagegut, das über mehrere Jahre abgeschrieben werden muss.\n\nComputer-Hardware und Software dürfen sofort voll abgesetzt werden.\n\nTrotzdem so speichern?`)) return false;
  return true;
}

function neuerEntwurf(mode) {
  S.draft = { id: uuid(), mode, pages: [], pdfBlob: null, pdfName: "", values: {}, ki: {} };
}

function sichereEntwurfsWerte() {
  const form = document.getElementById("f");
  if (!S.draft || !form) return;
  if (S.draft.mode === "reise") return sichereReiseWerte();
  const f = Object.fromEntries(new FormData(form).entries());
  const v = { ...f };
  const c = parseBetrag(f.betrag);
  if (c > 0) v.betragCent = c;
  S.draft.values = { ...S.draft.values, ...v };
}

async function fotosHinzufuegen(files) {
  if (!S.draft) neuerEntwurf("beleg");
  else sichereEntwurfsWerte();
  busy("Bild wird vorbereitet …");
  try {
    for (const f of files) S.draft.pages.push(await compressImage(f));
  } finally { busy(null); }
  render();
  if (S.draft.pages.length === 1) kiStarten();
}

async function naechsteDatei() {
  const f = S.queue.shift();
  if (!f) return;
  const rest = S.queue.length;
  neuerEntwurf("beleg");
  if (rest > 0 || S.draft.queueTotal) S.draft.queueInfo = `noch ${rest} weitere`;
  if (f.type === "application/pdf" || /\.pdf$/i.test(f.name)) {
    S.draft.pdfBlob = f;
    S.draft.pdfName = f.name;
    render();
  } else {
    busy("Bild wird vorbereitet …");
    try { S.draft.pages.push(await compressImage(f)); } finally { busy(null); }
    render();
  }
  kiStarten();
}

async function kiStarten() {
  const key = ls.get("sk_apikey", "");
  const d = S.draft;
  if (!key || !d || (!d.pdfBlob && !d.pages.length)) return;
  sichereEntwurfsWerte();
  d.ki = { status: "laeuft" };
  render();
  try {
    const r = await kiAuslesen({ apiKey: key, modell: ls.get("sk_modell", KI_STANDARD), pages: d.pages, pdfBlob: d.pdfBlob, config: aktivData().config });
    if (S.draft !== d) return;
    const v = d.values;
    if (r.art === "einnahme" || r.art === "ausgabe") v.art = r.art;
    if (r.belegdatum) v.belegdatum = r.belegdatum;
    if (typeof r.betrag === "number" && r.betrag > 0) v.betragCent = Math.round(r.betrag * 100);
    if (r.partner) v.partner = r.partner;
    if (r.rechnungsnr) v.rechnungsnr = r.rechnungsnr;
    if (r.kategorie) v.kategorie = r.kategorie;
    if (r.beschreibung) v.beschreibung = r.beschreibung;
    if (r.bezahlt === false) v.status = "offen";
    else { v.status = "bezahlt"; v.zahlungsdatum = r.zahlungsdatum || r.belegdatum || v.zahlungsdatum; }
    d.ki = { status: "ok", begruendung: r.begruendung, unsicher: Array.isArray(r.unsicher) ? r.unsicher : [] };
    if (r.waehrung && r.waehrung !== "EUR") d.ki.unsicher.push("betrag (Währung " + r.waehrung + ")");
  } catch (e) {
    if (S.draft !== d) return;
    d.ki = { status: "fehler", info: e.message };
  }
  if (S.view === "erfassen") render();
}

async function speichereNeu(form) {
  const b = aktiv();
  const dat = aktivData();
  let e;
  try { e = leseFormular(form); } catch (err) { return toast(err.message, "fehler"); }
  if (!pruefeVorSpeichern(e, null)) return;
  const d = S.draft;
  const ohne = d.mode === "ohne";
  if (!ohne && !d.pdfBlob && !d.pages.length) return toast("Bitte zuerst einen Beleg fotografieren oder wählen.", "fehler");
  busy("Speichere Beleg …");
  try {
    // aktuelles Journal für die Beleg-Nr.
    await ladeBetrieb(b, true);
    const jahr = e.belegdatum.slice(0, 4);
    e.id = d.id;
    e.belegnr = naechsteBelegnr(S.data[b.key].journal, jahr);
    e.eigenbeleg = ohne;
    e.erfasstVon = ichBin();
    e.erfasstAm = new Date().toISOString();
    e.storniert = false;
    e.historie = [];
    const blob = ohne ? eigenbelegPdf(e, dat.config, ichBin()) : d.pdfBlob || bilderZuPdf(d.pages);
    busy("Lade Beleg in OneDrive hoch …");
    const ordner = await G.ensurePath(b.driveId, b.itemId, [BELEGE_FOLDER, jahr]);
    const item = await G.uploadFile(b.driveId, ordner, dateiname(e, dat.config.kurz), blob);
    e.datei = { id: item.id, name: item.name, webUrl: item.webUrl, driveId: b.driveId };
    busy("Trage ins Journal ein …");
    const nr = await updateJournal(b, (j) => {
      if (j.eintraege.some((x) => x.belegnr === e.belegnr)) e.belegnr = naechsteBelegnr(j, jahr);
      j.eintraege.push(e);
      return e.belegnr;
    });
    busy("Aktualisiere Excel-Kopie …");
    await excelSpiegeln(b);
    busy(null);
    toast(`Gespeichert als ${nr}`);
    S.draft = null;
    render();
    if (S.queue.length) naechsteDatei();
  } catch (err) { fehler(err); }
}

// ---------------------------------------------------------------------------
// Fahrten (GbR, Variante 5): Erstattung durch die GbR + Sonderbetriebsausgabe der Fahrerin
// ---------------------------------------------------------------------------
const satzText = (c) => (c / 100).toLocaleString("de-DE", { minimumFractionDigits: 2 }) + " €";

// ---------------------------------------------------------------------------
// Reise (ab 1.6): ein Einstieg mit Bausteinen Pkw, Ticket, Hotel, Verpflegung.
// Jeder Baustein wird eine eigene Buchung; alle tragen dieselbe reise.id und
// erscheinen im Journal als eine Zeile.
// ---------------------------------------------------------------------------
const privatPerson = (cfg) => (cfg && cfg.inhaber) || (S.account && S.account.name) || ichBin();
const BAUSTEIN_ICON = { pkw: "🚗", ticket: "🚆", hotel: "🏨", neben: "🅿️", verpflegung: "🍽" };
const BELEG_TYP = {
  ticket: { name: "Ticket", partner: "Anbieter", bsp: "z. B. Deutsche Bahn", kategorie: "Fahrtkosten Bahn, Flug, ÖPNV", text: "Fahrkarte", fehlt: "den Anbieter" },
  hotel: { name: "Hotel", partner: "Hotel", bsp: "z. B. Hotel am Hafen", kategorie: "Reisekosten", text: "Übernachtung", fehlt: "das Hotel" },
  neben: { name: "Nebenkosten", partner: "Wofür / bei wem", bsp: "z. B. Parkhaus Hauptbahnhof", kategorie: "Reisekosten", text: "Reisenebenkosten", fehlt: "wofür bzw. bei wem" },
};
const reiseBaustein = (e) => (e.reise && e.reise.baustein) || (e.fahrt ? "pkw" : null);
const istReise = (e) => !!(e.reise || e.fahrt);
const kmText = (n) => String(n).replace(".", ",");
const wochentag = (iso) => ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"][new Date(iso + "T12:00:00Z").getUTCDay()];

// Alle Buchungen einer Reise (zu einer Buchung)
function reiseGruppe(e, journal = aktivData().journal) {
  if (!e.reise) return [e];
  return journal.eintraege.filter((x) => x.reise && x.reise.id === e.reise.id);
}

// Reisedaten aus einer Buchung (auch alte Fahrten ohne reise)
function reiseBasis(e) {
  if (e.reise) return e.reise;
  const f = e.fahrt || {};
  return { id: null, person: f.fahrerin, ziel: f.ziel, anlass: f.anlass, abDatum: e.belegdatum, abZeit: "", anDatum: e.belegdatum, anZeit: "" };
}

function neueReise() {
  neuerEntwurf("reise");
  S.draft.reiseId = uuid();
  S.draft.belege = [];
}

// Bestehende Reise bearbeiten oder ergänzen (öffnet das Reise-Formular unter „Erfassen“)
function reiseBearbeiten(id) {
  const d = aktivData();
  const e = d.journal.eintraege.find((x) => x.id === id);
  if (!e) return;
  const gruppe = reiseGruppe(e).filter((x) => !x.storniert);
  const b = reiseBasis(e);
  const pkw = gruppe.find((x) => reiseBaustein(x) === "pkw");
  const verpfls = gruppe.filter((x) => reiseBaustein(x) === "verpflegung");
  const verpfl = verpfls[0];
  const verpflIds = {};
  for (const x of verpfls) verpflIds[x.reise.fuer || x.reise.person] = x.id;
  const v = { person: b.person, ziel: b.ziel, anlass: b.anlass, abDatum: b.abDatum, abZeit: b.abZeit, anDatum: b.anDatum, anZeit: b.anZeit, mahl: {}, mitreisende: [...(b.mitreisende || [])] };
  if (pkw) {
    const p = pkw.fahrt || (pkw.reise && pkw.reise.pkw) || {};
    Object.assign(v, { mitPkw: "on", start: p.start, km: p.km, hinUndZurueck: p.hinUndZurueck ? "on" : "", mitfahrerin: p.mitfahrerin || "", status: pkw.status, zahlungsdatum: pkw.zahlungsdatum || "" });
  }
  if (verpfl && verpfl.reise.verpflegung) {
    v.mitVerpfl = "on";
    v.hotelFrueh = verpfl.reise.verpflegung.hotelFrueh ? "on" : "";
    for (const t of verpfl.reise.verpflegung.tage) v.mahl[t.datum] = { ...t.mahlzeiten };
  }
  closeModal();
  neuerEntwurf("reise");
  Object.assign(S.draft, {
    reiseId: (e.reise && e.reise.id) || uuid(),
    belege: [],
    values: v,
    edit: { pkwId: pkw ? pkw.id : null, verpflIds, ids: gruppe.map((x) => x.id) },
  });
  S.view = "erfassen";
  render();
}

function formularReise(d) {
  const cfg = aktivData().config;
  const gbr = cfg.typ === "gbr";
  const ges = (cfg.gesellschafter || []).map((g) => g.name).filter(Boolean);
  const v = d.values || {};
  const ed = d.edit || null;
  const person = v.person || (gbr ? meinePerson(cfg) : privatPerson(cfg));
  const hz = v.hinUndZurueck === undefined ? true : !!v.hinUndZurueck;
  const status = v.status || "offen";
  const mitr = v.mitreisende || [];
  const gebucht = ed ? aktivData().journal.eintraege.filter((x) => ed.ids.includes(x.id) && ["ticket", "hotel", "neben"].includes(reiseBaustein(x))) : [];
  const bausteinCheck = (name, label, vorhanden) => vorhanden
    ? `<label class="check baustein"><input type="checkbox" checked disabled> ${label} <small>(gebucht)</small></label><input type="hidden" name="${name}" value="on">`
    : `<label class="check baustein"><input type="checkbox" name="${name}" ${v[name] ? "checked" : ""}> ${label}</label>`;
  return `
  <form id="f" autocomplete="off" data-reise="1">
    ${gbr ? `<label>Reisende Person<select name="person">${ges.map((n) => opt(n, n, person)).join("")}</select></label>
    ${ges.length > 1 ? `<div class="mitreisende"><span class="klein">Mitreisende</span>${ges.map((n, i) => `<label class="check" data-mit="${esc(n)}"><input type="checkbox" name="mit_${i}" value="${esc(n)}" ${mitr.includes(n) ? "checked" : ""}> ${esc(n)}</label>`).join("")}</div>` : ""}` : `<input type="hidden" name="person" value="${esc(person)}">`}
    <label>Ziel<input name="ziel" value="${esc(v.ziel || "")}" placeholder="z. B. Rostock"></label>
    <label>Betrieblicher Anlass<input name="anlass" value="${esc(v.anlass || "")}" placeholder="z. B. Workshop Uni Rostock"></label>
    <div class="zwei">
      <label>Abfahrt<input type="date" name="abDatum" value="${esc(v.abDatum || heute())}" required></label>
      <label>Uhrzeit<input type="time" name="abZeit" value="${esc(v.abZeit || "")}"></label>
    </div>
    <div class="zwei">
      <label>Rückkehr<input type="date" name="anDatum" value="${esc(v.anDatum || v.abDatum || heute())}"></label>
      <label>Uhrzeit<input type="time" name="anZeit" value="${esc(v.anZeit || "")}"></label>
    </div>
    <p class="klein">Uhrzeiten braucht die App für die Verpflegungspauschale.</p>

    <fieldset class="baustein">
      ${bausteinCheck("mitPkw", "🚗 Eigener Pkw", ed && ed.pkwId)}
      <div data-show="pkw">
        <div class="zwei">
          <label>Start<input name="start" value="${esc(v.start || "")}" placeholder="z. B. Berlin"></label>
          <label>km (einfache Strecke)<input name="km" inputmode="decimal" value="${esc(v.km || "")}"></label>
        </div>
        <label class="check"><input type="checkbox" name="hinUndZurueck" ${hz ? "checked" : ""}> Hin und zurück</label>
        ${gbr ? `
        <label>Mitfahrerin<select name="mitfahrerin">${opt("", "niemand", v.mitfahrerin || "")}${ges.map((n) => opt(n, n, v.mitfahrerin)).join("")}</select></label>
        <div class="zwei">
          <label>Erstattung<select name="status">${opt("offen", "offen (Jahresende)", status)}${opt("bezahlt", "überwiesen", status)}</select></label>
          <label data-show="zahlungsdatum">Überwiesen am<input type="date" name="zahlungsdatum" value="${esc(v.zahlungsdatum || heute())}"></label>
        </div>` : ""}
        <div class="fahrt-rechnung" data-lbl="pkw"></div>
      </div>
    </fieldset>

    <fieldset class="baustein">
      ${bausteinCheck("mitVerpfl", "🍽 Verpflegung", ed && Object.keys(ed.verpflIds || {}).length)}
      <div data-show="verpfl">
        <label class="check"><input type="checkbox" name="hotelFrueh" ${v.hotelFrueh ? "checked" : ""}> Hotel mit Frühstück</label>
        <div data-lbl="verpfl"></div>
        <p class="klein">Gestellte Mahlzeiten ankreuzen (F = Frühstück, M = Mittag, A = Abend). Ein gebuchtes Hotelfrühstück zählt auch, wenn du es nicht gegessen hast. ${gbr ? "Gebucht als Sonderbetriebsausgabe – je reisender Person eine eigene Buchung, auch für Mitreisende. Die gestellten Mahlzeiten gelten für alle." : "Gebucht als Ausgabe „Verpflegungsmehraufwand“."} An Reisetagen in der Regel keine Homeoffice-Pauschale ansetzen.</p>
      </div>
    </fieldset>

    <fieldset class="baustein">
      <legend>🚆 Tickets, 🏨 Hotel, 🅿️ Nebenkosten</legend>
      ${gebucht.map((x) => `<p class="klein">${BAUSTEIN_ICON[reiseBaustein(x)]} ${esc(x.partner)} · ${euro(x.betragCent)} · ${esc(x.belegnr)} (gebucht, im Journal einzeln änderbar)</p>`).join("")}
      ${(d.belege || []).map((bl, i) => reiseBelegKarte(bl, i, gbr, ges)).join("")}
      <div class="zwei">
        <button type="button" class="sekundaer" data-act="reise-beleg" data-typ="ticket">＋ 🚆 Ticket</button>
        <button type="button" class="sekundaer" data-act="reise-beleg" data-typ="hotel">＋ 🏨 Hotel</button>
      </div>
      <div class="zwei">
        <button type="button" class="sekundaer" data-act="reise-beleg" data-typ="neben">＋ 🅿️ Nebenkosten</button>
        <button type="button" class="sekundaer" data-act="reise-ohne">＋ ✍️ ohne Beleg</button>
      </div>
      <p class="klein">Foto oder PDF des Belegs. Ticket = Bahn, Flug, ÖPNV, Taxi. Nebenkosten = Parken, Gepäckaufbewahrung u. Ä. (Reisenebenkosten, zusätzlich zur km-Pauschale absetzbar). Beleg fehlt (Ticket oder Nebenkosten): „ohne Beleg“ – die App erstellt einen Eigenbeleg.</p>
    </fieldset>

    <div data-lbl="summe"></div>
    <div class="aktionen">
      <button type="submit" class="primary big">${ed ? "Reise speichern" : "Reise speichern"}</button>
    </div>
  </form>`;
}

function reiseBelegKarte(bl, i, gbr, ges) {
  const ki = bl.ki || {};
  const vorschau = bl.pdfBlob ? `📄 ${esc(bl.pdfName)}` : bl.pages.length ? `<img class="mini" src="${bl.pages[0].dataUrl}" alt="">` : "";
  const bv = bl.bezahltVon || "betrieb";
  const GRUENDE = ["Originalbeleg verloren", "Automat ohne Quittung", "Sonstiges"];
  const kopf = bl.ohne
    ? `<b>✍️ Ohne Beleg</b><button type="button" class="link" data-act="reise-beleg-weg" data-i="${i}">Entfernen</button></div>
      <label>Art<select name="b${i}_typ">${opt("neben", "🅿️ Nebenkosten (z. B. Parken)", bl.typ)}${opt("ticket", "🚆 Ticket", bl.typ)}</select></label>
      <div class="zwei"><label>Grund<select name="b${i}_grund">${GRUENDE.map((g) => opt(g, g, bl.grund || GRUENDE[0])).join("")}</select></label>
      <label data-show="b${i}_gt">Welcher Grund?<input name="b${i}_grundText" value="${esc(bl.grundText || "")}"></label></div>`
    : `<b>${BAUSTEIN_ICON[bl.typ]} ${BELEG_TYP[bl.typ].name}</b><button type="button" class="link" data-act="reise-beleg-weg" data-i="${i}">Entfernen</button></div>
      <div class="vorschau">${vorschau}${ki.status === "laeuft" ? ` <span class="spinner"></span> KI liest …` : ki.status === "fehler" ? ` <small>KI: ${esc(ki.info)}</small>` : ""}</div>`;
  return `
    <div class="reise-beleg">
      <div class="kopf">${kopf}
      <div class="zwei">
        <label>Betrag (€)<input name="b${i}_betrag" inputmode="decimal" value="${esc(bl.betrag || "")}"></label>
        <label>Datum<input type="date" name="b${i}_datum" value="${esc(bl.datum || "")}"></label>
      </div>
      <label>${BELEG_TYP[bl.typ].partner}<input name="b${i}_partner" value="${esc(bl.partner || "")}" placeholder="${BELEG_TYP[bl.typ].bsp}"></label>
      ${bl.typ === "hotel" ? `<label class="check"><input type="checkbox" name="b${i}_frueh" ${bl.frueh ? "checked" : ""}> Frühstück inklusive</label>` : ""}
      ${gbr ? `<label>Bezahlt von<select name="b${i}_bezahltVon">${opt("betrieb", "GbR-Konto", bv)}${ges.map((n) => opt(n, `${n} privat`, bv)).join("")}</select></label>
      <label data-show="b${i}_beh">Behandlung<select name="b${i}_behandlung">${opt("sonderbetriebsausgabe", "Sonderbetriebsausgabe (trägt sie allein)", bl.behandlung || "sonderbetriebsausgabe")}${opt("einlage", "Einlage", bl.behandlung)}${opt("erstattung", "Wird vom GbR-Konto erstattet", bl.behandlung)}</select></label>` : ""}
    </div>`;
}

// Formularwerte in den Entwurf übernehmen (vor jedem Neuzeichnen)
function sichereReiseWerte() {
  const form = document.getElementById("f");
  const d = S.draft;
  if (!d || d.mode !== "reise" || !form || !form.dataset.reise) return;
  const f = Object.fromEntries(new FormData(form).entries());
  const mahl = (d.values && d.values.mahl) || {};
  const mitreisende = Object.keys(f).filter((k) => /^mit_\d+$/.test(k)).map((k) => f[k]).filter((n) => n !== f.person);
  d.values = { ...f, mahl, mitreisende, mitPkw: f.mitPkw || "", mitVerpfl: f.mitVerpfl || "", hinUndZurueck: f.hinUndZurueck || "", hotelFrueh: f.hotelFrueh || "" };
  (d.belege || []).forEach((bl, i) => {
    bl.betrag = f[`b${i}_betrag`] ?? bl.betrag;
    bl.datum = f[`b${i}_datum`] ?? bl.datum;
    bl.partner = f[`b${i}_partner`] ?? bl.partner;
    bl.frueh = !!f[`b${i}_frueh`];
    if (f[`b${i}_bezahltVon`] !== undefined) bl.bezahltVon = f[`b${i}_bezahltVon`];
    if (f[`b${i}_behandlung`] !== undefined) bl.behandlung = f[`b${i}_behandlung`];
    if (bl.ohne) { bl.typ = f[`b${i}_typ`] || bl.typ; bl.grund = f[`b${i}_grund`] || bl.grund; bl.grundText = f[`b${i}_grundText`] ?? bl.grundText; }
  });
}

function reiseZeiten(form) {
  const abD = form.abDatum.value;
  const anD = form.anDatum.value || abD;
  const ab = abD && form.abZeit.value ? `${abD}T${form.abZeit.value}` : "";
  const an = anD && form.anZeit.value ? `${anD}T${form.anZeit.value}` : "";
  return { abD, anD, ab, an };
}

function pkwWerte(form, cfg) {
  const km = parseFloat(String(form.km.value).replace(",", ".")) || 0;
  const hz = form.hinUndZurueck.checked;
  const kmGesamt = Math.round((hz ? 2 : 1) * km * 10) / 10;
  const satzCent = cfg.typ === "gbr" ? fahrtSatz(cfg) : KM_PAUSCHALE_CENT;
  return { km, hz, kmGesamt, satzCent, erstattungCent: Math.round(kmGesamt * satzCent), sbaCent: Math.round(kmGesamt * KM_PAUSCHALE_CENT) };
}

function bindReise(form, d) {
  const cfg = aktivData().config;
  const gbr = cfg.typ === "gbr";
  d.values = d.values || {};
  d.values.mahl = d.values.mahl || {};
  const mahl = d.values.mahl;
  const hotelFruehSetzen = (an) => {
    const { ab, an: rueck, abD, anD } = reiseZeiten(form);
    const tage = verpflegungTage(ab || `${abD}T00:00`, rueck || `${anD}T23:59`);
    tage.forEach((t, i) => { if (i > 0) (mahl[t.datum] = mahl[t.datum] || {}).f = an; });
  };
  const update = () => {
    const show = {
      pkw: !!(form.mitPkw && (form.mitPkw.type === "hidden" || form.mitPkw.checked)),
      verpfl: !!(form.mitVerpfl && (form.mitVerpfl.type === "hidden" || form.mitVerpfl.checked)),
      zahlungsdatum: gbr && form.status && form.status.value === "bezahlt",
    };
    (d.belege || []).forEach((bl, i) => {
      show[`b${i}_beh`] = gbr && form[`b${i}_bezahltVon`] && form[`b${i}_bezahltVon`].value !== "betrieb";
      show[`b${i}_gt`] = bl.ohne && form[`b${i}_grund`] && form[`b${i}_grund`].value === "Sonstiges";
    });
    form.querySelectorAll("[data-show]").forEach((el) => (el.style.display = show[el.dataset.show] ? "" : "none"));
    const person = form.person.value;
    form.querySelectorAll("[data-mit]").forEach((l) => {
      const ich = l.dataset.mit === person;
      l.style.display = ich ? "none" : "";
      if (ich) l.querySelector("input").checked = false;
    });
    const mitreisende = [...form.querySelectorAll('[data-mit] input:checked')].map((x) => x.value);
    const zeilen = [];
    // Pkw
    const pk = form.querySelector('[data-lbl="pkw"]');
    if (show.pkw) {
      const w = pkwWerte(form, cfg);
      pk.innerHTML = w.kmGesamt > 0 ? `<table class="uebersicht">
          <tr><td>${w.hz ? `2 × ${esc(kmText(w.km))} km = ` : ""}${esc(kmText(w.kmGesamt))} km</td><td></td></tr>
          ${gbr ? `<tr><td>Erstattung GbR (${satzText(w.satzCent)}/km)</td><td>${euro(w.erstattungCent)}</td></tr>
          <tr><td>Sonderbetriebsausgabe ${esc(vorname(person))} (${satzText(KM_PAUSCHALE_CENT)}/km)</td><td>${euro(w.sbaCent)}</td></tr>`
          : `<tr><td>Fahrtkosten (${satzText(KM_PAUSCHALE_CENT)}/km)</td><td>${euro(w.erstattungCent)}</td></tr>`}
        </table>` : "";
      if (w.kmGesamt > 0) zeilen.push([`🚗 Pkw ${kmText(w.kmGesamt)} km${gbr ? " (Erstattung GbR)" : ""}`, w.erstattungCent]);
    }
    // Verpflegung
    const vp = form.querySelector('[data-lbl="verpfl"]');
    if (show.verpfl) {
      const { ab, an } = reiseZeiten(form);
      const tage = verpflegungTage(ab, an, mahl);
      if (!ab || !an) vp.innerHTML = `<p class="hinweis neutral klein">Bitte Abfahrt und Rückkehr mit Uhrzeit eintragen.</p>`;
      else if (!tage.length) vp.innerHTML = `<p class="hinweis rotf klein">Die Rückkehr liegt vor der Abfahrt.</p>`;
      else if (tage.length > 92) vp.innerHTML = `<p class="hinweis rotf klein">Länger als drei Monate am Stück – bitte prüfen.</p>`;
      else {
        const summe = tage.reduce((a, t) => a + t.betrag, 0);
        const typ = (t) => ({ eintaegig: `${kmText(t.stunden)} Std.`, anreise: "Anreise", abreise: "Abreise", zwischen: "voller Tag" })[t.typ];
        const cb = (t, k) => `<td class="mitte"><input type="checkbox" data-mahl="${t.datum}|${k}" ${t.mahlzeiten[k] ? "checked" : ""} ${t.pauschale ? "" : "disabled"}></td>`;
        vp.innerHTML = `<table class="uebersicht verpfl">
            <tr><td></td><th>Pauschale</th><th class="mitte">F</th><th class="mitte">M</th><th class="mitte">A</th><th>Betrag</th></tr>
            ${tage.map((t) => `<tr><td>${wochentag(t.datum)} ${datumDE(t.datum).slice(0, 6)}<br><small>${typ(t)}</small></td><td>${euro(t.pauschale)}</td>${cb(t, "f")}${cb(t, "m")}${cb(t, "a")}<td>${euro(t.betrag)}</td></tr>`).join("")}
            <tr class="summe"><td>Summe</td><td></td><td></td><td></td><td></td><td>${euro(summe)}</td></tr>
          </table>
          ${tage.length === 1 && !tage[0].pauschale ? `<p class="hinweis neutral klein">Bis 8 Stunden unterwegs: keine Verpflegungspauschale.</p>` : ""}`;
        if (summe > 0) for (const p of [person, ...mitreisende]) zeilen.push([`🍽 Verpflegung ${vorname(p)}${gbr ? " (Sonderbetriebsausgabe)" : ""}`, summe]);
      }
    }
    // Tickets und Hotel
    (d.belege || []).forEach((bl, i) => {
      const c = parseBetrag(form[`b${i}_betrag`].value);
      const typ = bl.ohne && form[`b${i}_typ`] ? form[`b${i}_typ`].value : bl.typ;
      if (c > 0) zeilen.push([`${BAUSTEIN_ICON[typ]} ${form[`b${i}_partner`].value || BELEG_TYP[typ].name}${bl.ohne ? " (Eigenbeleg)" : ""}`, c]);
    });
    form.querySelector('[data-lbl="summe"]').innerHTML = zeilen.length ? `<table class="uebersicht">
        ${zeilen.map(([l, c]) => `<tr><td>${esc(l)}</td><td>${euro(c)}</td></tr>`).join("")}
        <tr class="summe"><td>Diese Reise${d.edit ? " (neu oder geändert)" : ""}</td><td>${euro(zeilen.reduce((a, z) => a + z[1], 0))}</td></tr>
      </table>` : "";
  };
  form.addEventListener("change", (ev) => {
    const t = ev.target;
    if (/^mit_\d+$/.test(t.name) && t.checked && form.mitfahrerin && !form.mitfahrerin.value) form.mitfahrerin.value = t.value;
    if (t.dataset.mahl) {
      const [dt, k] = t.dataset.mahl.split("|");
      (mahl[dt] = mahl[dt] || {})[k] = t.checked;
    } else if (t.name === "hotelFrueh") {
      hotelFruehSetzen(t.checked);
    } else if (/^b\d+_frueh$/.test(t.name) && t.checked && form.hotelFrueh && !form.hotelFrueh.checked) {
      form.hotelFrueh.checked = true;
      hotelFruehSetzen(true);
    }
    if (["abDatum", "anDatum"].includes(t.name) && form.hotelFrueh && form.hotelFrueh.checked) hotelFruehSetzen(true);
    if (t.name === "abDatum" && (!form.anDatum.value || form.anDatum.value < form.abDatum.value)) form.anDatum.value = form.abDatum.value;
    update();
  });
  form.addEventListener("input", (ev) => { if (!ev.target.dataset.mahl) update(); });
  update();
}

// Ticket/Hotel hinzufügen: Datei wählen oder fotografieren
const reiseInput = document.createElement("input");
reiseInput.type = "file";
reiseInput.accept = "application/pdf,image/*";
reiseInput.hidden = true;
document.body.appendChild(reiseInput);
let reiseTyp = "ticket";
reiseInput.addEventListener("change", async () => {
  const f = reiseInput.files[0];
  reiseInput.value = "";
  const d = S.draft;
  if (!f || !d || d.mode !== "reise") return;
  sichereReiseWerte();
  const bl = { id: uuid(), typ: reiseTyp, pages: [], pdfBlob: null, pdfName: "", betrag: "", datum: d.values.abDatum || "", partner: "", frueh: false, bezahltVon: "betrieb", behandlung: "sonderbetriebsausgabe", ki: {} };
  try {
    if (f.type === "application/pdf" || /\.pdf$/i.test(f.name)) { bl.pdfBlob = f; bl.pdfName = f.name; }
    else { busy("Bild wird vorbereitet …"); bl.pages.push(await compressImage(f)); busy(null); }
  } catch (e) { return fehler(e); }
  d.belege.push(bl);
  render();
  reiseBelegKi(d, bl);
});

async function reiseBelegKi(d, bl) {
  const key = ls.get("sk_apikey", "");
  if (!key) return;
  bl.ki = { status: "laeuft" };
  sichereReiseWerte(); render();
  try {
    const r = await kiAuslesen({ apiKey: key, modell: ls.get("sk_modell", KI_STANDARD), pages: bl.pages, pdfBlob: bl.pdfBlob, config: aktivData().config });
    if (S.draft !== d) return;
    sichereReiseWerte();
    if (typeof r.betrag === "number" && r.betrag > 0 && !bl.betrag) bl.betrag = betragText(Math.round(r.betrag * 100));
    if (r.partner && !bl.partner) bl.partner = r.partner;
    if (r.belegdatum) bl.datum = r.belegdatum;
    bl.ki = { status: "ok" };
  } catch (e) {
    if (S.draft !== d) return;
    sichereReiseWerte();
    bl.ki = { status: "fehler", info: e.message };
  }
  if (S.view === "erfassen") render();
}

// Verpflegungstage dieser Person schon in einer anderen Reise gebucht? (über alle Betriebe)
function verpflegungKollision(person, tage, eigeneId) {
  // Tage mit Anspruch (Pauschale vor Kürzung) – auch wenn gestellte Mahlzeiten den Betrag auf 0 € senken
  const daten = new Set(tage.filter((t) => t.pauschale > 0).map((t) => t.datum));
  for (const b of S.betriebe) {
    const dd = S.data[b.key];
    if (!dd) continue;
    for (const x of dd.journal.eintraege) {
      if (x.storniert || x.id === eigeneId || !x.reise || !x.reise.verpflegung || !gleichePerson(x.reise.fuer || x.reise.person, person)) continue;
      const t = x.reise.verpflegung.tage.find((y) => y.pauschale > 0 && daten.has(y.datum));
      if (t) return `Verpflegung für ${datumDE(t.datum)} ist für ${vorname(person)} schon gebucht (${x.belegnr}, ${dd.config.name}). Jeder Tag zählt nur einmal je Person.`;
    }
  }
  return null;
}

// Dreimonatsfrist: gleiche Person, gleiches Ziel, erste Verpflegung mehr als drei Monate zurück
function dreimonatsHinweis(person, ziel, abDatum, eigeneId) {
  const norm = (s) => String(s || "").trim().toLowerCase();
  const grenze = new Date(Date.parse(abDatum + "T00:00:00Z"));
  grenze.setUTCMonth(grenze.getUTCMonth() - 3);
  const g = grenze.toISOString().slice(0, 10);
  for (const b of S.betriebe) {
    const dd = S.data[b.key];
    if (!dd) continue;
    const frueh = dd.journal.eintraege.find((x) => !x.storniert && x.id !== eigeneId && x.reise && x.reise.verpflegung &&
      gleichePerson(x.reise.fuer || x.reise.person, person) && norm(x.reise.ziel) === norm(ziel) && x.reise.abDatum <= g && x.reise.abDatum >= `${Number(abDatum.slice(0, 4)) - 1}${abDatum.slice(4)}`);
    if (frueh) return `${vorname(person)} war schon am ${datumDE(frueh.reise.abDatum)} in ${ziel} (${frueh.belegnr}). Wer länger als drei Monate regelmäßig an derselben Tätigkeitsstätte ist, bekommt dort keine Verpflegungspauschale mehr (Neubeginn nach mindestens vier Wochen Pause).\n\nTrotzdem speichern?`;
  }
  return null;
}

// Liest das Reise-Formular → { basis, neu: [Buchungen], aenderungen: { id: Felder } }
function leseReise(form, d) {
  const cfg = aktivData().config;
  const gbr = cfg.typ === "gbr";
  const f = Object.fromEntries(new FormData(form).entries());
  const person = (f.person || "").trim();
  const ziel = (f.ziel || "").trim();
  const anlass = (f.anlass || "").trim();
  const { abD, anD, ab, an } = reiseZeiten(form);
  if (!person) throw new Error(gbr ? "Bitte in den Betriebsdaten Gesellschafterinnen eintragen." : "Bitte die reisende Person angeben.");
  if (!ziel) throw new Error("Bitte das Ziel angeben.");
  if (!anlass) throw new Error("Bitte den betrieblichen Anlass angeben – das gehört zum Nachweis.");
  if (!abD) throw new Error("Bitte das Abfahrtsdatum angeben.");
  if (anD < abD) throw new Error("Die Rückkehr liegt vor der Abfahrt.");
  const mitreisende = gbr ? [...new Set(Object.keys(f).filter((k) => /^mit_\d+$/.test(k)).map((k) => f[k]))].filter((n) => n && n !== person) : [];
  const basis = { id: d.reiseId, person, mitreisende, ziel, anlass, abDatum: abD, abZeit: f.abZeit || "", anDatum: anD, anZeit: f.anZeit || "" };
  const ed = d.edit || {};
  const neu = [];
  const aenderungen = {};
  const gemeinsam = { gesellschafterin: "", entnahmeArt: null, rechnungsnr: "", gesamtCent: null, anteilProzent: null, bewAnlass: null, bewTeilnehmende: null, bewOrt: null };

  // Pkw
  if (f.mitPkw) {
    const w = pkwWerte(form, cfg);
    const start = (f.start || "").trim();
    if (!start) throw new Error("Bitte den Startort der Pkw-Fahrt angeben.");
    if (!(w.km > 0) || w.km > 5000) throw new Error("Bitte die gefahrenen km angeben.");
    const beschreibung = `${start} – ${ziel}${w.hz ? " und zurück" : ""}: ${anlass}`;
    let e;
    if (gbr) {
      if (f.mitfahrerin && f.mitfahrerin === person) throw new Error("Fahrerin und Mitfahrerin sind dieselbe Person.");
      const bezahlt = f.status === "bezahlt";
      if (bezahlt && !f.zahlungsdatum) throw new Error("Bitte das Überweisungsdatum angeben.");
      e = {
        ...gemeinsam, art: "ausgabe", belegdatum: abD, betragCent: w.erstattungCent, partner: `${person} (eigener Pkw)`, kategorie: "Fahrtkosten eigener Pkw",
        beschreibung, status: bezahlt ? "bezahlt" : "offen", zahlungsdatum: bezahlt ? f.zahlungsdatum : null, bezahltVon: "betrieb", behandlung: null,
        eigenbelegGrund: EIGENBELEG_GRUENDE[0],
        pauschale: `${kmText(w.kmGesamt)} km × ${satzText(w.satzCent)} Erstattung · SBA ${kmText(w.kmGesamt)} km × ${satzText(KM_PAUSCHALE_CENT)}`,
        fahrt: { start, ziel, anlass, km: w.km, hinUndZurueck: w.hz, kmGesamt: w.kmGesamt, fahrerin: person, mitfahrerin: f.mitfahrerin || "", satzCent: w.satzCent, sbaSatzCent: KM_PAUSCHALE_CENT, sbaCent: w.sbaCent },
        reise: { ...basis, baustein: "pkw" },
      };
    } else {
      e = {
        ...gemeinsam, art: "ausgabe", belegdatum: abD, betragCent: w.erstattungCent, partner: `${person} (eigener Pkw)`, kategorie: "Fahrtkosten eigener Pkw",
        beschreibung, status: "bezahlt", zahlungsdatum: abD, bezahltVon: null, behandlung: null, eigenbelegGrund: EIGENBELEG_GRUENDE[0],
        pauschale: `${kmText(w.kmGesamt)} km × ${satzText(KM_PAUSCHALE_CENT)}`,
        reise: { ...basis, baustein: "pkw", pkw: { start, km: w.km, hinUndZurueck: w.hz, kmGesamt: w.kmGesamt } },
      };
    }
    if (ed.pkwId) aenderungen[ed.pkwId] = e; else neu.push(e);
  }

  // Verpflegung
  if (f.mitVerpfl) {
    if (!ab || !an) throw new Error("Für die Verpflegung bitte Abfahrt und Rückkehr mit Uhrzeit angeben.");
    const tage = verpflegungTage(ab, an, d.values.mahl || {});
    if (!tage.length) throw new Error("Die Rückkehr liegt vor der Abfahrt.");
    if (tage.length > 92) throw new Error("Die Reise ist länger als drei Monate – bitte die Daten prüfen.");
    const summe = tage.reduce((a, t) => a + t.betrag, 0);
    const vIds = ed.verpflIds || {};
    const reisende = [person, ...mitreisende];
    const fehlt = Object.keys(vIds).find((n) => !reisende.includes(n));
    if (fehlt) throw new Error(`Für ${vorname(fehlt)} ist schon Verpflegung gebucht. Zum Entfernen die Buchung in der Reiseübersicht stornieren, sonst ${vorname(fehlt)} wieder als reisende Person bzw. Mitreisende ankreuzen.`);
    if (summe > 0) {
      for (const p of reisende) {
        const e = {
          ...gemeinsam, art: "ausgabe", belegdatum: abD, betragCent: summe, partner: `${p} (Verpflegung)`, kategorie: "Verpflegungsmehraufwand",
          beschreibung: `Verpflegung ${ziel}: ${anlass}`, status: "bezahlt", zahlungsdatum: anD,
          bezahltVon: gbr ? p : null, behandlung: gbr ? "sonderbetriebsausgabe" : null, eigenbelegGrund: EIGENBELEG_GRUENDE[0],
          pauschale: `${tage.length} Tag${tage.length === 1 ? "" : "e"} Verpflegungspauschale Inland`,
          reise: { ...basis, baustein: "verpflegung", fuer: p, verpflegung: { tage, hotelFrueh: !!f.hotelFrueh, gesamtCent: summe } },
        };
        if (vIds[p]) aenderungen[vIds[p]] = e; else neu.push(e);
      }
    } else if (Object.keys(vIds).length) {
      throw new Error("Die Verpflegung ergibt jetzt 0 € – bitte die bestehende Verpflegungsbuchung stornieren.");
    } else if (!f.mitPkw && !(d.belege || []).length) {
      throw new Error("Bis 8 Stunden unterwegs: keine Verpflegungspauschale – nichts zu buchen.");
    }
  }

  // Tickets und Hotel
  (d.belege || []).forEach((bl, i) => {
    const c = parseBetrag(f[`b${i}_betrag`]);
    const partner = (f[`b${i}_partner`] || "").trim();
    const datum = f[`b${i}_datum`] || abD;
    const typ = bl.ohne ? f[`b${i}_typ`] || "neben" : bl.typ;
    const name = bl.ohne ? `${BELEG_TYP[typ].name} ohne Beleg` : BELEG_TYP[typ].name;
    let grund = null;
    if (bl.ohne) {
      grund = f[`b${i}_grund`] === "Sonstiges" ? (f[`b${i}_grundText`] || "").trim() : f[`b${i}_grund`];
      if (!grund) throw new Error(`${name}: Bitte den Grund angeben, warum der Beleg fehlt.`);
      if (typ === "hotel") throw new Error("Hotelkosten nur mit Rechnung – die kann man beim Hotel nachfordern.");
    }
    if (!(c > 0)) throw new Error(`${name}: Bitte den Betrag angeben.`);
    if (!partner) throw new Error(`${name}: Bitte ${BELEG_TYP[typ].fehlt} angeben.`);
    const bv = gbr ? f[`b${i}_bezahltVon`] || "betrieb" : null;
    neu.push({
      ...gemeinsam, art: "ausgabe", belegdatum: datum, betragCent: c, partner,
      kategorie: BELEG_TYP[typ].kategorie,
      beschreibung: `${BELEG_TYP[typ].text} ${ziel}: ${anlass}`,
      status: "bezahlt", zahlungsdatum: datum, bezahltVon: bv, behandlung: bv && bv !== "betrieb" ? f[`b${i}_behandlung`] || "sonderbetriebsausgabe" : null,
      eigenbelegGrund: grund, pauschale: null,
      reise: { ...basis, baustein: typ, ...(typ === "hotel" ? { fruehstueck: !!f[`b${i}_frueh`] } : {}) },
      _beleg: bl.ohne ? null : bl,
    });
  });
  if (!neu.length && !Object.keys(aenderungen).length && !(ed.ids && ed.ids.length)) throw new Error("Bitte mindestens einen Baustein wählen: Pkw, Verpflegung, Ticket oder Hotel.");
  return { basis, neu, aenderungen };
}

async function speichereReise(form) {
  const b = aktiv();
  const dat = aktivData();
  const d = S.draft;
  let r;
  try { r = leseReise(form, d); } catch (err) { return toast(err.message, "fehler"); }
  const ed = d.edit || {};
  const alle = [...r.neu, ...Object.entries(r.aenderungen).map(([id, e]) => ({ ...e, id }))];
  // Prüfungen
  for (const vp of alle.filter((e) => e.reise.baustein === "verpflegung")) {
    const k = verpflegungKollision(vp.reise.fuer, vp.reise.verpflegung.tage, vp.id);
    if (k) return toast(k, "fehler");
    const h = dreimonatsHinweis(vp.reise.fuer, r.basis.ziel, r.basis.abDatum, vp.id);
    if (h && !confirm(h)) return;
  }
  for (const e of r.neu) {
    if (e.fahrt) {
      const dup = dat.journal.eintraege.find((x) => x.fahrt && !x.storniert && !(ed.ids || []).includes(x.id) && x.belegdatum === e.belegdatum && x.fahrt.fahrerin === e.fahrt.fahrerin && x.fahrt.kmGesamt === e.fahrt.kmGesamt);
      if (dup && !confirm(`Am ${datumDE(e.belegdatum)} gibt es schon eine Fahrt von ${dup.fahrt.fahrerin} mit ${dup.fahrt.kmGesamt} km (${dup.belegnr}).\n\nTrotzdem speichern?`)) return;
    }
    if (e._beleg && !pruefeVorSpeichern(e, null)) return;
  }
  busy("Speichere Reise …");
  try {
    await ladeBetrieb(b, true);
    // 1. bestehende Buchungen ändern (Reisedaten in allen, Beträge in Pkw/Verpflegung)
    if (ed.ids && ed.ids.length) {
      const geaendert = await updateJournal(b, (j) => {
        const out = [];
        for (const x of j.eintraege) {
          if (!ed.ids.includes(x.id)) continue;
          const vorher = JSON.stringify(x);
          const neuX = r.aenderungen[x.id];
          if (neuX) Object.assign(x, neuX);
          else x.reise = { ...(x.reise || {}), ...r.basis, baustein: x.reise ? x.reise.baustein : reiseBaustein(x) };
          if (x.fahrt) Object.assign(x.fahrt, { ziel: r.basis.ziel, anlass: r.basis.anlass, fahrerin: r.basis.person });
          if (JSON.stringify(x) !== vorher) {
            const felder = neuX ? Object.keys(neuX).filter((k) => JSON.stringify(neuX[k] ?? null) !== JSON.stringify(JSON.parse(vorher)[k] ?? null)) : ["reise"];
            (x.historie = x.historie || []).push({ am: new Date().toISOString(), von: ichBin(), felder: felder.length ? felder : ["reise"] });
            out.push({ ...x });
          }
        }
        return out;
      });
      for (const x of geaendert) if (x.eigenbeleg) await eigenbelegErneuern(b, x.id, x);
    }
    // 2. neue Buchungen anlegen
    const angelegt = [];
    for (const e of r.neu) {
      const bl = e._beleg;
      delete e._beleg;
      const jahr = e.belegdatum.slice(0, 4);
      e.id = uuid();
      e.belegnr = naechsteBelegnr({ eintraege: [...S.data[b.key].journal.eintraege, ...angelegt] }, jahr);
      e.eigenbeleg = !bl;
      e.erfasstVon = ichBin();
      e.erfasstAm = new Date().toISOString();
      e.storniert = false;
      e.historie = [];
      const blob = bl ? bl.pdfBlob || bilderZuPdf(bl.pages) : eigenbelegPdf(e, dat.config, ichBin());
      busy(`Lade ${BAUSTEIN_ICON[e.reise.baustein]} in OneDrive hoch …`);
      const ordner = await G.ensurePath(b.driveId, b.itemId, [BELEGE_FOLDER, jahr]);
      const item = await G.uploadFile(b.driveId, ordner, dateiname(e, dat.config.kurz), blob);
      e.datei = { id: item.id, name: item.name, webUrl: item.webUrl, driveId: b.driveId };
      angelegt.push(e);
    }
    let nrn = [];
    if (angelegt.length) {
      busy("Trage ins Journal ein …");
      nrn = await updateJournal(b, (j) => angelegt.map((e) => {
        if (j.eintraege.some((x) => x.belegnr === e.belegnr)) e.belegnr = naechsteBelegnr(j, e.belegdatum.slice(0, 4));
        j.eintraege.push(e);
        return e.belegnr;
      }));
    }
    busy("Aktualisiere Excel-Kopie …");
    await excelSpiegeln(b);
    busy(null);
    toast(ed.ids ? `Reise gespeichert${nrn.length ? ` (neu: ${nrn.join(", ")})` : ""}` : `Reise gespeichert: ${nrn.join(", ")}`);
    S.draft = null;
    render();
  } catch (err) { fehler(err); }
}


// Eigenbeleg-PDF nach einer Änderung neu erzeugen (Inhalt ersetzen, Datei ggf. umbenennen)
async function eigenbelegErneuern(b, id, e) {
  if (!e.datei || !e.datei.id) return;
  try {
    const blob = eigenbelegPdf(e, aktivData().config, ichBin());
    const driveId = e.datei.driveId || b.driveId;
    await G.replaceContent(driveId, e.datei.id, blob);
    const name = dateiname(e, aktivData().config.kurz);
    if (name !== e.datei.name) {
      const it = await G.renameItem(driveId, e.datei.id, name);
      await updateJournal(b, (j) => { const x = j.eintraege.find((y) => y.id === id); x.datei.name = it.name; x.datei.webUrl = it.webUrl; });
    }
  } catch (er) {
    console.warn(er);
    toast("Hinweis: Der Eigenbeleg konnte nicht aktualisiert werden. Die Buchung ist gespeichert.", "warn");
  }
}

// Jahresabrechnung: offene Erstattungen einer Fahrerin als überwiesen markieren
function zeigeFahrtenAbrechnen(name) {
  const d = aktivData();
  const p = fahrtenUebersicht(d.journal, d.config, S.jahr).personen.find((x) => x.name === name);
  if (!p || !p.offen.length) return;
  const vorschlag = heute() > `${S.jahr}-12-31` ? `${S.jahr}-12-31` : heute();
  modal(`
    <div class="kopf"><h2>Erstattung an ${esc(vorname(name))}</h2><button class="link" data-act="modal-zu">Abbrechen</button></div>
    <p><b>${euro(p.offenCent)}</b> für ${p.offen.length} Fahrt${p.offen.length === 1 ? "" : "en"} (${esc(String(p.offen.reduce((a, e) => a + (e.fahrt.kmGesamt || 0), 0)).replace(".", ","))} km).</p>
    <ul class="liste kompakt">${p.offen.map((e) => `<li><div class="l1"><span>${datumDE(e.belegdatum)} · ${esc(e.fahrt.start)} – ${esc(e.fahrt.ziel)}</span><b>${euro(e.betragCent)}</b></div></li>`).join("")}</ul>
    <form id="abrechnung">
      <label>Überwiesen am<input type="date" name="datum" value="${esc(vorschlag)}" required></label>
      <p class="klein">Erst überweisen, dann hier markieren. Die Erstattung zählt im Jahr der Überweisung – damit sie in ${esc(S.jahr)} zählt, spätestens am 31.12.${esc(S.jahr)}.</p>
      <div class="aktionen"><button type="submit" class="primary big">Als überwiesen markieren</button></div>
    </form>`);
  modalEl.querySelector("#abrechnung").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const datum = ev.target.datum.value;
    if (!datum) return;
    if (datum.slice(0, 4) !== S.jahr && !confirm(`Das Datum liegt nicht in ${S.jahr}. Die Erstattungen zählen dann erst ${datum.slice(0, 4)} – auch die Ausgabe der GbR.\n\nTrotzdem so markieren?`)) return;
    const ids = p.offen.map((e) => e.id);
    const b = aktiv();
    busy("Markiere als überwiesen …");
    try {
      await updateJournal(b, (j) => {
        for (const e of j.eintraege) {
          if (!ids.includes(e.id) || e.status !== "offen") continue;
          e.status = "bezahlt";
          e.zahlungsdatum = datum;
          (e.historie = e.historie || []).push({ am: new Date().toISOString(), von: ichBin(), felder: ["status", "zahlungsdatum"] });
        }
      });
      // Eigenbelege mit Überweisungsdatum aktualisieren
      for (const id of ids) {
        const e = aktivData().journal.eintraege.find((x) => x.id === id);
        if (e) await eigenbelegErneuern(b, id, e);
      }
      await excelSpiegeln(b);
      busy(null);
      closeModal();
      toast(`${ids.length} Fahrt${ids.length === 1 ? "" : "en"} als überwiesen markiert`);
      render();
    } catch (err) { fehler(err); }
  });
}

function zeigeFahrtenliste() {
  const d = aktivData();
  const fu = fahrtenUebersicht(d.journal, d.config, S.jahr);
  modal(`
    <div class="kopf"><h2>Fahrten ${esc(S.jahr)}</h2><button class="link" data-act="modal-zu">Schließen</button></div>
    ${fu.fahrten.length ? `<ul class="liste">${fu.fahrten.map(zeile).join("")}</ul>` : `<p class="leer">Keine Fahrten.</p>`}`);
}

// ---------------------------------------------------------------------------
// Journal
// ---------------------------------------------------------------------------
function eintraegeJahr() {
  const d = aktivData();
  return d.journal.eintraege.filter((e) => (e.zahlungsdatum || e.belegdatum).startsWith(S.jahr));
}

function renderJournal(main) {
  const d = aktivData();
  const cfg = d.config;
  const jahre = [...new Set([String(new Date().getFullYear()), ...d.journal.eintraege.map((e) => (e.zahlungsdatum || e.belegdatum).slice(0, 4))])].sort().reverse();
  const alle = eintraegeJahr();
  const f = S.filter;
  const q = f.q.toLowerCase();
  const ausgeblendet = f.storno ? 0 : alle.filter((e) => e.storniert).length;
  const liste = alle
    .filter((e) => f.storno || !e.storniert)
    .filter((e) => !f.monat || (e.zahlungsdatum || e.belegdatum).slice(5, 7) === f.monat)
    .filter((e) => !f.art || artPasst(e, f.art))
    .filter((e) => !f.person || cfg.typ !== "gbr" || personPasst(e, f.person))
    .filter((e) => !q || [e.partner, e.beschreibung, e.kategorie, e.belegnr, e.gesellschafterin, e.rechnungsnr, e.reise && e.reise.ziel, e.reise && e.reise.anlass].join(" ").toLowerCase().includes(q))
    .sort((a, b) => (b.zahlungsdatum || b.belegdatum).localeCompare(a.zahlungsdatum || a.belegdatum) || (b.belegnr || "").localeCompare(a.belegnr || ""));

  const gueltig = alle.filter((e) => !e.storniert);
  const sum = (arr) => arr.reduce((s, e) => s + e.betragCent, 0);
  const r = ergebnis(d.journal, S.jahr);
  const offen = gueltig.filter((e) => e.status === "offen");
  const monate = ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12"];
  const monNamen = ["Jan", "Feb", "Mär", "Apr", "Mai", "Jun", "Jul", "Aug", "Sep", "Okt", "Nov", "Dez"];
  const gbr = cfg.typ === "gbr" && (cfg.gesellschafter || []).filter((g) => g.name).length > 1;

  main.innerHTML = `
    <section class="card">
      <div class="kopf">
        <h2>Journal ${esc(cfg.name)}</h2>
        <div class="kopf-rechts"><button class="sekundaer klein-btn" data-act="aktualisieren" title="Daten aus OneDrive neu laden">↻ Aktualisieren</button>
        <select data-act="jahr">${jahre.map((j) => opt(j, j, S.jahr)).join("")}</select></div>
      </div>
      ${offen.length ? `<p class="hinweis gruen">${offen.length} offene${offen.length === 1 ? "r Posten" : " Posten"} (${euro(sum(offen))}) – zählt erst bei Zahlung.</p>` : ""}
      ${gbr ? "" : `<div class="summen">
        <div><small>+ Einnahmen</small><b>${euro(r.ein)}</b></div>
        <div><small>− Ausgaben</small><b>${euro(r.aus)}</b></div>
        <div><small>= Überschuss</small><b>${euro(r.ueberschuss)}</b></div>
      </div>
      <p class="klein">Summen nach Zahlungsdatum. Die EÜR mit allen Zeilen findest du unter „Auswertung“.</p>`}
    </section>
    ${gbr ? gbrUebersicht(d, cfg, r) : ""}
    <section class="card">
      <div class="filter ${cfg.typ === "gbr" ? "drei" : ""}">
        <select data-flt="monat">${opt("", "Alle Monate", f.monat)}${monate.map((m, i) => opt(m, monNamen[i], f.monat)).join("")}</select>
        <select data-flt="art">${opt("", "Alle Arten", f.art)}${(cfg.typ === "gbr" ? ARTEN_GBR : ARTEN_PRIVAT).map(([a, l]) => opt(a, l, f.art)).join("")}</select>
        ${cfg.typ === "gbr" ? `<select data-flt="person">${opt("", "Alle Personen", f.person)}${(cfg.gesellschafter || []).map((g) => g.name).filter(Boolean).map((n) => opt(n, vorname(n), f.person)).join("")}</select>` : ""}
        <input data-flt="q" placeholder="Suchen …" value="${esc(f.q)}">
      </div>
      <label class="check klein-check"><input type="checkbox" data-flt-check="storno" ${f.storno ? "checked" : ""}> Stornierte anzeigen${ausgeblendet ? ` (${ausgeblendet} ausgeblendet)` : ""}</label>
      ${liste.length ? `<ul class="liste">${journalZeilen(liste)}</ul>` : `<p class="leer">Keine Einträge.</p>`}
      ${istAdmin(cfg) ? `<p class="klein"><button class="link" data-act="loeschprotokoll">Löschprotokoll ansehen</button></p>` : ""}
    </section>`;
}

// Filter „Art“ (#26)
const ARTEN_GBR = [
  ["einnahme", "Einnahme"], ["ausgabe", "Ausgabe"], ["einlage", "Geldeinlage"], ["entnahme", "Entnahme"], ["erstattung", "Erstattung"],
  ["gewinn", "Gewinnauszahlung"], ["reise", "Reise"], ["privat", "Privat bezahlt"], ["offen", "Offen"],
];
const ARTEN_PRIVAT = [["einnahme", "Einnahme"], ["ausgabe", "Ausgabe"], ["reise", "Reise"], ["offen", "Offen"]];
function artPasst(e, a) {
  switch (a) {
    case "einnahme": return e.art === "einnahme";
    case "ausgabe": return e.art === "ausgabe";
    case "einlage": return e.art === "einlage";
    case "entnahme": return e.art === "entnahme" && e.entnahmeArt === "privat";
    case "erstattung": return e.art === "entnahme" && e.entnahmeArt === "erstattung";
    case "gewinn": return e.art === "entnahme" && e.entnahmeArt === "gewinn";
    case "reise": return istReise(e);
    case "privat": return e.art === "ausgabe" && !!e.bezahltVon && e.bezahltVon !== "betrieb";
    case "offen": return e.status === "offen";
    default: return true;
  }
}

// Filter „Person“ (#32): Buchungen, in denen die Gesellschafterin persönlich vorkommt
function personPasst(e, name) {
  const p = (n) => !!n && gleichePerson(n, name);
  if (["einlage", "entnahme"].includes(e.art)) return e.aufteilung ? e.aufteilung.some((x) => p(x.name)) : p(e.gesellschafterin);
  if (e.bezahltVon && e.bezahltVon !== "betrieb" && p(e.bezahltVon)) return true;
  if (e.fahrt && (p(e.fahrt.fahrerin) || p(e.fahrt.mitfahrerin))) return true;
  if (e.reise) {
    if (e.reise.baustein === "verpflegung") return p(e.reise.fuer || e.reise.person);
    if (p(e.reise.person) || (e.reise.mitreisende || []).some(p)) return true;
  }
  return false;
}

// Buchungen einer Reise zu einer Zeile zusammenfassen (an der Stelle der neuesten Buchung)
function journalZeilen(liste) {
  const gruppen = new Map();
  const reihen = [];
  for (const e of liste) {
    if (!istReise(e)) { reihen.push([e]); continue; }
    const key = e.reise ? e.reise.id : e.id;
    if (!gruppen.has(key)) { const g = []; gruppen.set(key, g); reihen.push(g); }
    gruppen.get(key).push(e);
  }
  return reihen.map((g) => (istReise(g[0]) ? reiseZeile(g) : zeile(g[0]))).join("");
}

function reiseSpanne(b) {
  const a = datumDE(b.abDatum).slice(0, 6);
  return !b.anDatum || b.anDatum === b.abDatum ? datumDE(b.abDatum) : `${a}–${datumDE(b.anDatum)}`;
}

function reiseZeile(g) {
  const b = reiseBasis(g[0]);
  const alleStorno = g.every((e) => e.storniert);
  const summe = g.reduce((a, e) => a + (e.storniert && !alleStorno ? 0 : e.betragCent), 0);
  const badges = [];
  if (alleStorno) badges.push(`<i class="b rot">storniert</i>`);
  for (const e of g) {
    if (e.storniert) continue;
    const bs = reiseBaustein(e);
    const km = e.fahrt ? e.fahrt.kmGesamt : e.reise && e.reise.pkw ? e.reise.pkw.kmGesamt : null;
    const wer = bs === "verpflegung" && b.mitreisende && b.mitreisende.length ? `${esc(vorname(e.reise.fuer || e.reise.person))} ` : "";
    badges.push(`<i class="b">${BAUSTEIN_ICON[bs] || ""} ${wer}${bs === "pkw" && km ? `${esc(kmText(km))} km` : euro(e.betragCent)}</i>`);
  }
  if (g.some((e) => !e.storniert && e.status === "offen")) badges.push(`<i class="b">${g.some((e) => e.fahrt && e.status === "offen") ? "Erstattung offen" : "offen"}</i>`);
  for (const p of [b.person, ...(b.mitreisende || [])].filter(Boolean)) badges.push(`<i class="b ${personKlasse(p)}">${esc(vorname(p))}</i>`);
  const nrn = g.map((e) => e.belegnr).filter(Boolean).sort();
  return `<li data-act="reise-detail" data-id="${esc(g[0].id)}" class="reise ${alleStorno ? "storno" : ""}">
    <div class="l1"><span>🧳 Reise ${esc(b.ziel || "")}</span><b><i class="punkt aus"></i>−${euro(summe)}</b></div>
    <div class="l2"><span>${reiseSpanne(b)} · ${esc(nrn.length > 1 ? `${nrn[0]} bis ${nrn[nrn.length - 1]}` : nrn[0] || "")}${b.anlass ? ` · ${esc(b.anlass)}` : ""}</span>${badges.join("")}</div>
  </li>`;
}

function zeigeReise(id) {
  const d = aktivData();
  const e = d.journal.eintraege.find((x) => x.id === id);
  if (!e) return;
  const g = reiseGruppe(e).sort((a, b) => (a.belegnr || "").localeCompare(b.belegnr || ""));
  const b = reiseBasis(e);
  const vps = g.filter((x) => !x.storniert && x.reise && x.reise.verpflegung);
  const vp = vps[0];
  const nochAktiv = g.filter((x) => !x.storniert);
  const admin = istAdmin(d.config);
  const reihe = (l, w) => (w ? `<tr><th>${l}</th><td>${w}</td></tr>` : "");
  const zeit = (dt, z) => `${datumDE(dt)}${z ? `, ${esc(z)} Uhr` : ""}`;
  const typ = (t) => ({ eintaegig: `${kmText(t.stunden)} Std.`, anreise: "Anreise", abreise: "Abreise", zwischen: "voller Tag" })[t.typ];
  const gestellt = (m) => [m.f && "F", m.m && "M", m.a && "A"].filter(Boolean).join(" ") || "–";
  const summe = g.reduce((a, x) => a + (x.storniert ? 0 : x.betragCent), 0);
  modal(`
    <div class="kopf"><h2>🧳 Reise ${esc(b.ziel || "")}</h2><button class="link" data-act="modal-zu">Schließen</button></div>
    <table class="detail">
      ${reihe("Person", esc(b.person || ""))}
      ${reihe("Mitreisende", esc((b.mitreisende || []).join(", ")))}
      ${reihe("Anlass", esc(b.anlass || ""))}
      ${reihe("Abfahrt", zeit(b.abDatum, b.abZeit))}
      ${reihe("Rückkehr", zeit(b.anDatum || b.abDatum, b.anZeit))}
      ${reihe("Gebucht", `${euro(summe)}<br><small>Summe der Buchungen unten</small>`)}
    </table>
    ${vp ? `<h3>🍽 Verpflegung</h3><table class="uebersicht">
      <tr><td></td><th>Pauschale</th><th class="mitte">gestellt</th><th>Betrag</th></tr>
      ${vp.reise.verpflegung.tage.map((t) => `<tr><td>${wochentag(t.datum)} ${datumDE(t.datum).slice(0, 6)} <small>${typ(t)}</small></td><td>${euro(t.pauschale)}</td><td class="mitte">${gestellt(t.mahlzeiten)}</td><td>${euro(t.betrag)}</td></tr>`).join("")}
      <tr class="summe"><td>Summe${vps.length > 1 ? " je Person" : ""}</td><td></td><td></td><td>${euro(vp.betragCent)}</td></tr></table>
      ${vps.length > 1 ? `<p class="klein">Gebucht für ${esc(vps.map((x) => vorname(x.reise.fuer || x.reise.person)).join(" und "))}, je eine Sonderbetriebsausgabe.</p>` : ""}` : ""}
    <h3>Buchungen</h3>
    <ul class="liste">${g.map(zeile).join("")}</ul>
    <p class="klein">Antippen öffnet die einzelne Buchung (Beleg, Bearbeiten, Stornieren). Für den Kontoabgleich zählen die Buchungen „GbR-Konto“.</p>
    <div class="aktionen">
      ${nochAktiv.length ? `<button class="sekundaer" data-act="reise-bearbeiten" data-id="${esc(e.id)}">Reise bearbeiten oder ergänzen</button>` : ""}
      ${nochAktiv.length ? `<button class="sekundaer" data-act="reise-storno" data-id="${esc(e.id)}">Ganze Reise stornieren</button>` : ""}
      ${admin ? `<button class="gefahr" data-act="reise-loeschen" data-id="${esc(e.id)}">Ganze Reise löschen</button>` : ""}
    </div>`);
}

function gbrUebersicht(d, cfg, r) {
  const ges = (cfg.gesellschafter || []).filter((g) => g.name);
  const ein = aufteilen(r.ein, ges);
  const aus = aufteilen(r.aus, ges);
  const ue = aufteilen(r.ueberschuss, ges);
  const g = gesellschafterUebersicht(d.journal, cfg, S.jahr);
  const kopf = `<tr><td></td>${ges.map((x) => `<th>${esc(vorname(x.name))}</th>`).join("")}</tr>`;
  const reihe = (label, werte, cls = "") => `<tr class="${cls}"><td>${label}</td>${werte.map((w) => `<td>${euro(w)}</td>`).join("")}</tr>`;
  const ausgeglichen = g.ausgeglichen;
  return `
    <section class="card">
      <h2>Ergebnis ${esc(S.jahr)}</h2>
      <div class="kennzahlen">
        <div><small>+ Einnahmen</small><b>${euro(r.ein)}</b></div>
        <div><small>− Ausgaben</small><b>${euro(r.aus)}</b></div>
        <div><small>= Überschuss</small><b>${euro(r.ueberschuss)}</b></div>
      </div>
      <table class="uebersicht">
        <tr><td class="klein">Aufteilung ${ges.map((x) => esc(String(x.anteil))).join("/")}</td>${ges.map((x) => `<th>${esc(vorname(x.name))}</th>`).join("")}</tr>
        ${reihe("+ Einnahmen", ein)}
        ${reihe("− Ausgaben", aus)}
        ${reihe("= Überschuss", ue, "summe")}
      </table>
    </section>
    <section class="card">
      <h2>Gesellschafterinnen</h2>
      <table class="uebersicht">
        ${kopf}
        ${g.hatVortrag ? reihe("Vortrag aus Vorjahren", g.personen.map((p) => p.vortrag)) : ""}
        ${reihe("+ Einlagen", g.personen.map((p) => p.einlagen))}
        ${reihe("− Entnahmen", g.personen.map((p) => p.entnahmen))}
        ${g.personen.some((p) => p.gewinnAusz) ? reihe('<span class="einzug">davon Gewinn&shy;auszahlungen</span>', g.personen.map((p) => p.gewinnAusz), "davon") : ""}
        ${reihe("= Kapitalkonto", g.personen.map((p) => p.kapital), "summe")}
        <tr><td colspan="${ges.length + 1}" class="erl">${g.hatVortrag ? "Vortrag + " : ""}Überschussanteil + Einlagen − Entnahmen</td></tr>
      </table>
      <div class="ausgleich ${ausgeglichen ? "ok" : "neutral"}" data-act="ausgleich-info">
        ${ausgeglichen ? "✓ Kapitalkonten ausgeglichen" : `Die Kapitalkonten weichen um ${euro(g.differenz)} voneinander ab.`}
        ${ausgeglichen ? "" : `<div class="ausgleich-info" hidden>Ausgleichen lässt sich das durch eine Einlage der Gesellschafterin mit dem niedrigeren Stand oder eine Entnahme der Gesellschafterin mit dem höheren Stand – am einfachsten bei der nächsten Gewinnauszahlung („Kapitalkonten dabei ausgleichen“). Ob und wann ihr ausgleicht, vereinbart ihr untereinander – steuerlich spielt es keine Rolle.</div>`}
      </div>
      <div class="aktionen"><button class="sekundaer" data-act="gewinn-auszahlen">Gewinn auszahlen</button></div>
      <table class="uebersicht steuer">
        ${g.personen.some((p) => p.sbe) ? reihe("+ Sonderbetriebs&shy;einnahmen", g.personen.map((p) => p.sbe)) : ""}
        ${reihe("− Sonderbetriebs&shy;ausgaben", g.personen.map((p) => p.sba))}
        ${reihe("= Gewinnanteil (Steuer)", g.personen.map((p) => p.gewinnSteuer), "summe")}
        <tr><td colspan="${ges.length + 1}" class="erl">Anteil am steuerlichen Gewinn${g.personen.some((p) => p.sbe) ? " + Sonderbetriebseinnahmen" : ""} − Sonderbetriebsausgaben · für die Feststellungserklärung</td></tr>
      </table>
    </section>`;
}

const vorname = (name) => String(name || "").trim().split(/\s+/)[0];

// Gewinnauszahlung: Gesamtbetrag nach Anteilen aufteilen, auf Wunsch so, dass die Kapitalkonten danach ausgeglichen sind
function gewinnAufteilung(totalCent, ausgleichen, g, ges) {
  const summeAnteile = ges.reduce((a, x) => a + (Number(x.anteil) || 0), 0) || ges.length;
  const w = ges.map((x) => (Number(x.anteil) || summeAnteile / ges.length) / summeAnteile);
  if (!ausgleichen) return { betraege: aufteilen(totalCent, ges), minCent: 0 };
  const kap = g.personen.map((p) => p.kapital);
  const summeKap = kap.reduce((a, k) => a + k, 0);
  // Kapitalkonto danach = Anteil × (Summe Kapital − Auszahlung) → Auszahlung je Person = Kapital − das
  const roh = kap.map((k, i) => k - w.at(i) * (summeKap - totalCent));
  const betraege = roh.map((x) => Math.round(x));
  betraege[0] += totalCent - betraege.reduce((a, x) => a + x, 0); // Rundungscent
  const minCent = Math.max(0, Math.ceil(Math.max(...kap.map((k, i) => summeKap - k / w.at(i)))));
  return { betraege, minCent };
}

function zeigeGewinnAuszahlen() {
  const d = aktivData();
  const cfg = d.config;
  const ges = (cfg.gesellschafter || []).filter((x) => x.name);
  const g = gesellschafterUebersicht(d.journal, cfg, S.jahr);
  const vorschlagDatum = heute().slice(0, 4) === S.jahr ? heute() : `${S.jahr}-12-31`;
  modal(`
    <div class="kopf"><h2>Gewinn auszahlen</h2><button class="link" data-act="modal-zu">Abbrechen</button></div>
    <form id="gewinnform">
      <label>Gesamtbetrag (€)<input name="betrag" inputmode="decimal" placeholder="z. B. 2.000,00" required></label>
      <label>Überwiesen am<input type="date" name="datum" value="${esc(vorschlagDatum)}" required></label>
      ${g.ausgeglichen ? "" : `<label class="check"><input type="checkbox" name="ausgleichen"> Kapitalkonten dabei ausgleichen (Unterschied ${euro(g.differenz)})</label>`}
      <div data-lbl="vorschau"></div>
      <p class="klein">Erst überweisen, dann hier eintragen. Die App legt je Gesellschafterin eine Entnahme „Gewinnauszahlung“ mit Eigenbeleg an. Steuerlich ändert eine Auszahlung nichts – versteuert wird der Gewinnanteil.</p>
      <div class="aktionen"><button type="submit" class="primary big">Auszahlung buchen</button></div>
    </form>`);
  const form = modalEl.querySelector("#gewinnform");
  const berechne = () => {
    const total = parseBetrag(form.betrag.value);
    const aus = !!(form.ausgleichen && form.ausgleichen.checked);
    if (!(total > 0)) { form.querySelector('[data-lbl="vorschau"]').innerHTML = ""; return null; }
    const r = gewinnAufteilung(total, aus, g, ges);
    form.querySelector('[data-lbl="vorschau"]').innerHTML = `
      <table class="uebersicht">
        <tr><td></td>${ges.map((x) => `<th>${esc(vorname(x.name))}</th>`).join("")}</tr>
        <tr><td>Auszahlung</td>${r.betraege.map((c) => `<td>${euro(c)}</td>`).join("")}</tr>
        <tr class="summe"><td>Kapitalkonto danach</td>${g.personen.map((p, i) => `<td>${euro(p.kapital - r.betraege.at(i))}</td>`).join("")}</tr>
      </table>
      ${aus && total < r.minCent ? `<p class="hinweis rotf">Für einen vollständigen Ausgleich muss der Betrag mindestens ${euro(r.minCent)} sein.</p>` : ""}`;
    return { total, aus, ...r };
  };
  form.addEventListener("input", berechne);
  form.addEventListener("change", berechne);
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const r = berechne();
    if (!r) return toast("Bitte einen Betrag eingeben.", "fehler");
    if (r.aus && r.total < r.minCent) return toast(`Für den Ausgleich mindestens ${euro(r.minCent)} – oder ohne Ausgleich auszahlen.`, "fehler");
    if (r.betraege.some((c) => c < 0)) return toast("Ein Anteil wäre negativ.", "fehler");
    const datum = form.datum.value;
    if (!datum) return;
    await bucheGewinnauszahlung(ges, r, datum);
  });
}

async function bucheGewinnauszahlung(ges, r, datum) {
  const b = aktiv();
  const dat = aktivData();
  busy("Buche Gewinnauszahlung …");
  try {
    await ladeBetrieb(b, true);
    const jahr = datum.slice(0, 4);
    const ordner = await G.ensurePath(b.driveId, b.itemId, [BELEGE_FOLDER, jahr]);
    const neu = [];
    for (let i = 0; i < ges.length; i++) {
      const c = r.betraege.at(i);
      if (!(c > 0)) continue;
      const e = {
        id: uuid(), art: "entnahme", belegdatum: datum, betragCent: c, partner: "", kategorie: "",
        beschreibung: `Gewinnauszahlung (gesamt ${euro(r.total)}${r.aus ? ", mit Ausgleich der Kapitalkonten" : ""})`,
        rechnungsnr: "", status: "bezahlt", zahlungsdatum: datum, bezahltVon: null, behandlung: null,
        gesellschafterin: ges.at(i).name, entnahmeArt: "gewinn",
        eigenbelegGrund: EIGENBELEG_GRUENDE[3], pauschale: null, gesamtCent: null, anteilProzent: null,
        bewAnlass: null, bewTeilnehmende: null, bewOrt: null,
        eigenbeleg: true, erfasstVon: ichBin(), erfasstAm: new Date().toISOString(), storniert: false, historie: [],
      };
      e.belegnr = naechsteBelegnr({ eintraege: [...S.data[b.key].journal.eintraege, ...neu] }, jahr);
      const item = await G.uploadFile(b.driveId, ordner, dateiname(e, dat.config.kurz), eigenbelegPdf(e, dat.config, ichBin()));
      e.datei = { id: item.id, name: item.name, webUrl: item.webUrl, driveId: b.driveId };
      neu.push(e);
    }
    await updateJournal(b, (j) => {
      for (const e of neu) {
        if (j.eintraege.some((x) => x.belegnr === e.belegnr)) e.belegnr = naechsteBelegnr(j, jahr);
        j.eintraege.push(e);
      }
    });
    await excelSpiegeln(b);
    busy(null);
    closeModal();
    toast(`Gewinnauszahlung gebucht (${neu.map((e) => e.belegnr).join(", ")})`);
    render();
  } catch (err) { fehler(err); }
}

function personKlasse(name) {
  const ges = ((aktivData() && aktivData().config.gesellschafter) || []).map((g) => g.name);
  const i = ges.indexOf(name);
  return i === 1 ? "p1" : "p0";
}

function zeile(e) {
  const minus = e.art === "ausgabe" || e.art === "entnahme";
  const bs = reiseBaustein(e);
  const titel = e.fahrt
    ? `🚗 Fahrt ${e.fahrt.start} – ${e.fahrt.ziel}`
    : bs === "pkw" && e.reise.pkw ? `🚗 Fahrt ${e.reise.pkw.start} – ${e.reise.ziel}`
    : bs === "verpflegung" ? `🍽 Verpflegung ${vorname(e.reise.fuer || e.reise.person)} · ${e.reise.ziel}`
    : bs ? `${BAUSTEIN_ICON[bs]} ${e.partner}`
    : e.partner || (e.art === "einlage" ? `Einlage ${e.gesellschafterin}`
      : e.aufteilung ? `Privatentnahme ${e.aufteilung.map((x) => vorname(x.name)).join(" / ")}`
      : `${e.entnahmeArt === "gewinn" ? "Gewinnauszahlung" : "Entnahme"} ${e.gesellschafterin}`);
  const badges = [];
  if (e.storniert) badges.push(`<i class="b rot">storniert</i>`);
  if (e.status === "offen") badges.push(`<i class="b">${e.fahrt ? "Erstattung offen" : "offen"}</i>`);
  if (e.eigenbeleg && !e.fahrt && !bs) badges.push(`<i class="b">Eigenbeleg</i>`);
  if (e.anteilProzent && !(e.gesamtCent && e.gesamtCent !== e.betragCent)) badges.push(`<i class="b">${esc(String(e.anteilProzent).replace(".", ","))} %</i>`);
  const pb = (txt, name) => badges.push(`<i class="b ${personKlasse(name)}">${esc(txt)} ${esc(name)}</i>`);
  if (e.behandlung === "einlage") pb("Einlage", e.bezahltVon);
  if (e.behandlung === "erstattung") pb("vorgestreckt", e.bezahltVon);
  if (e.behandlung === "sonderbetriebsausgabe") pb("SBA", e.bezahltVon);
  if (e.art === "einlage") pb("Einlage", e.gesellschafterin);
  if (e.art === "entnahme" && e.aufteilung) e.aufteilung.forEach((x) => badges.push(`<i class="b ${personKlasse(x.name)}">${esc(vorname(x.name))} ${euro(x.cent)}</i>`));
  else if (e.art === "entnahme") pb({ erstattung: "Erstattung", gewinn: "Gewinnauszahlung" }[e.entnahmeArt] || "Entnahme", e.gesellschafterin);
  if (e.gesamtCent && e.anteilProzent && e.gesamtCent !== e.betragCent) badges.push(`<i class="b">Rechnung ${euro(e.gesamtCent)} · ${esc(String(e.anteilProzent).replace(".", ","))} %</i>`);
  if (e.fahrt) pb(`Fahrt ${String(e.fahrt.kmGesamt).replace(".", ",")} km`, e.fahrt.fahrerin);
  return `<li data-act="detail" data-id="${esc(e.id)}" class="${e.storniert ? "storno" : ""}">
    <div class="l1"><span>${esc(titel)}</span><b><i class="punkt ${minus ? "aus" : "ein"}"></i>${minus ? "−" : "+"}${euro(e.betragCent)}</b></div>
    <div class="l2"><span>${datumDE(e.zahlungsdatum || e.belegdatum)} · ${esc(e.belegnr)} · ${esc(e.kategorie || (e.art === "einlage" ? "Einlage" : "Entnahme"))}</span>${badges.join("")}</div>
  </li>`;
}

function zeigeDetail(id) {
  const e = aktivData().journal.eintraege.find((x) => x.id === id);
  if (!e) return;
  const artText = e.fahrt ? "Fahrt" : reiseBaustein(e) === "verpflegung" ? "Verpflegung" : { ausgabe: "Ausgabe", einnahme: "Einnahme", einlage: "Geldeinlage", entnahme: "Entnahme" }[e.art];
  const reihe = (l, w) => (w ? `<tr><th>${l}</th><td>${w}</td></tr>` : "");
  const f = e.fahrt;
  const fahrtReihen = f ? [
    reihe("Fahrtdatum", datumDE(e.belegdatum)),
    reihe("Strecke", `${esc(f.start)} – ${esc(f.ziel)}${f.hinUndZurueck ? " und zurück" : ""}`),
    reihe("Anlass", esc(f.anlass)),
    reihe("km", esc(f.hinUndZurueck ? `2 × ${f.km} = ${f.kmGesamt}` : String(f.kmGesamt))),
    reihe("Fahrerin", esc(f.fahrerin)),
    reihe("Mitfahrerin", esc(f.mitfahrerin || "niemand")),
    reihe("Erstattung GbR", `${euro(e.betragCent)} (${satzText(f.satzCent)}/km)<br><small>${e.status === "bezahlt" ? `überwiesen am ${datumDE(e.zahlungsdatum)}` : "noch nicht überwiesen"}</small>`),
    reihe("Sonderbetriebs&shy;ausgabe", `${euro(f.sbaCent)} (${satzText(f.sbaSatzCent)}/km, ${esc(vorname(f.fahrerin))})`),
  ].join("") : "";
  modal(`
    <div class="kopf"><h2>${esc(e.belegnr)} · ${artText}</h2><button class="link" data-act="modal-zu">Schließen</button></div>
    <table class="detail">
      ${f ? fahrtReihen : `${reihe("Betrag", euro(e.betragCent) + (e.anteilProzent ? `<br><small>${String(e.anteilProzent).replace(".", ",")} % von ${euro(e.gesamtCent)}</small>` : ""))}
      ${reihe("Belegdatum", datumDE(e.belegdatum))}
      ${reihe("Status", e.status === "bezahlt" ? `bezahlt am ${datumDE(e.zahlungsdatum)}` : "offen")}
      ${reihe(e.art === "einnahme" ? "Kunde" : "Lieferant", esc(e.partner))}
      ${e.aufteilung ? reihe("Aufteilung", e.aufteilung.map((x) => `${esc(x.name)}: ${euro(x.cent)}`).join("<br>")) : reihe("Gesellschafterin", esc(e.gesellschafterin))}
      ${reihe("Kategorie", esc(e.kategorie))}
      ${reihe("Beschreibung", esc(e.beschreibung))}
      ${e.bewAnlass ? reihe("Bewirtung", `Anlass: ${esc(e.bewAnlass)}<br>Teilnehmende: ${esc(e.bewTeilnehmende)}<br>Ort: ${esc(e.bewOrt)}`) : ""}
      ${reihe("Rechnungs-Nr.", esc(e.rechnungsnr))}
      ${reihe("Bezahlt von", e.bezahltVon && e.bezahltVon !== "betrieb" ? esc(e.bezahltVon) + " privat" : "")}
      ${reihe("Behandlung", esc({ einlage: "Einlage", erstattung: "wird erstattet", sonderbetriebsausgabe: "Sonderbetriebsausgabe" }[e.behandlung] || ""))}
      ${reihe("Entnahme", esc({ erstattung: "Erstattung", privat: "Privatentnahme", gewinn: "Gewinnauszahlung" }[e.entnahmeArt] || ""))}
      ${reihe("Eigenbeleg", e.eigenbeleg ? esc(e.eigenbelegGrund) + (e.pauschale ? `<br><small>${esc(e.pauschale)}</small>` : "") : "")}`}
      ${e.reise ? reihe("Reise", `${esc(e.reise.ziel)} · ${esc(e.reise.anlass)}<br><small>${reiseSpanne(e.reise)}${e.reise.abZeit ? `, ${esc(e.reise.abZeit)}–${esc(e.reise.anZeit)} Uhr` : ""} · ${esc([e.reise.person, ...(e.reise.mitreisende || [])].join(", "))}</small>`) : ""}
      ${e.reise && e.reise.verpflegung ? reihe("Tage", e.reise.verpflegung.tage.map((t) => `${datumDE(t.datum)}: ${euro(t.betrag)}${t.kuerzung ? ` <small>(${euro(t.pauschale)} − ${euro(t.kuerzung)})</small>` : ""}`).join("<br>")) : ""}
      ${e.reise && e.reise.fruehstueck ? reihe("Frühstück", "inklusive") : ""}
      ${reihe("Beleg-Nr.", esc(e.belegnr))}
      ${reihe("Erfasst", `${esc(e.erfasstVon)}, ${new Date(e.erfasstAm).toLocaleString("de-DE")}`)}
      ${e.storniert ? reihe("Storniert", esc(e.stornoGrund || "")) : ""}
      ${(e.historie || []).length ? reihe("Änderungen", e.historie.map((h) => `${new Date(h.am).toLocaleDateString("de-DE")} ${esc(h.von)}: ${esc(h.felder.join(", "))}`).join("<br>")) : ""}
    </table>
    <div class="aktionen">
      ${istReise(e) ? `<button class="sekundaer" data-act="reise-detail" data-id="${esc(e.id)}">🧳 Ganze Reise</button>` : ""}
      ${e.datei && safeUrl(e.datei.webUrl) ? `<a class="sekundaer btn" href="${esc(safeUrl(e.datei.webUrl))}" target="_blank" rel="noopener">📄 Beleg öffnen</a>` : ""}
      ${!e.storniert ? `<button class="sekundaer" data-act="bearbeiten" data-id="${esc(e.id)}">Bearbeiten</button>
      <button class="gefahr" data-act="storno" data-id="${esc(e.id)}">Stornieren</button>` : ""}
      ${istAdmin(aktivData().config) ? `<button class="gefahr" data-act="loeschen" data-id="${esc(e.id)}">Löschen</button>` : ""}
    </div>`);
}

function zeigeBearbeiten(id) {
  const e = aktivData().journal.eintraege.find((x) => x.id === id);
  if (!e) return;
  // Pkw und Verpflegung werden über das Reise-Formular geändert
  if (["pkw", "verpflegung"].includes(reiseBaustein(e))) {
    if (S.draft && !confirm("Der angefangene Entwurf unter „Erfassen“ wird verworfen. Fortfahren?")) return;
    return reiseBearbeiten(id);
  }
  modal(`
    <div class="kopf"><h2>${esc(e.belegnr)} bearbeiten</h2><button class="link" data-act="modal-zu">Abbrechen</button></div>
    ${formular(e, { neu: false, ohne: e.eigenbeleg })}`);
  const form = modalEl.querySelector("form");
  form.dataset.editId = id;
  bindFormular(form, e);
}

async function speichereBearbeitung(form) {
  const b = aktiv();
  const id = form.dataset.editId;
  let neu;
  try { neu = leseFormular(form); } catch (err) { return toast(err.message, "fehler"); }
  if (!pruefeVorSpeichern(neu, id)) return;
  busy("Speichere Änderungen …");
  try {
    const alt = await updateJournal(b, (j) => {
      const e = j.eintraege.find((x) => x.id === id);
      if (!e) throw new Error("Eintrag nicht gefunden.");
      const vorher = { ...e };
      if (!neu.eigenbelegGrund) delete neu.eigenbelegGrund;
      if (!neu.pauschale) delete neu.pauschale;
      const felder = Object.keys(neu).filter((k) => JSON.stringify(neu[k] ?? null) !== JSON.stringify(e[k] ?? null));
      Object.assign(e, neu);
      if (felder.length) (e.historie = e.historie || []).push({ am: new Date().toISOString(), von: ichBin(), felder });
      return { vorher, nachher: { ...e } };
    });
    // Datei umbenennen, falls sich Datum/Partner/Betrag geändert haben
    const n = alt.nachher;
    if (n.datei && n.datei.id) {
      const name = dateiname(n, aktivData().config.kurz);
      if (name !== n.datei.name) {
        try {
          const it = await G.renameItem(n.datei.driveId || b.driveId, n.datei.id, name);
          await updateJournal(b, (j) => { const e = j.eintraege.find((x) => x.id === id); e.datei.name = it.name; e.datei.webUrl = it.webUrl; });
        } catch (er) { console.warn(er); }
      }
    }
    await excelSpiegeln(b);
    busy(null);
    closeModal();
    toast("Änderungen gespeichert");
    render();
  } catch (err) { fehler(err); }
}

// Löschen (nur Admins): für Testbuchungen und echte Fehleingaben. Jede Löschung steht im Löschprotokoll,
// damit Lücken in den Belegnummern erklärbar bleiben.
// Einträge ins Löschprotokoll schreiben (vor dem Löschen; mit Wiederholung bei gleichzeitigen Änderungen)
const protokollEintrag = (e, grund) => ({
  am: new Date().toISOString(), von: ichBin(), grund,
  belegnr: e.belegnr, art: e.art, belegdatum: e.belegdatum, zahlungsdatum: e.zahlungsdatum || null,
  betragCent: e.betragCent, partner: e.partner || e.gesellschafterin || "", kategorie: e.kategorie || "",
  beschreibung: e.beschreibung || "", storniert: !!e.storniert, datei: e.datei ? e.datei.name : null,
});
async function protokolliere(b, eintraege) {
  for (let i = 0; i < 4; i++) {
    const pr = await G.readJson(b.driveId, b.itemId, LOESCHPROTOKOLL_FILE);
    const data = pr.data || { version: 1, eintraege: [] };
    data.eintraege.push(...eintraege);
    try { await G.writeJson(b.driveId, b.itemId, LOESCHPROTOKOLL_FILE, data, pr.etag); return; } catch (er) {
      if (er.status === 412 && i < 3) continue;
      throw er;
    }
  }
}

// Hinweis auf Pkw-Erstattungen einer Reise (für die Rückfrage)
function erstattungsHinweis(g) {
  return g.filter((x) => x.fahrt && !x.storniert).map((x) => x.status === "bezahlt"
    ? `\n\nAchtung: Die Fahrterstattung ${euro(x.betragCent)} an ${vorname(x.fahrt.fahrerin)} wurde am ${datumDE(x.zahlungsdatum)} überwiesen. Das Geld ist trotzdem geflossen – ggf. zurücküberweisen oder die Fahrt nicht mitnehmen.`
    : `\n\nDie offene Fahrterstattung ${euro(x.betragCent)} an ${vorname(x.fahrt.fahrerin)} fällt damit weg.`).join("");
}

async function storniereReise(id) {
  const d = aktivData();
  const e = d.journal.eintraege.find((x) => x.id === id);
  if (!e) return;
  const g = reiseGruppe(e).filter((x) => !x.storniert);
  if (!g.length) return;
  const b0 = reiseBasis(e);
  const grund = prompt(`Ganze Reise ${b0.ziel || ""} stornieren (${g.length} Buchung${g.length === 1 ? "" : "en"}).\n\nGrund für die Stornierung:`);
  if (grund === null) return;
  if (!confirm(`${g.map((x) => x.belegnr).join(", ")} (zusammen ${euro(g.reduce((a, x) => a + x.betragCent, 0))}) werden storniert. Die Belege bleiben erhalten.${erstattungsHinweis(g)}\n\nStornieren?`)) return;
  const ids = g.map((x) => x.id);
  const b = aktiv();
  busy("Storniere Reise …");
  try {
    await updateJournal(b, (j) => {
      for (const x of j.eintraege) {
        if (!ids.includes(x.id) || x.storniert) continue;
        x.storniert = true;
        x.stornoGrund = grund;
        (x.historie = x.historie || []).push({ am: new Date().toISOString(), von: ichBin(), felder: ["storniert"] });
      }
    });
    await excelSpiegeln(b);
    busy(null);
    closeModal();
    toast(`Reise storniert (${ids.length} Buchung${ids.length === 1 ? "" : "en"}). Die Belege bleiben zur Nachvollziehbarkeit erhalten.`);
    render();
  } catch (err) { fehler(err); }
}

async function loescheReise(id) {
  const b = aktiv();
  const d = aktivData();
  if (!istAdmin(d.config)) return toast("Löschen dürfen nur Admins.", "fehler");
  const e = d.journal.eintraege.find((x) => x.id === id);
  if (!e) return;
  const g = reiseGruppe(e);
  const b0 = reiseBasis(e);
  const grund = prompt(`Ganze Reise ${b0.ziel || ""} endgültig löschen (${g.length} Buchung${g.length === 1 ? "" : "en"})?\n\nNur für Testbuchungen und echte Fehleingaben – sonst bitte „Ganze Reise stornieren“.\n\nGrund (Pflicht, steht im Löschprotokoll):`);
  if (grund === null) return;
  if (!grund.trim()) return toast("Ohne Grund wird nichts gelöscht.", "fehler");
  if (!confirm(`${g.map((x) => x.belegnr).join(", ")} (zusammen ${euro(g.reduce((a, x) => a + x.betragCent, 0))}) werden aus Journal und Excel entfernt, die Belegdateien kommen in den OneDrive-Papierkorb.${erstattungsHinweis(g)}\n\nWirklich löschen?`)) return;
  const ids = g.map((x) => x.id);
  busy("Lösche Reise …");
  try {
    await protokolliere(b, g.map((x) => protokollEintrag(x, grund.trim())));
    await updateJournal(b, (j) => { j.eintraege = j.eintraege.filter((x) => !ids.includes(x.id)); });
    const fehlend = [];
    for (const x of g) {
      if (!x.datei || !x.datei.id) continue;
      try { await G.deleteItem(x.datei.driveId || b.driveId, x.datei.id); } catch (er) { console.warn(er); fehlend.push(x.datei.name); }
    }
    await excelSpiegeln(b);
    busy(null);
    closeModal();
    toast(`Reise gelöscht (${ids.length} Buchung${ids.length === 1 ? "" : "en"}) und im Löschprotokoll vermerkt.${fehlend.length ? ` Diese Dateien bitte in OneDrive selbst löschen: ${fehlend.join(", ")}` : ""}`, fehlend.length ? "warn" : undefined);
    render();
  } catch (err) { fehler(err); }
}

async function loesche(id) {
  const b = aktiv();
  const d = aktivData();
  if (!istAdmin(d.config)) return toast("Löschen dürfen nur Admins.", "fehler");
  const e = d.journal.eintraege.find((x) => x.id === id);
  if (!e) return;
  const grund = prompt(`${e.belegnr} endgültig löschen?\n\nNur für Testbuchungen und echte Fehleingaben – sonst bitte „Stornieren“.\n\nGrund (Pflicht, steht im Löschprotokoll):`);
  if (grund === null) return;
  if (!grund.trim()) return toast("Ohne Grund wird nichts gelöscht.", "fehler");
  if (!confirm(`${e.belegnr} (${euro(e.betragCent)}) wird aus Journal und Excel entfernt, die Belegdatei kommt in den OneDrive-Papierkorb.\n\nWirklich löschen?`)) return;
  busy("Lösche …");
  try {
    // 1. Löschprotokoll zuerst – so ist die Löschung auch dokumentiert, falls danach etwas scheitert
    await protokolliere(b, [protokollEintrag(e, grund.trim())]);
    // 2. aus dem Journal entfernen
    await updateJournal(b, (j) => { j.eintraege = j.eintraege.filter((x) => x.id !== id); });
    // 3. Belegdatei in den Papierkorb
    let dateiHinweis = "";
    if (e.datei && e.datei.id) {
      try { await G.deleteItem(e.datei.driveId || b.driveId, e.datei.id); } catch (er) {
        console.warn(er);
        dateiHinweis = ` Die Belegdatei „${e.datei.name}“ konnte nicht gelöscht werden – bitte in OneDrive selbst löschen.`;
      }
    }
    await excelSpiegeln(b);
    busy(null);
    closeModal();
    toast(`${e.belegnr} gelöscht und im Löschprotokoll vermerkt.${dateiHinweis}`, dateiHinweis ? "warn" : undefined);
    render();
  } catch (err) { fehler(err); }
}

async function zeigeLoeschprotokoll() {
  const b = aktiv();
  busy("Lade Löschprotokoll …");
  let liste = [];
  try { liste = ((await G.readJson(b.driveId, b.itemId, LOESCHPROTOKOLL_FILE)).data || {}).eintraege || []; } catch (er) { return fehler(er); }
  busy(null);
  modal(`
    <div class="kopf"><h2>Löschprotokoll</h2><button class="link" data-act="modal-zu">Schließen</button></div>
    <p class="klein">Gelöschte Buchungen von „${esc(aktivData().config.name)}“. Die Datei <code>${esc(LOESCHPROTOKOLL_FILE)}</code> liegt im Betriebsordner.</p>
    ${liste.length ? `<ul class="liste">${liste.slice().reverse().map((x) => `<li><div class="l1"><span><b>${esc(x.belegnr)}</b> · ${esc(x.partner)}</span><b>${euro(x.betragCent)}</b></div>
      <div class="l2">${datumDE(x.belegdatum)} · gelöscht am ${new Date(x.am).toLocaleString("de-DE")} von ${esc(x.von)}</div>
      <div class="l2">Grund: ${esc(x.grund)}</div></li>`).join("")}</ul>` : `<p class="leer">Noch nichts gelöscht.</p>`}`);
}

async function storniere(id) {
  const grund = prompt("Grund für die Stornierung (z. B. doppelt erfasst):");
  if (grund === null) return;
  const b = aktiv();
  busy("Storniere …");
  try {
    await updateJournal(b, (j) => {
      const e = j.eintraege.find((x) => x.id === id);
      e.storniert = true;
      e.stornoGrund = grund;
      (e.historie = e.historie || []).push({ am: new Date().toISOString(), von: ichBin(), felder: ["storniert"] });
    });
    await excelSpiegeln(b);
    busy(null);
    closeModal();
    toast("Storniert. Der Beleg bleibt zur Nachvollziehbarkeit erhalten.");
    render();
  } catch (err) { fehler(err); }
}

// ---------------------------------------------------------------------------
// Auswertung (EÜR)
// ---------------------------------------------------------------------------
function jahreListe(d) {
  return [...new Set([String(new Date().getFullYear()), ...d.journal.eintraege.map(zahlJahr)])].filter(Boolean).sort().reverse();
}

// Homeoffice-Pauschale je Person über alle verbundenen Betriebe
function homeofficeJePerson(jahr) {
  const personen = new Map();
  const ohnePerson = [];
  for (const b of S.betriebe) {
    const d = S.data[b.key];
    if (!d) continue;
    const gbr = d.config.typ === "gbr";
    for (const e of d.journal.eintraege) {
      if (e.storniert || e.status !== "bezahlt" || e.kategorie !== "Homeoffice-Pauschale" || zahlJahr(e) !== jahr) continue;
      let person = gbr ? (e.bezahltVon && e.bezahltVon !== "betrieb" ? e.bezahltVon : null) : d.config.inhaber || null;
      if (!person) { if (gbr) ohnePerson.push({ betrieb: d.config.name, e }); continue; }
      const key = [...personen.keys()].find((k) => gleichePerson(k, person)) || person;
      const x = personen.get(key) || { name: key, cent: 0, teile: {} };
      x.cent += e.betragCent;
      x.teile[d.config.name] = (x.teile[d.config.name] || 0) + e.betragCent;
      personen.set(key, x);
    }
  }
  return { personen: [...personen.values()], ohnePerson };
}

function homeofficeHinweise(d, jahr) {
  const out = [];
  const gbr = d.config.typ === "gbr";
  const { personen, ohnePerson } = homeofficeJePerson(jahr);
  const hier = gbr ? (d.config.gesellschafter || []).map((g) => g.name).filter(Boolean) : [d.config.inhaber].filter(Boolean);
  for (const p of personen.filter((x) => hier.some((n) => gleichePerson(n, x.name)))) {
    if (p.cent <= HOMEOFFICE_MAX_CENT) continue;
    const teile = Object.entries(p.teile);
    const aufteilung = teile.length > 1 ? ` (${teile.map(([n, c]) => `${n} ${euro(c)}`).join(", ")})` : "";
    out.push(["fehler", `Homeoffice-Pauschale ${vorname(p.name)} ${jahr}: ${euro(p.cent)}${aufteilung} – höchstens ${euro(HOMEOFFICE_MAX_CENT)} (210 Tage) je Person und Jahr, für alle Tätigkeiten zusammen.`]);
  }
  if (!gbr && !d.config.inhaber) {
    const ho = d.journal.eintraege.filter((e) => !e.storniert && e.status === "bezahlt" && e.kategorie === "Homeoffice-Pauschale" && zahlJahr(e) === jahr).reduce((a, e) => a + e.betragCent, 0);
    if (ho > HOMEOFFICE_MAX_CENT) out.push(["fehler", `Homeoffice-Pauschale ${euro(ho)} – höchstens ${euro(HOMEOFFICE_MAX_CENT)} im Jahr sind abziehbar.`]);
  }
  const falsch = ohnePerson.filter((x) => x.betrieb === d.config.name);
  if (gbr && falsch.length) out.push(["warn", `${falsch.length} Homeoffice-Buchung${falsch.length === 1 ? "" : "en"} als Ausgabe der GbR – die Pauschale gehört zur Gesellschafterin („Bezahlt von: … privat“, „Sonderbetriebsausgabe“), sonst wird sie auf beide verteilt.`]);
  return out;
}

function pruefhinweise(d, eu) {
  const j = S.jahr;
  const hin = [];
  const im = d.journal.eintraege.filter((e) => !e.storniert);
  const offen = im.filter((e) => e.status === "offen" && !e.fahrt && (e.belegdatum || "").startsWith(j));
  if (offen.length) hin.push(["warn", `${offen.length} offene${offen.length === 1 ? "r Posten" : " Posten"} aus ${j} (${euro(offen.reduce((s, e) => s + e.betragCent, 0))}) – zählen erst, wenn sie bezahlt sind.`]);
  const bew = im.filter((e) => e.kategorie === "Bewirtung" && zahlJahr(e) === j && !(e.bewAnlass && e.bewTeilnehmende));
  if (bew.length) hin.push(["warn", `${bew.length} Bewirtung${bew.length === 1 ? "" : "en"} ohne Anlass oder Teilnehmende – ohne diese Angaben erkennt das Finanzamt den Abzug nicht an.`]);
  // Fahrten: offene Erstattungen müssen bis 31.12. überwiesen sein
  if (d.config.typ === "gbr") {
    const fu = fahrtenUebersicht(d.journal, d.config, j);
    const offenF = fu.personen.filter((p) => p.offenCent > 0);
    if (offenF.length) {
      const wer = offenF.map((p) => `${euro(p.offenCent)} an ${vorname(p.name)}`).join(", ");
      const h = heute();
      if (h > `${j}-12-31`) hin.push(["fehler", `Fahrtkostenerstattungen nicht bis 31.12.${j} überwiesen: ${wer}. Sie zählen erst im Jahr der Überweisung – die Aufteilung ${j} ist dann ungleich.`]);
      else if (h >= `${j}-12-01`) hin.push(["warn", `Offene Fahrtkostenerstattungen ${wer} – bis 31.12. überweisen, sonst zählen sie erst im nächsten Jahr.`]);
      else hin.push(["info", `Offene Fahrtkostenerstattungen ${wer} – Abrechnung zum Jahresende (unten unter „Fahrten“).`]);
    }
  }
  // Homeoffice: 1.260 € je Person und Jahr für alle Tätigkeiten zusammen
  for (const [t, txt] of homeofficeHinweise(d, j)) hin.push([t, txt]);
  if (d.config.kleinunternehmer !== false) {
    const vorjahr = euer(d.journal, String(Number(j) - 1)).be;
    if (eu.be > KU_GRENZE_LAUFEND_CENT) hin.push(["fehler", `Einnahmen über ${euro(KU_GRENZE_LAUFEND_CENT)} – die Kleinunternehmerregelung entfällt ab dem Umsatz, der die Grenze überschreitet. Bitte steuerlich beraten lassen.`]);
    else if (eu.be > KU_GRENZE_VORJAHR_CENT) hin.push(["warn", `Einnahmen ${j} über ${euro(KU_GRENZE_VORJAHR_CENT)} – ab ${Number(j) + 1} gilt die Kleinunternehmerregelung voraussichtlich nicht mehr.`]);
    else if (eu.be > KU_GRENZE_VORJAHR_CENT * 0.8) hin.push(["info", `Einnahmen ${euro(eu.be)} – nahe an der Kleinunternehmer-Grenze von ${euro(KU_GRENZE_VORJAHR_CENT)}.`]);
    if (vorjahr > KU_GRENZE_VORJAHR_CENT) hin.push(["warn", `Einnahmen ${Number(j) - 1} lagen über ${euro(KU_GRENZE_VORJAHR_CENT)} – Kleinunternehmerregelung für ${j} prüfen.`]);
  }
  if (eu.ohneZuordnung.length) hin.push(["warn", `${eu.ohneZuordnung.length} Buchung${eu.ohneZuordnung.length === 1 ? "" : "en"} ohne gültige Kategorie – bitte im Journal bearbeiten.`]);
  return hin;
}

function renderAuswertung(main) {
  const d = aktivData();
  const cfg = d.config;
  const eu = euer(d.journal, S.jahr);
  const hin = pruefhinweise(d, eu);
  const gbr = cfg.typ === "gbr" && (cfg.gesellschafter || []).filter((g) => g.name).length > 1;
  const g = gbr ? gesellschafterUebersicht(d.journal, cfg, S.jahr) : null;
  const zeileHtml = (z) => `<tr data-act="euer-zeile" data-id="${esc(z.id)}" class="klick">
      <td class="z">${esc(z.zeile || "–")}</td>
      <td>${esc(z.bez)}${z.nichtAbziehbar ? `<br><small>gesamt ${euro(z.brutto)}, davon nicht abziehbar ${euro(z.nichtAbziehbar)}</small>` : ""}</td>
      <td class="bt">${euro(z.betrag)}</td></tr>`;
  const ein = eu.zeilen.filter((z) => z.typ === "einnahme" && z.brutto);
  const aus = eu.zeilen.filter((z) => z.typ === "ausgabe" && z.brutto);
  main.innerHTML = `
    <section class="card">
      <div class="kopf"><h2>EÜR ${esc(cfg.name)}</h2><select data-act="jahr">${jahreListe(d).map((j) => opt(j, j, S.jahr)).join("")}</select></div>
      ${hin.length ? hin.map(([t, txt]) => `<p class="hinweis ${t === "fehler" ? "rotf" : t === "info" ? "gruen" : "neutral"}">${esc(txt)}</p>`).join("") : `<p class="hinweis gruen">✓ Keine Auffälligkeiten für ${esc(S.jahr)}</p>`}
    </section>
    <section class="card">
      <table class="euer">
        <tr><th class="z">Zeile</th><th>Betriebseinnahmen</th><th class="bt">Betrag</th></tr>
        ${ein.map(zeileHtml).join("") || `<tr><td></td><td class="leer">Keine Einnahmen</td><td></td></tr>`}
        <tr class="summe"><td class="z">23</td><td>Summe Betriebseinnahmen</td><td class="bt">${euro(eu.be)}</td></tr>
        <tr><th class="z">Zeile</th><th>Betriebsausgaben</th><th class="bt"></th></tr>
        ${aus.map(zeileHtml).join("") || `<tr><td></td><td class="leer">Keine Ausgaben</td><td></td></tr>`}
        <tr class="summe"><td class="z"></td><td>Summe Betriebsausgaben</td><td class="bt">${euro(eu.ba)}</td></tr>
        <tr class="gewinn"><td class="z"></td><td>${eu.gewinn >= 0 ? "Gewinn" : "Verlust"}</td><td class="bt">${euro(eu.gewinn)}</td></tr>
      </table>
      <p class="klein">Zeile antippen zeigt die Buchungen. Zeilennummern laut Vordruck 2026, soweit eindeutig belegt – maßgeblich ist die Bezeichnung im Steuerprogramm.${gbr ? " Sonderbetriebsausgaben sind hier nicht enthalten, sie gehören zur jeweiligen Gesellschafterin." : ""}</p>
    </section>
    ${gbr ? `<section class="card">
      <h2>Für die Feststellungserklärung</h2>
      <table class="uebersicht">
        <tr><td></td>${g.personen.map((p) => `<th>${esc(vorname(p.name))}</th>`).join("")}</tr>
        <tr><td>Anteil am Gewinn</td>${g.personen.map((p) => `<td>${euro(p.gewinnSteuer + p.sba - p.sbe)}</td>`).join("")}</tr>
        ${g.personen.some((p) => p.sbe) ? `<tr><td>+ Sonderbetriebs&shy;einnahmen</td>${g.personen.map((p) => `<td>${euro(p.sbe)}</td>`).join("")}</tr>` : ""}
        <tr><td>− Sonderbetriebs&shy;ausgaben</td>${g.personen.map((p) => `<td>${euro(p.sba)}</td>`).join("")}</tr>
        <tr class="summe"><td>= Gewinnanteil</td>${g.personen.map((p) => `<td>${euro(p.gewinnSteuer)}</td>`).join("")}</tr>
        <tr><td colspan="${g.personen.length + 1}" class="erl">Informativ, ohne steuerliche Wirkung:</td></tr>
        <tr><td>Einlagen</td>${g.personen.map((p) => `<td>${euro(p.einlagen)}</td>`).join("")}</tr>
        <tr><td>Entnahmen</td>${g.personen.map((p) => `<td>${euro(p.entnahmen)}</td>`).join("")}</tr>
      </table>
    </section>` : ""}
    ${gbr ? fahrtenKarte(d, cfg) : ""}
    <section class="card">
      <button class="primary big" data-act="euer-pdf">PDF „EÜR ${esc(S.jahr)}“ erstellen</button>
      <p class="klein">Das PDF wird im Betriebsordner unter „Auswertungen“ abgelegt und enthält die EÜR${gbr ? ", die Werte für die Feststellungserklärung" : ""} und die Belegliste.</p>
    </section>`;
}

function fahrtenKarte(d, cfg) {
  const fu = fahrtenUebersicht(d.journal, cfg, S.jahr);
  if (!fu.fahrten.length && !fu.personen.some((p) => p.offenCent)) return "";
  const kopf = `<tr><td></td>${fu.personen.map((p) => `<th>${esc(vorname(p.name))}</th>`).join("")}</tr>`;
  const reihe = (label, fn, cls = "") => `<tr class="${cls}"><td>${label}</td>${fu.personen.map((p) => `<td>${fn(p)}</td>`).join("")}</tr>`;
  return `
    <section class="card">
      <h2>Fahrten ${esc(S.jahr)}</h2>
      <table class="uebersicht">
        ${kopf}
        ${reihe("Fahrten", (p) => p.anzahl)}
        ${reihe("km", (p) => esc(String(p.km).replace(".", ",")))}
        ${reihe("Sonderbetriebs&shy;ausgabe (0,30 €/km)", (p) => euro(p.sba))}
        ${reihe("Erstattung überwiesen", (p) => euro(p.ueberwiesenCent))}
        ${reihe("Erstattung offen", (p) => euro(p.offenCent), "summe")}
      </table>
      <div class="aktionen">
        ${fu.personen.filter((p) => p.offenCent > 0).map((p) => `<button class="primary" data-act="fahrten-abrechnen" data-name="${esc(p.name)}">Erstattung an ${esc(vorname(p.name))} abrechnen (${euro(p.offenCent)})</button>`).join("")}
        <button class="sekundaer" data-act="fahrtenliste">Fahrtenliste</button>
      </div>
      <p class="klein">Einmal am Jahresende je Fahrerin überweisen und hier markieren – spätestens am 31.12., sonst zählt die Erstattung erst im nächsten Jahr. Die Fahrtenliste steht auch im PDF.</p>
    </section>`;
}

function zeigeEuerZeile(id) {
  const eu = euer(aktivData().journal, S.jahr);
  const z = eu.zeilen.find((x) => x.id === id);
  if (!z) return;
  modal(`
    <div class="kopf"><h2>${esc(z.zeile ? "Zeile " + z.zeile : z.bez)}</h2><button class="link" data-act="modal-zu">Schließen</button></div>
    <p>${esc(z.bez)} · ${euro(z.brutto)}${z.nichtAbziehbar ? ` (abziehbar ${euro(z.betrag)})` : ""}</p>
    <ul class="liste">${z.eintraege.map(zeile).join("")}</ul>`);
}

async function euerExport() {
  const b = aktiv();
  const d = aktivData();
  const cfg = d.config;
  const gbr = cfg.typ === "gbr" && (cfg.gesellschafter || []).filter((g) => g.name).length > 1;
  busy("Erstelle PDF …");
  try {
    const eu = euer(d.journal, S.jahr);
    const eintraege = d.journal.eintraege
      .filter((e) => !e.storniert && e.status === "bezahlt" && zahlJahr(e) === S.jahr)
      .sort((a, b2) => (a.belegnr || "").localeCompare(b2.belegnr || ""));
    const blob = euerPdf({
      config: cfg, jahr: S.jahr, eu, eintraege, ersteller: ichBin(),
      gesellschaft: gbr ? gesellschafterUebersicht(d.journal, cfg, S.jahr) : null,
      fahrten: cfg.typ === "gbr" ? fahrtenUebersicht(d.journal, cfg, S.jahr) : null,
    });
    busy("Lege PDF in OneDrive ab …");
    const ordner = await G.ensurePath(b.driveId, b.itemId, ["Auswertungen"]);
    const name = `EUER_${S.jahr}_${cfg.kurz}.pdf`;
    const item = await G.uploadFile(b.driveId, ordner, name, blob, { overwrite: true });
    busy(null);
    const datei = new File([blob], name, { type: "application/pdf" });
    const teilbar = navigator.canShare && navigator.canShare({ files: [datei] });
    modal(`
      <div class="kopf"><h2>PDF erstellt</h2><button class="link" data-act="modal-zu">Fertig</button></div>
      <p>„${esc(name)}“ liegt im Betriebsordner unter „Auswertungen“.</p>
      <div class="aktionen">
        ${item && item.webUrl ? `<a class="primary btn" href="${esc(item.webUrl)}" target="_blank" rel="noopener">PDF öffnen</a>` : ""}
        ${teilbar ? `<button class="sekundaer" data-act="pdf-teilen">Teilen …</button>` : ""}
      </div>`);
    S.letztesPdf = datei;
  } catch (e) { fehler(e); }
}

// ---------------------------------------------------------------------------
// Wiederkehrende Buchungen
// ---------------------------------------------------------------------------
const RHYTHMUS = { monatlich: "monatlich", vierteljaehrlich: "vierteljährlich", jaehrlich: "jährlich" };
const MONATE = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"];
const periodeText = (p) => `${MONATE[Number(p.slice(5, 7)) - 1]} ${p.slice(0, 4)}`;

async function updateVorlagen(b, mutate) {
  for (let i = 0; i < 4; i++) {
    const jr = await G.readJson(b.driveId, b.itemId, VORLAGEN_FILE);
    const data = jr.data || { version: 1, vorlagen: [] };
    const res = mutate(data);
    try {
      const item = await G.writeJson(b.driveId, b.itemId, VORLAGEN_FILE, data, jr.etag);
      S.data[b.key].vorlagen = data.vorlagen;
      S.data[b.key].vorlagenEtag = item && item.eTag;
      return res;
    } catch (e) {
      if (e.status === 412) continue;
      throw e;
    }
  }
  throw new Error("Die Vorlagen wurden gleichzeitig geändert. Bitte noch einmal speichern.");
}

function zeigeVorlagen(b) {
  const d = S.data[b.key];
  const liste = d.vorlagen || [];
  modal(`
    <div class="kopf"><h2>Wiederkehrende Buchungen</h2><button class="link" data-act="modal-zu">Schließen</button></div>
    <p class="klein">Für Anteile aus privaten Rechnungen, z. B. Handy oder Internet. Die App fragt beim Öffnen nach, bevor sie fällige Buchungen anlegt.</p>
    ${liste.length ? `<ul class="betriebe">${liste.map((v) => {
      const f = faelligePerioden(v, heute());
      return `<li><div><b>${esc(v.bezeichnung)}</b>
        <small>${euro(Math.round((v.gesamtCent * v.anteil) / 100))} ${RHYTHMUS[v.rhythmus]} (${String(v.anteil).replace(".", ",")} % von ${euro(v.gesamtCent)}) · ${esc(v.kategorie)}${v.behandlung === "sonderbetriebsausgabe" ? ` · SBA ${esc(v.bezahltVon)}` : ""}</small>
        <small>ab ${periodeText(v.start)}${v.ende ? ` bis ${periodeText(v.ende)}` : ""}${f.length ? ` · ${f.length} fällig` : ""}</small></div>
        <div class="knoepfe"><button class="link" data-act="vorlage-edit" data-key="${esc(b.key)}" data-id="${esc(v.id)}">Bearbeiten</button>
        <button class="link rot" data-act="vorlage-weg" data-key="${esc(b.key)}" data-id="${esc(v.id)}">Löschen</button></div></li>`;
    }).join("")}</ul>` : `<p class="leer">Noch keine Vorlagen.</p>`}
    <div class="aktionen"><button class="primary" data-act="vorlage-neu" data-key="${esc(b.key)}">＋ Neue Vorlage</button>
    ${liste.some((v) => faelligePerioden(v, heute()).length) ? `<button class="sekundaer" data-act="faellige" data-key="${esc(b.key)}">Fällige jetzt prüfen</button>` : ""}</div>`);
}

function zeigeVorlageForm(b, id) {
  const d = S.data[b.key];
  const cfg = d.config;
  const gbr = cfg.typ === "gbr";
  const ges = (cfg.gesellschafter || []).map((g) => g.name).filter(Boolean);
  const v = (d.vorlagen || []).find((x) => x.id === id) || { rhythmus: "monatlich", start: heute().slice(0, 7), tag: 1, anteil: 100, kategorie: "Telefon, Internet (anteilig)", bezahltVon: gbr ? ges[0] : null, behandlung: gbr ? "sonderbetriebsausgabe" : null };
  modal(`
    <div class="kopf"><h2>${id ? "Vorlage bearbeiten" : "Neue Vorlage"}</h2><button class="link" data-act="vorlagen" data-key="${esc(b.key)}">Zurück</button></div>
    <form id="vorlageform">
      <label>Bezeichnung<input name="bezeichnung" value="${esc(v.bezeichnung || "")}" placeholder="z. B. Handy betrieblicher Anteil" required></label>
      <label>Anbieter<input name="partner" value="${esc(v.partner || "")}" placeholder="z. B. Telekom" required></label>
      <label>Kategorie<select name="kategorie">${KATEGORIEN_AUSGABE.filter((k) => !NUR_REISE_KATEGORIEN.includes(k)).map((k) => opt(k, k, v.kategorie)).join("")}</select></label>
      <div class="zwei">
        <label>Rechnungsbetrag (€)<input name="gesamt" inputmode="decimal" value="${v.gesamtCent ? betragText(v.gesamtCent) : ""}" required></label>
        <label>Betrieblicher Anteil (%)<input name="anteil" inputmode="decimal" value="${esc(v.anteil)}" required></label>
      </div>
      <div class="zwei">
        <label>Rhythmus<select name="rhythmus">${Object.entries(RHYTHMUS).map(([k, l]) => opt(k, l, v.rhythmus)).join("")}</select></label>
        <label>Buchungstag im Monat<input name="tag" type="number" min="1" max="28" value="${esc(v.tag)}"></label>
      </div>
      <div class="zwei">
        <label>Ab (Monat)<input name="start" type="month" value="${esc(v.start)}" required></label>
        <label>Bis (optional)<input name="ende" type="month" value="${esc(v.ende || "")}"></label>
      </div>
      ${gbr ? `<label>Bezahlt von<select name="bezahltVon">${opt("betrieb", "GbR-Konto", v.bezahltVon || "betrieb")}${ges.map((n) => opt(n, `${n} privat`, v.bezahltVon)).join("")}</select></label>
      <label>Behandlung<select name="behandlung">${opt("sonderbetriebsausgabe", "Sonderbetriebsausgabe (trägt sie allein)", v.behandlung)}${opt("einlage", "Einlage", v.behandlung)}${opt("erstattung", "Wird vom GbR-Konto erstattet", v.behandlung)}</select></label>` : ""}
      <p class="klein">Jede fällige Buchung bekommt automatisch einen Eigenbeleg. Hast du die private Rechnung, kannst du sie zusätzlich im Betriebsordner ablegen.</p>
      <div class="aktionen"><button type="submit" class="primary big">Speichern</button></div>
    </form>`);
  modalEl.querySelector("#vorlageform").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const f = Object.fromEntries(new FormData(ev.target).entries());
    const gesamtCent = parseBetrag(f.gesamt);
    const anteil = parseFloat(String(f.anteil).replace(",", "."));
    if (!(gesamtCent > 0)) return toast("Bitte einen gültigen Betrag angeben.", "fehler");
    if (!(anteil > 0 && anteil <= 100)) return toast("Der Anteil muss zwischen 1 und 100 % liegen.", "fehler");
    if (f.ende && f.ende < f.start) return toast("„Bis“ liegt vor „Ab“.", "fehler");
    const neu = {
      id: id || uuid(), bezeichnung: f.bezeichnung.trim(), partner: f.partner.trim(), kategorie: f.kategorie,
      gesamtCent, anteil, rhythmus: f.rhythmus, tag: Math.min(28, Math.max(1, parseInt(f.tag, 10) || 1)),
      start: f.start, ende: f.ende || null,
      bezahltVon: gbr ? f.bezahltVon : null,
      behandlung: gbr && f.bezahltVon !== "betrieb" ? f.behandlung : null,
    };
    busy("Speichere Vorlage …");
    try {
      await updateVorlagen(b, (data) => {
        const alt = data.vorlagen.find((x) => x.id === neu.id);
        if (alt) Object.assign(alt, neu, { erledigt: alt.erledigt || [] });
        else data.vorlagen.push({ ...neu, erledigt: [], angelegtVon: ichBin(), angelegtAm: new Date().toISOString() });
      });
      busy(null);
      toast("Vorlage gespeichert");
      zeigeVorlagen(b);
    } catch (e) { fehler(e); }
  });
}

function faelligeListe(b) {
  const d = S.data[b.key];
  return (d.vorlagen || []).flatMap((v) => faelligePerioden(v, heute()).map((p) => ({ v, p })));
}

function zeigeFaellige(b) {
  const f = faelligeListe(b);
  if (!f.length) { closeModal(); return toast("Keine fälligen Buchungen."); }
  modal(`
    <div class="kopf"><h2>${f.length} Buchung${f.length === 1 ? "" : "en"} fällig</h2><button class="link" data-act="modal-zu">Später</button></div>
    <p class="klein">${esc(S.data[b.key].config.name)} · Wiederkehrende Buchungen</p>
    <form id="faelligform">
      <ul class="faellig">${f.map((x, i) => `<li><label class="check"><input type="checkbox" name="f${i}" checked>
        <span><b>${esc(x.v.bezeichnung)}</b> · ${periodeText(x.p)}<br><small>${euro(Math.round((x.v.gesamtCent * x.v.anteil) / 100))}${x.v.behandlung === "sonderbetriebsausgabe" ? ` · SBA ${esc(x.v.bezahltVon)}` : ""}</small></span></label></li>`).join("")}</ul>
      <div class="aktionen">
        <button type="submit" class="primary" name="aktion" value="anlegen">Ausgewählte anlegen</button>
        <button type="submit" class="sekundaer" name="aktion" value="ueberspringen">Ausgewählte überspringen</button>
      </div>
    </form>`);
  modalEl.querySelector("#faelligform").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const aktion = ev.submitter && ev.submitter.value;
    const gewaehlt = f.filter((_, i) => ev.target[`f${i}`].checked);
    if (!gewaehlt.length) return toast("Nichts ausgewählt.", "fehler");
    if (aktion === "ueberspringen" && !confirm(`${gewaehlt.length} Buchung(en) überspringen? Sie werden danach nicht mehr vorgeschlagen.`)) return;
    try {
      if (aktion === "anlegen") await faelligeAnlegen(b, gewaehlt);
      await updateVorlagen(b, (data) => {
        for (const x of gewaehlt) {
          const v = data.vorlagen.find((y) => y.id === x.v.id);
          if (v) v.erledigt = [...new Set([...(v.erledigt || []), x.p])];
        }
      });
      busy(null);
      closeModal();
      toast(aktion === "anlegen" ? `${gewaehlt.length} Buchung(en) angelegt` : "Übersprungen");
      render();
    } catch (e) { fehler(e); }
  });
}

async function faelligeAnlegen(b, liste) {
  const d = S.data[b.key];
  let n = 0;
  for (const { v, p } of liste) {
    n++;
    busy(`Lege Buchung ${n} von ${liste.length} an …`);
    const datum = `${p}-${String(v.tag || 1).padStart(2, "0")}`;
    const e = {
      id: uuid(), art: "ausgabe", belegdatum: datum, zahlungsdatum: datum, status: "bezahlt",
      betragCent: Math.round((v.gesamtCent * v.anteil) / 100),
      gesamtCent: v.anteil < 100 ? v.gesamtCent : null, anteilProzent: v.anteil < 100 ? v.anteil : null,
      partner: v.partner, kategorie: v.kategorie, beschreibung: `${v.bezeichnung} ${periodeText(p)}`, rechnungsnr: "",
      bezahltVon: v.bezahltVon, behandlung: v.behandlung, gesellschafterin: "", entnahmeArt: null,
      eigenbeleg: true, eigenbelegGrund: "Wiederkehrende Buchung (Anteil aus privater Rechnung)", pauschale: null,
      vorlageId: v.id, periode: p, erfasstVon: ichBin(), erfasstAm: new Date().toISOString(), storniert: false, historie: [],
    };
    const jahr = datum.slice(0, 4);
    e.belegnr = naechsteBelegnr(d.journal, jahr);
    const blob = eigenbelegPdf(e, d.config, ichBin());
    const ordner = await G.ensurePath(b.driveId, b.itemId, [BELEGE_FOLDER, jahr]);
    const item = await G.uploadFile(b.driveId, ordner, dateiname(e, d.config.kurz), blob);
    e.datei = { id: item.id, name: item.name, webUrl: item.webUrl, driveId: b.driveId };
    await updateJournal(b, (j) => {
      if (j.eintraege.some((x) => x.vorlageId === v.id && x.periode === p && !x.storniert)) return; // schon angelegt
      if (j.eintraege.some((x) => x.belegnr === e.belegnr)) e.belegnr = naechsteBelegnr(j, jahr);
      j.eintraege.push(e);
    });
  }
  busy("Aktualisiere Excel-Kopie …");
  await excelSpiegeln(b);
}

const faelligGeprueft = new Set();
function pruefeFaelligBeimOeffnen() {
  const b = aktiv();
  if (!b || faelligGeprueft.has(b.key) || !S.data[b.key]) return;
  faelligGeprueft.add(b.key);
  if (faelligeListe(b).length) zeigeFaellige(b);
}

// ---------------------------------------------------------------------------
// Einstellungen
// ---------------------------------------------------------------------------
function renderEinstellungen(main) {
  const key = ls.get("sk_apikey", "");
  const modell = ls.get("sk_modell", KI_STANDARD);
  main.innerHTML = `
    <section class="card">
      <h2>Betriebe</h2>
      ${S.betriebe.length ? `<ul class="betriebe">${S.betriebe.map((b) => {
        const cfg = cfgVon(b);
        const admin = istAdmin(cfg);
        const ohneAdmins = cfg && (!Array.isArray(cfg.admins) || !cfg.admins.length);
        return `
        <li><div><b>${esc(b.name)}</b><small>${b.typ === "gbr" ? "GbR" : "Einzelunternehmen"} · Rolle: ${admin ? "Admin" : "Erfassen"}</small>
          ${ohneAdmins ? `<small class="warnung">Noch keine Admins festgelegt – bitte unter „Betriebsdaten“ eintragen.</small>` : ""}
          ${cfg && cfg.typ !== "gbr" && !cfg.inhaber && admin ? `<small class="warnung">Bitte unter „Betriebsdaten“ die Inhaber:in eintragen (für die Homeoffice-Grenze).</small>` : ""}</div>
          <div class="knoepfe">
          ${admin ? `<button class="link" data-act="cfg" data-key="${esc(b.key)}">Betriebsdaten</button>
          <button class="link" data-act="personen" data-key="${esc(b.key)}">Personen freischalten</button>` : ""}
          <button class="link" data-act="vorlagen" data-key="${esc(b.key)}">Wiederkehrende Buchungen</button>
          <button class="link rot" data-act="trennen" data-key="${esc(b.key)}">Trennen</button></div></li>`;
      }).join("")}</ul>`
        : `<p>Noch kein Betrieb verbunden.</p>`}
      <button class="primary" data-act="verbinden">＋ Betriebsordner verbinden</button>
      <p class="klein">Verbundene Betriebe werden in deinem OneDrive gemerkt und erscheinen auf allen deinen Geräten. „Trennen“ entfernt nur deine Verbindung – die Daten des Betriebs bleiben unverändert.</p>
    </section>
    <section class="card">
      <h2>KI-Auslesen</h2>
      <label>API-Schlüssel (Anthropic)<input id="apikey" type="password" value="${esc(key)}" placeholder="sk-ant-…" autocomplete="off"></label>
      <label>Modell<select id="modell">${KI_MODELLE.map((m) => opt(m.id, m.label, modell)).join("")}</select></label>
      <div class="aktionen"><button class="primary" data-act="ki-speichern">Speichern</button><button class="sekundaer" data-act="ki-testen">Testen</button></div>
      <p class="klein">Der Schlüssel wird nur auf diesem Gerät gespeichert.</p>
    </section>
    <section class="card">
      <h2>Konto</h2>
      <p>Angemeldet als <b>${esc(ichBin())}</b><br><small>${esc(S.account.username || "")}</small></p>
      <button class="sekundaer" data-act="logout">Abmelden</button>
      <p class="klein">Version ${VERSION}</p>
    </section>`;
}

function zeigeVerbinden() {
  modal(`
    <div class="kopf"><h2>Betriebsordner verbinden</h2><button class="link" data-act="modal-zu">Abbrechen</button></div>
    <p>Wo liegt der Ordner des Betriebs?</p>
    <button class="primary big" data-act="browse-mein">In meinem OneDrive suchen</button>
    <p class="oder">oder</p>
    <label>Freigabelink einfügen (für geteilte Ordner)<input id="sharelink" placeholder="https://1drv.ms/… oder https://onedrive.live.com/…"></label>
    <button class="sekundaer" data-act="browse-link">Link öffnen</button>
    <p class="klein">Den Freigabelink findest du in der Einladungs-E-Mail von OneDrive („Öffnen“-Button → Link kopieren) oder die Besitzerin erstellt ihn über „Teilen → Link kopieren“.</p>`);
}

async function browserStart(start) {
  S.browser = { stack: [start], ordner: [] };
  await browserLaden();
}

async function browserLaden() {
  const top = S.browser.stack[S.browser.stack.length - 1];
  modal(`<p><span class="spinner"></span> Lade Ordner …</p>`);
  try {
    S.browser.ordner = await G.listFolders(top.driveId, top.id);
    renderBrowser();
  } catch (e) { closeModal(); fehler(e); }
}

function renderBrowser() {
  const br = S.browser;
  const top = br.stack[br.stack.length - 1];
  modal(`
    <div class="kopf"><h2>Ordner wählen</h2><button class="link" data-act="modal-zu">Abbrechen</button></div>
    <div class="crumbs">${br.stack.map((s, i) => `<button class="link" data-act="crumb" data-i="${i}">${esc(s.name)}</button>`).join(" › ")}</div>
    <ul class="ordner">
      ${br.ordner.map((o, i) => `<li data-act="ordner" data-i="${i}">📁 ${esc(o.name)}${o.geteilt ? " <small>(geteilt)</small>" : ""}</li>`).join("") || `<li class="leer">Keine Unterordner</li>`}
    </ul>
    <div class="aktionen">
      <button class="primary" data-act="ordner-waehlen" ${top.id ? "" : "disabled"}>„${esc(top.name)}“ verwenden</button>
    </div>
    <p class="klein">Wähle den Betriebsordner selbst, z. B. „Privat“ oder „regulationwiseGbR“.</p>`);
}

async function ordnerGewaehlt() {
  const top = S.browser.stack[S.browser.stack.length - 1];
  closeModal();
  const vorhanden = S.betriebe.find((b) => b.itemId === top.id);
  if (vorhanden) { S.active = vorhanden.key; speichereBetriebe(); toast("Dieser Ordner ist bereits verbunden."); return render(); }
  busy("Prüfe Ordner …");
  try {
    const cfg = await G.readJson(top.driveId, top.id, CONFIG_FILE);
    busy(null);
    const b = { key: uuid(), driveId: top.driveId, itemId: top.id, ordnerName: top.name, name: top.name, kurz: top.name, typ: /gbr/i.test(top.name) ? "gbr" : "einzel" };
    if (cfg.data) {
      Object.assign(b, { name: cfg.data.name, kurz: cfg.data.kurz, typ: cfg.data.typ });
      S.betriebe.push(b);
      S.active = b.key;
      speichereBetriebe();
      await speichereVerbindungen();
      await ladeBetrieb(b, true);
      toast(`„${b.name}“ verbunden`);
      S.view = "erfassen";
      render();
    } else {
      // Neue Betriebe nur in einem Ordner im eigenen OneDrive anlegen (Besitzerin = erste Admin)
      const mein = await G.myDrive();
      if (mein.id !== top.driveId) {
        modal(`<div class="kopf"><h2>Noch nicht eingerichtet</h2><button class="link" data-act="modal-zu">Schließen</button></div>
          <p>Für den Ordner „${esc(top.name)}“ gibt es noch keine Betriebsdaten. Sie werden von einer Admin angelegt. Bitte melde dich bei ihr – danach kannst du den Ordner hier verbinden.</p>`);
        return;
      }
      zeigeConfig(b, true);
    }
  } catch (e) { fehler(e); }
}

function zeigeConfig(b, neu) {
  const c = (S.data[b.key] && S.data[b.key].config) || {
    name: /gbr/i.test(b.name) ? "regulation.wise GbR" : b.name,
    kurz: /gbr/i.test(b.name) ? "GbR" : b.name,
    typ: b.typ,
    steuernummer: "",
    kleinunternehmer: true,
    gesellschafter: [{ name: "", anteil: 50 }, { name: "", anteil: 50 }],
    admins: [meineMail()],
  };
  const ges = c.gesellschafter && c.gesellschafter.length ? c.gesellschafter : [{ name: "", anteil: 50 }, { name: "", anteil: 50 }];
  const admins = Array.isArray(c.admins) && c.admins.length ? c.admins : [meineMail()];
  modal(`
    <div class="kopf"><h2>${neu ? "Neuen Betrieb einrichten" : "Betriebsdaten"}</h2><button class="link" data-act="modal-zu">Abbrechen</button></div>
    ${neu ? `<p class="hinweis">In diesem Ordner gibt es noch keine Betriebsdaten. Sie werden einmalig angelegt und gelten für alle, die den Ordner nutzen.</p>` : ""}
    <form id="cfgform">
      <label>Name des Betriebs (Anzeige)<input name="name" value="${esc(c.name)}" required></label>
      <label>Kurzname für Dateinamen<input name="kurz" value="${esc(c.kurz)}" required></label>
      <label>Rechtsform<select name="typ">${opt("einzel", "Einzelunternehmen", c.typ)}${opt("gbr", "GbR", c.typ)}</select></label>
      <label>Steuernummer (optional)<input name="steuernummer" value="${esc(c.steuernummer || "")}"></label>
      <label class="check"><input type="checkbox" name="kleinunternehmer" ${c.kleinunternehmer !== false ? "checked" : ""}> Kleinunternehmerregelung (keine Umsatzsteuer)</label>
      <label data-einzel>Inhaber:in<input name="inhaber" value="${esc(c.inhaber || (S.account && S.account.name) || "")}"></label>
      <p data-einzel class="klein">Wird für die Homeoffice-Grenze (1.260 € je Person über alle Betriebe) und als Name bei Pauschalen verwendet.</p>
      <fieldset data-gbr>
        <legend>Gesellschafterinnen und Anteile</legend>
        ${ges.map((g, i) => `<div class="zwei"><label>Name<input name="g${i}name" value="${esc(g.name)}"></label><label>Anteil %<input name="g${i}anteil" inputmode="decimal" value="${esc(g.anteil)}"></label></div>`).join("")}
        <label>Fahrtkosten: Erstattung der GbR je km (€)<input name="fahrtSatz" inputmode="decimal" value="${esc(betragText(fahrtSatz(c)))}"></label>
        <p class="klein">Zusätzlich setzt die Fahrerin 0,30 €/km als Sonderbetriebsausgabe an. Ein geänderter Satz gilt nur für neu erfasste Fahrten.</p>
      </fieldset>
      <label>Admins (Microsoft-Konto, eine E-Mail-Adresse pro Zeile)
        <textarea name="admins" rows="3" autocapitalize="off" autocorrect="off" spellcheck="false">${esc(admins.join("\n"))}</textarea></label>
      <p class="klein">Admins dürfen Betriebsdaten ändern und Personen freischalten. Alle anderen mit Zugriff können Belege erfassen und das Journal sehen.</p>
      <div class="aktionen"><button type="submit" class="primary big">Speichern</button></div>
    </form>`);
  const form = modalEl.querySelector("#cfgform");
  const toggle = () => {
    form.querySelector("[data-gbr]").style.display = form.typ.value === "gbr" ? "" : "none";
    form.querySelectorAll("[data-einzel]").forEach((el) => (el.style.display = form.typ.value === "gbr" ? "none" : ""));
  };
  form.typ.addEventListener("change", toggle);
  toggle();
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const f = Object.fromEntries(new FormData(form).entries());
    const cfg = {
      ...c,
      name: f.name.trim(),
      kurz: f.kurz.trim().replace(/[\\/:*?"<>|#%\s]+/g, "-"),
      typ: f.typ,
      steuernummer: f.steuernummer.trim(),
      kleinunternehmer: !!f.kleinunternehmer,
      inhaber: f.typ === "gbr" ? undefined : (f.inhaber || "").trim(),
      fahrtErstattungCent: f.typ === "gbr" ? parseBetrag(f.fahrtSatz) : undefined,
      gesellschafter: f.typ === "gbr" ? ges.map((_, i) => ({ name: (f[`g${i}name`] || "").trim(), anteil: parseFloat(String(f[`g${i}anteil`]).replace(",", ".")) || 0 })).filter((g) => g.name) : [],
      admins: [...new Set(String(f.admins || "").split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter((x) => x.includes("@")))],
      geaendertVon: ichBin(),
      geaendertAm: new Date().toISOString(),
    };
    if (!cfg.admins.length) return toast("Bitte mindestens eine Admin-Adresse eintragen.", "fehler");
    if (!cfg.admins.includes(meineMail()) && !confirm("Deine eigene Adresse steht nicht in der Admin-Liste. Du kannst die Betriebsdaten danach nicht mehr ändern. Trotzdem speichern?")) return;
    if (cfg.typ === "gbr" && !(cfg.fahrtErstattungCent >= 0 && cfg.fahrtErstattungCent <= KM_PAUSCHALE_CENT)) return toast("Die Fahrtkosten-Erstattung muss zwischen 0,00 und 0,30 € je km liegen.", "fehler");
    if (cfg.typ !== "gbr" && !cfg.inhaber) return toast("Bitte Inhaber:in eintragen.", "fehler");
    if (cfg.typ === "gbr") {
      const summe = cfg.gesellschafter.reduce((s, g) => s + g.anteil, 0);
      if (cfg.gesellschafter.length < 2) return toast("Bitte beide Gesellschafterinnen eintragen.", "fehler");
      if (Math.abs(summe - 100) > 0.01) return toast("Die Anteile müssen zusammen 100 % ergeben.", "fehler");
    }
    busy("Speichere Betriebsdaten …");
    try {
      const etag = S.data[b.key] ? S.data[b.key].configEtag : null;
      const item = await G.writeJson(b.driveId, b.itemId, CONFIG_FILE, cfg, etag);
      Object.assign(b, { name: cfg.name, kurz: cfg.kurz, typ: cfg.typ });
      if (!S.betriebe.includes(b)) S.betriebe.push(b);
      S.active = b.key;
      speichereBetriebe();
      await speichereVerbindungen();
      await ladeBetrieb(b, true);
      S.data[b.key].configEtag = item && item.eTag;
      busy(null);
      closeModal();
      toast("Betriebsdaten gespeichert");
      if (neu) S.view = "erfassen";
      render();
    } catch (e) {
      if (e.status === 412) return fehler(new Error("Die Betriebsdaten wurden inzwischen von jemand anderem geändert. Bitte neu öffnen."));
      fehler(e);
    }
  });
}

// ---------------------------------------------------------------------------
// Personen freischalten (nur Admins)
// ---------------------------------------------------------------------------
function personAus(p) {
  const u = (p.grantedToV2 && p.grantedToV2.user) || (p.grantedTo && p.grantedTo.user) || null;
  const ids = (p.grantedToIdentitiesV2 || p.grantedToIdentities || []).map((x) => x.user).filter(Boolean);
  const name = (u && (u.displayName || u.email)) || ids.map((x) => x.displayName || x.email).join(", ") || (p.invitation && p.invitation.email) || "";
  const email = (u && u.email) || (ids[0] && ids[0].email) || (p.invitation && p.invitation.email) || "";
  return { name, email };
}

async function zeigePersonen(b) {
  busy("Lade Freigaben …");
  let perms = [];
  try { perms = await G.listPermissions(b.driveId, b.itemId); } catch (e) { busy(null); return fehler(e); }
  busy(null);
  const cfg = cfgVon(b);
  const admins = (cfg && cfg.admins) || [];
  const zeilen = perms.map((p) => {
    const roles = p.roles || [];
    const { name, email } = personAus(p);
    if (roles.includes("owner")) return `<li><div><b>${esc(name || "Besitzerin")}</b><small>Besitzerin</small></div></li>`;
    if (p.link && !name) return `<li><div><b>Freigabelink</b><small>${esc(p.link.scope || "")} · ${roles.includes("write") ? "bearbeiten" : "ansehen"}</small></div>
      ${p.inheritedFrom ? "" : `<button class="link rot" data-act="perm-weg" data-id="${esc(p.id)}" data-key="${esc(b.key)}">Entfernen</button>`}</li>`;
    const istAdm = email && admins.includes(email.toLowerCase());
    return `<li><div><b>${esc(name || email || "Unbekannt")}</b><small>${roles.includes("write") ? "darf erfassen" : "nur ansehen"}${istAdm ? " · Admin" : ""}${p.inheritedFrom ? " · über übergeordneten Ordner" : ""}</small></div>
      ${p.inheritedFrom ? "" : `<button class="link rot" data-act="perm-weg" data-id="${esc(p.id)}" data-key="${esc(b.key)}">Entfernen</button>`}</li>`;
  });
  modal(`
    <div class="kopf"><h2>Personen · ${esc(b.name)}</h2><button class="link" data-act="modal-zu">Schließen</button></div>
    <h3>Zugriff haben</h3>
    <ul class="betriebe">${zeilen.join("") || `<li class="leer">Noch niemand freigeschaltet</li>`}</ul>
    <h3>Person freischalten</h3>
    <form id="einladen">
      <label>E-Mail-Adresse ihres Microsoft-Kontos<input name="email" type="email" required autocapitalize="off" placeholder="name@beispiel.de"></label>
      <div class="aktionen"><button type="submit" class="primary">Freischalten und Einladung erstellen</button></div>
    </form>
    <p class="klein">OneDrive schickt der Person eine E-Mail. Zusätzlich bekommst du einen Einladungslink für die App, den du ihr schickst.</p>
    <button class="link" data-act="nur-link" data-key="${esc(b.key)}">Nur Einladungslink erzeugen (für Personen, die schon Zugriff haben)</button>`);
  modalEl.querySelector("#einladen").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const email = ev.target.email.value.trim();
    busy("Schalte frei …");
    try {
      const res = await G.invite(b.driveId, b.itemId, email, `Du wurdest für „${b.name}“ in der App Schuhkarton Steuer freigeschaltet.`);
      const p = res && res.value && res.value[0];
      const shareUrl = p && p.link && p.link.webUrl;
      busy(null);
      zeigeEinladungslink(b, einladungsLink(b, shareUrl), email);
    } catch (e) { fehler(e); }
  });
}

function zeigeEinladungslink(b, link, email) {
  const text = `Hallo! Ich habe dich für „${b.name}“ in unserer Beleg-App „Schuhkarton Steuer“ freigeschaltet.\n\n1. Öffne die E-Mail von OneDrive und tippe auf „Öffnen“ (mit deinem Microsoft-Konto anmelden).\n2. Öffne dann diesen Link und melde dich an:\n${link}\n\nTipp: Auf dem Handy die App danach über „Zum Home-Bildschirm“ hinzufügen.`;
  modal(`
    <div class="kopf"><h2>Einladung</h2><button class="link" data-act="modal-zu">Fertig</button></div>
    ${email ? `<p>✓ <b>${esc(email)}</b> hat jetzt Zugriff auf „${esc(b.name)}“ und bekommt eine E-Mail von OneDrive.</p>` : ""}
    <p>Schick ihr zusätzlich diese Nachricht:</p>
    <textarea id="einladungstext" rows="9" readonly>${esc(text)}</textarea>
    <div class="aktionen">
      <button class="primary" data-act="text-kopieren">Text kopieren</button>
      ${navigator.share ? `<button class="sekundaer" data-act="text-teilen">Teilen …</button>` : ""}
    </div>`);
}

async function entfernePerm(b, permId) {
  if (!confirm("Zugriff dieser Person auf den Ordner entfernen? Sie kann den Betrieb dann nicht mehr öffnen.")) return;
  busy("Entferne Freigabe …");
  await G.deletePermission(b.driveId, b.itemId, permId);
  busy(null);
  toast("Freigabe entfernt");
  await zeigePersonen(b);
}

// ---------------------------------------------------------------------------
// Ereignisse
// ---------------------------------------------------------------------------
const camInput = document.getElementById("cam");
const dateiInput = document.getElementById("dateien");

camInput.addEventListener("change", () => {
  const files = [...camInput.files];
  camInput.value = "";
  if (files.length) fotosHinzufuegen(files).catch(fehler);
});
dateiInput.addEventListener("change", () => {
  const files = [...dateiInput.files];
  dateiInput.value = "";
  if (!files.length) return;
  S.queue.push(...files);
  if (!S.draft) naechsteDatei().catch(fehler);
  else { sichereEntwurfsWerte(); render(); }
});

document.addEventListener("submit", (ev) => {
  const form = ev.target;
  if (form.id !== "f") return;
  ev.preventDefault();
  if (form.dataset.reise) speichereReise(form);
  else if (form.dataset.editId) speichereBearbeitung(form);
  else speichereNeu(form);
});

document.addEventListener("change", (ev) => {
  const t = ev.target;
  if (t.dataset.act === "jahr") { S.jahr = t.value; render(); }
  if (t.dataset.flt) { S.filter[t.dataset.flt] = t.value; render(); }
  if (t.dataset.fltCheck) { S.filter[t.dataset.fltCheck] = t.checked; render(); }
});
document.addEventListener("input", (ev) => {
  const t = ev.target;
  if (t.dataset.flt === "q") {
    S.filter.q = t.value;
    const pos = t.selectionStart;
    render();
    const neu = document.querySelector('[data-flt="q"]');
    if (neu) { neu.focus(); neu.setSelectionRange(pos, pos); }
  }
});

document.addEventListener("click", async (ev) => {
  const el = ev.target.closest("[data-act]");
  if (!el || el.tagName === "SELECT") return;
  const act = el.dataset.act;
  try {
    switch (act) {
      case "login": await G.login(); break;
      case "logout": if (confirm("Wirklich abmelden?")) await G.logout(); break;
      case "view":
        if (S.view === "erfassen") sichereEntwurfsWerte();
        S.view = el.dataset.view; render(); break;
      case "betrieb":
        if (S.draft && !confirm("Der angefangene Beleg wird verworfen. Fortfahren?")) return;
        S.draft = null; S.queue = [];
        S.active = el.dataset.key; speichereBetriebe();
        busy("Lade …"); await ladeBetrieb(aktiv(), true); busy(null); render(); pruefeFaelligBeimOeffnen(); break;
      case "foto": camInput.click(); break;
      case "datei": dateiInput.click(); break;
      case "ohne": neuerEntwurf("ohne"); render(); break;
      case "reise": neueReise(); render(); break;
      case "reise-beleg": sichereReiseWerte(); reiseTyp = el.dataset.typ; reiseInput.click(); break;
      case "reise-beleg-weg": sichereReiseWerte(); S.draft.belege.splice(+el.dataset.i, 1); render(); break;
      case "reise-bearbeiten": reiseBearbeiten(el.dataset.id); break;
      case "reise-detail": zeigeReise(el.dataset.id); break;
      case "reise-ohne": sichereReiseWerte(); S.draft.belege.push({ id: uuid(), ohne: true, typ: "neben", pages: [], pdfBlob: null, pdfName: "", betrag: "", datum: (S.draft.values && S.draft.values.abDatum) || "", partner: "", bezahltVon: "betrieb", behandlung: "sonderbetriebsausgabe", grund: "Originalbeleg verloren", grundText: "", ki: {} }); render(); break;
      case "reise-storno": storniereReise(el.dataset.id); break;
      case "reise-loeschen": loescheReise(el.dataset.id); break;
      case "fahrten-abrechnen": zeigeFahrtenAbrechnen(el.dataset.name); break;
      case "fahrtenliste": zeigeFahrtenliste(); break;
      case "loeschen": loesche(el.dataset.id); break;
      case "aktualisieren": aktualisieren(); break;
      case "neu-laden": location.reload(); break;
      case "loeschprotokoll": zeigeLoeschprotokoll(); break;
      case "gewinn-auszahlen": zeigeGewinnAuszahlen(); break;
      case "verwerfen":
        if (confirm(S.draft && S.draft.mode === "reise" ? (S.draft.edit ? "Änderungen an der Reise verwerfen?" : "Diese Reise verwerfen?") : "Diesen Beleg verwerfen?")) { S.draft = null; render(); if (S.queue.length) naechsteDatei(); }
        break;
      case "seite-weg": sichereEntwurfsWerte(); S.draft.pages.splice(+el.dataset.i, 1); render(); break;
      case "ki": kiStarten(); break;
      case "detail": zeigeDetail(el.dataset.id); break;
      case "bearbeiten": zeigeBearbeiten(el.dataset.id); break;
      case "storno": await storniere(el.dataset.id); break;
      case "modal-zu": closeModal(); break;
      case "verbinden": zeigeVerbinden(); break;
      case "browse-mein": {
        const d = await G.myDrive();
        await browserStart({ name: "Mein OneDrive", driveId: d.id, id: null });
        break;
      }
      case "browse-link": {
        const url = document.getElementById("sharelink").value;
        if (!/^https?:\/\//.test(url)) return toast("Bitte einen vollständigen Link einfügen.", "fehler");
        busy("Öffne Freigabe …");
        const start = await G.resolveShareLink(url);
        busy(null);
        await browserStart(start);
        break;
      }
      case "crumb": S.browser.stack = S.browser.stack.slice(0, +el.dataset.i + 1); await browserLaden(); break;
      case "ordner": S.browser.stack.push(S.browser.ordner[+el.dataset.i]); await browserLaden(); break;
      case "ordner-waehlen": await ordnerGewaehlt(); break;
      case "cfg": {
        const b = S.betriebe.find((x) => x.key === el.dataset.key);
        busy("Lade …"); await ladeBetrieb(b, true); busy(null);
        zeigeConfig(b, false); break;
      }
      case "trennen": {
        const b = S.betriebe.find((x) => x.key === el.dataset.key);
        if (!confirm(`Verbindung zu „${b.name}“ auf diesem Gerät entfernen?`)) return;
        S.betriebe = S.betriebe.filter((x) => x !== b);
        if (S.active === b.key) S.active = S.betriebe[0] ? S.betriebe[0].key : null;
        speichereBetriebe(); await speichereVerbindungen(); render(); break;
      }
      case "personen": await zeigePersonen(S.betriebe.find((x) => x.key === el.dataset.key)); break;
      case "ausgleich-info": { const i = el.querySelector(".ausgleich-info"); if (i) i.hidden = !i.hidden; break; }
      case "euer-zeile": zeigeEuerZeile(el.dataset.id); break;
      case "euer-pdf": await euerExport(); break;
      case "pdf-teilen": try { await navigator.share({ files: [S.letztesPdf], title: S.letztesPdf.name }); } catch (_) {} break;
      case "vorlagen": { const b = S.betriebe.find((x) => x.key === el.dataset.key); busy("Lade …"); await ladeBetrieb(b, true); busy(null); zeigeVorlagen(b); break; }
      case "vorlage-neu": zeigeVorlageForm(S.betriebe.find((x) => x.key === el.dataset.key), null); break;
      case "vorlage-edit": zeigeVorlageForm(S.betriebe.find((x) => x.key === el.dataset.key), el.dataset.id); break;
      case "vorlage-weg": {
        const b = S.betriebe.find((x) => x.key === el.dataset.key);
        if (!confirm("Vorlage löschen? Bereits angelegte Buchungen bleiben erhalten.")) return;
        busy("Lösche …");
        await updateVorlagen(b, (data) => { data.vorlagen = data.vorlagen.filter((v) => v.id !== el.dataset.id); });
        busy(null); zeigeVorlagen(b); break;
      }
      case "faellige": zeigeFaellige(S.betriebe.find((x) => x.key === el.dataset.key)); break;
      case "perm-weg": await entfernePerm(S.betriebe.find((x) => x.key === el.dataset.key), el.dataset.id); break;
      case "nur-link": {
        const b = S.betriebe.find((x) => x.key === el.dataset.key);
        zeigeEinladungslink(b, einladungsLink(b), null); break;
      }
      case "text-kopieren": {
        const t = document.getElementById("einladungstext");
        try { await navigator.clipboard.writeText(t.value); } catch (_) { t.select(); document.execCommand("copy"); }
        toast("Text kopiert"); break;
      }
      case "text-teilen":
        try { await navigator.share({ text: document.getElementById("einladungstext").value }); } catch (_) {}
        break;
      case "einladung-retry": closeModal(); await einladungAnnehmen(); break;
      case "einladung-abbrechen": ls.set("sk_einladung", null); closeModal(); break;
      case "ki-speichern":
        ls.set("sk_apikey", document.getElementById("apikey").value.trim());
        ls.set("sk_modell", document.getElementById("modell").value);
        toast("KI-Einstellungen gespeichert"); break;
      case "ki-testen": {
        const k = document.getElementById("apikey").value.trim();
        if (!k) return toast("Bitte zuerst einen Schlüssel eintragen.", "fehler");
        busy("Teste Verbindung …");
        await kiTest(k, document.getElementById("modell").value);
        busy(null); toast("Verbindung zur KI funktioniert ✓"); break;
      }
    }
  } catch (e) { fehler(e); }
});

// Daten frisch aus OneDrive laden (z. B. nach Buchungen anderer Personen)
async function aktualisieren() {
  const b = aktiv();
  if (!b) return;
  busy("Aktualisiere …");
  try {
    for (const x of S.betriebe) { try { await ladeBetrieb(x, true); } catch (e) { if (x === b) throw e; } }
    busy(null);
    toast("Aktualisiert");
    render();
    pruefeVersion();
  } catch (err) { fehler(err); }
}

// Neue App-Version auf GitHub? → Hinweis mit Knopf zum Neuladen
let neueVersion = null;
async function pruefeVersion() {
  try {
    const res = await fetch(`version.json?t=${Date.now()}`, { cache: "no-store" });
    if (!res.ok) return;
    const { version } = await res.json();
    if (version && version !== VERSION && neueVersion !== version) {
      neueVersion = version;
      const el = document.getElementById("update-hinweis");
      if (el) { el.hidden = false; el.querySelector("span").textContent = `Neue Version ${version} verfügbar.`; }
    }
  } catch (_) { /* offline o. Ä.: still bleiben */ }
}
setInterval(pruefeVersion, 10 * 60 * 1000);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") pruefeVersion(); });

// Schutzregel (Content Security Policy): blockierte Adressen sichtbar machen, damit fehlende
// Microsoft-Adressen schnell auffallen
const blockiert = new Set();
document.addEventListener("securitypolicyviolation", (ev) => {
  console.warn("Blockiert:", ev.blockedURI, ev.violatedDirective);
  if (/^https?:/.test(ev.blockedURI || "")) {
    let host = ev.blockedURI;
    try { host = new URL(ev.blockedURI).host; } catch (_) {}
    blockiert.add(`${host} (${String(ev.effectiveDirective || ev.violatedDirective).split(" ")[0]})`);
    toast(`Sicherheitsregel hat blockiert: ${[...blockiert].join(", ")}. Bitte diese Meldung an Claude weitergeben.`, "fehler");
  }
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
(async function start() {
  try {
    S.account = await G.initAuth();
  } catch (e) {
    console.error(e);
    toast("Anmeldung fehlgeschlagen: " + e.message, "fehler");
  }
  if (S.account) {
    busy("Prüfe Anmeldung …");
    try { await G.anmeldungPruefen(); } catch (e) {
      // abgelaufen → die App ist bereits auf dem Weg zu Microsoft und kommt gleich zurück
      if (e.umleitung) { busy("Anmeldung wird erneuert …"); return; }
      console.warn(e);
    }
    busy("Lade Daten …");
    await ladeVerbindungen();
    if (!aktiv() && S.betriebe.length) { S.active = S.betriebe[0].key; speichereBetriebe(); }
    for (const b of S.betriebe) {
      try { await ladeBetrieb(b, true); } catch (e) {
        console.warn(e);
        if (e.umleitung) { busy("Anmeldung wird erneuert …"); return; }
        toast(`„${b.name}“ konnte nicht geladen werden: ${e.message || e}`, "fehler");
      }
    }
    busy(null);
    if (!aktiv()) S.view = "einstellungen";
  }
  render();
  pruefeVersion();
  if (S.account && ls.get("sk_einladung", null)) await einladungAnnehmen();
  else if (S.account) pruefeFaelligBeimOeffnen();
})();
