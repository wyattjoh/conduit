{ config, lib, pkgs, ... }:

let
  inherit (lib) mkEnableOption mkIf mkMerge mkOption types;
  cfg = config.services.conduit;

  secretModule = {
    options = {
      encryptedFile = mkOption {
        type = types.nullOr types.path;
        default = null;
        description = "Encrypted systemd credential source; defaults to the host credential store.";
      };
    };
  };

  sourceModule = {
    options = {
      provider = mkOption {
        type = types.enum [ "synthetic" "github" ];
        default = "synthetic";
        description = "Provider observed by this source.";
      };
      repository = mkOption {
        type = types.str;
        description = "Provider repository identity.";
      };
      ref = mkOption {
        type = types.str;
        description = "Branch or ref observed by this source.";
      };
      observationModes = mkOption {
        type = types.listOf (types.enum [ "synthetic" "poll" "webhook" ]);
        default = [ "synthetic" ];
        description = "Observation mechanisms enabled for the source.";
      };
      pollIntervalMs = mkOption {
        type = types.nullOr types.int;
        default = null;
        description = "Optional source polling interval in milliseconds.";
      };
      secretRef = mkOption {
        type = types.nullOr types.str;
        default = null;
        description = "Named credential required by the source adapter.";
      };
    };
  };

  predicateModule = {
    options = {
      state = mkOption {
        type = types.nullOr (types.enum [ "green" "not-green" ]);
        default = null;
      };
      provider = mkOption {
        type = types.nullOr (types.enum [ "synthetic" "github" ]);
        default = null;
      };
      repository = mkOption {
        type = types.nullOr types.str;
        default = null;
      };
      ref = mkOption {
        type = types.nullOr types.str;
        default = null;
      };
      sha = mkOption {
        type = types.nullOr types.str;
        default = null;
      };
    };
  };

  routeModule = {
    options = {
      sourceId = mkOption {
        type = types.str;
        description = "Source selected by this route.";
      };
      predicate = mkOption {
        type = types.submodule predicateModule;
        default = { };
        description = "Event fields required for the route to match.";
      };
      actionIds = mkOption {
        type = types.listOf types.str;
        default = [ ];
        description = "Actions planned when the route matches.";
      };
    };
  };

  # A single typed submodule keeps Nix's option error messages useful while
  # allowing kind-specific validation below. Nix's `types.oneOf` tries the
  # first submodule's option set before it can inspect `kind`, which would make
  # a valid workflow action fail on its provider-specific fields.
  actionType = types.submodule {
    options = {
      kind = mkOption {
        type = types.enum [ "record" "workflow-dispatch" ];
        default = "record";
      };
      label = mkOption {
        type = types.str;
        default = "recorded action";
      };
      provider = mkOption {
        type = types.nullOr (types.enum [ "github" "forgejo" ]);
        default = null;
      };
      repository = mkOption {
        type = types.nullOr types.str;
        default = null;
      };
      workflow = mkOption {
        type = types.nullOr types.str;
        default = null;
      };
      ref = mkOption {
        type = types.nullOr types.str;
        default = null;
      };
      inputs = mkOption {
        type = types.attrsOf types.str;
        default = { };
      };
      secretRef = mkOption {
        type = types.nullOr types.str;
        default = null;
      };
      maxOutcomeBytes = mkOption {
        type = types.int;
        default = 4096;
      };
    };
  };

  toConfigSource = name: source:
    {
      id = name;
      inherit (source) provider repository ref observationModes;
    }
    // lib.optionalAttrs (source.pollIntervalMs != null) {
      pollIntervalMs = source.pollIntervalMs;
    }
    // lib.optionalAttrs (source.secretRef != null) {
      secretRef = source.secretRef;
    };

  toConfigPredicate = predicate:
    { }
    // lib.optionalAttrs (predicate.state != null) { state = predicate.state; }
    // lib.optionalAttrs (predicate.provider != null) { provider = predicate.provider; }
    // lib.optionalAttrs (predicate.repository != null) { repository = predicate.repository; }
    // lib.optionalAttrs (predicate.ref != null) { ref = predicate.ref; }
    // lib.optionalAttrs (predicate.sha != null) { sha = predicate.sha; };

  toConfigRoute = name: route: {
    id = name;
    inherit (route) sourceId actionIds;
    predicate = toConfigPredicate route.predicate;
  };

  toConfigAction = name: action:
    if action.kind == "record" then
      {
        id = name;
        inherit (action) kind label maxOutcomeBytes;
      }
      // lib.optionalAttrs (action.secretRef != null) {
        secretRef = action.secretRef;
      }
    else
      {
        id = name;
        inherit (action) kind label provider repository workflow ref inputs secretRef maxOutcomeBytes;
      };

  configDocument = {
    "$schema" = "https://json-schema.org/draft/2020-12/schema";
    version = 1;
    secrets = lib.mapAttrsToList (name: _secret: { inherit name; }) cfg.secrets;
    sources = lib.mapAttrsToList toConfigSource cfg.sources;
    routes = lib.mapAttrsToList toConfigRoute cfg.routes;
    actions = lib.mapAttrsToList toConfigAction cfg.actions;
  };

  generatedConfigText = builtins.toJSON configDocument;
  statePath = "/var/lib/${cfg.stateDirectory}";
  databasePath = "${statePath}/conduit.sqlite";
  commonServiceConfig = {
    User = cfg.user;
    Group = cfg.group;
    WorkingDirectory = statePath;
    StateDirectory = cfg.stateDirectory;
    StateDirectoryMode = "0750";
    TimeoutStopSec = "30s";
    KillSignal = "SIGTERM";
    UMask = "0077";
    NoNewPrivileges = true;
    PrivateTmp = true;
    PrivateDevices = true;
    PrivateMounts = true;
    ProtectHome = true;
    ProtectSystem = "strict";
    ProtectKernelTunables = true;
    ProtectKernelModules = true;
    ProtectKernelLogs = true;
    ProtectControlGroups = true;
    RestrictSUIDSGID = true;
    RestrictRealtime = true;
    RestrictAddressFamilies = [ "AF_UNIX" "AF_INET" "AF_INET6" ];
    CapabilityBoundingSet = [ "" ];
    ReadWritePaths = [ statePath ];
  };

  credentialSpecs = lib.mapAttrsToList (
    name: secret:
    let
      source = if secret.encryptedFile == null then "/etc/credstore.encrypted/${name}" else toString secret.encryptedFile;
    in
    "${name}:${source}"
  ) cfg.secrets;

  shellQuote = value: lib.escapeShellArg (toString value);
  providerFlag =
    if cfg.githubProviderModule == null then "" else " --provider-module ${shellQuote cfg.githubProviderModule}";
  githubWorkflowFlag =
    if cfg.githubWorkflowProviderModule == null then "" else " --github-workflow-provider-module ${shellQuote cfg.githubWorkflowProviderModule}";
  forgejoWorkflowFlag =
    if cfg.forgejoWorkflowProviderModule == null then "" else " --forgejo-workflow-provider-module ${shellQuote cfg.forgejoWorkflowProviderModule}";
  workflowProviderFlag =
    if cfg.workflowProviderModule == null then "" else " --workflow-provider-module ${shellQuote cfg.workflowProviderModule}";
  secretResolverFlag =
    if cfg.secretResolverModule == null then "" else " --secret-resolver-module ${shellQuote cfg.secretResolverModule}";
  forgejoSecretResolverFlag =
    if cfg.forgejoSecretResolverModule == null then "" else " --forgejo-secret-resolver-module ${shellQuote cfg.forgejoSecretResolverModule}";
  runFlags = "${workflowProviderFlag}${githubWorkflowFlag}${forgejoWorkflowFlag}${secretResolverFlag}${forgejoSecretResolverFlag}";
  pollCommand =
    if sourceHasPoll then
      "${cfg.package}/bin/conduit poll --config ${shellQuote "/etc/conduit/config.json"} --database ${shellQuote databasePath}${providerFlag}"
    else
      ":";
  forcePollCommand =
    if sourceHasPoll then
      "${cfg.package}/bin/conduit poll --force-all --config ${shellQuote "/etc/conduit/config.json"} --database ${shellQuote databasePath}${providerFlag}"
    else
      "${pkgs.coreutils}/bin/true";
  runCommand = "${cfg.package}/bin/conduit run --config ${shellQuote "/etc/conduit/config.json"} --database ${shellQuote databasePath}${runFlags}";
  cycleScript = pkgs.writeShellScript "conduit-cycle" ''
    set -eu
    ${pollCommand}
    ${runCommand}
  '';
  pollNow = pkgs.writeShellScriptBin "conduit-poll-now" ''
    set -eu
    exec ${pkgs.systemd}/bin/systemctl start --wait conduit-poll-now.service
  '';

  ipv4Host = host: builtins.match "^[0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+$" host != null;
  ipv4Parts = host: if ipv4Host host then map lib.toInt (lib.splitString "." host) else [ ];
  isLoopbackIPv4 = host:
    let parts = ipv4Parts host;
    in ipv4Host host && builtins.elemAt parts 0 == 127;
  isTailnetIPv4 = host:
    let
      parts = ipv4Parts host;
      first = builtins.elemAt parts 0;
      second = builtins.elemAt parts 1;
    in
    ipv4Host host && first == 100 && second >= 64 && second <= 127;
  isTailnetHost = host:
    let normalized = lib.toLower host;
    in
    isTailnetIPv4 host
    || lib.hasPrefix "fd7a:115c:a1e0:" normalized
    || lib.hasSuffix ".ts.net" normalized;
  isSafeDashboardHost = host:
    host == "localhost"
    || host == "::1"
    || isLoopbackIPv4 host
    || isTailnetHost host;

  sourceValues = lib.attrValues cfg.sources;
  actionValues = lib.attrValues cfg.actions;
  secretNames = lib.attrNames cfg.secrets;
  secretNameAssertions = map (name: {
    assertion = builtins.match "^[A-Za-z0-9][A-Za-z0-9._-]*$" name != null;
    message = "Conduit secret names must be safe systemd credential file names.";
  }) secretNames;
  credentialPathAssertions = lib.mapAttrsToList (
    name: secret: {
      assertion = secret.encryptedFile == null || lib.hasPrefix "/etc/credstore.encrypted/" (toString secret.encryptedFile);
      message = "Conduit secret '${name}' must reference /etc/credstore.encrypted/*.";
    }
  ) cfg.secrets;
  sourceHasPoll = lib.any (source: source.provider == "github" && lib.elem "poll" source.observationModes) sourceValues;
  hasGithubWorkflow = lib.any (action: action.kind == "workflow-dispatch" && action.provider == "github") actionValues;
  hasForgejoWorkflow = lib.any (action: action.kind == "workflow-dispatch" && action.provider == "forgejo") actionValues;
  workflowActionAssertions = lib.concatMap (
    action:
    [
      {
        assertion = action.kind != "workflow-dispatch" || action.provider != null;
        message = "Conduit workflow actions must set provider.";
      }
      {
        assertion = action.kind != "workflow-dispatch" || (action.repository != null && action.repository != "");
        message = "Conduit workflow actions must set a non-empty repository.";
      }
      {
        assertion = action.kind != "workflow-dispatch" || (action.workflow != null && action.workflow != "");
        message = "Conduit workflow actions must set a non-empty workflow.";
      }
      {
        assertion = action.kind != "workflow-dispatch" || (action.ref != null && action.ref != "");
        message = "Conduit workflow actions must set a non-empty ref.";
      }
      {
        assertion = action.kind != "workflow-dispatch" || (action.secretRef != null && action.secretRef != "");
        message = "Conduit workflow actions must set a non-empty secretRef.";
      }
      {
        assertion = action.kind != "workflow-dispatch"
          || action.secretRef == null
          || lib.elem action.secretRef secretNames;
        message = "Conduit workflow action secretRef must reference a declared secret.";
      }
    ]
  ) actionValues;

  serviceAssertions = [
    {
      assertion = !sourceHasPoll || cfg.githubProviderModule != null;
      message = "Conduit GitHub polling requires services.conduit.githubProviderModule.";
    }
    {
      assertion = !hasGithubWorkflow || (cfg.githubWorkflowProviderModule != null || cfg.workflowProviderModule != null);
      message = "GitHub workflow actions require a configured workflow provider module.";
    }
    {
      assertion = !hasForgejoWorkflow || (cfg.forgejoWorkflowProviderModule != null || cfg.workflowProviderModule != null);
      message = "Forgejo workflow actions require a configured workflow provider module.";
    }
    {
      assertion = !cfg.dashboard.enable || isSafeDashboardHost cfg.dashboard.host;
      message = "Conduit dashboard host must be loopback or an explicit Tailscale address/name.";
    }
    {
      assertion = !cfg.dashboard.tailnet.enable || cfg.dashboard.enable;
      message = "Conduit tailnet exposure requires dashboard.enable.";
    }
    {
      assertion = !cfg.dashboard.tailnet.enable || isTailnetHost cfg.dashboard.host;
      message = "Tailnet-exposed Conduit dashboards must bind an explicit Tailscale address or *.ts.net name.";
    }
  ]
  ++ secretNameAssertions
  ++ credentialPathAssertions
  ++ workflowActionAssertions;

