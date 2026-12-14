// The plane popover: airline and flight number on a dark band, the route
// (FRA → JFK) in big Jersey 10 with the cities below, a photo with its
// photographer, the live facts (type, registration, height, speed,
// heading) and the sources. It follows the plane on screen; when the pass
// leaves the scene it says "out of sight" and fades. The shell (placement,
// close key, focus, mobile bottom sheet, one popover at a time) is the
// landmark popover's.
import "./air.css";
import { el, link } from "../../ui/dom.js";
import { fmtNum, lang, t } from "../../ui/i18n.js";
import { icon } from "../../ui/icons.js";
import { createPopover } from "../landmarks/popover.js";
import { typeName } from "./data.js";

const COMPASS = {
  de: ["N", "NNO", "NO", "ONO", "O", "OSO", "SO", "SSO", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"],
  en: ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"],
};
const compass = (deg) => (COMPASS[lang()] || COMPASS.de)[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];

/** "LH400" -> "LH 400" (two-character airline codes, the IATA form). */
export function flightNo(pl) {
  const iata = pl.route?.known && pl.route.iata;
  if (iata && /^[A-Z0-9]{2}\d/.test(iata)) return `${iata.slice(0, 2)} ${iata.slice(2)}`;
  return pl.callsign || pl.live?.reg || pl.hex.toUpperCase();
}

function head(h, pl) {
  const airline = pl.route?.known && pl.route.airline?.name;
  h.replaceChildren(el("div", { className: "ap-band" },
    el("span", { className: "ap-glyph", innerHTML: icon("x/plane") }),
    el("div", { className: "ap-titles" },
      el("div", { className: "ap-kicker", textContent: airline || t("air.kicker") }),
      el("h2", { id: "apTitle", className: "num", textContent: flightNo(pl) }))));
}

function routeRow(pl) {
  const r = pl.route;
  if (!r) return el("p", { className: "ap-route-msg", textContent: t("air.loading") });
  const o = r.known && r.origin, d = r.known && r.destination;
  if (!o?.iata_code || !d?.iata_code) return el("p", { className: "ap-route-msg", textContent: t("air.noRoute") });
  const end = (a) => el("div", { className: "ap-end" }, el("b", { className: "num", textContent: a.iata_code }), el("small", { textContent: a.municipality || a.name || "" }));
  return el("div", { className: "ap-route", role: "group", ariaLabel: `${o.iata_code} – ${d.iata_code}` },
    end(o), el("span", { className: "ap-arrow", innerHTML: icon("x/plane") }), end(d));
}

function photo(pl) {
  const p = pl.photo;
  if (!p?.known) return null;
  const who = p.photographer || "airport-data.com";
  const img = el("img", { src: p.src || p.thumb, alt: t("air.photoAlt", { what: flightNo(pl) }), loading: "lazy", decoding: "async", referrerPolicy: "no-referrer" });
  const a = el("a", { className: "ap-photo", href: p.link, target: "_blank", rel: "noopener" }, img);
  const credit = el("p", { className: "ap-credit" }, t("air.photoBy"), " ", link(p.link, who), " · airport-data.com");
  const box = el("figure", { className: "ap-fig" }, a, credit);
  img.addEventListener("error", () => {
    if (p.thumb && img.src !== p.thumb) img.src = p.thumb;
    else box.remove();
  });
  return box;
}

function facts(pl) {
  const v = pl.live || {}, ac = pl.ac?.known ? pl.ac : null;
  const dl = el("dl", { className: "lm-facts ap-facts" });
  const row = (k, ...val) => dl.append(el("dt", { textContent: t(k) }), el("dd", {}, ...val));
  const type = typeName(v.type || ac?.icao_type, ac);
  if (type) row("air.type", type);
  const reg = ac?.registration || v.reg;
  if (reg) row("air.reg", reg);
  if (v.alt != null) row("air.alt", `${fmtNum(Math.round((v.alt * 0.3048) / 10) * 10)} m `, el("small", { textContent: `${fmtNum(Math.round(v.alt / 100) * 100)} ft` }));
  if (v.gs != null) row("air.speed", `${fmtNum(Math.round((v.gs * 1.852) / 5) * 5)} km/h`);
  if (v.track != null) row("air.track", `${compass(v.track)} `, el("small", { textContent: `${Math.round(v.track)}°` }));
  return dl;
}

function render(h, body, pl) {
  const sig = JSON.stringify([lang(), pl.hex, pl.route, pl.ac, pl.photo, pl.live, pl.gone]);
  if (body.dataset.sig === sig) return;
  body.dataset.sig = sig;
  head(h, pl);
  const kids = [routeRow(pl)];
  const ph = photo(pl);
  if (ph) kids.push(ph);
  kids.push(facts(pl));
  if (pl.gone) kids.push(el("p", { className: "ap-gone", textContent: t("air.gone") }));
  kids.push(el("p", { className: "ap-foot" },
    `${t("air.live")}: `, link("https://adsb.lol/", "adsb.lol"), " (", link("https://opendatacommons.org/licenses/odbl/1-0/", "ODbL"), ") · ",
    `${t("air.routeSrc")}: `, link("https://www.adsbdb.com/", "adsbdb")));
  body.replaceChildren(...kids);
}

/** -> the popover shell (show(plane), hide(), place(), refresh(), open, ...). The plane
 *  object carries `anchor` ({x, y, z} grid cells), updated by its owner each frame. */
export function createPlanePopover(cam, onChange) {
  const pop = createPopover(cam, onChange, {
    render, className: "lm-pop air-pop", id: "airPop", labelledBy: "apTitle", closeKeys: ["ui.close", "ui.closeTitle"], sheet: true,
    anchor: (pl) => pl.anchor,
  });
  return pop;
}
