/**
 * Lead sources are plugins: a row in the `sources` table (with its lane, Actor
 * and input) plus a mapper here. To add one: write sources/<id>.ts exporting
 * `map`, register it below, and insert a sources row with the same id.
 */
import { mapContractJobs } from './contract-jobs';
import { map as hn } from './hn';
import { map as reddit } from './reddit';
import type { Mapper } from './util';
import { map as x } from './x';
import { map as yc } from './yc';

export type { LeadInput, Mapper } from './util';

export const mappers: Record<string, Mapper> = {
  'contract-jobs': mapContractJobs,
  x,
  reddit,
  hn,
  yc,
};