in
{
  options.services.conduit = {
    enable = mkEnableOption "the Conduit durable routed-action service";

    package = mkOption {
      type = types.package;
      default = pkgs.callPackage ./package.nix { src = ../.; };
      description = "Portable Conduit package used by the service and CLI.";
    };

    user = mkOption {
      type = types.str;
      default = "conduit";
      description = "Dedicated system user owning the Conduit ledger.";
    };

    group = mkOption {
      type = types.str;
      default = "conduit";
      description = "Dedicated system group owning the Conduit ledger.";
    };

    stateDirectory = mkOption {
      type = types.strMatching "[A-Za-z0-9][A-Za-z0-9_-]*";
      default = "conduit";
      description = "Name of the persistent directory below /var/lib.";
    };

    secrets = mkOption {
      type = types.attrsOf (types.submodule secretModule);
      default = { };
      description = "Named encrypted systemd credentials; values never enter the JSON configuration.";
    };

    sources = mkOption {
      type = types.attrsOf (types.submodule sourceModule);
      default = { };
      description = "Typed source definitions rendered into Conduit configuration v1.";
    };

    routes = mkOption {
      type = types.attrsOf (types.submodule routeModule);
      default = { };
      description = "Typed source-to-action routing rules.";
    };

    actions = mkOption {
      type = types.attrsOf actionType;
      default = { };
      description = "Typed recording and workflow-dispatch actions.";
    };

    polling = {
      enable = mkOption {
        type = types.bool;
        default = true;
        description = "Enable the persistent recovery timer.";
      };
      interval = mkOption {
        type = types.str;
        default = "5m";
        description = "systemd time span between recovery cycles.";
      };
    };

    pollInterval = mkOption {
      type = types.nullOr types.str;
      default = null;
      description = "Compatibility override for polling.interval.";
    };

    githubProviderModule = mkOption {
      type = types.nullOr types.path;
      default = null;
      description = "Injected GitHubSourceProvider module used by scheduled polling.";
    };

    workflowProviderModule = mkOption {
      type = types.nullOr types.path;
      default = null;
      description = "Compatibility provider module for workflow actions on either forge.";
    };

    githubWorkflowProviderModule = mkOption {
      type = types.nullOr types.path;
      default = null;
      description = "Injected GitHub workflow provider module.";
    };

    forgejoWorkflowProviderModule = mkOption {
      type = types.nullOr types.path;
      default = null;
      description = "Injected Forgejo workflow provider module.";
    };

    secretResolverModule = mkOption {
      type = types.nullOr types.path;
      default = null;
      description = "Optional custom GitHub/compatibility secret resolver module.";
    };

    forgejoSecretResolverModule = mkOption {
      type = types.nullOr types.path;
      default = null;
      description = "Optional custom Forgejo secret resolver module.";
    };

    dashboard = {
      enable = mkEnableOption "the read-only Conduit dashboard";

      host = mkOption {
        type = types.str;
        default = "127.0.0.1";
        description = "Loopback or explicit Tailscale bind address for the dashboard.";
      };

      port = mkOption {
        type = types.port;
        default = 8787;
        description = "Private dashboard listener port.";
      };

      tailnet = {
        enable = mkEnableOption "the Tailscale-interface-only dashboard firewall rule";

        interface = mkOption {
          type = types.str;
          default = "tailscale0";
          description = "Interface permitted to reach a tailnet-bound dashboard.";
        };
      };
    };
  };

  config = mkIf cfg.enable (mkMerge [
    {
      assertions = serviceAssertions;

      users.groups.${cfg.group} = { };
      users.users.${cfg.user} = {
        isSystemUser = true;
        group = cfg.group;
        home = statePath;
        createHome = true;
      };

      environment.etc."conduit/config.json" = {
        text = generatedConfigText;
        mode = "0444";
      };
      environment.systemPackages = [ cfg.package pollNow ];

      systemd.services.conduit = {
        description = "Conduit durable routed-action recovery cycle";
        after = [ "network-online.target" "local-fs.target" ];
        wants = [ "network-online.target" ];
        wantedBy = [ "multi-user.target" ];
        serviceConfig = commonServiceConfig // {
          Type = "oneshot";
          ExecStartPre = "${cfg.package}/bin/conduit validate --config /etc/conduit/config.json";
          ExecStart = cycleScript;
          LoadCredentialEncrypted = credentialSpecs;
          TimeoutStartSec = "15min";
        };
      };

      systemd.services.conduit-poll-now = {
        description = "Conduit immediate forced polling cycle";
        after = [ "conduit.service" "network-online.target" "local-fs.target" ];
        wants = [ "network-online.target" ];
        conflicts = [ "conduit.service" ];
        serviceConfig = commonServiceConfig // {
          Type = "oneshot";
          ExecStartPre = "${cfg.package}/bin/conduit validate --config /etc/conduit/config.json";
          ExecStart = forcePollCommand;
          ExecStartPost = runCommand;
          LoadCredentialEncrypted = credentialSpecs;
          TimeoutStartSec = "15min";
        };
      };

      systemd.timers.conduit = mkIf cfg.polling.enable {
        description = "Run Conduit recovery polling on a durable schedule";
        wantedBy = [ "timers.target" ];
        timerConfig = {
          OnBootSec = if cfg.pollInterval != null then cfg.pollInterval else cfg.polling.interval;
          OnUnitActiveSec = if cfg.pollInterval != null then cfg.pollInterval else cfg.polling.interval;
          Persistent = true;
          Unit = "conduit.service";
        };
      };
    }
    (mkIf cfg.dashboard.enable {
      systemd.services.conduit-dashboard = {
        description = "Conduit read-only operator dashboard";
        after = [ "network-online.target" "conduit.service" ];
        wants = [ "network-online.target" ];
        wantedBy = [ "multi-user.target" ];
        serviceConfig = commonServiceConfig // {
          Type = "simple";
          ExecStartPre = "${cfg.package}/bin/conduit validate --config /etc/conduit/config.json";
          ExecStart = "${cfg.package}/bin/conduit dashboard --config /etc/conduit/config.json --database ${databasePath} --host ${shellQuote cfg.dashboard.host} --port ${toString cfg.dashboard.port}";
          Restart = "on-failure";
          RestartSec = "5s";
        };
      };
    })
    (mkIf (cfg.dashboard.enable && cfg.dashboard.tailnet.enable) {
      networking.firewall.interfaces.${cfg.dashboard.tailnet.interface}.allowedTCPPorts =
        lib.mkAfter [ cfg.dashboard.port ];
    })
  ]);
}
