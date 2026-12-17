#!/usr/bin/env python3
"""Export a public Google My Maps map to GeoJSON and/or CSV.

    mymaps_export.py SOURCE [-o BASENAME] [-f geojson|csv|both]
                     [--plain-text] [--styles] [--bom] [--timeout SECONDS]
    mymaps_export.py NAME=SOURCE NAME=SOURCE ... [-o FOLDER] [...]

SOURCE is one of:
  * a My Maps URL (viewer / edit / embed), or any link that redirects to one
  * a bare map ID (the value of the "mid" parameter)
  * a local .kml or .kmz file

With several named sources each map is written to FOLDER/NAME.geojson, and
FOLDER/sources.json lists them so the viewer shows them together.

Nothing here ever writes overlay.geojson, or any file listed under "overlays"
in sources.json: those hold places you add yourself, and they survive every pull.

Standard library only.
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import logging
import math
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from collections import Counter
from html.parser import HTMLParser
from pathlib import Path
from typing import Iterator

log = logging.getLogger("mymaps_export")

KML_ENDPOINT = "https://www.google.com/maps/d/kml"
USER_AGENT = "Mozilla/5.0"
MID_RE = re.compile(r"[A-Za-z0-9_-]{10,}")

# Property names the exporter owns. ExtendedData columns with the same name are
# kept under "data_<name>" instead of overwriting them.
BASE_PROPS = ("layer", "name", "description")
CSV_GEOMETRY_COLS = ("geometry_type", "latitude", "longitude", "coordinates_json")


class ExportError(Exception):
    """A failure the user can act on; printed without a traceback."""


# --------------------------------------------------------------------------
# Fetching
# --------------------------------------------------------------------------

def find_mid(url: str, _depth: int = 0) -> str | None:
    """Find a map ID in a URL, including one buried in a login/consent redirect."""
    parts = urllib.parse.urlparse(url)
    for raw in (parts.query, parts.fragment):
        params = urllib.parse.parse_qs(raw)
        mid = params.get("mid", [""])[0]
        if MID_RE.fullmatch(mid):
            return mid
        if _depth < 3:
            for key in ("continue", "followup"):
                for nested in params.get(key, []):
                    found = find_mid(nested, _depth + 1)
                    if found:
                        return found
    return None


def _open(url: str, timeout: float):
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    return urllib.request.urlopen(req, timeout=timeout)


def resolve_mid(source: str, timeout: float = 30) -> str:
    """Turn a URL or bare ID into a map ID, following redirects only if needed."""
    source = source.strip()
    if MID_RE.fullmatch(source):
        return source
    if "://" not in source:
        source = "https://" + source

    mid = find_mid(source)
    if mid:
        return mid

    try:
        with _open(source, timeout) as resp:
            final_url = resp.geturl()
    except urllib.error.HTTPError as e:
        raise ExportError(f"Could not open {source}: HTTP {e.code} {e.reason}") from e
    except OSError as e:  # URLError, timeouts, DNS failures
        raise ExportError(f"Could not open {source}: {e}") from e

    mid = find_mid(final_url)
    if not mid:
        raise ExportError(
            f"No 'mid' parameter in {source} or in the URL it resolves to ({final_url}). "
            "Expected a My Maps link such as https://www.google.com/maps/d/viewer?mid=..."
        )
    return mid


def fetch_kml(mid: str, timeout: float = 30) -> bytes:
    """Download the full KML for a public map."""
    query = urllib.parse.urlencode({"mid": mid, "forcekml": 1})
    url = f"{KML_ENDPOINT}?{query}"
    try:
        with _open(url, timeout) as resp:
            host = urllib.parse.urlparse(resp.geturl()).hostname or ""
            body = resp.read()
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            raise ExportError("Map is private (Google refused access). Share it as "
                              "'Anyone with the link' and try again.") from e
        if e.code == 404:
            raise ExportError(f"No map found with ID {mid} (deleted, or the ID is wrong).") from e
        raise ExportError(f"Google returned HTTP {e.code} {e.reason} for map {mid}.") from e
    except OSError as e:
        raise ExportError(f"Could not download map {mid}: {e}") from e

    if host == "accounts.google.com":
        raise ExportError("Map is private (redirected to Google sign-in). Share it as "
                          "'Anyone with the link' and try again.")
    if host == "consent.google.com":
        raise ExportError("Google served a cookie-consent page instead of the map data.")
    return body


# --------------------------------------------------------------------------
# KML parsing
# --------------------------------------------------------------------------

def local(tag: str) -> str:
    """Tag name without its XML namespace."""
    return tag.rsplit("}", 1)[-1]


def text_of(elem: ET.Element, path: str) -> str:
    return (elem.findtext(path) or "").strip()


def unwrap_kmz(data: bytes) -> bytes:
    """Return the KML inside a KMZ archive; pass plain KML through unchanged."""
    if not data.startswith(b"PK\x03\x04"):
        return data
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        names = [n for n in archive.namelist() if n.lower().endswith(".kml")]
        if not names:
            raise ExportError("KMZ archive contains no .kml file.")
        return archive.read("doc.kml" if "doc.kml" in names else names[0])


def parse_root(data: bytes) -> ET.Element:
    data = unwrap_kmz(data)
    try:
        root = ET.fromstring(data)
    except ET.ParseError as e:
        raise ExportError(f"Not valid KML ({e}). Data starts with: {data[:80]!r}") from e
    if local(root.tag) not in ("kml", "Document", "Folder"):
        raise ExportError(f"Not a KML document (root element is <{local(root.tag)}>).")
    return root


_COMMA_SPACE = re.compile(r"\s*,\s*")


def parse_coords(text: str | None, bad: list[str]) -> list[list[float]]:
    """Parse KML 'lng,lat[,alt]' tuples into GeoJSON [lng, lat] positions.

    Altitude is dropped. Malformed tuples are skipped and recorded in `bad`.
    """
    coords = []
    for token in _COMMA_SPACE.sub(",", text or "").split():
        parts = token.split(",")
        try:
            lng, lat = float(parts[0]), float(parts[1])
        except (IndexError, ValueError):
            bad.append(token)
            continue
        if not (math.isfinite(lng) and math.isfinite(lat)):
            bad.append(token)
            continue
        coords.append([lng, lat])
    return coords


def _signed_area(ring: list[list[float]]) -> float:
    return sum(x1 * y2 - x2 * y1 for (x1, y1), (x2, y2) in zip(ring, ring[1:])) / 2


def _ring(text: str | None, bad: list[str], *, ccw: bool) -> list[list[float]] | None:
    """A closed ring wound the way RFC 7946 wants (outer CCW, holes CW)."""
    ring = parse_coords(text, bad)
    if ring and ring[0] != ring[-1]:
        ring.append(list(ring[0]))
    if len(ring) < 4:
        return None
    area = _signed_area(ring)
    if area and (area > 0) != ccw:
        ring.reverse()
    return ring


def merge_geometries(geoms: list[dict]) -> dict | None:
    """Combine geometries: one stays as is, same-typed become Multi*, mixed
    become a GeometryCollection. Nested collections are flattened."""
    flat: list[dict] = []
    for g in geoms:
        if g["type"] == "GeometryCollection":
            flat.extend(g["geometries"])
        elif g["type"].startswith("Multi"):
            flat.extend({"type": g["type"][5:], "coordinates": c} for c in g["coordinates"])
        else:
            flat.append(g)
    if not flat:
        return None
    if len(flat) == 1:
        return flat[0]
    types = {g["type"] for g in flat}
    if len(types) == 1:
        return {"type": "Multi" + types.pop(), "coordinates": [g["coordinates"] for g in flat]}
    return {"type": "GeometryCollection", "geometries": flat}


def convert_geometry(elem: ET.Element, bad: list[str]) -> dict | None:
    """Convert one KML geometry element (dispatching on its own tag)."""
    tag = local(elem.tag)
    if tag == "Point":
        coords = parse_coords(elem.findtext("{*}coordinates"), bad)
        return {"type": "Point", "coordinates": coords[0]} if coords else None
    if tag in ("LineString", "LinearRing"):
        coords = parse_coords(elem.findtext("{*}coordinates"), bad)
        return {"type": "LineString", "coordinates": coords} if len(coords) >= 2 else None
    if tag == "Polygon":
        outer = _ring(elem.findtext("{*}outerBoundaryIs/{*}LinearRing/{*}coordinates"), bad, ccw=True)
        if outer is None:
            return None
        rings = [outer]
        for inner in elem.findall("{*}innerBoundaryIs/{*}LinearRing/{*}coordinates"):
            hole = _ring(inner.text, bad, ccw=False)
            if hole:
                rings.append(hole)
        return {"type": "Polygon", "coordinates": rings}
    if tag == "MultiGeometry":
        return merge_geometries([g for child in elem if (g := convert_geometry(child, bad))])
    return None


def placemark_geometry(pm: ET.Element) -> dict | None:
    bad: list[str] = []
    geometry = merge_geometries([g for child in pm if (g := convert_geometry(child, bad))])
    if bad:
        log.warning("%r: skipped %d malformed coordinate tuple(s), e.g. %r",
                    text_of(pm, "{*}name"), len(bad), bad[0])
    return geometry


class _TextExtractor(HTMLParser):
    _BREAKS = {"br", "p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6"}

    def __init__(self) -> None:
        super().__init__()
        self.parts: list[str] = []

    def handle_starttag(self, tag, attrs):
        if tag in self._BREAKS:
            self.parts.append("\n")

    def handle_data(self, data):
        self.parts.append(data)


def html_to_text(value: str) -> str:
    """Strip tags and entities; <br> and block elements become newlines."""
    if "<" not in value and "&" not in value:
        return value
    parser = _TextExtractor()
    parser.feed(value)
    parser.close()
    text = "".join(parser.parts).replace("\xa0", " ")
    text = re.sub(r"[ \t]*\n[ \t]*", "\n", text)
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def placemark_properties(pm: ET.Element, layer: str, plain_text: bool) -> dict:
    base = {"layer": layer, "name": text_of(pm, "{*}name"), "description": text_of(pm, "{*}description")}
    props = dict(base)
    if plain_text:
        props["description"] = html_to_text(base["description"])

    # Spreadsheet columns and other custom fields live in ExtendedData.
    extended = [(d.get("name"), d.findtext("{*}value"))
                for d in pm.findall("{*}ExtendedData/{*}Data")]
    extended += [(d.get("name"), d.text)
                 for d in pm.findall("{*}ExtendedData/{*}SchemaData/{*}SimpleData")]
    for key, value in extended:
        if not key:
            continue
        value = (value or "").strip()
        if key in BASE_PROPS:
            if value == base[key]:
                continue  # the column My Maps already used for this field
            key = f"data_{key}"
        props[key] = value
    return props


# ---- optional styling ----------------------------------------------------

def _kml_color(text: str) -> tuple[str, float] | None:
    """KML 'aabbggrr' -> ('#rrggbb', opacity)."""
    text = text.strip().lstrip("#")
    if not re.fullmatch(r"[0-9a-fA-F]{8}", text):
        return None
    a, b, g, r = (text[i:i + 2] for i in (0, 2, 4, 6))
    return f"#{r}{g}{b}".lower(), round(int(a, 16) / 255, 2)


def build_style_table(root: ET.Element) -> dict[str, ET.Element]:
    """Map style IDs to <Style> elements, resolving StyleMaps to their normal style."""
    styles = {s.get("id"): s for s in root.iterfind(".//{*}Style") if s.get("id")}
    for style_map in root.iterfind(".//{*}StyleMap"):
        for pair in style_map.findall("{*}Pair"):
            if text_of(pair, "{*}key") != "normal":
                continue
            target = styles.get(text_of(pair, "{*}styleUrl").lstrip("#"))
            if target is None:
                target = pair.find("{*}Style")
            if target is not None and style_map.get("id"):
                styles[style_map.get("id")] = target
    return styles


def style_properties(pm: ET.Element, styles: dict[str, ET.Element]) -> dict:
    """Colours as simplestyle-spec properties (understood by geojson.io, GitHub, etc)."""
    props: dict = {}
    style_id = text_of(pm, "{*}styleUrl").lstrip("#")
    if style_id:
        props["style_id"] = style_id
    style = pm.find("{*}Style")
    if style is None:
        style = styles.get(style_id)
    if style is None:
        return props

    if icon := _kml_color(text_of(style, "{*}IconStyle/{*}color")):
        props["marker-color"] = icon[0]
    if line := _kml_color(text_of(style, "{*}LineStyle/{*}color")):
        props["stroke"], props["stroke-opacity"] = line
    width = text_of(style, "{*}LineStyle/{*}width")
    try:
        props["stroke-width"] = float(width)
    except ValueError:
        pass
    if fill := _kml_color(text_of(style, "{*}PolyStyle/{*}color")):
        props["fill"], props["fill-opacity"] = fill
    return props


# ---- document walk --------------------------------------------------------

def iter_placemarks(elem: ET.Element, layer: str = "") -> Iterator[tuple[str, ET.Element]]:
    """Yield (layer, placemark) for every placemark, at any depth.

    The layer is the enclosing folder name; nested folders join with ' / '.
    Placemarks outside any folder get an empty layer.
    """
    for child in elem:
        tag = local(child.tag)
        if tag == "Placemark":
            yield layer, child
        elif tag == "Folder":
            name = text_of(child, "{*}name")
            yield from iter_placemarks(child, f"{layer} / {name}" if layer and name else name or layer)
        elif tag == "Document":
            yield from iter_placemarks(child, layer)


def parse_kml_to_features(kml_bytes: bytes, *, plain_text: bool = False,
                          styles: bool = False) -> tuple[list[dict], str]:
    """Return (GeoJSON features, map name)."""
    root = parse_root(kml_bytes)
    style_table = build_style_table(root) if styles else None

    features = []
    for layer, pm in iter_placemarks(root):
        props = placemark_properties(pm, layer, plain_text)
        if style_table is not None:
            for key, value in style_properties(pm, style_table).items():
                props.setdefault(key, value)
        features.append({"type": "Feature", "geometry": placemark_geometry(pm), "properties": props})

    if not features:
        link = root.find(".//{*}NetworkLink/{*}Link/{*}href")
        if link is not None and (link.text or "").strip():
            raise ExportError("This KML is only a pointer to the live map, not the data. "
                              f"Run again with this URL instead: {link.text.strip()}")

    name = text_of(root, "{*}Document/{*}name") or text_of(root, "{*}name")
    return features, name


# --------------------------------------------------------------------------
# Export
# --------------------------------------------------------------------------

def write_if_changed(path: str | Path, data: bytes) -> bool:
    """Write atomically, and only if the content differs. Returns True if written.

    A reader (e.g. a viewer polling the file) never sees a partial file, and the
    modification time only moves when the data really changed.
    """
    path = Path(path)
    try:
        if path.read_bytes() == data:
            return False
    except FileNotFoundError:
        pass
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_bytes(data)
    os.replace(tmp, path)
    return True


def geojson_text(features: list[dict], name: str = "") -> str:
    """A FeatureCollection with one feature per line (compact, diff-friendly)."""
    head = '{"type": "FeatureCollection",'
    if name:
        head += f' "name": {json.dumps(name, ensure_ascii=False)},'
    lines = [json.dumps(feat, ensure_ascii=False, separators=(",", ":")) for feat in features]
    return head + ' "features": [\n' + ",\n".join(lines) + "\n]}\n"


def export_geojson(features: list[dict], path: str | Path, name: str = "") -> bool:
    return write_if_changed(path, geojson_text(features, name).encode("utf-8"))


def _positions(geom: dict) -> Iterator[list[float]]:
    if geom["type"] == "GeometryCollection":
        for g in geom["geometries"]:
            yield from _positions(g)
        return

    def walk(node):
        if node and isinstance(node[0], (int, float)):
            yield node
        else:
            for item in node:
                yield from walk(item)

    yield from walk(geom["coordinates"])


def representative_point(geom: dict | None) -> tuple[float | str, float | str]:
    """(lat, lng): the point itself, or the bounding-box centre of anything else."""
    if not geom:
        return "", ""
    if geom["type"] == "Point":
        lng, lat = geom["coordinates"]
        return lat, lng
    lngs, lats = zip(*_positions(geom))
    return round((min(lats) + max(lats)) / 2, 7), round((min(lngs) + max(lngs)) / 2, 7)


def csv_text(features: list[dict]) -> str:
    """One row per feature.

    latitude/longitude hold the point itself for Points and the bounding-box
    centre for other geometries (see geometry_type). coordinates_json holds the
    GeoJSON coordinates (or the member geometries of a GeometryCollection).
    Custom columns keep the order in which they first appear in the map.
    """
    base_cols = list(BASE_PROPS) + list(CSV_GEOMETRY_COLS)
    column_for: dict[str, str] = {}
    used = set(base_cols)
    for feat in features:
        for key in feat["properties"]:
            if key in BASE_PROPS or key in column_for:
                continue
            column = key
            while column in used:
                column = f"data_{column}"
            used.add(column)
            column_for[key] = column

    out = io.StringIO(newline="")
    writer = csv.DictWriter(out, fieldnames=base_cols + list(column_for.values()), restval="")
    writer.writeheader()
    for feat in features:
        geom = feat["geometry"]
        props = feat["properties"]
        lat, lng = representative_point(geom)
        row = {key: props.get(key, "") for key in BASE_PROPS}
        row["geometry_type"] = geom["type"] if geom else ""
        row["latitude"], row["longitude"] = lat, lng
        if geom:
            body = geom["geometries"] if geom["type"] == "GeometryCollection" else geom["coordinates"]
            row["coordinates_json"] = json.dumps(body, separators=(",", ":"))
        for key, column in column_for.items():
            if key in props:
                row[column] = props[key]
        writer.writerow(row)
    return out.getvalue()


def export_csv(features: list[dict], path: str | Path, bom: bool = False) -> bool:
    return write_if_changed(path, csv_text(features).encode("utf-8-sig" if bom else "utf-8"))


# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------

def load_source(source: str, timeout: float) -> tuple[bytes, str]:
    """Return (kml bytes, fallback output name)."""
    path = Path(source)
    if path.is_file():
        return path.read_bytes(), path.stem
    if path.suffix.lower() in (".kml", ".kmz") and "://" not in source:
        raise ExportError(f"File not found: {source}")
    mid = resolve_mid(source, timeout)
    return fetch_kml(mid, timeout), mid


def slugify(name: str) -> str:
    return re.sub(r"[^\w.-]+", "_", name).strip("_.")


LABEL_RE = re.compile(r"([A-Za-z0-9][A-Za-z0-9_-]*)=(.+)", re.S)
RESERVED_LABELS = ("overlay", "sources")     # data/overlay.geojson is yours; sources.json is the list of maps


def split_label(arg: str) -> tuple[str | None, str]:
    """'cafes=MAP_ID' -> ('cafes', 'MAP_ID'); a plain source has no label."""
    m = LABEL_RE.fullmatch(arg)
    return (m[1], m[2]) if m else (None, arg)


def export_one(source: str, base: str | None, args: argparse.Namespace) -> tuple[str, str]:
    """Export one map; `base` is the output path without extension. Returns (map name, base used)."""
    data, fallback_name = load_source(source, args.timeout)
    features, map_name = parse_kml_to_features(data, plain_text=args.plain_text, styles=args.styles)
    if not features:
        raise ExportError("The map contains no placemarks.")

    base = base or slugify(map_name) or slugify(fallback_name) or "map"
    results = []
    if args.format in ("geojson", "both"):
        changed = export_geojson(features, f"{base}.geojson", map_name)
        results.append(f"{base}.geojson ({'updated' if changed else 'unchanged'})")
    if args.format in ("csv", "both"):
        changed = export_csv(features, f"{base}.csv", bom=args.bom)
        results.append(f"{base}.csv ({'updated' if changed else 'unchanged'})")

    layers = Counter(f["properties"]["layer"] or "(no layer)" for f in features)
    kinds = Counter(f["geometry"]["type"] if f["geometry"] else "no geometry" for f in features)
    print(f"{map_name or base}: {len(features)} features", file=sys.stderr)
    print("  layers:     " + ", ".join(f"{k} ({v})" for k, v in layers.items()), file=sys.stderr)
    print("  geometries: " + ", ".join(f"{k} ({v})" for k, v in kinds.items()), file=sys.stderr)
    print("  files:      " + ", ".join(results), file=sys.stderr)
    return map_name, base


def export_collection(labelled: list[tuple[str | None, str]], args: argparse.Namespace) -> int:
    """Export several named maps into one folder, with a sources.json listing them for the viewer.

    A map that fails keeps its previous file and its place in the list; the others still update.
    """
    labels = [label for label, _ in labelled]
    if None in labels:
        raise ExportError("With several maps, give each a short name: cafes=MAP_ID rides=MAP_ID")
    for label in labels:
        if label.lower() in RESERVED_LABELS:
            raise ExportError(f"'{label}' cannot be used as a map name (reserved: {', '.join(RESERVED_LABELS)}).")
    if len({label.lower() for label in labels}) != len(labels):
        raise ExportError("Each map needs a different name.")

    folder = Path(args.output or "data")
    manifest_path = folder / "sources.json"
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        if not isinstance(manifest, dict):
            manifest = {}
    except (OSError, ValueError):
        manifest = {}
    previous = {s["label"]: s for s in manifest.get("sources") or [] if isinstance(s, dict) and "label" in s}

    # Files you listed as overlays in sources.json are yours; a map may not take their names.
    yours = {Path(f).stem.lower() for f in manifest.get("overlays") or [] if isinstance(f, str) and "/" not in f}
    for label in labels:
        if label.lower() in yours:
            raise ExportError(f"'{label}' is the name of one of your overlay files in {manifest_path}; pick another name for the map.")

    sources, failed = [], 0
    for label, source in labelled:
        try:
            map_name, _ = export_one(source, str(folder / label), args)
            sources.append({"file": f"{label}.geojson", "label": label, "name": map_name or label})
        except ExportError as e:
            failed += 1
            print(f"error: {label}: {e}", file=sys.stderr)
            if (folder / f"{label}.geojson").is_file():      # keep serving the last good copy
                sources.append({"file": f"{label}.geojson", "label": label,
                                "name": previous.get(label, {}).get("name", label)})

    if args.format in ("geojson", "both") and sources:
        # Everything else in the file (such as your "overlays" list) is kept as it was.
        kept = {key: value for key, value in manifest.items() if key != "sources"}
        text = json.dumps({"sources": sources, **kept}, indent=2, ensure_ascii=False) + "\n"
        changed = write_if_changed(manifest_path, text.encode("utf-8"))
        print(f"{manifest_path} ({'updated' if changed else 'unchanged'}): {len(sources)} map(s)", file=sys.stderr)
    return 1 if failed else 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description="Export public Google My Maps maps to GeoJSON and/or CSV.",
        epilog="One map: mymaps_export.py MAP -o data/map. "
               "Several: mymaps_export.py cafes=MAP rides=MAP -o data, which writes data/cafes.geojson, "
               "data/rides.geojson and data/sources.json for the viewer.")
    ap.add_argument("source", nargs="+",
                    help="My Maps URL, bare map ID, or local .kml/.kmz file; prefix with NAME= when giving several")
    ap.add_argument("-o", "--output",
                    help="one map: output path without extension (default: the map's name); "
                         "several: the folder to write into (default: data)")
    ap.add_argument("-f", "--format", choices=("geojson", "csv", "both"), default="both")
    ap.add_argument("--plain-text", action="store_true", help="convert HTML descriptions to plain text")
    ap.add_argument("--styles", action="store_true",
                    help="add colours as simplestyle properties (marker-color, stroke, fill)")
    ap.add_argument("--bom", action="store_true", help="write the CSV with a UTF-8 BOM, for Excel")
    ap.add_argument("--timeout", type=float, default=30, help="network timeout in seconds (default 30)")
    args = ap.parse_args(argv)

    logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(message)s", stream=sys.stderr)
    labelled = [split_label(arg) for arg in args.source]
    try:
        if len(labelled) == 1 and labelled[0][0] is None:
            export_one(labelled[0][1], args.output, args)
            return 0
        return export_collection(labelled, args)
    except ExportError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
