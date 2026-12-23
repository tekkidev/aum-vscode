// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { statusCommands, StatusDisplay, StatusMetric, statusSummary } from './status-summary';
import { targetPathDetails } from './target-path';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { loadTranslations, localeFor, translate } from './localization';
import { readSystemHourCycle, HourCycle } from './clock';
import { CollectionError, ProviderCollection } from './collection';
import { LocalHistory } from './history';
import { safeSnapshot, exportText, HistorySnapshot } from './history-data';
import { ExportError, writeExport } from './export-file';
import { defaults, preferenceKeys, Preferences, readPreferences, validatePreferences } from './preferences';
import { CodexConfiguration, SetupError, SetupOptions, validateOptions, withSecretStorage } from './configuration';
import { CodexAdapter } from './adapters/codex';
import { ActivityStore, identity, object } from './model';
import { dashboardHtml } from './dashboard';
import { LocalReceiver } from './receiver';
import { CopilotAdapter } from './adapters/copilot';
import { AssistantConfiguration } from './assistant-configuration';
import { AssistantReader } from './assistant-reader';

import { isProvider as provider, Provider, providerName, providerIds } from './providers';
import { ClaudeAdapter } from './adapters/claude';
import { CursorAdapter } from './adapters/cursor';
import { createHookCommand } from './hook-command';
import { CursorConfiguration, CursorOptions, validateCursorOptions } from './cursor-configuration';
import { ClaudeConfiguration, ClaudeOptions, validateClaudeOptions } from './claude-configuration';

function actionError(error: unknown): string {
    if (error instanceof SetupError || error instanceof CollectionError || error instanceof ExportError) { return error.message; }
    switch (object(error)?.code) {
        case 'EADDRINUSE': return 'Receiver port is in use. Stop the other receiver or change the affected receiver port in Settings, then retry.';
        case 'EACCES': case 'EPERM': return 'Access was denied. Check file permissions, extension storage access and permission to listen on the local port, then retry.';
        case 'EROFS': return 'The storage location is read-only. Choose a writable agent configuration or check extension storage permissions.';
        case 'ENOSPC': case 'EDQUOT': return 'Storage is full or its quota is exhausted. Free space before retrying.';
        case 'ENOENT': return 'A required file or folder is unavailable. Check the agent configuration location and extension installation, then retry.';
        default: return 'Cannot complete the action. Check the local receiver port and extension storage permissions, then retry.';
    }
}

