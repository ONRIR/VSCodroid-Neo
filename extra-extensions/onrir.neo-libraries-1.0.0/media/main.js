(function () {
    'use strict';
    const api = acquireVsCodeApi();
    const app = document.getElementById('app');
    let state = { status: null, progress: {}, results: [], restoring: false };
    let confirming = null;
    const form = { url: '', tag: '', commit: '', name: '' };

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
            el('div', { class: 'sub', text: p.bytes ? mb(p.bytes) + (known ? ' of ' + mb(p.total) : ' downloaded') + (p.file ? ' (' + p.file.slice(0, 24) + ')' : '') : 'working...' }));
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
        if (state.results.length) {
            kids.push(el('h2', { text: 'Messages' }));
            for (const r of state.results) {
                kids.push(el('div', { class: 'msg' + (r.ok ? '' : ' err') }, el('div', { text: r.title }),
                    r.log ? el('details', null, el('summary', { text: 'Technical details' }), el('pre', { class: 'mono', text: r.log })) : null));
            }
        }
        if (s && !s.error) {
            const installedNames = new Set(s.installed.map((i) => i.name));
            kids.push(el('h2', { text: 'Installed' }));
            if (!s.installed.length) kids.push(el('div', { class: 'note', text: 'Nothing installed yet.' }));
            for (const i of s.installed) {
                const busy = !!state.progress[i.name] || state.restoring;
                const sub = [i.version, i.commit ? 'commit ' + i.commit.slice(0, 12) : '', i.source === 'unknown' ? 'installed before the lock file' : i.source].filter(Boolean).join(' | ');
                const row = el('div', { class: 'row' },
                    el('div', { class: 'top' }, el('span', { class: 'name', text: i.name }),
                        i.verified === 'archive-sha256' ? el('span', { class: 'badge', text: 'sha256 recorded' }) : i.verified ? el('span', { class: 'badge', text: 'verified' }) : el('span', { class: 'badge', text: 'not verified' })),
                    el('div', { class: 'sub mono', text: sub }));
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
            for (const a of s.available) {
                const have = installedNames.has(a.name);
                const busy = !!state.progress[a.name] || state.restoring;
                kids.push(el('div', { class: 'row' },
                    el('div', { class: 'top' }, el('span', { class: 'name', text: a.name }), el('span', { class: 'badge', text: a.kind })),
                    el('div', { class: 'sub', text: a.about }),
                    el('div', { class: 'actions' }, btn(have ? 'Installed' : 'Install', () => send({ type: 'install', name: a.name }), '', have || busy))));
            }

            kids.push(el('h2', { text: 'From GitHub' }));
            const field = (id, label, key, ph) => [el('label', { for: id, text: label }),
                el('input', { id, value: form[key], placeholder: ph, autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', oninput: (e) => { form[key] = e.target.value; } })];
            const ghName = form.name || (form.url.replace(/\.git\/?$/, '').replace(/\/$/, '').split('/').pop() || 'name');
            const gh = el('div', { class: 'row' },
                ...field('f-url', 'Repository link', 'url', 'https://github.com/owner/repo'),
                ...field('f-tag', 'Tag (for example v1.2.3)', 'tag', 'v1.2.3'),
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
    });
    render();
    send({ type: 'ready' });
})();
