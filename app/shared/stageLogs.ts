export type StageLogEvent =
  | { type: 'start'; following: boolean }
  | { type: 'stdout' | 'stderr'; text: string }
  | { type: 'end'; error: string | null };
