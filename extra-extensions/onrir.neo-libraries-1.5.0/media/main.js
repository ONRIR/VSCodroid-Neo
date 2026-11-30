(function () {
    'use strict';
    const api = acquireVsCodeApi();
    const app = document.getElementById('app');
    let state = { status: null, progress: {}, history: [], restoring: false };
    let confirming = null;
    const form = { url: '', tag: '', commit: '', name: '', search: '', note: '', historyOpen: true, q: '' };
    let found = { searching: false, q: '', items: null, notes: [], vcpkgDate: '' };
    let tagList = { url: '', tags: null };

    // What each library needs, for display only. Checked by compiling the pinned headers with g++ 11
    // (C++ standard) and from the Termux package list (extra packages neolib also downloads).
    const INFO = {
        'argparse': { kind: 'Header-only', std: 'C++17 or newer', needs: 'nothing else' },
        'cli11': { kind: 'Header-only', std: 'C++11 or newer', needs: 'nothing else' },
        'cpp-httplib': { kind: 'Header-only', std: 'C++11 or newer', needs: 'plain http only; https needs OpenSSL, not included' },
        'cxxopts': { kind: 'Header-only', std: 'C++11 or newer', needs: 'nothing else' },
        'fmt': { kind: 'Header-only', std: 'C++11 or newer', needs: 'nothing else' },
        'nlohmann-json': { kind: 'Header-only', std: 'C++11 or newer', needs: 'nothing else' },
        'spdlog': { kind: 'Header-only', std: 'C++11 or newer', needs: 'nothing else' },
        'eigen': { kind: 'Header-only', std: 'C++14 or newer', needs: 'nothing else' },
        'boost': { kind: 'Headers + compiled parts', std: 'depends on the Boost part you use', needs: 'also downloads libandroid-wordexp; compiled parts need -lboost_...' },
        'libpng': { kind: 'Compiled C library', std: 'C library, any C++ standard', needs: 'zlib (already in the app); link -lpng16' },
        'libjpeg-turbo': { kind: 'Compiled C library', std: 'C library, any C++ standard', needs: 'nothing else; link -ljpeg' },
        'freetype': { kind: 'Compiled C library', std: 'C library, any C++ standard', needs: 'also downloads brotli and libpng; link -lfreetype' },
        'libsodium': { kind: 'Compiled C library', std: 'C library, any C++ standard', needs: 'nothing else; link -lsodium' }
    };

    function el(tag, props, ...kids) {
        const e = document.createElement(tag);
        if (props) {
            for (const [k, v] of Object.entries(props)) {
                if (k === 'class') e.className = v;
                else if (k === 'text') e.textContent = v;
                else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
                else if (v === true) e.setAttribute(k, '');
                else if (v !== false && v != null) e.setAttribute(k, v);
            }
        }
        for (const k of kids) if (k) e.append(k);
        return e;
    }
    const mb = (n) => n >= 1073741824 ? (n / 1073741824).toFixed(1) + ' GB' : (n / 1048576).toFixed(1) + ' MB';
    const btn = (text, fn, cls, disabled) => el('button', { text, class: cls || '', disabled: !!disabled, onclick: fn });
    const send = (m) => api.postMessage(m);

    function busyAny() { return state.restoring || Object.keys(state.progress).length > 0; }

    function progressRow(name, p) {
        const label = p.op === 'remove' ? 'Removing' : p.op === 'restore' ? 'Restoring' : 'Installing';
        const known = p.total > 0;
        const bar = el('div', { class: 'bar' + (known ? '' : ' spin') }, el('i', known ? { style: 'width:' + Math.min(100, Math.round(100 * p.bytes / p.total)) + '%' } : null));
        return el('div', { class: 'row' },
            el('div', { class: 'top' }, el('span', { class: 'name', text: label + ' ' + (name === '@restore' ? 'from lock' : name) }),
                btn('Cancel', () => send({ type: 'cancel', name }), 'secondary')),
            bar,
            el('div', { class: 'sub', text: p.bytes ? (known ? (p.bytes / 1048576).toFixed(1) + ' / ' + mb(p.total) + ', ' + Math.min(100, Math.round(100 * p.bytes / p.total)) + '%' : mb(p.bytes) + ' downloaded (size not announced)') + (p.file ? ' (' + p.file.slice(0, 24) + ')' : '') : 'working...' }));
    }

    function render() {
        const s = state.status;
        const kids = [];
        const head = el('div', { class: 'top' }, el('span', { class: 'name', text: 'C++ Libraries' }), btn('Refresh', () => send({ type: 'refresh' }), 'secondary'));
        kids.push(head);
        if (!s) { kids.push(el('div', { class: 'note', text: 'Loading...' })); }
        else if (s.error) {
            kids.push(el('div', { class: 'msg err', text: 'The library manager could not start: ' + s.error }));
            kids.push(el('div', { class: 'note', text: 'Run "C++ Libraries: Check environment" from the command palette.' }));
        }

        const names = Object.keys(state.progress);
        if (names.length) {
            kids.push(el('h2', { text: 'Working' }));
            for (const n of names) kids.push(progressRow(n, state.progress[n]));
        }
        if (state.history.length) {
            const box = el('details', { class: 'hist', open: form.historyOpen, ontoggle: (ev) => { form.historyOpen = ev.target.open; } },
                el('summary', { class: 'h2', text: 'Recent operations (' + state.history.length + ')' }));
            kids.push(box);
            for (const e of state.history) {
                const busy = !!state.progress[e.lib] || state.restoring;
                const what = (e.lib || 'libraries') + (e.tag ? ' (' + e.tag + ')' : '');
                const verb = e.op === 'remove' ? 'remove' : e.op === 'restore' ? 'restore' : 'install';
                let text;
                if (e.state === 'done') text = e.op === 'remove' ? 'Removed ' + what : e.op === 'restore' ? 'Restore finished' : 'Installed ' + what;
                else if (e.state === 'cancelled') text = e.op === 'restore' ? 'Restore was cancelled' : 'Install of ' + what + ' was cancelled. Nothing was kept.';
                else if (e.state === 'interrupted') text = (e.op === 'restore' ? 'Restore' : 'Install of ' + what) + ' was interrupted because the app closed. ' + (e.present ? 'The library is installed now.' : (e.op === 'install' ? 'It is not installed. Try again.' : 'Check the lists below.'));
                else text = e.op === 'input' ? e.reason : 'Could not ' + verb + ' ' + what + ': ' + (e.reason || 'unknown error');
                const label = { done: 'Done', failed: 'Failed', cancelled: 'Cancelled', interrupted: 'Needs retry' }[e.state] || e.state;
                const when = new Date(e.ts).toLocaleString([], { hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' });
                const row = el('div', { class: 'msg' + (e.state === 'done' ? '' : ' err') },
                    el('div', { class: 'top' }, el('span', { class: 'badge', text: label }), el('span', { class: 'sub', text: when })),
                    el('div', { text }),
                    e.log ? el('details', null, el('summary', { text: 'Technical details' }), el('pre', { class: 'mono', text: e.log })) : null);
                if (e.retry && !e.present && e.state !== 'done' && e.op !== 'input') {
                    row.append(el('div', { class: 'actions' }, btn('Retry', () => send(e.retry), 'secondary', busy)));
                }
                box.append(row);
            }
            box.append(el('div', { class: 'actions' }, btn('Clear history', () => send({ type: 'clearHistory' }), 'secondary')));
            box.append(el('div', { class: 'note', text: 'Clear history only removes this list. Installed libraries, the download cache and the lock file are not touched.' }));
        }
        if (s && !s.error) {
            const installedNames = new Set(s.installed.map((i) => i.name));
            kids.push(el('h2', { text: 'Installed' }));
            if (!s.installed.length) kids.push(el('div', { class: 'note', text: 'Nothing installed yet.' }));
            for (const i of s.installed) {
                const busy = !!state.progress[i.name] || state.restoring;
                const info = INFO[i.name];
                const sub = [i.version, i.commit ? 'commit ' + i.commit.slice(0, 12) : '', i.source === 'unknown' ? 'installed before the lock file' : i.source].filter(Boolean).join(' | ');
                const row = el('div', { class: 'row' },
                    el('div', { class: 'top' }, el('span', { class: 'name', text: i.name }),
                        i.verified === 'archive-sha256' ? el('span', { class: 'badge', text: 'sha256 recorded' }) : i.verified ? el('span', { class: 'badge', text: 'verified' }) : el('span', { class: 'badge', text: 'not verified' })),
                    el('div', { class: 'sub mono', text: sub }),
                    info ? el('div', { class: 'sub', text: info.kind + ' | ' + info.std }) : null);
                const actions = el('div', { class: 'actions' });
                if (confirming === i.name) {
                    actions.append(btn('Yes, remove', () => { confirming = null; send({ type: 'remove', name: i.name }); }, 'danger', busy), btn('No', () => { confirming = null; render(); }, 'secondary'));
                } else {
                    actions.append(btn('Remove', () => { confirming = i.name; render(); }, 'secondary', busy));
                    const lk = s.lock.find((l) => l.name === i.name);
                    if (lk && lk.source === 'github-archive') {
                        actions.append(btn('Other tag', () => { form.url = lk.repo_url; form.name = ''; form.tag = ''; form.commit = ''; render(); const t = document.getElementById('f-tag'); if (t) t.focus(); }, 'secondary', busy));
                    }
                }
                row.append(actions);
                kids.push(row);
            }

            kids.push(el('h2', { text: 'Available' }));
            kids.push(el('input', { id: 'f-search', type: 'search', value: form.search, placeholder: 'Search libraries', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false',
                oninput: (e) => { form.search = e.target.value; render(); } }));
            const q = form.search.trim().toLowerCase();
            const list = s.available.filter((a) => !installedNames.has(a.name)).filter((a) => {
                if (!q) return true;
                const inf = INFO[a.name] || {};
                return (a.name + ' ' + a.about + ' ' + (inf.kind || '') + ' ' + (inf.std || '') + ' ' + (inf.needs || '')).toLowerCase().includes(q);
            });
            if (!list.length) kids.push(el('div', { class: 'note', text: q ? 'Nothing matches "' + form.search + '".' : 'Everything in the list is installed.' }));
            for (const a of list) {
                const busy = !!state.progress[a.name] || state.restoring;
                const inf = INFO[a.name] || { kind: a.kind === 'native' ? 'Compiled library' : 'Header-only', std: '', needs: '' };
                kids.push(el('div', { class: 'row' },
                    el('div', { class: 'top' }, el('span', { class: 'name', text: a.name }), el('span', { class: 'badge', text: inf.kind })),
                    el('div', { class: 'sub', text: a.about }),
                    inf.std ? el('div', { class: 'sub', text: 'Needs: ' + inf.std + '. ' + (inf.needs ? 'Also: ' + inf.needs + '.' : '') }) : null,
                    el('div', { class: 'actions' }, btn('Install', () => send({ type: 'install', name: a.name }), '', busy))));
            }

            kids.push(el('h2', { text: 'Search online' }));
            const doSearch = (refresh) => { if (form.q.trim().length < 2 || found.searching) return; found.searching = true; found.items = null; found.notes = []; send({ type: 'search', q: form.q, refresh: refresh === true }); render(); };
            kids.push(el('input', { id: 'f-q', type: 'search', value: form.q, placeholder: 'Search GitHub and vcpkg (for example json)', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false',
                oninput: (e) => { form.q = e.target.value; }, onkeydown: (e) => { if (e.key === 'Enter') doSearch(false); } }));
            kids.push(el('div', { class: 'actions' }, btn(found.searching ? 'Searching...' : 'Search', () => doSearch(false), '', found.searching), btn('Refresh vcpkg list', () => doSearch(true), 'secondary', found.searching)));
            for (const n of found.notes) kids.push(el('div', { class: 'note', text: n }));
            if (found.items) {
                if (!found.items.length) kids.push(el('div', { class: 'note', text: 'Nothing found for "' + found.q + '".' }));
                for (const it of found.items) {
                    const meta = [it.src === 'github' ? 'GitHub' : 'vcpkg', it.stars ? it.stars + ' stars' : '', it.license, it.updated ? 'updated ' + it.updated : ''].filter(Boolean).join(' | ');
                    kids.push(el('div', { class: 'row' },
                        el('div', { class: 'top' }, el('span', { class: 'name', text: it.name }), el('span', { class: 'badge', text: 'not verified' })),
                        el('div', { class: 'sub', text: it.about }),
                        el('div', { class: 'sub', text: meta }),
                        it.url ? null : el('div', { class: 'sub', text: 'No GitHub link' + (it.homepage ? ': ' + it.homepage : '') + '. Not installable from here.' }),
                        it.url ? el('div', { class: 'actions' }, btn('Use this repository', () => {
                            form.url = it.url; form.tag = ''; form.commit = ''; form.name = '';
                            form.note = it.name + ' is from an online search and is not verified. Pick a tag, then press Install from GitHub. Many libraries here need compiling and will not work from headers alone.';
                            tagList = { url: it.url, tags: null }; send({ type: 'tags', url: it.url }); render();
                            const g = document.getElementById('f-url'); if (g) g.scrollIntoView();
                        }, 'secondary', state.restoring)) : null));
                }
                if (found.vcpkgDate) kids.push(el('div', { class: 'note', text: 'vcpkg names come from a copy of the vcpkg list made on ' + found.vcpkgDate + ' (third-party site vcpkg.roundtrip.dev). They only point to a project; the install is the same checked GitHub install.' }));
            }

            kids.push(el('h2', { text: 'From GitHub' }));
            const field = (id, label, key, ph) => [el('label', { for: id, text: label }),
                el('input', { id, value: form[key], placeholder: ph, autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', oninput: (e) => { form[key] = e.target.value; } })];
            const ghName = form.name || (form.url.replace(/\.git\/?$/, '').replace(/\/$/, '').split('/').pop() || 'name');
            const gh = el('div', { class: 'row' },
                form.note ? el('div', { class: 'note', text: form.note }) : null,
                ...field('f-url', 'Repository link', 'url', 'https://github.com/owner/repo'),
                ...field('f-tag', 'Tag (for example v1.2.3)', 'tag', 'v1.2.3'),
                tagList.url === form.url && tagList.tags && tagList.tags.length ? el('div', { class: 'actions' }, ...tagList.tags.map((t) => btn(t, () => { form.tag = t; form.commit = ''; render(); }, 'secondary'))) : null,
                tagList.url === form.url && tagList.tags && !tagList.tags.length ? el('div', { class: 'note', text: 'No tags found for this repository. Use a full commit id.' }) : null,
                ...field('f-commit', 'or full commit id (40 characters)', 'commit', ''),
                ...field('f-name', 'Folder name (optional)', 'name', ghName),
                el('div', { class: 'note', text: 'Downloads that one version as an archive. The real commit is looked up, recorded and shown above. Nothing runs until you press Install.' }),
                el('div', { class: 'actions' }, btn('Install from GitHub', () => send({ type: 'github', url: form.url, tag: form.tag, commit: form.commit, name: form.name }), '', state.restoring)));
            kids.push(gh);

            kids.push(el('h2', { text: 'Lock file (neo-libraries.lock)' }));
            if (!s.lock.length) kids.push(el('div', { class: 'note', text: 'Empty. Libraries you install are saved to it automatically.' }));
            for (const l of s.lock) {
                const here = installedNames.has(l.name);
                kids.push(el('div', { class: 'row' }, el('div', { class: 'top' }, el('span', { class: 'name', text: l.name }), el('span', { class: 'badge', text: here ? 'installed' : 'missing' })),
                    el('div', { class: 'sub mono', text: [l.source, l.version, l.commit ? l.commit.slice(0, 12) : ''].filter(Boolean).join(' | ') })));
            }
            kids.push(el('div', { class: 'note', text: 'The lock is saved each time you install or remove. Restore installs the ones marked missing and checks each archive against its recorded sha256.' }));
            kids.push(el('div', { class: 'actions' }, btn('Restore from lock', () => send({ type: 'restore' }), '', busyAny() || !s.lock.some((l) => !installedNames.has(l.name)))));

            kids.push(el('h2', { text: 'Storage' }));
            kids.push(el('div', { class: 'row' },
                el('div', { class: 'sub', text: 'Free space: ' + mb(s.free_bytes) }),
                el('div', { class: 'sub', text: 'Download cache: ' + mb(s.cache.bytes) + ' in ' + s.cache.files + ' files' }),
                el('div', { class: 'sub mono', text: s.libs_dir })));
        }
        // keep the cursor in the form while it re-renders
        const active = document.activeElement && document.activeElement.id;
        const selStart = document.activeElement && document.activeElement.selectionStart;
        app.replaceChildren(...kids);
        if (active) {
            const e = document.getElementById(active);
            if (e) { e.focus(); try { e.setSelectionRange(selStart, selStart); } catch (_) { /* not a text field */ } }
        }
    }

    window.addEventListener('message', (ev) => {
        const m = ev.data;
        if (m && m.type === 'state') { state = m; render(); }
        if (m && m.type === 'searching') { found.searching = true; render(); }
        if (m && m.type === 'searchResult') { found = { searching: false, q: m.q, items: m.items || [], notes: m.notes || [], vcpkgDate: m.vcpkgDate || '' }; render(); }
        if (m && m.type === 'tagsResult') { if (m.url === tagList.url) { tagList.tags = m.tags || []; render(); } }
        if (m && m.type === 'openGithub') {
            form.url = ''; form.tag = ''; form.commit = ''; form.name = '';
            form.note = m.header ? '"' + m.header + '" is not in the known list. Paste the repository link, then a tag or a full commit.' : '';
            render(); const u = document.getElementById('f-url'); if (u) u.focus();
        }
    });
    render();
    send({ type: 'ready' });
})();
