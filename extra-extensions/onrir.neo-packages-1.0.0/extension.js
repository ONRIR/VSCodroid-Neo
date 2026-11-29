'use strict';
// Packages: a list of pip and npm packages, install and remove, and a quick fix for an import that cannot be
// found. It only runs pip and npm. No dependency resolving of its own, no profiles.

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const logic = require('./logic');
const proc = require('./proc');

let output;
let busy = null; // { cancel }
let provider;
let diagnostics;

function log(line) { if (output) output.appendLine(line); }

function folderOf(uri) {
    if (uri) {
        const f = vscode.workspace.getWorkspaceFolder(uri);
        if (f) return f.uri.fsPath;
    }
    const first = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
    return first ? first.uri.fsPath : (process.env.HOME || undefined);
}

/** The folder npm should work in: the nearest one up from the file that has a package.json, else the workspace folder. */
function npmRoot(uri) {
    const top = folderOf(uri);
    if (uri && uri.scheme === 'file') {
        let dir = path.dirname(uri.fsPath);
        for (let i = 0; i < 12; i++) {
            if (fs.existsSync(path.join(dir, 'package.json'))) return { dir, hasPackageJson: true };
            const up = path.dirname(dir);
            if (up === dir || (top && !dir.startsWith(top))) break;
            dir = up;
        }
    }
    return { dir: top, hasPackageJson: !!top && fs.existsSync(path.join(top, 'package.json')) };
}

async function runJob(manager, verb, spec, cwd, uri) {
    if (!logic.validName(manager, spec)) {
        vscode.window.showErrorMessage('Packages: "' + spec + '" is not a package name pip or npm would accept.');
        return false;
    }
    if (busy) {
        vscode.window.showWarningMessage('Packages: another install or removal is still running.');
        return false;
    }
    const cmd = proc.command(manager, verb, spec, cwd);
    output.show(true);
    log('> ' + manager + ' ' + verb + ' ' + spec + (cwd ? '   (in ' + cwd + ')' : ''));
    const job = proc.run(cmd, cwd, log);
    busy = job;
    const res = await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: manager + ' ' + verb + ' ' + spec,
        cancellable: true,
    }, async (_p, token) => {
        token.onCancellationRequested(() => job.cancel());
        return job.promise;
    });
    busy = null;
    if (res.code === 0) {
        vscode.window.showInformationMessage('Packages: ' + manager + ' ' + verb + ' ' + spec + ' finished.');
    } else if (res.cancelled) {
        vscode.window.showWarningMessage('Packages: stopped. ' + spec + ' may be half done. Press Refresh to see what is installed.');
    } else {
        const tail = String(res.out || '').trim().split('\n').slice(-3).join(' | ').slice(0, 300);
        vscode.window.showErrorMessage('Packages: ' + manager + ' ' + verb + ' ' + spec + ' failed (code ' + res.code + '). ' + tail);
    }
    if (provider) provider.refresh();
    if (manager === 'pip') for (const d of vscode.workspace.textDocuments) checkPython(d);
    return res.code === 0;
}

