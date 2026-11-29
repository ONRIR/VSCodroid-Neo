'use strict';
// Runs neolib.py as a child process and turns its output into events. No VS Code API in here, so it
// can be tested on a computer. One job per library name; the UI and neolib's own lock both enforce it.

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const LOG_LINES = 300;

function pythonCandidates(env) {
    const out = [];
    if (env.NEOLIB_PYTHON) out.push(env.NEOLIB_PYTHON);
    for (const dir of String(env.PATH || '').split(':').filter(Boolean)) out.push(path.join(dir, 'python3'));
    if (env.PREFIX) out.push(path.join(env.PREFIX, 'bin', 'python3'));
    if (env.HOME) out.push(path.join(env.HOME, '..', 'usr', 'bin', 'python3'));
    return out;
}

function findPython(env) {
    for (const p of pythonCandidates(env)) {
        try {
            fs.accessSync(p, fs.constants.X_OK);
            return p;
        } catch (_) { /* next */ }
    }
    return null;
}

function cleanEnv(base) {
    const env = {};
    for (const [k, v] of Object.entries(base)) {
        if (typeof v !== 'string') continue;
        if (k.startsWith('VSCODE_') || k === 'ELECTRON_RUN_AS_NODE') continue;
        env[k] = v;
    }
    env.PYTHONUNBUFFERED = '1';
    env.NEOLIB_PROGRESS = '1';
    return env;
}

function scriptPath(env) {
    return path.join(env.HOME || '', '.vscodroid', 'neolib.py');
}

class Runner {
    constructor(baseEnv) {
        this.baseEnv = baseEnv || process.env;
        this.jobs = new Map(); // name -> { child, args, log }
    }

    busy(name) {
        return this.jobs.has(name);
    }

    anyBusy() {
        return this.jobs.size > 0;
    }

    /** Run one neolib command to the end. Resolves { code, stdout, stderr, cancelled }. */
    run(args, { name, onProgress, onLine } = {}) {
        const env = cleanEnv(this.baseEnv);
        const py = findPython(env);
        if (!py) return Promise.resolve({ code: 127, stdout: '', stderr: 'python3 was not found in this editor process', cancelled: false });
        const script = scriptPath(env);
        if (!fs.existsSync(script)) {
            return Promise.resolve({ code: 127, stdout: '', stderr: script + ' does not exist', cancelled: false });
        }
        if (name && this.jobs.has(name)) {
            return Promise.resolve({ code: 125, stdout: '', stderr: name + ' is already being changed', cancelled: false });
        }
        return new Promise((resolve) => {
            let child;
            try {
                child = spawn(py, [script, ...args], { env, cwd: env.HOME || undefined, stdio: ['ignore', 'pipe', 'pipe'] });
            } catch (err) {
                resolve({ code: 126, stdout: '', stderr: String(err && err.message || err), cancelled: false });
                return;
            }
            const job = { child, args, log: [], cancelled: false };
            if (name) this.jobs.set(name, job);
            let stdout = '';
            let stderr = '';
            const feed = (chunk, isErr) => {
                const text = chunk.toString('utf8');
                if (isErr) stderr += text; else stdout += text;
                for (const line of text.split('\n')) {
                    if (!line) continue;
                    if (line.startsWith('@@progress\t')) {
                        const p = line.split('\t');
                        if (onProgress) onProgress({ file: p[1], bytes: Number(p[2]) || 0, total: Number(p[3]) || 0 });
                        continue;
                    }
                    job.log.push(line);
                    if (job.log.length > LOG_LINES) job.log.shift();
                    if (onLine) onLine(line);
                }
            };
            child.stdout.on('data', (c) => feed(c, false));
            child.stderr.on('data', (c) => feed(c, true));
            const finish = (code, err) => {
                if (name) this.jobs.delete(name);
                resolve({ code: code === null ? 143 : code, stdout, stderr: err ? String(err.message || err) : stderr, cancelled: job.cancelled, log: job.log });
            };
            child.on('error', (err) => finish(126, err));
            child.on('close', (code) => finish(code));
        });
    }

    /** SIGTERM first: neolib removes its half-written files on it. SIGKILL only if it does not stop. */
    cancel(name) {
        const job = this.jobs.get(name);
        if (!job) return false;
        job.cancelled = true;
        try { job.child.kill('SIGTERM'); } catch (_) { /* gone already */ }
        setTimeout(() => {
            if (this.jobs.get(name) === job) {
                try { job.child.kill('SIGKILL'); } catch (_) { /* gone */ }
            }
        }, 5000).unref();
        return true;
    }

    cancelAll() {
        for (const name of [...this.jobs.keys()]) this.cancel(name);
    }

    async status() {
        const r = await this.run(['status']);
        if (r.code !== 0) return { error: r.stderr || r.stdout || 'neolib failed' };
        try {
            return JSON.parse(r.stdout.trim());
        } catch (e) {
            return { error: 'neolib status was not valid JSON' };
        }
    }
}

module.exports = { Runner, findPython, cleanEnv, scriptPath };
