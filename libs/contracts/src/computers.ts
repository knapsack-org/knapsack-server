import { z } from 'zod';
import type { MARKETS } from './run';

/**
 * Worker computers a run can ask for, per environment (ADR 0029). The id names the EC2 type and the market tried
 * first; a Spot launch still falls back to on-demand when Spot has no capacity. Knapview keeps the same list.
 */
export const COMPUTERS = {
  'c7g.xlarge-spot': { type: 'c7g.xlarge', market: 'spot', vcpus: 4 },
  'c7g.xlarge-on-demand': { type: 'c7g.xlarge', market: 'on-demand', vcpus: 4 },
  'c7g.2xlarge-spot': { type: 'c7g.2xlarge', market: 'spot', vcpus: 8 },
  'c7g.4xlarge-spot': { type: 'c7g.4xlarge', market: 'spot', vcpus: 16 },
} as const satisfies Record<string, { type: string; market: (typeof MARKETS)[number]; vcpus: number }>;
export type ComputerId = keyof typeof COMPUTERS;
export const COMPUTER_IDS = Object.keys(COMPUTERS) as [ComputerId, ...ComputerId[]];
export const computerIdSchema = z.enum(COMPUTER_IDS);
/** The launch template's type (`worker_instance_type`) and Spot: what a run without a choice gets. */
export const DEFAULT_COMPUTER: ComputerId = 'c7g.xlarge-spot';
