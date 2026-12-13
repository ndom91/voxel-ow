"""Fetch landmark info (Wikipedia, Wikidata, Wikimedia Commons) for the viewer.

Writes data/landmarks.json, which is checked in so builds stay offline and
reproducible. Run it again to refresh the texts and images:

    uv run pipeline/fetch_wiki.py           # refresh data/landmarks.json
    uv run pipeline/fetch_wiki.py --survey  # also list every candidate found

Discovery (logged with --survey): German Wikipedia geosearch around the
village, Wikidata items within 1.2 km (SPARQL wikibase:around), and the
Ober-Wöllstadt rows of "Liste der Kulturdenkmäler in Wöllstadt". From those,
SPEC below picks the landmarks inside the 1.6 km crop and says which
sentences of which article become the summary. Nothing is written by hand:
summaries are whole sentences copied from the article, facts come from
Wikidata or a list row (or are checked to appear in the article text), and a
spec that no longer matches its source fails loudly instead of drifting.

Language: German throughout (none of these places has an English article).

Licences: Wikipedia text CC BY-SA 4.0 (attribute + link), Wikidata CC0,
Commons images under their own licence (stored per image, with the file
page). DenkXweb texts are not open-licensed, so they are only linked.

Hand overrides: an entry's "curated" object is kept across refreshes and
wins over the fetched fields in the viewer. Say where a curated value comes
from in curated["note"].
"""

from __future__ import annotations

import argparse
import html
import json
import math
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from common import CENTER, CROP_M, ROOT

OUT = ROOT / "data/landmarks.json"
UA = "voxel-diorama/0.1"  # generic on purpose: no personal details
WP = "https://de.wikipedia.org"
WP_API = f"{WP}/w/api.php"
CC_BY_SA = {"licence": "CC BY-SA 4.0", "licence_url": "https://creativecommons.org/licenses/by-sa/4.0/deed.de"}
CC0 = {"licence": "CC0 1.0", "licence_url": "https://creativecommons.org/publicdomain/zero/1.0/deed.de"}
DENKMAL_LIST = "Liste der Kulturdenkmäler in Wöllstadt"
VERTRIEBEN_LIST = "Liste der Vertriebenendenkmale in Hessen (R–Z)"

