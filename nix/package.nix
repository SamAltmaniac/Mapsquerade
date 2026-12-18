{
  lib,
  stdenvNoCC,
  python3,
  nodejs,
}:

stdenvNoCC.mkDerivation {
  pname = "mapsquerade";
  version = "0.1.0";

  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../mymaps_export.py
      ../viewer.html
      ../routing.js
      ../mapcrypt.js
      ../mapcrypt-cli.js
      ../tests
      ../.github/assemble_site.py
    ];
  };

  # python3 and nodejs here are what patchShebangs points the two commands at.
  buildInputs = [
    python3
    nodejs
  ];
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
    install -Dm644 viewer.html $out/share/mapsquerade/web/index.html
    install -Dm644 routing.js $out/share/mapsquerade/web/routing.js
    install -Dm644 mapcrypt.js $out/share/mapsquerade/web/mapcrypt.js
    # mapcrypt-cli.js loads mapcrypt.js from beside itself.
    install -Dm644 mapcrypt.js $out/libexec/mapsquerade/mapcrypt.js
    install -Dm755 mapcrypt-cli.js $out/libexec/mapsquerade/mapcrypt-cli.js
    mkdir -p $out/bin
    ln -s $out/libexec/mapsquerade/mapcrypt-cli.js $out/bin/mapcrypt
    runHook postInstall
  '';

  meta = {
    description = "Export a public Google My Maps map to GeoJSON/CSV, with a local viewer";
    mainProgram = "mymaps-export";
    platforms = lib.platforms.all;
  };
}
