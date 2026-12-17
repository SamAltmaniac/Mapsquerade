"""Tests for mymaps_export. Run from the repository root:

    python3 -m unittest discover -s tests
"""

import csv
import io
import json
import sys
import tempfile
import unittest
import urllib.error
import zipfile
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import mymaps_export as m  # noqa: E402

NS = 'xmlns="http://www.opengis.net/kml/2.2"'


def kml(body: str, ns: str = NS) -> bytes:
    return f'<?xml version="1.0" encoding="UTF-8"?><kml {ns}><Document><name>Test map</name>{body}</Document></kml>'.encode()


def feats(body: str, **kw):
    return m.parse_kml_to_features(kml(body), **kw)[0]


MYMAPS_LIKE = """
<Style id="icon-1899-0288D1-normal"><IconStyle><color>ffd18802</color></IconStyle></Style>
<Style id="icon-1899-0288D1-highlight"><IconStyle><color>ffd18802</color></IconStyle></Style>
<StyleMap id="icon-1899-0288D1">
  <Pair><key>normal</key><styleUrl>#icon-1899-0288D1-normal</styleUrl></Pair>
  <Pair><key>highlight</key><styleUrl>#icon-1899-0288D1-highlight</styleUrl></Pair>
</StyleMap>
<Style id="poly-normal"><LineStyle><color>ff000000</color><width>1.2</width></LineStyle>
  <PolyStyle><color>4d00ff00</color></PolyStyle></Style>
<Folder><name>Cafes</name>
  <Placemark><name> Tilley's </name>
    <description><![CDATA[Good coffee<br>Open late &amp; loud<br><img src="https://example.com/a.jpg" />]]></description>
    <styleUrl>#icon-1899-0288D1</styleUrl>
    <ExtendedData>
      <Data name="name"><value>Tilley's</value></Data>
      <Data name="latitude"><value>-35.2</value></Data>
      <Data name="Rating"><value>4</value></Data>
      <Data name="layer"><value>custom layer value</value></Data>
    </ExtendedData>
    <Point><coordinates>149.1345,-35.2501,0</coordinates></Point>
  </Placemark>
</Folder>
<Folder><name>Routes</name>
  <Placemark><name>Loop</name>
    <LineString><coordinates>
      149.10,-35.30,0
      149.12,-35.28,0
      149.14,-35.30,0
    </coordinates></LineString>
  </Placemark>
  <Placemark><name>Lake</name><styleUrl>#poly-normal</styleUrl>
    <Polygon>
      <outerBoundaryIs><LinearRing><coordinates>0,0,0 0,10,0 10,10,0 10,0,0 0,0,0</coordinates></LinearRing></outerBoundaryIs>
      <innerBoundaryIs><LinearRing><coordinates>2,2,0 8,2,0 8,8,0 2,8,0 2,2,0</coordinates></LinearRing></innerBoundaryIs>
    </Polygon>
  </Placemark>
</Folder>
"""


