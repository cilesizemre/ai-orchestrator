import { MISSING_TOKEN_TEXT } from '../state/serverAuth.js';

export function MissingTokenScreen() {
  return (
    <div className="flex h-full w-full items-center justify-center bg-win p-6 text-text">
      <div
        role="alert"
        data-testid="missing-token-screen"
        className="max-w-md rounded-[12px] border border-err/40 bg-err/10 px-5 py-4 text-[13px]"
      >
        {MISSING_TOKEN_TEXT}
      </div>
    </div>
  );
}
