"""Build private npm previews from a directory of official ezswap archives."""
import gzip
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import zipfile

VERSION = "0.3.0-rc.2"
CHECKSUMS = "5edabe7ff1c0eff2e892886245d6d55d3e9aa2f47677dcd4eac247cab9dd2ba4"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def add(out, name, data, executable=False):
    info = tarfile.TarInfo("package/" + name)
    info.mode = 0o755 if executable else 0o644
    info.size = len(data)
    out.addfile(info, io.BytesIO(data))


def engines(directory, pins):
    sums = (directory / "checksums.txt").read_bytes()
    if digest(sums) != CHECKSUMS:
        raise ValueError("Unexpected ezswap release manifest")
    for line in sums.decode().splitlines():
        expected, name = line.split()
        _, version, system, machine = name.split(".tar")[0].removesuffix(".zip").split("_")
        os = "win32" if system == "windows" else system
        cpu = "x64" if machine == "amd64" else machine
        target = f"{os}-{cpu}"
        data = (directory / name).read_bytes()
        if version != "0.4.0" or digest(data) != expected:
            raise ValueError(name)
        exe = "ezswap.exe" if os == "win32" else "ezswap"
        if os == "win32":
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                engine, license = archive.read(exe), archive.read("LICENSE")
        else:
            with tarfile.open(fileobj=io.BytesIO(data)) as archive:
                engine, license = (archive.extractfile(k).read() for k in (exe, "LICENSE"))
        if f'"{target}": "{digest(engine)}"' not in pins:
            raise ValueError(target)
        yield target, exe, engine, license


def stage(directory):
    pins = Path("src/local-engine.js").read_text()
    for target, exe, engine, license in engines(directory, pins):
        folder = Path("engine") / target
        folder.mkdir(parents=True)
        (folder / exe).write_bytes(engine)
        (folder / exe).chmod(0o755)
        (folder / "LICENSE").write_bytes(license)


def build(base, directory, output):
    pins = base.extractfile("package/src/local-engine.js").read().decode()
    results = []
    for target, exe, engine, license in engines(directory, pins):
        os, cpu = target.split("-")
        dest = output / f"metergraph-cli-{VERSION}-{target}.tgz"
        with gzip.GzipFile(str(dest), "wb", mtime=0) as gz, tarfile.open(fileobj=gz, mode="w") as out:
            for item in base:
                if not item.isfile() or not item.name.startswith("package/") or ".." in Path(item.name).parts:
                    raise ValueError(item.name)
                content = base.extractfile(item).read()
                if item.name == "package/package.json":
                    meta = json.loads(content)
                    meta.update(version=VERSION, private=True, os=[os], cpu=[cpu])
                    content = json.dumps(meta, indent=2).encode()
                add(out, item.name[8:], content, item.mode & 0o111)
            add(out, "engine/" + exe, engine, True)
            add(out, "engine/LICENSE", license)
        results.append(f"{digest(dest.read_bytes())}  {dest.name}\n")
    (output / "SHA256SUMS").write_text("".join(results))


if __name__ == "__main__":
    if sys.argv[1:2] == ["--stage"]:
        stage(Path(sys.argv[2]))
        sys.exit(0)
    source, output = map(Path, sys.argv[1:])
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as temp:
        name = subprocess.check_output(["npm", "pack", "--ignore-scripts", "--offline",
                                        "--silent", "--cache", temp, "--pack-destination", temp],
                                       text=True).strip()
        with tarfile.open(Path(temp) / name) as base:
            build(base, source, output)
