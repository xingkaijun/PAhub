import type { CommentSearchResponse } from '../../types/search';
import { apiClient, type ApiClient } from './apiClient';

export function createSearchApi(client: ApiClient) {
  /** KJX only. `includeOtherProjects` adds every other project the signed-in user may open. */
  async function searchComments(query: string, projectId: string, includeOtherProjects: boolean, signal?: AbortSignal): Promise<CommentSearchResponse> {
    const params = new URLSearchParams({ q: query, project: projectId, scope: includeOtherProjects ? 'all' : 'current' });
    const data = await client.json<CommentSearchResponse>('search/comments?' + params, {
      headers: { Accept: 'application/json' }, cache: 'no-store', signal,
    });
    if (!data || !Array.isArray(data.projects) || !Array.isArray(data.failedProjects)) throw new Error('The server returned an invalid search result.');
    return data;
  }
  return { searchComments };
}

export const searchApi = createSearchApi(apiClient);
export const { searchComments } = searchApi;
