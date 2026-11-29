'use strict';
// C++ Libraries screen. All real work is done by ~/.vscodroid/neolib.py; this file starts it, relays its
// progress and shows the result. Everything coming from the webview is checked again here.

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { Runner, findPython, cleanEnv, scriptPath } = require('./runner');

const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?(\.git)?\/?$/;
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;
const SHA_RE = /^[0-9a-f]{40}$/;

class LibrariesView {
    constructor(context) {
        this.context = context;
        this.runner = new Runner(process.env);
        this.view = null;
        this.progress = {}; // name -> { op, bytes, total }
        this.results = [];  // newest first, { ok, title, log }
        this.status = null;
        this.restoring = false;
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
        this.post({ type: 'state', status: this.status, progress: JSON.parse(JSON.stringify(this.progress)), results: this.results.slice(0, 5), restoring: this.restoring });
    }

    async refresh() {
        this.status = await this.runner.status();
        this.push();
    }

    addResult(ok, title, log) {
        this.results.unshift({ ok, title, log: (log || []).slice(-80).join('\n') });
        this.results = this.results.slice(0, 10);
    }

    async job(name, op, title, args) {
        if (this.restoring || this.runner.busy(name)) {
            this.addResult(false, title + ': already running', []);
            this.push();
            return;
        }
        this.progress[name] = { op, bytes: 0, total: 0 };
        this.push();
        let lastPush = 0;
        const r = await this.runner.run(args, {
            name,
            onProgress: (p) => {
                this.progress[name] = { op, bytes: p.bytes, total: p.total, file: p.file };
                if (Date.now() - lastPush > 250) { lastPush = Date.now(); this.push(); }
            }
        });
        delete this.progress[name];
        if (r.cancelled) this.addResult(false, title + ': cancelled. Nothing was kept.', r.log);
        else if (r.code === 0) this.addResult(true, title + ': done', r.log);
        else this.addResult(false, title + ' failed: ' + friendly(r), r.log);
        await this.refresh();
    }

    async onMessage(m) {
        if (!m || typeof m.type !== 'string') return;
        switch (m.type) {
            case 'ready':
            case 'refresh':
                return this.refresh();
            case 'install':
                if (!NAME_RE.test(String(m.name || ''))) return;
                return this.job(m.name, 'install', 'Install ' + m.name, ['add', m.name]);
            case 'remove':
                if (!NAME_RE.test(String(m.name || ''))) return;
                return this.job(m.name, 'remove', 'Remove ' + m.name, ['remove', m.name]);
            case 'github': {
                const url = String(m.url || '').trim();
                const tag = String(m.tag || '').trim();
                const commit = String(m.commit || '').trim();
                if (!URL_RE.test(url)) return this.bad('The link must look like https://github.com/owner/repo');
                if (!!tag === !!commit) return this.bad('Give a tag or a full commit id, not both and not neither');
                if (tag && (!TAG_RE.test(tag))) return this.bad('That tag has characters that are not allowed');
                if (commit && !SHA_RE.test(commit)) return this.bad('A commit must be the full 40 characters, lowercase');
                let name = String(m.name || '').trim() || url.replace(/\.git\/?$/, '').replace(/\/$/, '').split('/').pop();
                if (!NAME_RE.test(name)) return this.bad('That name has characters that are not allowed');
                const args = ['get', url, name, tag ? '--tag' : '--commit', tag || commit];
                return this.job(name, 'install', 'Get ' + name + ' ' + (tag || commit.slice(0, 12)), args);
            }
            case 'restore':
                if (this.runner.anyBusy() || this.restoring) return this.bad('Wait for the running installs to finish first');
                this.restoring = true;
                this.push();
                {
                    const r = await this.runner.run(['restore'], { name: '@restore', onProgress: (p) => { this.progress['@restore'] = { op: 'restore', bytes: p.bytes, total: p.total, file: p.file }; this.push(); } });
                    delete this.progress['@restore'];
                    this.restoring = false;
                    if (r.cancelled) this.addResult(false, 'Restore cancelled. Libraries already finished stay installed.', r.log);
                    else if (r.code === 0) this.addResult(true, 'Restore finished', r.log);
                    else this.addResult(false, 'Restore failed: ' + friendly(r), r.log);
                    return this.refresh();
                }
            case 'cancel':
                if (typeof m.name === 'string') this.runner.cancel(m.name);
                return;
            default:
        }
    }

    bad(text) {
        this.addResult(false, text, []);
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

function activate(context) {
    const provider = new LibrariesView(context);
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider('neoLibraries.view', provider, { webviewOptions: { retainContextWhenHidden: true } }),
        vscode.commands.registerCommand('neoLibraries.refresh', () => provider.refresh()),
        vscode.commands.registerCommand('neoLibraries.checkEnvironment', checkEnvironment),
        { dispose: () => provider.runner.cancelAll() }
    );
}

function deactivate() { /* children are stopped by the dispose above */ }

module.exports = { activate, deactivate, LibrariesView };
