// The one string table for every user-visible UI string, German and English,
// plus the language state and Intl date helpers.
//
//   t(key, vars)      "clock.title" -> string; {name} placeholders filled from
//                     vars; a {one, other} entry picks by vars.n.
//   tOr(key, other)   t(key) if the table has key, else other
//   lang()            "de" | "en"
//   setLang(l)        switch, persist, re-apply [data-i18n*] markup, emit "lang"
//   i18nApply(root)   fill [data-i18n] text, [data-i18n-title],
//                     [data-i18n-aria] (aria-label), [data-i18n-ph] (placeholder)
//
// Adding a string: put the key in both `de` and `en` below, then use t("key")
// in JS or data-i18n="key" in index.html. A key missing in `en` falls back
// to German, a key missing in both shows the key itself. The loading and
// load-error messages live in index.html's boot script (they must work when
// this module never runs).
// Not translated on purpose: proper names, line numbers, OSM names, the
// split-flap board and the bus stop boards (German, like the real ones), and
// the landmark texts (German Wikipedia only).
import { TZ } from "../core/clock.js";
import { emit } from "../core/events.js";

const STORE = "ow-viewer-lang"; // index.html's boot script reads it too
const LOCALE = { de: "de-DE", en: "en-GB" };

const I18N = {
  de: {
    doc: { title: "Voxel-Wöllstadt" },
    clock: {
      title: "Dorfuhr: Datum und Uhrzeit ändern",
      aria: "Dorfuhr, {mode}. Datum und Uhrzeit ändern",
      ariaLive: "live", ariaCustom: "eigene Zeit",
      badgeLive: "LIVE", badgeCustom: "MANUELL",
      heading: "Dorfuhr", escHint: "Esc schließt",
      modeGroup: "Uhrmodus", live: "Live", custom: "Eigene Zeit",
      field: "Datum und Uhrzeit (Ortszeit)", picker: "Kalender öffnen",
      stepGroup: "Uhr verstellen",
      dayBack: "−1 Tag", hourBack: "−1 Std.", hourFwd: "+1 Std.", dayFwd: "+1 Tag",
      dayBackTitle: "Einen Tag zurück", hourBackTitle: "Eine Stunde zurück", hourFwdTitle: "Eine Stunde weiter", dayFwdTitle: "Einen Tag weiter",
      speed: "Tempo", speedGroup: "Uhrtempo",
      weather: "Wetter", weatherAuto: "Auto", weatherClear: "Klar", weatherRain: "Regen", weatherSnow: "Schnee",
      weatherAutoTitle: "Aktuelles Wetter von Open-Meteo, nur bei Live-Zeit",
      snowCover: "Schneedecke", snowCoverTitle: "Schnee liegt auf Dächern, Wiesen und Bäumen, auch ohne Schneefall",
      jump: "Gehe zu",
      jumpGame: "Nächstes Heimspiel",
      jumpRush: "Montag, 7:35 Uhr (Berufsverkehr)",
      jumpNight: "Heute, 22 Uhr",
      noGames: "Keine Heimspiele im Spielplan",
    },
    weather: {
      line: "{temp} °C, {text}", temp: "{temp} °C",
      // Open-Meteo / WMO weather codes.
      0: "klar", 1: "meist klar", 2: "leicht bewölkt", 3: "bewölkt", 45: "Nebel", 48: "Reifnebel",
      51: "leichter Nieselregen", 53: "Nieselregen", 55: "starker Nieselregen", 56: "gefrierender Nieselregen", 57: "gefrierender Nieselregen",
      61: "leichter Regen", 63: "Regen", 65: "Starkregen", 66: "leichter Eisregen", 67: "Eisregen",
      71: "leichter Schneefall", 73: "Schneefall", 75: "starker Schneefall", 77: "Schneegriesel",
      80: "leichte Regenschauer", 81: "Regenschauer", 82: "starke Regenschauer", 85: "leichte Schneeschauer", 86: "starke Schneeschauer",
      95: "Gewitter", 96: "Gewitter mit Hagel", 99: "Gewitter mit starkem Hagel",
    },
    match: {
      live: "LIVE", today: "HEUTE", label: "HEIMSPIEL",
      chip: "{when} gegen {away}",
      title: "{competition}: Heimspiel auf dem Sportplatz an der Römerhalle. Ein Klick fliegt hin{kick}.",
      kick: " und springt zum Anstoß",
    },
    bus: {
      label: "NÄCHSTER BUS", labelShort: "BUS",
      loading: "Fahrplan wird geladen…",
      offline: "Fahrplan nicht verfügbar",
      moving: { one: " · {n} Bus unterwegs", other: " · {n} Busse unterwegs" },
      stale: " (offline, letzter Stand)",
      none: "Vorerst keine Abfahrten",
      next: "Nächster Bus: {line} nach {dest}, {time} Uhr ab {stop}",
      open: ". Ein Klick springt kurz vor seine Ankunft dorthin.",
    },
    follow: {
      ask: "Folgen?", yes: "Folgen", no: "Nicht folgen",
      nextIn: "{stop} in {n} min", nextNow: "{stop}, gleich", atStop: "Hält an: {stop}",
      chip: "Folge {name}", chipCar: "Folge Auto",
      rotate: "Mitdrehen", rotateTitle: "Ansicht dreht mit dem Fahrzeug",
      stop: "Nicht mehr folgen (Esc)",
      ended: "Fahrt beendet", carGone: "Das Auto hat das Dorf verlassen",
    },
    search: {
      placeholder: "Straße, Haltestelle oder Ort",
      aria: "Orte suchen", list: "Orte", title: "Suchen (/)",
      empty: "Keine Treffer", close: "Suche schließen",
      hits: { one: "1 Treffer", other: "{n} Treffer" },
      recent: "Zuletzt gesucht", suggest: "Vorschläge",
    },
    kind: {
      street: "Straße", bus: "Bushaltestelle", church: "Kirche", school: "Schule und Kita", civic: "Öffentliche Einrichtung",
      food: "Essen und Trinken", shop: "Geschäft", farm: "Hof", place: "Ort", water: "Bach", sport: "Sportplatz", sight: "Sehenswürdigkeit",
      fire: "Feuerwehr", health: "Gesundheit",
    },
    minimap: { aria: "Minikarte: Ansicht per Klick, Ziehen oder Pfeiltasten verschieben", north: "Nach Norden ausrichten" },
    share: {
      button: "Teilen", heading: "Diese Ansicht teilen",
      desc: "Der Link zeigt genau diese Ansicht und, falls eingestellt, die eigene Uhrzeit.",
      url: "Link zu dieser Ansicht",
      copy: "Link kopieren", save: "Bild speichern",
      copied: "Link kopiert", copyManual: "Link markieren und kopieren",
      captureFailed: "Bild konnte nicht erstellt werden", saved: "Bild gespeichert",
    },
    postcard: {
      button: "Postkarte", buttonTitle: "Diese Ansicht als Postkarte", heading: "Postkarte",
      greeting: "Grüße aus Ober-Wöllstadt",
      shareText: "Grüße aus Ober-Wöllstadt – {url}",
      attribution: "Geodaten (c) HVBG · (c) OpenStreetMap-Mitwirkende",
      image: "Postkarte mit der aktuellen Ansicht von Ober-Wöllstadt",
      drawing: "Postkarte wird gezeichnet…",
      share: "Teilen", shareTitle: "Postkarte über das Teilen-Menü des Geräts senden",
      whatsapp: "WhatsApp", whatsappTitle: "Gruß mit Link per WhatsApp senden (ohne Bild)",
      whatsappHint: "Für das Bild: erst „Bild kopieren“, dann in WhatsApp Web einfügen.",
      facebook: "Facebook", facebookTitle: "Link auf Facebook teilen (mit dem Vorschaubild der Seite)",
      copy: "Bild kopieren", copied: "Postkarte kopiert", copyFailed: "Kopieren nicht möglich, bitte speichern",
      save: "Speichern", saved: "Postkarte gespeichert",
      shape: "Format", landscape: "Quer", portrait: "Hoch",
    },
    settings: {
      button: "Einstellungen", hint: "Klick oder Taste",
      on: "An", off: "Aus",
      labels: "Beschriftungen",
      flood: "Flutlicht", floodAuto: "Auto", floodOn: "An", floodOff: "Aus",
      floodAria: "Flutlicht: {mode}. Wechselt zwischen Auto (bei Heimspielen an), An und Aus.",
      floodToast: "Flutlicht: {mode}",
      traffic: "Verkehr", trafficAria: "Verkehr: Busse, Autos und Fußgänger", trafficMissing: "Verkehr ist in diesem Build nicht enthalten",
      minimap: "Minikarte",
      daynight: "Tag und Nacht", daynightToast: "Tag und Nacht", alwaysDay: "Immer Tag",
      weather: "Live-Wetter",
      planes: "Flugzeuge", planesOn: "Flugzeuge: an", planesOff: "Flugzeuge: aus",
      hints: "Hinweise", hintsAria: "Hinweise: Haltestellen und Sehenswürdigkeiten glitzern ab und zu, damit man sie anklickt",
      sound: "Tastentöne",
      view: "Ansicht", language: "Sprache",
    },
    help: {
      button: "Hilfe", title: "Hilfe (?)",
      intro: "Ein Voxel-Modell des Dorfs aus offenen Geodaten. Uhr, Busse, Verkehr und Heimspiele laufen live mit.",
      controls: "Steuerung",
      drag: "Ziehen", dragDo: "drehen",
      rdrag: "Ziehen (rechts)", rdragDo: "verschieben",
      scroll: "Scrollen", scrollDo: "zoomen",
      click: "Klicken", clickDo: "Infos zu Sehenswürdigkeiten (Gebäude, Beschriftungen und Pins mit {i})",
      tPan: "Ein Finger", tPanDo: "verschieben",
      tPinch: "Zwei Finger auf/zu", tPinchDo: "zoomen",
      tTwist: "Zwei Finger drehen", tTwistDo: "drehen",
      tTilt: "Zwei Finger hoch/runter", tTiltDo: "kippen",
      tDouble: "Doppeltippen", tDoubleDo: "hineinzoomen; beim zweiten Tippen halten und ziehen: zoomen",
      tTwoTap: "Mit zwei Fingern tippen", tTwoTapDo: "herauszoomen",
      tap: "Tippen",
      compass: "Kompass", compassDo: "nach Norden ausrichten (Minikarte)",
      keySearch: "suchen", keyLabels: "Beschriftungen", keyFlood: "Flutlicht (Auto, An, Aus)", keyMinimap: "Minikarte",
      keyNight: "Tag und Nacht", keyPlanes: "Flugzeuge", keyClock: "Dorfuhr", keyInfo: "Infos zur Sehenswürdigkeit nahe der Bildmitte",
      keyReset: "Ansicht zurücksetzen", keyHelp: "diese Hilfe", keyEsc: "Fenster schließen",
      data: "Daten",
      source: "Quellcode auf GitHub",
      by: "Gebaut von",
      rmv: "Fahrplanauskunft beim RMV",
      build: "Modell",
      stats: "{name}: {n}×{n} Zellen à {res} m · {buildings} Gebäude · {quads} Quads ({mb} MB) · Ladezeit {total} s (Meshing {mesh} s)",
    },
    credits: {
      // meta.attribution (from the build) comes first; it's German already.
      terms: { "©": "(c)" }, // the pixel UI writes (c)
      transit: "Fahrplan: Transitous, DELFI",
      rmv: "Abfahrtsinfos: Rhein-Main-Verkehrsverbund (RMV)",
      air: "Flugzeuge: adsb.lol (ODbL), adsbdb (Routen: David Taylor, Jim Mason), Fotos von airport-data.com",
      weather: "Wetter: Open-Meteo",
      fixtures: "Spielplan: fussball.de",
      wiki: "Infotexte: Wikipedia (CC BY-SA 4.0), Wikidata (CC0), Fotos von Wikimedia Commons",
      sounds: "Töne: button-sounds von Josh W. Comeau (MIT)",
      fonts: "Schriften: Pixelify Sans, Jersey 10, Monocraft (OFL)",
    },
    reset: { aria: "Ansicht zurücksetzen", title: "Ansicht zurücksetzen (R)", short: "Zurücksetzen" },
    lang: { group: "Sprache", de: "Deutsch", en: "English" },
    ui: { close: "Schließen", closeTitle: "Schließen (Esc)" },
    stop: {
      kicker: "Haltestelle",
      loading: "Fahrplan wird geladen…",
      offline: "Keine Fahrplandaten: Transitous ist nicht erreichbar.",
      none: "In den nächsten Stunden keine Abfahrten.",
      noneToday: "Heute keine Abfahrten mehr.",
      stale: "Offline: Fahrplan vom letzten Abruf.",
      via: "über {stop}", tomorrow: "morgen",
      in: "in {n} min", now: "jetzt", ledNow: "jetzt", cancelled: "fällt aus",
      source: "Fahrplandaten", noRealtime: "ohne Echtzeit",
      checking: "Live-Abruf…", unavailable: "nicht erreichbar", timetable: "nur Fahrplan", simulated: "Simulierte Zeit",
      checked: "RMV-Abruf {time}", live: "Live", planned: "Plan {time}", platform: "Steig {name}",
      uncertain: "Verspätung unklar", partial: "Teilausfall", redirected: "Geänderter Fahrtverlauf",
      onward: "Weitere Haltestellen", skipped: "entfällt",
      towards: "Richtung {dir}", otherSide: "Gegenseite", otherSideTitle: "Abfahrten von der anderen Straßenseite",
    },
    air: {
      kicker: "Flug", loading: "Route wird geladen…", noRoute: "Route unbekannt",
      type: "Flugzeug", reg: "Kennzeichen", alt: "Höhe", speed: "Geschwindigkeit", track: "Richtung",
      photoBy: "Foto:", photoAlt: "Foto des Flugzeugs von {what}",
      gone: "außer Sicht", live: "Live-Daten", routeSrc: "Route",
    },
    lm: {
      close: "Schließen", closeTitle: "Schließen (Esc)",
      photo: "Foto: {title}", imageTitle: "Bild auf Wikimedia Commons",
      text: "Text:", facts: "Fakten:", data: "Daten:", image: "Bild:", more: "Mehr dazu:",
      seeFile: "siehe Dateiseite",
      germanNote: "",
      kind: { church: "Kirche", village: "Dorf", stream: "Bach", chapel: "Kapelle", house: "Kulturdenkmal", monument: "Denkmal", bridge: "Brücke" },
    },
  },
  en: {
    doc: { title: "Voxel-Wöllstadt" },
    clock: {
      title: "Village clock: change date and time",
      aria: "Village clock, {mode}. Change date and time",
      ariaLive: "live", ariaCustom: "custom time",
      badgeLive: "LIVE", badgeCustom: "CUSTOM",
      heading: "Village clock", escHint: "Esc closes",
      modeGroup: "Clock mode", live: "Live", custom: "Custom time",
      field: "Date and time · Berlin time", picker: "Open calendar",
      stepGroup: "Step the clock",
      dayBack: "−1 d", hourBack: "−1 h", hourFwd: "+1 h", dayFwd: "+1 d",
      dayBackTitle: "One day back", hourBackTitle: "One hour back", hourFwdTitle: "One hour forward", dayFwdTitle: "One day forward",
      speed: "Speed", speedGroup: "Clock speed",
      weather: "Weather", weatherAuto: "Auto", weatherClear: "Clear", weatherRain: "Rain", weatherSnow: "Snow",
      weatherAutoTitle: "Real weather (Open-Meteo) on the live clock, none on a custom time",
      snowCover: "Snow cover", snowCoverTitle: "Snow lying on roofs, fields and trees, with or without snowfall",
      jump: "Jump to",
      jumpGame: "Next home game",
      jumpRush: "Monday 07:35, rush hour",
      jumpNight: "Tonight 22:00",
      noGames: "No home games in the fixture list",
    },
    weather: {
      line: "{temp} °C, {text}", temp: "{temp} °C",
      0: "clear", 1: "mostly clear", 2: "partly cloudy", 3: "overcast", 45: "fog", 48: "freezing fog",
      51: "light drizzle", 53: "drizzle", 55: "heavy drizzle", 56: "freezing drizzle", 57: "freezing drizzle",
      61: "light rain", 63: "rain", 65: "heavy rain", 66: "freezing rain", 67: "freezing rain",
      71: "light snow", 73: "snow", 75: "heavy snow", 77: "snow grains",
      80: "showers", 81: "showers", 82: "heavy showers", 85: "snow showers", 86: "snow showers",
      95: "thunderstorm", 96: "thunderstorm with hail", 99: "thunderstorm with hail",
    },
    match: {
      live: "LIVE", today: "TODAY", label: "HOME GAME",
      chip: "{when} vs {away}",
      title: "{competition}, home game at the Sportplatz an der Römerhalle. Click to go there{kick}.",
      kick: " (and to kickoff)",
    },
    bus: {
      label: "NEXT BUS", labelShort: "NEXT",
      loading: "Loading bus timetable…",
      offline: "Buses offline (Transitous unreachable)",
      moving: { one: " · {n} bus in the village", other: " · {n} buses in the village" },
      stale: " (offline, cached)",
      none: "No departures soon",
      next: "Next bus: {line} to {dest} at {time} from {stop}",
      open: ". Click to watch it pull in.",
    },
    follow: {
      ask: "Follow?", yes: "Follow", no: "Don't follow",
      nextIn: "{stop} in {n} min", nextNow: "{stop}, now", atStop: "At {stop}",
      chip: "Following {name}", chipCar: "Following car",
      rotate: "Rotate with", rotateTitle: "Turn the view with the vehicle",
      stop: "Stop following (Esc)",
      ended: "Trip ended", carGone: "The car has left the village",
    },
    search: {
      placeholder: "Search a street, stop or place",
      aria: "Search places", list: "Places", title: "Search (/)",
      empty: "No match", close: "Close search",
      hits: { one: "1 result", other: "{n} results" },
      recent: "Recent searches", suggest: "Suggestions",
    },
    kind: {
      street: "Street", bus: "Bus stop", church: "Church", school: "School and nursery", civic: "Public facility",
      food: "Food and drink", shop: "Shop", farm: "Farm", place: "Place", water: "Stream", sport: "Sports ground", sight: "Sight",
      fire: "Fire station", health: "Health",
    },
    minimap: { aria: "Minimap. Click or drag to move the view; arrow keys pan.", north: "Reset to north" },
    share: {
      button: "Share", heading: "Share this view",
      desc: "The link keeps the camera, and the time if you set a custom one.",
      url: "Link to this view",
      copy: "Copy link", save: "Save image",
      copied: "Link copied", copyManual: "Select the link and copy it",
      captureFailed: "Couldn't capture the image", saved: "Image saved",
    },
    postcard: {
      button: "Postcard", buttonTitle: "This view as a postcard", heading: "Postcard",
      greeting: "Greetings from Ober-Wöllstadt",
      shareText: "Greetings from Ober-Wöllstadt – {url}",
      attribution: "Geodata (c) HVBG · (c) OpenStreetMap contributors",
      image: "Postcard of the current view of Ober-Wöllstadt",
      drawing: "Drawing the postcard…",
      share: "Share", shareTitle: "Send the postcard from your device's share menu",
      whatsapp: "WhatsApp", whatsappTitle: "Send the greeting and link on WhatsApp (no image)",
      whatsappHint: "For the picture: Copy image, then paste it into WhatsApp Web.",
      facebook: "Facebook", facebookTitle: "Share the link on Facebook (with the site's preview image)",
      copy: "Copy image", copied: "Postcard copied", copyFailed: "Couldn't copy, please download it",
      save: "Download", saved: "Postcard saved",
      shape: "Format", landscape: "Landscape", portrait: "Portrait",
    },
    settings: {
      button: "Settings", hint: "tap a key or press it",
      on: "On", off: "Off",
      labels: "Labels",
      flood: "Floodlights", floodAuto: "Auto", floodOn: "On", floodOff: "Off",
      floodAria: "Floodlights: {mode}. Cycles auto (on for home games), on and off.",
      floodToast: "Floodlights: {mode}",
      traffic: "Traffic", trafficAria: "Traffic: buses, cars and pedestrians", trafficMissing: "Traffic isn't in this build",
      minimap: "Minimap",
      daynight: "Day and night", daynightToast: "Day and night lighting", alwaysDay: "Always day",
      weather: "Live weather",
      planes: "Planes", planesOn: "Planes: on", planesOff: "Planes: off",
      hints: "Hints", hintsAria: "Hints: bus stops and landmarks shimmer now and then, so you know you can click them",
      sound: "Key sounds",
      view: "View", language: "Language",
    },
    help: {
      button: "Help", title: "Help (?)",
      intro: "A voxel model of the village, built from open geodata, with the clock, buses, traffic and home games running live.",
      controls: "Controls",
      drag: "Drag", dragDo: "rotate",
      rdrag: "Right-drag", rdragDo: "pan",
      scroll: "Scroll", scrollDo: "zoom",
      click: "Click", clickDo: "landmark info (buildings, labels and pins marked {i})",
      tPan: "One finger", tPanDo: "pan",
      tPinch: "Pinch", tPinchDo: "zoom",
      tTwist: "Two-finger twist", tTwistDo: "rotate",
      tTilt: "Two fingers up/down", tTiltDo: "tilt",
      tDouble: "Double-tap", tDoubleDo: "zoom in; hold the second tap and drag to zoom",
      tTwoTap: "Two-finger tap", tTwoTapDo: "zoom out",
      tap: "Tap",
      compass: "Compass", compassDo: "reset to north (minimap)",
      keySearch: "search", keyLabels: "labels", keyFlood: "floodlights (auto, on, off)", keyMinimap: "minimap",
      keyNight: "day and night lighting", keyPlanes: "planes overhead", keyClock: "clock panel", keyInfo: "info on the landmark nearest the centre",
      keyReset: "reset view", keyHelp: "this help", keyEsc: "close panels",
      data: "Data",
      source: "Source code on GitHub",
      by: "Created by",
      rmv: "Journey planner at RMV",
      build: "Build",
      stats: "{name}: {n}×{n} @ {res} m · {buildings} buildings · {quads} quads ({mb} MB) · built in {total} s (mesh {mesh} s)",
    },
    credits: {
      // Applied to meta.attribution, which the build writes in German.
      terms: { "Geodaten": "Geodata", "Karte": "Map data", "OpenStreetMap-Mitwirkende": "OpenStreetMap contributors", "©": "(c)" },
      transit: "Timetable: Transitous, DELFI",
      rmv: "Departures: Rhein-Main-Verkehrsverbund (RMV)",
      air: "Planes: adsb.lol (ODbL), adsbdb (routes: David Taylor, Jim Mason), photos from airport-data.com",
      weather: "Weather: Open-Meteo",
      fixtures: "Fixtures: fussball.de",
      wiki: "Landmarks: Wikipedia (CC BY-SA 4.0), Wikidata (CC0), photos from Wikimedia Commons",
      sounds: "Sounds: button-sounds by Josh W. Comeau (MIT)",
      fonts: "Fonts: Pixelify Sans, Jersey 10, Monocraft (OFL)",
    },
    reset: { aria: "Reset view", title: "Reset view (R)", short: "Reset" },
    lang: { group: "Language", de: "Deutsch", en: "English" },
    ui: { close: "Close", closeTitle: "Close (Esc)" },
    stop: {
      kicker: "Bus stop",
      loading: "Loading timetable…",
      offline: "No timetable: Transitous is unreachable.",
      none: "No departures in the next few hours.",
      noneToday: "No more departures today.",
      stale: "Offline: showing the last timetable loaded.",
      via: "via {stop}", tomorrow: "tomorrow",
      in: "in {n} min", now: "now", ledNow: "now", cancelled: "cancelled",
      source: "Timetable data", noRealtime: "no realtime",
      checking: "Checking live data…", unavailable: "unavailable", timetable: "timetable only", simulated: "Simulated time",
      checked: "RMV checked {time}", live: "Live", planned: "Sched. {time}", platform: "Bay {name}",
      uncertain: "Delay uncertain", partial: "Partly cancelled", redirected: "Route changed",
      onward: "Onward stops", skipped: "Skipped",
      towards: "towards {dir}", otherSide: "Other side", otherSideTitle: "Departures from the other side of the street",
    },
    air: {
      kicker: "Flight", loading: "Loading route…", noRoute: "Route unknown",
      type: "Aircraft", reg: "Registration", alt: "Altitude", speed: "Speed", track: "Heading",
      photoBy: "Photo:", photoAlt: "Photo of the aircraft flying {what}",
      gone: "out of sight", live: "Live data", routeSrc: "Route",
    },
    lm: {
      close: "Close", closeTitle: "Close (Esc)",
      photo: "Photo: {title}", imageTitle: "Image on Wikimedia Commons",
      text: "Text:", facts: "Facts:", data: "Data:", image: "Image:", more: "More:",
      seeFile: "see file page",
      germanNote: "Text in German (from the German Wikipedia)",
      kind: { church: "Church", village: "Village", stream: "Stream", chapel: "Chapel", house: "Listed building", monument: "Monument", bridge: "Bridge" },
    },
  },
};

