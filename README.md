# mymaps-mirror

Keeps a local copy of a public Google My Maps map and gives you a viewer for
it that works without Google:

- **Exporter** (`mymaps_export.py`): map link or ID in, GeoJSON and CSV out.
- **Viewer** (`viewer.html`): layers, popups, text and SQL search, multi-stop
  routing with stop-order optimisation, and a crawl planner (most stops in a
  set time).
- **Scheduled pull**: a GitHub Actions workflow that commits the data to this
  repo, and/or a NixOS module that updates and serves it on your own machine.

```
mymaps_export.py            exporter (Python 3, standard library only)
viewer.html, routing.js     viewer (static files, no build step)
data/                       map.geojson and map.csv, written by the exporter
tests/                      exporter and routing tests
.github/workflows/pull.yml  scheduled pull + commit
.github/workflows/test.yml  tests on push
flake.nix, nix/             package and NixOS module
```

## Try it locally

```sh
python3 mymaps_export.py MAP_ID_OR_URL -o data/map --styles
python3 -m http.server 8080 --bind 127.0.0.1
```

Open <http://localhost:8080/viewer.html>. `MAP_ID_OR_URL` is the map's share
link or the `mid=` value from it; the map must be shared as "Anyone with the
link". The page has to be served over HTTP: opened as a file it cannot load
the data.

