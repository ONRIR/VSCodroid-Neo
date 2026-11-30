'use strict';
// Search for C++ libraries online: GitHub repositories and the vcpkg list. DISCOVERY ONLY. Nothing here installs or
// runs anything: a result only fills in the "From GitHub" form, and the install goes through the same checked path.
// Requests are made here (the webview may not connect anywhere).

const https = require('https');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const GH_URL = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(\.git)?\/?$/;
const VCPKG_URL = 'https://vcpkg.roundtrip.dev/data/vcpkg-ports.json'; // third party copy of the vcpkg ports
const VCPKG_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const MAX_BODY = 8 * 1024 * 1024;
const GH_GAP_MS = 7000; // GitHub allows 10 search requests a minute without a login

/** The text typed by the user, reduced to what a search needs. */
function cleanQuery(q) {
    return String(q || '').replace(/[^A-Za-z0-9_.+\- ]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
}

function getJson(url, headers, timeoutMs) {
    return new Promise((resolve, reject) => {
        let done = false;
        const fail = (e) => { if (!done) { done = true; reject(e); } };
        const req = https.get(url, { headers: Object.assign({ 'User-Agent': 'VSCodroid-Neo-Libraries', Accept: 'application/json' }, headers || {}) }, (res) => {
            const chunks = []; let size = 0;
            res.on('data', (c) => { size += c.length; if (size > MAX_BODY) { req.destroy(); fail(new Error('answer too large')); return; } chunks.push(c); });
            res.on('end', () => {
                if (done) return;
                done = true;
                let json = null;
                try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) { /* reported by status */ }
                resolve({ status: res.statusCode, headers: res.headers, json });
            });
            res.on('error', fail);
        });
        req.on('error', fail);
        req.setTimeout(timeoutMs || 15000, () => { req.destroy(); fail(new Error('timed out')); });
    });
}

/** Pure: GitHub API answer -> result rows. Only plain https://github.com/owner/repo links are kept. */
function parseGithub(json) {
    const items = (json && Array.isArray(json.items)) ? json.items : [];
    const out = [];
    for (const r of items) {
        if (!r || typeof r.html_url !== 'string' || !GH_URL.test(r.html_url) || r.fork || r.archived) continue;
        out.push({
            src: 'github', name: String(r.full_name || r.name || '').slice(0, 100), about: String(r.description || '').slice(0, 200),
            url: r.html_url.replace(/\.git$/, '').replace(/\/$/, ''), stars: Number(r.stargazers_count) || 0,
            license: r.license && r.license.spdx_id && r.license.spdx_id !== 'NOASSERTION' ? String(r.license.spdx_id).slice(0, 40) : '',
            updated: String(r.pushed_at || '').slice(0, 10)
        });
    }
    return out;
}

/** Pure: the vcpkg JSON -> small rows [name, description, homepage, license]. */
function trimVcpkg(json) {
    const ports = (json && Array.isArray(json.ports)) ? json.ports : [];
    const rows = [];
    for (const p of ports) {
        const m = p && p.manifest;
        if (!m || typeof m.name !== 'string') continue;
        const d = Array.isArray(m.description) ? m.description.join(' ') : String(m.description || '');
        rows.push([m.name, d.slice(0, 200), typeof m.homepage === 'string' ? m.homepage : '', typeof m.license === 'string' ? m.license : '']);
    }
    return rows;
}

/** Pure: search the trimmed vcpkg rows. Name matches come first. */
function searchVcpkg(rows, q, limit) {
    const words = cleanQuery(q).toLowerCase().split(' ').filter(Boolean);
    if (!words.length) return [];
    const scored = [];
    for (const r of rows) {
        const name = r[0].toLowerCase();
        const text = name + ' ' + r[1].toLowerCase();
        if (!words.every((w) => text.includes(w))) continue;
        let score = 0;
        if (name === words.join(' ')) score += 100;
        if (words.every((w) => name.includes(w))) score += 30;
        if (name.startsWith(words[0])) score += 10;
        scored.push([score - name.length / 100, r]);
    }
    scored.sort((a, b) => b[0] - a[0]);
    return scored.slice(0, limit || 15).map(([, r]) => {
        const home = String(r[2] || '').replace(/\.git$/, '').replace(/\/$/, '');
        return { src: 'vcpkg', name: r[0], about: r[1], url: GH_URL.test(home) ? home : '', homepage: GH_URL.test(home) ? '' : home.slice(0, 120), license: r[3].slice(0, 40), stars: 0, updated: '' };
    });
}

class Search {
    constructor(home) {
        this.file = path.join(home || '/tmp', '.vscodroid', 'neo-vcpkg-index.json');
        this.lastGh = 0;
        this.vcpkg = null; // { fetched, rows }
        this.get = getJson;
        this.now = () => Date.now();
    }

    loadCache() {
        if (this.vcpkg) return this.vcpkg;
        try {
            const c = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            if (c && Array.isArray(c.rows) && typeof c.fetched === 'number') this.vcpkg = c;
        } catch (_) { /* no cache yet */ }
        return this.vcpkg;
    }

