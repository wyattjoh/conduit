{
  lib,
  stdenvNoCC,
  bun,
  makeWrapper,
  fetchurl,
  src ? ../.,
  dashboardDependencies ? {
    react = fetchurl {
      url = "https://registry.npmjs.org/react/-/react-19.3.0.tgz";
      hash = "sha512-E8LUcbtBWt20bbl2YoHfx4ZDBdxVTfOKtCZn9cDSJ4l6/nuoApcpIBcj47t2wZoVX8g2ZHuMHbiShgCR1T5Sog==";
    };
    reactDom = fetchurl {
      url = "https://registry.npmjs.org/react-dom/-/react-dom-19.3.0.tgz";
      hash = "sha512-JDk8dgif51OjFoDE70+OT9ICyYr+69HlmihNwp1+Nsfbna3t5sIiCa9ZJktDmQ4/1b/rn26hIAR2uYXDMr5r0Q==";
    };
    scheduler = fetchurl {
      url = "https://registry.npmjs.org/scheduler/-/scheduler-0.28.0.tgz";
      hash = "sha512-juorfCmIkIw8tT+p5BXSm6PJjQF/ycEYmKyzURCIt/RaZIhL+PulbQ9Yu2z1HdOJDdqDTlxA1+xKBmHXJsczAw==";
    };
  },
}:

let
  dashboardInstall =
    if dashboardDependencies == null then
      ":"
    else
      ''
        mkdir -p node_modules/react node_modules/react-dom node_modules/scheduler
        tar -xzf ${dashboardDependencies.react} -C node_modules/react --strip-components=1
        tar -xzf ${dashboardDependencies.reactDom} -C node_modules/react-dom --strip-components=1
        tar -xzf ${dashboardDependencies.scheduler} -C node_modules/scheduler --strip-components=1
      '';
in
stdenvNoCC.mkDerivation {
  pname = "conduit";
  version = "0.1.0";
  inherit src;

  nativeBuildInputs = [
    bun
    makeWrapper
  ];

  dontConfigure = true;
  dontStrip = true;

  buildPhase = ''
    runHook preBuild
    mkdir -p build
    ${bun}/bin/bun build src/cli.ts --target bun --outfile build/conduit

    # Prefer a source-provided dependency tree, otherwise unpack the pinned
    # runtime-only React dependencies supplied by Nix. The browser bundle is
    # therefore present in normal flake builds without depending on a mutable
    # registry lookup during the build.
    if test ! -d node_modules/react; then
      ${dashboardInstall}
    fi
    if test -d node_modules/react; then
      ${bun}/bin/bun build src/dashboard-client.tsx \
        --target browser \
        --outfile build/dashboard.js \
        --minify
    fi
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    install -d "$out/bin" "$out/lib/conduit/dist/dashboard"
    install -m 0755 build/conduit "$out/lib/conduit/dist/conduit"
    if test -f build/dashboard.js; then
      install -m 0644 build/dashboard.js \
        "$out/lib/conduit/dist/dashboard/dashboard.js"
    fi
    makeWrapper ${bun}/bin/bun "$out/bin/conduit" \
      --add-flags "$out/lib/conduit/dist/conduit"
    runHook postInstall
  '';

  meta = {
    description = "Durable routed actions for event-driven workflow orchestration";
    homepage = "https://github.com/wyattjoh/conduit";
    license = lib.licenses.mit;
    mainProgram = "conduit";
    platforms = lib.platforms.unix;
  };
}