async function install(manager, spec, uri) {
    if (manager === 'pip') {
        const pipName = spec.replace(/[\[=].*$/, '');
        if (logic.lacksAndroidWheel(pipName)) {
            const pick = await vscode.window.showWarningMessage(
                pipName + ' has a compiled part and, as far as the wheel list shows, no Android build. The install will probably fail, or try to compile it (that needs a compiler, which only the C++ app has). Try anyway?',
                { modal: true }, 'Try anyway');
            if (pick !== 'Try anyway') return false;
        }
        return runJob('pip', 'install', spec, folderOf(uri), uri);
    }
    const root = npmRoot(uri);
    if (!root.hasPackageJson) {
        const pick = await vscode.window.showWarningMessage(
            'There is no package.json here. npm will install ' + spec + ' into ' + (root.dir || 'the home folder') + ' and create one.',
            { modal: true }, 'Install');
        if (pick !== 'Install') return false;
    }
    return runJob('npm', 'install', spec, root.dir, uri);
}

// ---- the list ----

class PackagesProvider {
    constructor() {
        this._emitter = new vscode.EventEmitter();
        this.onDidChangeTreeData = this._emitter.event;
    }

    refresh() { this._emitter.fire(); }

    getTreeItem(el) { return el; }

    async getChildren(el) {
        if (!el) {
            const py = new vscode.TreeItem('Python (pip)', vscode.TreeItemCollapsibleState.Expanded);
            py.contextValue = 'group-pip';
            const js = new vscode.TreeItem('JavaScript (npm, this folder)', vscode.TreeItemCollapsibleState.Expanded);
            js.contextValue = 'group-npm';
            return [py, js];
        }
        if (el.contextValue === 'group-pip') return this.pipItems();
        if (el.contextValue === 'group-npm') return this.npmItems();
        return [];
    }

    async pipItems() {
        const cwd = folderOf();
        const r = await proc.capture(proc.pythonCommand(['-m', 'pip', 'list', '--format=json', '--disable-pip-version-check'], cwd), cwd);
        if (r.code !== 0) return [note('pip is not available: ' + (r.stderr || '').trim().split('\n').pop())];
        const list = logic.parsePipList(r.stdout);
        if (!list.length) return [note('No packages installed')];
        return list.map((p) => {
            const it = new vscode.TreeItem(p.name, vscode.TreeItemCollapsibleState.None);
            it.description = p.version;
            it.contextValue = 'package';
            it.manager = 'pip';
            it.pkg = p.name;
            return it;
        });
    }

    npmItems() {
        const root = npmRoot(vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri);
        if (!root.dir || !root.hasPackageJson) return [note('No package.json in this folder')];
        let pkg;
        try { pkg = JSON.parse(fs.readFileSync(path.join(root.dir, 'package.json'), 'utf8')); } catch (_) { return [note('package.json could not be read')]; }
        const names = Object.assign({}, pkg.dependencies, pkg.devDependencies);
        const keys = Object.keys(names).sort();
        if (!keys.length) return [note('package.json has no dependencies yet')];
        return keys.map((n) => {
            let have = '';
            try { have = JSON.parse(fs.readFileSync(path.join(root.dir, 'node_modules', n, 'package.json'), 'utf8')).version; } catch (_) { have = ''; }
            const it = new vscode.TreeItem(n, vscode.TreeItemCollapsibleState.None);
            it.description = have ? have : 'not installed (' + names[n] + ')';
            it.contextValue = 'package';
            it.manager = 'npm';
            it.pkg = n;
            it.cwd = root.dir;
            return it;
        });
    }
}

function note(text) {
    const it = new vscode.TreeItem(text, vscode.TreeItemCollapsibleState.None);
    it.contextValue = 'note';
    return it;
}

// ---- Python: imports that are not installed ----

let timers = new Map();

function localModuleExists(doc, name) {
    const dirs = new Set([path.dirname(doc.uri.fsPath)]);
    const f = folderOf(doc.uri);
    if (f) { dirs.add(f); dirs.add(path.join(f, 'src')); }
    for (const d of dirs) {
        for (const rel of [name + '.py', name, name + '.pyi']) {
            if (fs.existsSync(path.join(d, rel))) return true;
        }
    }
    return false;
}

async function checkPython(doc) {
    if (!doc || doc.languageId !== 'python' || doc.uri.scheme !== 'file') return;
    if (!vscode.workspace.getConfiguration('neoPackages').get('importSuggestions', true)) { diagnostics.delete(doc.uri); return; }
    const imports = logic.pyImports(doc.getText()).filter((i) => !localModuleExists(doc, i.name));
    if (!imports.length) { diagnostics.delete(doc.uri); return; }
    const names = [...new Set(imports.map((i) => i.name))].slice(0, 60);
    const cwd = folderOf(doc.uri);
    const c = proc.pythonCommand(['-c', logic.CHECK_SCRIPT, ...names], cwd);
    if (c.error) return;
    const r = await proc.capture(c, process.env.HOME || cwd);
    if (r.code !== 0) return;
    let missing;
    try { missing = new Set(JSON.parse(r.stdout.trim())); } catch (_) { return; }
    const list = imports.filter((i) => missing.has(i.name)).map((i) => {
        const range = new vscode.Range(i.line, i.start, i.line, i.end);
        const d = new vscode.Diagnostic(range, 'Module "' + i.name + '" is not installed in this Python.', vscode.DiagnosticSeverity.Warning);
        d.source = 'Neo Packages';
        d.code = 'neo-py-missing';
        return d;
    });
    diagnostics.set(doc.uri, list);
}

function scheduleCheck(doc) {
    if (!doc || doc.languageId !== 'python') return;
    const key = doc.uri.toString();
    clearTimeout(timers.get(key));
    timers.set(key, setTimeout(() => { timers.delete(key); checkPython(doc).catch(() => {}); }, 700));
}

// ---- quick fixes ----

class FixProvider {
    provideCodeActions(doc, range, ctx) {
        if (!vscode.workspace.getConfiguration('neoPackages').get('importSuggestions', true)) return [];
        const actions = [];
        for (const d of ctx.diagnostics) {
            let manager = null;
            let spec = null;
            if (d.source === 'Neo Packages' && d.code === 'neo-py-missing') {
                const m = /Module "([^"]+)"/.exec(d.message);
                if (m) { manager = 'pip'; spec = logic.pipNameFor(m[1]); }
            } else if (['javascript', 'javascriptreact', 'typescript', 'typescriptreact'].includes(doc.languageId)) {
                const code = d.code && typeof d.code === 'object' ? d.code.value : d.code;
                if (String(code) === '2307' || /^Cannot find module/.test(d.message)) {
                    const missing = logic.missingModuleFromMessage(d.message);
                    const pkg = missing && logic.jsPackageFor(missing);
                    if (pkg) { manager = 'npm'; spec = pkg; }
                }
            }
            if (!manager || !spec) continue;
            const a = new vscode.CodeAction(manager + ' install ' + spec, vscode.CodeActionKind.QuickFix);
            a.diagnostics = [d];
            a.command = { command: 'neoPackages.runFix', title: a.title, arguments: [manager, spec, doc.uri] };
            actions.push(a);
        }
        return actions;
    }
}

