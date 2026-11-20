import type { Environment } from '@ks/contracts';
import type { Command, ShardFiles } from './agent';

/** The language process for a shard (FILES) or `--describe` (null); BENCHMARK_DIR holds the MATLAB checkout. */
export function benchmarkCommand(env: Environment, files: ShardFiles | null, dir = process.env.BENCHMARK_DIR ?? '/opt/benchmark'): Command {
  if (env === 'python') {
    const args = files ? ['--request', files.request, '--instances', files.instances, '--out', files.out] : ['--describe'];
    return { cmd: 'python', args: ['-m', 'knapsack_benchmark', ...args] };
  }
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const call = files ? `run_benchmark(${q(files.request)}, ${q(files.instances)}, ${q(files.out)});` : "run_benchmark('--describe');";
  return { cmd: 'octave-cli', args: ['--quiet', '--no-init-file', '--eval', call], cwd: dir };
}
