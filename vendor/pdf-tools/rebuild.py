"""Rebuild the PDF Core archive from its pinned Apache-2.0 sources."""
from pathlib import Path
import gzip
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile

base = Path(__file__).resolve().parent
recipe = base / "recipe"
host = base.parents[1]
if len(sys.argv) != 2:
    raise SystemExit("Usage: python rebuild.py <PDF Tools Core source directory>")
source = Path(sys.argv[1]).resolve(strict=True)
npm = shutil.which("npm.cmd" if os.name == "nt" else "npm")
if not npm:
    raise SystemExit("npm required")

def gzpackage():
 files=[]
 for f in supplier.rglob('*'):
  name=f.relative_to(supplier).as_posix()
  if not f.is_file():continue
  if name.startswith('node_modules/'):
   rel='/'.join(name.split('/')[2:])
   if not (rel.lower() in ('license','license.md','license.txt','package.json') or
        (name.startswith('node_modules/ajv/dist/') and f.suffix in ('.js','.json')) or
        (not name.startswith('node_modules/ajv/') and f.suffix=='.js' and rel.split('/')[0] not in ('test','spec','tests','benchmark','examples') and not rel.startswith('.'))):continue
  elif not name.startswith(('dist/','schema/')) and name not in ('LICENSE','NOTICE','THIRD-PARTY-NOTICES','README.md','package.json'):continue
  assert not f.is_symlink() and not re.search(r'(?i)/(\.git|tests?|benchmarks?|spec)/|\.(exe|dll|map|tgz)$',name),name
  files.append((name,f.read_bytes()))
 bucket=io.BytesIO()
 with tarfile.open(fileobj=bucket,mode='w',format=tarfile.USTAR_FORMAT) as t:
  for n,buf in sorted(files):
   inf=tarfile.TarInfo('package/'+n);inf.mode=0o755 if n=='dist/cli/cli.js' else 0o644
   inf.size=len(buf);inf.mtime=0;t.addfile(inf,io.BytesIO(buf))
 return gzip.compress(bucket.getvalue(),compresslevel=9,mtime=0),len(files)

with tempfile.TemporaryDirectory(prefix="eremite-pdf-") as scratch:
    supplier = Path(scratch)
    for name, oid in json.loads((recipe / "inputs.json").read_text("utf-8")).items():
        path = Path(name)
        if path.is_absolute() or ".." in path.parts:
            raise ValueError("Non-relative source path")
        data = (source / name).read_bytes()
        actual = hashlib.sha1(b"blob " + str(len(data)).encode() + b"\0" + data).hexdigest()
        if actual != oid:
            raise ValueError("Source mismatch: " + name)
        (supplier / name).parent.mkdir(parents=True, exist_ok=True)
        (supplier / name).write_bytes(data)
    for name in ["package.json", "package-lock.json", "README.md", "THIRD-PARTY-NOTICES", "NOTICE", "tsconfig.json"]:
        shutil.copyfile(recipe / name, supplier / name)
    shutil.copyfile(recipe / "runtime.ts", supplier / "src/engine/runtime.ts")
    response = supplier / "src/protocol/response.ts"
    content = response.read_bytes().replace(b'CORE_VERSION = "1.0.0-rc5"', b'CORE_VERSION = "1.0.0-rc5.1"')
    response.write_bytes(b"// Modified for Eremite to identify this distribution.\n" + content)
    subprocess.run([npm, "ci", "--ignore-scripts", "--no-audit", "--no-fund"], cwd=supplier, check=True)
    subprocess.run(["node", str(host / "node_modules/typescript/bin/tsc"), "-p", "tsconfig.json", "--typeRoots", str(host / "node_modules/@types")], cwd=supplier, check=True)
    payload, count = gzpackage()
    expected = base / "pdf-tools-core-1.0.0-rc5.1.tgz"
    if payload != expected.read_bytes():
        raise ValueError("Archive bytes differ")
    print(f"Matched {count} files, SHA-256 {hashlib.sha256(payload).hexdigest()}")
