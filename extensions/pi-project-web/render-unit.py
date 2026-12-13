#!/usr/bin/env python3
"""Render a Project Web user Quadlet to stdout. Never move data or change a running unit."""
import argparse
import os
from pathlib import Path
import re
import stat


def render(template, directory):
    data = Path(directory)
    # Keep Quadlet specifiers, mount options and systemd quoting out of this field.
    if not re.fullmatch(r'/[a-zA-Z0-9_./-]+', directory) or data == Path('/') or str(data.resolve(strict=True)) != directory:
        raise ValueError('use a canonical absolute path with simple components, no symlinks or trailing slash')
    info = data.stat()
    if not data.is_dir() or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
        raise ValueError('expected a dedicated directory owned by this user with mode 0700')
    binding = 'Volume=%h/.local/share/coas/project-web:/data:Z'
    if template.splitlines().count(binding) != 1:
        raise ValueError('unexpected Project Web Quadlet template')
    return template.replace(binding, f'Volume={directory}:/data:Z')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('template', type=Path)
    parser.add_argument('data', help='existing private Xudanu data directory (absolute)')
    args = parser.parse_args()
    try:
        print(render(args.template.read_text(), args.data), end='')
    except (OSError, ValueError, RuntimeError) as error:
        parser.error(str(error))
