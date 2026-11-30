'use strict';
// C++ Libraries screen. All real work is done by ~/.vscodroid/neolib.py; this file starts it, relays its
// progress and shows the result. Everything coming from the webview is checked again here.

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { Runner, findPython, cleanEnv, scriptPath } = require('./runner');
const inc = require('./includes');
const searchLib = require('./search');

const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?(\.git)?\/?$/;
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;
const SHA_RE = /^[0-9a-f]{40}$/;

function journalFile() {
    return path.join(process.env.HOME || '/tmp', '.vscodroid', 'neo-libraries-history.json');
}

const JOURNAL_MAX = 20;

class LibrariesView {
    constructor(context) {
        this.context = context;
        this.runner = new Runner(process.env);
        this.view = null;
        this.progress = {}; // name -> { op, bytes, total }, memory only: a restart never shows a running job
        this.status = null;
        this.restoring = false;
        this.journal = this.loadJournal();
        this.pendingOpen = null;
        this.search = new searchLib.Search(process.env.HOME);
        this.searching = false;
    }

    /** Past operations survive a restart. One that was still "running" when the app closed is shown as interrupted. */
    loadJournal() {
        let list = [];
        try {
            const saved = JSON.parse(fs.readFileSync(journalFile(), 'utf8'));
            if (Array.isArray(saved)) list = saved.filter((e) => e && typeof e === 'object');
        } catch (_) { list = []; }
        let changed = false;
        for (const e of list) {
            if (e && e.state === 'running') {
                e.state = 'interrupted';
                e.reason = 'The app closed before this finished';
                changed = true;
            }
        }
        this.journal = list;
        if (changed) this.saveJournal();
        return list;
    }

