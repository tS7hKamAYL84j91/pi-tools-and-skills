#!/usr/bin/env python3
"""Register or remove this repo's pi package settings."""

from __future__ import annotations

import argparse
import json
import os
import stat
import sys
import tempfile
from typing import Any

PACKAGE_EXTENSIONS = [
    "extensions/pi-agent-hub/**",
    "extensions/pi-subagents/**",
    "extensions/pi-goal/**",
]

USER_INSTALLABLE_PACKAGES = {
    "pi-agent-hub",
    "pi-subagents",
    "pi-boost",
    "pi-freehand",
    "pi-goal",
    "pi-matrix",
    "pi-ollama-models",
    "pi-voice",
}

# Former local extensions whose registrations may still be in settings.json.
RETIRED_PACKAGES = {"pi-abbs", "pi-overview", "pi-team-workflows", "pi-teams"}

PROJECT_ONLY_PACKAGES = {
    "pi-project-web",
    "pi-agentmail",
    "pi-automations",
    "pi-file-watch",
    "pi-kanban",
}

LEGACY_CLEANUP_DIRS = PROJECT_ONLY_PACKAGES | {
    "pi-panopticon",  # Legacy direct registration; cleanup only.
    "council",
}


def load_settings(settings_path: str) -> dict[str, Any]:
    if not os.path.exists(settings_path):
        return {}
    try:
        # nosemgrep: tspi-path-traversal-python -- setup-pi supplies this trusted local settings path.
        with open(settings_path, "r") as handle:
            loaded = json.load(handle)
    except (OSError, json.JSONDecodeError) as error:
        print(f"Error: cannot read settings {settings_path}: {error}", file=sys.stderr)
        raise SystemExit(1)
    if not isinstance(loaded, dict):
        raise SystemExit(
            f"Error: settings {settings_path} has invalid root type "
            f"{type(loaded).__name__}; expected object"
        )
    for key in ("packages", "extensions", "skills", "prompts"):
        if key in loaded and not isinstance(loaded[key], list):
            raise SystemExit(f"Error: settings {settings_path} '{key}' must be a list")
    return loaded


def save_settings(settings_path: str, settings: dict[str, Any]) -> None:
    target = os.path.realpath(settings_path)
    temporary = None
    try:
        try:
            existing = os.stat(target)
            if not stat.S_ISREG(existing.st_mode):
                raise OSError("settings target is not a regular file")
        except FileNotFoundError:
            existing = None
        with tempfile.NamedTemporaryFile(mode="w", dir=os.path.dirname(target), delete=False) as handle:
            temporary = handle.name
            json.dump(settings, handle, indent=2)
            handle.write("\n")
            handle.flush()
            if existing is not None:
                created = os.fstat(handle.fileno())
                if (existing.st_uid, existing.st_gid) != (created.st_uid, created.st_gid):
                    os.fchown(handle.fileno(), existing.st_uid, existing.st_gid)
                os.fchmod(handle.fileno(), stat.S_IMODE(existing.st_mode))
            os.fsync(handle.fileno())
        os.replace(temporary, target)
        temporary = None
    except OSError as error:
        print(f"Error: cannot write settings {settings_path}: {error}", file=sys.stderr)
        raise SystemExit(1)
    finally:
        if temporary is not None:
            os.unlink(temporary)


def set_or_delete_list(settings: dict[str, Any], key: str, values: list[Any]) -> None:
    if values:
        settings[key] = values
    else:
        settings.pop(key, None)


def remove_sources(settings: dict[str, Any], key: str, base: str, paths: set[str]) -> None:
    # Pi stores local registrations relative to the settings directory, not the cwd.
    targets = set(paths)
    for path in paths:
        parts = path.split(os.sep)
        if "pi-tools-and-skills" in parts:
            parts[parts.index("pi-tools-and-skills")] = "tools-and-skills"
            targets.add(os.sep.join(parts))

    def matches(entry: Any) -> bool:
        source = entry.get("source") if key == "packages" and isinstance(entry, dict) else entry
        if not isinstance(source, str) or not source or (":" in source and not os.path.isabs(source)):
            return False
        return os.path.abspath(os.path.join(base, source)) in targets

    set_or_delete_list(settings, key, [item for item in settings.get(key, []) if not matches(item)])


