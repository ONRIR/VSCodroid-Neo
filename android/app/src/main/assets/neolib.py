#!/usr/bin/env python3
"""neolib: add C++ libraries from inside VSCodroid Neo.

Run it as:  python3 ~/.vscodroid/neolib.py <command>

  list                 the curated libraries, with download size
  add-termux <pkg>     install one Termux package found by its header (name must be in the live index)
  add <name> [...]     download a curated library (header-only ones are pinned by sha256;
                       native ones come from the Termux package repository, checked against
                       its index and for the right CPU)
  clone <github-url> [name] [--tag v1.2.3]   git clone a GitHub repository into ~/libs (NOT verified)
  get <github-url> [name] --tag v1.2.3 | --commit <sha>
                       one GitHub version as a source archive (small, no history). Records the
                       commit and the archive sha256 in ~/libs/neo-libraries.lock
  restore              install what neo-libraries.lock lists and is missing
  installed            what is in ~/libs
  status               the same and more as one JSON document (used by the C++ Libraries screen)
  flags [name ...]     compiler flags for the installed libraries (all if no name)
  init                 write compile_flags.txt here, so clangd finds the headers
  init --cmake         also write a CMakeLists.txt here (kept if one exists), for cmake -G Ninja
  remove <name>        delete a library from ~/libs

Example:
  python3 ~/.vscodroid/neolib.py add nlohmann-json
  clang++ -std=c++17 main.cpp $(python3 ~/.vscodroid/neolib.py flags) -o main

Standard library only. Every curated download is pinned to one version and a
sha256 written below; a file that does not match is refused and not kept.
"""
import contextlib
import errno
import fcntl
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import struct
import tarfile
import time
import tempfile
import urllib.error
import urllib.request

HOME = os.path.expanduser("~")
LIBS = os.path.join(HOME, "libs")
META = ".neolib.json"
CACHE = os.path.join(HOME, ".cache", "neolib")
LOCKFILE = os.path.join(LIBS, "neo-libraries.lock")
MAX_UNPACKED = 600 * 1024 * 1024

# kind "files": single files copied to include/<dest>.
# kind "tar":   a source archive, only <subdir> is kept as include/.
CATALOG = {
    "nlohmann-json": {
        "about": "JSON for C++ (nlohmann/json 3.12.0, MIT)",
        "kind": "files",
        "files": [
            ("https://github.com/nlohmann/json/releases/download/v3.12.0/json.hpp",
             "nlohmann/json.hpp",
             "aaf127c04cb31c406e5b04a63f1ae89369fccde6d8fa7cdda1ed4f32dfc5de63"),
            ("https://github.com/nlohmann/json/releases/download/v3.12.0/json_fwd.hpp",
             "nlohmann/json_fwd.hpp",
             "fb6aa70cbece087f37ab4685c182b287c53be54f785f981b9db9d30d2d028b37"),
        ],
        "defines": [],
        "use": '#include <nlohmann/json.hpp>',
    },
    "cpp-httplib": {
        "about": "HTTP client and server, single header (yhirose/cpp-httplib 0.68.0, MIT). Plain http; https needs OpenSSL, not included",
        "kind": "files",
        "files": [
            ("https://raw.githubusercontent.com/yhirose/cpp-httplib/v0.68.0/httplib.h",
             "httplib.h",
             "44490f586c56e600942cfa5ac0db1f2ab3debb428557f06b9d550bc8003afc20"),
        ],
        "defines": [],
        "use": '#include <httplib.h>',
    },
    "cli11": {
        "about": "Command line parser (CLIUtils/CLI11 2.7.2, BSD-3)",
        "kind": "files",
        "files": [
            ("https://github.com/CLIUtils/CLI11/releases/download/v2.7.2/CLI11.hpp",
             "CLI/CLI.hpp",
             "ffa9a30da295c5858fb5f91f9f45771bab09471d7010a34c7c68c857a330dd76"),
        ],
        "defines": [],
        "use": '#include <CLI/CLI.hpp>',
    },
    "cxxopts": {
        "about": "Command line options (jarro2783/cxxopts 3.3.1, MIT)",
        "kind": "files",
        "files": [
            ("https://raw.githubusercontent.com/jarro2783/cxxopts/v3.3.1/include/cxxopts.hpp",
             "cxxopts.hpp",
             "80c35bb692f44a4cae5fc47f3a2dbe7138fa268f26340f5ab556d8fd07edbb6d"),
        ],
        "defines": [],
        "use": '#include <cxxopts.hpp>',
    },
    "argparse": {
        "about": "Argument parser like Python's (p-ranav/argparse 3.2, MIT). Needs -std=c++17",
        "kind": "files",
        "files": [
            ("https://raw.githubusercontent.com/p-ranav/argparse/v3.2/include/argparse/argparse.hpp",
             "argparse/argparse.hpp",
             "1aed230e73c21fd8adda36b84199b4e2f7ba434bdc5492a5d3052bcc1bd5aee7"),
        ],
        "defines": [],
        "use": '#include <argparse/argparse.hpp>',
    },
    "fmt": {
        "about": "Formatting library, header-only mode (fmtlib/fmt 12.2.1, MIT)",
        "kind": "tar",
        "url": "https://github.com/fmtlib/fmt/archive/refs/tags/12.2.1.tar.gz",
        "sha256": "449374d74f31b67796dece454d59b93e6f1538efcce0e9ac78000c98142c139e",
        "subdir": "include",
        "defines": ["FMT_HEADER_ONLY=1"],
        "use": '#include <fmt/core.h>',
    },
    "spdlog": {
        "about": "Fast logging, header-only mode (gabime/spdlog 1.17.0, MIT)",
        "kind": "tar",
        "url": "https://github.com/gabime/spdlog/archive/refs/tags/v1.17.0.tar.gz",
        "sha256": "d8862955c6d74e5846b3f580b1605d2428b11d97a410d86e2fb13e857cd3a744",
        "subdir": "include",
        "defines": [],
        "use": '#include <spdlog/spdlog.h>',
    },
    "doctest": {
        "about": "Unit testing, single header (doctest/doctest 2.5.3, MIT)",
        "kind": "files",
        "files": [
            ("https://raw.githubusercontent.com/doctest/doctest/v2.5.3/doctest/doctest.h",
             "doctest/doctest.h",
             "cfd518a3ef90f67e1f3ba514df23fb3627437de1a2feeba78cf5062a40021421"),
        ],
        "defines": [],
        "use": '#include <doctest/doctest.h>',
    },
    "glm": {
        "about": "Math for graphics: vectors and matrices, header-only (g-truc/glm 1.0.3, MIT / Happy Bunny)",
        "kind": "tar",
        "url": "https://github.com/g-truc/glm/archive/refs/tags/1.0.3.tar.gz",
        "sha256": "6775e47231a446fd086d660ecc18bcd076531cfedd912fbd66e576b118607001",
        "subdir": "",
        "keep": "glm/",
        "defines": [],
        "use": '#include <glm/glm.hpp>',
    },
}