    /** The vcpkg rows: from the cache when it is under a week old, else downloaded once. A stale copy is used if the download fails. */
    async vcpkgRows(force) {
        const c = this.loadCache();
        const notes = [];
        if (c && !force && this.now() - c.fetched < VCPKG_MAX_AGE_MS) return { rows: c.rows, notes, fetched: c.fetched };
        try {
            const r = await this.get(VCPKG_URL, null, 40000);
            if (r.status !== 200 || !r.json) throw new Error('HTTP ' + r.status);
            const rows = trimVcpkg(r.json);
            if (rows.length < 100) throw new Error('the list looks empty');
            this.vcpkg = { fetched: this.now(), rows };
            try { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.vcpkg)); fs.renameSync(this.file + '.tmp', this.file); } catch (_) { /* cache is optional */ }
            return { rows, notes, fetched: this.vcpkg.fetched };
        } catch (e) {
            if (c) { notes.push('Could not refresh the vcpkg list (' + e.message + '). Showing the copy from ' + new Date(c.fetched).toISOString().slice(0, 10) + '.'); return { rows: c.rows, notes, fetched: c.fetched }; }
            notes.push('Could not download the vcpkg list (' + e.message + '). Check the network.');
            return { rows: [], notes, fetched: 0 };
        }
    }

    async githubSearch(q) {
        const notes = [];
        const wait = GH_GAP_MS - (this.now() - this.lastGh);
        if (wait > 0) { notes.push('GitHub allows about 10 searches a minute without a login. Wait ' + Math.ceil(wait / 1000) + ' s and search again for GitHub results.'); return { items: [], notes }; }
        this.lastGh = this.now();
        const url = 'https://api.github.com/search/repositories?q=' + encodeURIComponent(q + ' language:C++') + '&sort=stars&order=desc&per_page=15';
        try {
            const r = await this.get(url, { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }, 15000);
            if (r.status === 403 || r.status === 429) {
                const reset = Number(r.headers && r.headers['x-ratelimit-reset']);
                notes.push('GitHub says too many searches' + (reset ? ' (try again after ' + new Date(reset * 1000).toISOString().slice(11, 19) + ' UTC)' : '') + '.');
                return { items: [], notes };
            }
            if (r.status !== 200) { notes.push('GitHub search answered HTTP ' + r.status + '.'); return { items: [], notes }; }
            return { items: parseGithub(r.json), notes };
        } catch (e) {
            notes.push('GitHub search failed (' + e.message + ').');
            return { items: [], notes };
        }
    }

    async search(qRaw, opts) {
        const q = cleanQuery(qRaw);
        if (q.length < 2) return { q, items: [], notes: ['Type at least 2 letters.'] };
        const [v, g] = await Promise.all([this.vcpkgRows(opts && opts.refresh), this.githubSearch(q)]);
        const notes = g.notes.concat(v.notes);
        const vc = searchVcpkg(v.rows, q, 12);
        // the same repository from both sources: keep the GitHub row (it has stars), note vcpkg
        const seen = new Set(g.items.map((i) => i.url.toLowerCase()));
        const items = g.items.concat(vc.filter((i) => !i.url || !seen.has(i.url.toLowerCase())));
        return { q, items, notes, vcpkgDate: v.fetched ? new Date(v.fetched).toISOString().slice(0, 10) : '' };
    }
}

/** Newest tags of a repository, asked of git (no API limit). Only a validated github.com link reaches here. */
function listTags(url, env) {
    return new Promise((resolve) => {
        if (!GH_URL.test(url)) { resolve([]); return; }
        let out = ''; let c;
        try { c = spawn('git', ['ls-remote', '--tags', '--refs', url], { env: Object.assign({}, env, { GIT_TERMINAL_PROMPT: '0' }), stdio: ['ignore', 'pipe', 'ignore'] }); } catch (_) { resolve([]); return; }
        const t = setTimeout(() => { try { c.kill('SIGTERM'); } catch (_) { /* gone */ } }, 20000);
        c.stdout.on('data', (d) => { if (out.length < 2000000) out += d; });
        c.on('error', () => { clearTimeout(t); resolve([]); });
        c.on('close', () => { clearTimeout(t); resolve(sortTags(out)); });
    });
}

function versionKey(tag) {
    return (tag.match(/\d+/g) || []).slice(0, 4).map(Number);
}

/** Pure: `git ls-remote --tags --refs` text -> up to 8 tag names, newest version first. */
function sortTags(text) {
    const tags = [];
    for (const line of String(text || '').split('\n')) {
        const m = line.match(/\trefs\/tags\/(\S+)$/);
        if (m && /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(m[1])) tags.push(m[1]);
    }
    const stable = tags.filter((t) => !/(^|[-._])(rc|alpha|beta|pre|preview|dev|nightly|snapshot)(?=$|[-._\d])/i.test(t));
    const use = stable.length ? stable : tags;
    use.sort((a, b) => {
        const x = versionKey(a); const y = versionKey(b);
        for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (y[i] || 0) - (x[i] || 0); if (d) return d; }
        return a < b ? 1 : -1;
    });
    return use.slice(0, 8);
}

module.exports = { Search, cleanQuery, parseGithub, trimVcpkg, searchVcpkg, sortTags, listTags, GH_URL };