function activate(context) {
    output = vscode.window.createOutputChannel('Packages');
    diagnostics = vscode.languages.createDiagnosticCollection('neo-packages');
    provider = new PackagesProvider();
    context.subscriptions.push(output, diagnostics,
        vscode.window.registerTreeDataProvider('neoPackages.view', provider),
        vscode.commands.registerCommand('neoPackages.refresh', () => provider.refresh()),
        vscode.commands.registerCommand('neoPackages.install', async () => {
            const pickM = await vscode.window.showQuickPick(
                [{ label: 'pip', description: 'Python' }, { label: 'npm', description: 'JavaScript, installs into the nearest package.json folder' }],
                { placeHolder: 'Which package manager?' });
            if (!pickM) return;
            const name = await vscode.window.showInputBox({
                prompt: pickM.label + ' package name (a version is allowed: ' + (pickM.label === 'pip' ? 'requests==2.32.3' : 'lodash@4') + ')',
                validateInput: (v) => (logic.validName(pickM.label, v) ? null : 'Not a valid package name'),
            });
            if (!name) return;
            const editor = vscode.window.activeTextEditor;
            await install(pickM.label, name.trim(), editor && editor.document.uri);
        }),
        vscode.commands.registerCommand('neoPackages.uninstall', async (item) => {
            if (!item || !item.pkg || !logic.validName(item.manager, item.pkg)) return;
            const pick = await vscode.window.showWarningMessage('Remove ' + item.pkg + ' (' + item.manager + ')?', { modal: true }, 'Remove');
            if (pick !== 'Remove') return;
            await runJob(item.manager, 'uninstall', item.pkg, item.cwd || folderOf(), undefined);
        }),
        vscode.commands.registerCommand('neoPackages.runFix', (manager, spec, uri) => {
            if (!['pip', 'npm'].includes(manager) || !logic.validName(manager, spec)) return;
            return install(manager, spec, uri);
        }),
        vscode.languages.registerCodeActionsProvider(
            [{ language: 'python' }, { language: 'javascript' }, { language: 'javascriptreact' }, { language: 'typescript' }, { language: 'typescriptreact' }],
            new FixProvider(), { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
        vscode.workspace.onDidOpenTextDocument(scheduleCheck),
        vscode.workspace.onDidSaveTextDocument(scheduleCheck),
        vscode.workspace.onDidCloseTextDocument((d) => diagnostics.delete(d.uri)),
        vscode.window.onDidChangeActiveTextEditor(() => provider.refresh()));
    for (const d of vscode.workspace.textDocuments) scheduleCheck(d);
}

function deactivate() { if (busy) busy.cancel(); }

module.exports = { activate, deactivate };