let current = (() => {
  try {
    const saved = localStorage.getItem(STORE);
    if (saved in I18N) return saved;
  } catch { /* private mode */ }
  const nav = (navigator.languages && navigator.languages[0]) || navigator.language || "";
  return /^de\b/i.test(nav) ? "de" : "en";
})();
document.documentElement.lang = current;

export const lang = () => current;
const locale = () => LOCALE[current];

function lookup(table, key) {
  let v = table;
  for (const k of key.split(".")) v = v == null ? undefined : v[k];
  return v;
}

export function t(key, vars) {
  let v = lookup(I18N[current], key);
  if (v == null) v = lookup(I18N.de, key);
  if (v == null) return key;
  if (typeof v === "object") {
    if (!("other" in v)) return v;
    const n = vars ? vars.n : 0;
    v = v[new Intl.PluralRules(locale()).select(n)] || v.other;
  }
  return vars ? String(v).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m)) : v;
}

export const tOr = (key, other) => (lookup(I18N.de, key) != null ? t(key) : other);

export function i18nApply(root = document) {
  const each = (attr, fn) => { for (const el of root.querySelectorAll(`[${attr}]`)) fn(el, t(el.getAttribute(attr))); };
  each("data-i18n", (el, s) => { el.textContent = s; });
  each("data-i18n-title", (el, s) => { el.title = s; });
  each("data-i18n-aria", (el, s) => { el.setAttribute("aria-label", s); });
  each("data-i18n-ph", (el, s) => { el.placeholder = s; });
  if (root === document) document.title = t("doc.title");
}

