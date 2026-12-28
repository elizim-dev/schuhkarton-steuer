import base64, json, os, subprocess, sys, time, shutil
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
T = os.path.join(ROOT, "test", "build")
shutil.rmtree(T, ignore_errors=True)
shutil.copytree(os.path.join(ROOT, "dist"), T)
os.makedirs(os.path.join(T, "src"), exist_ok=True)
for f in os.listdir(os.path.join(ROOT, "src")):
    shutil.copy(os.path.join(ROOT, "src", f), os.path.join(T, "src", f))
shutil.copy(os.path.join(ROOT, "test", "mock-graph.js"), os.path.join(T, "src", "graph.js"))
subprocess.run(["npx", "esbuild", os.path.join(T, "src", "main.js"), "--bundle", "--format=iife",
                "--outfile=" + os.path.join(T, "app.js"), "--log-level=warning"], check=True, cwd=ROOT)
with open(os.path.join(T, "index.html")) as fh:
    html = fh.read().replace("app.js?v=1.9.0", "app.js")
assert "Content-Security-Policy" in html
open(os.path.join(T, "index.html"), "w").write(html)

srv = subprocess.Popen([sys.executable, "-m", "http.server", "8765", "--directory", T], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1)

SHOT = os.path.join(ROOT, "test", "shots18"); os.makedirs(SHOT, exist_ok=True)
errors, dialogs, csp = [], [], []
out = {}
with sync_playwright() as p:
    b = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-sandbox"])
    ctx = b.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True, locale="de-DE")
    ctx.add_init_script("""
      document.addEventListener('securitypolicyviolation', e => { (window.__csp = window.__csp || []).push(e.violatedDirective + ' ' + e.blockedURI); });
      const F = window.File; window.File = class extends F { constructor(...a) { super(...a); window.__lastFile = this; } };
    """)
    page = ctx.new_page()
    page.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
    page.on("console", lambda m: m.type == "error" and errors.append("console: " + m.text))
    def on_dialog(d):
        dialogs.append(d.type + ": " + d.message[:100].replace("\n", " | ")); d.accept("x")
    page.on("dialog", on_dialog)
    U = "http://localhost:8765/"
    ki = {"art": "ausgabe", "belegdatum": "2026-11-20", "betrag": 89.9, "waehrung": "EUR", "partner": "Deutsche Bahn", "rechnungsnr": "", "kategorie": "Reisekosten", "beschreibung": "", "bezahlt": True, "zahlungsdatum": "2026-11-20", "begruendung": "Restaurant", "unsicher": []}
    page.route("https://api.anthropic.com/**", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"content": [{"type": "tool_use", "id": "t", "name": "beleg_daten", "input": ki}]})))
    page.goto(U); page.evaluate("localStorage.clear(); localStorage.setItem('sk_apikey', JSON.stringify('sk-test'))"); page.reload(); page.wait_for_timeout(600)

    def verbinde(pfad, name, kurz, typ="einzel", ges=None, inhaber=None):
        page.click("nav >> text=Einstellungen")
        page.click("text=Betriebsordner verbinden"); page.click("text=In meinem OneDrive suchen")
        for x in pfad: page.click(f"ul.ordner li:has-text('{x}')")
        page.click("button:has-text('verwenden')"); page.wait_for_timeout(400)
        page.fill("#cfgform input[name=name]", name); page.fill("#cfgform input[name=kurz]", kurz)
        page.select_option("#cfgform select[name=typ]", typ)
        if inhaber: page.fill("#cfgform input[name=inhaber]", inhaber)
        if ges: page.fill("#cfgform input[name=g0name]", ges[0]); page.fill("#cfgform input[name=g1name]", ges[1])
        page.click("#cfgform button[type=submit]"); page.wait_for_timeout(600)

    def ohne(art, betrag, partner="", kat=None, beschr="", extra=None):
        page.click("nav >> text=Erfassen"); page.click("text=Ohne Beleg"); page.select_option("select[name=art]", art)
        if betrag: page.fill("input[name=betrag]", betrag)
        if partner: page.fill("input[name=partner]", partner)
        if kat: page.select_option("select[name=kategorie]", kat)
        if beschr: page.fill("input[name=beschreibung]", beschr)
        if extra: extra()
        page.click("form#f button[type=submit]"); page.wait_for_timeout(900)
        return page.inner_text("#toast")


    try:
        bon_path = os.path.join(ROOT, "test", "bon.jpg")
        verbinde(["Steuer", "Schuhkarton_Steuer", "regulationwiseGbR"], "regulation.wise GbR", "GbR", "gbr", ["Elizabeth Zimmermann", "Janina Ihbe"])
        def reise_basis(ziel, ab, abz, an, anz):
            page.click("nav >> text=Erfassen"); page.click("button[data-act=reise]"); page.wait_for_timeout(300)
            page.fill("input[name=ziel]", ziel); page.fill("input[name=anlass]", "Workshop")
            page.fill("input[name=abDatum]", ab); page.fill("input[name=abZeit]", abz)
            page.fill("input[name=anDatum]", an); page.fill("input[name=anZeit]", anz)
        reise_basis("Rostock", "2026-11-10", "07:30", "2026-11-11", "19:00")
        out["mit_sichtbar"] = page.evaluate("() => [...document.querySelectorAll('[data-mit]')].map(l => l.dataset.mit + ':' + l.style.display)")
        page.check("[data-mit='Janina Ihbe'] input")
        page.check("input[name=mitPkw]"); page.fill("input[name=start]", "Berlin"); page.fill("input[name=km]", "100")
        out["mitfahrerin_auto"] = page.eval_on_selector("select[name=mitfahrerin]", "e => e.value")
        page.check("input[name=mitVerpfl]"); page.check("input[name=hotelFrueh]")
        page.click("button[data-act=reise-ohne]"); page.wait_for_timeout(300)
        page.fill("input[name=b0_betrag]", "8"); page.fill("input[name=b0_partner]", "Parkhaus Uni")
        page.select_option("select[name=b0_grund]", "Sonstiges"); page.wait_for_timeout(100)
        out["grundtext_sichtbar"] = page.eval_on_selector("[data-show=b0_gt]", "e => getComputedStyle(e).display")
        page.fill("input[name=b0_grundText]", "Parkautomat defekt")
        page.select_option("select[name=b0_bezahltVon]", "Janina Ihbe"); page.wait_for_timeout(200)
        out["summe"] = page.inner_text("[data-lbl=summe]")
        page.screenshot(path=f"{SHOT}/01-reise.png", full_page=True)
        page.click("form#f button[type=submit]"); page.wait_for_timeout(2500)
        out["toast"] = page.inner_text("#toast")
        page.click("nav >> text=Journal"); page.wait_for_timeout(400)
        out["journal"] = page.inner_text("ul.liste")
        out["gesellschafter"] = page.inner_text("section.card:nth-of-type(3)")
        page.click("li.reise"); page.wait_for_timeout(300)
        out["detail"] = page.inner_text("#modal")
        page.screenshot(path=f"{SHOT}/02-detail.png", full_page=True)
        # Bearbeiten: Rückkehr später, Janina abwählen -> Fehler; dann wieder an
        page.click("#modal >> text=Reise bearbeiten"); page.wait_for_timeout(400)
        out["edit_mit"] = page.evaluate("() => [...document.querySelectorAll('[data-mit] input')].map(x => x.value + ':' + x.checked)")
        page.uncheck("[data-mit='Janina Ihbe'] input"); page.click("form#f button[type=submit]"); page.wait_for_timeout(600)
        out["edit_fehler"] = page.inner_text("#toast")
        page.check("[data-mit='Janina Ihbe'] input"); page.check("input[data-mahl='2026-11-11|m']")
        page.click("form#f button[type=submit]"); page.wait_for_timeout(2000)
        out["edit_toast"] = page.inner_text("#toast")
        page.click("nav >> text=Journal"); page.wait_for_timeout(300)
        out["journal2"] = page.inner_text("ul.liste")
        # Kollision Janina
        reise_basis("Hamburg", "2026-11-11", "06:00", "2026-11-11", "18:00")
        page.select_option("select[name=person]", "Janina Ihbe"); page.check("input[name=mitVerpfl]"); page.wait_for_timeout(200)
        page.click("form#f button[type=submit]"); page.wait_for_timeout(700)
        out["kollision"] = page.inner_text("#toast")
        page.click("text=Verwerfen")
        # PDF des Eigenbelegs ohne Beleg
        names = page.evaluate("(window.__uploads||[]).map(u=>u.name)")
        out["uploads"] = names
        nm = [n for n in names if "Parkhaus" in n][0]
        b64 = page.evaluate("async (n) => { const f = window.__blobs[n]; const b = new Uint8Array(await f.arrayBuffer()); let s=''; for (const x of b) s += String.fromCharCode(x); return btoa(s); }", nm)
        open("/tmp/ohne18.pdf", "wb").write(base64.b64decode(b64))
        nm = [n for n in names if "Verpflegung-Janina" in n][0]
        b64 = page.evaluate("async (n) => { const f = window.__blobs[n]; const b = new Uint8Array(await f.arrayBuffer()); let s=''; for (const x of b) s += String.fromCharCode(x); return btoa(s); }", nm)
        open("/tmp/vpj18.pdf", "wb").write(base64.b64decode(b64))
        # Ganze Reise stornieren, dann löschen
        page.click("nav >> text=Journal"); page.wait_for_timeout(300)
        page.click("li.reise:has-text('Rostock')"); page.wait_for_timeout(300)
        page.click("#modal >> text=Ganze Reise stornieren"); page.wait_for_timeout(1500)
        out["storno_toast"] = page.inner_text("#toast")
        page.check("[data-flt-check=storno]"); page.wait_for_timeout(300)
        out["journal_storno"] = page.inner_text("ul.liste")
        page.click("li.reise:has-text('Rostock')"); page.wait_for_timeout(300)
        out["detail_storno_buttons"] = page.evaluate("() => [...document.querySelectorAll('#modal .aktionen button')].map(b=>b.textContent.trim())")
        page.click("#modal >> text=Ganze Reise löschen"); page.wait_for_timeout(2000)
        out["loesch_toast"] = page.inner_text("#toast")
        out["journal_nach_loeschen"] = page.inner_text("main")[-400:]
        page.click("text=Löschprotokoll ansehen"); page.wait_for_timeout(500)
        out["protokoll"] = page.inner_text("#modal")[:600]
        b.close()
    except Exception as ex:
        errors.append("TEST ABGEBROCHEN: " + str(ex)[:300]); page.screenshot(path=f"{SHOT}/fehler.png", full_page=True)
srv.terminate()
print(json.dumps({"errors": errors, "dialogs": dialogs}, indent=1, ensure_ascii=False))
for k, v in out.items():
    print("==", k, "==\n", v if isinstance(v, str) else json.dumps(v, ensure_ascii=False))
