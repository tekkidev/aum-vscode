// Copyright (c) 2026 Vadim Bakhrenkov
// SPDX-License-Identifier: MIT
import { ActivityEvent, Identity } from '../model';

/** Each provider owns decoding; the receiver and dashboard use sanitized events only. */
export interface AgentAdapter {
    readonly id: string;
    readonly title: string;
    decodeLogs(payload: unknown, identify: Identity): ActivityEvent[];
    decodeHookRecords(payload: unknown): ActivityEvent[];
    decodeMetrics?(payload: unknown, identify: Identity): ActivityEvent[];
    resetMetrics?(): void;
}