def remove_retired_package(settings: dict[str, Any], base: str, root: str, name: str) -> None:
    source = os.path.join(root, "extensions", name)
    remove_sources(settings, "extensions", base, {source, os.path.join(source, "index.ts")})
    remove_sources(settings, "packages", base, {source})


def package_path(package_dir: str, package_name: str) -> str:
    if package_name in PROJECT_ONLY_PACKAGES:
        raise ValueError(f"{package_name} is project-specific and must be enabled per workspace, not globally")
    if package_name not in USER_INSTALLABLE_PACKAGES:
        allowed = ", ".join(sorted(USER_INSTALLABLE_PACKAGES))
        raise ValueError(f"Unknown or non-user-installable package: {package_name}. Allowed: {allowed}")
    return os.path.join(package_dir, "extensions", package_name)


def main() -> None:
    program = sys.argv[1]
    cleaning = program == "setup-pi-clean"
    parser = argparse.ArgumentParser(prog=program, allow_abbrev=False, formatter_class=argparse.RawTextHelpFormatter,
        description="Remove local Pi registrations." if cleaning else "Register this checkout with Pi.")
    parser.add_argument("--project", metavar="DIR", help="use DIR/.pi/settings.json instead of user settings")
    names = USER_INSTALLABLE_PACKAGES | RETIRED_PACKAGES if cleaning else USER_INSTALLABLE_PACKAGES
    parser.add_argument("package", nargs="?", help="one package: " + ", ".join(sorted(names)))
    options = parser.parse_args(sys.argv[2:])

    root = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
    if options.project is not None:
        if not os.path.isdir(options.project):
            sys.exit(f"Error: project directory not found: {options.project}")
        directory = os.path.join(os.path.realpath(options.project), ".pi")
    else:
        directory = os.path.expanduser("~/.pi/agent")
    path = os.path.join(directory, "settings.json")
    if cleaning and not os.path.exists(path):
        print(f"{path} not found; nothing to remove")
        return

    settings = load_settings(path)
    name = options.package
    if cleaning and name in RETIRED_PACKAGES:
        remove_retired_package(settings, directory, root, name)
    else:
        try:
            source = package_path(root, name) if name else root
        except ValueError as error:
            sys.exit(f"Error: {error}")
        remove_sources(settings, "packages", directory, {source})
        if not cleaning:
            entry: dict[str, Any] = {"source": source}
            if not name:
                entry["extensions"] = PACKAGE_EXTENSIONS
            settings.setdefault("packages", []).append(entry)
        if name:
            remove_sources(settings, "extensions", directory, {source, os.path.join(source, "index.ts")})
        else:
            if cleaning:
                for retired in RETIRED_PACKAGES:
                    remove_retired_package(settings, directory, root, retired)
            for key in ("skills", "prompts"):
                remove_sources(settings, key, directory, {os.path.join(root, key)})
            ext = os.path.join(root, "extensions")
            paths = {os.path.join(root, pattern.removesuffix("/**")) for pattern in PACKAGE_EXTENSIONS}
            if cleaning:
                paths.update(os.path.join(ext, package) for package in LEGACY_CLEANUP_DIRS | RETIRED_PACKAGES)
            entrypoints = {os.path.join(path, "index.ts") for path in paths}
            remove_sources(settings, "extensions", directory, {ext} | paths | entrypoints)

    os.makedirs(directory, exist_ok=True)
    save_settings(path, settings)
    print(f"Updated {path}")
    if options.project is not None and not cleaning:
        print("Project registrations load only after Pi project trust is granted.")


if __name__ == "__main__":
    if sys.argv[1:2] not in (["setup-pi"], ["setup-pi-clean"]):
        sys.exit("Use setup-pi or setup-pi-clean.")
    main()
