import { AsyncLocalStorage } from 'node:async_hooks';

type Lane = 'viewer' | 'rest';
const asker = new AsyncLocalStorage<Lane>();

/** Marks everything looked up inside `work` as wanted by somebody waiting at the screen. */
export const forViewer = <T>(work: () => Promise<T>): Promise<T> => asker.run('viewer', work);
/** Who the current lookup is for. Downloads and sweeps are the rest. */
export const currentLane = (): Lane => asker.getStore() ?? 'rest';

/**
 * The line in front of one provider's browsers. The rest go one at a time, and only while no viewer is being served,
 * so a night of downloads never keeps a viewer waiting.
 */
export function createLine(viewersAtOnce = 2) {
  const places: Record<Lane, number> = { viewer: viewersAtOnce, rest: 1 };
  const busy: Record<Lane, number> = { viewer: 0, rest: 0 };
  const waiting: Record<Lane, Array<() => void>> = { viewer: [], rest: [] };
  const next = () => {
    while (waiting.viewer.length && busy.viewer < places.viewer) waiting.viewer.shift()!();
    if (waiting.rest.length && busy.rest < places.rest && !busy.viewer) waiting.rest.shift()!();
  };
  return {
    add<T>(work: () => T | Promise<T>): Promise<T> {
      const lane = currentLane();
      return new Promise<T>((resolve, reject) => {
        waiting[lane].push(() => {
          busy[lane]++;
          Promise.resolve().then(work).then(resolve, reject).finally(() => { busy[lane]--; next(); });
        });
        next();
      });
    },
  };
}