class Dashboard {
    private readonly store = new ActivityStore();
    private readonly history: LocalHistory;
    private readonly ready: Promise<void>;
    private preferences: Preferences;
    private chartMinutes?: number;
    private modelRanking: 'tokens' | 'responses' = 'tokens';
    private modelRankingChange = Promise.resolve();
    private settingsOpen = false;
    private aboutOpen = false;
    private draftRevision = 0;
    private readonly dirtyPanels = new Set<'settings' | Provider>();
    private historyTimer?: ReturnType<typeof setTimeout>;
    private historyWork: Promise<unknown> = Promise.resolve();
    private historyDetached = false;
    private historyBaseline?: HistorySnapshot;
    private pendingHistory?: HistorySnapshot;
    private activeSince?: number;
    private noticeText?: string;
    private noticeProvider?: Provider;
    private noticeExport?: vscode.Uri;
    private noticeId = 0;
    private noticeExpiresAt?: number;
    private noticeTimer?: ReturnType<typeof setTimeout>;
    private get notice(): string | undefined {
        return this.noticeExpiresAt && Date.now() < this.noticeExpiresAt ? this.noticeText : undefined;
    }
    private set notice(value: string | undefined) {
        if (this.noticeTimer) clearTimeout(this.noticeTimer);
        this.noticeTimer = undefined;
        this.noticeText = value;
        this.noticeProvider = undefined;
        this.noticeExport = undefined;
        this.noticeExpiresAt = value ? Date.now() + 15000 : undefined;
        if (value) {
            this.noticeId++;
            this.noticeTimer = setTimeout(() => { this.notice = undefined; this.post(); }, 15000);
            this.noticeTimer.unref();
        }
    }
    private setupNotice(selected: Provider, text: string): void { this.notice = text; this.noticeProvider = selected; }
    private messages: Record<string, string> = {};
    private historyErrorText?: string;
    private get historyError(): string | undefined { return this.historyErrorText; }
    private set historyError(value: string | undefined) {
        const previous = this.historyErrorText; this.historyErrorText = value;
        if (value) this.error = value;
        else if (previous && this.error === previous) this.error = undefined;
    }
    private readonly maintenance: ReturnType<typeof setInterval>;
    private copiedTarget?: { id: string; expiresAt: number };
    private language = 'en';
    private systemHourCycle: HourCycle = 'h23';
    private t(source: string, ...args: (string | number)[]): string { return translate(this.messages, source, ...args); }
    private readonly assistantAdapter = new CopilotAdapter();
    private assistantReader?: AssistantReader;
    private readonly assistantConfiguration: AssistantConfiguration;
    private assistantView?: Awaited<ReturnType<AssistantConfiguration['status']>>;
    private readonly adapter = new CodexAdapter();
    private receiver?: LocalReceiver;
    private claudeReceiver?: LocalReceiver;
    private readonly claudeAdapter = new ClaudeAdapter();
    private readonly claudeConfiguration: ClaudeConfiguration;
    private claudeView?: { options: ClaudeOptions; baseline: ClaudeOptions; managed: boolean; configured: boolean; conflict: boolean; revision: number };
    private cursorReceiver?: LocalReceiver;
    private cursorHelperPath?: string;
    private readonly cursorAdapter = new CursorAdapter();
    private readonly cursorConfiguration: CursorConfiguration;
    private cursorView?: { options: CursorOptions; baseline: CursorOptions; managed: boolean; configured: boolean; conflict: boolean; revision: number };
    private readonly collection: ProviderCollection;
    private get collecting(): boolean { return this.collection.running(); }
    private providerRunning(selected: Provider): boolean {
        return this.collection.running(selected);
    }
    private helperPath?: string;
    private panel?: vscode.WebviewPanel;
    private timer?: ReturnType<typeof setTimeout>;
    private busy = false;
    private readonly configuration: CodexConfiguration;
    private setupView?: { revision: number; options: SetupOptions; baseline: SetupOptions; managed: boolean; conflict: boolean; needsUpdate?: boolean; hook: 'installed' | 'missing' | 'disabled' | 'changed' };
    private setupRevision = 0;
    private setupTab?: Provider;
    private readonly enabledProviders: Set<Provider>;
    private errorText?: string;
    private errorId = 0;
    private errorExpiresAt?: number;
    private errorTimer?: ReturnType<typeof setTimeout>;
    private get error(): string | undefined { return this.errorExpiresAt && Date.now() < this.errorExpiresAt ? this.errorText : undefined; }
    private set error(value: string | undefined) {
        if (this.errorTimer) clearTimeout(this.errorTimer);
        this.errorTimer = undefined; this.errorText = value;
        this.errorExpiresAt = value ? Date.now() + 15000 : undefined;
        if (value && !this.disposed) {
            this.errorId++;
            this.errorTimer = setTimeout(() => { this.error = undefined; this.post(); }, 15000);
            this.errorTimer.unref();
        }
    }
    private disposed = false;
    private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 50);
    private statusDisplay: StatusDisplay = 'tokens';
    private statusMetric: StatusMetric = 'tokens';
    private statusDisplayChange = Promise.resolve();
    private statusTooltip?: string;
    constructor(private readonly context: vscode.ExtensionContext) {
        this.preferences = readPreferences((key, fallback) => vscode.workspace.getConfiguration('agent-usage-meter').get(key, fallback));
        this.history = new LocalHistory(join(context.extensionUri.fsPath, 'dist', 'history-worker.cjs'), context.storageUri ? join(context.storageUri.fsPath, 'history') : undefined);
        const statusDisplay = context.workspaceState.get<unknown>('agent-usage-meter.statusDisplay');
        if (statusDisplay === 'cost' || statusDisplay === 'none') this.statusDisplay = statusDisplay;
        if (statusDisplay === 'cost' || (statusDisplay === 'none' && context.workspaceState.get<unknown>('agent-usage-meter.statusMetric') === 'cost')) this.statusMetric = 'cost';
        if (context.workspaceState.get<unknown>('agent-usage-meter.modelRanking') === 'responses') this.modelRanking = 'responses';
        const chartMinutes = context.workspaceState.get<unknown>('agent-usage-meter.chartMinutes');
        if (typeof chartMinutes === 'number' && [15, 30, 60].includes(chartMinutes)) this.chartMinutes = chartMinutes;
        const enabled = context.workspaceState.get<unknown>('agent-usage-meter.collection.providers', []);
        this.enabledProviders = new Set(Array.isArray(enabled) ? enabled.filter(provider) : []);
        this.configuration = new CodexConfiguration(context.secrets, context.globalStorageUri.fsPath);
        this.claudeConfiguration = new ClaudeConfiguration(context.secrets, context.globalStorageUri.fsPath);
        this.cursorConfiguration = new CursorConfiguration(context.secrets, context.globalStorageUri.fsPath);
        this.assistantConfiguration = new AssistantConfiguration({
            inspect: key => vscode.workspace.getConfiguration().inspect(key),
            get: key => vscode.workspace.getConfiguration().get(key),
            update: async (key, value) => { await vscode.workspace.getConfiguration().update(key, value, vscode.ConfigurationTarget.Global); },
        }, context.secrets, context.globalStorageUri.fsPath);
        this.collection = new ProviderCollection({
            cursor: {
                running: () => !!this.cursorReceiver,
                status: () => this.cursorConfiguration.status(this.hookCommand('cursor')),
                start: () => this.startCursor(), stop: () => this.stopCursor(),
            },
            codex: {
                manualStart: true, running: () => !!this.receiver,
                status: async () => { const status = await this.configuration.status(); return { configured: status.managed, conflict: status.collectionConflict ?? status.conflict }; },
                start: () => this.start(), stop: () => this.stopCodex(),
            },
            copilot: {
                running: () => !!this.assistantReader?.running,
                status: async () => { const status = await this.assistantConfiguration.status(); return { configured: status.managed, conflict: status.conflict }; },
                start: () => this.startAssistant(),
                stop: async () => { const reader = this.assistantReader; this.assistantReader = undefined; await reader?.stop(); },
            },
            claude: {
                running: () => !!this.claudeReceiver,
                status: async () => { const status = await this.claudeConfiguration.status(); return { configured: status.configured, conflict: status.conflict }; },
                start: () => this.startClaude(),
                stop: async () => { const receiver = this.claudeReceiver; this.claudeReceiver = undefined; await receiver?.stop(); },
            },
        });
        this.status.command = 'agent-usage-meter.statusOpen'; this.status.text = '$(telescope) Agent Usage Meter';
        this.status.tooltip = 'Agent Usage Meter - ' + this.t('Local monitoring stopped'); this.status.show();
        context.subscriptions.push(vscode.window.onDidChangeActiveColorTheme(() => this.post()));
        context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
            if (!event.affectsConfiguration('agent-usage-meter') || this.disposed) return;
            if (this.busy) return;
            void this.ready.then(async () => {
                if (this.busy || this.disposed) return;
                this.busy = true;
                try { await this.configureHistory(readPreferences((key, fallback) => vscode.workspace.getConfiguration('agent-usage-meter').get(key, fallback))); }
                catch (error) { this.error = actionError(error); }
                finally { this.busy = false; this.post(); }
            });
        }));
        this.ready = Promise.all([
            this.configureHistory(this.preferences).catch(error => { this.historyError = actionError(error); }),
            readSystemHourCycle().then(cycle => { this.systemHourCycle = cycle; }),
        ]).then(() => { if (!this.disposed) this.post(); });
        this.maintenance = setInterval(() => {
            if (this.disposed || this.busy) return;
            void this.ready.then(() => this.saveHistory()).catch(error => { this.historyError = actionError(error); }).finally(() => this.post());
        }, 60000); this.maintenance.unref();
    }
    setStatusDisplay(mode: StatusDisplay): Promise<void> {
        this.statusDisplayChange = this.statusDisplayChange.then(async () => {
            await this.ready;
            if (this.disposed || mode === this.statusDisplay) return;
            if (mode === 'none') await this.context.workspaceState.update('agent-usage-meter.statusMetric', this.statusMetric);
            await this.context.workspaceState.update('agent-usage-meter.statusDisplay', mode);
            if (mode !== 'none') this.statusMetric = mode;
            this.statusDisplay = mode; this.post();
        }).catch(error => { this.error = actionError(error); this.post(); });
        return this.statusDisplayChange;
    }
    async showFromStatus(): Promise<void> {
        await this.ready;
        if (this.disposed) return;
        this.show(true);
        await vscode.commands.executeCommand('workbench.action.showHover');
    }
    show(preserveFocus = false): void {
        if (this.panel) { this.panel.reveal(undefined, preserveFocus); return; }
        const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
        const panel = vscode.window.createWebviewPanel('agent-usage-meter.dashboard', 'Agent Usage Meter', { viewColumn: vscode.ViewColumn.One, preserveFocus },
            { enableScripts: true, localResourceRoots: [media] });
        this.panel = panel;
        const resource = (file: string) => panel.webview.asWebviewUri(vscode.Uri.joinPath(media, file)).toString();
        panel.webview.html = dashboardHtml({ css: resource('dashboard.css'), js: resource('dashboard.js'), chartjs: resource('activity-data.js'), version: String(this.context.extension.packageJSON.version),
            cspSource: panel.webview.cspSource, nonce: randomBytes(24).toString('base64') });
        const messages = panel.webview.onDidReceiveMessage((message: unknown) => {
            const data = object(message);
            if (data?.type === 'ready') { void this.ready.then(() => this.post()); }
            else if (data?.type === 'draft' && typeof data.dirty === 'boolean' && (data.panel === 'settings' || provider(data.panel))) {
                if ((data.panel === 'settings' && this.settingsOpen) || data.panel === this.setupTab) {
                    if (data.dirty) this.dirtyPanels.add(data.panel); else this.dirtyPanels.delete(data.panel);
                }
            }
            else if (data?.type === 'action' && typeof data.action === 'string') { void this.run(data.action, data.options); }
        });
        const visibility = panel.onDidChangeViewState(() => { this.post(); });
        panel.onDidDispose(() => { messages.dispose(); visibility.dispose(); this.panel = undefined; this.dirtyPanels.clear(); });
    }
    async run(action: string, options?: unknown): Promise<void> {
        if (action === 'model-ranking') {
            const metric = object(options)?.metric;
            if (this.disposed || (metric !== 'tokens' && metric !== 'responses')) return;
            this.modelRankingChange = this.modelRankingChange.then(async () => {
                if (this.disposed) return;
                await this.context.workspaceState.update('agent-usage-meter.modelRanking', metric);
                this.modelRanking = metric;
            }).catch(error => { this.error = actionError(error); }).finally(() => this.post());
            await this.modelRankingChange;
            return;
        }
        if (action === 'chart-window') {
            const minutes = object(options)?.minutes;
            if (this.disposed || typeof minutes !== 'number' || ![15, 30, 60].includes(minutes)) return;
            this.chartMinutes = minutes;
            try { await this.context.workspaceState.update('agent-usage-meter.chartMinutes', minutes); }
            catch (error) { this.error = actionError(error); }
            this.post();
            return;
        }
        if (action === 'target-copy' || action === 'target-reveal') {
            if (this.busy || this.disposed) return;
            this.copiedTarget = undefined;
            this.busy = true;
            try {
                await this.ready;
                if (this.disposed) return;
                this.requireTrust();
                const id = object(options)?.id;
                if (typeof id !== 'string' || id.length > 256) return;
                // Resolve the current retained record, never a path supplied by the webview.
                const event = this.store.snapshot().find(event => event.id === id && event.kind === 'file');
                const details = targetPathDetails(event?.filePath, event?.targetType === 'directory');
                if (!event?.filePath || !details || action === 'target-reveal' && !details.local) return;
                if (action === 'target-copy') {
                    await vscode.env.clipboard.writeText(event.filePath);
                    this.copiedTarget = { id: event.id, expiresAt: Date.now() + 1400 };
                } else { await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(event.filePath)); }
            } catch {
                this.error = action === 'target-copy' ? 'Could not copy the path.' : 'Could not show the target in your file manager.';
            } finally { this.busy = false; this.post(); }
            return;
        }
        if (action === 'export-reveal') {
            if (this.busy || this.disposed || !this.notice || !this.noticeExport || object(options)?.id !== this.noticeId) return;
            const selected = this.noticeExport;
            this.busy = true;
            try {
                this.requireTrust();
                await vscode.commands.executeCommand('revealFileInOS', selected);
            } catch (error) { this.error = actionError(error); }
            finally { this.busy = false; this.post(); }
            return;
        }
        if (action === 'notice-dismiss' || action === 'error-dismiss') {
            if (!this.disposed && object(options)?.id === (action === 'notice-dismiss' ? this.noticeId : this.errorId)) {
                if (action === 'notice-dismiss') this.notice = undefined; else this.error = undefined;
                this.post();
            }
            return;
        }
        if (this.busy || this.disposed) { return; }
        this.busy = true; await this.ready;
        if (this.disposed) { this.busy = false; return; }
        if (!this.historyError || ['start', 'toggle', 'provider-toggle'].includes(action)) this.error = undefined;
        else if (!this.error) this.error = this.historyError;
        this.notice = undefined; this.post();
        try {
            const selected = object(options)?.provider;
            if ((action === 'settings' && this.settingsOpen) || (action === 'setup' && this.setupTab) || (action === 'setup-tab' && selected === this.setupTab)) return;
            const leavesPanel = ['setup', 'setup-tab', 'settings', 'settings-close', 'setup-close', 'assistant-close', 'assistant-setup', 'about', 'about-close', 'native-settings', 'settings-reset', 'setup-restore', 'assistant-restore', 'claude-restore', 'cursor-restore'].includes(action);
            if (leavesPanel && !await this.discardDraft()) return;
            switch (action) {
                case 'toggle': {
                    if (this.collecting) { await this.stop(); break; }
                    if (!await this.resumeProviders()) await this.openSetup(this.setupTab ?? 'codex', false);
                    break;
                }
                case 'provider-toggle': {
                    const selected = object(options)?.provider;
                    if (!provider(selected)) throw new SetupError('Choose a supported integration.');
                    if (this.providerRunning(selected)) {
                        await this.stopProvider(selected);
                    } else { await this.startFromSetup(selected, options); }
                    break;
                }
                case 'setup-tab': {
                    const selected = object(options)?.provider;
                    if (provider(selected)) await this.openSetup(selected);
                    break;
                }
                case 'setup-apply': {
                    const starting = !this.isSetupUpdate('codex');
                    await this.applySetup(options);
                    this.finishSetup('codex', starting); break;
                }
                case 'setup-restore': await this.restoreSetup(); this.finishSetup('codex'); break;
                case 'claude-apply': {
                    const starting = !this.isSetupUpdate('claude');
                    await this.applyClaude(options); this.finishSetup('claude', starting); break;
                }
                case 'cursor-apply': {
                    const starting = !this.isSetupUpdate('cursor');
                    await this.applyCursor(options); this.finishSetup('cursor', starting); break;
                }
                case 'cursor-restore': await this.restoreCursor(); this.finishSetup('cursor'); break;
                case 'cursor-browse': await this.browseCursor(options); break;
                case 'claude-restore': await this.restoreClaude(); this.finishSetup('claude'); break;
                case 'claude-browse': await this.browseClaude(options); break;
                case 'setup-browse': await this.browseSetup(options); break;
                case 'setup-close': this.closeViews(); break;
                case 'start': await this.resumeProviders(true); break;
                case 'stop': await this.stop(); break;
                case 'setup': await this.openSetup(this.setupTab ?? 'codex'); break;
                case 'check-hook': {
                    this.requireTrust();
                    const path = this.setupView?.options.path ?? this.defaultOptions().path;
                    const status = await this.configuration.status(path, this.hookCommand());
                    if (this.setupView) this.setupView = { ...this.setupView, hook: status.hook, conflict: status.conflict };
                    const label = { installed: 'Configured', missing: 'Missing', changed: 'Changed', disabled: 'Not configured' }[status.hook];
                    const detail = status.conflict
                        ? 'Reconcile external configuration edits before changing this hook.'
                        : status.hook === 'installed'
                            ? 'If target observations are missing, check hook approval in Codex (/hooks in the CLI).'
                            : 'No matching hook was found in hooks.json. Saved approval records do not install it.';
                    await vscode.window.showInformationMessage(this.t('Hook files: {0}.', this.t(label)), {
                        modal: true, detail: this.t(detail),
                    });
                    break;
                }
                case 'hook-toggle': if (await this.toggleHook(options)) this.finishSetup('codex', false); break;
                case 'clear': await this.clearHistory(); break;
                case 'export': await this.exportHistory(object(options)?.format); break;
                case 'settings': this.closeViews(); this.settingsOpen = true; break;
                case 'about': { const wasOpen = this.aboutOpen; this.closeViews(); this.aboutOpen = !wasOpen; break; }
                case 'about-close': this.closeViews(); break;
                case 'settings-close': this.closeViews(); break;
                case 'settings-apply': await this.applyPreferences(options); break;
                case 'settings-reset': await this.applyPreferences(defaults); break;
                case 'native-settings': this.closeViews(); await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:vadikus.agent-usage-meter'); break;
                case 'assistant-setup': await this.openSetup('copilot'); break;
                case 'assistant-close': this.closeViews(); break;
                case 'assistant-apply': {
                    const starting = !this.isSetupUpdate('copilot');
                    await this.applyAssistant(object(options)?.mode); this.finishSetup('copilot', starting); break;
                }
                case 'assistant-restore':
                    this.requireTrust(); await this.assistantConfiguration.restore(); await this.stopProvider('copilot'); await this.rememberProvider('copilot', false);
                    this.assistantView = await this.assistantConfiguration.status(); this.setupNotice('copilot', 'Previous assistant settings restored. {0} This stops the previous exporter; its local files are kept.'); this.finishSetup('copilot'); break;
                default: return;
            }
        } catch (error) {
            this.error = actionError(error);
        } finally {
            try { if (!this.collecting) await this.releaseHistory(); }
            catch (error) { this.historyError = actionError(error); }
            this.updateActiveTime(); this.busy = false; this.post();
        }
    }
    private closeViews(): void { this.settingsOpen = false; this.aboutOpen = false; this.setupTab = undefined; }
    private isSetupUpdate(selected: Provider): boolean {
        const saved = selected === 'codex' ? this.setupView : selected === 'claude' ? this.claudeView : selected === 'cursor' ? this.cursorView : this.assistantView;
        return this.providerRunning(selected) && !!saved?.managed && !(selected === 'claude' && this.claudeView?.configured === false) && !(selected === 'cursor' && this.cursorView?.configured === false);
    }
    private finishSetup(selected: Provider, close = true): void { this.dirtyPanels.delete(selected); this.draftRevision++; if (close) this.closeViews(); }
    private async discardDraft(): Promise<boolean> {
        const panel = this.settingsOpen ? 'settings' : this.setupTab;
        if (!panel || !this.dirtyPanels.has(panel)) return true;
        const answer = await vscode.window.showWarningMessage(this.t('Discard unsaved changes?'), { modal: true }, this.t('Discard changes'));
        if (answer !== this.t('Discard changes')) return false;
        this.dirtyPanels.delete(panel); this.draftRevision++;
        if (panel === 'codex') this.setupView = undefined;
        if (panel === 'claude') this.claudeView = undefined;
        if (panel === 'cursor') this.cursorView = undefined;
        return true;
    }
    private async startFromSetup(selected: Provider, value: unknown): Promise<boolean> {
        let manualStart = false;
        const status = selected === 'codex' ? await this.configuration.status() : selected === 'claude' ? await this.claudeConfiguration.status() : selected === 'cursor' ? await this.cursorConfiguration.status(this.hookCommand('cursor')) : await this.assistantConfiguration.status();
        const conflict = selected === 'codex' && 'collectionConflict' in status ? status.collectionConflict ?? status.conflict : status.conflict;
        if (conflict) throw new SetupError('Resolve external configuration changes in Agent setup before starting collection.');
        if (!status.managed || (['claude', 'cursor'].includes(selected) && 'configured' in status && !status.configured) || this.dirtyPanels.has(selected)) {
            const apply = this.t('Apply and start'); const manual = this.t('Start without applying');
            const answer = await vscode.window.showWarningMessage(this.t(status.managed ? 'Apply your changes before starting collection?' : 'Apply collection settings before starting?'), { modal: true }, apply, ...(selected === 'codex' ? [manual] : []));
            if (answer === apply) {
                if (selected === 'codex') await this.applySetup(object(value)?.setup ?? this.setupView?.options);
                else if (selected === 'claude') await this.applyClaude(object(value)?.claude ?? this.claudeView?.options);
                else if (selected === 'cursor') await this.applyCursor(object(value)?.cursor ?? this.cursorView?.options);
                else await this.applyAssistant(object(value)?.mode ?? this.assistantView?.mode);
                this.finishSetup(selected); return true;
            }
            if (selected !== 'codex' || answer !== manual) return false;
            manualStart = true;
        }
        await this.enableProvider(selected);
        if (manualStart) this.notice = 'Receiver started without applying these settings. Your agent must already be configured to send activity to it.';
        return true;
    }
    private async applyAssistant(mode: unknown): Promise<void> {
        this.requireTrust();
        if (mode !== 'editor' && mode !== 'agentHost') throw new SetupError('Choose a supported assistant mode.');
        await this.assistantConfiguration.apply(mode); await this.stopProvider('copilot');
        await this.startAssistant(); await this.rememberProvider('copilot', true);
        this.assistantView = await this.assistantConfiguration.status();
        this.setupNotice('copilot', 'Configuration applied. {0} Then start a new GitHub Copilot session.');
    }
    private async start(): Promise<void> {
        if (this.receiver) { return; }
        if (!vscode.workspace.isTrusted) { throw new SetupError('Open a trusted workspace before starting collection.'); }
        await this.acquireHistory();
        let token = await withSecretStorage(() => this.context.secrets.get('agent-usage-meter.receiver.token'));
        if (!token || !/^[a-f0-9]{64}$/.test(token)) {
            token = randomBytes(32).toString('hex'); const credential = token;
            await withSecretStorage(() => this.context.secrets.store('agent-usage-meter.receiver.token', credential));
        }
        const observation = await this.configuration.observationOptions();
        this.adapter.setObservation(observation); this.store.redactTargets(observation, 'codex');
        const receiver = new LocalReceiver(this.adapter, this.store, token, () => this.changed(), error => {
            if (this.receiver !== receiver || this.disposed) { return; }
            this.error = actionError(error);
            void this.stopProvider('codex').catch(() => { /* Preserve the original receiver error. */ }).finally(() => this.post());
        });
        const port = vscode.workspace.getConfiguration('agent-usage-meter').get<number>('port', 4819);
        if (!Number.isInteger(port) || port < 1024 || port > 65535) { throw new SetupError('Choose a port between 1024 and 65535 in agent-usage-meter settings.'); }
        await receiver.start(port);
        const configPath = join(this.context.globalStorageUri.fsPath, `receiver-${port}.json`);
        try {
            await mkdir(this.context.globalStorageUri.fsPath, { recursive: true, mode: 0o700 });
            const helper = await readFile(vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'codex-hook.cjs').fsPath, 'utf8');
            await this.writePrivate(join(this.context.globalStorageUri.fsPath, 'codex-hook.cjs'), helper);
            await this.writePrivate(configPath, JSON.stringify({ endpoint: receiver.endpoint, token, ...observation }));
        } catch (error) { await receiver.stop(); throw error; }
        if (this.disposed) { await receiver.stop(); await rm(configPath, { force: true }); return; }
        this.receiver = receiver; this.helperPath = configPath;
        this.post();
    }
    private async startClaude(applyingSettings = false): Promise<void> {
        if (this.claudeReceiver || this.disposed) return;
        this.requireTrust(); await this.acquireHistory();
        const status = await this.claudeConfiguration.status();
        if (status.conflict) throw new SetupError('Resolve external configuration changes in Agent setup before starting collection.');
        if (!applyingSettings && !status.configured) throw new SetupError('Apply and start to configure this integration.');
        let token = await withSecretStorage(() => this.context.secrets.get('agent-usage-meter.claude.receiver.token'));
        if (!token || !/^[a-f0-9]{64}$/.test(token)) {
            token = randomBytes(32).toString('hex'); const saved = token;
            await withSecretStorage(() => this.context.secrets.store('agent-usage-meter.claude.receiver.token', saved));
        }
        const receiver = new LocalReceiver(this.claudeAdapter, this.store, token, () => this.changed(), error => {
            if (this.claudeReceiver !== receiver || this.disposed) return;
            this.error = actionError(error);
            void this.stopProvider('claude').catch(() => {}).finally(() => this.post());
        });
        try {
            await receiver.start(this.preferences.claudePort);
            if (this.disposed) { await receiver.stop(); return; }
            this.claudeReceiver = receiver;
        } catch (error) { await receiver.stop(); throw error; }
    }
    private async setupClaude(): Promise<void> {
        const status = await this.claudeConfiguration.status();
        const options = status.options ?? this.claudeView?.options ?? { path: join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json') };
        this.claudeView = { ...status, options, baseline: { ...options }, revision: ++this.setupRevision };
    }
    private checkClaudeUnsaved(options: ClaudeOptions): void {
        const same = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
        if (vscode.workspace.textDocuments.some(document => document.isDirty && document.uri.scheme === 'file' && same(document.uri.fsPath) === same(options.path))) {
            throw new SetupError('Save or discard unsaved Claude Code settings before applying or restoring.');
        }
    }
    private async browseClaude(value: unknown): Promise<void> {
        if (!this.claudeView) return;
        const path = typeof object(value)?.path === 'string' ? object(value)!.path as string : this.claudeView.options.path;
        const files = await vscode.window.showOpenDialog({ defaultUri: vscode.Uri.file(path), canSelectFiles: true, canSelectFolders: false, canSelectMany: false, openLabel: 'Use configuration file', filters: { JSON: ['json'] } });
        if (files?.[0]) { this.dirtyPanels.add('claude'); this.claudeView = { ...this.claudeView, options: { ...this.claudeView.options, path: files[0].fsPath }, revision: ++this.setupRevision }; }
    }
    private async applyClaude(value: unknown): Promise<void> {
        this.requireTrust(); const options = validateClaudeOptions(value); this.checkClaudeUnsaved(options);
        const wasRunning = !!this.claudeReceiver; let applied = false;
        try {
            await this.startClaude(true);
            const token = await withSecretStorage(() => this.context.secrets.get('agent-usage-meter.claude.receiver.token'));
            if (!this.claudeReceiver?.endpoint || !token) throw new SetupError('Start the local receiver before applying setup.');
            await this.claudeConfiguration.apply(options, this.claudeReceiver.endpoint, token); applied = true;
            await this.rememberProvider('claude', true); await this.setupClaude();
            this.setupNotice('claude', 'Configuration applied. {0} For the CLI, exit and reopen Claude Code, then start a new session.');
        } catch (error) { if (!wasRunning && !applied) await this.stopProvider('claude'); throw error; }
    }
    private async restoreClaude(): Promise<void> {
        this.requireTrust(); const status = await this.claudeConfiguration.status();
        if (status.options) this.checkClaudeUnsaved(status.options);
        await this.claudeConfiguration.restore();
        await this.stopProvider('claude'); await this.rememberProvider('claude', false); await this.setupClaude();
        this.setupNotice('claude', 'Previous Claude Code settings restored. {0} For the CLI, exit and reopen Claude Code.');
    }
    private async startCursor(applyingSettings = false): Promise<void> {
        if (this.cursorReceiver || this.disposed) return;
        this.requireTrust(); await this.acquireHistory();
        const status = await this.cursorConfiguration.status(this.hookCommand('cursor'));
        if (status.conflict) throw new SetupError('Resolve external configuration changes in Agent setup before starting collection.');
        if (!applyingSettings && !status.configured) throw new SetupError('Apply and start to configure this integration.');
        let token = await withSecretStorage(() => this.context.secrets.get('agent-usage-meter.cursor.receiver.token'));
        if (!token || !/^[a-f0-9]{64}$/.test(token)) {
            token = randomBytes(32).toString('hex'); const saved = token;
            await withSecretStorage(() => this.context.secrets.store('agent-usage-meter.cursor.receiver.token', saved));
        }
        const observation = await this.cursorConfiguration.observationOptions();
        this.cursorAdapter.setObservation(observation || {}); this.store.redactTargets(observation || {}, 'cursor');
        const receiver = new LocalReceiver(this.cursorAdapter, this.store, token, () => this.changed(), error => {
            if (this.cursorReceiver !== receiver || this.disposed) return;
            this.error = actionError(error);
            void this.stopProvider('cursor').catch(() => {}).finally(() => this.post());
        });
        const path = join(this.context.globalStorageUri.fsPath, 'cursor-receiver-' + this.preferences.cursorPort + '.json');
        try {
            await receiver.start(this.preferences.cursorPort);
            await mkdir(this.context.globalStorageUri.fsPath, { recursive: true, mode: 0o700 });
            await this.writePrivate(join(this.context.globalStorageUri.fsPath, 'cursor-hook.cjs'), await readFile(join(this.context.extensionUri.fsPath, 'dist', 'cursor-hook.cjs'), 'utf8'));
            await this.writePrivate(path, JSON.stringify({ endpoint: receiver.endpoint, token, ...observation }));
            if (this.disposed) { await receiver.stop(); await rm(path, { force: true }); return; }
            this.cursorReceiver = receiver; this.cursorHelperPath = path;
        } catch (error) { await receiver.stop(); await rm(path, { force: true }); throw error; }
    }
    private async stopCursor(): Promise<void> {
        const receiver = this.cursorReceiver; this.cursorReceiver = undefined;
        const path = this.cursorHelperPath; this.cursorHelperPath = undefined;
        try { await receiver?.stop(); } finally { if (path) await rm(path, { force: true }); }
    }
    private async setupCursor(): Promise<void> {
        const status = await this.cursorConfiguration.status(this.hookCommand('cursor'));
        const options = status.options ?? this.cursorView?.options ?? { path: join(homedir(), '.cursor', 'hooks.json'), files: false, fileNames: false, domains: false };
        this.cursorView = { ...status, options, baseline: { ...options }, revision: ++this.setupRevision };
    }
    private checkCursorUnsaved(options: CursorOptions): void {
        const same = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
        if (vscode.workspace.textDocuments.some(document => document.isDirty && document.uri.scheme === 'file' && same(document.uri.fsPath) === same(options.path))) {
            throw new SetupError('Save or discard unsaved configuration edits before applying or restoring.');
        }
    }
    private async browseCursor(value: unknown): Promise<void> {
        if (!this.cursorView) return;
        const options = validateCursorOptions(value); const files = await vscode.window.showOpenDialog({ defaultUri: vscode.Uri.file(options.path), canSelectFiles: true, canSelectFolders: false, canSelectMany: false, openLabel: 'Use configuration file', filters: { JSON: ['json'] } });
        if (files?.[0]) { this.dirtyPanels.add('cursor'); this.cursorView = { ...this.cursorView, options: { ...options, path: files[0].fsPath }, revision: ++this.setupRevision }; }
    }
    private async applyCursor(value: unknown): Promise<void> {
        this.requireTrust(); const options = validateCursorOptions(value); this.checkCursorUnsaved(options);
        const wasRunning = !!this.cursorReceiver; let applied = false;
        try {
            await this.startCursor(true);
            await this.cursorConfiguration.apply(options, this.hookCommand('cursor')); applied = true;
            this.cursorAdapter.setObservation(options); this.store.redactTargets(options, 'cursor');
            const token = await withSecretStorage(() => this.context.secrets.get('agent-usage-meter.cursor.receiver.token'));
            if (!this.cursorReceiver?.endpoint || !this.cursorHelperPath || !token) throw new SetupError('Start the local receiver before applying setup.');
            await this.writePrivate(this.cursorHelperPath, JSON.stringify({ endpoint: this.cursorReceiver.endpoint, token, ...options, path: undefined }));
            await this.rememberProvider('cursor', true); await this.setupCursor(); await this.saveHistory();
            this.setupNotice('cursor', 'Cursor hooks applied. Start a new Cursor chat.');
        } catch (error) { if (!wasRunning || applied) await this.stopProvider('cursor'); throw error; }
    }
    private async restoreCursor(): Promise<void> {
        this.requireTrust(); const status = await this.cursorConfiguration.status(this.hookCommand('cursor'));
        if (status.options) this.checkCursorUnsaved(status.options);
        await this.acquireHistory(); await this.cursorConfiguration.restore();
        this.cursorAdapter.setObservation({}); this.store.redactTargets({}, 'cursor');
        await this.stopProvider('cursor'); await this.rememberProvider('cursor', false); await this.setupCursor();
        this.setupNotice('cursor', 'Previous Cursor hooks restored and collection stopped.');
    }
    private requireTrust(): void {
        if (!vscode.workspace.isTrusted) throw new SetupError('Open a trusted workspace before configuring or starting collection.');
    }
    private async startAssistant(): Promise<void> {
        if (this.disposed || this.assistantReader?.running) return;
        this.requireTrust(); await this.acquireHistory();
        const path = await this.assistantConfiguration.capturePath();
        let key = await withSecretStorage(() => this.context.secrets.get('agent-usage-meter.assistant.identity'));
        if (!key || !/^[a-f0-9]{64}$/.test(key)) {
            key = randomBytes(32).toString('hex'); const saved = key;
            await withSecretStorage(() => this.context.secrets.store('agent-usage-meter.assistant.identity', saved));
        }
        if (this.disposed) return;
        const identify = identity(key);
        this.assistantAdapter.resetMetrics();
        const reader = new AssistantReader(path, value => {
            if (this.disposed || this.assistantReader !== reader) return;
            this.store.add(this.assistantAdapter.decode(value, identify)); this.changed();
        }, message => {
            if (this.disposed || this.assistantReader !== reader) return;
            this.error = message; this.changed();
        });
        this.assistantReader = reader;
        try { await reader.start(); } catch (error) { this.assistantReader = undefined; await reader.stop(); throw error; }
        if (this.disposed || this.assistantReader !== reader) { await reader.stop(); return; }
        this.post();
    }
    private async writePrivate(path: string, text: string): Promise<void> {
        const temp = path + '.' + randomBytes(8).toString('hex') + '.tmp';
        try {
            await writeFile(temp, text, { mode: 0o600, flag: 'wx' });
            await rename(temp, path);
        } finally { await rm(temp, { force: true }); }
    }
    private async rememberProvider(selected: Provider, enabled: boolean): Promise<void> {
        const next = new Set(this.enabledProviders);
        if (enabled) next.add(selected); else next.delete(selected);
        await this.context.workspaceState.update('agent-usage-meter.collection.providers', [...next]);
        this.enabledProviders.clear(); for (const item of next) this.enabledProviders.add(item);
    }
    private async resumeProviders(manualCodex = false): Promise<boolean> {
        let selected = this.enabledProviders.size ? [...this.enabledProviders] : manualCodex ? ['codex' as const] : [];
        const errors: string[] = [];
        if (!selected.length) {
            for (const id of providerIds) {
                try {
                    const status = await this.collection.status(id);
                    if (status.conflict) throw new SetupError('Resolve external configuration changes in Agent setup before starting collection.');
                    if (status.configured) selected.push(id);
                } catch (error) { errors.push(providerName(id) + ': ' + actionError(error)); }
            }
        }
        let resumed = false;
        for (const id of selected) {
            try {
                const running = await this.collection.resume(id);
                if (!this.disposed) await this.rememberProvider(id, running);
                resumed ||= running;
            } catch (error) { errors.push(providerName(id) + ': ' + actionError(error)); }
        }
        if (errors.length) this.error = errors.join(' ');
        return resumed;
    }
    private async enableProvider(selected: Provider): Promise<void> {
        await this.collection.start(selected);
        if (!this.disposed) await this.rememberProvider(selected, true);
    }
    private async stopProvider(selected: Provider): Promise<void> {
        try { await this.collection.stop(selected); }
        finally { if (!this.collecting) await this.releaseHistory(); }
    }
    private async stopCodex(): Promise<void> {
        const receiver = this.receiver; this.receiver = undefined;
        const helperPath = this.helperPath; this.helperPath = undefined;
        try { await receiver?.stop(); }
        finally { if (helperPath) await rm(helperPath, { force: true }); }
    }
    private async stop(): Promise<void> {
        try { await this.collection.stopAll(); }
        finally { if (!this.collecting) await this.releaseHistory(); }
    }
    private async openSetup(selected: Provider, refresh = true): Promise<void> {
        this.closeViews(); this.setupTab = selected;
        if (selected === 'codex' && (refresh || !this.setupView)) await this.setup();
        if (selected === 'claude' && (refresh || !this.claudeView)) await this.setupClaude();
        if (selected === 'cursor' && (refresh || !this.cursorView)) await this.setupCursor();
        if (selected === 'copilot' && (refresh || !this.assistantView)) this.assistantView = await this.assistantConfiguration.status();
    }
    private defaultOptions(): SetupOptions {
        return { path: join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml'), disableAnalytics: true, disableFeedback: true, files: false, fileNames: false, domains: false };
    }
    private async setup(): Promise<void> {
        const status = await this.configuration.status(this.setupView?.options.path ?? this.defaultOptions().path, this.hookCommand());
        const options = status.options ?? this.setupView?.options ?? this.defaultOptions();
        this.setupView = { ...status, options, baseline: { ...options }, revision: ++this.setupRevision };
    }
    private checkUnsaved(options: SetupOptions): void {
        const files = [options.path, join(options.path, '..', 'hooks.json')];
        if (vscode.workspace.textDocuments.some(document => document.isDirty && document.uri.scheme === 'file' &&
            files.some(path => process.platform === 'win32' ? path.toLowerCase() === document.uri.fsPath.toLowerCase() : path === document.uri.fsPath))) {
            throw new SetupError('Save or discard unsaved Codex configuration edits before applying or restoring.');
        }
    }
    private async browseSetup(value: unknown): Promise<void> {
        if (!this.setupView) { return; }
        const entered = object(value);
        const preferences = { ...this.setupView.options };
        for (const field of ['disableAnalytics', 'disableFeedback', 'files', 'fileNames', 'domains'] as const) {
            if (typeof entered?.[field] === 'boolean') { preferences[field] = entered[field]; }
        }
        const files = await vscode.window.showOpenDialog({ defaultUri: vscode.Uri.file(this.setupView.options.path),
            canSelectFiles: true, canSelectFolders: false, canSelectMany: false, openLabel: 'Use configuration file', filters: { TOML: ['toml'] } });
        if (files?.[0]) { this.dirtyPanels.add('codex'); this.setupView = { ...this.setupView, options: { ...preferences, path: files[0].fsPath }, revision: ++this.setupRevision }; }
    }
    private async applySetup(value: unknown): Promise<void> {
        if (!this.setupView) { return; }
        const options = validateOptions(value); this.checkUnsaved(options);
        const wasRunning = !!this.receiver; let configurationApplied = false;
        try {
            await this.start();
            const token = await withSecretStorage(() => this.context.secrets.get('agent-usage-meter.receiver.token'));
            if (!token || !this.receiver?.endpoint || !this.helperPath) { throw new SetupError('Start the local receiver before applying setup.'); }
            await this.configuration.apply(options, this.receiver.endpoint, token, this.hookCommand());
            configurationApplied = true;
            const observation = await this.configuration.observationOptions();
            this.adapter.setObservation(observation); this.store.redactTargets(observation, 'codex');
            await this.writePrivate(this.helperPath, JSON.stringify({ endpoint: this.receiver.endpoint, token, ...observation }));
            await this.rememberProvider('codex', true);
            this.setupNotice('codex', 'Configuration applied. {0} For the CLI, exit and reopen Codex. Review the target hook in /hooks if enabled.');
            await this.setup(); await this.saveHistory();
        } catch (error) {
            if (!wasRunning && !configurationApplied) await this.stopProvider('codex');
            throw error;
        }
    }
    private hookCommand(selected: 'codex' | 'cursor' = 'codex'): string {
        return createHookCommand(join(this.context.globalStorageUri.fsPath, selected + '-hook.cjs'),
            join(this.context.globalStorageUri.fsPath, selected === 'codex' ? `receiver-${this.preferences.port}.json` : `cursor-receiver-${this.preferences.cursorPort}.json`), selected);
    }
    private async toggleHook(value?: unknown): Promise<boolean> {
        this.requireTrust();
        const draft = value === undefined ? undefined : validateOptions(value);
        const path = draft?.path ?? this.setupView?.options.path ?? this.defaultOptions().path;
        const status = await this.configuration.status(path, this.hookCommand());
        if (!status.managed || !status.options) {
            if (status.hook !== 'installed') throw new SetupError('Apply configuration before installing the target hook.');
            this.checkUnsaved({ ...this.defaultOptions(), path });
            await this.acquireHistory();
            await this.configuration.removeUnmanagedHook(path, this.hookCommand());
            this.adapter.setObservation({}); this.store.redactTargets({}, 'codex');
            this.setupNotice('codex', 'Target observation hook removed.');
            const previous = this.setupView;
            await this.setup();
            if (previous && this.setupView) this.setupView = { ...this.setupView, options: draft ?? previous.options, baseline: previous.baseline };
            await this.saveHistory(); return false;
        }
        if (status.conflict) throw new SetupError('Configuration changed outside Agent Usage Meter. Reconcile those edits before updating the hook.');
        if (!this.setupView) await this.setup();
        const wasRunning = !!this.receiver;
        try {
            // Apply the explicit current choices together with the hook change.
            await this.applySetup({ ...(draft ?? status.options), files: status.hook !== 'installed' });
        } finally { if (!wasRunning) await this.stopProvider('codex'); }
        return true;
    }
    private async restoreSetup(): Promise<void> {
        const status = await this.configuration.status();
        if (status.options) { this.checkUnsaved(status.options); }
        await this.acquireHistory();
        await this.configuration.restore();
        if (this.setupView) {
            // Restore clears the previous opt-in draft while retaining the selected user file for hook inspection.
            this.setupView = { ...this.setupView, options: { ...this.defaultOptions(), path: status.options?.path ?? this.setupView.options.path } };
        }
        this.adapter.setObservation({}); this.store.redactTargets({}, 'codex');
        await this.stopProvider('codex'); await this.rememberProvider('codex', false);
        this.setupNotice('codex', 'Previous configuration restored and receiver stopped. {0} For the CLI, exit and reopen Codex.');
        await this.setup(); await this.saveHistory();
    }
    private updateActiveTime(): void {
        if (this.collecting) this.activeSince ??= Date.now(); else this.activeSince = undefined;
    }
    private snapshot(): HistorySnapshot {
        return safeSnapshot({ events: this.store.snapshot(), spans: this.assistantAdapter.snapshot() }, (this.preferences.retentionDays || 1) * 86400000, this.preferences.maxEvents);
    }
    private historyOperation<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.historyWork.then(operation);
        this.historyWork = result.catch(() => {});
        return result;
    }
    private async acquireHistory(): Promise<void> {
        if (this.disposed) throw new SetupError('Collection is stopping. Reopen the dashboard before retrying.');
        if (this.preferences.retentionDays && !this.history.enabled) await this.configureHistory(this.preferences, true);
    }
    private configureHistory(preferences: Preferences, hold = false): Promise<void> {
        return this.historyOperation(async () => {
            if (this.historyTimer) clearTimeout(this.historyTimer); this.historyTimer = undefined;
            try {
                // Resolve optional-name consent before restoring any persisted records. A locked keyring must fail closed.
                const observation = preferences.retentionDays ? await this.configuration.observationOptions() : undefined;
                const cursorObservation = preferences.retentionDays ? await this.cursorConfiguration.observationOptions() : undefined;
                if (this.disposed) return;
                const replace = this.historyDetached && !!this.preferences.retentionDays && !this.history.enabled;
                const restored = await this.history.configure(preferences.retentionDays, preferences.maxEvents);
                this.preferences = preferences;
                this.language = localeFor(preferences.language, vscode.env?.language || 'en');
                this.messages = await loadTranslations(this.context.extensionUri.fsPath, this.language);
                this.store.configure((preferences.retentionDays || 1) * 86400000, preferences.maxEvents);
                this.assistantAdapter.configure((preferences.retentionDays || 1) * 86400000);
                if (restored) {
                    // A released window's snapshot may predate another window's updates or clear operation.
                    if (replace) { this.store.clear(); this.assistantAdapter.clear(); this.adapter.resetMetrics(); }
                    if (this.pendingHistory) { this.store.restore(this.pendingHistory.events); this.assistantAdapter.restore(this.pendingHistory.spans); }
                    this.store.restore(restored.events); this.assistantAdapter.restore(restored.spans);
                    this.adapter.setObservation(observation || {}); this.store.redactTargets(observation || {}, 'codex');
                    this.cursorAdapter.setObservation(cursorObservation || {}); this.store.redactTargets(cursorObservation || {}, 'cursor');
                    await this.flushHistory();
                } else { this.historyDetached = false; this.historyBaseline = undefined; this.pendingHistory = undefined; }
                this.historyError = undefined;
            } finally { if ((!hold && !this.collecting) || this.disposed) await this.closeHistory(); }
        });
    }
    private async flushHistory(): Promise<void> {
        const snapshot = this.snapshot();
        try { await this.history.save(snapshot); this.historyBaseline = snapshot; this.pendingHistory = undefined; this.historyError = undefined; }
        catch (error) {
            // Keep only unsaved changes, so a later retry cannot resurrect unchanged, deleted history.
            const changed = <T extends { id: string }>(current: T[], previous: T[]) => {
                const before = new Map(previous.map(record => [record.id, JSON.stringify(record)]));
                return current.filter(record => before.get(record.id) !== JSON.stringify(record));
            };
            this.pendingHistory = { events: changed(snapshot.events, this.historyBaseline?.events || []), spans: changed(snapshot.spans, this.historyBaseline?.spans || []) };
            this.historyError = actionError(error); throw error;
        }
    }
    private async closeHistory(): Promise<void> {
        if (this.history.enabled) this.historyDetached = true;
        await this.history.close();
    }
    private releaseHistory(): Promise<void> {
        return this.historyOperation(async () => {
            if (this.historyTimer) clearTimeout(this.historyTimer); this.historyTimer = undefined;
            try { if (this.history.enabled) await this.flushHistory(); }
            finally { await this.closeHistory(); }
        });
    }
    private saveHistory(): Promise<void> {
        return this.historyOperation(async () => {
            if (this.historyTimer) clearTimeout(this.historyTimer); this.historyTimer = undefined;
            if (this.history.enabled) await this.flushHistory();
        });
    }
    private async clearHistory(): Promise<void> {
        const yes = await vscode.window.showWarningMessage(this.t('Clear retained activity and local history? Existing exports and agent source files are kept.'), { modal: true }, this.t('Clear history'));
        if (yes !== this.t('Clear history')) return;
        await this.acquireHistory();
        this.store.clear(); this.assistantAdapter.clear(); this.adapter.resetMetrics(); await this.saveHistory();
        this.notice = 'History cleared.';
    }
    private async exportHistory(format: unknown): Promise<void> {
        if (!['json', 'csv', 'sqlite'].includes(String(format))) throw new SetupError('Choose JSON, CSV or SQLite for export.');
        const yes = await vscode.window.showWarningMessage(this.t('Export retained metadata? Enabled target names and domains are included. Keep the exported file private.'), { modal: true }, this.t('Choose file'));
        if (yes !== this.t('Choose file')) return;
        const selected = await vscode.window.showSaveDialog({ saveLabel: this.t('Export history'), defaultUri: vscode.Uri.file(join(homedir(), 'agent-usage-meter-' + new Date().toISOString().slice(0, 10) + '.' + format)), filters: { [String(format).toUpperCase()]: [String(format)] } });
        if (!selected) return;
        if (selected.scheme !== 'file') throw new SetupError('Choose a local file for exported history.');
        await this.acquireHistory();
        await writeExport(selected.fsPath, async () => {
            const snapshot = this.snapshot();
            return format === 'sqlite' ? this.history.exportSqlite(snapshot) : exportText(snapshot, format as 'json' | 'csv');
        });
        this.notice = 'History exported.';
        this.noticeExport = selected;
    }
    private async applyPreferences(value: unknown): Promise<void> {
        this.requireTrust(); const next = validatePreferences(value);
        if (new Set([next.port, next.claudePort, next.cursorPort]).size !== 3) throw new SetupError('Choose different ports for each receiver.');
        if ((this.preferences.retentionDays > next.retentionDays || this.preferences.maxEvents > next.maxEvents) && (this.store.snapshot().length || this.preferences.retentionDays > 0)) {
            const yes = await vscode.window.showWarningMessage(this.t('Shortening retention or lowering the event limit removes older history. Continue?'), { modal: true }, this.t('Apply settings'));
            if (yes !== this.t('Apply settings')) return;
        }
        if ((next.port !== this.preferences.port && this.receiver) || (next.claudePort !== this.preferences.claudePort && this.claudeReceiver) || (next.cursorPort !== this.preferences.cursorPort && this.cursorReceiver)) throw new SetupError('Stop collection before changing the receiver port. Reapply Agent setup afterwards.');
        const currentSettings = () => vscode.workspace.getConfiguration('agent-usage-meter');
        const settings = currentSettings();
        const before = new Map(preferenceKeys.map(key => [key, currentSettings().inspect(key)?.globalValue])); const changed: (keyof Preferences)[] = [];
        const previous = this.preferences;
        try {
            for (const key of preferenceKeys) {
                const info = currentSettings().inspect(key);
                if ([info?.workspaceValue, info?.workspaceFolderValue].some(v => v !== undefined && v !== next[key])) throw new SetupError('Workspace settings override these preferences. Resolve those overrides in VS Code Settings first.');
                if (currentSettings().inspect(key)?.globalValue !== before.get(key)) throw new SetupError('Settings changed outside the dashboard. Reopen Settings before applying.');
                changed.push(key); await settings.update(key, next[key], vscode.ConfigurationTarget.Global);
            }
            if (preferenceKeys.some(key => currentSettings().get(key) !== next[key])) throw new SetupError('Editor or organization settings prevented these preferences from taking effect.');
            await this.configureHistory(next); this.dirtyPanels.delete('settings'); this.draftRevision++; this.settingsOpen = false; this.notice = 'Settings applied.';
        } catch (error) {
            let rollbackFailed = false;
            for (const key of changed.reverse()) {
                try { if (currentSettings().inspect(key)?.globalValue === next[key]) await settings.update(key, before.get(key), vscode.ConfigurationTarget.Global); }
                catch { rollbackFailed = true; }
            }
            try { await this.configureHistory(previous); }
            catch (restoreError) { this.preferences = previous; this.historyError = actionError(restoreError); }
            if (rollbackFailed) this.historyError = 'Some settings could not be restored. Review Agent Usage Meter in VS Code Settings.';
            throw error;
        }
    }
    private changed(): void {
        this.updateActiveTime();
        if (this.history.enabled && !this.historyTimer && !this.disposed) this.historyTimer = setTimeout(() => {
            this.historyTimer = undefined;
            void this.saveHistory().catch(error => { this.historyError = actionError(error); this.post(); });
        }, 1500);
        if (!this.timer && !this.disposed) { this.timer = setTimeout(() => { this.timer = undefined; this.post(); }, 200); }
    }
    private latencyWarningMs(): number {
        const value = vscode.workspace.getConfiguration('agent-usage-meter').get<number>('latencyWarningMs', 5000);
        return Number.isInteger(value) && value >= 0 && value <= 86400000 ? value : 5000;
    }
    private post(): void {
        this.updateActiveTime();
        const kind = vscode.window.activeColorTheme.kind;
        const theme = kind === vscode.ColorThemeKind.Light ? 'light' : kind === vscode.ColorThemeKind.HighContrast ? 'highContrast' : kind === vscode.ColorThemeKind.HighContrastLight ? 'highContrastLight' : 'dark';
        const summary = statusSummary(this.store.snapshot(), this.collecting, (source, ...args) => this.t(source, ...args), this.language, { display: this.statusDisplay, metric: this.statusMetric, theme, sources: {
            codex: { running: !!this.receiver, endpoint: this.receiver?.endpoint },
            copilot: { running: !!this.assistantReader?.running },
            claude: { running: !!this.claudeReceiver, endpoint: this.claudeReceiver?.endpoint },
            cursor: { running: !!this.cursorReceiver, endpoint: this.cursorReceiver?.endpoint },
        } });
        if (this.status.text !== summary.text) this.status.text = summary.text;
        this.status.accessibilityInformation = { label: summary.description };
        if (this.statusTooltip !== summary.tooltip) {
            const tooltip = new vscode.MarkdownString(summary.tooltip, true);
            tooltip.isTrusted = { enabledCommands: Object.values(statusCommands) }; tooltip.supportHtml = false;
            this.status.tooltip = tooltip; this.statusTooltip = summary.tooltip;
        }
        if (this.panel?.visible && !this.disposed) {
            try {
                void Promise.resolve(this.panel.webview.postMessage({ type: 'state', modelRanking: this.modelRanking, chartMinutes: this.chartMinutes, copiedTarget: this.copiedTarget, noticeExportName: this.notice && this.noticeExport ? basename(this.noticeExport.fsPath) : undefined, noticeProvider: this.notice ? this.noticeProvider : undefined, noticeId: this.notice ? this.noticeId : undefined, noticeExpiresAt: this.notice ? this.noticeExpiresAt : undefined, restartHint: this.t('Press {0}, then run Developer: Reload Window.', process.platform === 'darwin' ? 'Cmd+Shift+P' : 'Ctrl+Shift+P'), aboutOpen: this.aboutOpen, draftRevision: this.draftRevision, preferences: this.preferences, settingsOpen: this.settingsOpen, activeSince: this.activeSince, notice: this.notice ? this.t(this.notice, this.t('Press {0}, then run Developer: Reload Window.', process.platform === 'darwin' ? 'Cmd+Shift+P' : 'Ctrl+Shift+P')) : undefined, locale: this.language, systemHourCycle: this.systemHourCycle, messages: this.messages, latencyWarningMs: this.latencyWarningMs(), events: this.store.snapshot().map(event => event.kind === 'file' && event.filePath
                        ? { ...event, pathDetails: targetPathDetails(event.filePath, event.targetType === 'directory') } : event),
                    spans: this.assistantAdapter.snapshot(), running: this.collecting, claudeRunning: !!this.claudeReceiver, claudeEndpoint: this.claudeReceiver?.endpoint, claudeSetup: this.claudeView, cursorRunning: !!this.cursorReceiver, cursorEndpoint: this.cursorReceiver?.endpoint, cursorSetup: this.cursorView, receiverRunning: !!this.receiver, assistantRunning: !!this.assistantReader?.running, endpoint: this.receiver?.endpoint, error: this.error, errorId: this.error ? this.errorId : undefined, errorExpiresAt: this.error ? this.errorExpiresAt : undefined, busy: this.busy, setup: this.setupView, assistantSetup: this.assistantView, setupTab: this.setupTab, enabledProviders: [...this.enabledProviders] }))
                    .catch(() => { /* The webview may close before delivery; ready resends the current state. */ });
            } catch { /* A disposed webview cannot receive updates. */ }
        }
    }
    async dispose(): Promise<void> {
        this.disposed = true; clearInterval(this.maintenance); this.notice = undefined; this.error = undefined;
        await this.ready; await this.statusDisplayChange; await this.modelRankingChange;
        if (this.timer) { clearTimeout(this.timer); }
        if (this.historyTimer) { clearTimeout(this.historyTimer); this.historyTimer = undefined; }
        this.panel?.dispose();
        try { await this.stop(); await this.saveHistory(); await this.history.close(); }
        catch {
            void Promise.resolve(vscode.window.showWarningMessage('Agent Usage Meter could not finish receiver cleanup. Check extension storage permissions.')).catch(() => {});
        } finally { await this.history.close().catch(() => {}); this.status.dispose(); this.store.clear(); this.assistantAdapter.clear(); }
    }
}
let dashboard: Dashboard | undefined;
export function activate(context: vscode.ExtensionContext): void {
    const app = () => dashboard ??= new Dashboard(context);
    context.subscriptions.push(vscode.commands.registerCommand('agent-usage-meter.open', () => app().show()));
    context.subscriptions.push(vscode.commands.registerCommand('agent-usage-meter.statusOpen', () => app().showFromStatus()));
    context.subscriptions.push(vscode.commands.registerCommand(statusCommands.none, () => app().setStatusDisplay('none')));
    context.subscriptions.push(vscode.commands.registerCommand(statusCommands.tokens, () => app().setStatusDisplay('tokens')));
    context.subscriptions.push(vscode.commands.registerCommand(statusCommands.cost, () => app().setStatusDisplay('cost')));
    for (const action of ['start', 'stop', 'setup', 'clear', 'assistant-setup', 'settings']) {
        context.subscriptions.push(vscode.commands.registerCommand(`agent-usage-meter.${action}`, async () => { const current = app(); current.show(); await current.run(action); }));
    }
    if (vscode.workspace.isTrusted && vscode.workspace.getConfiguration('agent-usage-meter').get<boolean>('showStatusBarOnStartup', false) === true) app();
}
export async function deactivate(): Promise<void> { await dashboard?.dispose(); dashboard = undefined; }
