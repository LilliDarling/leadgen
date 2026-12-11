/**
 * Lead sources are plugins: a row in the `sources` table plus a mapper here.
 * To add one: write sources/<id>.ts exporting a Mapper, register it below,
 * and insert a sources row with the same id.
 */
import { mapContractJobs } from './contract-jobs';
import type { Mapper } from './util';

export type { LeadInput, Mapper } from './util';

export const mappers: Record<string, Mapper> = {
  'contract-jobs': mapContractJobs,
};
