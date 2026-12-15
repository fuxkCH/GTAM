"""Build the self-contained Windows x64 installer from verified local archives."""
import argparse
import hashlib
import itertools
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import urllib.request
import zipfile

NODE_VERSION = "24.24.0"
NODE_SHA256 = "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc"
# Allow a minute of network inactivity on the first download, matching the cold-start wait.
DOWNLOAD_TIMEOUT_SECONDS = 60
ROOT = Path(__file__).resolve().parent.parent


def sha256(file):
    with Path(file).open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def plugin_version():
    return json.loads((ROOT / ".codex-plugin/plugin.json").read_text(encoding="utf-8-sig"))["version"]


def verify_node(archive):
    if sha256(archive) != NODE_SHA256:
        raise ValueError(f"Node.js 压缩包 SHA-256 校验失败，请重新获取 {archive}")


def find_node_archive():
    name = f"node-v{NODE_VERSION}-win-x64.zip"
    local = ROOT / name
    cache = ROOT / "dist/cache" / name
    for archive in (local, cache):
        if archive.is_file():
            verify_node(archive)
            return archive

    print(f"正在下载 {name}，离线构建时可将此文件放在项目根目录。", flush=True)
    cache.parent.mkdir(parents=True, exist_ok=True)
    url = f"https://nodejs.org/dist/v{NODE_VERSION}/{name}"
    with tempfile.TemporaryDirectory(dir=cache.parent) as temporary:
        download = Path(temporary) / name
        with urllib.request.urlopen(url, timeout=DOWNLOAD_TIMEOUT_SECONDS) as response, download.open("wb") as output:
            shutil.copyfileobj(response, output)
        verify_node(download)
        download.replace(cache)
    return cache


def release():
    version = plugin_version()
    print(f"正在构建 GTAM {version} Windows x64 安装器…", flush=True)
    runtime = find_node_archive()
    releases = ROOT / "dist/release"
    releases.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".build-", dir=releases) as temporary:
        output = Path(temporary) / "output"
        print("正在检查设置界面并生成插件 ZIP…", flush=True)
        with zipfile.ZipFile(runtime) as archive:
            node = archive.extract(f"node-v{NODE_VERSION}-win-x64/node.exe", temporary)
        subprocess.run([node, "scripts/build-settings-ui.cjs", "--check"], cwd=ROOT, check=True)
        subprocess.run(["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
                        "scripts/package.ps1", "-OutputDirectory", str(output)],
                       cwd=ROOT, check=True, stdout=subprocess.PIPE)
        print("正在校验分发包并编译安装器…", flush=True)
        result = build(output / f"GTAM-{version}-windows.zip", runtime, output)
        # Windows 的目录重命名会拒绝已存在的目标，重复或同时构建时各自保留成品。
        base = f"GTAM-{version}-windows-x64"
        for number in itertools.count(1):
            destination = releases / (base if number == 1 else f"{base}-{number}")
            try:
                output.rename(destination)
                break
            except FileExistsError:
                continue
    print("构建成功，安装器位于", destination / Path(result["installer"]).name)
    print("SHA-256", result["sha256"])


