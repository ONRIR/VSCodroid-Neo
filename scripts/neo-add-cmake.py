#!/usr/bin/env python3
"""VSCodroid Neo: put cmake, ctest and ninja into the C/C++ toolchain ZIP.

    neo-add-cmake.py <toolchain_cpp.zip> <termux-extracted-dir> <libandroid-spawn.so>

<termux-extracted-dir> holds one folder per Termux package, each unpacked as
<pkg>/data/data/com.termux/files/usr/... (what termux_extract_packages makes).
The upstream ZIP is rewritten in place: the new files are added and
toolchain_cpp.json lists them, so the installer owns, chmods and removes them
like the compiler's own files.

Three things are done to what Termux ships:
  * the one compiled-in shell path (/data/data/com.termux/files/usr/bin/sh) is
    replaced by /system/bin/sh, in place and null padded, in the programs that
    name it. cmake's Makefile generator and anything that runs a command line
    would otherwise fail with ENOENT;
  * cmake's own Help folder (13 MB, used only by `cmake --help-*`) is left out,
    and so are cpack and rhash, which nothing here uses;
  * libandroid-spawn.so is the 16 KB-aligned rebuild (Termux's is 4 KB aligned
    and does not load on a 16 KB device), passed in by the caller.
"""
import json, os, re, shutil, sys, zipfile

OLD = b"/data/data/com.termux/files/usr/bin/sh"
NEW = b"/system/bin/sh"

zip_path, ex, spawn = sys.argv[1], sys.argv[2], sys.argv[3]


def usr(pkg):
    return os.path.join(ex, pkg, "data/data/com.termux/files/usr")


def patch_shell(data):
    n = 0
    # The Makefile template: "SHELL = <path>" followed by a newline. Not a C string end, so the
    # padding goes in front of the path, where make skips it.
    tmpl = b"SHELL = " + OLD + b"\n"
    pad = len(OLD) - len(NEW)
    rep = b"SHELL =" + b" " * (pad + 1) + NEW + b"\n"
    assert len(rep) == len(tmpl)
    n += data.count(tmpl)
    data = data.replace(tmpl, rep)
    pat = re.compile(re.escape(OLD) + b"(?=\x00)")
    def sub(m):
        nonlocal n
        n += 1
        return NEW + b"\x00" * pad
    return pat.sub(sub, data), n


new = {}   # path in the ZIP -> bytes
exe = set()
notes = []

def add_bin(pkg, name):
    data = open(os.path.join(usr(pkg), "bin", name), "rb").read()
    data, n = patch_shell(data)
    new["usr/bin/" + name] = data
    exe.add("usr/bin/" + name)
    notes.append("bin/%s (shell path patched %d)" % (name, n))
    left = data.count(OLD)
    if left:
        sys.exit("ERROR: %s still names Termux's shell %d time(s) after patching" % (name, left))

for pkg, name in (("cmake", "cmake"), ("cmake", "ctest"), ("ninja", "ninja")):
    add_bin(pkg, name)

libs = []
def add_lib(pkg, fname, as_name=None):
    p = os.path.join(usr(pkg), "lib", fname)
    new["usr/lib/" + (as_name or fname)] = open(p, "rb").read()
    libs.append(as_name or fname)
    notes.append("lib/" + (as_name or fname))

add_lib("libarchive", "libarchive.so")
add_lib("jsoncpp", "libjsoncpp.so")
add_lib("libuv", "libuv.so")
# cmake asks for librhash.so.1; the file is a link to librhash.so.1.4.6
add_lib("rhash", "librhash.so.1.4.6", "librhash.so.1")
new["usr/lib/libandroid-spawn.so"] = open(spawn, "rb").read()
libs.append("libandroid-spawn.so")
notes.append("lib/libandroid-spawn.so (16 KB rebuild)")

share = os.path.join(usr("cmake"), "share")
cmake_dir = [d for d in os.listdir(share) if re.fullmatch(r"cmake-\d+\.\d+", d)]
if len(cmake_dir) != 1:
    sys.exit("ERROR: expected one share/cmake-X.Y, found %r" % cmake_dir)
