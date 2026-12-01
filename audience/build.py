"""Build or verify the single-file public audience deck using the standard library."""

import argparse
import base64
import ctypes
import hashlib
from html import unescape
from html.parser import HTMLParser
import io
import json
import math
import os
from pathlib import Path
import re
import sys
import tempfile
import unicodedata
import zipfile

ROOT = Path(__file__).resolve().parent
# Review the actual audience text, references, FAQ and visuals before updating either pin.
# Keep these pins outside the export. No presenter files are inputs to this program.
CONTENT_SHA256 = "bb24b3dc493d584210280e868193302386a9903b133742e8bd8b9744d1bbd3d3"
TEMPLATE_SHA256 = "b06957211de165d0f5fc6a2c32f36d5df307e1d4fd2b1b4372a2e7c8c8431f34"
PUBLIC_URLS = {
    "https://ocw.mit.edu/courses/res-tll-005-how-to-speak-january-iap-2018/",
    "https://www.w3.org/WAI/tutorials/images/complex/",
    "https://www.w3.org/WAI/tutorials/page-structure/headings/",
}
DATA_SLOT = "__AUDIENCE_JSON__"
CSP_SLOT = "__AUDIENCE_CSP__"


class ExportError(ValueError):
    pass


def require(condition, message):
    if not condition:
        raise ExportError(message)


def reviewed_file(path, digest):
    require(path.is_file() and not path.is_symlink(), "An audience input is missing or linked.")
    raw = path.read_bytes()
    require(hashlib.sha256(raw).hexdigest() == digest, "Audience input differs from its review pin.")
    return raw.decode("utf-8")


def unique_keys(pairs):
    data = dict(pairs)
    require(len(data) == len(pairs), "Repeated content field.")
    return data


def fields(value, names):
    require(isinstance(value, dict) and set(value) == set(names.split()), "Unexpected content schema.")


def items(value):
    require(isinstance(value, list), "Expected a list.")
    return value


def plain(value):
    require(isinstance(value, str) and value.strip(), "Expected audience text.")
    # Links belong exclusively in the reviewed reference table. HTML and invisible
    # control characters cannot be supplied as slide copy.
    require(not re.search(r"[<>]|(?:[a-z][a-z0-9+.-]*://|www\.|\bdata:|\bjavascript:|\bmailto:)", value, re.I)
            and all(unicodedata.category(char) not in {"Cc", "Cf", "Cs"} for char in value),
            "Unexpected markup, address or control character in audience text.")


def validate(data):
    fields(data, "title subtitle preview references slides")
    plain(data["title"])
    plain(data["subtitle"])
    require(type(data["preview"]) is bool, "Missing audience release mode.")
    references = set()
    for ref in items(data["references"]):
        fields(ref, "label url")
        plain(ref["label"])
        require(isinstance(ref["url"], str) and ref["url"] in PUBLIC_URLS, "Unreviewed public URL.")
        require(ref["label"] not in references, "Repeated reference label.")
        references.add(ref["label"])

    slides = items(data["slides"])
    require(len(slides) > 0, "A deck needs slides.")
    for number, slide in enumerate(slides, start=1):
        fields(slide, "number title caption figure sources faq")
        require(type(slide["number"]) is int and slide["number"] == number, "Slide sequence changed.")
        plain(slide["title"])
        plain(slide["caption"])
        for source in items(slide["sources"]):
            require(isinstance(source, str) and source in references, "Unknown slide reference.")
        for entry in items(slide["faq"]):
            fields(entry, "question answer")
            plain(entry["question"])
            plain(entry["answer"])
        figure = slide["figure"]
        if figure is not None:
            fields(figure, "kind labels values unit")
            labels, values = items(figure["labels"]), items(figure["values"])
            require(figure["kind"] == "bars" and len(labels) == len(values) and 1 <= len(labels) <= 12,
                    "Unexpected figure type or shape.")
            plain(figure["unit"])
            for label, value in zip(labels, values):
                plain(label)
                require(type(value) in (int, float) and 0 <= value <= 100 and math.isfinite(value),
                        "Unexpected bar value.")


def csp_hash(text):
    digest = base64.b64encode(hashlib.sha256(text.encode("utf-8")).digest()).decode("ascii")
    return f"'sha256-{digest}'"