Exporter options (`--help` for all): `-f geojson|csv|both`, `--styles` (keep
the map's colours), `--plain-text` (strip HTML from descriptions), `--bom`
(CSV for Excel). It also accepts a local `.kml`/`.kmz` file.

## Viewer

### Search

Type in the box at the top and press Enter.

| You type | What happens |
| --- | --- |
| `lake cafe` | Plain words: places containing every word, in any field |
| `Rating >= 4 AND layer = 'Cafes' ORDER BY name` | A SQL condition on the `places` table |
| `SELECT layer, count(*) FROM places GROUP BY layer` | Any full query; it filters the map if it returns `id` |

SQL is SQLite, running in the browser. There is one table, `places`, with
`id`, `layer`, `name`, `description`, `geometry_type`, `latitude`, `longitude`
and one column per custom field in the map. **Fields** lists the columns; tap
one to insert it (names with spaces need double quotes, which it adds).

- Plain numbers are stored as numbers, so `Rating >= 4` compares numerically.
  Values with a leading zero (phone numbers, postcodes) stay text.
- Blank cells are `NULL`. In SQLite any text sorts above any number, so a
  column mixing numbers and words needs `typeof(Rating) != 'text'` to compare
  only the numbers.
- For lines and areas, `latitude`/`longitude` are the centre of the bounding box.
- The table is read-only and is rebuilt on every data refresh. The current
  search stays applied across refreshes and is kept in the page URL (`?q=`).

### Routing

**Route** (under the zoom buttons) opens the route panel. Add stops by:

- opening a place and choosing **Add to route**
- running a search and choosing **Route these** (keeps the result order)
- long-pressing or right-clicking the map while the panel is open
- **Start from my location** (browsers allow this only on https or localhost)

The first stop is the start. **Optimise order** finds the best visiting order:
one way, back to the start (**Return to start**), or ending at a fixed place
(**Keep last stop last**), by travel time or distance. Up to 12 stops the
answer is exact; from 13 to the limit of 25 it is a close approximation.
**Directions** lists the turns for each leg.

### Crawl

For "as many places as I can fit in an afternoon". In the route panel, open
**Crawl**:

1. Put the start first in the stop list and the destination last, or just a
   start with **Return to start** ticked for a loop.
2. Set the time available and the time to spend at each stop.
3. **Plan crawl**.

It fills in as many places as fit, in the best order, and reports how the time
divides between travelling and stops. Stop time is not counted at the start or
destination. Stops already between the start and destination are replaced.

Candidates are the places currently shown on the map, so narrow them with a
search (`layer = 'Pubs' AND Rating >= 4`) or the layer switches first. Places
too far to fit are dropped, and at most the 40 nearest the direct line go to
the routing server. The plan is exact while 12 or fewer places could fit at
all and a close approximation beyond that; the note under the buttons says
which. Travel mode comes from the **Travel** setting, so choose Walk for a walk.
If no routing server answers, travel times are estimated from straight-line
distance at a typical pace for the mode, and the note says so.

### Routing servers

Directions and travel times come from an OSRM routing server. By default that
is the public FOSSGIS service (car, bike, foot), which is for light use and
receives the coordinates of your stops. Alternatives:

- `viewer.html?router=http://localhost:5000` uses your own OSRM server
- `viewer.html?router=none` contacts no routing server; stops are joined by
  straight lines, with times estimated from straight-line distance

If the server cannot be reached the viewer falls back to straight lines and
says so. There is no live traffic.

### What the viewer loads from the internet

Leaflet and sql.js from jsDelivr, map tiles from OpenStreetMap, and routing as
above. Without sql.js, plain-word search still works. Map content is treated
as untrusted and shown as text, never as HTML.

The data is re-checked every 5 minutes (`?refresh=SECONDS`) and redrawn only
when it changed. A failed check keeps the last good copy on screen.

### Hosting options

To change the defaults without editing `viewer.html`, define
`window.MYMAPS_CONFIG` in a script placed before the page's own script:

```html
<script>
window.MYMAPS_CONFIG = {
  data: "data/map.geojson",   // where the GeoJSON is
  router: "none",             // an OSRM URL, or "none"
  mode: "foot",               // travel mode selected at first
  sqljs: "./",                // your own copy of sql.js instead of the CDN
  tiles: false,               // or { url, attribution } for another tile server
  backdrop: { url: "areas.geojson", nameProperty: "name" },
};
</script>
```

All keys are optional. With `tiles: false` no street map is requested, and
`backdrop` draws a GeoJSON file of areas (suburbs, say) underneath as a plain
base map. With `router: "none"` travel times are estimated from straight-line
distance at a typical pace for the chosen mode. Where WebAssembly cannot be
loaded, the SQL engine falls back to its slower plain-JavaScript build.

## Keeping the data current

The exporter is safe to run unattended: a failed pull exits non-zero and
leaves existing files alone, files are replaced atomically, and an unchanged
map leaves them untouched.

### GitHub Actions

`.github/workflows/pull.yml` runs hourly, exports the map into `data/` and
commits only when something changed, so `git log -p data/` is the map's
change history.

1. In the repository: Settings > Secrets and variables > Actions > Variables,
   add `MAP_ID`.
2. Settings > Actions > General > Workflow permissions: allow read and write.
3. Actions > Pull map data > Run workflow, to do the first pull.

Things to know: scheduled runs can start late; GitHub disables schedules in
public repositories after 60 days without repository activity; a private
repository uses Actions minutes (hourly is roughly 720 a month).

### NixOS

```nix
{
  inputs.mymaps-mirror.url = "github:OWNER/REPO";

  # in your system's modules:
  imports = [ inputs.mymaps-mirror.nixosModules.default ];

  services.mymaps-mirror = {
    enable = true;
    # Either follow the repository that the workflow above keeps current ...
    repoUrl = "https://github.com/OWNER/REPO.git";
    # ... or pull from Google on this machine instead:
    # mapId = "YOUR_MAP_ID";
  };
}
```

This serves the viewer at <http://localhost:8080/> and updates the data
hourly. Options: `interval`, `port`, `listenAddress`, `openFirewall`,
`branch`, `dataFile`, `exportArgs`, `package` (see `nix/module.nix`).
`repoUrl` must be readable without credentials. State lives in
`/var/lib/mymaps-mirror`; `systemctl start mymaps-mirror-pull` updates now.

There is no `flake.lock` yet: run `nix flake lock` once and commit it.
`nix build` gives `mymaps-export` on its own; `nix flake check` runs the tests.

### Anything else

```cron
17 * * * * cd "$HOME/mymaps-mirror" && python3 mymaps_export.py MAP_ID -o data/map --styles >> pull.log 2>&1
```

## Tests

```sh
python3 -m unittest discover -s tests
node --test "tests/*.test.js"
```

## Limits

- The export uses the same KML download link as the My Maps "Export" menu.
  Google does not document it as an API and could change it.
- Only what the KML contains is mirrored: places, lines, areas, their fields
  and colours. Custom icon images and photos stay on Google's servers.
