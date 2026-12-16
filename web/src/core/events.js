// App-wide event bus. Events in use:
//   "view"      camera moved (setView, damping, resize)
//   "clock"     clock jumped or changed speed; arg "jump" | "speed"
//   "floodlightsOn"  pitch lights switched on after startup
//   "settings"  settings changed; arg = all settings
//   "night"     lighting crossed into or out of night; arg = boolean
//   "lang"      UI language switched; arg = "de" | "en"
//   "weather"   new weather data (or none)
//   "maptap"    clicks.js handled a map click; arg { event, hit }
//   "season"    core/season.js forced a season (?debug); arg = kind or null

const subs = new Map();

export function on(name, fn) {
  if (!subs.has(name)) subs.set(name, new Set());
  subs.get(name).add(fn);
  return () => subs.get(name).delete(fn);
}

export function emit(name, arg) {
  for (const fn of subs.get(name) || []) {
    try { fn(arg); } catch (e) { console.error(`${name} listener:`, e); }
  }
}
