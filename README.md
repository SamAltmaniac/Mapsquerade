# Mapsquerade

A public Google My Maps map, wearing your own places on top and kept behind
a key if you like. It keeps a local copy of the map and gives you a viewer for
it that works without Google:

- **Exporter** (`mymaps_export.py`): map link or ID in, GeoJSON and CSV out.
- **Viewer** (`viewer.html`): layers, popups, text and SQL search, multi-stop
  routing with stop-order optimisation, and a crawl planner (most stops in a
  set time).
- **Your own places**: personal maps, as many as you like, kept in an overlay
  file of their own, shown on top of the public data and never touched by a
  pull. Several public maps can be shown together.
- **Scheduled pull**: a GitHub Actions workflow that commits the data to this
  repo, and/or a NixOS module that updates and serves it on your own machine.

```
mymaps_export.py            exporter (Python 3, standard library only)
viewer.html, routing.js     viewer (static files, no build step)
mapcrypt.js, mapcrypt-cli.js  locking data with a key (viewer and command line)
data/                       map.geojson and map.csv, written by the exporter
data/overlay.geojson        your own places; no pull ever writes this
tests/                      exporter and routing tests
.github/workflows/pull.yml  scheduled pull + commit
.github/workflows/pages.yml publishes the viewer to GitHub Pages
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
`id`, `layer`, `name`, `description`, `geometry_type`, `latitude`, `longitude`,
`source`, `mine` and one column per custom field in the map. `source` is the
name of the map a place belongs to: a public map (`map` when there is only
one) or one of your personal maps. `mine` is 1 for your own places and 0 for
the rest. **Fields** lists the columns; tap one to insert it (names with
spaces need double quotes, which it adds).

- Plain numbers are stored as numbers, so `Rating >= 4` compares numerically.
  Values with a leading zero (phone numbers, postcodes) stay text.
- Blank cells are `NULL`. In SQLite any text sorts above any number, so a
  column mixing numbers and words needs `typeof(Rating) != 'text'` to compare
  only the numbers.
- For lines and areas, `latitude`/`longitude` are the centre of the bounding box.
- The table is read-only and is rebuilt on every data refresh. The current
  search stays applied across refreshes and is kept in the page URL (`?q=`).

### Your own places (personal maps)

Places you add are kept apart from the public maps' data, in
`data/overlay.geojson`. The exporter refuses to write that file, so a refresh
of the public data can add, move or remove its places without ever affecting
yours. The viewer merges everything each time it loads: your places get a
dark ring, appear in search and SQL with `mine = 1`, and can be routed and
crawled like any other.

Your places are grouped into **personal maps**, as many as you like: "Pubs to
try", "Family", "Client sites". Every place belongs to one, and that name is
its `source`, so `source = 'Family'` finds them. A personal map is separate
from a layer: a place in "Pubs to try" can sit in the public `Pubs` layer and
share its colour, or keep a layer of its own.

To add a place, open **My places**, then long-press the map or use **Add a
place**. Drag the pin, give it a name and choose its personal map: pick an
existing one or type a new name to start another. Layer and other fields
(`Field: value` lines) are optional. Places saved this way can be edited or
deleted from their popup.

**My places** also lists every map, public and personal, with a switch to
hide or show each one. Hidden maps stay out of routes and crawls too, and the
choice is remembered on that device.

A static page cannot write files, so new places are first stored in the
browser, on that device only. To make them permanent and visible everywhere:

1. **Download** (or **Copy**) with "All personal maps" selected. The result
   holds everything in the overlay file plus the places on this device.
2. Save it as `data/overlay.geojson` and commit it.
3. When the viewer next finds those places in the file, it drops the device's
   copies.

To hand one personal map to someone else, pick it in the same list before
downloading: you get a file with just that map.

The file is ordinary GeoJSON with one feature per line, so it can also be
edited by hand. Each feature needs a `geometry` and a `properties.name`. Its
personal map is `properties.overlay`; without one it takes the file's own
`name`, and failing that "My places". `layer`, `description` and any other
properties are optional. Personal maps only add places. They cannot hide or
change a place on a public map.

One file can hold all your personal maps, and that is the simplest setup. If
you would rather keep some in files of their own (one shared with a friend,
say), list them in `data/sources.json`:

```json
{ "overlays": ["overlay.geojson", "family.geojson"] }
```

The exporter keeps that list when it rewrites the file, never writes the
files named in it, and refuses to give a public map the same name as one of
them. `viewer.html?overlay=a.geojson,b.geojson` does the same for one visit.

### Several maps

```sh
python3 mymaps_export.py cafes=MAP_ID rides=MAP_ID -o data --styles
```

writes `data/cafes.geojson`, `data/rides.geojson` and `data/sources.json`, the
list the viewer reads to show them together. Each place's `source` is the name
you gave its map, so `source = 'rides'` filters to one map. Layers with the
same name in different maps are shown as one layer. If one map fails to pull,
the others still update, its last good copy stays, and the command exits
non-zero. With a single unnamed map nothing changes: `-o data/map` as before.
Delete `data/sources.json` if you go back from several maps to one.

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

Leaflet and sql.js from jsDelivr, street map tiles from OpenStreetMap's own
tile server, and routing as above. Without sql.js, plain-word search still works. Map content is treated
as untrusted and shown as text, never as HTML.

The data is re-checked every 5 minutes (`?refresh=SECONDS`) and redrawn only
when it changed. A failed check keeps the last good copy on screen.

### Hosting options

To change the defaults without editing `viewer.html`, define
`window.MYMAPS_CONFIG` in a script placed before the page's own script:

```html
<script>
window.MYMAPS_CONFIG = {
  data: "data/map.geojson",   // where the GeoJSON is; an array for several maps
  overlay: "data/overlay.geojson",   // your own places: a path, an array, or false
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
   add `MAP_ID`: one map ID, or for several maps `name=ID` pairs separated by
   spaces or new lines. Until it is set, the scheduled runs do nothing.
2. Settings > Actions > General > Workflow permissions: allow read and write.
3. Actions > Pull map data > Run workflow, to do the first pull.

The workflow never commits `data/overlay.geojson`; you commit that yourself
when you add places.

Things to know: scheduled runs can start late; GitHub disables schedules in
public repositories after 60 days without repository activity; a private
repository uses Actions minutes (hourly is roughly 720 a month).

### On your phone (GitHub Pages)

`.github/workflows/pages.yml` publishes the viewer and the map data as a
website at `https://OWNER.github.io/REPO/`, so it opens on a phone anywhere.
It is off until you opt in:

1. Settings > Pages > Build and deployment > Source: **GitHub Actions**.
2. Add the repository variable `PUBLISH_PAGES` with the value `true`.
3. Actions > Publish viewer > Run workflow.

After that it republishes on every push, and whenever the scheduled pull
commits new data. Because the site is served over https, **Start from my
location** works there.

A Pages site is public: anyone who has the address can open it. So:

- Your personal maps are left out of the site unless you also set the
  variable `PUBLISH_PERSONAL_MAPS` to `true`. Leaving them out of the site
  does not hide them if the repository itself is public.
- Places you add on the phone are stored in that phone's browser and are not
  uploaded anywhere. They show on that phone only, until you export them.
- On GitHub's free plan, Pages is only offered for public repositories.

To keep the data unreadable even though the site and the repository are
public, lock it with a key (next section). Or serve it from your own machine
instead (the NixOS module below) and reach it over a private network.

### Locking the data with a key

Add a repository **secret** named `MAPS_KEY` (Settings > Secrets and variables
> Actions > Secrets) holding a long passphrase. From then on:

- **The repository holds only locked data.** The pull commits every file in
  `data/` encrypted, as `map.geojson.enc` and so on, and never in readable
  form. A file that has not changed keeps the same locked copy, so there is
  still one commit per real change. The export's output is kept out of the run
  logs, which are public in a public repository.
- **The site asks for the key.** It serves only locked files, and the viewer
  shows nothing until the key is entered. The data is opened in the browser;
  the key is not sent anywhere. "Remember on this device" keeps a key the
  browser can use but not reveal, and **Lock** forgets it.
- **Your personal maps are locked the same way.** In **My places**, tick
  "Locked with the map's key" before downloading, and commit the file as
  `data/overlay.geojson.enc`. Locked personal maps are always published,
  whatever `PUBLISH_PERSONAL_MAPS` says.

This is what makes a public repository workable. Things that stay visible to
anyone: the code, the names and sizes of the data files (including the short
names you gave your maps), and when they changed. Put `MAP_ID` in a secret
rather than a variable if the map's identity should stay out of sight too.

What to know before relying on it:

- **The key is the whole protection.** Anyone can download the locked files
  and try keys for as long as they like, with nothing to slow them down but
  the key's own strength. Use a long passphrase, such as five or more random
  words. (AES-256-GCM, with the key derived by PBKDF2-SHA-256, 600,000 rounds.)
- **History keeps what was committed.** Data committed readable before the
  key was set stays readable in the git history. Set `MAPS_KEY` before the
  first pull, or start a fresh repository.
- **Changing the key** does not re-lock old commits. To change it:
  `MAPS_KEY=old node mapcrypt-cli.js unseal data`, then
  `MAPS_KEY=new node mapcrypt-cli.js seal data`, commit, and update the secret.
- **Places added on a phone** sit unlocked in that phone's browser storage
  until you export them.
- **Unlocking needs https or localhost.** Browsers do not offer encryption to
  pages on plain http addresses.

To work on locked data on your own machine: `node mapcrypt-cli.js unseal data`
opens everything, `seal data` locks it again and removes the readable copies.
The key comes from `MAPS_KEY` or is asked for. `encrypt` and `decrypt` do
single files.

A repository can also stay readable while only the site is locked: with
`MAPS_KEY` set and readable files in `data/`, the Pages workflow locks the
copies it publishes. That only helps if the repository itself is private.

### NixOS

```nix
{
  inputs.mapsquerade.url = "github:OWNER/REPO";

  # in your system's modules:
  imports = [ inputs.mapsquerade.nixosModules.default ];

  services.mapsquerade = {
    enable = true;
    # Either follow the repository that the workflow above keeps current ...
    repoUrl = "https://github.com/OWNER/REPO.git";
    # ... or pull from Google on this machine instead, one map or several:
    # mapId = "YOUR_MAP_ID";
    # maps = { cafes = "MAP_ID"; rides = "MAP_ID"; };
    # overlayFile = ./my-places.geojson;   # your own places, when pulling from Google
  };
}
```

This serves the viewer at <http://localhost:8080/> and updates the data
hourly. Options: `interval`, `port`, `listenAddress`, `openFirewall`,
`branch`, `dataDir`, `exportArgs`, `package` (see `nix/module.nix`).
`repoUrl` must be readable without credentials, and with it the overlay is the
repository's `data/overlay.geojson`. If the repository's data is locked, set
`keyFile` to a file holding the key and the machine opens the data itself;
without it the viewer asks for the key, which only works on localhost or https. State lives in
`/var/lib/mapsquerade`; `systemctl start mapsquerade-pull` updates now.

There is no `flake.lock` yet: run `nix flake lock` once and commit it.
`nix build` gives `mymaps-export` on its own; `nix flake check` runs the tests.

### Anything else

```cron
17 * * * * cd "$HOME/mapsquerade" && python3 mymaps_export.py MAP_ID -o data/map --styles >> pull.log 2>&1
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
