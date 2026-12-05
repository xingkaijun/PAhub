import type { CommentRound, CommentsFilters, CommentsPageQuery, CommentsPageResponse, CommentsResponse, CommentsStreamState } from '../../types/comments';
import { apiClient, downloadFilename, type ApiClient } from './apiClient';
import { projectResource } from './projectsApi';

/** Shared filters for the full register, pages, and XLSX export. */
export function commentsQuery(filters: CommentsFilters): string {
  const query = new URLSearchParams();
  const keys: Array<keyof CommentsFilters> = [
    'discipline', 'drawingStatus', 'commentStatus', 'round', 'tag', 'initiator', 'q', 'openOlderThanDays',
  ];
  for (const key of keys) {
    const value = filters[key];
    if (value !== undefined && String(value).trim() !== '') query.set(key, String(value).trim());
  }
  return query.toString();
}

function filteredUrl(projectId: string, resource: string, filters: CommentsFilters): string {
  const query = commentsQuery(filters);
  return projectResource(projectId, resource) + (query ? '?' + query : '');
}

export function createCommentsApi(client: ApiClient) {
  async function fetchComments(
    projectId: string, filters: CommentsFilters = {}, signal?: AbortSignal,
  ): Promise<CommentsResponse> {
    const response = await client.request(filteredUrl(projectId, 'comments', filters), {
      headers: { Accept: 'application/json' }, cache: 'no-store', signal,
    });
    const data = await response.json() as CommentsResponse;
    if (!Array.isArray(data.comments) || !data.statistics || !data.options || !Array.isArray(data.warnings)) {
      throw new Error('The server returned an invalid comments register. Check Phase 9 API availability.');
    }
    return data;
  }

  async function fetchCommentsPage(projectId: string, filters: CommentsFilters, page: CommentsPageQuery, signal: AbortSignal): Promise<CommentsPageResponse> {
    const params = new URLSearchParams(commentsQuery(filters));
    params.set('mode', 'page');
    params.set('page', String(page.page));
    params.set('pageSize', String(page.pageSize));
    params.set('sort', page.sort);
    params.set('direction', page.direction);
    const response = await client.request(projectResource(projectId, 'comments') + '?' + params, {
      headers: { Accept: 'application/json' }, cache: 'no-cache', signal,
    });
    const data = await response.json() as CommentsPageResponse;
    if (!Array.isArray(data.comments) || !data.pagination || !data.options || !Array.isArray(data.warnings)) {
      throw new Error('The server returned an invalid comments page.');
    }
    return data;
  }

  async function fetchCommentRounds(projectId: string, drawingId: string, commentId: string, signal: AbortSignal): Promise<CommentRound[]> {
    const resource = 'drawings/' + encodeURIComponent(drawingId) + '/comments/' + encodeURIComponent(commentId) + '/rounds';
    const response = await client.request(projectResource(projectId, resource), {
      headers: { Accept: 'application/json' }, cache: 'no-store', signal,
    });
    const data = await response.json() as { rounds: CommentRound[] };
    if (!Array.isArray(data.rounds)) throw new Error('The server returned an invalid round history.');
    return data.rounds;
  }

  async function exportCommentsXlsx(
    projectId: string, filters: CommentsFilters, signal?: AbortSignal,
  ): Promise<{ blob: Blob; filename: string }> {
    const response = await client.request(filteredUrl(projectId, 'comments.xlsx', filters), {
      headers: { Accept: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
      cache: 'no-store', signal,
    });
    if (/text\/html|application\/json/i.test(response.headers.get('Content-Type') || '')) {
      throw new Error('The server did not return an XLSX file. Check Phase 9 export availability.');
    }
    let filename = downloadFilename(response.headers, 'comments.xlsx');
    if (!/\.xlsx$/i.test(filename)) filename += '.xlsx';
    return { blob: await response.blob(), filename };
  }

  /** Only invalidates the register; never fetches comments or project data. */
  function subscribeToCommentChanges(
    projectId: string, onStale: () => void, onState: (state: CommentsStreamState) => void,
  ): () => void {
    let stopped = false;
    let controller: AbortController | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDelay = 1000;
    let connectedBefore = false;

    const connect = async () => {
      controller = new AbortController();
      onState('connecting');
      try {
        const response = await client.request(projectResource(projectId, 'events'), {
          headers: { Accept: 'text/event-stream' }, cache: 'no-store', signal: controller.signal,
        });
        if (!response.ok || !response.body) throw new Error('Project event stream unavailable');
        if (stopped) { await response.body.cancel(); return; }
        // Changes may have been missed while disconnected. Still only mark stale.
        if (connectedBefore) onStale();
        connectedBefore = true;
        retryDelay = 1000;
        onState('live');
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        try {
          while (!stopped) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buffer += decoder.decode(chunk.value, { stream: true });
            let boundary: RegExpExecArray | null;
            while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
              const frame = buffer.slice(0, boundary.index);
              buffer = buffer.slice(boundary.index + boundary[0].length);
              const lines = frame.split(/\r?\n/);
              const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim();
              if (event !== 'drawing-changed') continue;
              const payload = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
              try {
                if (typeof JSON.parse(payload)?.drawingId === 'string' && !stopped) onStale();
              } catch { /* Ignore malformed frames. */ }
            }
          }
        } finally { reader.releaseLock(); }
        if (!stopped) throw new Error('Project event stream ended');
      } catch {
        if (stopped) return;
        onState('offline');
        if (connectedBefore) onStale();
        retryTimer = setTimeout(() => { retryTimer = undefined; void connect(); }, retryDelay);
        retryDelay = Math.min(30000, retryDelay * 2);
      }
    };
    void connect();
    return () => {
      stopped = true;
      controller?.abort();
      if (retryTimer) clearTimeout(retryTimer);
    };
  }

  return { fetchComments, fetchCommentsPage, fetchCommentRounds, exportCommentsXlsx, subscribeToCommentChanges };
}

export const commentsApi = createCommentsApi(apiClient);
export const { fetchComments, fetchCommentsPage, fetchCommentRounds, exportCommentsXlsx, subscribeToCommentChanges } = commentsApi;
