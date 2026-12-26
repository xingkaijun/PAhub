// Shared Send All protocol limit and row shape (hub server and browser client).
export const MAX_SEND_ALL_DRAWINGS = 100;

// One drawing the reviewer confirmed as ready to send: the saved content revision,
// the review round, and whether the APR mark was set at confirmation time.
export type SendAllRow = {
  id: string;
  rev: string;
  currentRound: string;
  approved: boolean;
};
