import { formatProgressLine } from '@ks/contracts';
import { benchmarkCommand } from './command';
import { ProgressTracker, splitChunks } from './progress';

describe('splitChunks', () => {
  it('cuts consecutive chunks, about 4 per process', () => {
    const ids = Array.from({ length: 100 }, (_, i) => i + 1);
    const chunks = splitChunks(ids, 4);
    expect(chunks.map((c) => c.length)).toEqual([...Array(14).fill(7), 2]);
    expect(chunks.flat()).toEqual(ids);
    expect(splitChunks([1, 2, 3], 2)).toEqual([[1], [2], [3]]);
    expect(splitChunks([], 4)).toEqual([]);
  });
});

describe('ProgressTracker', () => {
  const line = (instance: number, algorithm: string, event: 'start' | 'done') => formatProgressLine({ instance, algorithm, event });

  it('counts an instance when its process starts the next one or exits, and estimates the rest', () => {
    let now = 0;
    const t = new ProgressTracker(6, 2, () => now);
    expect(t.line(0, 'knapsack-benchmark-python | dp | ...')).toBe(false);
    expect(t.line(0, line(1, 'dp', 'start'))).toBe(true);
    t.line(1, line(2, 'dp', 'start'));
    t.line(0, line(1, 'dp', 'done'));
    t.line(0, line(1, 'sa', 'start'));
    expect([t.instancesDone, t.currentAlgorithm, t.etaSeconds]).toEqual([0, 'sa', null]);
    now = 4000;
    t.line(0, line(3, 'dp', 'start')); // instance 1 took 4 s
    now = 6000;
    t.line(1, line(4, 'dp', 'start')); // instance 2 took 6 s
    expect(t.instancesDone).toBe(2);
    expect(t.etaSeconds).toBe(10); // mean 5 s × 4 remaining / 2 processes
    now = 7000;
    t.exit(0); // instance 3 took 3 s
    expect(t.instancesDone).toBe(3);
    expect(t.etaSeconds).toBe(Math.round(((13000 / 3) * 3) / 2 / 1000));
  });
});

describe('benchmarkCommand', () => {
  const files = { request: '/w/req.json', instances: "/w/it's.json", out: '/w/out-0' };

  it('runs the Python CLI or octave-cli with quoted paths', () => {
    expect(benchmarkCommand('python', files)).toEqual({
      cmd: 'python',
      args: ['-m', 'knapsack_benchmark', '--request', '/w/req.json', '--instances', "/w/it's.json", '--out', '/w/out-0'],
    });
    expect(benchmarkCommand('matlab', files, '/opt/b')).toEqual({
      cmd: 'octave-cli',
      args: ['--quiet', '--no-init-file', '--eval', "run_benchmark('/w/req.json', '/w/it''s.json', '/w/out-0');"],
      cwd: '/opt/b',
    });
    expect(benchmarkCommand('python', null).args).toEqual(['-m', 'knapsack_benchmark', '--describe']);
    expect(benchmarkCommand('matlab', null, '/opt/b').args.at(-1)).toBe("run_benchmark('--describe');");
  });
});