# Each landmark: where its text, facts, image and position come from, and how
# the build finds it on the map (POI labels to make clickable, footprint).
#   summary: [(section, [sentence indices])], section "" = the intro.
#   checked_facts: (label, value, needle): shown only if `needle` occurs in
#     the article text, so a fact can't outlive its source.
#   labels: POI labels (text, kind) within near_m of the point (None = any).
#   footprint: "model:<name>" (a hand-built model's cells), "building" (the
#     LoD2 building at / nearest the point) or None (label or pin only).
SPEC = [
    {
        "id": "st_stephanus", "kind": "church", "article": "St. Stephanus (Ober-Wöllstadt)", "wikidata": "Q110609893",
        "summary": [("", [0]), ("Beschreibung", [0, 1, 2])],
        "checked_facts": [("Gebaut", "1753 (Saalkirche)", "im Jahre 1753 durch die bis heute erhaltene Saalkirche"),
                          ("Turm", "1888, neuromanisch", "neuromanische Kirchturm im Westen wurde 1888"),
                          ("Hochaltar", "1749", "Der Hochaltar von 1749"),
                          ("Orgel", "1992, Josef Wilbrand", "Die Orgel wurde 1992 von Josef Wilbrand gebaut")],
        "image": "article", "labels": {"text": ["St. Stephanus"], "kind": "church", "near_m": 80}, "footprint": "model:st_stephanus",
    },
    {
        "id": "ober_woellstadt", "kind": "village", "article": "Ober-Wöllstadt", "wikidata": "Q1521429",
        "summary": [("", [0]), ("Geschichte", [0, 1, 3])],
        "checked_facts": [("Erste Erwähnung", "790", "aus dem Jahr 790"),
                          ("Einwohner", "2441 (Zensus 2011)", "in Ober-Wöllstadt 2441 Einwohner")],
        "image": "wikidata", "labels": {"text": ["Ober-Wöllstadt"], "kind": "place", "near_m": 300}, "footprint": None,
    },
    {
        "id": "rosbach", "kind": "stream", "article": "Rosbach (Nidda)", "wikidata": "Q873475",
        "summary": [("", [0]), ("Verlauf", [0, 11, 12])],
        "checked_facts": [("Länge", "9 km", "neun Kilometer langer Bach")],
        "image": "article", "labels": {"text": ["Rosbach", "Gänsbach"], "kind": "water", "near_m": None}, "footprint": None,
        "point": "label",  # the article's coordinates are the mouth, outside the crop
    },
    {
        "id": "kapelle_feuerbach", "kind": "chapel", "wikidata": "Q116487662", "denkmal": True,
        "image": "wikidata", "labels": {"text": ["Kapelle Feuerbach"], "kind": "church", "near_m": 60}, "footprint": "building",
    },
    {
        "id": "giessener_str_2", "kind": "house", "wikidata": "Q116522497", "denkmal": True,
        "image": "wikidata", "labels": None, "footprint": "building",
    },
    {
        "id": "hanauer_str_6", "kind": "house", "wikidata": "Q116522498", "denkmal": True,
        "image": "wikidata", "labels": None, "footprint": "building",
    },
    {
        "id": "pieta", "kind": "monument", "wikidata": "Q116746199", "denkmal": True,
        "image": "wikidata", "labels": None, "footprint": None,
    },
    {
        "id": "wegekreuz_rosenstrasse", "kind": "monument", "wikidata": "Q116746202", "denkmal": True,
        "image": "wikidata", "labels": None, "footprint": None,
    },
    {
        "id": "wegekreuz_friedhof", "kind": "monument", "wikidata": "Q116746196", "denkmal": True,
        "image": "wikidata", "labels": None, "footprint": None,
    },
    {
        "id": "vertriebenendenkmal", "kind": "monument", "vertrieben": "Vertriebenendenkmal Ober-Wöllstadt",
        "labels": None, "footprint": None,
    },
    {
        "id": "gaensbachbruecke", "kind": "bridge", "wikidata": "Q116487661", "denkmal": True,
        "image": "wikidata", "labels": None, "footprint": None,
    },
]

# Hand overrides seeded on first run (later edits live in landmarks.json).
SEED_CURATED = {
    "kapelle_feuerbach": {"title": "Kapelle Feuerbach", "note": "Wikidata only says 'Kapelle'; name from OSM way 1042013788 (wikidata=Q116487662)."},
}


# ---------------------------------------------------------------- http


def get_json(url: str, params: dict | None = None, retries: int = 4) -> dict:
    if params:
        url = f"{url}?{urllib.parse.urlencode(params)}"
    for k in range(retries):
        time.sleep(0.5)  # be polite: a refresh is ~40 requests
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.load(r)
        except Exception as e:  # noqa: BLE001 - retry anything transient
            if k == retries - 1:
                raise
            wait = 5 * (k + 1)
            if isinstance(e, urllib.error.HTTPError) and e.code == 429:
                wait = max(wait, int(e.headers.get("Retry-After") or 15))
            print(f"  retry in {wait} s, {url[:80]}…: {e}", file=sys.stderr)
            time.sleep(wait)
    raise RuntimeError("unreachable")


def wp_query(**params) -> dict:
    return get_json(WP_API, {"action": "query", "format": "json", "formatversion": "2", "redirects": "1", **params})


def wp_url(title: str) -> str:
    return f"{WP}/wiki/{urllib.parse.quote(title.replace(' ', '_'))}"


# ---------------------------------------------------------------- sources