SCAN_ERROR = "Release scan rejected audience HTML."
# The typed public data and prior review are the boundary. These recognizable
# indicators catch accidents even if an input's review pin was updated in error.
SENSITIVE = re.compile(r"""
    -----BEGIN[ ](?:[A-Z0-9 ]+[ ])?PRIVATE[ ]KEY-----
    | \b(?:Bearer|Authorization\s*:\s*Basic)\s+[a-z0-9._~+/=-]{12,}
    | \b(?:gh[pousr]_[a-z0-9_]{20,}|github_pat_[a-z0-9_]{20,}|sk-(?:proj-)?[a-z0-9_-]{20,}
          |(?:AKIA|ASIA)[A-Z0-9]{16}|xox[baprs]-[a-z0-9-]{16,}|eyJ[a-z0-9_-]{8,}(?:\.[a-z0-9_-]{8,}){2})
    | \b(?:api[_-]?key|access[_-]?token|client[_-]?secret|password|token)["']?\s*[:=]\s*["']?[a-z0-9._-]{8,}
    | \b(?:speaker|presenter)[ _-]*(?:notes?|qr(?:code)?|url)\b
    | source(?:Mapping)?URL\s*=|/(?:Users|Volumes|home)/|(?:[a-z0-9-]+\.)+ts\.net\b
    | /(?:remote|presenter|present|api|ws)(?:/|[?#"'\s<]|$)
""", re.I | re.X)
RESOURCE_TAGS = {"audio", "base", "canvas", "embed", "frame", "iframe", "image", "img", "link", "object",
                 "picture", "source", "svg", "track", "video"}
ACTIVE_SOURCE = re.compile(r"""
    \b(?:fetch|XMLHttpRequest|WebSocket|EventSource|WebTransport|RTCPeerConnection|sendBeacon|importScripts|
          import|SharedWorker|Worker|Image|createImageBitmap|createObjectURL)\s*\(
    | \bserviceWorker\b|\bdata:(?:[a-z0-9.+-]+/|;base64,)|\b(?:blob|javascript):|@(?:import|font-face)\b|\burl\s*\(
    | \b(?:createElement(?:NS)?|element)\s*\(\s*['"](?:img|image|svg|canvas|iframe|object|embed|script|link)['"]
""", re.I | re.X)
LITERAL_URL = re.compile(r"""(?:[a-z][a-z0-9+.-]*:|(?<![a-z0-9_./+-]))//[^\s'"<>`]+""", re.I)


class ResourceCheck(HTMLParser):
    def handle_starttag(self, tag, attrs):
        require(tag not in RESOURCE_TAGS, SCAN_ERROR)
        for name, value in attrs:
            require(name not in {"src", "srcdoc", "srcset", "action", "formaction", "poster", "ping",
                                 "background", "style"} and not name.startswith("on"), SCAN_ERROR)
            if name == "href":
                require(value and (value.startswith("#") or value in PUBLIC_URLS), SCAN_ERROR)
            if tag == "meta" and name == "http-equiv":
                require(value and value.lower() == "content-security-policy", SCAN_ERROR)


def scan_html(raw):
    text = unescape(raw.decode("utf-8"))
    require(not SENSITIVE.search(text) and not ACTIVE_SOURCE.search(text), SCAN_ERROR)
    require(all(match[0] in PUBLIC_URLS for match in LITERAL_URL.finditer(text)), SCAN_ERROR)
    parser = ResourceCheck()
    parser.feed(text)
    parser.close()


def render(root):
    raw = reviewed_file(root / "content.json", CONTENT_SHA256)
    template = reviewed_file(root / "reader.html.in", TEMPLATE_SHA256)
    data = json.loads(raw, object_pairs_hook=unique_keys)
    validate(data)

    require(template.count(DATA_SLOT) == 1 and template.count(CSP_SLOT) == 1, "Unexpected template slots.")
    scripts = re.findall(r"<script>(.*?)</script>", template, re.S)
    styles = re.findall(r"<style>(.*?)</style>", template, re.S)
    require(len(scripts) == len(styles) == 1, "Expected one local reader script and style.")
    policy = ("default-src 'none'; base-uri 'none'; form-action 'none'; connect-src 'none'; "
              f"script-src {csp_hash(scripts[0])}; style-src {csp_hash(styles[0])}")
    payload = json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    # Keep the JSON inert even inside an HTML raw-text element.
    payload = payload.replace("&", r"\u0026").replace("<", r"\u003c").replace(">", r"\u003e")
    document = template.replace(CSP_SLOT, policy).replace(DATA_SLOT, payload).encode("utf-8")
    scan_html(document)
    return document


