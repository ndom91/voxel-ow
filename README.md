<img src="web/assets/pixel/brand/wappen-128x144@4x.png" width="96" align="right" alt="Wappen von Wöllstadt">

<h1>Voxel-Wöllstadt</h1>

**A living voxel diorama of [Ober-Wöllstadt](https://de.wikipedia.org/wiki/Ober-W%C3%B6llstadt), built from open geodata.**

Every house, tree and street in this little Wetterau village comes from official open data, turned into half-metre voxels. The buses run to the timetable, the floodlights come on for home games, and the windows light up after dark.

**[Live](https://voxel-woellstadt.de)** · **[Run it](#run-it)** · **[How it's built](#how-its-built)** · **[Data & credits](#data--credits)**

![Ober-Wöllstadt on a December afternoon: the church, the football pitch with its flap board, and the village around it](.github/assets/hero.webp)

## What's in it

**→ The real village.** About 2,300 buildings from the Hessen LoD2 3D models, with roof colours sampled from 20 cm aerial photos and terrain from a 1 m elevation model.

**→ Hand-built St. Stephanus.** The 1753 Saalkirche is modelled procedurally: tower, spire, clock faces, arched windows and all.

**→ Trees one by one.** Each crown is placed from the surface model, with its own species: round leafy crowns, apple orchards, spruces and birches.

**→ Village buses.** FB-40, FB-70 and FB-71 drive their timetabled routes from Transitous. Open a stop on the live clock for onward stops, service notices and predicted departures when RMV supplies them.

**→ Flights overhead.** With the clock set to Live, nearby flights from [adsb.lol](https://adsb.lol/) cross the village on their real headings, slowed down so you can spot them. Hover for the flight number or click for altitude, speed and, when available, the route and a photo.

**→ Matchday.** A split-flap board at the Sportplatz shows the next home game, and the floodlights come on from 45 minutes before kickoff.

**→ A village clock.** Day and night, sun position, live weather from Open-Meteo (rain, snow, fog), and lit windows that follow the hour. Scrub to any time from the clock chip.

**→ Traffic.** Cars give way at junctions, pedestrians step around parked cars and the streets quieten down at night. Click a moving car or bus to follow it through the village.

**→ Clickable landmarks.** Short texts and photos from Wikipedia, Wikidata and Commons.

<table>
  <tr>
    <td><img src=".github/assets/church.webp" alt="St. Stephanus up close"></td>
    <td><img src=".github/assets/night.webp" alt="The old village core at night with lit windows"></td>
    <td><img src=".github/assets/matchday.webp" alt="The floodlit pitch on a winter evening"></td>
  </tr>
</table>

## Run it

You need **Node 26 with pnpm**, **Python 3.13+ with [uv](https://docs.astral.sh/uv/)**, and about 2 GB of free RAM for the build.

```sh
pnpm install

# 1. Download the open data (HVBG geodata + an OSM extract)
pipeline/fetch_hvbg.sh lod2 dgm1 dom1 dop20
uv run pipeline/fetch_osm.py

# 2. Build the voxel grid (about 10 s)
cd pipeline && uv run build.py && cd ..

# 3. Open it
pnpm dev
```

The build also writes `web/preview_ow_0.5m.html`, a single ~5 MB file with the viewer and the data inlined. It works offline, straight from `file://`. For live flights, use `pnpm dev`. No API key is needed.

**Handy keys:** `T` clock, `/` search, `M` minimap, `P` planes, `F` floodlights, `L` labels, `?` help.

### Optional RMV updates

Put `RMV_ACCESS_ID=your-key` in the project root's ignored `.dev.vars` and run `pnpm cf:dev` after building the village data. Open a stop with the clock set to Live. Plain `pnpm dev`, the standalone preview and simulated time use Transitous alone. See [RMV setup, limits and attribution](docs/rmv.md) before enabling the Worker in production.

## How it's built

**→ Pipeline** (`pipeline/`, Python). Quantises terrain, buildings, roofs, OSM ground, trees and props into a 3200 × 3200 column grid with a shared colour palette. Houses that sit askew to the grid get their own small rotated grids, so their walls stay straight.

**→ Viewer** (`web/`, three.js + Vite). Meshes chunks in web workers with three levels of detail, and draws everything with one voxel shader for lighting, fog and lit windows. The pixel HUD is plain DOM and CSS.

**→ Live data** (`worker/`, Cloudflare Workers). The Worker shares a single snapshot of nearby aircraft across visitors and caches bus timetables and departure updates.

**→ The voxel data format** is documented in [`docs/data-contract.md`](docs/data-contract.md).

## Data & credits

- **Geodata:** © Hessische Verwaltung für Bodenmanagement und Geoinformation (HVBG), [dl-de/by-2-0](https://www.govdata.de/dl-de/by-2-0): LoD2 buildings, DGM1, DOM1, DOP20.
- **Map data:** © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors, ODbL.
- **Bus timetables:** [Transitous](https://transitous.org) (MOTIS), from DELFI open data.
- **Departure updates:** [Rhein-Main-Verkehrsverbund (RMV)](https://www.rmv.de/).
- **Flight positions:** [adsb.lol](https://adsb.lol/) ([ODbL](https://opendatacommons.org/licenses/odbl/1-0/)).
- **Aircraft and routes:** [adsbdb](https://www.adsbdb.com/) (route data by David Taylor and Jim Mason), photos from [airport-data.com](https://airport-data.com/).
- **Weather:** [Open-Meteo](https://open-meteo.com), CC BY 4.0.
- **Fixtures:** transcribed from [fussball.de](https://www.fussball.de).
- **Landmark texts:** German Wikipedia (CC BY-SA 4.0), Wikidata (CC0), photos from Wikimedia Commons under their own licences.
- **Fonts:** Pixelify Sans, Jersey 10 and Monocraft, all SIL OFL 1.1, self-hosted.
- **UI sounds:** [button-sounds](https://www.npmjs.com/package/button-sounds) (MIT).
