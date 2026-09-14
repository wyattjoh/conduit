{
  description = "Conduit portable durable routed-action service and NixOS module";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      forEachSystem = function: nixpkgs.lib.genAttrs systems (
        system:
        function (import nixpkgs {
          inherit system;
        })
      );
    in
    {
      packages = forEachSystem (pkgs:
        let
          package = pkgs.callPackage ./nix/package.nix { src = self; };
        in
        {
          default = package;
          conduit = package;
        }
      );

      nixosModules = {
        default = import ./nix/module.nix;
        conduit = import ./nix/module.nix;
      };

      checks = forEachSystem (pkgs: {
        module-evaluation =
          let
            passed = import ./nix/tests/module-evaluation.nix {
              inherit pkgs nixpkgs;
              module = ./nix/module.nix;
            };
          in
          assert passed;
          pkgs.runCommand "conduit-module-evaluation" { } "touch $out";
        module-negative-evaluation =
          let
            passed = import ./nix/tests/module-negative-evaluation.nix {
              inherit pkgs nixpkgs;
              module = ./nix/module.nix;
            };
          in
          assert passed;
          pkgs.runCommand "conduit-module-negative-evaluation" { } "touch $out";
      });
    };
}