    saveJournal() {
        this.journal = this.journal.slice(0, JOURNAL_MAX);
        // A file, written at once and renamed into place: the app can be killed at any moment, and
        // the editor's own settings store is only flushed later.
        try {
            const file = journalFile();
            fs.mkdirSync(path.dirname(file), { recursive: true });
            const tmp = file + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(this.journal));
            fs.renameSync(tmp, file);
        } catch (_) { /* a failed save must not break an install */ }
    }

    resolveWebviewView(view) {
        this.view = view;
        const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
        view.webview.options = { enableScripts: true, localResourceRoots: [media] };
        view.webview.html = this.html(view.webview, media);
        view.webview.onDidReceiveMessage((m) => this.onMessage(m));
        view.onDidDispose(() => { this.view = null; });
        view.onDidChangeVisibility(() => { if (view.visible) this.refresh(); });
        this.refresh();
    }

    html(webview, media) {
        const nonce = String(Math.random()).slice(2) + String(Date.now());
        const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.css'));
        const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.js'));
        return `<!DOCTYPE html><html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${css}"></head><body><div id="app">Loading...</div>
<script nonce="${nonce}" src="${js}"></script></body></html>`;
    }

    post(msg) {
        if (this.view) this.view.webview.postMessage(msg);
    }

    push() {
        const have = new Set(((this.status && this.status.installed) || []).map((i) => i.name));
        const history = this.journal.filter((e) => e.state !== 'running').slice(0, 8).map((e) => {
            const out = Object.assign({}, e);
            // an interrupted install may still have finished; say what is on disk now
            if (e.state === 'interrupted' && e.lib && e.op === 'install') out.present = have.has(e.lib);
            return out;
        });
        this.post({ type: 'state', status: this.status, progress: JSON.parse(JSON.stringify(this.progress)), history, restoring: this.restoring });
    }

    async refresh() {
        this.status = await this.runner.status();
        this.push();
    }

    what(e) {
        return (e.lib || 'libraries') + (e.tag ? ' (' + e.tag + ')' : '');
    }

    /** Start a journal entry. `retry` is the validated request that can be sent again. */
    begin(op, lib, tag, retry) {
        const e = { id: Date.now() + '-' + Math.random().toString(36).slice(2, 7), ts: Date.now(), op, lib, tag: tag || '', state: 'running', reason: '', log: '', retry };
        this.journal.unshift(e);
        this.saveJournal();
        return e;
    }

    end(e, state, reason, log) {
        e.state = state;
        e.reason = reason || '';
        e.log = (log || []).slice(-80).join('\n');
        e.ts = Date.now();
        this.saveJournal();
    }

    async job(op, lib, tag, args, retry) {
        if (this.restoring || this.runner.busy(lib)) {
            const e = this.begin(op, lib, tag, retry);
            this.end(e, 'failed', 'Already running for this library', []);
            this.push();
            return;
        }
        const e = this.begin(op, lib, tag, retry);
        this.progress[lib] = { op, bytes: 0, total: 0 };
        this.push();
        let lastPush = 0;
        const r = await this.runner.run(args, {
            name: lib,
            onProgress: (p) => {
                this.progress[lib] = { op, bytes: p.bytes, total: p.total, file: p.file };
                if (Date.now() - lastPush > 250) { lastPush = Date.now(); this.push(); }
            }
        });
        delete this.progress[lib];
        if (r.cancelled) this.end(e, 'cancelled', 'Cancelled by you. Nothing was kept.', r.log);
        else if (r.code === 0) this.end(e, 'done', '', r.log);
        else this.end(e, 'failed', friendly(r), r.log);
        await this.refresh();
    }

    async onMessage(m) {
        if (!m || typeof m.type !== 'string') return;
        switch (m.type) {
            case 'ready':
            case 'refresh':
                if (m.type === 'ready' && this.pendingOpen) { const o = this.pendingOpen; this.pendingOpen = null; this.post(o); }
                return this.refresh();
            case 'install':
                if (!NAME_RE.test(String(m.name || ''))) return;
                return this.job('install', m.name, '', ['add', m.name], { type: 'install', name: m.name });
            case 'remove':
                if (!NAME_RE.test(String(m.name || ''))) return;
                return this.job('remove', m.name, '', ['remove', m.name], null);
            case 'github': {
                const url = String(m.url || '').trim();
                const tag = String(m.tag || '').trim();
                const commit = String(m.commit || '').trim();
                if (!URL_RE.test(url)) return this.bad('The link must look like https://github.com/owner/repo');
                if (!!tag === !!commit) return this.bad('Give a tag or a full commit id, not both and not neither');
                if (tag && (!TAG_RE.test(tag))) return this.bad('That tag has characters that are not allowed');
                if (commit && !SHA_RE.test(commit)) return this.bad('A commit must be the full 40 characters, lowercase');
                const name = String(m.name || '').trim() || url.replace(/\.git\/?$/, '').replace(/\/$/, '').split('/').pop();
                if (!NAME_RE.test(name)) return this.bad('That name has characters that are not allowed');
                const args = ['get', url, name, tag ? '--tag' : '--commit', tag || commit];
                return this.job('install', name, tag || commit.slice(0, 12), args, { type: 'github', url, tag, commit, name });
            }
            case 'restore': {
                if (this.runner.anyBusy() || this.restoring) return this.bad('Wait for the running installs to finish first');
                this.restoring = true;
                const e = this.begin('restore', '', '', null);
                this.push();
                const r = await this.runner.run(['restore'], { name: '@restore', onProgress: (p) => { this.progress['@restore'] = { op: 'restore', bytes: p.bytes, total: p.total, file: p.file }; this.push(); } });
                delete this.progress['@restore'];
                this.restoring = false;
                if (r.cancelled) this.end(e, 'cancelled', 'Cancelled by you. Libraries already finished stay installed.', r.log);
                else if (r.code === 0) this.end(e, 'done', '', r.log);
                else this.end(e, 'failed', friendly(r), r.log);
                return this.refresh();
            }
            case 'search': {
                if (this.searching) return;
                this.searching = true;
                this.post({ type: 'searching' });
                let res;
                try { res = await this.search.search(String(m.q || ''), { refresh: m.refresh === true }); }
                catch (e) { res = { q: '', items: [], notes: ['Search failed: ' + (e && e.message)] }; }
                this.searching = false;
                return this.post({ type: 'searchResult', q: res.q, items: res.items, notes: res.notes, vcpkgDate: res.vcpkgDate || '' });
            }
            case 'tags': {
                const url = String(m.url || '');
                if (!URL_RE.test(url)) return;
                const tags = await searchLib.listTags(url, cleanEnv(process.env));
                return this.post({ type: 'tagsResult', url, tags });
            }
            case 'cancel':
                if (typeof m.name === 'string') this.runner.cancel(m.name);
                return;
            case 'clearHistory':
                this.journal = this.journal.filter((e) => e.state === 'running');
                this.saveJournal();
                return this.push();
            default:
        }
    }


    /** Show the view with the "From GitHub" form ready: link empty, tag or commit required. */
    async openGithubForm(header) {
        const msg = { type: 'openGithub', header: String(header || '') };
        this.pendingOpen = msg; // used when the view has not been created yet
        await vscode.commands.executeCommand('neoLibraries.view.focus');
        if (this.view) { this.pendingOpen = null; this.post(msg); }
    }

    bad(text) {
        const e = this.begin('input', '', '', null);
        this.end(e, 'failed', text, []);
        this.push();
    }
}

