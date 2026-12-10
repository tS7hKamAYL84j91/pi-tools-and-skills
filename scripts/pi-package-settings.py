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
    "pi-goal",
    "pi-matrix",
    "pi-ollama-models",
}

# Former local extensions whose registrations may still be in settings.json.
RETIRED_PACKAGES = {"pi-abbs", "pi-overview", "pi-team-workflows", "pi-teams"}

PROJECT_ONLY_PACKAGES = {
    "pi-agentmail",
    "pi-automations",
    "pi-file-watch",
    "pi-kanban",
}

OWNED_EXTENSION_DIRS = {
    "pi-subagents",
    "pi-agent-hub",
    "pi-agentmail",
    "pi-panopticon",  # Legacy direct registration; cleanup only.
    "council",
    "pi-automations",
    "pi-boost",
    "pi-file-watch",
    "pi-goal",
    "pi-kanban",
    "pi-matrix",
    "pi-ollama-models",
}


def legacy_path(path: str) -> str:
    return path.replace("/pi-tools-and-skills/", "/tools-and-skills/")


def legacy_package_dir(package_dir: str) -> str:
    return package_dir.replace("/pi-tools-and-skills", "/tools-and-skills")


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
    return loaded if isinstance(loaded, dict) else {}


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


def remove_listed(settings: dict[str, Any], key: str, values: set[str]) -> int:
    existing = settings.get(key, [])
    if not isinstance(existing, list):
        return 0
    filtered = [item for item in existing if not isinstance(item, str) or item not in values]
    set_or_delete_list(settings, key, filtered)
    return len(existing) - len(filtered)


def package_sources(package_dir: str) -> set[str]:
    return {package_dir, legacy_package_dir(package_dir)}


def remove_package_sources(settings: dict[str, Any], sources: set[str]) -> int:
    existing = settings.get("packages", [])
    if not isinstance(existing, list):
        return 0
    filtered = []
    removed = 0
    for entry in existing:
        source = entry.get("source") if isinstance(entry, dict) else entry
        if isinstance(source, str) and source in sources:
            removed += 1
            continue
        filtered.append(entry)
    set_or_delete_list(settings, "packages", filtered)
    return removed


def remove_retired_package(settings: dict[str, Any], settings_path: str, package_dir: str, name: str) -> int:
    source = os.path.join(package_dir, "extensions", name)
    paths = {source, legacy_path(source)}
    # Pi install stores local package paths relative to the settings directory.
    base = os.path.dirname(os.path.abspath(settings_path))
    sources = paths | {os.path.relpath(path, base) for path in paths}
    entrypoints = {os.path.join(path, "index.ts") for path in sources}
    remove_listed(settings, "extensions", sources | entrypoints)
    return remove_package_sources(settings, sources)


def owned_extension_paths(ext_dir: str) -> set[str]:
    legacy_ext_dir = legacy_path(ext_dir)
    paths = {ext_dir, legacy_ext_dir}
    for name in OWNED_EXTENSION_DIRS | RETIRED_PACKAGES:
        paths.add(os.path.join(ext_dir, name))
        paths.add(os.path.join(legacy_ext_dir, name))
    return paths


def ensure_package_entry(settings: dict[str, Any], source: str, extensions: list[str] | None = None) -> None:
    remove_package_sources(settings, package_sources(source))
    if not isinstance(settings.get("packages"), list):
        settings["packages"] = []
    entry: dict[str, Any] = {"source": source}
    if extensions is not None:
        entry["extensions"] = extensions
    settings["packages"].append(entry)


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
    if name is None:
        if cleaning:
            remove_package_sources(settings, package_sources(root))
            for retired in RETIRED_PACKAGES:
                remove_retired_package(settings, path, root, retired)
        else:
            ensure_package_entry(settings, root, PACKAGE_EXTENSIONS)
        for key in ("skills", "prompts"):
            source = os.path.join(root, key)
            remove_listed(settings, key, {source, legacy_path(source)})
        remove_listed(settings, "extensions", owned_extension_paths(os.path.join(root, "extensions")))
    elif cleaning and name in RETIRED_PACKAGES:
        remove_retired_package(settings, path, root, name)
    else:
        try:
            source = package_path(root, name)
        except ValueError as error:
            sys.exit(f"Error: {error}")
        if cleaning:
            remove_package_sources(settings, package_sources(source))
        else:
            remove_listed(settings, "extensions", {source, legacy_path(source)})
            ensure_package_entry(settings, source)

    os.makedirs(directory, exist_ok=True)
    save_settings(path, settings)
    print(f"Updated {path}")
    if options.project is not None and not cleaning:
        print("Project registrations load only after Pi project trust is granted.")


if __name__ == "__main__":
    if sys.argv[1:2] not in (["setup-pi"], ["setup-pi-clean"]):
        sys.exit("Use setup-pi or setup-pi-clean.")
    main()
