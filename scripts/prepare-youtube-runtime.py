"""Prepare pinned, standalone YouTube tools for an Electron target."""
import argparse
import hashlib
from pathlib import Path
import shutil
import subprocess
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
YTDLP_VERSION = "2026.12.06"
IMAGEIO_VERSION = "0.8.2"

# Hashes from the yt-dlp release and the binary RECORD entries in the
# platform-specific imageio-ffmpeg wheels. Check the executable before use.
YTDLP = {
    "mac": ("yt-dlp_macos", "4cc85940e10e5d7f8705d1461dba87fda6d9f703fc3ea3de978349c4492c1417"),
    "win-x64": ("yt-dlp.exe", "ac8abef21e2c2a6a341cff7969b05497aad40390b22beb5ab1bd1cdcf8792df5"),
}
FFMPEG = {
    "mac-x64": ("macosx_10_13_x86_64", "a45b462cf91ed89148ae218c4577e30896485d7a6792c3673bcf5f823fa01b63"),
    "mac-arm64": ("macosx_12_0_arm64", "591260c945d0eef150e3bf82b0ef988bd36a9cecc18ff05d6679617159f0a95e"),
    "win-x64": ("win_amd64", "3256173f3f8bffd7df12227c68adf68025edb1832273a9530688a7bb1ed8edec"),
}


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def prepare(destination, url, expected):
    if destination.is_file() and sha256(destination) == expected:
        return
    with tempfile.TemporaryDirectory(dir=destination.parent.parent) as tmp:
        download = Path(tmp) / "download"
        subprocess.run(["curl", "--fail", "--silent", "--show-error", "--location",
                        "--proto", "=https", "--proto-redir", "=https", "--retry", "3",
                        "--connect-timeout", "30", "--max-time", "600", "-o", str(download), url], check=True)
        binary = download
        if url.endswith(".whl"):
            binary = Path(tmp) / "ffmpeg"
            with zipfile.ZipFile(download) as wheel:
                member, = (name for name in wheel.namelist() if name.startswith("imageio_ffmpeg/binaries/ffmpeg-"))
                with wheel.open(member) as source, binary.open("wb") as output:
                    shutil.copyfileobj(source, output)
        if sha256(binary) != expected:
            raise RuntimeError(f"SHA-256 verification failed for {destination.name}: {url}")
        binary.chmod(0o755)
        binary.replace(destination)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", choices=FFMPEG)
    target = parser.parse_args().target
    directory = ROOT / "runtime" / target / "youtube-tools"
    directory.mkdir(parents=True, exist_ok=True)
    suffix = ".exe" if target.startswith("win-") else ""
    asset, digest = YTDLP["mac" if target.startswith("mac-") else target]
    prepare(directory / f"yt-dlp{suffix}",
            f"https://github.com/yt-dlp/yt-dlp/releases/download/{YTDLP_VERSION}/{asset}", digest)
    platform_tag, digest = FFMPEG[target]
    wheel = f"imageio_ffmpeg-{IMAGEIO_VERSION}-py3-none-{platform_tag}.whl"
    prepare(directory / f"ffmpeg{suffix}",
            f"https://files.pythonhosted.org/packages/py3/i/imageio-ffmpeg/{wheel}", digest)
    print(f"YouTube tools ready: {directory}")


if __name__ == "__main__":
    main()