class Geometry(unittest.TestCase):
    def test_basic_types(self):
        f = feats(MYMAPS_LIKE)
        self.assertEqual([x["geometry"]["type"] for x in f], ["Point", "LineString", "Polygon"])
        self.assertEqual(f[0]["geometry"]["coordinates"], [149.1345, -35.2501])
        self.assertEqual(len(f[1]["geometry"]["coordinates"]), 3)

    def test_polygon_winding_follows_rfc7946(self):
        # Source has a clockwise outer ring and a counter-clockwise hole.
        outer, hole = feats(MYMAPS_LIKE)[2]["geometry"]["coordinates"]
        self.assertGreater(m._signed_area(outer), 0)
        self.assertLess(m._signed_area(hole), 0)
        self.assertEqual(outer[0], outer[-1])

    def test_unclosed_ring_is_closed(self):
        g = feats("<Placemark><Polygon><outerBoundaryIs><LinearRing><coordinates>"
                  "0,0 1,0 1,1 0,1</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark>")[0]["geometry"]
        self.assertEqual(g["coordinates"][0][0], g["coordinates"][0][-1])
        self.assertEqual(len(g["coordinates"][0]), 5)

    def test_polygon_without_outer_ring_is_dropped(self):
        g = feats("<Placemark><Polygon><innerBoundaryIs><LinearRing><coordinates>"
                  "0,0 1,0 1,1 0,0</coordinates></LinearRing></innerBoundaryIs></Polygon></Placemark>")[0]["geometry"]
        self.assertIsNone(g)

    def test_multigeometry_same_type_becomes_multi(self):
        g = feats("<Placemark><MultiGeometry>"
                  "<Point><coordinates>1,2,0</coordinates></Point>"
                  "<Point><coordinates>3,4,0</coordinates></Point>"
                  "</MultiGeometry></Placemark>")[0]["geometry"]
        self.assertEqual(g, {"type": "MultiPoint", "coordinates": [[1.0, 2.0], [3.0, 4.0]]})

    def test_multigeometry_mixed_and_nested(self):
        g = feats("<Placemark><MultiGeometry>"
                  "<Point><coordinates>1,2</coordinates></Point>"
                  "<MultiGeometry><LineString><coordinates>0,0 1,1</coordinates></LineString>"
                  "<Point><coordinates>5,6</coordinates></Point></MultiGeometry>"
                  "</MultiGeometry></Placemark>")[0]["geometry"]
        self.assertEqual(g["type"], "GeometryCollection")
        self.assertEqual([x["type"] for x in g["geometries"]], ["Point", "LineString", "Point"])

    def test_multigeometry_with_one_member_unwraps(self):
        g = feats("<Placemark><MultiGeometry><Point><coordinates>1,2</coordinates></Point>"
                  "</MultiGeometry></Placemark>")[0]["geometry"]
        self.assertEqual(g["type"], "Point")

    def test_malformed_coordinates_are_skipped_with_warning(self):
        body = ("<Placemark><name>Bad</name><LineString><coordinates>"
                "1,2,0 oops 3, 4, 0 5 nan,1 7,8</coordinates></LineString></Placemark>"
                "<Placemark><name>Empty</name><Point><coordinates>   </coordinates></Point></Placemark>")
        with self.assertLogs("mymaps_export", "WARNING") as logs:
            f = feats(body)
        self.assertEqual(f[0]["geometry"]["coordinates"], [[1.0, 2.0], [3.0, 4.0], [7.0, 8.0]])
        self.assertIsNone(f[1]["geometry"])
        self.assertIn("'Bad'", logs.output[0])
        self.assertIn("3 malformed", logs.output[0])


class Structure(unittest.TestCase):
    def test_placemarks_outside_folders_and_nested_folders(self):
        body = ("<Placemark><name>Loose</name><Point><coordinates>1,1</coordinates></Point></Placemark>"
                "<Folder><name>A</name>"
                "<Placemark><name>In A</name><Point><coordinates>2,2</coordinates></Point></Placemark>"
                "<Folder><name>B</name>"
                "<Placemark><name>In B</name><Point><coordinates>3,3</coordinates></Point></Placemark>"
                "</Folder></Folder>")
        got = [(f["properties"]["layer"], f["properties"]["name"]) for f in feats(body)]
        self.assertEqual(got, [("", "Loose"), ("A", "In A"), ("A / B", "In B")])

    def test_no_namespace_and_other_namespace(self):
        pm = "<Placemark><name>X</name><Point><coordinates>1,2</coordinates></Point></Placemark>"
        for ns in ("", 'xmlns="http://earth.google.com/kml/2.1"'):
            f = m.parse_kml_to_features(kml(pm, ns))[0]
            self.assertEqual(f[0]["geometry"]["coordinates"], [1.0, 2.0], ns)

    def test_map_name(self):
        self.assertEqual(m.parse_kml_to_features(kml(MYMAPS_LIKE))[1], "Test map")

    def test_kmz(self):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("doc.kml", kml(MYMAPS_LIKE))
        self.assertEqual(len(m.parse_kml_to_features(buf.getvalue())[0]), 3)

    def test_network_link_only_gives_actionable_error(self):
        data = (f'<kml {NS}><Document><NetworkLink><Link><href>'
                'https://www.google.com/maps/d/kml?forcekml=1&amp;mid=abcDEF123456'
                '</href></Link></NetworkLink></Document></kml>').encode()
        with self.assertRaisesRegex(m.ExportError, "mid=abcDEF123456"):
            m.parse_kml_to_features(data)

    def test_html_instead_of_kml(self):
        with self.assertRaises(m.ExportError):
            m.parse_kml_to_features(b"<!DOCTYPE html><html><head><meta charset=utf-8></head></html>")
        with self.assertRaisesRegex(m.ExportError, "root element is <html>"):
            m.parse_kml_to_features(b"<html><body>Sign in</body></html>")


