#!/usr/bin/env python3
"""neolib: add C++ libraries from inside VSCodroid Neo.

Run it as:  python3 ~/.vscodroid/neolib.py <command>

  list                 the curated libraries, with download size
  add <name> [...]     download a curated library (header-only ones are pinned by sha256;
                       native ones come from the Termux package repository, checked against
                       its index and for the right CPU)
  clone <github-url>   git clone a GitHub repository into ~/libs (NOT verified)
  installed            what is in ~/libs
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
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import struct
import tarfile
import time
import tempfile
import urllib.request

HOME = os.path.expanduser("~")
LIBS = os.path.join(HOME, "libs")
META = ".neolib.json"
CACHE = os.path.join(HOME, ".cache", "neolib")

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
}


def die(msg, code=1):
    print("neolib: " + msg, file=sys.stderr)
    sys.exit(code)


def fetch(url, expected):
    """Download url to a temp file and return its path, only if sha256 matches."""
    cached = os.path.join(CACHE, expected)
    if os.path.isfile(cached) and sha256_of(cached) == expected:
        fd, path = tempfile.mkstemp(prefix="neolib-")
        os.close(fd)
        shutil.copyfile(cached, path)
        print("  ok %s (from cache)" % url.rsplit("/", 1)[-1])
        return path
    req = urllib.request.Request(url, headers={"User-Agent": "vscodroid-neolib"})
    h = hashlib.sha256()
    fd, path = tempfile.mkstemp(prefix="neolib-")
    size = 0
    try:
        with os.fdopen(fd, "wb") as out, urllib.request.urlopen(req, timeout=60) as r:
            while True:
                chunk = r.read(65536)
                if not chunk:
                    break
                h.update(chunk)
                out.write(chunk)
                size += len(chunk)
    except Exception as e:
        os.unlink(path)
        die("download failed: %s (%s)" % (url, e))
    if h.hexdigest() != expected:
        os.unlink(path)
        die("checksum mismatch for %s\n  expected %s\n  got      %s\nNothing was installed." % (url, expected, h.hexdigest()))
    print("  ok %s (%.1f MB)" % (url.rsplit("/", 1)[-1], size / 1e6))
    try:
        os.makedirs(CACHE, exist_ok=True)
        shutil.copyfile(path, cached)
    except OSError:
        pass
    return path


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


def install(name):
    if name not in CATALOG:
        die("unknown library '%s'. Run: list" % name)
    spec = CATALOG[name]
    dest = os.path.join(LIBS, name)
    tmpdest = dest + ".part"
    shutil.rmtree(tmpdest, ignore_errors=True)
    inc = os.path.join(tmpdest, "include")
    os.makedirs(inc)
    print("Adding %s" % name)
    if spec["kind"] == "files":
        for url, rel, sha in spec["files"]:
            p = fetch(url, sha)
            target = os.path.join(inc, rel)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            shutil.move(p, target)
    else:
        p = fetch(spec["url"], spec["sha256"])
        try:
            with tarfile.open(p, "r:gz") as tf:
                first = tf.getnames()[0].split("/")[0]
                sub = spec["subdir"]
                prefix = first + "/" + (sub + "/" if sub else "")
                count = 0
                for m, rel in safe_members(tf, prefix):
                    if not m.isfile():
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
    shutil.rmtree(dest, ignore_errors=True)
    os.rename(tmpdest, dest)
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


def install_native(name, pk, repo):
    spec = NATIVE[name]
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
        deb = fetch(repo + "/" + meta["Filename"], sha)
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
    meta = {"name": name, "include": "include", "libdir": "lib", "libs": libnames, "defines": [],
            "verified": "index-sha256", "about": spec["about"]}
    with open(os.path.join(tmpdest, META), "w") as f:
        json.dump(meta, f)
    shutil.rmtree(dest, ignore_errors=True)
    os.rename(tmpdest, dest)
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
    return sorted(n for n in os.listdir(LIBS) if os.path.isdir(os.path.join(LIBS, n)) and not n.endswith(".part"))


def flags_for(names):
    out = []
    for n in names:
        m = read_meta(n)
        if not m:
            continue
        out.append("-I" + os.path.join(LIBS, n, m["include"]))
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


def cmd_clone(args):
    if not args:
        die("usage: clone https://github.com/owner/repo [name]")
    url = args[0]
    m = re.fullmatch(r"https://github\.com/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)(\.git)?/?", url)
    if not m:
        die("only plain https://github.com/owner/repo links are accepted")
    name = args[1] if len(args) > 1 else m.group(2)
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", name) or name.startswith("."):
        die("bad name '%s'" % name)
    dest = os.path.join(LIBS, name)
    if os.path.exists(dest):
        die("%s already exists. Use: remove %s" % (dest, name))
    os.makedirs(LIBS, exist_ok=True)
    print("Cloning %s (shallow, NOT checked against any hash)" % url)
    rc = subprocess.call(["git", "clone", "--depth", "1", url, dest])
    if rc != 0:
        shutil.rmtree(dest, ignore_errors=True)
        die("git clone failed")
    inc = "include" if os.path.isdir(os.path.join(dest, "include")) else "."
    with open(os.path.join(dest, META), "w") as f:
        json.dump({"name": name, "include": inc, "defines": [], "verified": False,
                   "about": "cloned from " + url}, f)
    print("  in %s, include dir: %s" % (dest, inc))
    print("  Read its README: some libraries need to be compiled or need CMake.")


def cmd_installed():
    names = installed_names()
    if not names:
        print("nothing in %s yet" % LIBS)
    for n in names:
        m = read_meta(n)
        print("%-18s %s" % (n, "verified" if m and m.get("verified") else "cloned, not verified"))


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
    shutil.rmtree(dest)
    print("removed " + dest)


def main():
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
    elif c == "clone":
        cmd_clone(rest)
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
