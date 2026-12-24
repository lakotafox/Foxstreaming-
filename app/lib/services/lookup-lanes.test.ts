import { expect, test } from 'bun:test';
import { createLine, currentLane, forViewer } from './lookup-lanes';

const tick = () => new Promise(resolve => setTimeout(resolve, 5));
function job(log: string[], name: string) {
  let end!: () => void;
  const held = new Promise<void>(resolve => { end = resolve; });
  return { end, work: async () => { log.push(name); await held; return name; } };
}

test('a viewer never waits behind downloads', async () => {
  const line = createLine(), log: string[] = [], a = job(log, 'download 1'), b = job(log, 'download 2'), c = job(log, 'viewer');
  const first = line.add(a.work), second = line.add(b.work); await tick();
  expect(log).toEqual(['download 1']);
  const watching = forViewer(() => line.add(c.work)); await tick();
  expect(log).toEqual(['download 1', 'viewer']);
  a.end(); await first; await tick();
  expect(log).toEqual(['download 1', 'viewer']);
  c.end(); expect(await watching).toBe('viewer'); await tick();
  expect(log).toEqual(['download 1', 'viewer', 'download 2']);
  b.end(); await second;
});

test('two viewers at once, the third goes next', async () => {
  const line = createLine(), log: string[] = [], jobs = ['a', 'b', 'c'].map(name => job(log, name));
  const all = jobs.map(one => forViewer(() => line.add(one.work))); await tick();
  expect(log).toEqual(['a', 'b']);
  jobs[0].end(); await all[0]; await tick();
  expect(log).toEqual(['a', 'b', 'c']);
  jobs[1].end(); jobs[2].end(); await Promise.all(all);
});

test('a failed lookup lets the next one in', async () => {
  const line = createLine(), broken = line.add(async () => { throw new Error('no'); });
  await expect(broken).rejects.toThrow('no');
  expect(await line.add(() => 'fine')).toBe('fine');
});

test('the lane follows the request through waits', async () => {
  expect(currentLane()).toBe('rest');
  expect(await forViewer(async () => { await tick(); return currentLane(); })).toBe('viewer');
  expect(currentLane()).toBe('rest');
});
