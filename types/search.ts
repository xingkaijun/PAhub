/** Global technical-comment search (KJX mode only). */

/** Where the snippet text comes from. `other` means the match is only in tags, names, status or drawing data. */
export type CommentSearchField = 'owner' | 'reply' | 'other';

export interface CommentSearchHit {
  drawingId: string;
  drawingNo: string;
  drawingTitle: string;
  discipline: string;
  commentId: string;
  number: number;
  round: number;
  status: string;
  tags: string[];
  ownerName: string;
  updatedAt: string;
  field: CommentSearchField;
  /** Plain-text excerpt around the first matching term, at most about 220 characters. */
  snippet: string;
  /** Round whose Owner comment or builder reply the snippet comes from; absent when `field` is `other`. */
  snippetRound?: number;
}

export interface CommentSearchProject {
  projectId: string;
  projectName: string;
  current: boolean;
  /** All matches in this project; `results` holds at most `limit` of them, newest first. */
  total: number;
  results: CommentSearchHit[];
}

export interface CommentSearchResponse {
  query: string;
  terms: string[];
  scope: 'current' | 'all';
  /** Number of projects searched. Projects without matches are omitted from `projects`. */
  searchedProjects: number;
  projects: CommentSearchProject[];
  /** Projects whose comments could not be read; names only, never paths or errors. */
  failedProjects: Array<{ projectId: string; projectName: string }>;
  /** Projects with unreadable PCFs; omitted unless at least one drawing could not be parsed. */
  partialProjects?: Array<{ projectId: string; projectName: string; unreadablePcfDrawings: number }>;
  generatedAt: string;
}

export const SEARCH_MIN_LENGTH = 2;
export const SEARCH_MAX_LENGTH = 200;
export const SEARCH_MAX_TERMS = 8;
