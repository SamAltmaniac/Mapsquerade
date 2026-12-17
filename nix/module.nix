# NixOS module: keep a local copy of a public Google My Maps map up to date and
# serve the viewer for it.
#
# The data comes from exactly one of:
#   mapId    pull straight from Google on this machine
#   repoUrl  follow a git repository whose data/ directory is kept current by
#            the "Pull map data" GitHub Actions workflow in this repo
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
        Google. Set this or {option}`repoUrl`, not both.
      '';
    };

    repoUrl = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "https://github.com/example/mymaps-mirror.git";
      description = ''
        Git repository to take the data from instead of asking Google: the one
        whose scheduled GitHub Actions workflow commits {file}`data/map.geojson`.
        It must be readable without credentials. Set this or {option}`mapId`.
      '';
    };

    branch = lib.mkOption {
      type = lib.types.str;
      default = "main";
      description = "Branch of {option}`repoUrl` to follow.";
    };

    dataFile = lib.mkOption {
      type = lib.types.str;
      default = "data/map.geojson";
      description = "Path of the GeoJSON file inside {option}`repoUrl`.";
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
        assertion = (cfg.mapId != null) != fromGit;
        message = "services.mymaps-mirror: set exactly one of mapId (pull from Google) or repoUrl (follow a git repository).";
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
      serviceConfig = common // {
        Type = "oneshot";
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
            src=repo/${lib.escapeShellArg cfg.dataFile}
            # Replace atomically, and only when different, so the viewer never
            # reads a partial file and its "data from" time stays meaningful.
            if ! cmp -s "$src" www/data/map.geojson; then
              install -m 0644 "$src" www/data/map.geojson.tmp
              mv www/data/map.geojson.tmp www/data/map.geojson
            fi
          ''
        else
          ''
            mkdir -p www/data
            exec ${lib.getExe cfg.package} -o www/data/map -f geojson ${lib.escapeShellArgs cfg.exportArgs} -- ${lib.escapeShellArg cfg.mapId}
          '';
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
