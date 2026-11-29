'use strict';
// C++ Libraries screen. All real work is done by ~/.vscodroid/neolib.py; this file starts it, relays its
// progress and shows the result. Everything coming from the webview is checked again here.

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { Runner, findPython, cleanEnv, scriptPath } = require('./runner');
const inc = require('./includes');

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
            if (s.kind === 'known') {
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

function folderFor(uri) {
    const wf = vscode.workspace.getWorkspaceFolder && vscode.workspace.getWorkspaceFolder(uri);
    return wf ? wf.uri.fsPath : path.dirname(uri.fsPath);
}

function stillMissing(uri, header) {
    return vscode.languages.getDiagnostics(uri).some((d) => inc.NOT_FOUND.test(d.message) && d.message.includes(header));
}

/** Waits up to about 10 seconds for clangd to re-read the folder, then says plainly whether it now finds the header. */
async function checkClangd(uri, header, lib) {
    for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        if (!stillMissing(uri, header)) {
            vscode.window.showInformationMessage('clangd now finds ' + header + ' (' + lib + ').');
            return true;
        }
    }
    vscode.window.showWarningMessage('clangd still does not see ' + header + ' after the install. The library is installed, but the editor has not picked it up. Try the command "clangd: Restart language server", or close and reopen the file.');
    return false;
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
        const all = await provider.runner.run(['flags']);
        const lines = ['-std=c++17'].concat(String(all.stdout || '').trim().split(/\s+/).filter(Boolean));
        const ok = 'Create compile_flags.txt';
        const pick = await vscode.window.showInformationMessage(
            lib + ' is installed. This folder has no compile_flags.txt or compile_commands.json, so clangd cannot find it yet. Create compile_flags.txt here with the include path of every installed library?', ok, 'Not now');
        if (pick !== ok) return;
        try { fs.writeFileSync(path.join(dir, 'compile_flags.txt'), lines.join('\n') + '\n', { flag: 'wx' }); }
        catch (e) { vscode.window.showErrorMessage('Could not create compile_flags.txt: ' + (e && e.message)); return; }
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

function activate(context) {
    const provider = new LibrariesView(context);
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider('neoLibraries.view', provider, { webviewOptions: { retainContextWhenHidden: true } }),
        vscode.commands.registerCommand('neoLibraries.refresh', () => provider.refresh()),
        vscode.commands.registerCommand('neoLibraries.checkEnvironment', checkEnvironment),
        vscode.languages.registerCodeActionsProvider(['c', 'cpp'], new IncludeActions(), { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
        vscode.commands.registerCommand('neoLibraries.installForInclude', (lib, uri, header) => installForInclude(provider, lib, uri, header)),
        vscode.commands.registerCommand('neoLibraries.openGithubForm', (header) => provider.openGithubForm(header)),
        { dispose: () => provider.runner.cancelAll() }
    );
}

function deactivate() { /* children are stopped by the dispose above */ }

module.exports = { activate, deactivate, LibrariesView, IncludeActions, installForInclude };
