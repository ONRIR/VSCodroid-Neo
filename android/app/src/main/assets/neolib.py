#!/usr/bin/env python3
"""neolib: add C++ libraries from inside VSCodroid Neo.

Run it as:  python3 ~/.vscodroid/neolib.py <command>

  list                 the curated libraries, with download size
  add <name> [...]     download a curated library (pinned version, sha256 checked)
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
import tarfile
import tempfile
import urllib.request

HOME = os.path.expanduser("~")
LIBS = os.path.join(HOME, "libs")
META = ".neolib.json"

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
    return path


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
        out.extend("-D" + d for d in m.get("defines", []))
    return out


def cmd_list():
    print("%-14s %-12s %s" % ("NAME", "TYPE", "ABOUT"))
    for n in sorted(CATALOG):
        s = CATALOG[n]
        mark = "[installed] " if read_meta(n) else ""
        print("%-14s %-12s %s%s" % (n, "Header-only", mark, s["about"]))
    print("")
    print("Native libraries (Raylib, SFML, Boost...) are not offered yet: they need CMake")
    print("and a build check on Android first. Any GitHub repo: clone <url>.")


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
        for n in rest:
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