function friendly(r) {
    const text = (r.stderr || '') + '\n' + (r.stdout || '');
    const m = text.match(/neolib: (.+)/);
    if (m) return m[1].slice(0, 300);
    if (r.code === 127) return r.stderr || 'neolib is not available';
    return 'exit code ' + r.code;
}

async function checkEnvironment() {
    const out = vscode.window.createOutputChannel('C++ Libraries check');
    out.show(true);
    const env = cleanEnv(process.env);
    const line = (ok, text) => out.appendLine((ok ? 'OK    ' : 'FAIL  ') + text);
    out.appendLine('C++ Libraries: environment check');
    out.appendLine('HOME=' + (env.HOME || '(not set)'));
    out.appendLine('PATH=' + (env.PATH || '(not set)'));
    const py = findPython(env);
    line(!!py, 'python3: ' + (py || 'not found'));
    const script = scriptPath(env);
    line(fs.existsSync(script), 'neolib.py: ' + script);
    if (!py) return;
    const { spawn } = require('child_process');
    const run = (args, ms) => new Promise((resolve) => {
        let c; let so = '';
        try { c = spawn(py, args, { env, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { resolve({ err: String(e) }); return; }
        c.stdout.on('data', (d) => { so += d; });
        c.stderr.on('data', (d) => { so += d; });
        c.on('error', (e) => resolve({ err: String(e) }));
        c.on('close', (code, sig) => resolve({ code, sig, out: so.trim() }));
        if (ms) setTimeout(() => { try { c.kill('SIGTERM'); } catch (_) { /* done */ } }, ms);
    });
    let r = await run(['--version']);
    line(!r.err && r.code === 0, 'start a process: ' + (r.err || r.out));
    const t = Date.now();
    r = await run(['-c', 'import time; time.sleep(30)'], 500);
    line(!r.err && Date.now() - t < 5000, 'cancel (SIGTERM stops a child in ' + (Date.now() - t) + ' ms)');
    const probe = path.join(env.HOME || '/tmp', 'libs', '.locks');
    const code = 'import fcntl,os,sys\nos.makedirs(sys.argv[1],exist_ok=True)\n' +
        'a=os.open(sys.argv[1]+"/_check.lock",os.O_CREAT|os.O_RDWR)\nb=os.open(sys.argv[1]+"/_check.lock",os.O_RDWR)\n' +
        'fcntl.flock(a,fcntl.LOCK_EX|fcntl.LOCK_NB)\n' +
        'try:\n fcntl.flock(b,fcntl.LOCK_EX|fcntl.LOCK_NB); print("second lock was granted")\nexcept OSError:\n print("lock works")\n';
    r = await run(['-c', code, probe]);
    line(r.out === 'lock works', 'file lock in ~/libs: ' + (r.err || r.out));
    r = await run([script, 'status']);
    let ok = false;
    try { JSON.parse(r.out); ok = true; } catch (_) { /* not json */ }
    line(ok, 'neolib status: ' + (ok ? 'valid JSON' : (r.err || r.out.slice(0, 200))));
}

// ---- Missing #include quick fix -------------------------------------------------------------------------------

function suggestionsOn() {
    try { return vscode.workspace.getConfiguration('neoLibraries').get('includeSuggestions', true) !== false; } catch (_) { return true; }
}

class IncludeActions {
    provideCodeActions(doc, range, ctx) {
        if (!suggestionsOn()) return [];
        const out = [];
        const seen = new Set();
        for (const d of (ctx && ctx.diagnostics) || []) {
            if (!d || d.range.start.line >= doc.lineCount) continue;
            const s = inc.suggestionFor(d.message, doc.lineAt(d.range.start.line).text);
            if (!s || seen.has(s.header)) continue;
            seen.add(s.header);
            let title; let command;
            if (s.kind === 'termux') {
                title = 'Install ' + s.pkg + ' (Termux package with ' + s.header + ')';
                command = { command: 'neoLibraries.installTermux', title, arguments: [s.pkg, doc.uri.toString(), s.header] };
            } else if (s.kind === 'known') {
                title = 'Install ' + s.lib + ' (C++ Libraries)';
                command = { command: 'neoLibraries.installForInclude', title, arguments: [s.lib, doc.uri.toString(), s.header] };
            } else {
                title = '"' + s.header + '" is not in the known list. Download a library from GitHub...';
                command = { command: 'neoLibraries.openGithubForm', title, arguments: [s.header] };
            }
            const a = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
            a.command = command;
            a.diagnostics = [d];
            out.push(a);
        }
        return out;
    }
}

// ---- Own #include check, independent of clangd ---------------------------------------------------------------
// Reads the #include lines itself. A header of a known library whose library is not installed gets an underline
// ("C++ Libraries" source) and, once per library per session, a pop-up: Install / Not now / Never.

const SOURCE = 'C++ Libraries';

/** Where a header could already be: next to the file, in the project, in -I paths of compile_flags.txt, in the compiler's include folder. */
function systemIncludeDirs() {
    const dirs = new Set(['/usr/include', '/usr/local/include']);
    if (process.env.PREFIX) dirs.add(path.join(process.env.PREFIX, 'include'));
    for (const d of String(process.env.PATH || '').split(path.delimiter)) {
        if (!d) continue;
        try { if (fs.existsSync(path.join(d, 'clang++')) || fs.existsSync(path.join(d, 'clang'))) dirs.add(path.join(path.dirname(d), 'include')); } catch (_) { /* skip */ }
    }
    return Array.from(dirs);
}

function headerPresent(uri) {
    const dir = folderFor(uri);
    const bases = new Set([path.dirname(uri.fsPath), dir, path.join(dir, 'include'), path.join(dir, 'src'), path.join(dir, 'third_party'), path.join(dir, 'vendor'), path.join(dir, 'libs'), ...systemIncludeDirs()]);
    for (const f of ['compile_flags.txt']) {
        try {
            for (const l of fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/)) {
                const m = /^-I\s*(.+)$/.exec(l.trim());
                if (m) bases.add(path.isAbsolute(m[1]) ? m[1] : path.join(dir, m[1]));
            }
        } catch (_) { /* no flags file */ }
    }
    return (header) => {
        for (const b of bases) { try { if (fs.existsSync(path.join(b, header))) return true; } catch (_) { /* skip */ } }
        return false;
    };
}
const NEVER_KEY = 'neoLibraries.never';

function askOn() {
    try { return vscode.workspace.getConfiguration('neoLibraries').get('askToInstall', true) !== false; } catch (_) { return true; }
}

/** The pop-up that asks on its own is OFF by default: the lightbulb quick fix is the install path. The setting brings it back. */
function popupOn() {
    try { return vscode.workspace.getConfiguration('neoLibraries').get('popupToInstall', false) === true; } catch (_) { return false; }
}

const REASK_MS = 10 * 60 * 1000;   // an unanswered or "Not now" offer comes back after this, or when the include is typed again
const NEW_INCLUDE_GAP_MS = 30 * 1000;
const ASK_TIMEOUT_MS = 20 * 1000;  // a toast that only hid itself never answers: treat that as "no answer", not as "still open"

class IncludeWatcher {
    constructor(context, provider) {
        this.context = context;
        this.provider = provider;
        this.diags = vscode.languages.createDiagnosticCollection('neoLibrariesIncludes');
        this.lastAsked = new Map(); // library -> time of the last offer
        this.seen = new Map();      // document -> headers found missing in the previous scan
        this.timers = new Map();
        this.pending = null;        // { doc, f } the first offer still open, shown in the status bar
        this.item = vscode.window.createStatusBarItem ? vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0) : null;
        if (this.item) { this.item.command = 'neoLibraries.askPending'; }
        this.now = () => Date.now();
        this.askTimeout = ASK_TIMEOUT_MS;
    }

    setPending(p) {
        this.pending = p;
        if (!this.item) return;
        if (p) { this.item.text = '$(package) Install ' + p.f.lib + '?'; this.item.tooltip = 'Your code includes <' + p.f.header + '>. Tap to install the library.'; this.item.show(); }
        else this.item.hide();
    }

    never() {
        const v = this.context.globalState.get(NEVER_KEY, []);
        return new Set(Array.isArray(v) ? v : []);
    }

    schedule(doc) {
        if (!doc || !['c', 'cpp'].includes(doc.languageId) || doc.uri.scheme !== 'file') return;
        const key = doc.uri.toString();
        clearTimeout(this.timers.get(key));
        this.timers.set(key, setTimeout(() => { this.timers.delete(key); this.scan(doc).catch(() => {}); }, 2500));
    }

    /** Pure part: which includes of this text need a library that is not installed. */
    static missing(text, installed, never, present) {
        const out = [];
        const lines = String(text || '').split(/\r?\n/);
        for (let i = 0; i < lines.length && i < 2000; i++) {
            const p = inc.parseInclude(lines[i]);
            if (!p || !p.angle) continue; // "quotes" are the project's own files
            if (inc.isStandard(p.header) || !inc.completeHeader(p.header)) continue;
            let lib = inc.libForHeader(p.header);
            let pkg = null;
            if (!lib) { pkg = inc.termuxPkgForHeader(p.header); lib = pkg; }
            if (!lib || installed.has(lib) || never.has(lib)) continue;
            if (present && present(p.header)) continue; // the file is already there (project, flags or system)
            out.push({ line: i, header: p.header, lib, pkg, col: lines[i].indexOf(p.header) });
        }
        return out;
    }

    async scan(doc) {
        if (doc.isClosed) return;
        if (!askOn()) { this.diags.delete(doc.uri); return; }
        if (!this.provider.status) await this.provider.refresh();
        const st = this.provider.status;
        if (!st || !Array.isArray(st.installed)) return; // neolib not reachable: say nothing rather than guess
        const installed = new Set(st.installed.map((i) => i.name));
        const found = IncludeWatcher.missing(doc.getText(), installed, this.never(), headerPresent(doc.uri));
        this.diags.set(doc.uri, found.map((f) => {
            const col = Math.max(0, f.col);
            const d = new vscode.Diagnostic(new vscode.Range(f.line, col, f.line, col + f.header.length),
                "'" + f.header + "' file not found: the library " + f.lib + " is not installed. Use Quick Fix to install it.", vscode.DiagnosticSeverity.Warning);
            d.source = SOURCE;
            return d;
        }));
        const key = doc.uri.toString();
        const before = this.seen.get(key) || new Set();
        this.seen.set(key, new Set(found.map((f) => f.header)));
        this.setPending(found.length ? { doc, f: found[0] } : (this.pending && this.pending.doc.uri.toString() === doc.uri.toString() ? null : this.pending));
        if (!popupOn()) return;
        const t = this.now();
        for (const f of found) {
            const last = this.lastAsked.get(f.lib);
            const fresh = !before.has(f.header);
            const due = last === undefined || t - last >= REASK_MS || (fresh && t - last >= NEW_INCLUDE_GAP_MS);
            if (!due) continue;
            this.lastAsked.set(f.lib, t);
            this.ask(doc, f);
            break; // one pop-up per scan; the next library is offered on the next scan
        }
    }

    async ask(doc, f) {
        let timer;
        const pick = await Promise.race([
            vscode.window.showInformationMessage('Your code includes <' + f.header + '>. Install the library ' + f.lib + '?', 'Install', 'Not now', 'Never'),
            new Promise((r) => { timer = setTimeout(() => r(undefined), this.askTimeout); }),
        ]);
        clearTimeout(timer);
        if (pick === 'Install') {
            if (f.pkg) await installTermux(this.provider, f.pkg, doc.uri.toString(), f.header);
            else await installForInclude(this.provider, f.lib, doc.uri.toString(), f.header);
            await this.provider.refresh();
            this.schedule(doc);
        } else if (pick === 'Never') {
            const n = this.never(); n.add(f.lib);
            await this.context.globalState.update(NEVER_KEY, Array.from(n));
            this.schedule(doc);
        }
    }

    scanAll() {
        for (const e of vscode.window.visibleTextEditors || []) this.schedule(e.document);
    }

    askPending() {
        if (this.pending) { this.lastAsked.set(this.pending.f.lib, this.now()); return this.ask(this.pending.doc, this.pending.f); }
        vscode.window.showInformationMessage('Nothing to install: every include in the open files is found or handled.');
    }

    async resetNever() {
        await this.context.globalState.update(NEVER_KEY, []);
        this.lastAsked.clear();
        this.scanAll();
        vscode.window.showInformationMessage('C++ Libraries will ask again.');
    }
}

function folderFor(uri) {
    const wf = vscode.workspace.getWorkspaceFolder && vscode.workspace.getWorkspaceFolder(uri);
    return wf ? wf.uri.fsPath : path.dirname(uri.fsPath);
}

function stillMissing(uri, header) {
    return vscode.languages.getDiagnostics(uri).some((d) => d.source !== SOURCE && inc.NOT_FOUND.test(d.message) && d.message.includes(header));
}

/** Waits up to about 10 seconds for clangd to re-read the folder, then says plainly whether it now finds the header. */
async function checkClangd(uri, header, lib) {
    for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        if (!stillMissing(uri, header)) {
            if (!inc.completeHeader(header)) return true;
            vscode.window.showInformationMessage('clangd now finds ' + header + ' (' + lib + ').');
            return true;
        }
    }
    vscode.window.showWarningMessage('clangd still does not see ' + header + ' after the install. The library is installed, but the editor has not picked it up. Try the command "clangd: Restart language server", or close and reopen the file.');
    return false;
}