def die(msg, code=1):
    print("neolib: " + msg, file=sys.stderr)
    sys.exit(code)


PROGRESS = bool(os.environ.get("NEOLIB_PROGRESS"))


def progress(url, got, total):
    """One machine-readable line for a screen that shows a progress bar (NEOLIB_PROGRESS=1)."""
    print("@@progress\t%s\t%d\t%d" % (url.rsplit("/", 1)[-1][:60], got, total), flush=True)


def free_bytes(path):
    while path and not os.path.exists(path):
        path = os.path.dirname(path)
    return shutil.disk_usage(path or "/").free


def need_space(path, nbytes, what):
    if free_bytes(path) < nbytes:
        die("not enough free storage for %s: about %d MB needed, %d MB free. Nothing was changed."
            % (what, nbytes // 1048576 + 1, free_bytes(path) // 1048576))


def sweep_stale_parts():
    """A download killed without warning (the system ending the app) cannot clean up after itself.
    Its .part file is removed once it is an hour old, so a download that is still running is safe."""
    try:
        for n in os.listdir(CACHE):
            p = os.path.join(CACHE, n)
            if n.startswith(".part-") and time.time() - os.path.getmtime(p) > 3600:
                os.unlink(p)
    except OSError:
        pass


def cache_valid(expected):
    """The cache file for this sha256 if it is intact. A damaged one is deleted."""
    cached = os.path.join(CACHE, expected)
    if not os.path.isfile(cached):
        return None
    if sha256_of(cached) == expected:
        return cached
    print("  cache entry %s was damaged, downloading again" % expected[:12])
    try:
        os.unlink(cached)
    except OSError:
        pass
    return None


def fetch(url, expected=None):
    """Download url to a temp file and return (path, sha256).

    With `expected`, the file is kept only if its sha256 matches; a good cache entry is used without
    any download and is never replaced. Without it (a GitHub source archive) the sha256 is whatever
    arrives, and the caller records it. Everything is written to a .part file first and moved into
    place only when complete and verified, so a cancel or lost connection leaves nothing behind."""
    if expected:
        cached = cache_valid(expected)
        if cached:
            need_space(tempfile.gettempdir(), os.path.getsize(cached) + 8 * 1048576, "a copy of the cached file")
            fd, path = tempfile.mkstemp(prefix="neolib-")
            os.close(fd)
            shutil.copyfile(cached, path)
            print("  ok %s (from cache)" % url.rsplit("/", 1)[-1])
            return path, expected
    os.makedirs(CACHE, exist_ok=True)
    sweep_stale_parts()
    req = urllib.request.Request(url, headers={"User-Agent": "vscodroid-neolib"})
    h = hashlib.sha256()
    fd, part = tempfile.mkstemp(prefix=".part-", dir=CACHE)
    size = 0
    try:
        with os.fdopen(fd, "wb") as out, urllib.request.urlopen(req, timeout=60) as r:
            try:
                total = int(r.headers.get("Content-Length") or 0)
            except ValueError:
                total = 0
            if total:
                need_space(CACHE, total * 3 + 16 * 1048576, "downloading " + url.rsplit("/", 1)[-1])
            last = 0.0
            while True:
                chunk = r.read(65536)
                if not chunk:
                    break
                h.update(chunk)
                out.write(chunk)
                size += len(chunk)
                if PROGRESS and time.time() - last > 0.25:
                    last = time.time()
                    progress(url, size, total)
            if PROGRESS:
                progress(url, size, total)
            if total and size != total:
                raise IOError("connection closed early (%d of %d bytes)" % (size, total))
        digest = h.hexdigest()
        if expected and digest != expected:
            die("checksum mismatch for %s\n  expected %s\n  got      %s\nNothing was installed."
                % (url, expected, digest))
        print("  ok %s (%.1f MB)" % (url.rsplit("/", 1)[-1], size / 1e6))
        cached = os.path.join(CACHE, digest)
        if cache_valid(digest) is None:
            os.replace(part, cached)
            part = None
        fd2, path = tempfile.mkstemp(prefix="neolib-")
        os.close(fd2)
        shutil.copyfile(cached if part is None else part, path)
        return path, digest
    except OSError as e:
        if e.errno == errno.ENOSPC:
            die("the phone ran out of storage while downloading. Nothing was installed.")
        die("download failed: %s (%s). Nothing was installed." % (url, e))
    except (urllib.error.URLError, IOError, ValueError) as e:
        die("download failed: %s (%s). Nothing was installed." % (url, e))
    finally:
        if part and os.path.exists(part):
            os.unlink(part)


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def safe_members(tf, strip_prefix):
    for m in tf.getmembers():
        name = m.name
        if not name.startswith(strip_prefix):
            continue
        rel = name[len(strip_prefix):]
        if rel.startswith("/") or ".." in rel.split("/"):
            continue
        if m.issym() or m.islnk() or m.isdev():
            continue
        yield m, rel


@contextlib.contextmanager
def lib_lock(name, wait=False):
    """One install at a time per library; different libraries run in parallel. The lock is released by
    the system when the process ends, however it ends, so it cannot get stuck. Leftovers of a cancelled
    install (.part) are removed on the way out."""
    os.makedirs(os.path.join(LIBS, ".locks"), exist_ok=True)
    fd = os.open(os.path.join(LIBS, ".locks", name + ".lock"), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
        except OSError:
            die("another neolib is already changing '%s'. Wait for it to finish." % name)
        try:
            yield
        finally:
            shutil.rmtree(os.path.join(LIBS, name + ".part"), ignore_errors=True)
    finally:
        os.close(fd)


def swap_in(tmpdest, dest):
    """Replace dest with tmpdest so that an interruption leaves either the old or the new library."""
    old = dest + ".old"
    shutil.rmtree(old, ignore_errors=True)
    had = os.path.isdir(dest)
    if had:
        os.rename(dest, old)
    try:
        os.rename(tmpdest, dest)
    except BaseException:
        if had:
            os.rename(old, dest)
        raise
    shutil.rmtree(old, ignore_errors=True)


def lock_update(name, entry):
    """Record (or with entry=None forget) a library in neo-libraries.lock, written atomically."""
    os.makedirs(os.path.join(LIBS, ".locks"), exist_ok=True)
    fd = os.open(os.path.join(LIBS, ".locks", "lockfile.lock"), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        data = lock_read()
        if entry is None:
            data["libs"].pop(name, None)
        else:
            data["libs"][name] = entry
        tmp = LOCKFILE + ".tmp%d" % os.getpid()
        with open(tmp, "w") as f:
            json.dump(data, f, indent=2, sort_keys=True)
            f.write("\n")
        os.replace(tmp, LOCKFILE)
    finally:
        os.close(fd)


def lock_read():
    try:
        with open(LOCKFILE) as f:
            d = json.load(f)
        if isinstance(d, dict) and isinstance(d.get("libs"), dict):
            return d
    except Exception:
        pass
    return {"version": 1, "libs": {}}


def install(name):
    if name not in CATALOG:
        die("unknown library '%s'. Run: list" % name)
    with lib_lock(name):
        _install(name)


def _install(name):
    spec = CATALOG[name]
    dest = os.path.join(LIBS, name)
    tmpdest = dest + ".part"
    shutil.rmtree(tmpdest, ignore_errors=True)
    inc = os.path.join(tmpdest, "include")
    os.makedirs(inc)
    print("Adding %s" % name)
    if spec["kind"] == "files":
        for url, rel, sha in spec["files"]:
            p, _d = fetch(url, sha)
            target = os.path.join(inc, rel)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            shutil.move(p, target)
    else:
        p, _d = fetch(spec["url"], spec["sha256"])
        try:
            with tarfile.open(p, "r:gz") as tf:
                first = tf.getnames()[0].split("/")[0]
                sub = spec["subdir"]
                prefix = first + "/" + (sub + "/" if sub else "")
                count = 0
                keep = spec.get("keep", "")
                for m, rel in safe_members(tf, prefix):
                    if not m.isfile() or not rel.startswith(keep):
                        continue
                    target = os.path.join(inc, rel)
                    os.makedirs(os.path.dirname(target), exist_ok=True)
                    with tf.extractfile(m) as src, open(target, "wb") as dst:
                        shutil.copyfileobj(src, dst)
                    count += 1
                if count == 0:
                    die("the archive held no headers; nothing installed")
        finally:
            os.unlink(p)
    meta = {"name": name, "include": "include", "defines": spec["defines"],
            "verified": True, "about": spec["about"]}
    with open(os.path.join(tmpdest, META), "w") as f:
        json.dump(meta, f)
    swap_in(tmpdest, dest)
    srcs = [{"url": u, "sha256": h} for u, _r, h in spec["files"]] if spec["kind"] == "files" \
        else [{"url": spec["url"], "sha256": spec["sha256"]}]
    lock_update(name, {"source": "catalog", "about": spec["about"], "files": srcs})
    print("  installed in %s" % dest)
    print("  use: " + spec["use"])


# ---- Native libraries (Termux package repository) ----------------------------------------------
# Built for Android on this CPU by the Termux project. The package list and each package's sha256
# come from the repository's index over https; the index's own signature is not checked here
# (the app's toolchains are checked against it when the release is built). Every file that
# is kept is tested to be a 64-bit ARM program or library. Packages the app already carries are
# not downloaded again.
TERMUX_REPOS = ["https://packages.termux.dev/apt/termux-main", "https://packages-cf.termux.dev/apt/termux-main"]
TERMUX_PREFIX = "data/data/com.termux/files/usr/"
PROVIDED = {"libc++", "zlib", "libbz2", "liblzma", "libiconv", "libandroid-support", "openssl",
            "libexpat", "libffi", "libsqlite", "libz", "libzstd", "ca-certificates"}
NATIVE = {
    "boost": {"pkg": "boost", "about": "Boost C++ libraries (headers and compiled parts), from Termux"},
    "eigen": {"pkg": "eigen", "about": "Eigen linear algebra, headers only, from Termux"},
    "libpng": {"pkg": "libpng", "about": "PNG images, from Termux. Link: -lpng16"},
    "libjpeg-turbo": {"pkg": "libjpeg-turbo", "about": "JPEG images, from Termux. Link: -ljpeg"},
    "freetype": {"pkg": "freetype", "about": "Font rendering (brings brotli and libpng), from Termux. Link: -lfreetype"},
    "libsodium": {"pkg": "libsodium", "about": "Crypto library, from Termux. Link: -lsodium"},
}


def termux_index():
    os.makedirs(CACHE, exist_ok=True)
    path = os.path.join(CACHE, "termux-Packages")
    if os.path.isfile(path) and time.time() - os.path.getmtime(path) < 3600:
        return open(path, encoding="utf-8", errors="ignore").read(), TERMUX_REPOS[0]
    last = None
    for repo in TERMUX_REPOS:
        try:
            req = urllib.request.Request(repo + "/dists/stable/main/binary-aarch64/Packages",
                                         headers={"User-Agent": "vscodroid-neolib"})
            with urllib.request.urlopen(req, timeout=60) as r:
                data = r.read().decode("utf-8", "ignore")
            with open(path, "w", encoding="utf-8") as f:
                f.write(data)
            return data, repo
        except Exception as e:
            last = e
    die("could not read the Termux package index (%s)" % last)


def parse_index(text):
    pk = {}
    for block in text.split("\n\n"):
        d = {}
        for line in block.split("\n"):
            if ": " in line and not line.startswith(" "):
                k, v = line.split(": ", 1)
                d[k] = v
        if "Package" in d:
            pk.setdefault(d["Package"], d)
    return pk


def resolve_native(pk, name, seen=None):
    seen = [] if seen is None else seen
    if name in seen or name in PROVIDED:
        return seen
    if name not in pk:
        die("package '%s' is not in the Termux index" % name)
    for dep in pk[name].get("Depends", "").split(","):
        dep = dep.split("|")[0].strip().split(" ")[0]
        if dep:
            resolve_native(pk, dep, seen)
    seen.append(name)
    return seen


def ar_member(path, wanted_prefix):
    """The bytes of the first member of a .deb (an ar archive) whose name starts with wanted_prefix."""
    with open(path, "rb") as f:
        if f.read(8) != b"!<arch>\n":
            die("%s is not a .deb" % path)
        while True:
            hdr = f.read(60)
            if len(hdr) < 60:
                return None, None
            name = hdr[:16].decode().strip().rstrip("/")
            size = int(hdr[48:58].decode().strip())
            if name.startswith(wanted_prefix):
                return name, f.read(size)
            f.seek(size + (size & 1), 1)


def elf_check(data):
    """Returns (ok, note). ok is False when this is not a 64-bit ARM program or library for Android."""
    if data[:4] != b"\x7fELF":
        return True, ""
    if data[4] != 2 or data[5] != 1:
        return False, "not 64-bit little endian"
    machine = struct.unpack_from("<H", data, 18)[0]
    if machine != 183:
        return False, "built for another CPU (machine %d), not 64-bit ARM" % machine
    phoff = struct.unpack_from("<Q", data, 32)[0]
    phentsize, phnum = struct.unpack_from("<HH", data, 54)
    align = None
    for i in range(phnum):
        ptype, _fl, off, _va, _pa, fsz, _msz, al = struct.unpack_from("<IIQQQQQQ", data, phoff + i * phentsize)
        if ptype == 3:
            interp = data[off:off + fsz].split(b"\0")[0].decode("latin1")
            if "android" not in interp and "linker" not in interp:
                return False, "needs the program loader %s, which Android does not have" % interp
        if ptype == 1:
            align = al if align is None else min(align, al)
    note = ""
    if align is not None and align < 16384:
        note = "4 KB aligned: fine on phones with 4 KB pages, will not load on 16 KB page phones"
    return True, note


PKG_RE = re.compile(r"^[a-z0-9][a-z0-9+.-]{0,60}$")
EXTRA_INCLUDE_RE = re.compile(r"^(eigen3|opencv4|[a-z][a-z0-9]*-[0-9]+(\.[0-9]+)*)$")


def dynamic_spec(pkg, pk):
    """A package picked from the header table. It must be in the live Termux index, nothing else is accepted."""
    if not PKG_RE.match(pkg or ""):
        die("'%s' is not a valid Termux package name" % pkg)
    if pkg not in pk:
        die("package '%s' is not in the Termux index" % pkg)
    if pkg in NATIVE or pkg in CATALOG:
        die("'%s' is already one of the listed libraries; add it by that name" % pkg)
    return {"pkg": pkg, "about": "%s, from Termux (found by its header)" % pkg}


def install_native(name, pk, repo, spec=None):
    with lib_lock(name):
        _install_native(name, pk, repo, spec)


def _install_native(name, pk, repo, spec=None):
    spec = spec or NATIVE[name]
    order = resolve_native(pk, spec["pkg"])
    dest = os.path.join(LIBS, name)
    tmpdest = dest + ".part"
    shutil.rmtree(tmpdest, ignore_errors=True)
    os.makedirs(os.path.join(tmpdest, "include"))
    os.makedirs(os.path.join(tmpdest, "lib"))
    print("Adding %s (packages: %s)" % (name, ", ".join(order)))
    notes = set()
    sonames = set()
    for pkg in order:
        meta = pk[pkg]
        sha = meta.get("SHA256", "")
        if not sha:
            die("the index lists no checksum for %s" % pkg)
        deb, _d = fetch(repo + "/" + meta["Filename"], sha)
        try:
            _n, blob = ar_member(deb, "data.tar")
            if blob is None:
                die("%s has no data archive" % pkg)
            fd, tpath = tempfile.mkstemp(prefix="neolib-tar-")
            with os.fdopen(fd, "wb") as t:
                t.write(blob)
            try:
                with tarfile.open(tpath, "r:*") as tf:
                    extract_native(tf, tmpdest, notes, sonames)
            finally:
                os.unlink(tpath)
        finally:
            os.unlink(deb)
    got = sorted(os.listdir(os.path.join(tmpdest, "include")))
    if not got and not sonames:
        die("%s held no headers or libraries; nothing installed" % name)
    libnames = sorted(re.sub(r"^lib(.*?)\.so.*$", r"\1", n) for n in sonames if n.startswith("lib") and ".so" in n)
    libnames = sorted(set(libnames))
    extra = [d for d in got if EXTRA_INCLUDE_RE.match(d) and os.path.isdir(os.path.join(tmpdest, "include", d))]
    meta = {"name": name, "include": "include", "libdir": "lib", "libs": libnames, "defines": [],
            "extra_include": extra,
            "verified": "index-sha256", "about": spec["about"]}
    with open(os.path.join(tmpdest, META), "w") as f:
        json.dump(meta, f)
    swap_in(tmpdest, dest)
    lock_update(name, {"source": "termux", "repo": repo, "about": spec["about"], "pkg": spec["pkg"],
                       "packages": {p: {"version": pk[p].get("Version", ""), "sha256": pk[p].get("SHA256", ""),
                                        "filename": pk[p].get("Filename", "")} for p in order}})
    print("  installed in %s" % dest)
    if libnames:
        shown = " ".join("-l" + n for n in libnames[:10]) + (" ... (%d in all, see: ls %s/lib)" % (len(libnames), dest) if len(libnames) > 10 else "")
        print("  link with: " + shown + "   (flags adds -L and -rpath)")
    for n in sorted(notes):
        print("  note: " + n)


def extract_native(tf, root, notes, sonames):
    members = {m.name: m for m in tf.getmembers()}
    for m in members.values():
        name = m.name.lstrip("./")
        if not name.startswith(TERMUX_PREFIX):
            continue
        rel = name[len(TERMUX_PREFIX):]
        if not (rel.startswith("include/") or rel.startswith("lib/")):
            continue
        if rel.startswith("lib/") and not (".so" in rel.rsplit("/", 1)[-1] or rel.endswith(".a")):
            continue
        if rel.startswith("lib/") and rel.count("/") > 1:
            continue
        if ".." in rel.split("/") or rel.startswith("/"):
            continue
        src = m
        hops = 0
        while src.issym() and hops < 5:
            tgt = os.path.normpath(os.path.join(os.path.dirname(src.name.lstrip("./")), src.linkname))
            nxt = members.get("./" + tgt) or members.get(tgt)
            if nxt is None:
                break
            src = nxt
            hops += 1
        if not src.isfile():
            continue
        data = tf.extractfile(src).read()
        if rel.startswith("lib/"):
            ok, note = elf_check(data)
            if not ok:
                die("%s is not usable here: %s. Nothing installed." % (rel, note))
            if note:
                notes.add(note)
            sonames.add(rel.rsplit("/", 1)[-1])
        target = os.path.join(root, rel)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, "wb") as out:
            out.write(data)
        if rel.startswith("lib/"):
            os.chmod(target, 0o755)


def read_meta(name):
    try:
        with open(os.path.join(LIBS, name, META)) as f:
            return json.load(f)
    except Exception:
        return None


def installed_names():
    if not os.path.isdir(LIBS):
        return []
    return sorted(n for n in os.listdir(LIBS) if os.path.isdir(os.path.join(LIBS, n)) and not n.endswith((".part", ".old")) and not n.startswith("."))


def flags_for(names):
    out = []
    for n in names:
        m = read_meta(n)
        if not m:
            continue
        out.append("-I" + os.path.join(LIBS, n, m["include"]))
        for x in m.get("extra_include", []):
            if re.fullmatch(r"[A-Za-z0-9_.+-]+", str(x)):
                out.append("-I" + os.path.join(LIBS, n, m["include"], x))
        if m.get("libdir") and m.get("libs"):
            d = os.path.join(LIBS, n, m["libdir"])
            out.append("-L" + d)
            out.append("-Wl,-rpath," + d)
        out.extend("-D" + d for d in m.get("defines", []))
    return out


def cmd_list():
    print("%-14s %-12s %s" % ("NAME", "TYPE", "ABOUT"))
    for n in sorted(CATALOG):
        s = CATALOG[n]
        mark = "[installed] " if read_meta(n) else ""
        print("%-14s %-12s %s%s" % (n, "Header-only", mark, s["about"]))
    for n in sorted(NATIVE):
        mark = "[installed] " if read_meta(n) else ""
        print("%-14s %-12s %s%s" % (n, "Native", mark, NATIVE[n]["about"]))
    print("")
    print("Native ones are Android builds from the Termux repository, checked for 64-bit ARM.")
    print("Raylib, SFML and SDL are not in that repository. Any GitHub repo: clone <url>.")


GH_URL = r"https://github\.com/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)(\.git)?/?"


def parse_github(url):
    m = re.fullmatch(GH_URL, url)
    if not m:
        die("only plain https://github.com/owner/repo links are accepted")
    return m.group(1), m.group(2)


def take_opt(args, flag):
    if flag not in args:
        return None, args
    i = args.index(flag)
    if i + 1 >= len(args) or args[i + 1].startswith("-"):
        die("%s needs a value" % flag)
    return args[i + 1], args[:i] + args[i + 2:]


def check_name(name):
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", name) or name.startswith(".") or name.endswith((".part", ".old")):
        die("bad name '%s'" % name)


def tag_to_commit(url, tag):
    """The commit a tag points at, asked of GitHub with git (no API limits). Annotated tags are peeled."""
    try:
        out = subprocess.check_output(["git", "ls-remote", url, "refs/tags/" + tag, "refs/tags/" + tag + "^{}"],
                                      text=True, timeout=60, stderr=subprocess.DEVNULL)
    except Exception:
        die("could not ask GitHub about tag '%s' (no network, or the repository does not exist)" % tag)
    found = {}
    for line in out.splitlines():
        sha, _, ref = line.partition("\t")
        found[ref] = sha
    sha = found.get("refs/tags/" + tag + "^{}") or found.get("refs/tags/" + tag)
    if not sha or not re.fullmatch(r"[0-9a-f]{40}", sha):
        die("'%s' is not a tag of %s" % (tag, url))
    return sha


def project_hint(dest, name):
    if os.path.isfile(os.path.join(dest, "CMakeLists.txt")):
        print("  It has a CMakeLists.txt. In your CMake project add:")
        print("    add_subdirectory(%s ${CMAKE_BINARY_DIR}/%s)" % (dest, name))
    else:
        print("  No CMakeLists.txt: probably header-only, 'neolib flags %s' gives the -I flag." % name)
    print("  Read its README: some libraries need to be compiled.")


def cmd_clone(args):
    ref, args = take_opt(args, "--tag")
    if ref and (not re.fullmatch(r"[A-Za-z0-9_./-]+", ref) or ref.startswith("-")):
        die("bad tag '%s'" % ref)
    if not args:
        die("usage: clone https://github.com/owner/repo [name] [--tag v1.2.3]")
    url = args[0]
    owner, repo = parse_github(url)
    name = args[1] if len(args) > 1 else repo
    check_name(name)
    with lib_lock(name):
        dest = os.path.join(LIBS, name)
        if os.path.exists(dest):
            die("%s already exists. Use: remove %s" % (dest, name))
        part = dest + ".part"
        shutil.rmtree(part, ignore_errors=True)
        need_space(LIBS if os.path.isdir(LIBS) else HOME, 300 * 1048576, "a clone")
        print("Cloning %s%s (shallow, NOT checked against any hash)" % (url, " at " + ref if ref else ""))
        cmd = ["git", "clone", "--depth", "1"] + (["--branch", ref] if ref else []) + [url, part]
        if subprocess.call(cmd) != 0:
            die("git clone failed" + (" (is '%s' a real tag or branch?)" % ref if ref else "") + ". Nothing was installed.")
        commit = ""
        try:
            commit = subprocess.check_output(["git", "-C", part, "rev-parse", "HEAD"], text=True).strip()
        except Exception:
            pass
        inc = "include" if os.path.isdir(os.path.join(part, "include")) else "."
        with open(os.path.join(part, META), "w") as f:
            json.dump({"name": name, "include": inc, "defines": [], "verified": False,
                       "commit": commit, "about": "cloned from " + url + (" at " + ref if ref else "")}, f)
        swap_in(part, dest)
        lock_update(name, {"source": "git-clone", "repo_url": url, "ref": ref or "", "commit": commit})
        print("  in %s, include dir: %s" % (dest, inc))
        if commit:
            print("  commit %s" % commit)
        project_hint(dest, name)


def cmd_get(args, expect_sha=None):
    """Download one GitHub version as a source archive (much smaller than a clone, no history)."""
    tag, args = take_opt(args, "--tag")
    commit, args = take_opt(args, "--commit")
    if bool(tag) == bool(commit):
        die("usage: get https://github.com/owner/repo [name] (--tag v1.2.3 | --commit <40-character sha>)")
    if not args:
        die("usage: get https://github.com/owner/repo [name] (--tag v1.2.3 | --commit <40-character sha>)")
    url = args[0]
    owner, repo = parse_github(url)
    name = args[1] if len(args) > 1 else repo
    check_name(name)
    if tag and (not re.fullmatch(r"[A-Za-z0-9_./-]+", tag) or tag.startswith("-")):
        die("bad tag '%s'" % tag)
    if commit and not re.fullmatch(r"[0-9a-f]{40}", commit):
        die("--commit needs the full 40-character commit id (lowercase)")
    with lib_lock(name):
        dest = os.path.join(LIBS, name)
        if os.path.exists(dest):
            die("%s already exists. Use: remove %s" % (dest, name))
        if tag:
            commit = tag_to_commit(url, tag)
            print("Tag %s is commit %s" % (tag, commit))
        archive = "https://codeload.github.com/%s/%s/tar.gz/%s" % (owner, repo, commit)
        p, digest = fetch(archive, expect_sha)
        part = dest + ".part"
        shutil.rmtree(part, ignore_errors=True)
        os.makedirs(part)
        try:
            with tarfile.open(p, "r:gz") as tf:
                names = tf.getnames()
                if not names:
                    die("the archive is empty; nothing installed")
                top = names[0].split("/")[0]
                said = (tf.pax_headers or {}).get("comment", "")
                if said != commit and not top.endswith(commit[:7]) and not top.endswith(commit):
                    die("the archive does not say it is commit %s (it says '%s'); nothing installed" % (commit[:12], said or top))
                if sum(m.size for m in tf.getmembers() if m.isfile()) > MAX_UNPACKED:
                    die("the archive unpacks to more than %d MB; refused" % (MAX_UNPACKED // 1048576))
                need_space(LIBS, sum(m.size for m in tf.getmembers() if m.isfile()) + 16 * 1048576, "unpacking")
                count = 0
                for m, rel in safe_members(tf, top + "/"):
                    if not m.isfile() or not rel:
                        continue
                    target = os.path.join(part, rel)
                    os.makedirs(os.path.dirname(target), exist_ok=True)
                    with tf.extractfile(m) as src, open(target, "wb") as dst:
                        shutil.copyfileobj(src, dst)
                    os.chmod(target, (m.mode & 0o777) | 0o600)
                    count += 1
                if count == 0:
                    die("the archive held no files; nothing installed")
        except (tarfile.TarError, EOFError) as e:
            die("the archive could not be read (%s); nothing installed" % e)
        except OSError as e:
            if e.errno == errno.ENOSPC:
                die("the phone ran out of storage while unpacking. Nothing was installed.")
            raise
        finally:
            os.unlink(p)
        inc = "include" if os.path.isdir(os.path.join(part, "include")) else "."
        with open(os.path.join(part, META), "w") as f:
            json.dump({"name": name, "include": inc, "defines": [], "verified": "archive-sha256",
                       "commit": commit, "archive_sha256": digest,
                       "about": "GitHub archive of " + url + " at " + (tag or commit[:12])}, f)
        swap_in(part, dest)
        lock_update(name, {"source": "github-archive", "repo_url": url, "version": tag or commit[:12],
                           "commit": commit, "archive_url": archive, "archive_sha256": digest})
        print("  installed in %s (%d files)" % (dest, count))
        print("  commit %s" % commit)
        print("  archive sha256 %s" % digest)
        project_hint(dest, name)


def cmd_restore():
    """Install what neo-libraries.lock lists and is not installed yet."""
    libs = lock_read()["libs"]
    if not libs:
        print("neo-libraries.lock is empty or missing; nothing to restore.")
        return
    index = None
    for name, e in sorted(libs.items()):
        if os.path.isdir(os.path.join(LIBS, name)):
            print("%s: already installed" % name)
            continue
        src = e.get("source")
        if src == "github-archive":
            cmd_get([e["repo_url"], name, "--commit", e["commit"]], expect_sha=e["archive_sha256"])
        elif src == "catalog" and name in CATALOG:
            install(name)
        elif src == "termux" and (name in NATIVE or e.get("pkg")):
            if index is None:
                text, repo = termux_index()
                index = (parse_index(text), repo)
            install_native(name, index[0], index[1], None if name in NATIVE else dynamic_spec(e.get("pkg"), index[0]))
            for pkg, info in e.get("packages", {}).items():
                now = index[0].get(pkg, {}).get("SHA256", "")
                if info.get("sha256") and now and now != info["sha256"]:
                    print("  note: %s is now a newer Termux build than the one in the lock" % pkg)
        elif src == "git-clone" and e.get("commit"):
            print("%s: was a plain clone; clone it again with: clone %s %s" % (name, e["repo_url"], name))
        else:
            print("%s: cannot restore (unknown source)" % name)


def dir_bytes(path):
    total = files = 0
    for root, _d, names in os.walk(path):
        for n in names:
            try:
                total += os.path.getsize(os.path.join(root, n))
                files += 1
            except OSError:
                pass
    return total, files


def cmd_status():
    """Everything a screen needs in one JSON document. Read-only."""
    lock = lock_read()["libs"]
    available = [{"name": n, "kind": "header-only", "about": CATALOG[n]["about"]} for n in sorted(CATALOG)]
    available += [{"name": n, "kind": "native", "about": NATIVE[n]["about"]} for n in sorted(NATIVE)]
    installed = []
    for n in installed_names():
        m = read_meta(n) or {}
        e = lock.get(n, {})
        installed.append({"name": n, "about": m.get("about", ""), "verified": m.get("verified", False),
                          "source": e.get("source", "unknown"), "version": e.get("version", ""),
                          "commit": m.get("commit") or e.get("commit", ""),
                          "archive_sha256": m.get("archive_sha256") or e.get("archive_sha256", ""),
                          "in_lock": n in lock})
    cache_bytes, cache_files = dir_bytes(CACHE) if os.path.isdir(CACHE) else (0, 0)
    base = LIBS if os.path.isdir(LIBS) else HOME
    print(json.dumps({"libs_dir": LIBS, "available": available, "installed": installed,
                      "lock": [{"name": n, **e} for n, e in sorted(lock.items())],
                      "cache": {"dir": CACHE, "bytes": cache_bytes, "files": cache_files},
                      "free_bytes": free_bytes(base)}))


def cmd_installed():
    names = installed_names()
    if not names:
        print("nothing in %s yet" % LIBS)
    for n in names:
        m = read_meta(n)
        v = m.get("verified") if m else None
        label = ("GitHub archive, sha256 recorded" if v == "archive-sha256" else
                 "verified" if v else "cloned, not verified")
        print("%-18s %s" % (n, label))


def cmd_init(args=()):
    flags = flags_for(installed_names())
    lines = ["-std=c++17"] + flags
    with open("compile_flags.txt", "w") as f:
        f.write("\n".join(lines) + "\n")
    print("wrote compile_flags.txt (%d lines). clangd reads it from this folder." % len(lines))
    if "--cmake" not in args:
        return
    if os.path.exists("CMakeLists.txt"):
        print("CMakeLists.txt already exists here, left alone.")
        return
    name = re.sub(r"[^A-Za-z0-9_]", "_", os.path.basename(os.getcwd())) or "app"
    incs = [x[2:] for x in flags if x.startswith("-I")]
    defs = [x[2:] for x in flags if x.startswith("-D")]
    out = ["cmake_minimum_required(VERSION 3.20)", "project(%s CXX)" % name,
           "set(CMAKE_CXX_STANDARD 17)", "set(CMAKE_CXX_STANDARD_REQUIRED ON)",
           "file(GLOB SOURCES CONFIGURE_DEPENDS *.cpp src/*.cpp)",
           "add_executable(%s ${SOURCES})" % name]
    if incs:
        out.append("target_include_directories(%s PRIVATE %s)" % (name, " ".join('"%s"' % i for i in incs)))
    if defs:
        out.append("target_compile_definitions(%s PRIVATE %s)" % (name, " ".join(defs)))
    ldirs = [x[2:] for x in flags if x.startswith("-L")]
    if ldirs:
        out.append("target_link_directories(%s PRIVATE %s)" % (name, " ".join('"%s"' % d for d in ldirs)))
        out.append("target_link_options(%s PRIVATE %s)" % (name, " ".join('"-Wl,-rpath,%s"' % d for d in ldirs)))
        out.append("# add the libraries you use, e.g. target_link_libraries(%s PRIVATE png16)" % name)
    with open("CMakeLists.txt", "w") as f:
        f.write("\n".join(out) + "\n")
    print("wrote CMakeLists.txt. Build:  cmake -S . -B build -G Ninja && cmake --build build")


def cmd_remove(args):
    if not args or not re.fullmatch(r"[A-Za-z0-9_.-]+", args[0]) or args[0].startswith("."):
        die("usage: remove <name>")
    dest = os.path.join(LIBS, args[0])
    if not os.path.isdir(dest):
        die("%s is not installed" % args[0])
    with lib_lock(args[0]):
        shutil.rmtree(dest)
        lock_update(args[0], None)
    print("removed " + dest)


def install_signal_handlers():
    # A cancel (Ctrl+C, closing the terminal, kill) must run the cleanup code, not skip it.
    for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(sig, lambda n, f: sys.exit(128 + n))


def main():
    install_signal_handlers()
    a = sys.argv[1:]
    if not a or a[0] in ("-h", "--help", "help"):
        print(__doc__)
        return
    c, rest = a[0], a[1:]
    if c == "list":
        cmd_list()
    elif c == "add":
        if not rest:
            die("usage: add <name> [...]")
        os.makedirs(LIBS, exist_ok=True)
        index = None
        for n in rest:
            if n in NATIVE:
                if index is None:
                    text, repo = termux_index()
                    index = (parse_index(text), repo)
                install_native(n, index[0], index[1])
            else:
                install(n)
    elif c == "add-termux":
        if len(rest) != 1:
            die("usage: add-termux <termux-package>")
        os.makedirs(LIBS, exist_ok=True)
        text, repo = termux_index()
        idx = parse_index(text)
        install_native(rest[0], idx, repo, dynamic_spec(rest[0], idx))
    elif c == "clone":
        cmd_clone(rest)
    elif c == "get":
        cmd_get(rest)
    elif c == "restore":
        cmd_restore()
    elif c == "status":
        cmd_status()
    elif c == "installed":
        cmd_installed()
    elif c == "flags":
        print(" ".join(flags_for(rest or installed_names())))
    elif c == "init":
        cmd_init(rest)
    elif c == "remove":
        cmd_remove(rest)
    else:
        die("unknown command '%s'. Run: --help" % c)


if __name__ == "__main__":
    main()
