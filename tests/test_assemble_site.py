"""Tests for .github/assemble_site.py. Run from the repository root:

    python3 -m unittest discover -s tests
"""

import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
SCRIPT = REPO / ".github" / "assemble_site.py"

spec = importlib.util.spec_from_file_location("assemble_site", SCRIPT)
site = importlib.util.module_from_spec(spec)
spec.loader.exec_module(site)


class AssembleSite(unittest.TestCase):
    def setUp(self):
        # A stand-in repository, so the tests never depend on what data/ holds today.
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.repo = Path(self.dir.name) / "repo"
        (self.repo / "data").mkdir(parents=True)
        (self.repo / "viewer.html").write_text("<!doctype html><title>viewer</title>")
        (self.repo / "routing.js").write_text("// routing")
        (self.repo / "mapcrypt.js").write_text("// crypto")
        data = self.repo / "data"
        (data / ".gitkeep").write_text("")
        (data / "cafes.geojson").write_text('{"type": "FeatureCollection", "features": []}')
        (data / "overlay.geojson").write_text('{"type": "FeatureCollection", "features": [{"private": 1}]}')
        (data / "family.geojson").write_text('{"type": "FeatureCollection", "features": [{"private": 2}]}')
        (data / "work.geojson.enc").write_bytes(b"MYMAPS1\n locked elsewhere")
        (data / "sources.json").write_text(json.dumps({
            "sources": [{"file": "cafes.geojson", "label": "cafes", "name": "Cafes"}],
            "overlays": ["overlay.geojson", "family.geojson", "work.geojson", "../viewer.html", "missing.geojson"],
        }))
        self.real_repo, site.REPO = site.REPO, self.repo
        self.addCleanup(setattr, site, "REPO", self.real_repo)
        self.out = self.repo / "_site"

    def files(self):
        return sorted(str(p.relative_to(self.out)) for p in self.out.rglob("*") if p.is_file())

    def test_personal_maps_are_left_out_by_default(self):
        left_out = site.assemble(self.out, include_personal=False)
        self.assertEqual(sorted(left_out), ["family.geojson", "overlay.geojson"])
        # A personal map that is already locked is published: it is unreadable without the key.
        self.assertEqual(self.files(), ["data/cafes.geojson", "data/sources.json", "data/work.geojson.enc",
                                        "index.html", "mapcrypt.js", "routing.js"])
        self.assertEqual((self.out / "index.html").read_text(), (self.repo / "viewer.html").read_text())
        # The repository's own copies are untouched.
        self.assertTrue((self.repo / "data" / "overlay.geojson").is_file())
        self.assertTrue((self.repo / "viewer.html").is_file())

    def test_personal_maps_can_be_included(self):
        self.assertEqual(site.assemble(self.out, include_personal=True), [])
        self.assertEqual(self.files(), ["data/cafes.geojson", "data/family.geojson", "data/overlay.geojson",
                                        "data/sources.json", "data/work.geojson.enc", "index.html", "mapcrypt.js",
                                        "routing.js"])

    def test_rebuilding_replaces_a_previous_build_only(self):
        site.assemble(self.out, include_personal=True)
        site.assemble(self.out, include_personal=False)            # a previous build may be replaced
        self.assertNotIn("data/overlay.geojson", self.files())
        for folder in (self.repo / "data", self.repo):
            with self.assertRaises(SystemExit):
                site.assemble(folder, include_personal=False)      # anything else is refused
        self.assertTrue((self.repo / "data" / "overlay.geojson").is_file())

    def test_command_line_reads_the_setting_from_the_environment(self):
        with tempfile.TemporaryDirectory() as d:
            for value, expected in (("", False), ("TRUE", True), ("yes", False)):
                out = Path(d) / f"site-{value or 'unset'}"
                env = {**os.environ, "PUBLISH_PERSONAL_MAPS": value}
                result = subprocess.run([sys.executable, str(SCRIPT), str(out), str(self.repo)],
                                        capture_output=True, text=True, env=env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertTrue((out / "index.html").is_file())
                self.assertEqual((out / "data" / "overlay.geojson").exists(), expected, value)
                self.assertIn("personal maps: " + ("included" if expected else "left out"), result.stdout)


if __name__ == "__main__":
    unittest.main()