/** A folder with a compile_flags.txt and no .clangd: offers the .clangd that keeps the standard headers found. Only on a tap. */
async function offerRepair(dir) {
    const file = path.join(dir, '.clangd');
    if (fs.existsSync(file)) return;
    const ok = 'Create .clangd';
    const pick = await vscode.window.showInformationMessage(
        'This folder uses compile_flags.txt. On this phone that can hide the standard headers (iostream not found). Add a small .clangd file (Compiler: clang) that keeps them found? compile_flags.txt is not changed.', ok, 'Not now');
    if (pick !== ok) return;
    try { fs.writeFileSync(file, 'CompileFlags:\n  Compiler: clang\n', { flag: 'wx' }); }
    catch (e) { vscode.window.showErrorMessage('Could not create .clangd: ' + (e && e.message)); return; }
    try { await vscode.commands.executeCommand('clangd.restart'); } catch (_) { /* clangd may not be installed */ }
}

async function repairClangd() {
    const ed = vscode.window.activeTextEditor;
    if (!ed || !ed.document || ed.document.uri.scheme !== 'file') { vscode.window.showInformationMessage('Open a C or C++ file of the folder first.'); return; }
    const dir = folderFor(ed.document.uri);
    if (fs.existsSync(path.join(dir, '.clangd'))) { vscode.window.showInformationMessage('This folder already has a .clangd file. It was not changed.'); return; }
    return offerRepair(dir);
}