export function setLang(l) {
  if (!(l in I18N) || l === current) return;
  current = l;
  try { localStorage.setItem(STORE, l); } catch { /* ignore */ }
  document.documentElement.lang = l;
  i18nApply(document);
  emit("lang", l);
}

// ---- Intl helpers, always in village time (Europe/Berlin).
const fmts = {};
function fmtParts(ms, opts) {
  const k = `${current}|${JSON.stringify(opts)}`;
  const f = (fmts[k] ||= new Intl.DateTimeFormat(locale(), { timeZone: TZ, ...opts }));
  return Object.fromEntries(f.formatToParts(ms).map((x) => [x.type, x.value]));
}
/** "Mo 14. Dez" / "Mon 14 Dec"; with the year when it isn't the current one. */
export function fmtDay(ms) {
  const p = fmtParts(ms, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
  const strip = (s) => s.replace(/\.$/, "");
  const y = p.year !== fmtParts(Date.now(), { year: "numeric" }).year ? ` ${p.year}` : "";
  return current === "de" ? `${strip(p.weekday)} ${p.day}. ${strip(p.month)}${y}` : `${p.weekday} ${p.day} ${p.month}${y}`;
}
export const fmtNum = (n, digits = 0) => n.toLocaleString(locale(), { minimumFractionDigits: digits, maximumFractionDigits: digits });
