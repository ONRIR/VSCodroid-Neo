'use strict';
// Missing #include -> which known library has that header. Pure logic, no editor API here, so it can be tested
// on a computer. Only headers on this list are ever suggested for install. Nothing is guessed.

// [header or header folder prefix, library name in neolib]. A prefix ends with "/".
const MAP = [
    ['nlohmann/', 'nlohmann-json'],
    ['fmt/', 'fmt'],
    ['spdlog/', 'spdlog'],
    ['argparse/', 'argparse'],
    ['CLI/', 'cli11'],
    ['cxxopts.hpp', 'cxxopts'],
    ['httplib.h', 'cpp-httplib'],
    ['Eigen/', 'eigen'],
    ['boost/', 'boost'],
    ['png.h', 'libpng'],
    ['jpeglib.h', 'libjpeg-turbo'],
    ['ft2build.h', 'freetype'],
    ['freetype/', 'freetype'],
    ['sodium.h', 'libsodium'],
    ['sodium/', 'libsodium'],
    ['glm/', 'glm'],
    ['doctest/', 'doctest'],
];

const CPP_STD = new Set(('algorithm any array atomic barrier bit bitset charconv chrono codecvt compare complex concepts condition_variable ' +
    'coroutine deque exception execution expected filesystem flat_map flat_set format forward_list fstream functional future generator ' +
    'initializer_list iomanip ios iosfwd iostream istream iterator latch limits list locale map mdspan memory memory_resource mutex ' +
    'new numbers numeric optional ostream print queue random ranges ratio regex scoped_allocator semaphore set shared_mutex source_location ' +
    'span spanstream sstream stack stacktrace stdexcept stop_token streambuf string string_view strstream syncstream system_error thread ' +
    'tuple type_traits typeindex typeinfo unordered_map unordered_set utility valarray variant vector version').split(' '));
const C_STD = new Set(('assert.h complex.h ctype.h errno.h fenv.h float.h inttypes.h iso646.h limits.h locale.h math.h setjmp.h signal.h ' +
    'stdalign.h stdarg.h stdatomic.h stdbool.h stddef.h stdint.h stdio.h stdlib.h stdnoreturn.h string.h tgmath.h threads.h time.h uchar.h ' +
    'wchar.h wctype.h unistd.h fcntl.h pthread.h dirent.h dlfcn.h poll.h regex.h netdb.h').split(' '));

