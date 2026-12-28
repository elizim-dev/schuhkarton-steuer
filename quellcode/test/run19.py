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

SHOT = os.path.join(ROOT, "test", "shots19"); os.makedirs(SHOT, exist_ok=True)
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
        verbinde(["Steuer", "Schuhkarton_Steuer", "regulationwiseGbR"], "regulation.wise GbR", "GbR", "gbr", ["Elizabeth Zimmermann", "Janina Ihbe"])
        ohne("einnahme", "1200", "Kunde Workshop", "Betriebseinnahmen (Kleinunternehmer)")
        ohne("ausgabe", "30", "Software AG", "Software, Abos, Lizenzen")
        ohne("ausgabe", "50", "Buchladen", "Fachliteratur", extra=lambda: (page.select_option("select[name=bezahltVon]", "Janina Ihbe"), page.wait_for_timeout(100)))
        ohne("einlage", "500", extra=lambda: page.select_option("select[name=gesellschafterin]", "Elizabeth Zimmermann"))
        # Reise Elizabeth + Mitreisende Janina, Verpflegung
        page.click("nav >> text=Erfassen"); page.click("button[data-act=reise]"); page.wait_for_timeout(300)
        page.fill("input[name=ziel]", "Rostock"); page.fill("input[name=anlass]", "Workshop")
        page.fill("input[name=abDatum]", "2026-11-10"); page.fill("input[name=abZeit]", "07:30")
        page.fill("input[name=anDatum]", "2026-11-10"); page.fill("input[name=anZeit]", "19:00")
        page.check("[data-mit='Janina Ihbe'] input"); page.check("input[name=mitVerpfl]")
        page.click("form#f button[type=submit]"); page.wait_for_timeout(2000)
        # Reise nur Elizabeth
        page.click("nav >> text=Erfassen"); page.click("button[data-act=reise]"); page.wait_for_timeout(300)
        page.fill("input[name=ziel]", "Leipzig"); page.fill("input[name=anlass]", "Kunde")
        page.fill("input[name=abDatum]", "2026-11-20"); page.fill("input[name=abZeit]", "07:30")
        page.fill("input[name=anDatum]", "2026-11-20"); page.fill("input[name=anZeit]", "19:00")
        page.check("input[name=mitVerpfl]")
        page.click("form#f button[type=submit]"); page.wait_for_timeout(2000)
        page.click("nav >> text=Journal"); page.wait_for_timeout(400)
        out["optionen"] = page.evaluate("() => [...document.querySelectorAll('select[data-flt=person] option')].map(o=>o.value+'='+o.textContent)")
        res = {}
        for p_ in ["", "Elizabeth Zimmermann", "Janina Ihbe"]:
            page.select_option("select[data-flt=person]", p_); page.wait_for_timeout(250)
            res[p_ or "alle"] = page.inner_text("ul.liste") if page.locator("ul.liste").count() else "(leer)"
        page.select_option("select[data-flt=art]", "privat"); page.wait_for_timeout(250)
        res["Janina+privat"] = page.inner_text("ul.liste") if page.locator("ul.liste").count() else "(leer)"
        out["filter"] = res
        page.locator("div.filter").screenshot(path=f"{SHOT}/02-filterleiste.png")
        b.close()
    except Exception as ex:
        errors.append("TEST ABGEBROCHEN: " + str(ex)[:300]); page.screenshot(path=f"{SHOT}/fehler.png", full_page=True)
srv.terminate()
print(json.dumps({"errors": errors, "dialogs": dialogs}, indent=1, ensure_ascii=False))
for k, v in out.items():
    print("==", k, "==\n", v if isinstance(v, str) else json.dumps(v, ensure_ascii=False, indent=1))