async function setUpFolder(provider, lib, uri, header) {
    const dir = folderFor(uri);
    const state = inc.projectState(dir, fs.existsSync, path.join);
    const fl = await provider.runner.run(['flags', lib]);
    const wanted = String(fl.stdout || '').trim().split(/\s+/).filter(Boolean);
    if (!wanted.length) {
        vscode.window.showWarningMessage(lib + ' is installed, but its compiler flags could not be read, so the folder was not changed.');
        return;
    }
    if (state.kind === 'none') {
        // A compile_flags.txt would REPLACE clangd's own default command, and with it the way clangd finds the
        // standard library on the phone (build 14: iostream went missing). A .clangd file only ADDS flags to
        // the default command, so the standard headers stay found. Only -I, -D and -isystem are written.
        const all = await provider.runner.run(['flags']);
        const lines = inc.clangdAddFlags(String(all.stdout || '').trim().split(/\s+/).filter(Boolean));
        const file = path.join(dir, '.clangd');
        if (fs.existsSync(file)) {
            let cur = '';
            try { cur = fs.readFileSync(file, 'utf8'); } catch (_) { /* treated as a file we do not know */ }
            // The .clangd that "Create .clangd" (repair) wrote holds only our Compiler line: it may be extended.
            if (/^\s*CompileFlags:\s*\n\s*Compiler:\s*clang\s*$/.test(cur)) {
                const add = 'Add flags to .clangd';
                const pk = await vscode.window.showInformationMessage(
                    lib + ' is installed. Add the include path of every installed library to the .clangd of this folder (it only holds the Compiler: clang line)?', add, 'Not now');
                if (pk !== add) return;
                try { fs.writeFileSync(file, inc.clangdYaml(lines, true)); }
                catch (e) { vscode.window.showErrorMessage('Could not update .clangd: ' + (e && e.message)); return; }
                try { await vscode.commands.executeCommand('clangd.restart'); } catch (_) { /* clangd may not be installed */ }
                return checkClangd(uri, header, lib);
            }
            const copy = 'Copy flags';
            const pick = await vscode.window.showInformationMessage(
                lib + ' is installed. This folder already has a .clangd file and it was NOT changed. Add these flags under CompileFlags > Add: ' + lines.join('  '), copy, 'Open file');
            if (pick === copy) await vscode.env.clipboard.writeText(lines.join('\n'));
            else if (pick === 'Open file') await vscode.window.showTextDocument(vscode.Uri.file(file));
            return;
        }
        const ok = 'Create .clangd';
        const pick = await vscode.window.showInformationMessage(
            lib + ' is installed. Create a .clangd file here with the include path of every installed library, so clangd finds it? Your standard headers stay as they are.', ok, 'Not now');
        if (pick !== ok) return;
        try { fs.writeFileSync(file, inc.clangdYaml(lines), { flag: 'wx' }); }
        catch (e) { vscode.window.showErrorMessage('Could not create .clangd: ' + (e && e.message)); return; }
        try { await vscode.commands.executeCommand('clangd.restart'); } catch (_) { /* clangd may not be installed */ }
        return checkClangd(uri, header, lib);
    }
    const show = (extra, lines) => async () => {
        const copy = 'Copy lines';
        const pick = await vscode.window.showInformationMessage(extra, copy, 'Open file');
        if (pick === copy) await vscode.env.clipboard.writeText(lines.join('\n'));
        else if (pick === 'Open file') await vscode.window.showTextDocument(vscode.Uri.file(state.file));
    };
    if (state.kind === 'flags-file') {
        let text = '';
        try { text = fs.readFileSync(state.file, 'utf8'); } catch (_) { /* shown as missing lines */ }
        const need = inc.missingLines(text, wanted);
        offerRepair(dir);
        if (!need.length) {
            vscode.window.showInformationMessage('compile_flags.txt already lists ' + lib + '. It was not changed.');
            try { await vscode.commands.executeCommand('clangd.restart'); } catch (_) { /* optional */ }
            return checkClangd(uri, header, lib);
        }
        return show('compile_flags.txt already exists here and was NOT changed. For ' + lib + ' it is missing ' + need.length + ' line(s): ' + need.join('  '), need)();
    }
    // compile_commands.json: written by CMake or another tool. Never edited here.
    const inclines = wanted.filter((x) => x.startsWith('-I'));
    return show(path.basename(state.file) + ' controls this project and was NOT changed. Add the include path of ' + lib + ' to your build: ' + (inclines.join('  ') || wanted.join('  ')) +
        '. In CMake: target_include_directories(<target> PRIVATE "' + (inclines[0] || '').slice(2) + '"), then configure again.', wanted)();
}

