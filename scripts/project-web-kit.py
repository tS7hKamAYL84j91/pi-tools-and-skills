#!/usr/bin/env python3
"""Stage an allowlisted offline Project Web kit, never a checkout or live state."""
import argparse
import hashlib
from pathlib import Path
import shutil
import tempfile

ROOT = Path(__file__).resolve().parents[1]
EXT = Path('extensions/pi-project-web')
RELEASE = 'xudanu-v1.23.5-aarch64-linux-gnu.tar.gz'
DIGEST = '42721fa9138f8ad75ba2e13ad4719165084340d1529707b2522dda8c41f0984a'


def sha(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('service', type=Path, help='coas-infra/project-web directory')
    parser.add_argument('release', type=Path, help=RELEASE)
    parser.add_argument('output', type=Path, help='new kit directory')
    args = parser.parse_args()
    if args.output.exists() or args.output.is_symlink():
        parser.error('output already exists')
    with tempfile.TemporaryDirectory(dir=args.output.parent) as temp:
        kit = Path(temp) / 'kit'
        (kit / EXT).mkdir(parents=True)
        (kit / 'lib').mkdir()
        (kit / 'service').mkdir()
        shutil.copyfile(args.release, kit / RELEASE)
        if sha(kit / RELEASE) != DIGEST:
            parser.error('wrong Xudanu release or checksum')
        for file in ['index.ts', 'native.ts', 'writer.ts', 'package.json', 'README.md', 'render-unit.py', 'usage.py']:
            shutil.copyfile(ROOT / EXT / file, kit / EXT / file)
        for file in ['agent-identity', 'agent-names', 'agent-registry', 'child-env', 'private-local-mode', 'runtime-child-process']:
            path = Path('lib') / (file + '.ts')
            shutil.copyfile(ROOT / path, kit / path)
        for file in ['build-image.py', 'coas-project-web.container', 'README.md']:
            shutil.copyfile(args.service / file, kit / 'service' / file)
        shutil.copyfile(ROOT / 'LICENSE', kit / 'LICENSE')
        shutil.copyfile('/usr/share/common-licenses/Apache-2.0', kit / 'Apache-2.0.txt')
        shutil.copyfile(ROOT / EXT / 'OFFLINE.md', kit / 'START-HERE.md')
        manifest = ''.join(f'{sha(p)}  {p.relative_to(kit)}\n' for p in sorted(kit.rglob('*')) if p.is_file())
        (kit / 'SHA256SUMS').write_text(manifest)
        kit.rename(args.output)
    print('Verify this manifest digest separately:', sha(args.output / 'SHA256SUMS'))


if __name__ == '__main__':
    main()
