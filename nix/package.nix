{
  lib,
  stdenvNoCC,
  python3,
  nodejs,
}:

stdenvNoCC.mkDerivation {
  pname = "mymaps-mirror";
  version = "0.1.0";

  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../mymaps_export.py
      ../viewer.html
      ../routing.js
      ../tests
      ../.github/assemble_site.py
    ];
  };

  # python3 here is what patchShebangs points mymaps-export at.
  buildInputs = [ python3 ];
  nativeCheckInputs = [ nodejs ];

  dontConfigure = true;
  dontBuild = true;

  doCheck = true;
  checkPhase = ''
    runHook preCheck
    ${python3.interpreter} -m unittest discover -s tests
    node --test "tests/*.test.js"
    runHook postCheck
  '';

  installPhase = ''
    runHook preInstall
    install -Dm755 mymaps_export.py $out/bin/mymaps-export
    install -Dm644 viewer.html $out/share/mymaps-mirror/web/index.html
    install -Dm644 routing.js $out/share/mymaps-mirror/web/routing.js
    runHook postInstall
  '';

  meta = {
    description = "Export a public Google My Maps map to GeoJSON/CSV, with a local viewer";
    mainProgram = "mymaps-export";
    platforms = lib.platforms.all;
  };
}