async function installForInclude(provider, lib, uriString, header) {
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(String(lib || ''))) return;
    const uri = vscode.Uri.parse(uriString);
    await provider.refresh();
    const have = () => new Set(((provider.status && provider.status.installed) || []).map((i) => i.name));
    if (!have().has(lib)) {
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Installing ' + lib + '...' },
            () => provider.job('install', lib, '', ['add', lib], { type: 'install', name: lib }));
        if (!have().has(lib)) {
            vscode.window.showErrorMessage('Could not install ' + lib + '. The reason is in "Recent operations" of the C++ Libraries view.');
            return;
        }
    }
    return setUpFolder(provider, lib, uri, header);
}

/** Installs one Termux package picked from the header table. The name is checked here against the table and in neolib against the live index. */
async function installTermux(provider, pkg, uriString, header) {
    if (!/^[a-z0-9][a-z0-9+.-]{0,60}$/.test(String(pkg || '')) || inc.termuxPkgForHeader(String(header || '')) !== pkg) return;
    const uri = vscode.Uri.parse(uriString);
    await provider.refresh();
    const have = () => new Set(((provider.status && provider.status.installed) || []).map((i) => i.name));
    if (!have().has(pkg)) {
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Installing ' + pkg + '...' },
            () => provider.job('install', pkg, '', ['add-termux', pkg], null));
        if (!have().has(pkg)) {
            vscode.window.showErrorMessage('Could not install ' + pkg + '. The reason is in "Recent operations" of the C++ Libraries view.');
            return;
        }
    }
    return setUpFolder(provider, pkg, uri, header);
}

