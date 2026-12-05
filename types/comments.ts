/** One row per comment, with its latest round and latest nonempty Owner text. */
export interface ProjectComment {
  drawingId: string;
  drawingNo: string;
  drawingTitle: string;
  discipline: string;
  drawingStatus: string;
  commentId: string;
  number: number;
  round: number;
  status: string;
  tags: string[];
  ownerName: string;
  ownerDate: string;
  ownerComment: string;
  builderReply: string;
  builderReplyDate: string;
  /** Original comment creation date, or empty when missing. Optional for older fixtures. */
  createdAt?: string;
  updatedAt: string;
  /** Elapsed whole days for open comments; null for closed, invalid, missing or future dates. */
  openDays: number | null;
  hasImages: boolean;
}

export interface CommentsStatistics {
  total: number;
  open: number;
  closed: number;
  byDiscipline: Array<{ discipline: string; status: string; count: number }>;
  byRound: Array<{ round: number; count: number }>;
  byDrawingStatus: Array<{ drawingStatus: string; count: number }>;
  ageing: Array<{ band: string; count: number }>;
  topDrawings: Array<{ drawingId: string; drawingNo: string; open: number; closed: number; total: number }>;
}

export interface CommentsOptions {
  disciplines: string[];
  drawingStatuses: string[];
  commentStatuses: string[];
  rounds: number[];
  tags: string[];
  /** Names that raised an Owner comment in any round. Optional for older servers. */
  initiators?: string[];
}

/** Project-wide canonical PCF coverage, independent of comment filters. */
export interface CommentsCoverage {
  totalActiveDrawings: number;
  /** Successfully parsed canonical PCFs, including drawings with zero comments. */
  parsedPcfDrawings: number;
  missingPcfDrawings: number;
  /** Includes files that cannot be read or parsed. */
  unreadablePcfDrawings: number;
}

export interface CommentsResponse {
  comments: ProjectComment[];
  statistics: CommentsStatistics;
  options: CommentsOptions;
  coverage: CommentsCoverage;
  warnings: Array<{ drawingId: string; drawingNo: string; message: string }>;
  generatedAt: string;
}

/** Blank values are omitted. Search is performed by the server across all rounds. */
export interface CommentsFilters {
  discipline?: string;
  drawingStatus?: string;
  commentStatus?: string;
  round?: number | string;
  tag?: string;
  /** Matches comments raised by this person in any round. */
  initiator?: string;
  q?: string;
  openOlderThanDays?: number | string;
}

export const commentsPageSizes = [25, 50, 100] as const;
export const commentsSortKeys = ['drawingTitle', 'discipline', 'drawingStatus', 'number', 'round', 'status', 'tags', 'ownerName', 'ownerComment', 'builderReply', 'updatedAt'] as const;
export type CommentsSortKey = typeof commentsSortKeys[number];
export interface CommentsPageQuery {
  page: number;
  pageSize: typeof commentsPageSizes[number];
  sort: CommentsSortKey;
  direction: 'asc' | 'desc';
}

export interface CommentRound {
  round: number;
  ownerName: string;
  ownerComment: string;
  ownerDate: string;
  ownerHasImages: boolean;
  builderName: string;
  builderReply: string;
  builderReplyDate: string;
  builderHasImages: boolean;
}

export interface CommentsPageRow extends Pick<ProjectComment, 'drawingId' | 'drawingNo' | 'drawingTitle' | 'discipline' | 'drawingStatus' | 'commentId' | 'number' | 'status' | 'tags' | 'updatedAt' | 'hasImages'> {
  firstRound: CommentRound | null;
  roundCount: number;
}

export interface CommentsPageResponse extends Pick<CommentsResponse, 'options' | 'coverage' | 'warnings' | 'generatedAt'> {
  comments: CommentsPageRow[];
  pagination: { page: number; pageSize: CommentsPageQuery['pageSize']; total: number };
}

export type CommentsStreamState = 'connecting' | 'live' | 'offline';
