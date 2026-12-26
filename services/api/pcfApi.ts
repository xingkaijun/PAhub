import { apiClient, type ApiClient } from './apiClient';
import type { SendAllPayload, SendAllResponse } from '../../lib/send-all-client';

export interface PcfIndexEntry { drawing_id: string; [key: string]: unknown }
export interface PcfPresence { drawings: Record<string, unknown[]> }
export interface SendBatch { batchId: string; filename: string; createdAt: string | null; exported: number; skipped: number; drawingIds: string[] }
export interface PendingReply { drawingId: string; customId: string | null; drawingNo: string | null; title: string | null; discipline: string | null; round: string | null; exportId: string | null; exportedAt: string | null; exportedBy: string | null; daysWaiting: number | null }
export interface BatchExport { drawingIds: string[]; batchId: string; clientId: string; clientName: string }
const projectResource = (projectId: string) => 'pcf/' + encodeURIComponent(projectId);

export function createPcfApi(client: ApiClient) {
  return {
    refreshPresence: (projectId: string, signal?: AbortSignal) => client.json<PcfPresence>(projectResource(projectId) + '/presence', { signal }),
    getIndex: (projectId: string, signal?: AbortSignal) => client.json<PcfIndexEntry[]>(projectResource(projectId) + '/index', { signal }),
    async ensureSession(projectId: string, drawingId: string, signal?: AbortSignal): Promise<void> {
      if (!client.hasToken()) return;
      await client.request(projectResource(projectId) + '/' + encodeURIComponent(drawingId) + '/session', { method: 'POST', signal });
    },
    listBatches: (projectId: string, signal?: AbortSignal) => client.json<SendBatch[]>(projectResource(projectId) + '/exports/batches', { signal }),
    listPending: (projectId: string, signal?: AbortSignal) => client.json<PendingReply[]>(projectResource(projectId) + '/exports/pending', { signal }),
    sendAll: (projectId: string, payload: SendAllPayload, signal?: AbortSignal) => client.json<SendAllResponse>('projects/' + encodeURIComponent(projectId) + '/send-all', { method: 'POST', json: payload, signal }),
    /** Asks the server to close an unconfirmed batch; returns its receipt instead when it had already committed. */
    discardSendAll: (projectId: string, batchId: string, signal?: AbortSignal) => client.json<{ discarded: true } | { discarded: false; committed: SendAllResponse }>('projects/' + encodeURIComponent(projectId) + '/send-all/' + encodeURIComponent(batchId) + '/discard', { method: 'POST', json: {}, signal }),
    exportBatch: (projectId: string, payload: BatchExport, signal?: AbortSignal) => client.download(projectResource(projectId) + '/exports/batch', 'PAhub_SendAll.zip', { method: 'POST', json: payload, signal }),
  };
}

export const pcfApi = createPcfApi(apiClient);