def article(title: str) -> dict:
    """Plain text split into sections, plus revision, image and coordinates."""
    p = wp_query(titles=title, prop="extracts|revisions|pageimages|coordinates|pageprops",
                 explaintext="1", exsectionformat="wiki", rvprop="ids|timestamp", piprop="name")["query"]["pages"][0]
    if p.get("missing"):
        raise SystemExit(f"article missing: {title}")
    sections, name = {"": []}, ""
    for line in p["extract"].splitlines():
        m = re.match(r"^(=+)\s*(.*?)\s*\1$", line)
        if m:
            name = m.group(2)
            sections[name] = []
        elif line.strip():
            sections[name].append(line.strip())
    c = (p.get("coordinates") or [{}])[0]
    return {
        "title": p["title"], "url": wp_url(p["title"]), "revid": p["revisions"][0]["revid"],
        "timestamp": p["revisions"][0]["timestamp"], "text": p["extract"],
        "sections": {k: " ".join(v) for k, v in sections.items()},
        "image": p.get("pageimage"), "wikidata": p.get("pageprops", {}).get("wikibase_item"),
        "lat": c.get("lat"), "lon": c.get("lon"),
    }


# Abbreviations that end in a period without ending the sentence.
ABBR = {"St", "v", "d", "Jh", "Jhd", "Nr", "ca", "bzw", "z", "B", "u", "a", "Dr", "Hl", "hl", "ehem", "Ehem", "o"}


def sentences(text: str) -> list[str]:
    out, start = [], 0
    for m in re.finditer(r"[.!?](?=\s+[A-ZÄÖÜ„\"(])", text):
        word = re.search(r"(\S+)$", text[start : m.start()])
        w = word.group(1) if word else ""
        if w in ABBR or re.fullmatch(r"\d{1,2}", w) or (len(w) == 1 and w.isalpha()):
            continue  # "St. Stephanus", "1. August", "v. d. Höhe"
        out.append(text[start : m.end()].strip())
        start = m.end()
    if text[start:].strip():
        out.append(text[start:].strip())
    return out


def pick_summary(art: dict, picks: list) -> str:
    """Whole sentences from the article, one paragraph per section; sentences
    skipped inside a section become ' … '."""
    paras = []
    for sec, idx in picks:
        ss = sentences(art["sections"][sec])
        parts = []
        for n, k in enumerate(idx):
            if k >= len(ss):
                raise SystemExit(f"{art['title']}: section {sec!r} has {len(ss)} sentences, wanted #{k}")
            if n and k != idx[n - 1] + 1:
                parts.append("…")
            parts.append(ss[k])
        paras.append(" ".join(parts))
    return "\n\n".join(paras)


def entities(qids: list[str]) -> dict:
    out = {}
    for k in range(0, len(qids), 40):
        r = get_json("https://www.wikidata.org/w/api.php", {
            "action": "wbgetentities", "ids": "|".join(qids[k : k + 40]), "props": "labels|descriptions|claims|sitelinks",
            "languages": "de|en", "format": "json"})
        out.update(r["entities"])
    return out


def claim(ent: dict, prop: str) -> list:
    vals = []
    for c in ent.get("claims", {}).get(prop, []):
        dv = c["mainsnak"].get("datavalue")
        if dv:
            vals.append(dv["value"])
    return vals


def label(ent: dict) -> str | None:
    lab = ent.get("labels", {})
    return (lab.get("de") or lab.get("en") or {}).get("value")


def commons_image(file: str) -> dict:
    p = get_json("https://commons.wikimedia.org/w/api.php", {
        "action": "query", "format": "json", "formatversion": "2", "titles": f"File:{file}",
        "prop": "imageinfo", "iiprop": "url|extmetadata|size", "iiurlwidth": "500"})["query"]["pages"][0]
    ii = p["imageinfo"][0]
    md = ii.get("extmetadata", {})
    strip = lambda s: re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", "", s or ""))).strip()
    return {
        "file": p["title"].removeprefix("File:"), "page": ii["descriptionurl"],
        "thumb": (ii.get("thumburl") or ii["url"]).split("?")[0],  # drop the utm_* tracking query
        "width": ii.get("thumbwidth"), "height": ii.get("thumbheight"),
        "artist": strip(md.get("Artist", {}).get("value")) or None,
        "licence": strip(md.get("LicenseShortName", {}).get("value")) or None,
        "licence_url": md.get("LicenseUrl", {}).get("value"),
    }


