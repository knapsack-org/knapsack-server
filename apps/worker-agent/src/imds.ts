import type { Vm } from '@ks/contracts';

/** EC2 instance metadata, IMDSv2 only (PLAN §17). */
export class Imds {
  constructor(
    private readonly base = 'http://169.254.169.254',
    private readonly timeoutMs = 2000,
  ) {}

  /** The value at `meta-data/<path>`, or null when it does not exist (404). */
  async get(path: string): Promise<string | null> {
    const signal = AbortSignal.timeout(this.timeoutMs);
    const token = await fetch(`${this.base}/latest/api/token`, { method: 'PUT', headers: { 'x-aws-ec2-metadata-token-ttl-seconds': '300' }, signal });
    if (!token.ok) throw new Error(`IMDS token: HTTP ${token.status}`);
    const res = await fetch(`${this.base}/latest/meta-data/${path}`, { headers: { 'x-aws-ec2-metadata-token': await token.text() }, signal });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`IMDS ${path}: HTTP ${res.status}`);
    return res.text();
  }

  async vm(): Promise<Vm> {
    const [instanceId, type, lifeCycle] = await Promise.all(['instance-id', 'instance-type', 'instance-life-cycle'].map((p) => this.get(p)));
    if (!instanceId || !type) throw new Error('IMDS: no instance-id / instance-type');
    return { instanceId, type, market: lifeCycle === 'spot' ? 'spot' : 'on-demand' };
  }
}