function activate(context) {
    inc.loadTable(fs, path);
    const provider = new LibrariesView(context);
    const watcher = new IncludeWatcher(context, provider);
    context.subscriptions.push(
        watcher.diags,
        { dispose: () => { if (watcher.item) watcher.item.dispose(); } },
        vscode.commands.registerCommand('neoLibraries.repairClangd', () => repairClangd()),
        vscode.commands.registerCommand('neoLibraries.askPending', () => watcher.askPending()),
        vscode.workspace.onDidOpenTextDocument((d) => watcher.schedule(d)),
        vscode.workspace.onDidChangeTextDocument((e) => watcher.schedule(e.document)),
        vscode.workspace.onDidCloseTextDocument((d) => watcher.diags.delete(d.uri)),
        vscode.window.onDidChangeVisibleTextEditors(() => watcher.scanAll()),
        vscode.commands.registerCommand('neoLibraries.resetNever', () => watcher.resetNever()),
        vscode.window.registerWebviewViewProvider('neoLibraries.view', provider, { webviewOptions: { retainContextWhenHidden: true } }),
        vscode.commands.registerCommand('neoLibraries.refresh', () => provider.refresh()),
        vscode.commands.registerCommand('neoLibraries.checkEnvironment', checkEnvironment),
        vscode.languages.registerCodeActionsProvider(['c', 'cpp'], new IncludeActions(), { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
        vscode.commands.registerCommand('neoLibraries.installTermux', (pkg, uri, header) => installTermux(provider, pkg, uri, header)),
        vscode.commands.registerCommand('neoLibraries.installForInclude', (lib, uri, header) => installForInclude(provider, lib, uri, header)),
        vscode.commands.registerCommand('neoLibraries.openGithubForm', (header) => provider.openGithubForm(header)),
        { dispose: () => provider.runner.cancelAll() }
    );
    setTimeout(() => { try { watcher.scanAll(); } catch (_) { /* optional */ } }, 1500);
}

function deactivate() { /* children are stopped by the dispose above */ }

module.exports = { repairClangd, installTermux, IncludeWatcher, activate, deactivate, LibrariesView, IncludeActions, installForInclude };
