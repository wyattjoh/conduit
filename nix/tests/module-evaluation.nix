{ pkgs, nixpkgs, module ? ../module.nix }:

let
  lib = pkgs.lib;
  providerModule = pkgs.writeText "conduit-provider-module.mjs" "export default {};";
  evaluated = nixpkgs.lib.nixosSystem {
    system = pkgs.system;
    modules = [
      module
      {
        system.stateVersion = "24.11";
        services.conduit = {
          enable = true;
          secrets = {
            github = { };
            forgejo = { encryptedFile = "/etc/credstore.encrypted/conduit-forgejo"; };
          };
          sources.upstream = {
            provider = "github";
            repository = "example/devenv-agents";
            ref = "refs/heads/main";
            observationModes = [ "poll" "webhook" ];
            secretRef = "github";
          };
          targets.consumer = {
            provider = "github";
            repository = "example/consumer";
            checkoutPath = "/srv/consumer";
            defaultBranch = "main";
            warmupOperation = "project-update";
            herdrSession = "consumer";
          };
          routes.update = {
            sourceId = "upstream";
            predicate.state = "green";
            actionIds = [ "github-update" "forgejo-update" "reconcile-consumer" ];
          };
          actions = {
            github-update = {
              kind = "workflow-dispatch";
              provider = "github";
              repository = "example/consumer";
              workflow = "update-agents.yml";
              ref = "main";
              secretRef = "github";
              inputs.upstreamRevision = "\${event.sha}";
            };
            forgejo-update = {
              kind = "workflow-dispatch";
              provider = "forgejo";
              repository = "wyattjoh/consumer";
              workflow = "update-agents.yml";
              ref = "main";
              secretRef = "forgejo";
            };
            reconcile-consumer = {
              kind = "host-reconciliation";
              targetId = "consumer";
            };
          };
          githubProviderModule = providerModule;
          githubRevisionProviderModule = providerModule;
          projectOperationModule = providerModule;
          sessionRestarterModule = providerModule;
          githubWorkflowProviderModule = providerModule;
          forgejoWorkflowProviderModule = providerModule;
          dashboard = {
            enable = true;
            host = "100.100.100.42";
            tailnet.enable = true;
          };
        };
      }
      {
        # A representative pre-existing runner stays independently owned. The
        # Conduit module must not widen or replace this service's isolation.
        systemd.services.gitea-runner-default.serviceConfig = {
          User = "forgejo-runner";
          ReadWritePaths = [ "/var/lib/forgejo-runner" ];
          PrivateUsers = true;
        };
      }
    ];
  };
  config = evaluated.config;
  conduit = config.systemd.services.conduit;
  dashboard = config.systemd.services.conduit-dashboard;
  immediate = config.systemd.services.conduit-poll-now;
  timer = config.systemd.timers.conduit;
  generated = builtins.fromJSON config.environment.etc."conduit/config.json".text;
  runner = config.systemd.services.gitea-runner-default;
  actionById = id: builtins.head (builtins.filter (action: action.id == id) generated.actions);
in
assert generated.version == 1;
assert builtins.length generated.secrets == 2;
assert generated.secrets == [ { name = "forgejo"; } { name = "github"; } ];
assert generated.sources == [
  {
    id = "upstream";
    provider = "github";
    repository = "example/devenv-agents";
    ref = "refs/heads/main";
    observationModes = [ "poll" "webhook" ];
    secretRef = "github";
  }
];
assert generated.targets == [
  {
    id = "consumer";
    provider = "github";
    repository = "example/consumer";
    checkoutPath = "/srv/consumer";
    defaultBranch = "main";
    remote = "origin";
    warmupOperation = "project-update";
    herdrSession = "consumer";
  }
];
assert builtins.length generated.actions == 3;
assert (actionById "github-update").provider == "github";
assert (actionById "forgejo-update").provider == "forgejo";
assert (actionById "reconcile-consumer").targetId == "consumer";
assert (actionById "github-update").inputs.upstreamRevision == "\${event.sha}";
assert !(lib.hasInfix "credstore.encrypted" config.environment.etc."conduit/config.json".text);
assert builtins.elem "github:/etc/credstore.encrypted/github" conduit.serviceConfig.LoadCredentialEncrypted;
assert builtins.elem "forgejo:/etc/credstore.encrypted/conduit-forgejo" conduit.serviceConfig.LoadCredentialEncrypted;
assert immediate.serviceConfig.LoadCredentialEncrypted == conduit.serviceConfig.LoadCredentialEncrypted;
assert lib.hasInfix "--force-all" (toString immediate.serviceConfig.ExecStart);
assert lib.hasInfix "conduit run" (toString immediate.serviceConfig.ExecStartPost);
assert lib.hasInfix "--session-restarter-module" (builtins.readFile (toString conduit.serviceConfig.ExecStart));
assert lib.hasInfix "--ssh-executable" (builtins.readFile (toString conduit.serviceConfig.ExecStart));
assert lib.hasInfix (builtins.unsafeDiscardStringContext "${pkgs.openssh}/bin/ssh") (builtins.readFile (toString conduit.serviceConfig.ExecStart));
assert !(lib.hasInfix "super-secret" config.environment.etc."conduit/config.json".text);
assert conduit.serviceConfig.User == "conduit";
assert conduit.serviceConfig.StateDirectory == "conduit";
assert conduit.serviceConfig.ProtectSystem == "strict";
assert conduit.serviceConfig.NoNewPrivileges;
assert conduit.serviceConfig.PrivateDevices;
assert builtins.elem "/srv/consumer" conduit.serviceConfig.ReadWritePaths;
assert conduit.serviceConfig.ProtectHome == "read-only";
assert !(conduit.serviceConfig ? Restart);
assert dashboard.serviceConfig.Restart == "on-failure";
assert timer.timerConfig.Persistent;
assert timer.timerConfig.OnUnitActiveSec == "5m";
assert lib.hasInfix "100.100.100.42" (toString dashboard.serviceConfig.ExecStart);
assert lib.elem 8787 config.networking.firewall.interfaces.tailscale0.allowedTCPPorts;
assert runner.serviceConfig.User == "forgejo-runner";
assert runner.serviceConfig.ReadWritePaths == [ "/var/lib/forgejo-runner" ];
assert runner.serviceConfig.PrivateUsers;
true
