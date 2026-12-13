// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { Provider, providerIds } from './providers';

export interface CollectionStatus { configured: boolean; conflict: boolean; }

/** Configuration and transport remain provider-owned; lifecycle policy is shared. */
export interface CollectionIntegration {
    readonly manualStart?: boolean;
    running(): boolean;
    status(): Promise<CollectionStatus>;
    start(): Promise<void>;
    stop(): Promise<void>;
}

export class CollectionError extends Error {}

/** Coordinates independent collectors without changing configuration or hook consent. */
export class ProviderCollection {
    constructor(private readonly integrations: Readonly<Record<Provider, CollectionIntegration>>) {}
    running(id?: Provider): boolean {
        return id ? this.integrations[id].running() : providerIds.some(id => this.integrations[id].running());
    }
    status(id: Provider): Promise<CollectionStatus> { return this.integrations[id].status(); }
    async start(id: Provider): Promise<void> {
        const integration = this.integrations[id];
        if (integration.running()) return;
        const status = await integration.status();
        if (status.conflict) throw new CollectionError('Resolve external configuration changes in Agent setup before starting collection.');
        if (!status.configured && !integration.manualStart) throw new CollectionError('Apply and start to configure this integration.');
        await integration.start();
    }
    async stop(id: Provider): Promise<void> { await this.integrations[id].stop(); }
    async stopAll(): Promise<void> {
        const results = await Promise.allSettled(providerIds.map(id => this.stop(id)));
        const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (failure) throw failure.reason;
    }
}