def wikitext(title: str) -> str:
    return get_json(WP_API, {"action": "parse", "page": title, "prop": "wikitext", "format": "json", "formatversion": "2"})["parse"]["wikitext"]


def denkmal_rows(text: str) -> dict[str, dict]:
    """Rows of a 'Denkmalliste Hessen' table, keyed by Wikidata id."""
    rows = {}
    for block in re.findall(r"\{\{Denkmalliste Hessen Tabellenzeile(.*?)\n\}\}", text, re.S):
        row = {m.group(1): m.group(2).strip() for m in re.finditer(r"^\|\s*(\w+)\s*=(.*)$", block, re.M)}
        if row.get("Wikidata"):
            rows[row["Wikidata"]] = row
    return rows


def wiki_plain(s: str) -> str:
    s = re.sub(r"\[\[(?:[^|\]]*\|)?([^\]]*)\]\]", r"\1", s)
    s = re.sub(r"<br\s*/?>", " · ", s)
    s = re.sub(r"<[^>]+>|\{\{0\}\}", "", s)
    return re.sub(r"\s+", " ", s).strip(" ·")


def vertrieben_row(text: str, name: str) -> dict:
    """One row of the Vertriebenendenkmale table: image, place, year, description."""
    for row in text.split("\n|-"):
        if f"name={name}|" in row:
            cells = [c.strip() for c in re.split(r"\|\|", row.strip().lstrip("|"))]
            img = re.search(r"\[\[Datei:([^|\]]+)", cells[0])
            coord = re.search(r"NS=([\d.]+)\|EW=([\d.]+)", row)
            place = wiki_plain(re.sub(r"\{\{Coordinate[^}]*\}\}", "", cells[2]))
            desc = cells[4].split("<br")
            inscription = re.search(r"<small>(.*?)</small>", cells[4])
            return {"image": img.group(1).strip() if img else None, "place": place, "year": wiki_plain(cells[3]) or None,
                    "type": wiki_plain(desc[0]), "inscription": wiki_plain(inscription.group(1)) if inscription else None,
                    "lat": float(coord.group(1)), "lon": float(coord.group(2))}
    raise SystemExit(f"{VERTRIEBEN_LIST}: no row named {name!r}")


# ---------------------------------------------------------------- survey


def in_crop(lat: float, lon: float) -> bool:
    dy = (lat - CENTER[0]) * 111_320
    dx = (lon - CENTER[1]) * 111_320 * math.cos(math.radians(CENTER[0]))
    return abs(dx) < CROP_M / 2 and abs(dy) < CROP_M / 2


def survey() -> None:
    print("Wikipedia (de) geosearch, 1.5 km:")
    gs = wp_query(list="geosearch", gscoord=f"{CENTER[0]}|{CENTER[1]}", gsradius="1500", gslimit="100")["query"]["geosearch"]
    for g in gs:
        print(f"  {g['dist']:6.0f} m  {'in ' if in_crop(g['lat'], g['lon']) else 'out'}  {g['title']}")
    q = f"""SELECT ?item ?itemLabel ?coord ?dist ?article WHERE {{
      SERVICE wikibase:around {{ ?item wdt:P625 ?coord . bd:serviceParam wikibase:center "Point({CENTER[1]} {CENTER[0]})"^^geo:wktLiteral .
        bd:serviceParam wikibase:radius "1.2" . bd:serviceParam wikibase:distance ?dist . }}
      OPTIONAL {{ ?article schema:about ?item ; schema:isPartOf <https://de.wikipedia.org/> }}
      SERVICE wikibase:label {{ bd:serviceParam wikibase:language "de,en". }} }} ORDER BY ?dist"""
    r = get_json("https://query.wikidata.org/sparql", {"query": q, "format": "json"})
    print(f"Wikidata items within 1.2 km: {len(r['results']['bindings'])}")
    for b in r["results"]["bindings"]:
        art = " [de article]" if "article" in b else ""
        print(f"  {float(b['dist']['value']) * 1000:6.0f} m  {b['item']['value'].rsplit('/', 1)[1]:>11}  {b['itemLabel']['value']}{art}")
    rows = denkmal_rows(wikitext(DENKMAL_LIST).split("== [[Ober-Wöllstadt]] ==")[1])
    print(f"{DENKMAL_LIST}, Ober-Wöllstadt: {len(rows)} rows")
    for qid, row in rows.items():
        print(f"  {qid:>11}  {row.get('Bezeichnung') or '-':30.30} {row.get('Adresse', ''):40.40} {row.get('Beschreibung', '')[:50]}")


