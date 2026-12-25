import { App } from './App.js';
import { MissingTokenScreen } from './layout/MissingTokenScreen.js';

export function Root({ hasToken }: { hasToken: boolean }) {
  return hasToken ? <App /> : <MissingTokenScreen />;
}
