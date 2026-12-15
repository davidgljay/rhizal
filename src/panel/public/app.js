// Rhizal admin panel. Plain browser JavaScript, no build step. Every value from the
// server is put on the page as text (never as HTML).
(function () {
    'use strict';

    // ---------- small helpers ----------
    function el(tag, attrs) {
        const node = document.createElement(tag);
        const kids = Array.prototype.slice.call(arguments, 2);
        if (attrs) {
            for (const k of Object.keys(attrs)) {
                const v = attrs[k];
                if (v === null || v === undefined || v === false) continue;
                if (k === 'class') node.className = v;
                else if (k === 'style') node.style.cssText = v; // CSSOM, allowed by the page's CSP
                else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
                else if (k === 'value') node.value = v;
                else if (k === 'checked' || k === 'disabled' || k === 'selected') node[k] = !!v;
                else node.setAttribute(k, v === true ? '' : String(v));
            }
        }
        append(node, kids);
        return node;
    }
    function append(node, kids) {
        for (const kid of kids) {
            if (kid === null || kid === undefined || kid === false) continue;
            if (Array.isArray(kid)) append(node, kid);
            else node.appendChild(kid instanceof Node ? kid : document.createTextNode(String(kid)));
        }
    }
    function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); return node; }
    function date(iso, withTime) {
        if (!iso) return '—';
        const d = new Date(iso);
        const opts = withTime ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' } : { month: 'short', day: 'numeric', year: 'numeric' };
        return d.toLocaleString(undefined, opts);
    }
    function days_since(iso) { return Math.floor((Date.now() - Date.parse(iso)) / 86400000); }
    function toast(text) {
        const t = el('div', { class: 'toast', role: 'status' }, text);
        document.body.appendChild(t);
        setTimeout(() => t.remove(), 4000);
    }
    function plural(n, one, many) { return n + ' ' + (n === 1 ? one : (many || one + 's')); }

    async function call(method, path, body) {
        const opts = { method, headers: {}, credentials: 'same-origin' };
        if (method !== 'GET') {
            opts.headers['Content-Type'] = 'application/json';
            opts.headers['X-Rhizal-Panel'] = '1';
            opts.body = JSON.stringify(body || {});
        }
        const res = await fetch(path, opts);
        let data = {};
        try { data = await res.json(); } catch (e) { data = {}; }
        if (res.status === 401 && path !== '/api/login') {
            const was_signed_in = !!state.me;
            state.me = null;
            render_login(was_signed_in ? 'Your session ended. Send #login to the bot for a new code.' : null);
            throw new Error('Signed out');
        }
        if (!res.ok) {
            const err = new Error(data.error || 'Something went wrong.');
            err.status = res.status;
            throw err;
        }
        return data;
    }

    const state = { me: null, timers: [] };
    const app = document.getElementById('app');

    function stop_timers() { state.timers.forEach(clearInterval); state.timers = []; }

    // ---------- sign in ----------
    function render_login(message) {
        stop_timers();
        app.className = '';
        const error = el('div', { class: 'notice warn', role: 'alert', hidden: !message }, message || '');
        const input = el('input', { id: 'code', class: 'code-input', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '7', placeholder: '000 000', required: true });
        const button = el('button', { type: 'submit' }, 'Sign in');
        const form = el('form', { onsubmit: async (e) => {
            e.preventDefault();
            button.disabled = true;
            try {
                await call('POST', '/api/login', { code: input.value });
                await boot();
            } catch (err) {
                error.hidden = false;
                error.textContent = err.message;
                button.disabled = false;
                input.select();
            }
        } }, el('label', { for: 'code' }, 'Code from Signal'), input, button, error);
        clear(app).appendChild(el('div', { class: 'login' },
            el('section', { class: 'blue', 'aria-label': 'How it looks in Signal' },
                el('b', null, 'Rhizal admin panel'),
                el('div', { class: 'bubble me' }, '#login'),
                el('div', { class: 'bubble bot' }, 'Your admin panel code is 482 913. It works once, for 10 minutes.'),
                el('p', null, 'No passwords: your Signal account is the key.')),
            el('section', { class: 'form' },
                el('h1', null, 'Sign in to the panel'),
                el('ol', null,
                    el('li', null, 'Open your Signal chat with the Rhizal bot.'),
                    el('li', null, 'Send ', el('b', null, '#login'), '.'),
                    el('li', null, 'Type the 6-digit code it sends you below.')),
                form,
                el('p', { class: 'hint' }, 'Only members with announcement, onboarding or scripts permission can sign in.'))));
        input.focus();
    }

    // ---------- layout ----------
    const PAGES = [
        { id: 'members', label: 'Members', area: 'members', perm: 'onboarding' },
        { id: 'scripts', label: 'Scripts', area: 'scripts', perm: 'scripts' },
        { id: 'announcements', label: 'Announcements', area: 'announcements', perm: 'announcement' },
        { id: 'audit', label: 'Audit log', area: 'audit', perm: 'organizers' },
    ];

    function shell(active) {
        stop_timers();
        app.className = '';
        const me = state.me;
        const nav = el('nav', { 'aria-label': 'Panel sections' }, PAGES.filter(p => me.areas.includes(p.area)).map(p =>
            el('a', { href: '#/' + p.id, class: p.id === active ? 'on' : null, 'aria-current': p.id === active ? 'page' : null }, p.label)));
        const main = el('main', { id: 'main' });
        clear(app).appendChild(el('div', { class: 'shell' },
            el('aside', { class: 'side' },
                el('div', { class: 'brand' }, el('b', null, 'Rhizal'), el('div', null, me.community)),
                nav,
                el('div', { class: 'who' },
                    el('b', null, me.name || 'You'),
                    el('div', null, me.permissions.map(p => el('span', { class: 'chip' }, p))),
                    el('div', null, 'Session ends ' + date(me.session_expires_at, true)),
                    el('button', { type: 'button', onclick: () => sign_out(false) }, 'Sign out'),
                    el('button', { type: 'button', onclick: () => sign_out(true) }, 'Sign out everywhere'))),
            main));
        return main;
    }

    async function sign_out(everywhere) {
        try { await call('POST', '/api/logout', { everywhere }); } catch (e) { /* already out */ }
        state.me = null;
        render_login(everywhere ? 'Signed out of every session.' : 'Signed out.');
    }

    function page_head(title, sub, right) {
        return el('div', { class: 'head' }, el('div', null, el('h1', null, title), sub ? el('p', { class: 'sub' }, sub) : null), right || null);
    }

    function failure(main, err) {
        if (err.message === 'Signed out') return;
        append(main, [el('div', { class: 'notice warn', role: 'alert' }, err.message)]);
    }

    // ---------- members ----------
    async function members_page(main, params) {
        const filter = params.get('filter') || 'stuck';
        const q = params.get('q') || '';
        const data = await call('GET', '/api/members?filter=' + encodeURIComponent(filter) + '&q=' + encodeURIComponent(q));
        const search = el('input', { id: 'msearch', type: 'search', value: q, placeholder: 'Search by name', style: 'width:240px' });
        const form = el('form', { role: 'search', onsubmit: (e) => { e.preventDefault(); go('members', { filter, q: search.value }); } },
            el('label', { for: 'msearch', class: 'vh' }, 'Search members by name'), search);
        const sub = data.counts.stuck ? plural(data.counts.stuck, 'person is', 'people are') + ' stuck in onboarding (more than 3 days).' : 'Nobody is stuck in onboarding.';
        main.appendChild(page_head('Members', sub, form));
        const filters = [['all', 'All', data.counts.all], ['stuck', 'Stuck in onboarding', data.counts.stuck], ['week', 'Joined this week', data.counts.week], ['opted_out', 'Opted out of announcements', data.counts.opted_out]];
        main.appendChild(el('div', { class: 'bar', role: 'group', 'aria-label': 'Filter' }, filters.map(([id, label, n]) =>
            el('button', { type: 'button', class: id === data.filter ? 'small' : 'small ghost', 'aria-pressed': id === data.filter ? 'true' : 'false', onclick: () => go('members', { filter: id, q }) }, label + ' ' + n))));
        const detail = el('aside', { class: 'card grow2', 'aria-label': 'Selected member' }, el('p', { class: 'hint' }, 'Choose a member to see their details.'));
        const rows = data.members.map(m => {
            const onboarding = m.step === 'done' ? el('span', { class: 'chip ok' }, 'Done')
                : el('span', { class: 'chip warn' }, 'Step ' + m.step + ' · ' + plural(days_since(m.joined), 'day'));
            const tr = el('tr', { class: 'pick', tabindex: '0', onclick: () => select(), onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(); } } },
                el('td', null, el('b', null, m.name)), el('td', null, date(m.joined)), el('td', null, onboarding),
                el('td', null, (m.roles || []).map(r => el('span', { class: 'chip grey' }, r)), m.opted_out ? el('span', { class: 'chip grey' }, 'no announcements') : null),
                el('td', null, date(m.last_contact)));
            function select() {
                Array.prototype.forEach.call(tr.parentNode.children, r => r.classList.remove('sel'));
                tr.classList.add('sel');
                show_member(detail, m.id, () => go('members', { filter, q }));
            }
            return tr;
        });
        const table = el('div', { class: 'scroll grow3' }, el('table', null,
            el('thead', null, el('tr', null, ['Name', 'Joined', 'Onboarding', 'Roles', 'Last contact'].map(h => el('th', { scope: 'col' }, h)))),
            el('tbody', null, rows.length ? rows : el('tr', null, el('td', { colspan: '5' }, 'No members match.')))));
        main.appendChild(el('div', { class: 'row' }, table, detail));
    }

    async function show_member(box, id, refresh) {
        clear(box).appendChild(el('p', { class: 'hint' }, 'Loading…'));
        let m;
        try { m = await call('GET', '/api/members/' + id); } catch (err) { clear(box).appendChild(el('div', { class: 'notice warn' }, err.message)); return; }
        clear(box);
        const status = el('div', { role: 'status', class: 'hint' });
        box.appendChild(el('div', null, el('h2', null, m.name || 'No name yet'),
            el('p', { class: 'hint' }, 'Joined ' + date(m.joined) + ' · ' + (m.step === 'done' ? 'onboarding done' : 'on step ' + m.step + (m.script ? ' of ' + m.script : '')) + ' · ' + ((m.roles || []).length ? m.roles.join(', ') : 'no roles'))));
        const fields = {};
        const dl = el('dl', null);
        [['name', 'Name'], ['informal_name', 'Informal name'], ['location', 'Location']].forEach(([k, label]) => {
            fields[k] = el('input', { id: 'f_' + k, value: m[k] || '', disabled: !m.can_edit });
            dl.appendChild(el('dt', null, el('label', { for: 'f_' + k }, label)));
            dl.appendChild(el('dd', null, fields[k]));
        });
        dl.appendChild(el('dt', null, 'Profile'));
        dl.appendChild(el('dd', null, m.profile || '—'));
        dl.appendChild(el('dt', null, 'Signal contact'));
        dl.appendChild(el('dd', { class: 'hint' }, 'Hidden. The bot delivers your messages.'));
        dl.appendChild(el('dt', null, 'Announcements'));
        dl.appendChild(el('dd', null, m.opted_out ? 'Replied STOP' : 'Receives them'));
        box.appendChild(dl);
        if (m.can_edit) {
            box.appendChild(el('div', { class: 'bar' }, el('button', { type: 'button', class: 'small ghost', onclick: async () => {
                const body = {};
                Object.keys(fields).forEach(k => { body[k] = fields[k].value; });
                try { const r = await call('PATCH', '/api/members/' + id, body); toast(r.changed.length ? 'Saved.' : 'Nothing changed.'); } catch (err) { toast(err.message); }
            } }, 'Save changes')));
            const text = el('textarea', { id: 'dm', rows: '3', maxlength: '2000' });
            const sendBtn = el('button', { type: 'submit' }, 'Send over Signal');
            box.appendChild(el('form', { class: 'field', onsubmit: async (e) => {
                e.preventDefault();
                sendBtn.disabled = true;
                try { await call('POST', '/api/members/' + id + '/message', { text: text.value }); text.value = ''; status.textContent = 'Sent.'; }
                catch (err) { status.textContent = err.message; }
                sendBtn.disabled = false;
            } },
                el('label', { for: 'dm' }, 'Message ' + (m.informal_name || m.name || 'this member')), text,
                el('p', { class: 'hint' }, 'Arrives as "Message from ' + (state.me.name || 'you') + ': …". Their reply goes to greeters on Signal, not here.'),
                el('div', { class: 'bar' }, sendBtn, el('button', { type: 'button', class: 'ghost', onclick: async () => {
                    if (!window.confirm('Restart onboarding? The bot will send the first onboarding message again.')) return;
                    try { await call('POST', '/api/members/' + id + '/restart-onboarding'); status.textContent = 'Onboarding restarted.'; } catch (err) { status.textContent = err.message; }
                } }, 'Restart onboarding')), status));
        }
        if (m.can_erase) {
            const confirm = el('input', { id: 'erase_confirm', placeholder: m.name || '' });
            box.appendChild(el('details', null, el('summary', null, 'Erase this member’s data'),
                el('form', { class: 'field', onsubmit: async (e) => {
                    e.preventDefault();
                    try { await call('POST', '/api/members/' + id + '/erase', { confirm: confirm.value }); toast('Member erased.'); refresh(); }
                    catch (err) { toast(err.message); }
                } },
                    el('p', { class: 'hint' }, 'Deletes their membership and every message logged to or about them. The audit log keeps an entry with no name. This can’t be undone.'),
                    el('label', { for: 'erase_confirm' }, 'Type their name to confirm'), confirm,
                    el('div', null, el('button', { type: 'submit', class: 'danger' }, 'Erase member')))));
        }
        box.appendChild(el('p', { class: 'hint' }, 'Viewing this profile was logged.'));
    }

    // ---------- scripts ----------
    async function scripts_page(main, params) {
        const list = await call('GET', '/api/scripts');
        const current = list.find(s => s.id === params.get('id')) || list.find(s => s.role === 'onboarding') || list[0];
        if (!current) { main.appendChild(page_head('Scripts', 'No scripts yet. Run yarn script-sync on the server to load them.')); return; }
        const s = await call('GET', '/api/scripts/' + current.id);
        const draft = { script: JSON.parse(JSON.stringify(s.script)), step: Object.keys(s.script)[0] || '0', check: s.check, removed: [], moves: {}, tab: 'step', dirty: false };
        const publishBtn = el('button', { type: 'button', disabled: true }, 'Publish version ' + ((s.versions[0] ? s.versions[0].version : 0) + 1));
        const head = page_head(s.label + ' script',
            (s.versions[0] ? 'Live version ' + s.versions[0].version + ', published ' + date(s.versions[0].created_at) + (s.versions[0].author_name ? ' by ' + s.versions[0].author_name : ' from YAML') : 'Not edited in the panel yet') +
            ' · ' + plural(current.in_progress, 'member') + ' part-way through it.',
            s.read_only ? el('span', { class: 'chip grey' }, 'Shared system script: read-only') : el('div', { class: 'bar' }, publishBtn));
        main.appendChild(head);
        main.appendChild(el('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Scripts' }, list.map(x =>
            el('button', { role: 'tab', 'aria-selected': x.id === current.id ? 'true' : 'false', class: x.id === current.id ? 'on' : null, onclick: () => go('scripts', { id: x.id }) },
                x.label + ' · ' + plural(x.steps, 'step') + (x.read_only ? ' · read-only' : '')))));
        const problems = el('div', { 'aria-live': 'polite' });
        const stepList = el('ol', { class: 'steps', 'aria-label': 'Steps' });
        const editor = el('section', { class: 'card grow3', 'aria-label': 'Editor' });
        const sim = el('section', { class: 'card grow2', 'aria-label': 'Test chat' });
        const versions = el('section', { class: 'card', 'aria-label': 'Versions' });
        main.appendChild(problems);
        main.appendChild(el('div', { class: 'row' }, el('div', { class: 'grow1' }, stepList), editor, sim));
        main.appendChild(versions);

        let timer = null;
        function changed() {
            draft.dirty = true;
            clearTimeout(timer);
            timer = setTimeout(check, 400);
        }
        async function check() {
            try {
                const r = await call('POST', '/api/scripts/' + s.id + '/validate', { yaml: window.jsyaml.dump(draft.script) });
                draft.check = r;
                draft.removed = r.removed_in_use || [];
            } catch (err) { draft.check = { errors: [err.message], warnings: [], steps: [] }; }
            draw_problems();
            draw_steps();
        }
        function draw_problems() {
            const c = draft.check;
            clear(problems);
            const blocking = c.errors.length + draft.removed.filter(r => draft.moves[r.step] === undefined || draft.moves[r.step] === '').length;
            publishBtn.disabled = s.read_only || !draft.dirty || blocking > 0;
            if (!c.errors.length && !c.warnings.length && !draft.removed.length) {
                if (draft.dirty) problems.appendChild(el('div', { class: 'notice ok' }, 'No problems found. Ready to publish.'));
                return;
            }
            const box = el('div', { class: c.errors.length || draft.removed.length ? 'notice warn' : 'notice info' });
            if (c.errors.length) box.appendChild(el('b', null, plural(c.errors.length, 'problem') + ' block publishing'));
            box.appendChild(el('ul', null, c.errors.map(e => el('li', null, e)), c.warnings.map(w => el('li', null, 'Note: ' + w))));
            draft.removed.forEach(r => {
                const sel = el('select', { 'aria-label': 'Move members from step ' + r.step, onchange: (e) => { draft.moves[r.step] = e.target.value; draw_problems(); } },
                    el('option', { value: '' }, 'Choose a step'), Object.keys(draft.script).map(k => el('option', { value: k, selected: draft.moves[r.step] === k }, 'Step ' + k)), el('option', { value: 'done', selected: draft.moves[r.step] === 'done' }, 'Finished (done)'));
                box.appendChild(el('div', { class: 'radio' }, plural(r.count, 'member is', 'members are') + ' on step ' + r.step + ', which this version removes. Move them to', sel));
            });
            problems.appendChild(box);
        }
        function draw_steps() {
            clear(stepList);
            const counts = s.step_counts || {};
            Object.keys(draft.script).forEach(k => {
                const st = draft.script[k] || {};
                const summary = (draft.check.steps || []).find(x => x.step === k) || { goes_to: [] };
                stepList.appendChild(el('li', null, el('button', { type: 'button', class: k === draft.step ? 'on' : null, onclick: () => { draft.step = k; draft.tab = 'step'; draw_editor(); draw_steps(); } },
                    el('div', { class: 'top' }, el('span', null, 'Step ' + k), counts[k] ? el('span', { class: 'chip' }, counts[k] + ' here') : null),
                    el('div', { class: 'hint' }, plural((st.send || []).length, 'message') + (summary.goes_to.length ? ' · goes to ' + summary.goes_to.join(', ') : '')))));
            });
            if (!s.read_only) {
                stepList.appendChild(el('li', null, el('button', { type: 'button', onclick: () => {
                    let n = 0; while (Object.prototype.hasOwnProperty.call(draft.script, String(n))) n++;
                    draft.script[String(n)] = { send: ['New message'], on_receive: [{ step: 'done' }] };
                    draft.step = String(n); changed(); draw_editor(); draw_steps();
                } }, el('b', null, 'Add a step'))));
            }
        }
        function draw_editor() {
            clear(editor);
            const tabs = el('div', { class: 'tabs', role: 'tablist' },
                el('button', { role: 'tab', class: draft.tab === 'step' ? 'on' : null, 'aria-selected': draft.tab === 'step' ? 'true' : 'false', onclick: () => { draft.tab = 'step'; draw_editor(); } }, 'Step ' + draft.step),
                el('button', { role: 'tab', class: draft.tab === 'yaml' ? 'on' : null, 'aria-selected': draft.tab === 'yaml' ? 'true' : 'false', onclick: () => { draft.tab = 'yaml'; draw_editor(); } }, 'Whole script (YAML)'));
            editor.appendChild(tabs);
            const ro = s.read_only;
            if (draft.tab === 'yaml') {
                const err = el('p', { class: 'hint', role: 'status' });
                const ta = el('textarea', { class: 'code', rows: '24', 'aria-label': 'Script YAML', readonly: ro, value: window.jsyaml.dump(draft.script, { lineWidth: 100 }), oninput: (e) => {
                    try { const parsed = window.jsyaml.load(e.target.value); if (parsed && typeof parsed === 'object') { draft.script = parsed; err.textContent = ''; changed(); } }
                    catch (x) { err.textContent = 'YAML error: ' + (x.reason || x.message); }
                } });
                editor.appendChild(ta);
                editor.appendChild(err);
                return;
            }
            const st = draft.script[draft.step];
            if (!st) { editor.appendChild(el('p', { class: 'hint' }, 'Choose a step.')); return; }
            const sends = Array.isArray(st.send) ? st.send : [];
            editor.appendChild(el('h3', null, 'Bot sends'));
            sends.forEach((text, i) => {
                const ta = el('textarea', { rows: '3', 'aria-label': 'Message ' + (i + 1), readonly: ro, value: text, oninput: (e) => { st.send[i] = e.target.value; changed(); } });
                editor.appendChild(el('div', { class: 'field' }, ta, ro ? null : el('div', null, el('button', { type: 'button', class: 'small ghost', onclick: () => { st.send.splice(i, 1); changed(); draw_editor(); } }, 'Remove message'))));
            });
            if (!ro) editor.appendChild(el('div', { class: 'bar' }, el('button', { type: 'button', class: 'small ghost', onclick: () => { st.send = sends.concat(['']); changed(); draw_editor(); } }, 'Add a message')));
            editor.appendChild(el('p', { class: 'hint' }, 'Variables: {{name}}, {{informal_name}}, {{location}}, {{profile}}, plus any you set with set_variable.'));
            const err = el('p', { class: 'hint', role: 'status' });
            editor.appendChild(el('div', { class: 'field' },
                el('label', { for: 'onrec' }, 'When the member replies'),
                el('textarea', { id: 'onrec', class: 'code', rows: '10', readonly: ro, value: window.jsyaml.dump(st.on_receive === undefined ? [] : st.on_receive, { lineWidth: 100 }), oninput: (e) => {
                    try { st.on_receive = window.jsyaml.load(e.target.value); err.textContent = ''; changed(); }
                    catch (x) { err.textContent = 'YAML error: ' + (x.reason || x.message); }
                } }), err,
                el('p', { class: 'hint' }, 'Actions: step, set_variable, set_message_type, send_to_onboarding, if/then/else, save_message, send_announcement.')));
            if (!ro && Object.keys(draft.script).length > 1) {
                editor.appendChild(el('div', null, el('button', { type: 'button', class: 'small ghost', onclick: () => {
                    delete draft.script[draft.step]; draft.step = Object.keys(draft.script)[0]; changed(); draw_editor(); draw_steps();
                } }, 'Delete step ' + draft.step)));
            }
        }
        function draw_sim() {
            clear(sim);
            const chat = el('div', { class: 'chat', 'aria-live': 'polite' });
            const sim_state = { step: '0', vars: {} };
            const input = el('input', { 'aria-label': 'Reply as a test member', placeholder: 'Reply as a test member' });
            async function turn(message) {
                if (message !== null) chat.appendChild(el('div', { class: 'bubble me' }, message));
                try {
                    const r = await call('POST', '/api/scripts/' + s.id + '/simulate', { yaml: window.jsyaml.dump(draft.script), step: sim_state.step, message, vars: sim_state.vars });
                    r.events.forEach(ev => chat.appendChild(el('div', { class: 'bubble ' + ev.kind }, ev.text)));
                    sim_state.step = r.step; sim_state.vars = r.vars;
                    chat.appendChild(el('div', { class: 'bubble note' }, r.step === 'done' ? 'Script finished' : 'Now on step ' + r.step));
                } catch (err) { chat.appendChild(el('div', { class: 'bubble error' }, err.message)); }
                chat.scrollTop = chat.scrollHeight;
            }
            sim.appendChild(el('h2', null, 'Try it in a test chat'));
            sim.appendChild(el('p', { class: 'hint' }, 'Uses your unpublished draft. Nothing is sent over Signal or saved.'));
            sim.appendChild(chat);
            sim.appendChild(el('form', { class: 'bar', onsubmit: (e) => { e.preventDefault(); if (!input.value.trim()) return; const v = input.value; input.value = ''; turn(v); } },
                el('div', { style: 'flex:1 1 160px' }, input), el('button', { type: 'submit' }, 'Reply')));
            sim.appendChild(el('div', null, el('button', { type: 'button', class: 'small ghost', onclick: () => { clear(chat); sim_state.step = draft.step; sim_state.vars = {}; turn(null); } }, 'Start from step ' + draft.step)));
        }
        function draw_versions() {
            clear(versions);
            versions.appendChild(el('h2', null, 'Versions'));
            if (!s.versions.length) { versions.appendChild(el('p', { class: 'hint' }, 'No versions recorded yet. Publishing creates version 1.')); }
            versions.appendChild(el('div', { class: 'scroll' }, el('table', null,
                el('thead', null, el('tr', null, ['Version', 'When', 'By', 'Note', ''].map(h => el('th', { scope: 'col' }, h)))),
                el('tbody', null, s.versions.map((v, i) => el('tr', null,
                    el('td', null, 'v' + v.version + (i === 0 ? ' (live)' : '')), el('td', null, date(v.created_at, true)),
                    el('td', null, v.author_name || (v.source === 'script-sync' ? 'YAML sync' : '—')), el('td', null, v.note || ''),
                    el('td', null, i === 0 || s.read_only ? null : el('button', { type: 'button', class: 'small ghost', onclick: async () => {
                        if (!window.confirm('Publish version ' + v.version + ' again as the live script?')) return;
                        try { await call('POST', '/api/scripts/' + s.id + '/rollback', { version: v.version, moves: draft.moves }); toast('Rolled back.'); go('scripts', { id: s.id }); }
                        catch (err) { toast(err.message); }
                    } }, 'Roll back'))))))));
            const file = el('input', { type: 'file', accept: '.yml,.yaml,text/yaml', class: 'vh', id: 'yamlfile', onchange: async (e) => {
                const f = e.target.files[0]; if (!f) return;
                try { draft.script = window.jsyaml.load(await f.text()); draft.step = Object.keys(draft.script)[0]; changed(); draw_editor(); draw_steps(); toast('Imported. Check it, then publish.'); }
                catch (err) { toast('That file is not valid YAML.'); }
            } });
            versions.appendChild(el('div', { class: 'bar' },
                el('button', { type: 'button', class: 'small ghost', onclick: () => {
                    const blob = new Blob([window.jsyaml.dump(draft.script, { lineWidth: 100 })], { type: 'text/yaml' });
                    const a = el('a', { href: URL.createObjectURL(blob), download: s.name + '.yml' }); document.body.appendChild(a); a.click(); a.remove();
                } }, 'Export YAML'),
                s.read_only ? null : [el('label', { for: 'yamlfile', class: 'btn ghost small', style: 'min-height:34px;padding:0 12px;font-size:13px;background:#fff;color:var(--accent);border:1px solid var(--accent);border-radius:6px;display:inline-flex;align-items:center;cursor:pointer' }, 'Import YAML'), file]));
        }
        publishBtn.addEventListener('click', async () => {
            const note = window.prompt('A short note about this change (optional):', '') ;
            if (note === null) return;
            publishBtn.disabled = true;
            try {
                const r = await call('POST', '/api/scripts/' + s.id + '/publish', { yaml: window.jsyaml.dump(draft.script), note, moves: draft.moves });
                toast('Published version ' + r.version + '.');
                go('scripts', { id: s.id });
            } catch (err) { toast(err.message); publishBtn.disabled = false; }
        });
        draw_problems(); draw_steps(); draw_editor(); draw_sim(); draw_versions();
    }

    // ---------- announcements ----------
    const AUDIENCES = { everyone: 'Everyone', onboarded: 'Finished onboarding', permission: 'Role', joined_since: 'Joined since' };
    function audience_label(a) {
        if (!a) return 'Everyone';
        if (a.kind === 'permission') return 'Role: ' + a.permission;
        if (a.kind === 'joined_since') return 'Joined since ' + date(a.since);
        return AUDIENCES[a.kind] || 'Everyone';
    }
    const STATUS = { queued: 'Waiting to send', sending: 'Sending', stopping: 'Stopping', sent: 'Sent', stopped: 'Stopped', cancelled: 'Cancelled', scheduled: 'Scheduled', interrupted: 'Interrupted' };

    async function announcements_page(main) {
        main.appendChild(page_head('Announcements', 'Sent as a direct Signal message from the bot to each member.'));
        const text = el('textarea', { id: 'atext', rows: '5', maxlength: '2000' });
        const chars = el('p', { class: 'hint' }, '0 characters');
        const preview = el('div', { class: 'bubble bot', style: 'max-width:100%' }, 'Your message appears here.');
        const permSel = el('select', { 'aria-label': 'Role' }, ['onboarding', 'announcement', 'group_comms', 'scripts'].map(p => el('option', { value: p }, p)));
        const since = el('input', { type: 'date', 'aria-label': 'Joined since date' });
        const when = el('input', { type: 'datetime-local', 'aria-label': 'Send at' });
        const radio = (name, value, checked) => el('input', { type: 'radio', name, value, checked });
        const aud = { everyone: radio('aud', 'everyone', true), onboarded: radio('aud', 'onboarded'), permission: radio('aud', 'permission'), joined_since: radio('aud', 'joined_since') };
        const now = radio('when', 'now', true), later = radio('when', 'later');
        const count = el('span', null, '…');
        const opted = el('p', { class: 'hint' });
        const confirmLabel = el('label', { for: 'confirm' }, 'Type the number of recipients to confirm');
        const confirm = el('input', { id: 'confirm', inputmode: 'numeric', style: 'flex:0 1 140px' });
        const sendBtn = el('button', { type: 'submit', class: 'danger', disabled: true, style: 'flex:1 1 220px' }, 'Send');
        const status = el('div', { role: 'status' });
        let recipients = 0;
        function audience() {
            const kind = Object.keys(aud).find(k => aud[k].checked);
            if (kind === 'permission') return { kind, permission: permSel.value };
            if (kind === 'joined_since') return { kind, since: since.value };
            return { kind };
        }
        async function refresh_count() {
            const a = audience();
            if (a.kind === 'joined_since' && !a.since) { count.textContent = '…'; recipients = 0; update(); return; }
            try { const r = await call('POST', '/api/announcements/preview', { audience: a }); recipients = r.count; count.textContent = String(r.count); opted.textContent = r.opted_out ? plural(r.opted_out, 'member who replied STOP is', 'members who replied STOP are') + ' always left out.' : ''; }
            catch (err) { count.textContent = '?'; recipients = 0; }
            update();
        }
        function update() {
            chars.textContent = text.value.length + ' characters · {{name}} and {{informal_name}} are filled in for each member';
            preview.textContent = text.value ? text.value.replace(/{{\s*informal_name\s*}}/g, 'Mari').replace(/{{\s*name\s*}}/g, 'Marisol') : 'Your message appears here.';
            confirmLabel.textContent = 'Type ' + recipients + ' to confirm';
            sendBtn.textContent = (later.checked ? 'Schedule for ' : 'Send to ') + plural(recipients, 'member');
            sendBtn.disabled = !text.value.trim() || recipients === 0 || confirm.value.trim() !== String(recipients) || (later.checked && !when.value);
        }
        [text, confirm, when].forEach(x => x.addEventListener('input', update));
        Object.values(aud).concat([permSel, since]).forEach(x => x.addEventListener('change', refresh_count));
        [now, later].forEach(x => x.addEventListener('change', update));
        const form = el('form', { class: 'card grow3', onsubmit: async (e) => {
            e.preventDefault();
            sendBtn.disabled = true;
            try {
                const r = await call('POST', '/api/announcements', { text: text.value, audience: audience(), confirm_count: confirm.value, scheduled_for: later.checked ? new Date(when.value).toISOString() : null });
                toast(r.scheduled_for ? 'Scheduled.' : 'Sending to ' + plural(r.count, 'member') + '.');
                go('announcements');
            } catch (err) { status.textContent = ''; status.appendChild(el('div', { class: 'notice warn' }, err.message)); update(); }
        } },
            el('div', { class: 'field' }, el('label', { for: 'atext' }, 'Message'), text, chars),
            el('fieldset', { class: 'field', style: 'border:0;padding:0;margin:0' }, el('legend', null, el('b', null, 'Who gets it')),
                el('label', { class: 'radio' }, aud.everyone, 'Everyone'),
                el('label', { class: 'radio' }, aud.onboarded, 'Finished onboarding'),
                el('label', { class: 'radio' }, aud.permission, 'Members with the role permission', permSel),
                el('label', { class: 'radio' }, aud.joined_since, 'Joined since', since),
                el('p', null, 'Recipients: ', el('b', null, count)), opted),
            el('fieldset', { class: 'bar', style: 'border:0;padding:0;margin:0' }, el('legend', null, el('b', null, 'When')),
                el('label', { class: 'radio' }, now, 'Now'), el('label', { class: 'radio' }, later, 'Later', when)),
            el('div', { class: 'notice info field' }, confirmLabel, el('div', { class: 'bar' }, confirm, sendBtn),
                el('p', { class: 'hint' }, 'Sending takes about a minute per 120 members. You can stop it part way.')),
            status);
        const live = el('div', { class: 'grow2', style: 'display:flex;flex-direction:column;gap:16px' },
            el('div', { class: 'chat' }, el('div', { class: 'bubble note' }, 'Preview for a member named Marisol (Mari)'), preview));
        main.appendChild(el('div', { class: 'row' }, form, live));
        const history = el('section', { 'aria-label': 'Past announcements' });
        main.appendChild(history);
        async function draw_history() {
            let list;
            try { list = await call('GET', '/api/announcements'); } catch (err) { return; }
            clear(history).appendChild(el('h2', { style: 'margin-bottom:12px' }, 'History'));
            Array.prototype.slice.call(live.querySelectorAll('.card')).forEach(c => c.remove());
            list.filter(a => ['sending', 'stopping', 'queued'].includes(a.status)).forEach(a => {
                const pct = a.total ? Math.round(100 * (a.sent_count + a.failed_count) / a.total) : 0;
                live.appendChild(el('div', { class: 'card' },
                    el('div', { class: 'bar', style: 'justify-content:space-between' }, el('b', null, STATUS[a.status]), el('span', null, (a.sent_count + a.failed_count) + ' / ' + a.total)),
                    el('div', { class: 'progress', role: 'progressbar', 'aria-valuenow': String(pct), 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-label': 'Send progress' }, el('div', { style: 'width:' + pct + '%' })),
                    el('div', { class: 'bar', style: 'justify-content:space-between' }, el('span', { class: 'hint' }, a.failed_count ? plural(a.failed_count, 'failure') : 'No failures'),
                        a.status === 'stopping' ? null : el('button', { type: 'button', class: 'small ghost', onclick: () => stop(a) }, 'Stop sending'))));
            });
            history.appendChild(el('div', { class: 'scroll' }, el('table', null,
                el('thead', null, el('tr', null, ['When', 'Message', 'From', 'Audience', 'Status', ''].map(h => el('th', { scope: 'col' }, h)))),
                el('tbody', null, list.length ? list.map(a => el('tr', null,
                    el('td', null, date(a.scheduled_for && a.status === 'scheduled' ? a.scheduled_for : a.created_at, true)),
                    el('td', { style: 'max-width:420px' }, a.text.length > 140 ? a.text.slice(0, 140) + '…' : a.text),
                    el('td', null, (a.author || '—') + (a.source === 'signal' ? ' · #announcement' : '')),
                    el('td', null, audience_label(a.audience)),
                    el('td', null, STATUS[a.status] || a.status, ['sent', 'stopped', 'interrupted', 'sending', 'stopping'].includes(a.status) && a.total ? el('div', { class: 'hint' }, a.sent_count + ' of ' + a.total + ' delivered') : null),
                    el('td', null, ['scheduled', 'queued'].includes(a.status) ? el('button', { type: 'button', class: 'small ghost', onclick: () => stop(a) }, 'Cancel') : null)))
                    : el('tr', null, el('td', { colspan: '6' }, 'No announcements yet.'))))));
        }
        async function stop(a) {
            if (!window.confirm(a.status === 'sending' ? 'Stop sending? Members who haven’t got it yet won’t.' : 'Cancel this announcement?')) return;
            try { await call('POST', '/api/announcements/' + a.id + '/stop'); draw_history(); } catch (err) { toast(err.message); }
        }
        update();
        refresh_count();
        await draw_history();
        state.timers.push(setInterval(draw_history, 4000));
    }

    // ---------- audit ----------
    const ACTIONS = {
        sign_in: 'Signed in', login_code_sent: 'Asked for a sign-in code', login_code_refused: 'Sign-in code refused (too many requests)',
        logout: 'Signed out', logout_everywhere: 'Signed out everywhere', session_ended: 'Ended a session',
        member_viewed: 'Viewed a profile', member_edited: 'Edited a profile', member_messaged: 'Sent a message', onboarding_restarted: 'Restarted onboarding', member_erased: 'Erased a member',
        script_published: 'Published a script', script_rolled_back: 'Rolled back a script',
        announcement_started: 'Started an announcement', announcement_scheduled: 'Scheduled an announcement', announcement_stopped: 'Stopped an announcement', announcement_cancelled: 'Cancelled an announcement',
    };
    function describe(e) {
        const d = e.details || {};
        const bits = [];
        if (d.fields) bits.push('changed ' + d.fields.join(', '));
        if (d.version) bits.push('version ' + d.version);
        if (d.recipients) bits.push(plural(d.recipients, 'recipient'));
        if (d.browser) bits.push(d.browser);
        if (d.sessions !== undefined) bits.push(plural(d.sessions, 'session'));
        return bits.join(' · ');
    }

    async function audit_page(main, params) {
        const kind = params.get('kind') || '';
        const select = el('select', { id: 'afilter', style: 'width:auto', onchange: (e) => go('audit', { kind: e.target.value }) },
            [['', 'All activity'], ['sign_ins', 'Sign-ins'], ['members', 'Members'], ['scripts', 'Scripts'], ['announcements', 'Announcements']].map(([v, l]) => el('option', { value: v, selected: v === kind }, l)));
        main.appendChild(page_head('Audit log', 'Every sign-in and change. Nobody can edit it.', el('div', null, el('label', { for: 'afilter', class: 'vh' }, 'Filter by kind'), select)));
        const [events, access] = await Promise.all([call('GET', '/api/audit?kind=' + encodeURIComponent(kind)), call('GET', '/api/access')]);
        const table = el('div', { class: 'scroll grow3' }, el('table', null,
            el('thead', null, el('tr', null, ['When', 'Who', 'What'].map(h => el('th', { scope: 'col' }, h)))),
            el('tbody', null, events.length ? events.map(e => el('tr', null,
                el('td', null, date(e.created_at, true)), el('td', null, e.actor_name || '—'),
                el('td', null, (ACTIONS[e.action] || e.action) + (e.target_label ? ': ' + e.target_label : ''), describe(e) ? el('div', { class: 'hint' }, describe(e)) : null)))
                : el('tr', null, el('td', { colspan: '3' }, 'Nothing logged yet.')))));
        const side = el('aside', { class: 'card grow2', 'aria-label': 'Who has access' },
            el('h2', null, 'Roles'),
            el('p', { class: 'hint' }, 'Roles come from the Signal role groups. To change someone’s access, add or remove them in the group; the bot updates permissions when the group changes, and at least every 15 minutes. Below, each role lists the members who hold all of its permissions.'),
            access.role_groups.map(g => el('div', null, el('div', { class: 'bar', style: 'justify-content:space-between' }, el('b', null, g.role), el('span', null, String(g.members.length))),
                el('div', { class: 'hint' }, g.permissions.join(' · ')), el('div', null, g.members.join(', ') || '—'))),
            el('h3', null, 'Active panel sessions'),
            access.sessions.length ? access.sessions.map(s => el('div', { class: 'bar', style: 'justify-content:space-between' },
                el('span', null, s.name + ' · ' + (s.user_agent || 'browser') + ' · since ' + date(s.created_at, true) + (s.mine ? ' (this one)' : '')),
                s.mine ? null : el('button', { type: 'button', class: 'small ghost', onclick: async () => {
                    try { await call('POST', '/api/sessions/' + s.id + '/end'); go('audit', { kind }); } catch (err) { toast(err.message); }
                } }, 'End'))) : el('p', { class: 'hint' }, 'None.'));
        main.appendChild(el('div', { class: 'row' }, table, side));
    }

    // ---------- routing ----------
    const HANDLERS = { members: members_page, scripts: scripts_page, announcements: announcements_page, audit: audit_page };

    function go(page, params) {
        const qs = new URLSearchParams();
        Object.keys(params || {}).forEach(k => { if (params[k]) qs.set(k, params[k]); });
        const hash = '#/' + page + (qs.toString() ? '?' + qs.toString() : '');
        if (location.hash === hash) route(); else location.hash = hash;
    }

    async function route() {
        if (!state.me) return;
        const raw = location.hash.replace(/^#\/?/, '');
        const [name, qs] = raw.split('?');
        const allowed = PAGES.filter(p => state.me.areas.includes(p.area));
        const page = allowed.find(p => p.id === name) || allowed[0];
        if (!page) { const main = shell(null); main.appendChild(el('p', null, 'Your roles don’t include any part of the panel.')); return; }
        const main = shell(page.id);
        try { await HANDLERS[page.id](main, new URLSearchParams(qs || '')); }
        catch (err) { failure(main, err); }
        main.focus && main.setAttribute('tabindex', '-1');
    }

    async function boot() {
        try {
            state.me = await call('GET', '/api/me');
        } catch (err) {
            if (err.message !== 'Signed out') render_login(err.message);
            return;
        }
        await route();
    }

    window.addEventListener('hashchange', route);
    window.addEventListener('DOMContentLoaded', boot);
})();