class Properties(unittest.TestCase):
    def test_extended_data_does_not_clobber_base_fields(self):
        p = feats(MYMAPS_LIKE)[0]["properties"]
        self.assertEqual(p["layer"], "Cafes")
        self.assertEqual(p["data_layer"], "custom layer value")
        self.assertEqual(p["name"], "Tilley's")
        self.assertNotIn("data_name", p)  # identical to the placemark name, so not duplicated
        self.assertEqual(p["Rating"], "4")
        self.assertEqual(p["latitude"], "-35.2")

    def test_description_raw_by_default_plain_on_request(self):
        raw = feats(MYMAPS_LIKE)[0]["properties"]["description"]
        self.assertIn("<br>", raw)
        plain = feats(MYMAPS_LIKE, plain_text=True)[0]["properties"]["description"]
        self.assertEqual(plain, "Good coffee\nOpen late & loud")

    def test_plain_text_leaves_ordinary_text_alone(self):
        self.assertEqual(m.html_to_text("a < b and 3 > 2"), "a < b and 3 > 2")
        self.assertEqual(m.html_to_text("no markup"), "no markup")

    def test_styles_are_opt_in(self):
        self.assertNotIn("marker-color", feats(MYMAPS_LIKE)[0]["properties"])
        f = feats(MYMAPS_LIKE, styles=True)
        self.assertEqual(f[0]["properties"]["marker-color"], "#0288d1")  # via StyleMap -> normal
        self.assertEqual(f[0]["properties"]["style_id"], "icon-1899-0288D1")
        poly = f[2]["properties"]
        self.assertEqual((poly["stroke"], poly["stroke-width"]), ("#000000", 1.2))
        self.assertEqual((poly["fill"], poly["fill-opacity"]), ("#00ff00", 0.3))


