'use strict';
// Starts pip and npm the way the app's own shell does. In the terminal both are shell functions (the real
// scripts sit where Android refuses to run them), so a plain spawn of "pip" or "npm" would fail here.

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

function cleanEnv(base) {
    const env = {};
    for (const [k, v] of Object.entries(base)) {
        if (typeof v !== 'string') continue;
        if (k.startsWith('VSCODE_') || k === 'ELECTRON_RUN_AS_NODE') continue;
        env[k] = v;
    }
    env.PYTHONUNBUFFERED = '1';
    env.PIP_DISABLE_PIP_VERSION_CHECK = '1';
    return env;
}

function onPath(env, name) {
    for (const dir of String(env.PATH || '').split(':').filter(Boolean)) {
        const p = path.join(dir, name);
        try { fs.accessSync(p, fs.constants.X_OK); return p; } catch (_) { /* next */ }
    }
    return null;
}

function prefixDir(env) {
    if (env.PREFIX) return env.PREFIX;
    if (env.HOME) return path.join(env.HOME, '..', 'usr');
    return null;
}

function findPython(env, cwd) {
    for (const rel of ['.venv/bin/python', 'venv/bin/python']) {
        if (!cwd) break;
        const p = path.join(cwd, rel);
        try { fs.accessSync(p, fs.constants.X_OK); return p; } catch (_) { /* next */ }
    }
    return onPath(env, 'python3') || onPath(env, 'python');
}

function findNpm(env) {
    const pre = prefixDir(env);
    const cli = pre ? path.join(pre, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js') : null;
    const node = onPath(env, 'node');
    if (cli && node && fs.existsSync(cli)) return { exe: node, args: [cli, '--prefer-offline'], env: { VSCODROID_PLATFORM_FIX: '1' } };
    const npm = onPath(env, 'npm');
    if (npm) return { exe: npm, args: [], env: {} };
    return null;
}

/** Build the command for pip or npm. Returns { exe, args, env } or { error }. */
function command(manager, verb, spec, cwd, baseEnv) {
    const env = cleanEnv(baseEnv || process.env);
    if (manager === 'pip') {
        const py = findPython(env, cwd);
        if (!py) return { error: 'python3 was not found in this editor process' };
        const args = ['-m', 'pip', verb];
        if (verb === 'uninstall') args.push('-y');
        args.push('--', spec);
        return { exe: py, args, env };
    }
    const npm = findNpm(env);
    if (!npm) return { error: 'npm was not found in this editor process' };
    const args = [...npm.args, verb === 'uninstall' ? 'uninstall' : 'install', spec];
    return { exe: npm.exe, args, env: Object.assign(env, npm.env) };
}

/** python3 with the given arguments, in the folder's venv when it has one. */
function pythonCommand(args, cwd, baseEnv) {
    const env = cleanEnv(baseEnv || process.env);
    const py = findPython(env, cwd);
    if (!py) return { error: 'python3 was not found in this editor process' };
    return { exe: py, args, env };
}

/** Run a command to the end. Resolves { code, out, cancelled }. onLine gets each output line. */
function run(cmd, cwd, onLine) {
    if (cmd.error) return { promise: Promise.resolve({ code: 127, out: cmd.error, cancelled: false }), cancel() {} };
    let child;
    let cancelled = false;
    const promise = new Promise((resolve) => {
        let out = '';
        try {
            child = spawn(cmd.exe, cmd.args, { env: cmd.env, cwd: cwd || undefined, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) {
            resolve({ code: 126, out: String(e && e.message || e), cancelled: false });
            return;
        }
        const feed = (c) => {
            const t = c.toString('utf8');
            out += t;
            if (out.length > 20000) out = out.slice(-20000);
            if (onLine) for (const l of t.split('\n')) if (l.trim()) onLine(l);
        };
        child.stdout.on('data', feed);
        child.stderr.on('data', feed);
        child.on('error', (e) => resolve({ code: 126, out: String(e.message || e), cancelled }));
        child.on('close', (code) => resolve({ code: code === null ? 143 : code, out, cancelled }));
    });
    return { promise, cancel() { cancelled = true; try { child && child.kill('SIGTERM'); } catch (_) { /* gone */ } } };
}

/** Run to the end and give back stdout only (for list and check calls). */
function capture(cmd, cwd) {
    return new Promise((resolve) => {
        if (cmd.error) { resolve({ code: 127, stdout: '', stderr: cmd.error }); return; }
        let stdout = '';
        let stderr = '';
        let child;
        try {
            child = spawn(cmd.exe, cmd.args, { env: cmd.env, cwd: cwd || undefined, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) { resolve({ code: 126, stdout: '', stderr: String(e && e.message || e) }); return; }
        child.stdout.on('data', (c) => { stdout += c; });
        child.stderr.on('data', (c) => { stderr += c; });
        child.on('error', (e) => resolve({ code: 126, stdout, stderr: String(e.message || e) }));
        child.on('close', (code) => resolve({ code: code === null ? 143 : code, stdout, stderr }));
        setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) { /* gone */ } }, 30000).unref();
    });
}

module.exports = { pythonCommand, cleanEnv, findPython, findNpm, command, run, capture, onPath };