# ---------------------------------------------------------------- build entries


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--survey", action="store_true", help="list every candidate found around the village")
    args = ap.parse_args()
    if args.survey:
        survey()

    old = {}
    if OUT.exists():
        old = {e["id"]: e for e in json.loads(OUT.read_text()).get("landmarks", [])}

    qids = sorted({s["wikidata"] for s in SPEC if s.get("wikidata")})
    ents = entities(qids)
    value_ids = sorted({v["id"] for q in qids for p in ("P31", "P1435") for v in claim(ents[q], p)})
    value_labels = {k: label(e) for k, e in entities(value_ids).items()}
    list_text = wikitext(DENKMAL_LIST)
    rows = denkmal_rows(list_text.split("== [[Ober-Wöllstadt]] ==")[1])
    list_src = {"name": f"Wikipedia: {DENKMAL_LIST}", "url": wp_url(DENKMAL_LIST), **CC_BY_SA}
    vert_text = None

    out = []
    for s in SPEC:
        e = {"id": s["id"], "kind": s["kind"], "title": None, "lat": None, "lon": None, "summary": None,
             "facts": [], "image": None, "article": None, "wikidata": s.get("wikidata"), "denkxweb": None, "sources": []}
        ent = ents.get(s.get("wikidata") or "", {})
        image_file = None
        if ent:
            e["title"] = label(ent)
            if claim(ent, "P625"):
                c = claim(ent, "P625")[0]
                e["lat"], e["lon"] = round(c["latitude"], 6), round(c["longitude"], 6)
            # "Bauwerk" (structure) says nothing the title doesn't.
            types = [t for v in claim(ent, "P31") if (t := value_labels.get(v["id"])) and t != "Bauwerk"]
            if types and s["kind"] not in ("village", "stream"):
                e["facts"].append({"label": "Typ", "value": ", ".join(types), "source": "wikidata"})
            for v in claim(ent, "P6375")[:1]:
                e["facts"].append({"label": "Adresse", "value": v["text"], "source": "wikidata"})
            status = [value_labels.get(v["id"]) for v in claim(ent, "P1435")]
            if status:
                e["facts"].append({"label": "Schutz", "value": ", ".join(t for t in status if t), "source": "wikidata"})
            if claim(ent, "P1769"):
                e["denkxweb"] = f"https://denkxweb.denkmalpflege-hessen.de/{claim(ent, 'P1769')[0]}/"
            if s.get("image") == "wikidata" and claim(ent, "P18"):
                image_file = claim(ent, "P18")[0]
            e["sources"].append({"name": f"Wikidata {s['wikidata']}", "url": f"https://www.wikidata.org/wiki/{s['wikidata']}", **CC0})

        if s.get("article"):
            art = article(s["article"])
            if art["wikidata"] and s.get("wikidata") and art["wikidata"] != s["wikidata"]:
                raise SystemExit(f"{s['id']}: article is {art['wikidata']}, spec says {s['wikidata']}")
            e["title"] = art["title"].split(" (")[0]  # "St. Stephanus (Ober-Wöllstadt)" -> "St. Stephanus"
            e["article"] = art["url"]
            e["summary"] = pick_summary(art, s["summary"])
            for lab, val, needle in s.get("checked_facts", []):
                if needle not in art["text"]:
                    raise SystemExit(f"{s['id']}: fact {lab}={val} no longer backed by the article ({needle!r})")
                e["facts"].append({"label": lab, "value": val, "source": "wikipedia"})
            if e["lat"] is None and art["lat"] is not None:
                e["lat"], e["lon"] = art["lat"], art["lon"]
            if s.get("image") == "article" and art["image"]:
                image_file = art["image"].replace("_", " ")
            e["sources"].insert(0, {"name": f"Wikipedia: {art['title']}", "url": art["url"], "revid": art["revid"],
                                    "retrieved": art["timestamp"][:10], **CC_BY_SA})

        if s.get("denkmal"):
            row = rows.get(s["wikidata"])
            if row is None:
                raise SystemExit(f"{s['id']}: {s['wikidata']} not in {DENKMAL_LIST}")
            if row.get("Beschreibung"):
                d = wiki_plain(row["Beschreibung"])
                e["summary"] = d[0].upper() + d[1:] + ("" if d.endswith(".") else ".")
            if row.get("Bezeichnung") and not e["title"]:
                e["title"] = wiki_plain(row["Bezeichnung"])
            # The list's coordinates are the more carefully placed ones (the
            # Wikidata copy of the Friedhof cross is 30 m off).
            if row.get("NS") and row.get("EW"):
                e["lat"], e["lon"] = float(row["NS"]), float(row["EW"])
            if row.get("Adresse"):  # Wikidata's copy sometimes lost a separator
                e["facts"] = [f for f in e["facts"] if f["label"] != "Adresse"]
                e["facts"].insert(1 if e["facts"] and e["facts"][0]["label"] == "Typ" else 0,
                                  {"label": "Adresse", "value": wiki_plain(row["Adresse"]), "source": "list"})
            if not image_file and row.get("Bild"):
                image_file = row["Bild"].strip()
            e["facts"].append({"label": "Denkmal-Nr.", "value": row.get("Nummer", ""), "source": "list"})
            e["sources"].append(list_src)

        if s.get("vertrieben"):
            vert_text = vert_text or wikitext(VERTRIEBEN_LIST)
            v = vertrieben_row(vert_text, s["vertrieben"])
            e["title"] = "Vertriebenendenkmal"
            e["lat"], e["lon"] = v["lat"], v["lon"]
            e["facts"] += [{"label": "Typ", "value": v["type"], "source": "list"},
                           {"label": "Ort", "value": v["place"], "source": "list"}]
            if v["inscription"]:
                e["facts"].append({"label": "Inschrift", "value": v["inscription"], "source": "list"})
            if v["year"]:
                e["facts"].append({"label": "Jahr", "value": v["year"], "source": "list"})
            image_file = v["image"]
            e["sources"].append({"name": f"Wikipedia: {VERTRIEBEN_LIST}", "url": wp_url(VERTRIEBEN_LIST), **CC_BY_SA})

        if image_file:
            e["image"] = commons_image(image_file)
        if s.get("point") != "label" and (e["lat"] is None or not in_crop(e["lat"], e["lon"])):
            raise SystemExit(f"{s['id']}: position {e['lat']},{e['lon']} outside the crop")
        e["match"] = {"labels": s["labels"], "footprint": s["footprint"], "point": s.get("point", "coord")}
        cur = old.get(s["id"], {}).get("curated") or SEED_CURATED.get(s["id"])
        if cur:
            e["curated"] = cur
        out.append(e)
        print(f"{s['id']:24} {e['title']!s:32.32} {len(e['summary'] or ''):4} chars, {len(e['facts'])} facts, image {'yes' if e['image'] else 'no'}")

    doc = {
        "about": "Landmark info for the viewer, written by pipeline/fetch_wiki.py (refresh: uv run pipeline/fetch_wiki.py). "
                 "Texts are German and copied verbatim from the sources; 'curated' objects are hand overrides and survive refreshes.",
        "language": "de",
        "licences": {
            "wikipedia": "Text from Wikipedia, CC BY-SA 4.0: credit the article and link it.",
            "wikidata": "Wikidata CC0.",
            "images": "Wikimedia Commons; each image keeps its own licence and file page.",
        },
        "landmarks": out,
    }
    OUT.write_text(json.dumps(doc, ensure_ascii=False, indent=1) + "\n")
    print(f"wrote {OUT.relative_to(ROOT)}: {len(out)} landmarks")


if __name__ == "__main__":
    main()