def check_metadata(path):
    message = "Unexpected filesystem metadata on the audience export."
    if sys.platform == "darwin":
        # Darwin's Python lacks os.listxattr. Ask the OS for names and sizes
        # only, never for attribute contents. macOS stamps this protected,
        # fixed-size provenance attribute onto files created by apps.
        libc = ctypes.CDLL(None)
        name = os.fsencode(path)
        nofollow = 1  # XATTR_NOFOLLOW on Darwin
        size = libc.listxattr(name, None, 0, nofollow)
        if size:
            allowed = b"com.apple.provenance"
            require(size == len(allowed) + 1, message)
            names = ctypes.create_string_buffer(size)
            require(libc.listxattr(name, names, size, nofollow) == size
                    and names.raw == allowed + b"\0"
                    and libc.getxattr(name, allowed, None, 0, 0, nofollow) == 11, message)
    elif hasattr(os, "listxattr"):
        require(not os.listxattr(path, follow_symlinks=False), message)
    else:
        raise ExportError("Export metadata verification requires macOS or Linux.")


def check_tree(folder):
    require(folder.is_dir() and not folder.is_symlink(), "Expected a plain audience export directory.")
    check_metadata(folder)
    for entry in folder.iterdir():
        require(entry.name == "index.html" and not entry.is_symlink() and entry.is_file(),
                "Unexpected file, folder or link in the audience export.")
        check_metadata(entry)


def export(root, expected, check=False):
    folder = root / "export"
    if not check:
        folder.mkdir(exist_ok=True)
    check_tree(folder)
    index = folder / "index.html"
    if index.is_file() and index.read_bytes() == expected:
        return
    require(not check, "Export does not match the reviewed build.")
    # Atomic replace, with no intermediate file (or private metadata) inside the export tree.
    publish_bytes(index, expected, root, replace=True)
    check_tree(folder)


def publish_bytes(target, data, staging_directory, *, replace=False):
    # Stage and close the complete bytes before exposing the requested file.
    # A hard link publishes new ZIPs atomically without clobbering an existing file.
    tmp = None
    try:
        with tempfile.NamedTemporaryFile(dir=staging_directory, prefix=".audience-", suffix=".part",
                                         delete=False) as pending:
            tmp = Path(pending.name)
            pending.write(data)
            pending.flush()
            os.fchmod(pending.fileno(), 0o644)
        check_metadata(tmp)
        if replace:
            tmp.replace(target)
        else:
            os.link(tmp, target)
    finally:
        if tmp is not None:
            tmp.unlink(missing_ok=True)


def archive_bytes(expected):
    # An exact archive also rules out hidden entries, custom header/comment fields
    # and trailing data, all of which a list of visible ZIP filenames would miss.
    result = io.BytesIO()
    with zipfile.ZipFile(result, "w") as archive:
        member = zipfile.ZipInfo("index.html", date_time=(1980, 1, 1, 0, 0, 0))
        member.create_system = 3
        member.external_attr = 0o100644 << 16
        archive.writestr(member, expected)
    return result.getvalue()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="check export bytes and the entire tree")
    mode.add_argument("--archive", type=Path, metavar="ZIP", help="create a new verified public ZIP")
    mode.add_argument("--check-archive", type=Path, metavar="ZIP", help="verify exact canonical ZIP")
    args = parser.parse_args()
    try:
        expected = render(ROOT)
        export(ROOT, expected, check=bool(args.check or args.archive or args.check_archive))
        if args.archive:
            require((ROOT / "export").resolve() not in args.archive.resolve().parents,
                    "Put the ZIP outside the audience export directory.")
            publish_bytes(args.archive, archive_bytes(expected), args.archive.parent)
        if args.check_archive:
            check_metadata(args.check_archive)
            require(args.check_archive.is_file() and not args.check_archive.is_symlink()
                    and args.check_archive.read_bytes() == archive_bytes(expected),
                    "Archive differs from the reviewed public ZIP.")
    except ExportError as exc:
        parser.exit(1, f"Audience export refused. {exc}\n")
    except (OSError, UnicodeError, ValueError, RecursionError):
        # Malformed input, names, paths and contents must never be printed.
        parser.exit(1, "Audience export refused. Check inputs and output access.\n")
    print("Verified audience export.")


if __name__ == "__main__":
    main()
