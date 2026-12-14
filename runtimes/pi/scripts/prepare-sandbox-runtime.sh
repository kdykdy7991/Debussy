#!/usr/bin/env bash
set -euo pipefail

runtime=${1:?Usage: bash prepare-sandbox-runtime.sh ABSOLUTE_NEW_DIR ABSOLUTE_NODE_BINARY}
node=${2:?Provide the preinstalled Node.js binary}
[[ "$runtime" = /* && "$node" = /* ]]
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
python=/usr/bin/python3.12
[[ "$("$node" --version)" = v22.23.2 ]]
[[ "$("$python" --version)" = 'Python 3.12.3' ]]
[[ "$("$python" -c 'from PIL import __version__; print(__version__)')" = 10.2.0 ]]

umask 022
mkdir -- "$runtime"
mkdir -p -- "$runtime"/{usr/bin,usr/lib/python3/dist-packages,etc/ssl/certs,dev,proc,workspace,tmp}
bin=(bash cat chmod cp curl cut date find grep head ls mkdir mktemp mv rm sed sleep sort stat tail timeout touch tr wc)
for name in "${bin[@]}"; do
  install -m 0755 "/usr/bin/$name" "$runtime/usr/bin/$name"
done
install -m 0755 "$script_dir/sandbox-fetch.sh" "$runtime/usr/bin/sandbox-fetch"
install -m 0644 /etc/ssl/certs/ca-certificates.crt "$runtime/etc/ssl/certs/ca-certificates.crt"
install -m 0755 "$node" "$runtime/usr/bin/node"
install -m 0755 "$python" "$runtime/usr/bin/python3"
ln -s python3 "$runtime/usr/bin/python"
cp -a /usr/lib/python3.12 "$runtime/usr/lib/"
python_distributions=(PIL pillow-10.2.0.egg-info)
for entry in "${python_distributions[@]}"; do
  cp -a "/usr/lib/python3/dist-packages/$entry" "$runtime/usr/lib/python3/dist-packages/"
done

# Install the pinned data/analysis dependencies into the same shared dist-packages
# that bwrap exposes through PYTHONPATH. Pillow stays at the dpkg-provided 10.2.0.
requirements="$script_dir/sandbox-requirements.txt"
python_packages="$runtime/usr/lib/python3/dist-packages"
pip_index=${PI_SANDBOX_PIP_INDEX_URL:-https://pypi.tuna.tsinghua.edu.cn/simple}
"$python" -m pip install \
  --no-deps --ignore-installed --disable-pip-version-check \
  --index-url "$pip_index" --target "$python_packages" -r "$requirements"

# Preserve dynamic loader paths while copying only dependencies of the installed files.
find "$runtime/usr" -type f \( -perm /111 -o -name '*.so*' \) -print0 |
  while IFS= read -r -d '' image; do
    if [[ "$(head -c 4 "$image")" != $'\x7fELF' ]]; then continue; fi
    libraries=$(ldd "$image")
    if [[ "$libraries" == *"not found"* ]]; then
      printf 'Missing runtime library for %s\n' "$image" >&2
      exit 1
    fi
    awk '$2 == "=>" && $3 ~ /^\// { print $3 } $1 ~ /^\// { print $1 }' <<< "$libraries"
  done | sort -u |
  while IFS= read -r library; do
    cp -L --parents -- "$library" "$runtime"
  done

# Write the marker only after staging succeeds.
{
  "$node" --version
  "$python" --version
  dpkg-query -W bash coreutils curl ca-certificates python3.12-minimal python3.12 libpython3.12-stdlib python3-pil bubblewrap
  printf 'node sha256\t%s\n' "$(sha256sum "$runtime/usr/bin/node" | cut -d ' ' -f 1)"
  printf 'python distribution entry\t%s\n' "${python_distributions[@]}"
  printf 'requirements sha256\t%s\n' "$(sha256sum "$requirements" | cut -d ' ' -f 1)"
} > "$runtime/pi-runtime-manifest"

# Generate the environment inventory from the distributions actually installed in the runtime.
PYTHONPATH="$python_packages" "$python" - "$runtime" "$requirements" "$node" "$BASH_VERSION" <<'PY'
import hashlib
import json
import platform
import subprocess
import sys
from datetime import datetime, timezone
from importlib.metadata import distributions
from pathlib import Path

runtime = Path(sys.argv[1])
requirements = Path(sys.argv[2])
node = sys.argv[3]
bash_version = sys.argv[4]
site_prefix = str(runtime / "usr" / "lib" / "python3" / "dist-packages")

packages = []
installed = {}
for dist in distributions():
    name = dist.metadata["Name"]
    if not name or not dist.version or not str(dist.locate_file("")).startswith(site_prefix):
        continue
    packages.append({"name": name, "version": dist.version, "location": "/usr/lib/python3/dist-packages"})
    installed[name.casefold().replace("_", "-")] = dist.version

expected = {}
for line in requirements.read_text().splitlines():
    line = line.strip()
    if not line or line.startswith("#"):
        continue
    name, version = (item.strip() for item in line.split("==", 1))
    expected[name.casefold().replace("_", "-")] = version

mismatch = {
    name: {"expected": version, "installed": installed.get(name)}
    for name, version in expected.items()
    if installed.get(name) != version
}
if mismatch:
    raise SystemExit(f"Installed dependency versions do not match the pinned list: {mismatch}")

inventory = {
    "id": "pi-sandbox-runtime",
    "schemaVersion": 1,
    "os": platform.freedesktop_os_release().get("PRETTY_NAME", platform.platform()),
    "arch": platform.machine(),
    "python": platform.python_version(),
    "node": subprocess.check_output([node, "--version"], text=True).strip(),
    "bash": bash_version,
    "requirementsSha256": hashlib.sha256(requirements.read_bytes()).hexdigest(),
    "preparedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    "packages": sorted(packages, key=lambda package: package["name"].casefold()),
}
(runtime / "runtime.json").write_text(json.dumps(inventory, indent=2, ensure_ascii=False) + "\n")
PY