function isStandard(header) {
    if (CPP_STD.has(header) || C_STD.has(header)) return true;
    if (/^c(assert|ctype|errno|fenv|float|inttypes|iso646|limits|locale|math|setjmp|signal|stdarg|stdbool|stddef|stdint|stdio|stdlib|string|tgmath|time|uchar|wchar|wctype)$/.test(header)) return true;
    if (/^(sys|netinet|arpa|linux|asm|bits)\//.test(header)) return true;
    return false;
}

function libForHeader(header) {
    for (const [key, lib] of MAP) {
        if (key.endsWith('/') ? header.startsWith(key) : header === key) return lib;
    }
    return null;
}

// Header table built on a computer from the Termux "Contents" index (see headers.json "source"). Header -> the one
// Termux package that holds it. A header held by several packages is not in the table: nothing is guessed.
let TABLE = null;
function loadTable(fsMod, pathMod) {
    if (TABLE) return TABLE;
    try { TABLE = JSON.parse(fsMod.readFileSync(pathMod.join(__dirname, 'headers.json'), 'utf8')); } catch (_) { TABLE = { exact: {}, dirs: {} }; }
    return TABLE;
}
function setTable(t) { TABLE = t; }

const PKG_OK = /^[a-z0-9][a-z0-9+.-]{0,60}$/;
function termuxPkgForHeader(header) {
    const t = TABLE || { exact: {}, dirs: {} };
    const own = Object.prototype.hasOwnProperty;
    let p = null;
    if (own.call(t.exact, header)) p = t.exact[header];
    else if (header.includes('/')) {
        const k = header.split('/')[0] + '/';
        if (own.call(t.dirs, k)) p = t.dirs[k];
    }
    return p && PKG_OK.test(p) ? p : null;
}

/** '#include <fmt/core.h>' -> { header: 'fmt/core.h', angle: true }. Null when the line is not an include. */
function parseInclude(line) {
    const m = /^\s*#\s*include\s*(?:<([^>\n]+)>|"([^"\n]+)")/.exec(String(line || ''));
    if (!m) return null;
    const header = (m[1] || m[2]).trim();
    if (!header || header.includes('..')) return null;
    return { header, angle: !!m[1] };
}

const NOT_FOUND = /file not found|no such file or directory/i;

/**
 * What to offer for one diagnostic on one line. kind: 'known' (a library from the list), 'unknown' (a third-party looking
 * header that is not on the list: only a hint to download it from GitHub) or null (nothing: standard headers,
 * local files in "quotes", anything unclear).
 */
function suggestionFor(message, line) {
    if (!NOT_FOUND.test(String(message || ''))) return null;
    const inc = parseInclude(line);
    if (!inc) return null;
    // The error must be about this very header, so a diagnostic from another line of the same range is never misread.
    if (!String(message).includes(inc.header)) return null;
    if (!completeHeader(inc.header)) return null; // half-typed: curl/ or curl/cu
    const lib = libForHeader(inc.header);
    if (lib) return { kind: 'known', lib, header: inc.header };
    if (!inc.angle) return null; // "local.h": a project file, never a library
    if (isStandard(inc.header)) return null;
    const pkg = termuxPkgForHeader(inc.header);
    if (pkg) return { kind: 'termux', pkg, header: inc.header };
    if (!inc.header.includes('/') && !/\.(h|hpp|hh|hxx)$/.test(inc.header)) return null;
    return { kind: 'unknown', header: inc.header };
}

/** Only the flags that tell clangd where headers are. -L and -Wl are linker flags, they have no place in a parse. */
function clangdAddFlags(wanted) {
    const keep = (wanted || []).filter((x) => /^-(I|D|isystem)\S/.test(x) && !/[\r\n]/.test(x));
    return ['-std=c++17'].concat(keep);
}
function clangdYaml(flags, withCompiler) {
    return 'CompileFlags:\n' + (withCompiler ? '  Compiler: clang\n' : '') + '  Add:\n' + flags.map((f) => '    - ' + JSON.stringify(f)).join('\n') + '\n';
}

/** A header name that is plainly finished: a header file extension, or one of the extensionless Eigen names. A half-typed
 *  name such as curl/cu must never start an offer. */
function completeHeader(header) {
    if (/\.(h|hpp|hh|hxx)$/.test(header) && header.split('/').pop().length > 2) return true;
    return /^Eigen\/[A-Z][A-Za-z]+$/.test(header);
}

/** How a folder is set up for clangd. existsFn(path) -> bool. */
function projectState(dir, existsFn, join) {
    const flags = join(dir, 'compile_flags.txt');
    if (existsFn(flags)) return { kind: 'flags-file', file: flags };
    for (const sub of ['', 'build', 'out', 'cmake-build-debug']) {
        const cc = sub ? join(dir, sub, 'compile_commands.json') : join(dir, 'compile_commands.json');
        if (existsFn(cc)) return { kind: 'compile-commands', file: cc };
    }
    return { kind: 'none', cmake: existsFn(join(dir, 'CMakeLists.txt')) };
}

/** The lines of `wanted` that are not already in the file text. Trimmed exact match, so -I is never added twice. */
function missingLines(fileText, wanted) {
    const have = new Set(String(fileText || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
    return wanted.filter((l) => !have.has(l));
}

module.exports = { clangdAddFlags, clangdYaml, completeHeader, loadTable, setTable, termuxPkgForHeader, MAP, libForHeader, parseInclude, suggestionFor, isStandard, projectState, missingLines, NOT_FOUND };