def build(package, node_archive, output):
    version = plugin_version()
    output.mkdir(parents=True, exist_ok=True)
    executable = output / f"GTAM-{version}-Setup.exe"
    if executable.exists():
        raise FileExistsError("Installer already exists. Choose a new output directory.")
    expected = Path(str(package) + ".sha256").read_text().split()[0]
    if sha256(package) != expected:
        raise ValueError("Distribution ZIP checksum mismatch")
    verify_node(node_archive)
    with tempfile.TemporaryDirectory(prefix=".setup-build-", dir=output) as temporary:
        work = Path(temporary)
        payload = work / "payload.zip"
        with zipfile.ZipFile(package) as distribution, zipfile.ZipFile(node_archive) as runtime:
            packaged = json.loads(distribution.read("plugin/.codex-plugin/plugin.json").decode("utf-8-sig"))
            if packaged["version"] != version:
                raise ValueError("Distribution ZIP version mismatch")
            members = {member.filename: distribution.read(member) for member in distribution.infolist()}
            checksums = members.pop("SHA256SUMS.txt").decode("utf-8-sig").splitlines()
            for line in checksums:
                digest, name = line.split("  ", 1)
                if hashlib.sha256(members[name]).hexdigest() != digest:
                    raise ValueError(f"Distribution member checksum mismatch: {name}")
            members["Setup.ps1"] = (ROOT / "packaging/installer/Setup.ps1").read_bytes()
            for name in ("node.exe", "LICENSE"):
                members[f"runtime/{name}"] = runtime.read(f"node-v{NODE_VERSION}-win-x64/{name}")
            sums = [hashlib.sha256(data).hexdigest() + "  " + name for name, data in sorted(members.items())]
            members["SHA256SUMS.txt"] = ("\n".join(sums) + "\n").encode("utf-8")
            with zipfile.ZipFile(payload, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
                for name, data in sorted(members.items()):
                    item = zipfile.ZipInfo(name, date_time=(2000, 1, 1, 0, 0, 0))
                    item.compress_type = zipfile.ZIP_DEFLATED
                    archive.writestr(item, data)
        metadata = work / "metadata.json"
        payload_hash = sha256(payload)
        metadata.write_text(json.dumps({"version": version, "sha256": payload_hash,
                                       "nodeVersion": NODE_VERSION, "architecture": "x64"}), encoding="utf-8")
        compiler = Path(os.environ["SystemRoot"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
        references = ["System.Windows.Forms.dll", "System.Drawing.dll", "System.Web.Extensions.dll",
                      "System.IO.Compression.dll", "System.IO.Compression.FileSystem.dll"]
        arguments = [str(compiler), "/nologo", "/target:winexe", "/platform:x64", "/optimize+"]
        arguments += ["/reference:" + reference for reference in references]
        for language in ("zh-CN", "zh-TW", "en-US"):
            catalog = work / f"{language}.json"
            catalog.write_bytes(members[f"plugin/locales/{language}.json"])
            arguments.append(f"/resource:{catalog},GTAM.{language}")
        version_source = work / "Version.cs"
        version_source.write_text(
            'using System.Reflection;\n'
            '[assembly: AssemblyProduct("GTAM")]\n'
            f'[assembly: AssemblyVersion("{version}.0")]\n'
            f'[assembly: AssemblyFileVersion("{version}.0")]\n'
            f'[assembly: AssemblyInformationalVersion("{version}")]\n', encoding="utf-8")
        arguments += ["/win32manifest:" + str(ROOT / "packaging/installer/Setup.manifest"),
                      f"/resource:{payload},GTAM.Payload", f"/resource:{metadata},GTAM.Metadata",
                      "/out:" + str(executable), str(version_source), str(ROOT / "packaging/installer/Setup.cs")]
        result = subprocess.run(arguments, capture_output=True, text=True)
        if result.returncode:
            executable.unlink(missing_ok=True)
            raise RuntimeError(result.stdout + result.stderr)
    digest = sha256(executable)
    Path(str(executable) + ".sha256").write_text(digest + "  " + executable.name + "\n", encoding="utf-8")
    return {"installer": str(executable), "sha256": digest, "version": version,
            "payloadSha256": payload_hash, "nodeVersion": NODE_VERSION, "architecture": "x64"}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--release", action="store_true", help="Build the ZIP and installer in dist/release")
    parser.add_argument("--package", type=Path)
    parser.add_argument("--node-archive", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    paths = (args.package, args.node_archive, args.output)
    if args.release:
        if any(paths):
            parser.error("--release determines its own input and output paths")
        try:
            release()
        except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError, zipfile.BadZipFile) as error:
            parser.exit(1, f"{error}\n")
    else:
        if not all(paths):
            parser.error("provide --release or all of --package, --node-archive and --output")
        print(json.dumps(build(args.package.resolve(), args.node_archive.resolve(), args.output.resolve())))
