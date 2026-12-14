// Share links and images. The URL hash follows the view and a custom clock:
// #v=cx,cy,zoom,az,el[&t=YYYY-MM-DDTHH:MM]; editing it moves the view.
import { fmtVillageTime, parseVillageTime } from "../core/clock.js";
import { on } from "../core/events.js";
import { onFrame, signal } from "../core/frame.js";
import { parseHashView } from "../view.js";
import { $, downloadBlob, toast } from "./dom.js";
import { t } from "./i18n.js";
import { wire } from "./sound.js";

/** -> { syncPanel() } for the share popover. */
export function setupShare({ clock, nav, capture }) {
  function viewHash() {
    const v = nav.getView();
    let h = `v=${Math.round(v.cx)},${Math.round(v.cy)},${v.zoom.toFixed(2)},${Math.round(v.az)},${Math.round(v.el)}`;
    if (!clock.live) h += `&t=${fmtVillageTime(clock.ms())}`;
    return h;
  }
  const shareUrl = () => `${location.href.split("#")[0]}#${viewHash()}`;
  // For links posted elsewhere (postcard, WhatsApp, Facebook): the public
  // site when this page is local (dev, wrangler, the file:// preview), and
  // without the query (?debug, ?build=...).
  const SITE = "https://voxel-woellstadt.de/";
  const isLocal = location.protocol === "file:" || /^(localhost|127\.|\[|0\.0\.0\.0|10\.|192\.168\.)/.test(location.hostname);
  const publicUrl = () => `${isLocal ? SITE : location.origin + location.pathname}#${viewHash()}`;

  // The hash is rewritten half a second after the last change.
  let hashDue = 0;
  const scheduleHash = () => { hashDue = performance.now() + 500; };
  on("view", scheduleHash);
  on("clock", scheduleHash);
  scheduleHash();
  onFrame((now) => {
    if (!hashDue || now <= hashDue) return;
    hashDue = 0;
    const h = `#${viewHash()}`;
    if (location.hash !== h) history.replaceState(history.state, "", h);
  });
  addEventListener("hashchange", () => {
    const p = new URLSearchParams(location.hash.slice(1));
    const v = parseHashView(p.get("v"));
    if (Object.keys(v).length) nav.flyTo(v, 600);
    const ms = parseVillageTime(p.get("t"));
    if (ms != null) clock.set(ms);
  }, { signal });

  $("copyLink").addEventListener("click", async () => {
    const url = ($("shareUrl").value = shareUrl());
    try {
      await navigator.clipboard.writeText(url);
      toast(t("share.copied"));
    } catch {
      $("shareUrl").select();
      toast(document.execCommand("copy") ? t("share.copied") : t("share.copyManual"));
    }
  });
  $("saveImage").addEventListener("click", () => {
    // Render and grab in the same task: the drawing buffer isn't preserved.
    capture().toBlob((blob) => {
      if (!blob) return toast(t("share.captureFailed"));
      downloadBlob(blob, `ober-woellstadt-${fmtVillageTime(clock.ms()).replace(/[:T]/g, "-")}.png`);
      toast(t("share.saved"));
    }, "image/png");
  });
  wire($("copyLink"), "hi75-soft");
  wire($("saveImage"), "hi75-soft");
  return { syncPanel: () => { $("shareUrl").value = shareUrl(); }, publicUrl };
}
