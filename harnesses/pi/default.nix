# Harness: Pi coding agent.
# Pi loads skills from ~/.pi/agent/skills/ and prompt templates from ~/.pi/agent/prompts/.
# Skills use the Agent Skills standard (same as opencode/claude-code/gemini).
# Catalog commands and agents are mapped to pi prompt templates.
_:
{ config
, lib
, pkgs
, ...
}:
let
      zeh = import ../../nix/lib { inherit lib pkgs; };
      cfg = config.zeh.ai.harnesses.pi;

      # Every extension in plugins/pi (pi auto-loads extensions/*/index.ts).
      pluginsDir = ../../plugins/pi;
      bundledExtensions = lib.genAttrs
        (builtins.filter (name: builtins.pathExists (pluginsDir + "/${name}/index.ts")) (
          builtins.attrNames (lib.filterAttrs (_: type: type == "directory") (builtins.readDir pluginsDir))
        ))
        (name: pluginsDir + "/${name}");
      json = pkgs.formats.json { };

      # Convert an ai-tools command definition to a pi prompt template
      toPiPromptTemplate =
        value:
        if builtins.isAttrs value && value ? prompt then
          let
            description = value.description or "";
            prompt = value.prompt or "";
            headerLines = lib.optional (description != "") "description: ${builtins.toJSON description}";
            yamlHeader =
              if headerLines != [ ] then "---\n" + lib.concatStringsSep "\n" headerLines + "\n---\n\n" else "";
          in
          yamlHeader + prompt
        else
          builtins.trace "WARNING: Using deprecated plain Markdown string format for pi prompt. Please migrate to structured format." value;

      mkPiPromptConfigs =
        attrset:
        lib.mapAttrs'
          (name: value: {
            # Pi loads prompt templates (slash commands) from
            # ~/.pi/agent/prompts/, NOT from the agent dir root — flat keys
            # here silently produce files pi never reads.
            name = "prompts/${name}.md";
            value = toPiPromptTemplate value;
          })
          attrset;

      # Build pi agent config directory contents
      piAgentConfigs =
        (zeh.render.mkSkillsConfigs cfg.skills)
        // (mkPiPromptConfigs (cfg.commands // cfg.agents))
        // {
          # Pi's resource-loader (core/resource-loader.js) only auto-loads
          # AGENTS.md / AGENTS.MD / CLAUDE.md / CLAUDE.MD as system-prompt
          # context — not rules.md. (Pi cascades: ~/.pi/agent/AGENTS.md
          # global, plus every ancestor of cwd, all concatenated.)
          #
          # The tool whitelist section is pi-intrinsic — pi only ships
          # `read`, `bash`, `edit`, `write` — so models calling sub-agent
          # tools like `explore`/`glob` produce client-side `ModelMessage`
          # validation errors before the request even leaves pi. The fan-out
          # via catalog/rules is appended below.
          #
          # AGENTS.md only — deliberately NOT SYSTEM.md as well. Pi loads both
          # (buildSystemPrompt in core/system-prompt.js takes SYSTEM.md as
          # `customPrompt` and still appends every context file inside
          # <project_context>), so writing baseRules to both sent it twice.
          # AGENTS.md is the one to keep: a SYSTEM.md *replaces* pi's built-in
          # system prompt, which drops the Available tools list, the guidelines
          # section, and every registered tool's promptSnippet/promptGuidelines
          # (e.g. the hindsight_* tools).
          "AGENTS.md" = lib.optionalString (cfg.baseRules != "") cfg.baseRules;
        }
        // (lib.optionalAttrs (piSettings != { }) {
          "settings.json" = piSettings;
        })
        // (lib.optionalAttrs (cfg.models != { }) {
          "models.json" = cfg.models;
        })
        // (lib.optionalAttrs (cfg.mcps != { }) {
          # Consumed by the pi-mcp-adapter extension. mcp.json precedence (low->high):
          # ~/.config/mcp/mcp.json < ~/.pi/agent/mcp.json < .mcp.json < .pi/mcp.json.
          "mcp.json".mcpServers = cfg.mcps;
        })
        // (lib.mapAttrs' (name: text: lib.nameValuePair "extensions/${name}" text) cfg.extensionFiles)
        // (lib.mapAttrs'
          (
            name: dir:
              lib.nameValuePair "extensions/${name}" (
                # Wrap in a derivation so the linkFarm builder below takes the
                # isDerivation branch (a "${input}/sub" path is a plain string,
                # which would otherwise be materialized via writeText).
                pkgs.runCommandLocal "pi-extension-${name}" { } "cp -r ${dir} $out"
              )
          )
          cfg.extensionDirs);

      piAgentDir = zeh.files.mkConfigDir
        {
          name = "pi-agent-config";
          prefix = "pi";
        }
        piAgentConfigs;

      # Startup model. Layered over the runtime settings.json by the merge
      # below, so it wins on every rebuild: a model picked with /model lasts
      # only until the next switch. Change it here to change the default.
      piSettings = {
        skills = [ "skills" ];
        prompts = [ "prompts" ];
        defaultProvider = "velox";
        defaultModel = "glm-5-4";
        # Read by the subagents extension (plugins/pi/subagents/pool.ts).
        subagents.models = cfg.subagentModels;
      }
      // cfg.settings;
    in
    {
      options.zeh.ai.harnesses.pi = {
        enable = lib.mkEnableOption "the Pi coding agent";

        contextFile = lib.mkOption {
          type = lib.types.str;
          default = "AGENTS.md";
          description = "Name of the global context file the base rules are written to.";
        };

        baseRules = lib.mkOption {
          type = lib.types.str;
          default = "";
          description = "Base rules content, materialized as a prompt template.";
        };

        agents = lib.mkOption {
          type = lib.types.attrsOf (lib.types.either lib.types.str json.type);
          default = { };
          description = "Pi prompt templates derived from agent definitions.";
        };

        skills = lib.mkOption {
          type = lib.types.attrsOf (lib.types.either lib.types.str json.type);
          default = { };
          description = "Pi skills to install (Agent Skills standard).";
        };

        commands = lib.mkOption {
          type = lib.types.attrsOf (lib.types.either lib.types.str json.type);
          default = { };
          description = "Pi prompt templates derived from command definitions.";
        };

        mcps = lib.mkOption {
          type = lib.types.attrsOf json.type;
          default = { };
          description = "MCP servers configuration (passed through to settings if supported).";
        };

        settings = lib.mkOption {
          inherit (json) type;
          default = { };
          description = "Pi settings.json contents.";
        };

        subagentModels = lib.mkOption {
          type = lib.types.listOf (
            lib.types.submodule {
              options = {
                model = lib.mkOption {
                  type = lib.types.strMatching "[^/]+/.+";
                  description = "Model as `provider/id`.";
                };
                max = lib.mkOption {
                  type = lib.types.ints.positive;
                  description = "Most subagents that may use this model at once, machine-wide.";
                };
              };
            }
          );
          default = [
            { model = "velox/radagast"; max = 2; }
            { model = "velox/glm-5-4"; max = 3; }
            { model = "velox/deepseek-v4-flash"; max = 2; }
          ];
          description = ''
            Caps on concurrent subagents (subagents and graph extensions) per model,
            counting every open subagent on the machine. A launch uses its own model
            (explicit or the agent type's) while it has a free slot, else the first
            model of this list that has one, and waits when all are full. On a
            provider error a subagent switches to the first other listed model with a
            free slot. Models not listed are uncapped; an empty list disables caps.
          '';
        };

        models = lib.mkOption {
          inherit (json) type;
          default = { };
          description = ''
            Pi models.json contents. Custom providers and models loaded by pi at
            startup (see pi-coding-agent docs/models.md). Top-level shape:
            `{ providers = { name = { baseUrl, api, apiKey, models = [...]; }; }; }`.
          '';
        };

        extensions = lib.mkOption {
          type = lib.types.listOf lib.types.str;
          default = [ ];
          example = [ "npm:pi-commandcode-provider" ];
          description = ''
            Pi extension specs passed verbatim to `pi install` whenever the
            declared list changes. Each entry should be a spec pi understands,
            e.g. `"npm:pi-commandcode-provider"` or shorthand `"pi-commandcode-provider"`.
            Installs happen during activation via a sentinel-tracked postInstall hook.
          '';
        };

        extensionFiles = lib.mkOption {
          type = lib.types.attrsOf lib.types.lines;
          default = { };
          description = ''
            Local Pi extension source files (filename -> TS/JS source text),
            materialized into ~/.pi/agent/extensions/<filename>. Unlike
            `extensions` (which installs npm/git packages via `pi install`),
            these are plain source files Pi auto-loads every session.
          '';
        };

        extensionDirs = lib.mkOption {
          type = lib.types.attrsOf lib.types.path;
          default = bundledExtensions;
          defaultText = lib.literalMD "every `plugins/pi/<name>/` directory with an `index.ts`";
          description = ''
            Directory-form Pi extensions (name -> source directory),
            materialized into ~/.pi/agent/extensions/<name>/. Pi auto-loads
            extensions/*/index.ts. Like `extensionFiles` but for multi-file
            extensions sourced from the nix store (e.g. a flake input), so
            they stay pinned in flake.lock instead of installed at activation.
          '';
        };
      };

      imports = [
        ./provider.nix
      ];

      config = lib.mkIf cfg.enable {
        # pi is installed as the plain package, giving a single canonical `pi`
        # on the profile PATH. No env-injecting wrapper: the OmniRoute key is
        # resolved by pi itself at runtime (see ./provider.nix), so
        # authentication no longer depends on how pi is launched.
        users.users.${config.zeh.ai.username}.packages = [ pkgs.pi-coding-agent ];

        zeh.ai.home = {
          ".pi/agent" = {
            kind = "dir";
            mode = "copy";
            source = piAgentDir;
            preserve = [
              "history"
              "state"
              "cache"
              "sessions"
              # Pi mutates these at runtime (theme, installed packages list,
              # OAuth tokens). Without preserving them, jvf.home re-syncs the
              # agent dir on every rebuild and nukes pi's own state — which
              # cascades into pi npm-pruning extensions whose `packages` entry
              # has vanished.
              "settings.json"
              "auth.json"
              ".nix-extensions.json"
              # pi-mcp-adapter runtime metadata cache (direct-tool registration).
              "mcp-cache.json"
              # `pi install` materializes packages into these dirs at runtime.
              # They are NOT in the nix store, so without preserving them the home sync
              # nukes installed extensions (e.g. pi-mcp-adapter) on every rebuild —
              # leaving the sentinel stale so the install loop never reinstalls them.
              "npm"
              "git"
              # User agent overrides (subagents/<type>.md), and worktrees of graphs
              # started before the extensions moved their runtime state (task
              # registry, node worktrees) to $XDG_STATE_HOME/pi: preserve copies
              # back after the move, so a rebuild mid-run still left a window in
              # which live state vanished.
              "subagents"
              "graph"
              # pi's per-project trust decisions.
              "trust.json"
            ];
            postInstall = ''
              # Ensure the skills and prompts subdirectories exist
              mkdir -p "$TARGET_PATH/skills" "$TARGET_PATH/prompts"

              # Settings merge: keep user-written content (e.g. pi's `packages`
              # key after `pi install`) and layer our generated keys on top.
              SETTINGS_FILE="$TARGET_PATH/settings.json"
              if [ ! -f "$SETTINGS_FILE" ]; then
                echo '{}' > "$SETTINGS_FILE"
              fi
              # settings.json is preserved, so read the generated copy from the store.
              ${lib.getExe pkgs.jq} -s '.[0] * .[1]' "$SETTINGS_FILE" "${piAgentDir}/settings.json" > "$SETTINGS_FILE.tmp" 2>/dev/null || cp "${piAgentDir}/settings.json" "$SETTINGS_FILE.tmp"
              mv -f "$SETTINGS_FILE.tmp" "$SETTINGS_FILE"

              # Activation runs as root and copies from the read-only nix store;
              # hand ownership + write bit back to the user so pi can mutate
              # settings.json at runtime (pi install/remove rewrites it).
              chown -R "$USER_NAME:$GROUP_NAME" "$TARGET_PATH"
              chmod -R u+w "$TARGET_PATH"

              # Run `pi install` for each declared extension whenever the
              # desired list differs from the last-applied state. Sentinel
              # lives in the agent dir alongside other runtime state.
              EXT_STATE="$TARGET_PATH/.nix-extensions.json"
              DESIRED=${lib.escapeShellArg (builtins.toJSON cfg.extensions)}
              CURRENT="$(cat "$EXT_STATE" 2>/dev/null || echo '[]')"
              if [ "$DESIRED" != "$CURRENT" ]; then
                PI=${lib.escapeShellArg "${pkgs.pi-coding-agent}/bin/pi"}
                if [ -x "$PI" ]; then
                  ${lib.concatMapStringsSep "\n" (ext: ''
                    echo "[pi] Installing extension: ${ext}"
                    if [ "$(id -u)" -eq 0 ] && command -v runuser >/dev/null 2>&1; then
                      runuser -u "$USER_NAME" -- env "HOME=$HOME_DIR" "$PI" install ${lib.escapeShellArg ext} \
                        || echo "[pi] WARN: failed to install ${ext}"
                    else
                      env "HOME=$HOME_DIR" "$PI" install ${lib.escapeShellArg ext} \
                        || echo "[pi] WARN: failed to install ${ext}"
                    fi
                  '') cfg.extensions}
                  echo "$DESIRED" > "$EXT_STATE"
                  chown "$USER_NAME:$GROUP_NAME" "$EXT_STATE"
                fi
              fi
            '';
          };
        };
      };
    }
