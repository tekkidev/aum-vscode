// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
(() => {
    'use strict';
    const vscode = acquireVsCodeApi();
    const providers = AgentUsageMeterActivity.providerIds;
    const byId = id => document.getElementById(id);
    const t = (source, ...args) => {
        const messages = state.messages || {};
        let text = Object.hasOwn(messages, source) ? messages[source] : source;
        return String(text).replace(/\{(\d+)\}/g, (match, i) => String(args[Number(i)] ?? match));
    };
    const set = (id, value) => {
        const element = byId(id); const text = typeof value === 'string' ? t(value) : value;
        if (id === 'codex-hook-consent') {
            element.replaceChildren(...String(text ?? '').split(/(\{0\})/).map(part => {
                if (part !== '{0}') return document.createTextNode(part);
                const strong = document.createElement('strong'); strong.textContent = t('Also observe supported tool targets'); return strong;
            }));
        } else if (id.endsWith('-restart') || id === 'notice-text') {
            const emphasis = /^(?:Ctrl\+Shift\+P|Cmd\+Shift\+P|Developer: Reload Window)$/;
            element.replaceChildren(...String(text ?? '').split(/(Ctrl\+Shift\+P|Cmd\+Shift\+P|Developer: Reload Window)/).map(part => {
                if (!emphasis.test(part)) return document.createTextNode(part);
                const strong = document.createElement('strong'); strong.textContent = part; return strong;
            }));
        } else element.textContent = text;
    };
    function setupStatus(id, text, applied, conflict) {
        const element = byId(id);
        element.querySelector('.setup-status-text').textContent = t(text);
        element.querySelector('.setup-success-icon').hidden = !applied;
        element.classList.toggle('setup-applied', !!applied);
        element.classList.toggle('setup-conflict', !!conflict);
    }
    const staticText = []; const staticAttributes = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) { const node = walker.currentNode; if (!['SCRIPT', 'STYLE'].includes(node.parentElement?.tagName) && node.textContent.trim()) staticText.push([node, node.textContent]); }
    document.querySelectorAll('[aria-label],[placeholder],[title],[alt]').forEach(node => { for (const attr of ['aria-label', 'placeholder', 'title', 'alt']) if (node.hasAttribute(attr)) staticAttributes.push([node, attr, node.getAttribute(attr)]); });
    function localizeStatic() {
        for (const [node, source] of staticText) if (node.isConnected) node.textContent = source.replace(source.trim(), t(source.trim()));
        for (const [node, attr, source] of staticAttributes) if (node.isConnected) {
            let label = t(source);
            if (label === source) for (const suffix of [' details', ' by source', ' in the last 15 minutes']) if (source.endsWith(suffix)) label = t('{0}' + suffix, t(source.slice(0, -suffix.length)));
            node.setAttribute(attr, label);
        }
        set('codex-hook-consent', "Applying settings installs the file-observation hook if {0} is selected. This adds a PostToolUse helper to hooks.json beside config.toml and requires Node.js 20+ and hook review and trust in Codex. It does not inspect shell-internal access or block tools.");
        document.documentElement.lang = state.locale || 'en';
    }
    const format = value => value === undefined ? '—' : value.toLocaleString(state.locale,  { maximumFractionDigits: 1 });
    const compact = value => value.toLocaleString(state.locale,  { notation: 'compact', maximumFractionDigits: 1 });
    const preferences = vscode.getState() || {};
    let state = { events: [], running: false, demo: false };
    let setupRevision; let settingsWereOpen = false; let previousSettings; let previousChartMinutes; let draftRevision; let previousSetupTab;
    let localStarted; let targetFocus;
    function updateActiveTimer() {
        const start = Number(state.activeSince) || localStarted;
        const seconds = state.running && start ? Math.max(0, Math.floor((Date.now() - start) / 1000)) : 0;
        const h = Math.floor(seconds / 3600), m = Math.floor(seconds / 60) % 60, s = seconds % 60;
        set('active-time', state.demo ? 'SYNTHETIC DEMO' : state.running ? t('Active {0}', h + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0')) : 'Inactive');
    }
    const notificationAnimations = new Map(); const dismissedNotifications = new Map();
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    reducedMotion.addEventListener('change', () => { for (const entry of notificationAnimations.values()) entry.animation?.cancel(); notificationAnimations.clear(); updateNotice(); });
    function updateSetupStatuses() {
        const notice = byId('notice');
        const inline = !notice.hidden && state.noticeProvider === state.setupTab;
        const slots = { codex: 'setup-status', copilot: 'assistant-status', claude: 'claude-setup-status', cursor: 'cursor-setup-status' };
        const slot = inline ? slots[state.setupTab] : undefined;
        const destination = byId(slot ? slot + '-notice' : 'notification-home');
        if (notice.parentElement !== destination) destination.append(notice);
        for (const [provider, id, saved, conflictText, emptyText] of [
            ['codex', 'setup-status', state.setup, 'Configuration changed outside Agent Usage Meter. Reconcile those edits before updating or restoring.', 'No setup is saved for this integration. Apply the options to configure it.'],
            ['copilot', 'assistant-status', state.assistantSetup, 'Settings changed outside Agent Usage Meter. Reconcile those edits before applying or restoring.', state.assistantSetup?.supported.length === 0 ? 'This editor does not provide supported local export settings. Update the editor and its GitHub Copilot integration.' : 'Apply and start to configure this integration.'],
            ['cursor', 'cursor-setup-status', state.cursorSetup, 'External edits detected. Reconcile the settings file before applying or restoring.', 'Apply and start to configure this integration.'],
            ['claude', 'claude-setup-status', state.claudeSetup, 'External edits detected. Reconcile the settings file before applying or restoring.', 'Apply and start to configure this integration.']
        ]) {
            byId(id).hidden = inline && state.setupTab === provider;
            const applied = ['claude', 'cursor'].includes(provider) ? saved?.configured : saved?.managed;
            setupStatus(id, saved?.conflict ? conflictText : (saved?.needsUpdate ? 'Apply changes to update this integration.' : applied ? 'Settings applied' : emptyText), applied && !saved?.needsUpdate && !saved?.conflict, saved?.conflict);
        }
    }
    function updateNotice() {
        const exported = byId('notice-export');
        exported.hidden = !state.noticeExportName;
        set('notice-export-name', state.noticeExportName || '');
        for (const kind of ['notice', 'error']) {
            const remaining = Math.max(0, Math.min(15000, Number(state[kind + 'ExpiresAt']) - Date.now()));
            const panel = byId(kind); const previous = notificationAnimations.get(kind);
            panel.hidden = !state[kind] || !Number.isFinite(remaining) || remaining <= 0 || dismissedNotifications.get(kind) === state[kind + 'Id'] + ':' + state[kind + 'ExpiresAt'];
            if (panel.hidden) { previous?.animation?.cancel(); notificationAnimations.delete(kind); continue; }
            if (byId(kind + '-text').textContent !== (state[kind] || '')) set(kind + '-text', state[kind] || '');
            set(kind + '-seconds', Math.ceil(remaining / 1000));
            const ring = byId(kind + '-ring'); const offset = String(100 * (1 - remaining / 15000));
            ring.setAttribute('stroke-dashoffset', offset);
            const key = state[kind + 'Id'] + ':' + state[kind + 'ExpiresAt'];
            if (previous?.key !== key) {
                previous?.animation?.cancel();
                const animation = reducedMotion.matches ? undefined : ring.animate([{ strokeDashoffset: offset }, { strokeDashoffset: '100' }], { duration: remaining, easing: 'linear', fill: 'forwards' });
                notificationAnimations.set(kind, { key, animation });
            }
        }
        updateSetupStatuses();
    }
    byId('notice-export-reveal').addEventListener('click', () => {
        vscode.postMessage({ type: 'action', action: 'export-reveal', options: { id: state.noticeId } });
    });
    for (const kind of ['notice', 'error']) byId(kind + '-close').addEventListener('click', () => {
        byId(kind).hidden = true;
        dismissedNotifications.set(kind, state[kind + 'Id'] + ':' + state[kind + 'ExpiresAt']);
        updateSetupStatuses();
        vscode.postMessage({ type: 'action', action: kind + '-dismiss', options: { id: state[kind + 'Id'] } });
    });
    function formatTime(timestamp, short = false) {
        const options = short ? { hour: '2-digit', minute: '2-digit' } : {};
        if (state.preferences?.timeFormat === '12h') options.hourCycle = 'h12';
        if (state.preferences?.timeFormat === '24h') options.hourCycle = 'h23';
        if (!options.hourCycle && ['h12', 'h23'].includes(state.systemHourCycle)) options.hourCycle = state.systemHourCycle;
        return new Date(timestamp).toLocaleTimeString(state.locale, options);
    }
    let modelRanking = preferences.modelRanking === 'responses' ? 'responses' : 'tokens';
    let rankingLoaded = false;
    let chartEvents = [];
    let chartFocusTime;
    let chartMinutes = [15, 30, 60].includes(preferences.chartMinutes) ? preferences.chartMinutes : 15;
    const series = Object.fromEntries(['calls', 'input', 'output'].map(key => [key, preferences.series?.[key] !== false]));
    byId('chart-window').value = String(chartMinutes);
    let source = ['all', ...providers].includes(preferences.source) ? preferences.source : 'all'; byId('source').value = source;
    let session = typeof preferences.session === 'string' ? preferences.session : '';
    let outcome = ['success', 'error', 'unknown', 'other'].includes(preferences.outcome) ? preferences.outcome : 'all';
    let sessionPage = 0; let sessionFilterKey;
    byId('query').value = typeof preferences.query === 'string' ? preferences.query.slice(0, 160) : '';
    const requestOutcome = event => event.outcome === 'error' || event.httpStatus >= 400 ? 'error' : event.outcome === 'success' || (event.httpStatus >= 200 && event.httpStatus < 300) ? 'success' : 'unknown';
    const providerName = value => ({ codex: 'Codex', copilot: 'Copilot', claude: 'Claude Code', cursor: 'Cursor' })[value] || '—';
    const providerRunning = value => value === 'codex' ? !!state.receiverRunning : value === 'claude' ? !!state.claudeRunning : value === 'cursor' ? !!state.cursorRunning : !!state.assistantRunning;
    const fileWarningsAvailable = () => ['codex', 'cursor'].includes(source) || (source === 'all' && (state.receiverRunning || state.cursorRunning ||
        state.events.some(event => ['codex', 'cursor'].includes(event.adapter)) || !state.events.some(event => providers.includes(event.adapter) && !['codex', 'cursor'].includes(event.adapter))));
    const sessionKey = event => event.session ? JSON.stringify([event.adapter, event.session]) : '';
    const latencyText = value => value === undefined ? '—' : value >= 3600000 ? format(value / 3600000) + ' h' : value >= 60000 ? format(value / 60000) + ' min' : value >= 1000 ? format(value / 1000) + ' s' : format(value) + ' ms';
    const metricText = (key, value) => value === undefined ? '—' : key === 'latency' ? latencyText(value) : key === 'success' ? format(value) + '%' : compact(value);
    const save = () => vscode.setState({ query: byId('query').value, session, source, chartMinutes, series, outcome, modelRanking });
    function row(values) {
        const tr = document.createElement('tr');
        for (const value of values) { const td = document.createElement('td'); td.textContent = value; tr.append(td); }
        return tr;
    }
    function tokenMeasurement(event) {
        if (event?.kind !== 'model' || event.inputTokens === undefined && event.outputTokens === undefined) return;
        const input = event.inputTokens === undefined ? '—' : compact(event.inputTokens);
        const output = event.outputTokens === undefined ? '—' : compact(event.outputTokens);
        return { text: input + ' / ' + output, label: t('{0} input · {1} output', input, output),
            detail: t('Input tokens') + ': ' + format(event.inputTokens) + ' · ' + t('Output tokens') + ': ' + format(event.outputTokens) };
    }
    function pathCell(cell, event, actions = false) {
        const container = document.createElement('span'); container.className = 'target-path';
        const label = document.createElement(actions ? 'button' : 'span'); label.className = 'path-label';
        label.textContent = event.filePath; label.dataset.path = event.filePath;
        label.title = actions ? t('{0} (click to copy)', event.filePath) : event.filePath;
        label.tabIndex = 0;
        label.setAttribute('aria-label', actions ? t('Copy path') + ': ' + event.filePath : event.filePath);
        if (actions) {
            label.type = 'button'; label.dataset.targetAction = 'target-copy';
            label.dataset.eventId = event.id; label.disabled = !!state.busy;
        }
        container.append(label);
        cell.replaceChildren(container);
    }
    const pathMeasure = document.createElement('canvas').getContext('2d');
    function fitPaths() {
        for (const label of document.querySelectorAll('.path-label')) {
            const full = label.dataset.path; label.textContent = full;
            const width = label.clientWidth;
            if (!width || label.scrollWidth <= width + 1) continue;
            pathMeasure.font = getComputedStyle(label).font;
            if (pathMeasure.measureText(full).width <= width) { label.textContent = full; continue; }
            const characters = Array.from(full);
            const shortened = count => {
                const head = Math.ceil(count * .4); const tail = count - head;
                return characters.slice(0, head).join('') + '...' + (tail ? characters.slice(-tail).join('') : '');
            };
            let low = 0; let high = characters.length;
            while (low < high) {
                const middle = Math.ceil((low + high) / 2);
                if (pathMeasure.measureText(shortened(middle)).width <= width) low = middle; else high = middle - 1;
            }
            label.textContent = shortened(low);
        }
    }
    function render() {
        hidePathTooltip();
        localizeStatic();
        if (!rankingLoaded && ['tokens', 'responses'].includes(state.modelRanking)) { modelRanking = state.modelRanking; rankingLoaded = true; }
        byId('ranking-metric').value = modelRanking;
        const resetDraft = draftRevision !== state.draftRevision; draftRevision = state.draftRevision;
        byId('about-panel').hidden = !state.aboutOpen;
        byId('dashboard-content').hidden = !!(state.aboutOpen || state.settingsOpen || state.setupTab);
        if (state.running) localStarted ??= Date.now(); else localStarted = undefined;
        updateActiveTimer();
        const receivers = [];
        for (const [provider, running, endpoint] of [['codex', state.receiverRunning, state.endpoint], ['claude', state.claudeRunning, state.claudeEndpoint], ['cursor', state.cursorRunning, state.cursorEndpoint]]) {
            if (!running || typeof endpoint !== 'string') continue;
            try {
                const url = new URL(endpoint);
                if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) continue;
                receivers.push({ provider, address: url.host });
            } catch { /* Only running loopback receivers have an address to display. */ }
        }
        byId('footer-receivers').replaceChildren(...receivers.map(receiver => {
            const label = byId('footer-receiver-template').content.firstElementChild.cloneNode(true);
            label.querySelector('.receiver-address').textContent = receiver.address;
            label.title = t('Receives {0} activity locally', providerName(receiver.provider));
            label.setAttribute('aria-label', label.title + ': ' + receiver.address);
            return label;
        }));
        byId('footer-receivers').hidden = receivers.length === 0;
        byId('live-receiver-addresses').replaceChildren(...receivers.map(receiver => {
            const label = document.createElement('span'); label.textContent = (receivers.length > 1 ? providerName(receiver.provider) + ' ' : '') + receiver.address; return label;
        }));
        byId('live-receivers').hidden = receivers.length === 0;
        const collectionState = t(state.running ? 'Local monitoring active' : 'Local monitoring inactive');
        set('collection-state', collectionState);
        byId('status').hidden = !state.running;
        const relevant = providers.filter(id => providerRunning(id) || state.enabledProviders?.includes(id) || state.events.some(event => event.adapter === id));
        byId('status-meta').replaceChildren(...(relevant.length ? relevant.map(id => {
            const line = document.createElement('span');
            line.textContent = providerName(id) + ' · ' + t('{0} retained events', state.events.filter(event => event.adapter === id).length.toLocaleString(state.locale)) + ' · ' + t(providerRunning(id) ? 'Collecting' : state.enabledProviders?.includes(id) ? 'Paused' : 'Stopped');
            return line;
        }) : [document.createTextNode(t('{0} retained events', state.events.length.toLocaleString(state.locale)))]));
        byId('live').setAttribute('aria-label', collectionState);

        updateNotice();
        const settings = state.preferences;
        if (settings) {
            document.body.dataset.colorTheme = settings.theme || 'system';
            if ([15, 30, 60].includes(state.chartMinutes)) {
                if (state.chartMinutes !== previousChartMinutes) chartMinutes = state.chartMinutes;
            } else if (previousSettings && previousSettings.chartMinutes !== settings.chartMinutes || !previousSettings && !preferences.chartMinutes) chartMinutes = settings.chartMinutes;
            previousChartMinutes = state.chartMinutes; byId('chart-window').value = String(chartMinutes);
            if (previousSettings && previousSettings.defaultSource !== settings.defaultSource || !previousSettings && !preferences.source) { source = settings.defaultSource; byId('source').value = source; session = ''; }
            if (state.settingsOpen && (!settingsWereOpen || resetDraft)) for (const [key, value] of Object.entries(settings)) { const field = byId('setting-' + key); if (field) { if (field.type === 'checkbox') field.checked = !!value; else field.value = String(value); } }
            if (!state.settingsOpen) byId('setting-exportFormat').value = settings.exportFormat || 'json';
            previousSettings = settings;
            const eventLimit = byId('setting-maxEvents');
            byId('event-limit-range').textContent = '(' + format(Number(eventLimit.min)) + '-' + format(Number(eventLimit.max)) + ')';
            if (eventLimit.validity.valid) eventLimit.removeAttribute('aria-invalid');
            set('retention-note', settings.retentionDays ? t('Local history: {0}. Event limit: {1}. Clear history requires confirmation. Existing exports and agent source files are kept.', t(settings.retentionDays + (settings.retentionDays === 1 ? ' day in SQLite' : ' days in SQLite')), settings.maxEvents.toLocaleString(state.locale)) : t('Memory-only history: up to 24 hours and {0} events. Closing the extension host clears it.', settings.maxEvents.toLocaleString(state.locale)));
        }
        byId('settings-panel').hidden = !state.settingsOpen; settingsWereOpen = !!state.settingsOpen;
        byId('settings-panel').querySelectorAll('input,select').forEach(field => { field.disabled = !!state.busy; });
        byId('live').dataset.running = String(!!state.running);

        set('receiver-label', state.running ? 'Stop collection' : 'Start collection');
        byId('receiver-toggle').dataset.running = String(!!state.running);
        byId('receiver-play').hidden = state.running; byId('receiver-stop').hidden = !state.running;
        document.querySelectorAll('[data-action]').forEach(button => { button.disabled = !!state.busy; });
        document.querySelectorAll('#setup-panel input').forEach(input => { input.disabled = !!state.busy; });
        const setup = state.setup;
        byId('setup-restore').disabled = !!state.busy || !setup?.managed || setup.conflict;
        byId('assistant-restore').disabled = !!state.busy || !state.assistantSetup?.managed || state.assistantSetup.conflict;
        byId('agent-setup-panel').hidden = !state.setupTab;
        byId('setup-panel').hidden = state.setupTab !== 'codex';
        byId('assistant-panel').hidden = state.setupTab !== 'copilot';
        byId('claude-panel').hidden = state.setupTab !== 'claude';
        byId('cursor-panel').hidden = state.setupTab !== 'cursor';
        const cursor = state.cursorSetup;
        byId('cursor-restore').disabled = !!state.busy || !cursor?.managed || cursor.conflict;
        if (cursor && (byId('cursor-panel').dataset.revision !== String(cursor.revision) || resetDraft)) {
            byId('cursor-config-path').value = cursor.options.path;
            byId('cursor-files').checked = cursor.options.files;
            byId('cursor-file-names').checked = cursor.options.fileNames;
            byId('cursor-domain-names').checked = cursor.options.domains;
            byId('cursor-panel').dataset.revision = String(cursor.revision);
        }
        byId('cursor-config-path').disabled = !!state.busy;
        byId('cursor-files').disabled = !!state.busy;
        byId('cursor-file-names').disabled = !!state.busy || !byId('cursor-files').checked;
        byId('cursor-domain-names').disabled = !!state.busy || !byId('cursor-files').checked;
        const claude = state.claudeSetup;
        byId('claude-restore').disabled = !!state.busy || !claude?.managed || claude.conflict;
        byId('claude-config-path').disabled = !!state.busy;
        if (claude && (byId('claude-panel').dataset.revision !== String(claude.revision) || resetDraft)) {
            byId('claude-config-path').value = claude.options.path;
            byId('claude-panel').dataset.revision = String(claude.revision);
        }
        const restartHint = state.restartHint || t('Press {0}, then run Developer: Reload Window.', /Mac/.test(navigator.platform) ? 'Cmd+Shift+P' : 'Ctrl+Shift+P');
        set('assistant-restart', restartHint);
        set('claude-restart', t('{0} For the CLI, exit and reopen Claude Code.', restartHint));
        for (const selected of providers) {
            const running = providerRunning(selected);
            const tab = byId('provider-tab-' + selected); const active = state.setupTab === selected;
            tab.setAttribute('aria-selected', String(active)); tab.tabIndex = active ? 0 : -1; tab.disabled = !!state.busy;
            byId('provider-status-' + selected).textContent = t(running ? 'Collecting' : state.enabledProviders?.includes(selected) ? 'Paused' : 'Stopped');
            tab.dataset.running = String(running);
            const saved = { codex: state.setup, copilot: state.assistantSetup, claude: state.claudeSetup, cursor: state.cursorSetup }[selected];
            const prefix = { codex: 'setup', copilot: 'assistant', claude: 'claude', cursor: 'cursor' }[selected];
            byId(prefix + '-restore').hidden = !saved?.managed;
        }
        if (setup) {
            byId('setup-panel').dataset.revision = String(setup.revision);
            if (setupRevision !== setup.revision || resetDraft) {
                setupRevision = setup.revision;
                byId('config-path').value = setup.options.path;
                byId('disable-analytics').checked = setup.options.disableAnalytics;
                byId('disable-feedback').checked = setup.options.disableFeedback;
                byId('file-names').checked = setup.options.fileNames === true;
                byId('domain-names').checked = setup.options.domains === true;
                document.querySelector('[name=observation][value=' + (setup.options.files ? 'files' : 'usage') + ']').checked = true;
            }
            set('setup-restart', t('{0} For the CLI, exit and reopen Codex. Managed settings may take precedence.', restartHint));
            byId('setup-restore').disabled = !!state.busy || !setup.managed || setup.conflict;
        } else { setupRevision = undefined; }
        updateTargetOptions();
        if (targetFocus && ['codex', 'cursor'].includes(state.setupTab) && !state.busy && (state.setupTab === 'cursor' ? state.cursorSetup : setup)) {
            const field = byId(targetFocus); targetFocus = undefined;
            const focus = field.disabled ? state.setupTab === 'cursor' ? byId('cursor-files') : document.querySelector('[name=observation][value=files]') : field;
            focus.focus({ preventScroll: true });
            focus.scrollIntoView({ block: 'center' });
        }
        const assistant = state.assistantSetup;
        if (assistant) {
            for (const option of byId('assistant-mode').options) option.disabled = !assistant.supported.includes(option.value);
            if (assistant.managed || state.setupTab === 'copilot' && previousSetupTab !== 'copilot' || resetDraft || !assistant.supported.includes(byId('assistant-mode').value)) byId('assistant-mode').value = assistant.mode;
            byId('assistant-mode').disabled = !!state.busy || assistant.managed || !assistant.supported.length;
            byId('assistant-restore').disabled = !!state.busy || assistant.conflict || !assistant.managed;
        }
        previousSetupTab = state.setupTab;
        updateProviderActions();
        const hookConfigured = setup?.hook === 'installed';
        set('hook-badge', { installed: 'Configured', missing: 'Missing', changed: 'Changed', disabled: 'Not configured' }[setup?.hook || 'disabled']);
        byId('hook-badge').dataset.status = setup?.hook || 'disabled';
        set('hook-status', !setup?.managed ? hookConfigured ? 'This hook is configured without saved integration settings. You can remove it without changing agent settings.' : 'Choose target observation above to install this hook when applying settings.' : setup.conflict ? 'Reconcile external configuration edits before changing this hook.' :
            hookConfigured ? 'If target observations are missing, check hook approval in Codex (/hooks in the CLI).' : 'Install using the selected privacy settings, then restart Codex and review /hooks.');
        set('hook-toggle-label', hookConfigured ? 'Remove hook' : 'Install hook');
        byId('hook-install-icon').hidden = hookConfigured; byId('hook-remove-icon').hidden = !hookConfigured;
        byId('hook-toggle').dataset.running = String(hookConfigured);
        byId('hook-toggle').hidden = !setup?.managed && !hookConfigured;
        byId('hook-toggle').disabled = !!state.busy || (!setup?.managed && !hookConfigured) || !!setup?.conflict;
        document.querySelector('[data-action=check-hook]').disabled = !!state.busy;
        updateHookPending();
        const sourceEvents = state.events.filter(event => providers.includes(event.adapter) && (source === 'all' || event.adapter === source));
        byId('request-panels').hidden = ['copilot', 'cursor'].includes(source); byId('targets').closest('section').hidden = source === 'copilot';
        const sessions = [...new Map(sourceEvents.filter(event => event.session).map(event => [sessionKey(event), providerName(event.adapter) + ' · ' + event.session.slice(0, 12)])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
        const all = document.createElement('option'); all.value = ''; all.textContent = t('All sessions');
        byId('session').replaceChildren(all, ...sessions.map(([key, label]) => { const option = document.createElement('option'); option.value = key; option.textContent = label; return option; }));
        if (!sessions.some(([key]) => key === session)) { session = ''; } byId('session').value = session;
        updateFilterResets();
        const query = byId('query').value.toLowerCase().trim();
        const filterKey = JSON.stringify([source, session, query, outcome]);
        if (filterKey !== sessionFilterKey) { sessionPage = 0; sessionFilterKey = filterKey; }
        const matchingEvents = sourceEvents.filter(event => (!session || sessionKey(event) === session) &&
            (!query || `${event.tool || ''} ${event.model || ''} ${event.filePath || ''} ${event.domain || ''}`.toLowerCase().includes(query)));
        renderOutcomeFilters(matchingEvents);
        const events = AgentUsageMeterActivity.filterObservations(matchingEvents, outcome);
        renderSessionOverview(events); renderCollectionFreshness();
        const rowLimit = AgentUsageMeterActivity.tableRowLimit(state.preferences?.tableRowLimit);
        const tools = events.filter(event => event.kind === 'tool');
        const files = events.filter(event => event.kind === 'file');
        const summary = AgentUsageMeterActivity.usageSummary(events, source);
        if (!fileWarningsAvailable()) summary.warnings = undefined;
        for (const key of ['calls', 'tokens', 'success', 'latency', 'sessions', 'warnings']) {
            set(key, metricText(key, summary[key]));
            byId(key).title = summary[key] === undefined ? 'Not measured or not reported by this source' : format(summary[key]) + (key === 'latency' ? ' milliseconds' : key === 'success' ? '%' : ' ' + key);
            byId(key).setAttribute('aria-label', byId(key).title);
        }
        set('calls-detail', 'Completed tool calls');
        set('token-detail', summary.responses ? t(summary.responses === 1 ? '{0} measured response' : '{0} measured responses', summary.responses.toLocaleString(state.locale)) : 'No measured responses');
        set('success-detail', summary.unknown ? t('{0} unknown outcomes excluded', summary.unknown.toLocaleString(state.locale)) : t('{0} known outcomes', summary.known.toLocaleString(state.locale)));
        const threshold = Number.isInteger(state.latencyWarningMs) && state.latencyWarningMs >= 0 && state.latencyWarningMs <= 86400000 ? state.latencyWarningMs : 5000;
        const slow = threshold > 0 && summary.latency !== undefined && summary.latency > threshold;
        byId('metric-latency').classList.toggle('metric-warning', slow);
        byId('metric-warnings').classList.toggle('metric-warning', summary.warnings > 0);
        set('latency-detail', (summary.samples ? t(summary.samples === 1 ? '{0} measured call' : '{0} measured calls', summary.samples.toLocaleString(state.locale)) : t('No latency samples')) + (slow ? ' · ' + t('Above {0}', latencyText(threshold)) : ''));
        byId('latency-detail').title = threshold ? 'Warning above ' + latencyText(threshold) + ' (agent-usage-meter.latencyWarningMs)' : 'Latency warning disabled';
        set('file-detail', summary.warnings === undefined ? 'Not reported by this source' : t('{0} target observations', summary.targets.toLocaleString(state.locale)));
        renderSplits(events);
        const diagnostics = renderDiagnostics(events);
        renderModelRanking(diagnostics.models);
        const groups = new Map();
        for (const event of tools) {
            const name = event.tool || '(unspecified)';
            const group = groups.get(name) || { calls: 0, errors: 0, unknown: 0, duration: 0, samples: 0 };
            group.calls++; if (event.outcome === 'error') group.errors++; if (event.outcome === 'unknown') group.unknown++;
            if (event.durationMs !== undefined) { group.duration += event.durationMs; group.samples++; } groups.set(name, group);
        }
        const toolColumns = [[3, tools.some(event => event.outcome === 'unknown')],
            [7, tools.some(event => event.toolInputBytes !== undefined)], [8, tools.some(event => event.toolOutputBytes !== undefined)]];
        for (const [index, visible] of toolColumns) byId('tools').closest('table').tHead.rows[0].cells[index].hidden = !visible;
        byId('tools').replaceChildren(...[...groups].sort((a, b) => b[1].calls - a[1].calls).slice(0, rowLimit).map(([name, g]) => {
            const average = g.samples ? format(g.duration / g.samples) + ' ms' : '—';
            const details = diagnostics.tools.find(group => group.tool === (name === '(unspecified)' ? '' : name));
            const toolRow = row([name, format(g.calls), format(g.errors), format(g.unknown), average, latencyText(details?.latency.median), latencyText(details?.latency.p95), format(details?.inputBytes), format(details?.outputBytes)]);
            for (const [index, visible] of toolColumns) toolRow.cells[index].hidden = !visible;
            for (const [index, samples] of [[7, details?.inputSamples], [8, details?.outputSamples]]) {
                const cell = toolRow.cells[index]; cell.title = t('{0} of {1} calls', format(samples || 0), format(g.calls)); cell.setAttribute('aria-label', cell.textContent + ' · ' + cell.title); cell.tabIndex = 0;
            }
            const latency = toolRow.cells[4];
            latency.title = t('Average latency') + ': ' + average + ' · ' + (g.samples
                ? t(g.samples === 1 ? '{0} measured call' : '{0} measured calls', format(g.samples)) : t('No latency samples'));
            latency.setAttribute('aria-label', latency.title); latency.tabIndex = 0;
            return toolRow;
        }));
        set('empty', state.events.length ? 'No tool calls match the current filters.' : 'Choose a source and configure its integration to see reported activity.');
        byId('empty').hidden = groups.size > 0; renderPie(groups); renderSparks(events);
        byId('models').replaceChildren(...diagnostics.models.sort((a, b) => b.responses - a.responses).slice(0, rowLimit).map(detail => {
            const cached = format(detail.cacheReadTokens);
            const modelRow = row([providerName(detail.adapter), detail.model || '(unspecified)', t('{0} of {1}', format(detail.measuredResponses), format(detail.responses)), format(detail.inputTokens), format(detail.outputTokens), format(detail.reasoningTokens), latencyText(detail.firstToken.median) + ' / ' + latencyText(detail.firstToken.p95), cached, percentage(detail.cacheRatio), format(detail.cacheWriteTokens), money(detail.costUsdMicros)]);
            const measured = modelRow.cells[2];
            measured.title = t('{0} of {1} responses', format(detail.measuredResponses), format(detail.responses));
            measured.setAttribute('aria-label', measured.title); measured.tabIndex = 0;
            const cachedCell = modelRow.cells[7];
            cachedCell.title = t('Cached input') + ': ' + cached + ' · ' + (detail.cacheSamples ? t(detail.cacheSamples === 1 ? '{0} measured response' : '{0} measured responses', format(detail.cacheSamples)) : t('No measured responses'));
            cachedCell.setAttribute('aria-label', cachedCell.title); cachedCell.tabIndex = 0;
            for (const [index, samples] of [[5, detail.reasoningSamples], [6, detail.firstToken.samples], [8, detail.cacheSamples], [9, detail.cacheWriteSamples], [10, detail.costSamples]]) {
                const cell = modelRow.cells[index]; cell.title = t('{0} of {1} responses', format(samples), format(detail.responses));
                cell.setAttribute('aria-label', cell.textContent + ' · ' + cell.title); cell.tabIndex = 0;
            }
            return modelRow;
        }));
        const requests = events.filter(event => event.kind === 'api');
        const failedRequests = requests.filter(event => requestOutcome(event) === 'error');
        const unknownRequests = requests.filter(event => requestOutcome(event) === 'unknown');
        set('api-total', format(requests.length)); set('api-errors', format(failedRequests.length)); set('api-unknown', format(unknownRequests.length));
        const statuses = new Map();
        for (const request of requests) {
            const key = request.httpStatus === undefined ? 'Not reported' : 'HTTP ' + request.httpStatus;
            statuses.set(key, (statuses.get(key) || 0) + 1);
        }
        byId('api-statuses').replaceChildren(...[...statuses].sort((a, b) => a[0].localeCompare(b[0])).map(([status, count]) => {
            const item = row([t(status), format(count)]);
            if (status === 'Not reported') {
                const cell = item.cells[0]; cell.tabIndex = 0;
                cell.title = t('No HTTP status code was supplied. The outcome is tracked separately.');
                cell.setAttribute('aria-label', cell.textContent + '. ' + cell.title);
            }
            return item;
        }));
        set('api-detail', 'No reported request attempts'); byId('api-detail').hidden = requests.length > 0;
        const approvals = new Map();
        const decisions = events.filter(event => event.kind === 'decision');
        for (const event of decisions) {
            const name = event.tool || '(unspecified)'; const group = approvals.get(name) || { approved: 0, denied: 0, unknown: 0 };
            group[event.decision === 'approved' || event.decision === 'denied' ? event.decision : 'unknown']++;
            approvals.set(name, group);
        }
        byId('approvals').replaceChildren(...[...approvals].slice(0, rowLimit).map(([name, g]) => row([name, format(g.approved), format(g.denied), format(g.unknown)])));
        set('approval-approved', format(decisions.filter(event => event.decision === 'approved').length));
        set('approval-denied', format(decisions.filter(event => event.decision === 'denied').length));
        set('approval-unknown', format(decisions.filter(event => event.decision !== 'approved' && event.decision !== 'denied').length));
        set('approval-detail', 'No reported approval decisions'); byId('approval-detail').hidden = decisions.length > 0;
        const targets = new Map();
        for (const event of files) {
            const target = event.filePath || (event.fileCategory === 'sensitive-pattern' ? '(sensitive target)' : '(name not collected)');
            const folder = event.pathDetails?.folder || '—';
            const type = event.targetType === 'directory' ? 'directory' : event.fileType || 'file';
            const operation = event.operation || 'unknown'; const key = JSON.stringify([target, folder, type, operation]);
            const group = targets.get(key) || { target, folder, type, operation, event, count: 0, warning: false };
            group.count++; group.warning ||= event.fileCategory === 'sensitive-pattern'; targets.set(key, group);
        }
        byId('targets').replaceChildren(...[...targets.values()].sort((a, b) => b.count - a.count).slice(0, rowLimit)
            .map(g => {
                const tr = row([g.target, '—', t(g.type), t(g.operation), format(g.count)]);
                if (g.event.filePath) {
                    pathCell(tr.cells[0], g.event, true);
                    const folder = byId('target-reveal-template').content.firstElementChild.cloneNode(true);
                    folder.title = g.folder; folder.setAttribute('aria-label', t('Show in folder') + ': ' + g.folder);
                    folder.dataset.eventId = g.event.id; folder.disabled = !!state.busy || !g.event.pathDetails?.local;
                    tr.cells[1].replaceChildren(folder);
                }
                if (g.warning) {
                    tr.className = 'observation-row caution';
                    const badge = byId('target-warning-template').content.firstElementChild.cloneNode(true);
                    badge.title = t('Matches a sensitive-path pattern'); badge.setAttribute('aria-label', badge.title);
                    (tr.cells[0].querySelector('.target-path') || tr.cells[0]).append(badge);
                }
                return tr;
            }));
        const domains = new Map();
        for (const event of events) {
            if (event.kind !== 'web' || !event.domain) continue;
            const key = JSON.stringify([event.adapter, event.session || '', event.domain]);
            const group = domains.get(key) || { domain: event.domain, session: event.session, adapter: event.adapter, count: 0, last: event.timestamp };
            group.count++; group.last = Math.max(group.last, event.timestamp); domains.set(key, group);
        }
        byId('domains').replaceChildren(...[...domains.values()].sort((a, b) => b.last - a.last || a.domain.localeCompare(b.domain) || (a.session || '').localeCompare(b.session || '')).slice(0, rowLimit).map(group => {
            const seen = new Date(group.last).toLocaleDateString(state.locale, { month: 'short', day: 'numeric' }) + ' ' + formatTime(group.last);
            const item = row([group.domain, group.session?.slice(0, 12) || '—', seen, format(group.count)]);
            item.cells[1].title = providerName(group.adapter) + ' · ' + (group.session || '—');
            item.cells[2].title = new Date(group.last).toLocaleDateString(state.locale) + ' ' + formatTime(group.last);
            return item;
        }));
        const tones = new Map([['success', 'positive'], ['approved', 'approved'], ['error', 'negative'], ['denied', 'negative'], ['sensitive-pattern', 'caution'], ['other', 'category'], ['unknown', 'neutral']]);
        const focusedObservation = document.activeElement?.matches('#recent tr') ? document.activeElement.dataset.observationId : undefined;
        const showTokens = events.some(event => tokenMeasurement(event));
        byId('recent-tokens-header').hidden = !showTokens;
        byId('recent').replaceChildren(...events.filter(event => event.kind !== 'compaction' || event.compactionCount > 0).slice(-rowLimit).reverse().map(event => {
            const tokens = tokenMeasurement(event);
            const status = event.fileCategory || event.decision || (event.kind === 'api' ? requestOutcome(event) : event.outcome) || 'unknown';
            const tr = row([
                formatTime(event.timestamp), providerName(event.adapter), t(event.kind), event.tool || event.model || '—', status,
                tokens?.text || '—',
                event.filePath || event.domain || (event.httpStatus !== undefined ? 'HTTP ' + event.httpStatus + (event.attempt !== undefined ? ' · attempt ' + event.attempt : '') : '—'),
                event.session?.slice(0, 12) || '—',
            ]);
            tr.dataset.observationId = event.id;
            const tokenCell = tr.cells[5]; tokenCell.hidden = !showTokens;
            if (tokens) { tokenCell.title = tokens.detail; tokenCell.setAttribute('aria-label', tokens.detail); tokenCell.tabIndex = 0; }
            const tone = tones.get(status) || 'neutral'; tr.className = 'observation-row ' + tone;
            const badge = document.createElement('span'); badge.className = 'event-status ' + tone; badge.textContent = t(status);
            tr.cells[4].replaceChildren(badge);
            if (event.filePath) pathCell(tr.cells[6], event);
            return tr;
        }));
        if (focusedObservation) { const row = [...byId('recent').rows].find(row => row.dataset.observationId === focusedObservation); if (row) { row.tabIndex = -1; row.focus({ preventScroll: true }); } }
        renderTraces(); renderChart(events); fitPaths(); updateCopyFeedback();
    }
    function renderModelRanking(models) {
        const focusedModel = byId('model-ranking').contains(document.activeElement) ? document.activeElement.dataset.modelKey : undefined;
        const ranked = models.map(model => ({ ...model, value: modelRanking === 'responses' ? model.responses : model.inputTokens === undefined || model.outputTokens === undefined ? undefined : Number.isSafeInteger(model.inputTokens + model.outputTokens) ? model.inputTokens + model.outputTokens : undefined }));
        ranked.sort((a, b) => (b.value ?? -1) - (a.value ?? -1) || a.adapter.localeCompare(b.adapter) || (a.model || '').localeCompare(b.model || ''));
        const top = ranked.slice(0, 10), max = Math.max(1, ...top.map(model => model.value ?? 0));
        byId('model-ranking').replaceChildren(...top.map(model => {
            const item = document.createElement('li'); const heading = document.createElement('div'); heading.className = 'ranking-heading';
            const name = document.createElement('span'); name.textContent = providerName(model.adapter) + ' · ' + (model.model || t('(unspecified)'));
            const reading = document.createElement('span'); reading.textContent = format(model.value); heading.append(name, reading);
            const track = document.createElement('span'); track.className = 'ranking-track'; const fill = document.createElement('span'); fill.style.width = ((model.value ?? 0) / max * 100) + '%'; track.append(fill);
            item.dataset.modelKey = JSON.stringify([model.adapter, model.model || '']);
            item.tabIndex = 0; item.title = name.textContent + ' · ' + t(modelRanking === 'tokens' ? 'Measured tokens' : 'Responses') + ': ' + format(model.value) + ' · ' + t('{0} of {1} responses', format(model.measuredResponses), format(model.responses)); item.setAttribute('aria-label', item.title);
            item.append(heading, track); return item;
        }));
        if (focusedModel) [...byId('model-ranking').children].find(item => item.dataset.modelKey === focusedModel)?.focus({ preventScroll: true });
        set('ranking-detail', 'No measured responses');
        byId('ranking-detail').hidden = models.length > 0;
    }
    const relativeObservation = timestamp => {
        if (timestamp === undefined) return t('No retained activity');
        const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
        const value = seconds < 60 ? -seconds : seconds < 3600 ? -Math.floor(seconds / 60) : seconds < 86400 ? -Math.floor(seconds / 3600) : -Math.floor(seconds / 86400);
        return new Intl.RelativeTimeFormat(state.locale, { numeric: 'auto' }).format(value, seconds < 60 ? 'second' : seconds < 3600 ? 'minute' : seconds < 86400 ? 'hour' : 'day');
    };
    function updateObservationTimes() {
        for (const label of document.querySelectorAll('[data-observed-at]')) {
            const value = relativeObservation(Number(label.dataset.observedAt));
            if (label.textContent !== value) label.textContent = value;
        }
    }
    function renderOutcomeFilters(events) {
        const counts = AgentUsageMeterActivity.outcomeCounts(events);
        for (const name of ['all', 'success', 'error', 'unknown', 'other']) {
            set('outcome-' + name, format(counts[name]));
            const button = document.querySelector('[data-outcome="' + name + '"]');
            button.setAttribute('aria-pressed', String(outcome === name));
        }
        const track = byId('outcome-distribution'); track.replaceChildren();
        const labels = { success: 'Successful', error: 'Failed', unknown: 'Unknown', other: 'Other' };
        const label = Object.keys(labels).map(name => t(labels[name]) + ': ' + format(counts[name])).join(' · ');
        track.title = label; track.setAttribute('aria-label', label);
        for (const { key, width } of AgentUsageMeterActivity.outcomeSegments(counts)) {
            const segment = document.createElement('span'); segment.className = 'outcome-segment ' + key;
            segment.style.width = width + '%'; track.append(segment);
        }
    }
    function renderSessionOverview(events) {
        const focused = document.activeElement?.closest('#session-rows button')?.dataset.sessionKey;
        const pageFocus = document.activeElement?.closest('#session-pagination button');
        const data = AgentUsageMeterActivity.sessionOverview(events, 8, Date.now(), sessionPage);
        sessionPage = data.page;
        const { peak, tokenPeak } = data;
        set('session-coverage', t('{0}-{1} of {2}', format(data.total ? data.offset + 1 : 0), format(data.offset + data.rows.length), format(data.total)));
        byId('session-pagination').hidden = data.pages <= 1;
        byId('session-previous').disabled = sessionPage === 0;
        byId('session-next').disabled = sessionPage + 1 >= data.pages;
        const pageLabel = t('Page {0} of {1}', format(sessionPage + 1), format(data.pages));
        if (byId('session-page').textContent !== pageLabel) byId('session-page').textContent = pageLabel;
        if (pageFocus && (pageFocus.disabled || data.pages <= 1)) {
            const fallback = data.pages <= 1 ? byId('session') : byId(pageFocus.id === 'session-next' ? 'session-previous' : 'session-next');
            fallback.focus({ preventScroll: true });
        }
        byId('session-empty').hidden = data.rows.length > 0;
        byId('session-footer').hidden = !data.unassigned && data.pages <= 1;
        byId('session-unassigned').hidden = !data.unassigned;
        set('session-unassigned', t('Observations without a session: {0}', format(data.unassigned)));
        const range = byId('session-time-range'); range.replaceChildren(); range.hidden = !data.rows.length;
        if (data.start !== undefined) for (const timestamp of [data.start, data.end]) {
            const label = document.createElement('time'); label.dateTime = new Date(timestamp).toISOString();
            label.textContent = new Date(timestamp).toLocaleString(state.locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', ...(state.preferences?.timeFormat === '12h' ? { hourCycle: 'h12' } : state.preferences?.timeFormat === '24h' ? { hourCycle: 'h23' } : { hourCycle: state.systemHourCycle || 'h23' }) }); range.append(label);
        }
        byId('session-rows').replaceChildren(...data.rows.map(group => {
            const item = row(['', '', '', format(group.calls), format(group.errors)]);
            const select = document.createElement('button'); select.type = 'button'; select.className = 'session-select';
            select.textContent = providerName(group.adapter) + ' · ' + group.session.slice(0, 8); select.title = providerName(group.adapter) + ' · ' + group.session;
            select.dataset.sessionKey = group.key;
            const seen = document.createElement('small'); seen.className = 'session-seen'; seen.dataset.observedAt = String(group.last); seen.textContent = relativeObservation(group.last); seen.title = t('Last seen') + ': ' + new Date(group.last).toLocaleString(state.locale);
            const identity = document.createElement('div'); identity.className = 'session-lines'; identity.append(select, seen);
            item.cells[0].append(identity);
            const chart = svgNode('svg', { viewBox: '0 0 280 32', preserveAspectRatio: 'none', class: 'session-timeline', role: 'img', tabindex: '0', 'aria-label': t('Observed activity') + ': ' + format(group.observations) + ' · ' + new Date(group.first).toLocaleString(state.locale) + ' - ' + new Date(group.last).toLocaleString(state.locale) });
            chart.append(svgNode('line', { x1: 0, x2: 280, y1: 31, y2: 31, class: 'session-baseline' }));
            for (const x of [0.5, 279.5]) chart.append(svgNode('line', { x1: x, x2: x, y1: 26, y2: 31, class: 'session-axis-mark', 'vector-effect': 'non-scaling-stroke' }));
            group.buckets.forEach((bucket, index) => {
                if (!bucket.count) return;
                const height = Math.max(2, 28 * bucket.count / peak);
                const bar = svgNode('rect', { x: index * 8.75 + 1, y: 31 - height, width: 6.75, height, rx: 1, class: 'session-bar' });
                bar.append(svgNode('title', {}, new Date(bucket.start).toLocaleString(state.locale) + ' - ' + new Date(Math.min(bucket.end, data.end)).toLocaleTimeString(state.locale) + ' · ' + t('Observations') + ': ' + format(bucket.count) + ' · ' + t('Errors') + ': ' + format(bucket.errors)));
                chart.append(bar);
                if (bucket.errors) {
                    const height = Math.max(1, 28 * bucket.errors / peak);
                    const failures = svgNode('rect', { x: index * 8.75 + 1, y: 31 - height, width: 6.75, height, rx: 1, class: 'session-bar error' });
                    failures.append(svgNode('title', {}, new Date(bucket.start).toLocaleString(state.locale) + ' · ' + t('Errors') + ': ' + format(bucket.errors)));
                    chart.append(failures);
                }
            });
            item.cells[1].append(chart);
            const reading = document.createElement('span'); reading.className = 'session-token-reading';
            reading.textContent = group.tokens === undefined ? '—' : compact(group.input) + ' / ' + compact(group.output);
            const meter = document.createElement('div'); meter.className = 'session-token-meter'; meter.setAttribute('aria-hidden', 'true');
            for (const name of ['input', 'output']) { const segment = document.createElement('span'); segment.className = name; segment.style.width = (group.tokens === undefined ? 0 : 100 * group[name] / tokenPeak) + '%'; meter.append(segment); }
            const tokens = document.createElement('div'); tokens.className = 'session-lines'; tokens.append(reading, meter);
            item.cells[2].append(tokens); item.cells[2].tabIndex = 0;
            item.cells[2].title = t('Input tokens') + ': ' + format(group.input) + ' · ' + t('Output tokens') + ': ' + format(group.output) + ' · ' + t('{0} of {1} responses', format(group.measured), format(group.responses));
            if (group.errors) item.cells[4].classList.add('session-errors');
            return item;
        }));
        if (focused) [...byId('session-rows').querySelectorAll('button')].find(button => button.dataset.sessionKey === focused)?.focus({ preventScroll: true });
    }
    function renderCollectionFreshness() {
        const activity = AgentUsageMeterActivity.collectionActivity(state.events);
        const configured = { codex: state.setup?.managed, copilot: state.assistantSetup?.managed, claude: state.claudeSetup?.configured, cursor: state.cursorSetup?.configured };
        const relevant = activity.filter(group => group.observations || configured[group.adapter] || providerRunning(group.adapter) || state.enabledProviders?.includes(group.adapter));
        byId('freshness-empty').hidden = relevant.length > 0;
        const peak = Math.max(1, ...relevant.flatMap(group => group.buckets.map(bucket => bucket.count)));
        byId('freshness-rows').replaceChildren(...relevant.map(group => {
            const container = document.createElement('div'); container.className = 'freshness-row'; container.dataset.provider = group.adapter;
            const header = document.createElement('div'); header.className = 'freshness-heading';
            const name = document.createElement('strong'); name.textContent = providerName(group.adapter);
            const status = document.createElement('span'); status.className = 'freshness-status'; status.dataset.running = String(providerRunning(group.adapter));
            status.textContent = t(providerRunning(group.adapter) ? 'Collecting' : state.enabledProviders?.includes(group.adapter) ? 'Paused' : configured[group.adapter] ? 'Stopped' : 'Not configured'); header.append(name, status);
            const chart = svgNode('svg', { viewBox: '0 0 286 10', width: 286, height: 10, preserveAspectRatio: 'xMinYMin meet', class: 'freshness-heatmap', role: 'img', tabindex: '0', 'aria-label': providerName(group.adapter) + ' · ' + t('Last 60 minutes') + ' · ' + t('Observations') + ': ' + format(group.buckets.reduce((sum, bucket) => sum + bucket.count, 0)) });
            group.buckets.forEach((bucket, index) => {
                const tile = svgNode('rect', { x: index * 12, y: 0, width: 10, height: 10, rx: 2, class: bucket.count ? 'heat-observed' : 'heat-empty', opacity: bucket.count ? .3 + .7 * bucket.count / peak : 1 });
                tile.append(svgNode('title', {}, new Date(bucket.start).toLocaleTimeString(state.locale) + ' - ' + new Date(bucket.end).toLocaleTimeString(state.locale) + ' · ' + t('Observations') + ': ' + format(bucket.count))); chart.append(tile);
            });
            const seen = document.createElement('span'); seen.className = 'freshness-seen'; if (group.last !== undefined) seen.dataset.observedAt = String(group.last); seen.textContent = relativeObservation(group.last);
            seen.title = group.last === undefined ? t('No retained activity') : t('Last seen') + ': ' + new Date(group.last).toLocaleString(state.locale);
            const scroll = document.createElement('div'); scroll.className = 'freshness-scroll'; scroll.append(chart);
            container.append(header, scroll, seen); return container;
        }));
    }
    const percentage = value => value === undefined ? '—' : format(value) + '%';
    const money = value => value === undefined ? '—' : new Intl.NumberFormat(state.locale, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 6 }).format(value / 1e6);
    const coverage = (samples, responses) => samples ? t('{0} of {1} responses', format(samples), format(responses)) : t('No measured responses');
    function renderDiagnostics(events) {
        const data = AgentUsageMeterActivity.usageDiagnostics(events);
        set('cache-ratio', percentage(data.cacheRatio));
        set('cache-coverage', coverage(data.cacheSamples, data.responses));
        set('request-largest', format(data.input.max));
        set('request-coverage', coverage(data.input.samples, data.responses) + (data.inputs.length ? ' · ' + t('Latest {0} shown', format(data.inputs.length)) : ''));
        set('reported-cost', money(data.costUsdMicros));
        set('cost-coverage', coverage(data.costSamples, data.responses));
        set('compaction-total', format(data.compactionCount));
        set('request-input-detail', t('Median {0} · P95 {1}', format(data.input.median), format(data.input.p95)));
        renderLatency(data);
        byId('compactions').replaceChildren(...data.compactions.map(({ event, cacheBefore, cacheAfter }) => row([formatTime(event.timestamp), providerName(event.adapter), format(event.compactionCount), t(event.compactionType || 'unknown'), t(event.outcome || 'unknown'), latencyText(event.durationMs), format(event.preTokens), format(event.postTokens), percentage(cacheBefore), percentage(cacheAfter)])));
        set('reasoning-total', format(data.reasoningTokens));
        set('reasoning-detail', coverage(data.reasoningSamples, data.responses));
        const reasoning = byId('reasoning-share');
        reasoning.hidden = data.reasoningShare === undefined;
        if (data.reasoningShare === undefined) { reasoning.removeAttribute('aria-valuenow'); reasoning.removeAttribute('aria-valuetext'); }
        else {
            reasoning.setAttribute('aria-valuenow', data.reasoningShare);
            reasoning.setAttribute('aria-valuetext', percentage(data.reasoningShare) + ' · ' + t('{0} of {1} responses', format(data.reasoningShareSamples), format(data.responses)));
            reasoning.firstElementChild.style.width = data.reasoningShare + '%';
        }
        set('reasoning-share-label', percentage(data.reasoningShare));
        byId('reasoning-share-label').parentElement.hidden = data.reasoningShare === undefined;
        renderCompactionOutcomes(data);
        renderCacheTrend(data.cacheTimeline);
        renderInputTrend(data.inputs);
        return data;
    }
    function renderLatency(data) {
        const series = [['Tool calls', data.toolLatency], ['API requests', data.requestLatency], ['Time to first token', data.firstToken]];
        const max = Math.max(...series.map(([, d]) => d.p95 ?? 0));
        const position = value => max && value !== undefined ? 100 * value / max : 0;
        byId('latency-diagnostics').replaceChildren(...series.map(([name, d]) => {
            const item = document.createElement('li');
            const heading = document.createElement('div'); heading.className = 'latency-name';
            const label = document.createElement('span'); label.textContent = t(name);
            const samples = document.createElement('span'); samples.textContent = d.samples ? t('Samples') + ': ' + format(d.samples) : '—'; samples.title = t('Samples'); samples.setAttribute('aria-label', t('Samples') + ': ' + format(d.samples));
            heading.append(label, samples);
            const values = document.createElement('div'); values.className = 'latency-values'; values.hidden = d.samples === 0;
            for (const [title, value] of [['Median', d.median], ['P95', d.p95]]) {
                const reading = document.createElement('span'); reading.textContent = latencyText(value); reading.setAttribute('aria-label', t(title) + ': ' + latencyText(value)); values.append(reading);
            }
            const bar = document.createElement('div'); bar.className = 'latency-track'; bar.hidden = d.samples === 0; bar.setAttribute('aria-hidden', 'true');
            const median = document.createElement('span'); median.className = 'latency-median'; median.style.width = position(d.median) + '%';
            const p95 = document.createElement('span'); p95.className = 'latency-p95'; p95.style.left = position(d.p95) + '%';
            bar.append(median, p95); item.append(heading, values, bar); return item;
        }));
        set('latency-scale', max ? '0–' + latencyText(max) : '');
    }
    function renderCompactionOutcomes(data) {
        const root = byId('compaction-outcomes');
        root.hidden = !data.compactionCount;
        const bar = document.createElement('div'); bar.className = 'outcome-bar'; bar.setAttribute('aria-hidden', 'true');
        const legend = document.createElement('ul'); legend.className = 'outcome-legend';
        for (const group of data.compactionOutcomes.filter(group => group.count > 0)) {
            const segment = document.createElement('span'); segment.className = group.outcome;
            segment.style.width = (data.compactionCount ? 100 * group.count / data.compactionCount : 0) + '%';
            bar.append(segment);
            const item = document.createElement('li'); item.className = group.outcome;
            item.textContent = t(group.outcome) + ': ' + (data.compactionCount === undefined ? '—' : format(group.count)); legend.append(item);
        }
        root.replaceChildren(bar, legend);
    }
    function pointDetail(id, text = '') { set(id, text); byId(id).hidden = !text; }
    let activeCacheId; let cacheTimeline = { series: [] };
    function renderCacheTrend(data = cacheTimeline) {
        cacheTimeline = data;
        const chart = byId('cache-trend'), focused = chart.contains(document.activeElement);
        const width = Math.max(120, chart.getBoundingClientRect().width || 900), left = 44, right = 16, top = 12, bottom = 122;
        const height = width < 420 && data.end - data.start >= 86400000 ? 170 : 150;
        chart.style.height = height + 'px'; chart.setAttribute('viewBox', `0 0 ${width} ${height}`);
        const timeLabel = value => (data.end - data.start >= 86400000 ? new Date(value).toLocaleDateString(state.locale, { month: 'short', day: 'numeric' }) + ' ' : '') + formatTime(value, true);
        const x = time => left + (time - data.start) / Math.max(60000, data.end - data.start) * (width - left - right);
        const y = ratio => bottom - ratio / 100 * (bottom - top);
        const nodes = [0, 50, 100].flatMap(ratio => [svgNode('line', { x1: left, x2: width - right, y1: y(ratio), y2: y(ratio), class: 'cache-grid' }), svgNode('text', { x: left - 8, y: y(ratio) + 4, 'text-anchor': 'end' }, ratio + '%')]);
        const points = data.series.flatMap(series => series.points.filter(point => point.ratio !== undefined).map(point => ({ ...point, adapter: series.adapter, id: series.adapter + ':' + point.timestamp })));
        if (!points.some(point => point.id === activeCacheId)) activeCacheId = points[0]?.id;
        let index = 0;
        const legend = [];
        for (const series of data.series) {
            let path = '', connected = false;
            for (const point of series.points) {
                if (point.ratio === undefined) { connected = false; continue; }
                path += (connected ? ' L ' : ' M ') + x((point.timestamp + point.end) / 2) + ' ' + y(point.ratio); connected = true;
            }
            nodes.push(svgNode('path', { d: path, class: 'cache-line ' + series.adapter }));
            for (const point of points.filter(point => point.adapter === series.adapter)) {
                const label = t('{0} · {1}–{2} · Cache read {3} · {4}', providerName(point.adapter), timeLabel(point.timestamp), timeLabel(point.end), percentage(point.ratio), t(point.samples === 1 ? '{0} measured response' : '{0} measured responses', format(point.samples)));
                const dot = svgNode('circle', { cx: x((point.timestamp + point.end) / 2), cy: y(point.ratio), r: 3.5, class: 'cache-point ' + point.adapter, role: 'img', tabindex: point.id === activeCacheId ? 0 : -1, 'data-index': index++, 'aria-label': label });
                dot.append(svgNode('title', {}, label));
                dot.addEventListener('focus', () => { activeCacheId = point.id; chart.querySelectorAll('.cache-point').forEach(item => { item.tabIndex = item === dot ? 0 : -1; }); pointDetail('cache-point-detail', label); });
                dot.addEventListener('pointerenter', () => pointDetail('cache-point-detail', label)); nodes.push(dot);
            }
            if (series.points.some(point => point.ratio !== undefined)) { const item = document.createElement('li'); item.className = series.adapter; item.textContent = providerName(series.adapter); legend.push(item); }
        }
        if (points.length) {
            nodes.push(svgNode('text', { x: left, y: 146 }, timeLabel(data.start)), svgNode('text', { x: width - right, y: height - 4, 'text-anchor': 'end' }, timeLabel(data.end)));
        } else nodes.push(svgNode('text', { x: width / 2, y: 68, 'text-anchor': 'middle' }, t('No cache measurements')));
        chart.replaceChildren(...nodes); byId('cache-trend-legend').replaceChildren(...legend);
        if (focused) chart.querySelector('[tabindex="0"]')?.focus({ preventScroll: true });
        else pointDetail('cache-point-detail');
    }
    let requestInputs = []; let activeInputId;
    function renderInputTrend(inputs = requestInputs) {
        requestInputs = inputs;
        const chart = byId('input-trend');
        const restoreFocus = chart.contains(document.activeElement);
        if (!inputs.some(event => event.id === activeInputId)) activeInputId = inputs[0]?.id;
        const nodes = [];
        const width = Math.max(120, byId('input-trend').clientWidth || 600), right = width - 10, range = right - 42;
        byId('input-trend').setAttribute('viewBox', '0 0 ' + width + ' 120');
        if (inputs.length) {
            const start = inputs[0].timestamp, end = inputs.at(-1).timestamp, max = Math.max(...inputs.map(event => event.inputTokens), 1);
            nodes.push(svgNode('line', { x1: 42, y1: 96, x2: right, y2: 96, stroke: 'var(--line)' }));
            nodes.push(svgNode('text', { x: 36, y: 16, 'text-anchor': 'end' }, compact(max)), svgNode('text', { x: 36, y: 99, 'text-anchor': 'end' }, '0'));
            nodes.push(svgNode('text', { x: 42, y: 116 }, formatTime(start, true)), svgNode('text', { x: right, y: 116, 'text-anchor': 'end' }, formatTime(end, true)));
            for (const [index, event] of inputs.entries()) {
                const label = providerName(event.adapter) + ' · ' + formatTime(event.timestamp) + ' · ' + (event.model || '—') + ' · ' + t('Input tokens') + ': ' + format(event.inputTokens);
                const point = svgNode('circle', { cx: start === end ? (42 + right) / 2 : 42 + range * (event.timestamp - start) / (end - start), cy: 96 - 82 * event.inputTokens / max, r: 3, class: 'input-dot', role: 'img', tabindex: event.id === activeInputId ? 0 : -1, 'data-index': index, 'aria-label': label });
                point.append(svgNode('title', {}, label));
                point.addEventListener('focus', () => {
                    activeInputId = event.id;
                    chart.querySelectorAll('.input-dot').forEach(dot => { dot.tabIndex = dot === point ? 0 : -1; });
                    pointDetail('input-point-detail', label);
                });
                point.addEventListener('pointerenter', () => pointDetail('input-point-detail', label));
                nodes.push(point);
            }
        } else nodes.push(svgNode('text', { x: width / 2, y: 60, 'text-anchor': 'middle' }, t('No measured responses')));
        chart.replaceChildren(...nodes);
        if (restoreFocus) chart.querySelector('[tabindex="0"]')?.focus({ preventScroll: true });
        else pointDetail('input-point-detail');
    }
    function installPointNavigation(id, selector) {
        byId(id).addEventListener('keydown', event => {
            const point = event.target.closest(selector);
            if (!point || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault(); const points = [...byId(id).querySelectorAll(selector)]; const index = Number(point.dataset.index);
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? points.length - 1 : Math.max(0, Math.min(points.length - 1, index + (event.key === 'ArrowLeft' ? -1 : 1)));
            points[next]?.focus({ preventScroll: true });
        });
    }
    installPointNavigation('input-trend', '.input-dot');
    installPointNavigation('cache-trend', '.cache-point');
    for (const [id, detail] of [['input-trend', 'input-point-detail'], ['cache-trend', 'cache-point-detail']]) byId(id).addEventListener('focusout', event => { if (!byId(id).contains(event.relatedTarget)) pointDetail(detail); });
    byId('cache-trend').addEventListener('pointerleave', () => {
        const focused = byId('cache-trend').contains(document.activeElement) ? document.activeElement : undefined;
        pointDetail('cache-point-detail', focused?.getAttribute('aria-label'));
    });
    byId('input-trend').addEventListener('pointerleave', () => {
        const focused = byId('input-trend').contains(document.activeElement) ? document.activeElement : undefined;
        pointDetail('input-point-detail', focused?.getAttribute('aria-label'));
    });
    function renderSplits(events) {
        const relevant = providers.filter(id => providerRunning(id) || state.events.some(event => event.adapter === id));
        const compare = source === 'all' && relevant.length > 1;
        const summaries = relevant.map(provider => [provider, AgentUsageMeterActivity.usageSummary(events, provider)]);
        for (const key of ['calls', 'tokens', 'success', 'latency', 'sessions', 'warnings']) {
            const split = byId('split-' + key); split.hidden = !compare;
            split.replaceChildren(...(compare ? summaries.map(([provider, summary]) => {
                const line = document.createElement('div'); line.className = 'provider-measurement ' + provider;
                const name = document.createElement('span'); name.textContent = providerName(provider);
                const value = document.createElement('strong'); value.textContent = metricText(key, summary[key]);
                value.title = summary[key] === undefined ? 'Not measured or not reported' : format(summary[key]) + (key === 'latency' ? ' milliseconds' : key === 'success' ? '%' : ' ' + key);
                line.append(name, value); return line;
            }) : []));
        }
    }
    const ns = 'http://www.w3.org/2000/svg';
    function svgNode(tag, attrs = {}, text) {
        const node = document.createElementNS(ns, tag);
        for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
        if (text !== undefined) node.textContent = t(String(text));
        return node;
    }
    function renderPie(groups) {
        const sorted = [...groups].sort((a, b) => b[1].calls - a[1].calls);
        const total = sorted.reduce((sum, [, group]) => sum + group.calls, 0);
        const maxSlices = 10;
        const individual = sorted.length <= maxSlices ? sorted.length : maxSlices - 1;
        const slices = sorted.slice(0, individual).map(([name, group]) => ({ name, calls: group.calls }));
        const other = sorted.slice(individual).reduce((sum, [, group]) => sum + group.calls, 0);
        if (other) slices.push({ name: t('Other'), calls: other, other: true });
        const svg = byId('tool-pie'); const nodes = []; let offset = 0;
        const circumference = 2 * Math.PI * 57;
        nodes.push(svgNode('circle', { cx: 80, cy: 80, r: 57, class: 'pie-base' }));
        byId('pie-legend').replaceChildren(...slices.map((slice, index) => {
            const length = slice.calls / total * circumference;
            const color = slice.other ? 'slice-other' : 'slice-' + index;
            const arc = svgNode('circle', { cx: 80, cy: 80, r: 57, class: 'pie-slice ' + color, 'stroke-dasharray': length + ' ' + circumference, 'stroke-dashoffset': -offset, transform: 'rotate(-90 80 80)' });
            arc.append(svgNode('title', {}, slice.name + ': ' + format(slice.calls) + ' calls')); nodes.push(arc); offset += length;
            const li = document.createElement('li'); const mark = document.createElement('span'); mark.className = 'pie-key ' + color;
            const name = document.createElement('span'); name.textContent = slice.name; name.title = slice.name;
            const count = document.createElement('span'); count.textContent = format(slice.calls); li.append(mark, name, count); return li;
        }));
        nodes.push(svgNode('text', { x: 80, y: 80, class: 'pie-total', 'text-anchor': 'middle' }, compact(total)));
        nodes.push(svgNode('text', { x: 80, y: 97, class: 'pie-caption', 'text-anchor': 'middle' }, 'calls'));
        svg.replaceChildren(...nodes);
    }
    function renderSparks(events) {
        const buckets = Array.from({ length: 15 }, () => []); const end = Math.floor(Date.now() / 60000) * 60000;
        for (const event of events) {
            const index = 14 - Math.floor((end - Math.floor(event.timestamp / 60000) * 60000) / 60000);
            if (index >= 0 && index < 15 && event.timestamp <= Date.now()) buckets[index].push(event);
        }
        const data = { calls: [], tokens: [], success: [], latency: [], sessions: [], warnings: [] };
        const warningsAvailable = fileWarningsAvailable();
        for (const bucket of buckets) {
            const summary = AgentUsageMeterActivity.usageSummary(bucket, source);
            for (const key of Object.keys(data)) data[key].push(key === 'warnings' && !warningsAvailable ? null : summary[key] ?? null);
        }
        for (const [key, values] of Object.entries(data)) {
            const max = Math.max(1, ...values.filter(value => value !== null));
            byId('spark-' + key).replaceChildren(...values.flatMap((value, i) => value === null ? [] : [svgNode('rect', { x: i * 4.8, y: 29 - value / max * 27, width: 3, height: value > 0 ? value / max * 27 : 1, rx: 1 })]));
        }
    }
    function renderTraces() {
        const focusedSpan = byId('traces').contains(document.activeElement) ? document.activeElement.dataset.spanId : undefined;
        const spans = Array.isArray(state.spans) ? state.spans : [];
        byId('traces').closest('article').hidden = !['all', 'copilot'].includes(source) || (source === 'all' && !spans.length);
        const observations = new Map(state.events.filter(event => event.adapter === 'copilot').map(event => [event.id, event]));
        const recentRows = new Map([...byId('recent').rows].map(row => [row.dataset.observationId, row]));
        const groups = new Map();
        for (const span of spans) { const group = groups.get(span.trace) || []; group.push(span); groups.set(span.trace, group); }
        const open = new Set([...byId('traces').querySelectorAll('details[open]')].map(node => node.dataset.trace));
        byId('traces').replaceChildren(...[...groups].sort((a, b) => Math.max(...b[1].map(s => s.end)) - Math.max(...a[1].map(s => s.end))).slice(0, 20).map(([trace, group]) => {
            const details = document.createElement('details'); details.dataset.trace = trace; details.open = open.has(trace);
            const summary = document.createElement('summary'); const start = Math.min(...group.map(s => s.start)); const end = Math.max(...group.map(s => s.end));
            summary.textContent = formatTime(start) + ' · ' + group.length + ' spans · ' + format(end - start) + ' ms'; details.append(summary);
            const populate = () => {
            const ids = new Set(group.map(s => s.id)); const seen = new Set();
            const queue = group.filter(span => !span.parent || !ids.has(span.parent)).sort((a, b) => a.start - b.start).map(span => ({ span, depth: 0 }));
            if (!queue.length && group.length) queue.push({ span: group[0], depth: 0 });
            let shown = 0;
            while (queue.length && shown < 100) {
                const { span, depth } = queue.shift(); if (seen.has(span.id)) continue; seen.add(span.id); shown++;
                const line = document.createElement('div'); line.className = 'span-row';
                const observationId = 'copilot:' + span.id, observation = observations.get(observationId), recentRow = recentRows.get(observationId);
                const name = document.createElement('span'); name.className = 'span-label'; name.style.paddingInlineStart = Math.min(depth, 8) * 12 + 'px';
                const label = document.createElement(recentRow ? 'button' : 'span'); label.className = 'span-name';
                label.textContent = span.name + (span.parent && !ids.has(span.parent) ? ' (parent not received)' : '');
                label.title = span.outcome + ' · service ' + span.service.slice(0, 8);
                if (recentRow) {
                    label.type = 'button'; label.dataset.spanId = span.id; label.title = t('Recent observations'); label.setAttribute('aria-label', span.name + ' · ' + t('Recent observations'));
                    label.addEventListener('click', () => { recentRow.tabIndex = -1; recentRow.focus({ preventScroll: true }); recentRow.scrollIntoView({ block: 'center' }); });
                }
                name.append(label);
                const tokens = tokenMeasurement(observation);
                if (tokens) { const measured = document.createElement('span'); measured.className = 'span-tokens'; measured.textContent = tokens.label; measured.title = tokens.detail; measured.setAttribute('aria-label', tokens.detail); name.append(measured); }
                const track = document.createElement('div'); track.className = 'span-track'; const bar = document.createElement('span'); bar.className = 'span-bar ' + span.outcome;
                bar.style.marginInlineStart = Math.max(0, (span.start - start) / Math.max(1, end - start) * 100) + '%'; bar.style.width = Math.max(.5, (span.end - span.start) / Math.max(1, end - start) * 100) + '%';
                track.append(bar); const duration = document.createElement('span'); duration.textContent = format(span.end - span.start) + ' ms'; line.append(name, track, duration); details.append(line);
                queue.unshift(...group.filter(s => s.parent === span.id && !seen.has(s.id)).sort((a, b) => a.start - b.start).map(span => ({ span, depth: depth + 1 })));
                if (!queue.length) { const remaining = group.find(s => !seen.has(s.id)); if (remaining) queue.push({ span: remaining, depth: 0 }); }
            }
            if (shown < group.length) { const text = document.createElement('p'); text.textContent = shown + ' of ' + group.length + ' spans shown'; details.append(text); }
            };
            if (details.open) populate();
            details.addEventListener('toggle', () => { if (details.open && details.children.length === 1) populate(); });
            return details;
        }));
        if (focusedSpan) [...byId('traces').querySelectorAll('button[data-span-id]')].find(button => button.dataset.spanId === focusedSpan)?.focus({ preventScroll: true });
        if (!groups.size) { const text = document.createElement('p'); text.textContent = t('No exported spans received'); byId('traces').append(text); }

    }
    function renderChart(events = chartEvents) {
        chartEvents = events;
        const buckets = AgentUsageMeterActivity.activityBuckets(events, chartMinutes);
        const extrema = AgentUsageMeterActivity.activityExtrema(buckets);
        for (const key of ['calls', 'input', 'output']) {
            for (const [reading, label] of [['max', 'Max: {0}'], ['recent', 'Recent: {0}']]) {
                const element = byId('activity-' + key + '-' + reading);
                const value = format(extrema[key][reading]);
                element.querySelector('.activity-stat-value').textContent = value;
                element.title = t(label, value);
                element.setAttribute('aria-label', element.title);
            }
        }
        const svg = byId('chart');
        const width = Math.max(280, Math.round(svg.getBoundingClientRect().width));
        const height = 280; const left = 52; const right = width - 65; const top = 28; const bottom = 230;
        const step = (right - left) / buckets.length;
        const x = i => left + (i + 0.5) * step;
        const callScale = AgentUsageMeterActivity.axisScale(Math.max(...buckets.map(b => b.calls)));
        const tokenScale = AgentUsageMeterActivity.axisScale(Math.max(...buckets.map(b => b.incomplete ? 0 : Math.max(series.input ? b.input : 0, series.output ? b.output : 0))));
        const callY = n => bottom - n / callScale.max * (bottom - top);
        const tokenY = n => bottom - n / tokenScale.max * (bottom - top);
        const ns = 'http://www.w3.org/2000/svg';
        const node = (tag, attrs = {}, text) => {
            const element = document.createElementNS(ns, tag);
            for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
            if (text !== undefined) element.textContent = t(String(text));
            return element;
        };
        const elements = [];
        for (const tick of callScale.ticks) {
            const y = callY(tick);
            elements.push(node('path', { d: `M${left} ${y}H${right}`, class: 'chart-grid' }));
        }
        const time = timestamp => formatTime(timestamp, true);
        elements.push(node('text', { x: left, y: 14, class: 'axis-label' }, 'Calls / min'));
        elements.push(node('text', { x: right, y: 14, class: 'axis-label', 'text-anchor': 'end' }, 'Tokens / min'));
        for (const tick of callScale.ticks) elements.push(node('text', { x: left - 10, y: callY(tick) + 4, class: 'axis-label', 'text-anchor': 'end' }, compact(tick)));
        for (const tick of tokenScale.ticks) elements.push(node('text', { x: right + 10, y: tokenY(tick) + 4, class: 'axis-label' }, compact(tick)));
        const tickCount = width < 500 ? 2 : 4;
        for (let i = 0; i <= tickCount; i++) {
            const index = Math.round(i * (buckets.length - 1) / tickCount);
            elements.push(node('text', { x: x(index), y: bottom + 20, class: 'axis-label', 'text-anchor': i === 0 ? 'start' : i === tickCount ? 'end' : 'middle' }, time(buckets[index].timestamp)));
        }
        elements.push(node('text', { x: (left + right) / 2, y: height - 5, class: 'axis-label', 'text-anchor': 'middle' }, 'Time (local)'));
        if (series.calls) for (const [i, bucket] of buckets.entries()) {
            if (bucket.calls) elements.push(node('rect', { x: x(i) - Math.max(1, step * .3), y: callY(bucket.calls), width: Math.max(2, step * .6), height: bottom - callY(bucket.calls), rx: 2, class: 'calls-bar', 'data-calls': bucket.calls }));
        }
        const firstToken = buckets.findIndex(b => b.measured || b.incomplete);
        for (const key of ['input', 'output']) {
            if (!series[key] || firstToken < 0 || !buckets.some(b => b.measured && !b.incomplete)) continue;
            let path = ''; let connected = false;
            for (let i = firstToken; i < buckets.length; i++) {
                const bucket = buckets[i];
                if (bucket.incomplete) { connected = false; continue; }
                path += `${connected ? 'L' : 'M'}${x(i).toFixed(2)} ${tokenY(bucket[key]).toFixed(2)} `;
                connected = true;
                if (bucket.measured) elements.push(node('circle', { cx: x(i), cy: tokenY(bucket[key]), r: 2.5, class: 'token-point ' + key + '-point' }));
            }
            elements.push(node('path', { d: path.trim(), class: 'token-line ' + key + '-line', 'data-series': key }));
        }
        const cursor = node('path', { class: 'chart-cursor', visibility: 'hidden' });
        const ruler = node('path', { class: 'chart-ruler', visibility: 'hidden' });
        const callReading = node('text', { class: 'ruler-label calls-reading', x: left - 8, 'text-anchor': 'end', visibility: 'hidden' });
        const tokenReading = node('text', { class: 'ruler-label tokens-reading', x: right + 8, visibility: 'hidden' });
        elements.push(cursor, ruler, callReading, tokenReading);
        const showRuler = y => {
            y = Math.max(top, Math.min(bottom, y));
            const fraction = (bottom - y) / (bottom - top);
            ruler.setAttribute('d', `M${left} ${y}H${right}`);
            callReading.textContent = format(fraction * callScale.max);
            tokenReading.textContent = format(fraction * tokenScale.max);
            for (const [reading, shown] of [[callReading, series.calls], [tokenReading, series.input || series.output]]) {
                reading.setAttribute('y', String(y - 5)); reading.setAttribute('visibility', shown ? 'visible' : 'hidden');
            }
            ruler.setAttribute('visibility', 'visible');
        };
        const tooltip = byId('chart-tooltip'); tooltip.hidden = true;
        const showBucket = (index, pointer) => {
            const bucket = buckets[index];
            if (document.activeElement === svg) chartFocusTime = bucket.timestamp;
            cursor.setAttribute('d', `M${x(index)} ${top}V${bottom}`); cursor.setAttribute('visibility', 'visible');
            const rect = svg.getBoundingClientRect();
            showRuler(pointer && rect.height ? (pointer.clientY - rect.top) * height / rect.height : callY(bucket.calls));
            const tokenText = bucket.incomplete ? t('Token measurements incomplete') : bucket.measured ?
                t('{0} input · {1} output', format(bucket.input), format(bucket.output)) : t('No measured responses');
            tooltip.textContent = t('{0} · {1} tool calls · {2}', time(bucket.timestamp), format(bucket.calls), tokenText);
            tooltip.hidden = false;
        };
        for (let i = 0; i < buckets.length; i++) {
            const hit = node('rect', { x: left + i * step, y: top, width: step, height: bottom - top, class: 'chart-hit' });
            hit.addEventListener('pointermove', event => showBucket(i, event));
            hit.addEventListener('pointerenter', event => showBucket(i, event)); hit.addEventListener('pointerdown', event => showBucket(i, event)); elements.push(hit);
        }
        const previous = buckets.findIndex(bucket => bucket.timestamp === chartFocusTime);
        let focused = previous >= 0 ? previous : buckets.length - 1;
        svg.onfocus = () => showBucket(focused);
        svg.onkeydown = event => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Escape'].includes(event.key)) return;
            event.preventDefault();
            if (event.key === 'Escape') { hide(); return; }
            focused = event.key === 'Home' ? 0 : event.key === 'End' ? buckets.length - 1 : Math.max(0, Math.min(buckets.length - 1, focused + (event.key === 'ArrowLeft' ? -1 : 1)));
            showBucket(focused);
        };
        const hide = () => {
            tooltip.hidden = true;
            for (const element of [cursor, ruler, callReading, tokenReading]) element.setAttribute('visibility', 'hidden');
        };
        svg.onblur = hide; svg.onpointerleave = () => { if (document.activeElement !== svg) hide(); };
        svg.setAttribute('viewBox', `0 0 ${width} ${height}`); svg.setAttribute('tabindex', '0');
        svg.setAttribute('data-call-max', String(callScale.max)); svg.setAttribute('data-token-max', String(tokenScale.max));
        svg.replaceChildren(...elements);
        if (document.activeElement === svg && chartFocusTime !== undefined) showBucket(focused);
        const visible = (series.calls && buckets.some(b => b.calls)) || ((series.input || series.output) && buckets.some(b => b.measured && !b.incomplete));
        byId('chart-empty').hidden = visible;
        byId('chart-empty').textContent = t(Object.values(series).some(Boolean) ? 'No tool or token measurements in this window' : 'Select a series below');
        document.querySelectorAll('[data-series]').forEach(button => { if (button.tagName === 'BUTTON') button.setAttribute('aria-pressed', String(series[button.dataset.series])); });
    }
    function updateHookPending() {
        const pending = document.querySelector('[name=observation]:checked').value === 'files' && state.setup?.hook !== 'installed';
        byId('hook-pending').hidden = !pending;
        set('hook-pending', 'Applying these settings installs the target observation hook. Review and trust it in Codex before it can run.');
    }
    function updateTargetOptions() {
        const files = document.querySelector('[name=observation]:checked').value === 'files';
        byId('file-names').disabled = !!state.busy || !files;
        byId('domain-names').disabled = !!state.busy || !files;
        updateHookPending();
    }
    document.querySelectorAll('[name=observation]').forEach(input => input.addEventListener('change', updateTargetOptions));
    byId('query').addEventListener('input', () => { save(); render(); });
    document.querySelectorAll('[data-outcome]').forEach(button => button.addEventListener('click', () => {
        outcome = button.dataset.outcome; save(); render();
    }));
    byId('session-rows').addEventListener('click', event => {
        const button = event.target.closest('button[data-session-key]'); if (!button) return;
        session = button.dataset.sessionKey; save(); render();
    });
    byId('session').addEventListener('change', () => { session = byId('session').value; save(); render(); });
    for (const [id, delta] of [['session-previous', -1], ['session-next', 1]]) byId(id).addEventListener('click', () => {
        sessionPage += delta; render();
    });
    for (const [id, value] of [['query', ''], ['session', ''], ['source', 'all']]) byId(id + '-clear').addEventListener('click', () => {
        const control = byId(id); control.value = value;
        control.dispatchEvent(new Event(id === 'query' ? 'input' : 'change')); control.focus({ preventScroll: true });
    });
    function updateFilterResets() {
        byId('query-clear').hidden = !byId('query').value;
        byId('session-clear').hidden = !session;
        byId('source-clear').hidden = source === 'all';
    }
    const cursorValues = () => ({ path: byId('cursor-config-path').value, files: byId('cursor-files').checked, fileNames: byId('cursor-files').checked && byId('cursor-file-names').checked, domains: byId('cursor-files').checked && byId('cursor-domain-names').checked });
    byId('cursor-files').addEventListener('change', () => { byId('cursor-file-names').disabled = !byId('cursor-files').checked; byId('cursor-domain-names').disabled = !byId('cursor-files').checked; });
    const claudeValues = () => ({ path: byId('claude-config-path').value });
    byId('setting-maxEvents').addEventListener('invalid', () => byId('setting-maxEvents').setAttribute('aria-invalid', 'true'));
    byId('setting-maxEvents').addEventListener('input', () => {
        if (byId('setting-maxEvents').validity.valid) byId('setting-maxEvents').removeAttribute('aria-invalid');
    });
    const settingValues = () => Object.fromEntries([ 'theme', 'language', 'timeFormat', 'retentionDays', 'maxEvents', 'tableRowLimit', 'latencyWarningMs', 'chartMinutes', 'defaultSource', 'port', 'claudePort', 'cursorPort', 'exportFormat', 'showStatusBarOnStartup'].map(key => [key, key === 'showStatusBarOnStartup' ? byId('setting-' + key).checked : ['theme', 'language', 'timeFormat', 'defaultSource', 'exportFormat'].includes(key) ? byId('setting-' + key).value : Number(byId('setting-' + key).value)]));
    const setupValues = () => { const files = document.querySelector('[name=observation]:checked').value === 'files'; return { path: byId('config-path').value, disableAnalytics: byId('disable-analytics').checked, disableFeedback: byId('disable-feedback').checked, files, fileNames: files && byId('file-names').checked, domains: files && byId('domain-names').checked }; };
    function hasDraft(panel) {
        const current = panel === 'cursor' ? cursorValues() : panel === 'settings' ? settingValues() : panel === 'codex' ? setupValues() : panel === 'claude' ? claudeValues() : byId('assistant-mode').value;
        const baseline = panel === 'cursor' ? state.cursorSetup?.baseline || state.cursorSetup?.options : panel === 'settings' ? state.preferences : panel === 'codex' ? state.setup?.baseline || state.setup?.options : panel === 'claude' ? state.claudeSetup?.baseline || state.claudeSetup?.options : state.assistantSetup?.mode;
        const dirty = baseline !== undefined && (typeof current === 'string' ? current !== baseline : Object.keys(current).some(key => current[key] !== (['fileNames', 'domains'].includes(key) ? baseline[key] === true : baseline[key])));
        return dirty;
    }
    function updateProviderActions() {
        for (const selected of providers) {
            const saved = { codex: state.setup, copilot: state.assistantSetup, claude: state.claudeSetup, cursor: state.cursorSetup }[selected];
            const prefix = { codex: 'setup', copilot: 'assistant', claude: 'claude', cursor: 'cursor' }[selected];
            const button = byId(prefix + '-apply'); const running = providerRunning(selected);
            const configured = !!saved?.managed && saved.configured !== false;
            const applying = !configured || saved.needsUpdate || hasDraft(selected);
            const label = !configured ? 'Apply and start' : applying ? running ? 'Apply changes' : 'Update and start' : running ? 'Stop collection' : 'Start collection';
            button.dataset.action = applying ? prefix + '-apply' : 'provider-toggle';
            button.dataset.running = String(running);
            button.disabled = !!state.busy || !saved || (applying || !running) && (!!saved.conflict || selected === 'copilot' && !saved.supported.length);
            button.querySelector('.provider-apply').hidden = !applying;
            button.querySelector('.provider-play').hidden = applying || running;
            button.querySelector('.provider-stop').hidden = applying || !running;
            set(prefix + '-apply-label', label);
            button.setAttribute('aria-label', t(label) + ' · ' + providerName(selected));
        }
    }
    function reportDraft(panel) {
        vscode.postMessage({ type: 'draft', panel, dirty: hasDraft(panel) });
        updateProviderActions();
    }
    for (const [id, panel] of [['settings-panel', 'settings'], ['setup-panel', 'codex'], ['assistant-panel', 'copilot'], ['claude-panel', 'claude'], ['cursor-panel', 'cursor']]) {
        for (const event of ['input', 'change']) byId(id).addEventListener(event, () => reportDraft(panel));
    }
    document.querySelectorAll('[data-action]').forEach(button => button.addEventListener('click', () => {
        if (button.dataset.action === 'settings-apply' && !byId('setting-maxEvents').reportValidity()) return;
        if (button.dataset.targetFocus) { const cursor = source === 'cursor'; targetFocus = (cursor ? 'cursor-' : '') + button.dataset.targetFocus; button.dataset.provider = cursor ? 'cursor' : 'codex'; }
        if (state.settingsOpen) reportDraft('settings'); else if (state.setupTab) reportDraft(state.setupTab);
        const options = button.dataset.action === 'setup-tab' ? { provider: button.dataset.provider } : button.dataset.action === 'settings-apply' ? settingValues() : button.dataset.action === 'export' ? { format: state.preferences?.exportFormat || 'json' } : ['provider-toggle', 'toggle'].includes(button.dataset.action) ? { provider: button.dataset.provider, setup: setupValues(), claude: claudeValues(), cursor: cursorValues(), mode: byId('assistant-mode').value } : button.dataset.action === 'assistant-apply' ? { mode: byId('assistant-mode').value } : ['setup-apply', 'setup-browse', 'hook-toggle'].includes(button.dataset.action) ? setupValues() : ['cursor-apply', 'cursor-browse'].includes(button.dataset.action) ? cursorValues() : ['claude-apply', 'claude-browse'].includes(button.dataset.action) ? claudeValues() : undefined;
        vscode.postMessage({ type: 'action', action: button.dataset.action, options });
    }));
    let escapeClose;
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || state.busy) return;
        const action = state.settingsOpen ? 'settings-close' : state.setupTab ? 'setup-close' : state.aboutOpen ? 'about-close' : undefined;
        if (!action) return;
        const close = document.querySelector('[data-action="' + action + '"]');
        if (close && !close.disabled) { event.preventDefault(); event.stopPropagation(); escapeClose = close; }
    });
    document.addEventListener('keyup', event => {
        if (event.key !== 'Escape' || !escapeClose) return;
        const close = escapeClose; escapeClose = undefined;
        event.preventDefault(); event.stopPropagation();
        // Open confirmation after release so the same Escape cannot dismiss it in older editors.
        if (!state.busy && !close.disabled && !close.closest('[hidden]')) close.click();
    });
    window.addEventListener('blur', () => { escapeClose = undefined; });
    const providerTabs = [...document.querySelectorAll('[data-setup-provider]')];
    providerTabs.forEach((tab, index) => {
        tab.addEventListener('click', () => { if (state.setupTab) reportDraft(state.setupTab); vscode.postMessage({ type: 'action', action: 'setup-tab', options: { provider: tab.dataset.setupProvider } }); });
        tab.addEventListener('keydown', event => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? providerTabs.length - 1 : (index + (event.key === 'ArrowLeft' ? -1 : 1) + providerTabs.length) % providerTabs.length;
            providerTabs[next].focus(); providerTabs[next].click();
        });
    });
    window.addEventListener('message', event => {
        if (event.origin !== window.location.origin || event.data?.type !== 'state' || !Array.isArray(event.data.events) || event.data.events.length > 20000) { return; }
        state = event.data; localizeStatic(); render();
    });
    byId('source').addEventListener('change', () => { source = byId('source').value; session = ''; save(); render(); });
    byId('ranking-metric').addEventListener('change', () => { modelRanking = byId('ranking-metric').value; rankingLoaded = true; save(); render(); vscode.postMessage({ type: 'action', action: 'model-ranking', options: { metric: modelRanking } }); });
    byId('chart-window').addEventListener('change', () => { chartMinutes = Number(byId('chart-window').value); save(); renderChart(); vscode.postMessage({ type: 'action', action: 'chart-window', options: { minutes: chartMinutes } }); });
    document.querySelectorAll('button[data-series]').forEach(button => button.addEventListener('click', () => {
        series[button.dataset.series] = !series[button.dataset.series]; save(); renderChart();
    }));
    setInterval(() => { updateNotice(); if (!document.hidden) { updateActiveTimer(); updateObservationTimes(); } }, 1000);
    setInterval(() => { if (!document.hidden) { renderChart(); renderSparks(chartEvents); renderCollectionFreshness(); } }, 60000);
    document.addEventListener('visibilitychange', () => { updateNotice(); if (!document.hidden) renderChart(); });
    new ResizeObserver(fitPaths).observe(byId('dashboard-content'));
    document.addEventListener('click', event => {
        const button = event.target.closest('button[data-target-action]');
        if (!button || button.disabled || state.busy) return;
        vscode.postMessage({ type: 'action', action: button.dataset.targetAction, options: { id: button.dataset.eventId } });
    });
    new ResizeObserver(() => renderChart()).observe(byId('chart'));
    new ResizeObserver(() => renderInputTrend()).observe(byId('input-trend'));
    new ResizeObserver(() => renderCacheTrend()).observe(byId('cache-trend'));
    let copyFeedbackTimer;
    let copyFeedbackTarget;
    function hidePathTooltip() {
        clearTimeout(copyFeedbackTimer);
        byId('path-tooltip').hidden = true;
        if (copyFeedbackTarget?.isConnected) copyFeedbackTarget.title = t('{0} (click to copy)', copyFeedbackTarget.dataset.path);
        copyFeedbackTarget = undefined;
    }
    function updateCopyFeedback() {
        const copied = state.copiedTarget;
        const remaining = Math.min(1400, copied?.expiresAt - Date.now());
        if (!copied || !Number.isFinite(remaining) || remaining <= 0) return;
        const target = [...document.querySelectorAll('#targets button.path-label')].find(button => button.dataset.eventId === copied.id);
        if (!target || !target.getClientRects().length) return;
        const anchor = target.getBoundingClientRect();
        if (anchor.bottom < 0 || anchor.top > innerHeight || anchor.right < 0 || anchor.left > innerWidth) return;
        copyFeedbackTarget = target; target.title = t('Copied');
        const tooltip = byId('path-tooltip'); tooltip.textContent = t('Copied'); tooltip.hidden = false;
        const box = tooltip.getBoundingClientRect();
        tooltip.style.left = Math.max(12, Math.min(anchor.left, innerWidth - box.width - 12)) + 'px';
        tooltip.style.top = Math.max(12, anchor.top >= box.height + 20 ? anchor.top - box.height - 8 : Math.min(anchor.bottom + 8, innerHeight - box.height - 12)) + 'px';
        copyFeedbackTimer = setTimeout(hidePathTooltip, remaining);
    }
    document.addEventListener('keydown', event => { if (event.key === 'Escape') hidePathTooltip(); });
    document.addEventListener('scroll', hidePathTooltip, true);
    window.addEventListener('resize', hidePathTooltip);
    function bindInfo(info) {
        const button = info.querySelector('button'); const body = info.querySelector('.info-body'); let pinned = false; let closeTimer;
        const show = open => {
            clearTimeout(closeTimer);
            body.hidden = !open; button.setAttribute('aria-expanded', String(open));
            if (open) {
                info.classList.remove('align-start', 'align-above');
                if (body.getBoundingClientRect().left < 12) info.classList.add('align-start');
                const popup = body.getBoundingClientRect(), trigger = button.getBoundingClientRect();
                if (popup.bottom > innerHeight - 12 && trigger.top >= popup.height + 12) info.classList.add('align-above');
            }
        };
        button.addEventListener('click', () => { pinned = !pinned; show(pinned); });
        info.addEventListener('pointerenter', () => show(true));
        info.addEventListener('pointerleave', () => {
            clearTimeout(closeTimer);
            closeTimer = setTimeout(() => {
                if (!pinned && !info.matches(':hover') && !info.contains(document.activeElement)) show(false);
            }, 200);
        });
        info.addEventListener('focusin', () => show(true));
        info.addEventListener('focusout', event => { if (!info.contains(event.relatedTarget)) { pinned = false; show(false); } });
        info.addEventListener('keydown', event => { if (event.key === 'Escape' && !body.hidden) { event.preventDefault(); event.stopPropagation(); pinned = false; button.focus(); show(false); } });
    }
    document.querySelectorAll('.info').forEach(bindInfo);
    vscode.postMessage({ type: 'ready' }); render();
})();
