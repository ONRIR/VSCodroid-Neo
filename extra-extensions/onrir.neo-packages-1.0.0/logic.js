'use strict';
// Pure logic for the Packages extension. No editor API here, so it can be tested on a computer.

const PIP_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9,_-]+\])?(==[A-Za-z0-9.*+!_-]+)?$/;
const NPM_RE = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*(@[A-Za-z0-9._^~*-]+)?$/i;

/** A name typed by a person or taken from a file. Never starts with "-", so it can never be read as an option. */
function validName(manager, name) {
    const s = String(name || '').trim();
    if (!s || s.length > 120 || s.startsWith('-')) return false;
    return manager === 'pip' ? PIP_RE.test(s) : NPM_RE.test(s);
}

// import name -> pip name, for the common ones where they differ
const PIP_NAMES = {
    cv2: 'opencv-python', PIL: 'pillow', yaml: 'pyyaml', sklearn: 'scikit-learn', bs4: 'beautifulsoup4', dateutil: 'python-dateutil',
    dotenv: 'python-dotenv', jwt: 'pyjwt', serial: 'pyserial', skimage: 'scikit-image', attr: 'attrs', OpenSSL: 'pyopenssl',
    Crypto: 'pycryptodome', magic: 'python-magic', docx: 'python-docx', pptx: 'python-pptx', fitz: 'pymupdf', zmq: 'pyzmq',
    telegram: 'python-telegram-bot', discord: 'discord.py', git: 'gitpython', markdown: 'markdown', win32api: 'pywin32',
};

// Packages with a compiled part that nobody publishes an Android build of (checked against the wheel mirror list,
// which only has numpy, pandas, pydantic-core, psutil, cryptography and cffi). pip may still try; it needs a compiler.
const NO_ANDROID_WHEEL = new Set(['pillow', 'scipy', 'opencv-python', 'opencv-contrib-python', 'scikit-learn', 'scikit-image', 'matplotlib',
    'lxml', 'grpcio', 'torch', 'tensorflow', 'pymupdf', 'pyzmq', 'bcrypt', 'orjson', 'pyarrow', 'shapely', 'numba', 'pygame']);

function pipNameFor(importName) {
    const top = String(importName).split('.')[0];
    return PIP_NAMES[top] || top;
}

function lacksAndroidWheel(pipName) {
    return NO_ANDROID_WHEEL.has(String(pipName).toLowerCase().replace(/[_.]/g, '-').replace(/[\[=].*$/, ''));
}

/** Column-0 imports only: an import inside try/except or a function is often optional on purpose. */
function pyImports(text) {
    const out = [];
    const lines = String(text || '').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        let m = /^from\s+([A-Za-z_][\w.]*)\s+import\b/.exec(line);
        if (m) {
            out.push({ name: m[1].split('.')[0], line: i, start: 5, end: 5 + m[1].length });
            continue;
        }
        m = /^import\s+([^#;]+)/.exec(line);
        if (!m) continue;
        let offset = 7;
        for (const part of m[1].split(',')) {
            const mm = /^(\s*)([A-Za-z_][\w.]*)/.exec(part);
            if (mm) out.push({ name: mm[2].split('.')[0], line: i, start: offset + mm[1].length, end: offset + mm[1].length + mm[2].length });
            offset += part.length + 1;
        }
    }
    return out;
}

const NODE_BUILTINS = new Set(('assert async_hooks buffer child_process cluster console constants crypto dgram diagnostics_channel dns domain events fs ' +
    'http http2 https inspector module net os path perf_hooks process punycode querystring readline repl stream string_decoder sys timers tls ' +
    'trace_events tty url util v8 vm wasi worker_threads zlib test').split(' '));

/** "lodash/fp" -> "lodash", "@scope/pkg/sub" -> "@scope/pkg". Null for anything that is not a plain package name. */
function jsPackageFor(specifier) {
    const s = String(specifier || '');
    if (!s || /^[./~#]/.test(s) || s.startsWith('@/') || s.includes(':') || s.includes('\\') || s.includes('..')) return null;
    const parts = s.split('/');
    const name = s.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
    if (s.startsWith('@') && parts.length < 2) return null;
    if (NODE_BUILTINS.has(name)) return null;
    return validName('npm', name) ? name : null;
}

const TS_NOT_FOUND = /Cannot find module '([^']+)'/;

function missingModuleFromMessage(message) {
    const m = TS_NOT_FOUND.exec(String(message || ''));
    return m ? m[1] : null;
}

/** pip list --format=json output -> [{name, version}] sorted by name. */
function parsePipList(text) {
    try {
        const list = JSON.parse(text);
        if (!Array.isArray(list)) return [];
        return list.filter((e) => e && e.name).map((e) => ({ name: String(e.name), version: String(e.version || '') }))
            .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    } catch (_) { return []; }
}

const CHECK_SCRIPT = [
    'import sys, json, importlib.util',
    'std = getattr(sys, "stdlib_module_names", set())',
    'out = []',
    'for n in sys.argv[1:]:',
    '    if n in std or n in sys.builtin_module_names: continue',
    '    try:',
    '        if importlib.util.find_spec(n) is None: out.append(n)',
    '    except Exception: pass',
    'print(json.dumps(out))',
].join('\n');

module.exports = { validName, pipNameFor, lacksAndroidWheel, pyImports, jsPackageFor, missingModuleFromMessage, parsePipList, CHECK_SCRIPT, PIP_NAMES, NO_ANDROID_WHEEL };
