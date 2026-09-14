{ pkgs, nixpkgs, module ? ../module.nix }:

let
  evaluate = service:
    builtins.tryEval (
      let
        evaluated = nixpkgs.lib.nixosSystem {
          system = "x86_64-linux";
          modules = [
            module
            {
              system.stateVersion = "24.11";
              services.conduit = service;
            }
          ];
        };
        assertions = evaluated.config.assertions;
        conduitAssertions = builtins.filter
          (assertion: nixpkgs.lib.hasPrefix "Conduit " assertion.message)
          (nixpkgs.lib.take 100 assertions);
      in
      builtins.deepSeq
        (map (assertion: if assertion.assertion then true else throw assertion.message) conduitAssertions)
        evaluated.config.systemd.services.conduit
    );
  providerModule = pkgs.writeText "conduit-workflow-provider-module.mjs" "export default {};";
  base = {
    enable = true;
    sources.upstream = {
      provider = "synthetic";
      repository = "example/upstream";
      ref = "refs/heads/main";
      observationModes = [ "synthetic" ];
    };
    actions.record = {
      kind = "record";
    };
  };
  workflowAction = {
    kind = "workflow-dispatch";
    provider = "github";
    repository = "example/consumer";
    workflow = "update-agents.yml";
    ref = "main";
    secretRef = "github";
  };
  workflowService = overrides: base // {
    secrets.github = { };
    actions.workflow = workflowAction // overrides;
    githubWorkflowProviderModule = providerModule;
  };
  recordOnly = evaluate base;
  invalidRoute = evaluate (base // {
    routes.invalid = {
      sourceId = "missing-source";
      actionIds = [ "record" ];
    };
  });
  invalidDashboard = evaluate (base // {
    dashboard = {
      enable = true;
      host = "0.0.0.0";
    };
  });
  invalidTailnet = evaluate (base // {
    dashboard.tailnet.enable = true;
  });
  validWorkflow = evaluate (workflowService { });
  hostActionService = base // {
    targets.consumer = {
      provider = "github";
      repository = "example/consumer";
      checkoutPath = "/srv/consumer";
      warmupOperation = "project-update";
    };
    actions.reconcile = {
      kind = "host-reconciliation";
      targetId = "consumer";
    };
    githubRevisionProviderModule = providerModule;
    projectOperationModule = providerModule;
  };
  invalidHostSessionRestarter = evaluate (base // {
    targets.consumer = {
      provider = "github";
      repository = "example/consumer";
      checkoutPath = "/srv/consumer";
      warmupOperation = "project-update";
      herdrSession = "consumer";
    };
    actions.reconcile = {
      kind = "host-reconciliation";
      targetId = "consumer";
    };
    githubRevisionProviderModule = providerModule;
    projectOperationModule = providerModule;
  });
  invalidHostSecretRef = evaluate (base // {
    secrets.github = { };
    targets.consumer = {
      provider = "github";
      repository = "example/consumer";
      checkoutPath = "/srv/consumer";
      warmupOperation = "project-update";
      secretRef = "missing";
    };
    actions.reconcile = {
      kind = "host-reconciliation";
      targetId = "consumer";
    };
    githubRevisionProviderModule = providerModule;
    projectOperationModule = providerModule;
  });
  invalidWorkflowActions = [
    (workflowService { provider = null; })
    (workflowService { provider = "invalid"; })
    (workflowService { repository = null; })
    (workflowService { repository = ""; })
    (workflowService { workflow = null; })
    (workflowService { workflow = ""; })
    (workflowService { ref = null; })
    (workflowService { ref = ""; })
    (workflowService { secretRef = null; })
    (workflowService { secretRef = ""; })
    (workflowService { secretRef = "missing"; })
  ];
in
# Record actions remain valid without workflow-only fields.
assert recordOnly.success;
# Domain references intentionally reach the portable validator at startup.
assert invalidRoute.success;
assert nixpkgs.lib.hasInfix "conduit validate" invalidRoute.value.serviceConfig.ExecStartPre;
# Deployment-boundary exposure and incomplete workflow actions are rejected during evaluation.
assert !invalidDashboard.success;
assert !invalidTailnet.success;
assert validWorkflow.success;
assert !invalidHostSessionRestarter.success;
assert !invalidHostSecretRef.success;
assert builtins.all (service: !(evaluate service).success) invalidWorkflowActions;
true
