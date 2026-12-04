# Used by browser-dev-cycle: the packages every browser-skill wrapper puts on
# PATH, plus the shared `browser-skills-runtime` wrapper.
{ pkgs }:
rec {
  packages = [
    pkgs.nodejs
    pkgs.curl
    pkgs.gh
    pkgs.agent-browser
    pkgs.playwright
  ];

  wrappers.browser-skills-runtime.packages = packages;
}
