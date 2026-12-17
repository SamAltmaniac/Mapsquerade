# NixOS module: keep a local copy of a public Google My Maps map up to date and
# serve the viewer for it.
#
# The data comes from exactly one of:
#   mapId    pull one map straight from Google on this machine
#   maps     pull several maps, shown together
#   repoUrl  follow a git repository whose data/ directory is kept current by
#            the "Pull map data" GitHub Actions workflow in this repo
#
# Your own places (the overlay) are never written by a pull: with repoUrl they
# come from data/overlay.geojson in the repository, otherwise from overlayFile.
#
# A repository that holds its data locked (FILE.enc) is followed as it is: the
# viewer asks for the key, which browsers only allow on https or localhost.
# Give keyFile to have this machine open the data instead, so the viewer it
# serves needs no key.
{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.services.mymaps-mirror;
  stateDir = "/var/lib/mymaps-mirror";
  fromGit = cfg.repoUrl != null;
  several = cfg.maps != { };

  common = {
    User = "mymaps-mirror";
    Group = "mymaps-mirror";
    StateDirectory = "mymaps-mirror";
    WorkingDirectory = stateDir;
    NoNewPrivileges = true;
    PrivateTmp = true;
    PrivateDevices = true;
    ProtectSystem = "strict";
    ProtectHome = true;
    ProtectKernelTunables = true;
    ProtectControlGroups = true;
    RestrictSUIDSGID = true;
    LockPersonality = true;
  };
in
{
  options.services.mymaps-mirror = {
    enable = lib.mkEnableOption "a local mirror and web viewer for a public Google My Maps map";

    package = lib.mkOption {
      type = lib.types.package;
      default = pkgs.callPackage ./package.nix { };
      defaultText = lib.literalExpression "pkgs.callPackage ./package.nix { }";
      description = "Package providing `mymaps-export` and the viewer files.";
    };

    mapId = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "1AbC_dEfGhIjKlMnOpQrStUvWxYz";
      description = ''
        ID of the map (the `mid=` value in its link) to pull directly from
        Google. Set exactly one of this, {option}`maps` and {option}`repoUrl`.
      '';
    };

    maps = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = { };
      example = {
        cafes = "1AbC_dEfGhIjKlMnOpQrStUvWxYz";
        rides = "1ZyX_wVuTsRqPoNmLkJiHgFeDcBa";
      };
      description = ''
        Several maps to pull from Google and show together, as short name to
        map ID. Each place records the name of the map it came from.
      '';
    };

    overlayFile = lib.mkOption {
      type = lib.types.nullOr lib.types.path;
      default = null;
      example = lib.literalExpression "./my-places.geojson";
      description = ''
        A GeoJSON file of your own places to show on top of the map data when
        pulling from Google. With {option}`repoUrl` the overlay is the
        repository's {file}`data/overlay.geojson` instead.
      '';
    };

    repoUrl = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "https://github.com/example/mymaps-mirror.git";
      description = ''
        Git repository to take the data from instead of asking Google: the one
        whose scheduled GitHub Actions workflow commits the map data.
        It must be readable without credentials.
      '';
    };

    branch = lib.mkOption {
      type = lib.types.str;
      default = "main";
      description = "Branch of {option}`repoUrl` to follow.";
    };

    keyFile = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "/run/secrets/maps-key";
      description = ''
        File holding the key for a repository whose data is locked. With it,
        the data is opened on this machine after each update and served
        readable. Keep the file out of the Nix store. Only used with
        {option}`repoUrl`.
      '';
    };

    dataDir = lib.mkOption {
      type = lib.types.str;
      default = "data";
      description = "Folder inside {option}`repoUrl` that holds the map data and overlay.";
    };

    interval = lib.mkOption {
      type = lib.types.str;
      default = "hourly";
      example = "*:0/15";
      description = "How often to update, as a systemd calendar expression (see {manpage}`systemd.time(7)`).";
    };

    exportArgs = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ "--styles" ];
      example = [
        "--styles"
        "--plain-text"
      ];
      description = "Extra arguments for `mymaps-export` when pulling from Google.";
    };

    listenAddress = lib.mkOption {
      type = lib.types.str;
      default = "127.0.0.1";
      example = "0.0.0.0";
      description = "Address the viewer listens on. The default is reachable from this machine only.";
    };

    port = lib.mkOption {
      type = lib.types.port;
      default = 8080;
      description = "Port the viewer listens on.";
    };

    openFirewall = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Open {option}`port` in the firewall.";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = lib.count (x: x) [ (cfg.mapId != null) several fromGit ] == 1;
        message = "services.mymaps-mirror: set exactly one of mapId (one map from Google), maps (several) or repoUrl (follow a git repository).";
      }
    ];

    users.users.mymaps-mirror = {
      isSystemUser = true;
      group = "mymaps-mirror";
      home = stateDir;
    };
    users.groups.mymaps-mirror = { };

    systemd.services.mymaps-mirror-pull = {
      description = "Update the local copy of the My Maps data";
      wants = [ "network-online.target" ];
      after = [ "network-online.target" ];
      path = lib.optionals fromGit [
        pkgs.git
        pkgs.diffutils
      ];
      environment.HOME = stateDir;
      serviceConfig =
        common
        // {
          Type = "oneshot";
        }
        // lib.optionalAttrs (fromGit && cfg.keyFile != null) {
          LoadCredential = "maps-key:${cfg.keyFile}";
        };
      script =
        if fromGit then
          ''
            mkdir -p www/data
            if [ -d repo/.git ]; then
              git -C repo remote set-url origin ${lib.escapeShellArg cfg.repoUrl}
              git -C repo fetch --quiet --depth 1 origin ${lib.escapeShellArg cfg.branch}
              git -C repo reset --quiet --hard FETCH_HEAD
            else
              rm -rf repo
              git clone --quiet --depth 1 --branch ${lib.escapeShellArg cfg.branch} ${lib.escapeShellArg cfg.repoUrl} repo
            fi
            src=repo/${lib.escapeShellArg cfg.dataDir}
            # Copy each data file atomically, and only when different, so the
            # viewer never reads a partial file and "data from" stays meaningful.
            for f in "$src"/*.geojson "$src"/sources.json "$src"/*.geojson.enc "$src"/sources.json.enc; do
              [ -e "$f" ] || continue
              name=$(basename "$f")
              if ! cmp -s "$f" "www/data/$name"; then
                install -m 0644 "$f" "www/data/$name.tmp"
                mv "www/data/$name.tmp" "www/data/$name"
              fi
            done
          ''
          + lib.optionalString (cfg.keyFile != null) ''
            # Open locked data here, so the viewer served from this machine needs no key.
            MAPS_KEY="$(cat "$CREDENTIALS_DIRECTORY/maps-key")" ${cfg.package}/bin/mapcrypt unseal www/data
          ''
          + ''
            # Drop what the repository no longer has (a removed map, list or overlay),
            # in either its readable or its locked form.
            for f in www/data/*.geojson www/data/sources.json www/data/*.enc; do
              [ -e "$f" ] || continue
              name=$(basename "$f")
              [ -e "$src/$name" ] || [ -e "$src/$name.enc" ] || rm -f "$f"
            done
          ''
        else
          ''
            mkdir -p www/data
          ''
          + lib.optionalString (cfg.overlayFile != null) ''
            install -m 0644 ${cfg.overlayFile} www/data/overlay.geojson
          ''
          + (
            if several then
              ''
                exec ${lib.getExe cfg.package} -o www/data -f geojson ${lib.escapeShellArgs cfg.exportArgs} -- ${
                  lib.escapeShellArgs (lib.mapAttrsToList (name: id: "${name}=${id}") cfg.maps)
                }
              ''
            else
              ''
                rm -f www/data/sources.json
                exec ${lib.getExe cfg.package} -o www/data/map -f geojson ${lib.escapeShellArgs cfg.exportArgs} -- ${lib.escapeShellArg cfg.mapId}
              ''
          );
    };

    systemd.timers.mymaps-mirror-pull = {
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnCalendar = cfg.interval;
        RandomizedDelaySec = "5min";
        Persistent = true;
      };
    };

    systemd.services.mymaps-mirror-web = {
      description = "Serve the My Maps viewer";
      wantedBy = [ "multi-user.target" ];
      # Fetch data whenever the viewer starts, without making it wait for the network.
      wants = [ "mymaps-mirror-pull.service" ];
      preStart = ''
        mkdir -p www/data
        for f in ${cfg.package}/share/mymaps-mirror/web/*; do
          ln -sfn "$f" www/
        done
      '';
      serviceConfig = common // {
        ExecStart = "${pkgs.python3}/bin/python3 -m http.server ${toString cfg.port} --bind ${cfg.listenAddress} --directory ${stateDir}/www";
        Restart = "on-failure";
      };
    };

    networking.firewall.allowedTCPPorts = lib.mkIf cfg.openFirewall [ cfg.port ];
  };
}