class Export(unittest.TestCase):
    def setUp(self):
        self.features, self.name = m.parse_kml_to_features(kml(MYMAPS_LIKE))

    def test_geojson_is_valid_one_feature_per_line(self):
        text = m.geojson_text(self.features, self.name)
        doc = json.loads(text)
        self.assertEqual(doc["type"], "FeatureCollection")
        self.assertEqual(doc["name"], "Test map")
        self.assertEqual(doc["features"], self.features)
        self.assertEqual(len(text.splitlines()), len(self.features) + 2)
        self.assertEqual(json.loads(m.geojson_text([]))["features"], [])

    def test_csv_columns_and_collisions(self):
        rows = list(csv.DictReader(io.StringIO(m.csv_text(self.features))))
        self.assertEqual(list(rows[0])[:7], ["layer", "name", "description", "geometry_type",
                                             "latitude", "longitude", "coordinates_json"])
        cafe = rows[0]
        self.assertEqual((cafe["latitude"], cafe["longitude"]), ("-35.2501", "149.1345"))
        self.assertEqual(cafe["data_latitude"], "-35.2")  # the spreadsheet's own column survives
        self.assertEqual(cafe["Rating"], "4")
        self.assertEqual(rows[1]["Rating"], "")
        lake = rows[2]
        self.assertEqual((float(lake["latitude"]), float(lake["longitude"])), (5.0, 5.0))
        self.assertEqual(json.loads(lake["coordinates_json"]), self.features[2]["geometry"]["coordinates"])

    def test_csv_handles_null_and_collection_geometries(self):
        f = feats("<Placemark><name>None</name></Placemark>"
                  "<Placemark><name>Mixed</name><MultiGeometry>"
                  "<Point><coordinates>0,0</coordinates></Point>"
                  "<LineString><coordinates>2,2 4,6</coordinates></LineString>"
                  "</MultiGeometry></Placemark>")
        rows = list(csv.DictReader(io.StringIO(m.csv_text(f))))
        self.assertEqual((rows[0]["geometry_type"], rows[0]["latitude"], rows[0]["coordinates_json"]), ("", "", ""))
        self.assertEqual(rows[1]["geometry_type"], "GeometryCollection")
        self.assertEqual((float(rows[1]["latitude"]), float(rows[1]["longitude"])), (3.0, 2.0))

    def test_write_if_changed_is_atomic_and_idempotent(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "sub" / "map.geojson"
            self.assertTrue(m.export_geojson(self.features, path, self.name))
            mtime = path.stat().st_mtime_ns
            self.assertFalse(m.export_geojson(self.features, path, self.name))
            self.assertEqual(path.stat().st_mtime_ns, mtime)
            self.assertTrue(m.export_geojson(self.features[:1], path, self.name))
            self.assertEqual([p.name for p in path.parent.iterdir()], ["map.geojson"])  # no temp file left

    def test_bom(self):
        with tempfile.TemporaryDirectory() as d:
            m.export_csv(self.features, Path(d) / "a.csv", bom=True)
            m.export_csv(self.features, Path(d) / "b.csv")
            self.assertTrue((Path(d) / "a.csv").read_bytes().startswith(b"\xef\xbb\xbf"))
            self.assertTrue((Path(d) / "b.csv").read_bytes().startswith(b"layer,"))


class FakeResponse:
    def __init__(self, url, body=b""):
        self._url, self._body = url, body

    def geturl(self):
        return self._url

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def http_error(code):
    return urllib.error.HTTPError("https://x", code, "nope", {}, None)


class Fetching(unittest.TestCase):
    MID = "1AbC_dEf-GhIjKlMnOpQrStUv"

    def test_find_mid_in_common_url_shapes(self):
        for url in (
            f"https://www.google.com/maps/d/viewer?mid={self.MID}&ll=-35.3,149.1&z=11",
            f"https://www.google.com/maps/d/u/0/edit?mid={self.MID}&usp=sharing",
            f"https://www.google.com/maps/d/embed?mid={self.MID}",
            "https://accounts.google.com/ServiceLogin?continue="
            f"https%3A%2F%2Fwww.google.com%2Fmaps%2Fd%2Fedit%3Fmid%3D{self.MID}&followup=x",
        ):
            self.assertEqual(m.find_mid(url), self.MID, url)
        self.assertIsNone(m.find_mid("https://www.google.com/maps/place/Canberra"))

    def test_resolve_mid_makes_no_request_when_mid_is_present(self):
        with mock.patch("urllib.request.urlopen", side_effect=AssertionError("network used")):
            self.assertEqual(m.resolve_mid(self.MID), self.MID)
            self.assertEqual(m.resolve_mid(f"www.google.com/maps/d/viewer?mid={self.MID}"), self.MID)

    def test_resolve_mid_follows_redirects_for_short_links(self):
        resp = FakeResponse(f"https://www.google.com/maps/d/viewer?mid={self.MID}")
        with mock.patch("urllib.request.urlopen", return_value=resp) as op:
            self.assertEqual(m.resolve_mid("https://short.example/abc", timeout=7), self.MID)
        self.assertEqual(op.call_args.kwargs["timeout"], 7)

    def test_resolve_mid_errors(self):
        with mock.patch("urllib.request.urlopen", return_value=FakeResponse("https://www.google.com/maps")):
            with self.assertRaisesRegex(m.ExportError, "No 'mid' parameter"):
                m.resolve_mid("https://short.example/abc")
        with mock.patch("urllib.request.urlopen", side_effect=http_error(404)):
            with self.assertRaisesRegex(m.ExportError, "HTTP 404"):
                m.resolve_mid("https://short.example/abc")
        with mock.patch("urllib.request.urlopen", side_effect=TimeoutError("timed out")):
            with self.assertRaisesRegex(m.ExportError, "timed out"):
                m.resolve_mid("https://short.example/abc")

    def test_fetch_kml_requests_forcekml_with_timeout(self):
        resp = FakeResponse("https://www.google.com/maps/d/kml?mid=x", b"<kml/>")
        with mock.patch("urllib.request.urlopen", return_value=resp) as op:
            self.assertEqual(m.fetch_kml(self.MID, timeout=5), b"<kml/>")
        req = op.call_args.args[0]
        self.assertEqual(req.full_url, f"https://www.google.com/maps/d/kml?mid={self.MID}&forcekml=1")
        self.assertEqual(op.call_args.kwargs["timeout"], 5)

    def test_fetch_kml_private_and_missing(self):
        login = FakeResponse("https://accounts.google.com/ServiceLogin?continue=...", b"<html>")
        with mock.patch("urllib.request.urlopen", return_value=login):
            with self.assertRaisesRegex(m.ExportError, "private"):
                m.fetch_kml(self.MID)
        for code, pattern in ((403, "private"), (404, "No map found"), (500, "HTTP 500")):
            with mock.patch("urllib.request.urlopen", side_effect=http_error(code)):
                with self.assertRaisesRegex(m.ExportError, pattern):
                    m.fetch_kml(self.MID)
        with mock.patch("urllib.request.urlopen", side_effect=urllib.error.URLError("dns")):
            with self.assertRaisesRegex(m.ExportError, "dns"):
                m.fetch_kml(self.MID)


class Cli(unittest.TestCase):
    def test_local_file_end_to_end_then_unchanged(self):
        with tempfile.TemporaryDirectory() as d:
            src = Path(d) / "in.kml"
            src.write_bytes(kml(MYMAPS_LIKE))
            out = str(Path(d) / "data" / "map")
            err = io.StringIO()
            with mock.patch("sys.stderr", err):
                self.assertEqual(m.main([str(src), "-o", out, "--plain-text", "--styles"]), 0)
                self.assertEqual(m.main([str(src), "-o", out, "--plain-text", "--styles"]), 0)
            self.assertIn("map.geojson (updated)", err.getvalue())
            self.assertIn("map.geojson (unchanged)", err.getvalue())
            doc = json.loads(Path(out + ".geojson").read_text())
            self.assertEqual(len(doc["features"]), 3)
            self.assertTrue(Path(out + ".csv").exists())

    def test_failure_keeps_existing_output_and_exits_nonzero(self):
        with tempfile.TemporaryDirectory() as d:
            out = Path(d) / "map.geojson"
            out.write_text("previous good data")
            err = io.StringIO()
            with mock.patch("urllib.request.urlopen", side_effect=http_error(403)), mock.patch("sys.stderr", err):
                code = m.main([Fetching.MID, "-o", str(out.with_suffix("")), "-f", "geojson"])
            self.assertEqual(code, 1)
            self.assertIn("error: Map is private", err.getvalue())
            self.assertEqual(out.read_text(), "previous good data")

    def test_empty_map_is_an_error_not_an_empty_file(self):
        with tempfile.TemporaryDirectory() as d:
            src = Path(d) / "in.kml"
            src.write_bytes(kml(""))
            with mock.patch("sys.stderr", io.StringIO()):
                self.assertEqual(m.main([str(src), "-o", str(Path(d) / "map")]), 1)
            self.assertFalse((Path(d) / "map.geojson").exists())


class SeveralMaps(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        d = Path(self.dir.name)
        self.cafes, self.rides, self.out = d / "cafes.kml", d / "rides.kml", d / "data"
        self.cafes.write_bytes(kml(MYMAPS_LIKE))
        self.rides.write_bytes(kml("<Placemark><name>Loop</name><LineString><coordinates>1,1 2,2</coordinates></LineString></Placemark>")
                               .replace(b"Test map", b"Weekend rides"))

    def run_main(self, *args):
        err = io.StringIO()
        with mock.patch("sys.stderr", err):
            code = m.main([*args, "-o", str(self.out), "-f", "geojson"])
        return code, err.getvalue()

    def manifest(self):
        return json.loads((self.out / "sources.json").read_text())["sources"]

    def test_split_label(self):
        self.assertEqual(m.split_label("cafes=1AbC_dEf"), ("cafes", "1AbC_dEf"))
        self.assertEqual(m.split_label("1AbC_dEf"), (None, "1AbC_dEf"))
        url = "https://www.google.com/maps/d/viewer?mid=1AbC&ll=1,2"
        self.assertEqual(m.split_label(url), (None, url))                  # the = in a link is not a name
        self.assertEqual(m.split_label("rides=" + url), ("rides", url))

    def test_named_maps_are_written_with_a_manifest(self):
        code, _ = self.run_main(f"cafes={self.cafes}", f"rides={self.rides}")
        self.assertEqual(code, 0)
        self.assertEqual(len(json.loads((self.out / "cafes.geojson").read_text())["features"]), 3)
        self.assertEqual(len(json.loads((self.out / "rides.geojson").read_text())["features"]), 1)
        self.assertEqual(self.manifest(), [
            {"file": "cafes.geojson", "label": "cafes", "name": "Test map"},
            {"file": "rides.geojson", "label": "rides", "name": "Weekend rides"},
        ])
        stamp = (self.out / "sources.json").stat().st_mtime_ns
        self.run_main(f"cafes={self.cafes}", f"rides={self.rides}")
        self.assertEqual((self.out / "sources.json").stat().st_mtime_ns, stamp)    # unchanged, so untouched

    def test_one_failing_map_keeps_its_last_copy_and_the_rest_update(self):
        self.run_main(f"cafes={self.cafes}", f"rides={self.rides}")
        before = (self.out / "rides.geojson").read_text()
        self.rides.write_bytes(b"<html>Sign in</html>")
        self.cafes.write_bytes(kml("<Placemark><name>Only one now</name><Point><coordinates>1,1</coordinates></Point></Placemark>"))
        code, err = self.run_main(f"cafes={self.cafes}", f"rides={self.rides}")
        self.assertEqual(code, 1)
        self.assertIn("error: rides:", err)
        self.assertEqual((self.out / "rides.geojson").read_text(), before)
        self.assertEqual(len(json.loads((self.out / "cafes.geojson").read_text())["features"]), 1)
        self.assertEqual([s["name"] for s in self.manifest()], ["Test map", "Weekend rides"])

    def test_a_map_that_has_never_worked_is_left_out(self):
        self.rides.write_bytes(b"<html>Sign in</html>")
        code, _ = self.run_main(f"cafes={self.cafes}", f"rides={self.rides}")
        self.assertEqual(code, 1)
        self.assertEqual([s["label"] for s in self.manifest()], ["cafes"])

    def test_names_are_required_unique_and_not_reserved(self):
        for args, message in (
            ((str(self.cafes), f"rides={self.rides}"), "give each a short name"),
            ((f"a={self.cafes}", f"A={self.rides}"), "different name"),
            ((f"overlay={self.cafes}", f"rides={self.rides}"), "cannot be used"),
        ):
            code, err = self.run_main(*args)
            self.assertEqual(code, 1)
            self.assertIn(message, err)
            self.assertFalse(self.out.exists())

    def test_one_named_map_also_gets_a_manifest(self):
        code, _ = self.run_main(f"cafes={self.cafes}")
        self.assertEqual(code, 0)
        self.assertEqual([s["file"] for s in self.manifest()], ["cafes.geojson"])


    def test_your_overlay_list_is_kept_and_its_files_are_protected(self):
        self.out.mkdir()
        family = self.out / "family.geojson"
        family.write_text('{"type": "FeatureCollection", "name": "Family", "features": []}')
        (self.out / "sources.json").write_text(json.dumps({"overlays": ["overlay.geojson", "family.geojson"], "note": "mine"}))
        code, _ = self.run_main(f"cafes={self.cafes}", f"rides={self.rides}")
        self.assertEqual(code, 0)
        doc = json.loads((self.out / "sources.json").read_text())
        self.assertEqual([s["label"] for s in doc["sources"]], ["cafes", "rides"])
        self.assertEqual(doc["overlays"], ["overlay.geojson", "family.geojson"])
        self.assertEqual(doc["note"], "mine")
        before = family.read_text()
        code, err = self.run_main(f"cafes={self.cafes}", f"Family={self.rides}")
        self.assertEqual(code, 1)
        self.assertIn("one of your overlay files", err)
        self.assertEqual(family.read_text(), before)


class Overlay(unittest.TestCase):
    def test_no_pull_ever_touches_the_overlay(self):
        with tempfile.TemporaryDirectory() as d:
            data = Path(d) / "data"
            data.mkdir()
            overlay = data / "overlay.geojson"
            overlay.write_text('{"type": "FeatureCollection", "features": [{"mine": true}]}')
            before = (overlay.read_bytes(), overlay.stat().st_mtime_ns)
            src = Path(d) / "in.kml"
            src.write_bytes(kml(MYMAPS_LIKE))
            with mock.patch("sys.stderr", io.StringIO()):
                self.assertEqual(m.main([str(src), "-o", str(data / "map")]), 0)                      # one map
                self.assertEqual(m.main([f"cafes={src}", f"rides={src}", "-o", str(data)]), 0)       # several
                self.assertEqual(m.main([f"overlay={src}", f"rides={src}", "-o", str(data)]), 1)     # refused
            self.assertEqual((overlay.read_bytes(), overlay.stat().st_mtime_ns), before)
            self.assertEqual(sorted(p.name for p in data.iterdir()),
                             ["cafes.csv", "cafes.geojson", "map.csv", "map.geojson", "overlay.geojson",
                              "rides.csv", "rides.geojson", "sources.json"])


if __name__ == "__main__":
    unittest.main()