cmake_dir = cmake_dir[0]
count = 0
for root, dirs, files in os.walk(os.path.join(share, cmake_dir)):
    rel_root = os.path.relpath(root, share)
    if rel_root == cmake_dir + "/Help" or rel_root.startswith(cmake_dir + "/Help/") or rel_root == os.path.join(cmake_dir, "Help"):
        continue
    for f in files:
        p = os.path.join(root, f)
        if os.path.islink(p) and not os.path.exists(p):
            continue
        new["usr/share/%s/%s" % (rel_root.replace(os.sep, "/"), f)] = open(p, "rb").read()
        count += 1
notes.append("share/%s (%d files, Help left out)" % (cmake_dir, count))
owned_new = ["usr/share/" + cmake_dir]

# Notices: the upstream copyright files where the package has one, and a plain
# list of what was added and under which licence.
docs = []
for pkg in ("cmake", "ninja", "libarchive", "jsoncpp", "libuv", "rhash", "libandroid-spawn"):
    d = os.path.join(usr(pkg), "share/doc", pkg)
    if os.path.isdir(d):
        for f in sorted(os.listdir(d)):
            p = os.path.join(d, f)
            if os.path.isfile(p) and not os.path.islink(p):
                new["usr/share/doc/neo-cmake/%s-%s" % (pkg, f)] = open(p, "rb").read()
text = """cmake, ctest and ninja in this toolchain come from the Termux package repository
(packages.termux.dev), unmodified except that the compiled-in shell path is
/system/bin/sh and cmake's Help folder is left out. Licences:
  cmake 4.5 (and ctest)  BSD-3-Clause, Kitware and contributors
  ninja                  Apache-2.0, Google Inc.
  libarchive             BSD-2-Clause, Tim Kientzle and others
  jsoncpp                MIT, Baptiste Lepilleur and The JsonCpp Authors
  libuv                  MIT, libuv project contributors
  rhash (librhash)       0BSD, Aleksey Kravchenko
  libandroid-spawn       BSD-2-Clause, The Android Open Source Project (rebuilt for 16 KB pages)
Full texts: usr/share/cmake-*/Copyright.txt, and the files beside this one.
"""
new["usr/share/doc/neo-cmake/NOTICE.txt"] = text.encode()
owned_new.append("usr/share/doc/neo-cmake")

with zipfile.ZipFile(zip_path) as z:
    items = [(i, z.read(i.filename)) for i in z.infolist()]
names = {i.filename for i, _ in items}
clash = sorted(set(new) & names)
if clash:
    sys.exit("ERROR: the upstream ZIP already holds: %s" % clash[:5])
manifest = json.loads(dict((i.filename, b) for i, b in items)["toolchain_cpp.json"])
if manifest.get("name") != "cpp":
    sys.exit("ERROR: toolchain_cpp.json is not the cpp manifest")
manifest["binaries"] = sorted(set(manifest["binaries"]) | exe)
manifest["libs"] = sorted(set(manifest["libs"]) | set(libs))
manifest["ownedPaths"] = list(manifest["ownedPaths"]) + [o for o in owned_new if o not in manifest["ownedPaths"]]
for b in exe:
    if b[len("usr/bin/"):] in manifest["symlinks"]:
        sys.exit("ERROR: %s collides with a symlink name" % b)

tmp = zip_path + ".neo"
with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as out:
    for info, data in items:
        if info.filename == "toolchain_cpp.json":
            data = (json.dumps(manifest, indent=4) + "\n").encode()
        out.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED if not info.is_dir() else zipfile.ZIP_STORED)
    for path in sorted(new):
        zi = zipfile.ZipInfo(path)
        zi.external_attr = (0o755 if path in exe else 0o644) << 16
        out.writestr(zi, new[path], compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
shutil.move(tmp, zip_path)
print("added to %s:" % zip_path)
for n in notes:
    print("  " + n)
print("  %d binaries, %d libs in the manifest now" % (len(manifest["binaries"]), len(manifest["libs"])))
