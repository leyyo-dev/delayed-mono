import { createHash, randomUUID } from 'node:crypto';

/** The namespace of the name-based ids of delayed jobs (UUID v5); fixed, never changed. */
const NAMESPACE = Buffer.from('8d3e5a1c4b7f4f2a9e6d0c1b2a3f4e5d', 'hex');

/**
 * A key without isolation values that could read as a key with them (`x#tenant=acme`), or as one
 * marked so already: it gets a `#` at its end, which no isolation key ends with.
 */
const AMBIGUOUS = /#([^#]*=[^#]*)?$/;

/** The ids of delayed jobs. */
export interface JobIds {
  /**
   * The id of a job with a key: the same on every pod (UUID v5 of the job and the key, and of the
   * isolation key when the job has isolation values, so two tenants' jobs of one key are two jobs).
   */
  keyed(job: string, key: string, isolationKey?: string): string;
  /** A new id (UUID v4). */
  create(): string;
}

class JobIdsImpl implements JobIds {
  keyed(job: string, key: string, isolationKey = ''): string {
    // Without isolation values the name is as it was, so a job scheduled before keeps its id.
    const own = AMBIGUOUS.test(key) ? `${key}#` : key;
    const name = isolationKey === '' ? `${job}@${own}` : `${job}@${key}#${isolationKey}`;
    const hash = createHash('sha1').update(NAMESPACE).update(name, 'utf8').digest();
    const bytes = hash.subarray(0, 16);
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
    const hex = bytes.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  }

  create(): string {
    return randomUUID();
  }
}

/** The ids of delayed jobs; not exported from the package. */
export const jobIds: JobIds = new JobIdsImpl();
