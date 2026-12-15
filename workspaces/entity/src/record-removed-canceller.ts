import { hub, logger } from '@leyyo/core';
import { delayedJobs } from '@leyyo/delayed';
import {
  entityEventCheck,
  entityNames,
  lookupSources,
  type OutboxEvent,
  type OutboxHandler,
} from '@leyyo/entity';
import { recordTies } from './record-ties.ts';

const log = logger.named('leyyo.delayed.entity.RecordRemovedCanceller');

/**
 * Cancels the waiting delayed jobs tied to a record as soon as the record is removed for good,
 * instead of skipping them at their time; a trashed record keeps its jobs, since a recover before
 * their time lets them run. Optional: without it the jobs of a removed record wait until their time
 * and are skipped then (`record-removed`); it only saves the room they take in the store.
 *
 * It needs the topic `{entity}.record-removed` of every entity this service keeps or reads
 * (`lookupSources`), also of those added after `start`, from the hub of `@leyyo/core` (mode `shared`:
 * one pod of the service takes each event); without a broker the outbox relay hands it the events.
 * ```ts
 * const canceller = new RecordRemovedCanceller();
 * await canceller.start(); // e.g. in @OnReady
 * await canceller.stop(); // e.g. in @OnDrain
 * EntityOutbox.create().configure({ handlers: [canceller] }).attach(); // without a broker
 * ```
 */
export class RecordRemovedCanceller implements OutboxHandler {
  /** The needs of the hub, by topic. */
  private readonly _needs = new Map<string, () => void>();
  private _isStarted = false;
  private _stopAdded: (() => void) | undefined;

  /** The topics needed now; empty before `start`. */
  get topics(): readonly string[] {
    return [...this._needs.keys()].sort();
  }

  /** Needs the remove topics of every entity, and of those added later. */
  async start(): Promise<void> {
    if (this._isStarted) {
      return;
    }
    this._isStarted = true;
    this._stopAdded = lookupSources.onAdded(() => {
      this._follow();
    });
    this._follow();
    await hub.whenSynced();
  }

  /** Drops every need. */
  async stop(): Promise<void> {
    this._isStarted = false;
    this._stopAdded?.();
    this._stopAdded = undefined;
    for (const drop of this._needs.values()) {
      drop();
    }
    this._needs.clear();
    await hub.whenSynced();
  }

  /**
   * Handles one event: a `{entity}.record-removed` cancels the waiting jobs of the record; any
   * other is skipped. Rejects when the store fails, so the event comes again.
   */
  async handle(topic: string, data: OutboxEvent['data']): Promise<void> {
    if (
      entityNames.eventOf(topic) !== 'record-removed' ||
      !entityEventCheck.isRecord(topic, data)
    ) {
      return;
    }
    if (topic !== entityNames.eventTopic(data.entity, 'record-removed')) {
      return;
    }
    const cancelled = await delayedJobs.cancelByRef(recordTies.refOf(data));
    if (cancelled > 0) {
      log.debug('the delayed jobs of a removed record were cancelled', {
        entity: data.entity,
        id: data.id,
        cancelled,
      });
    }
  }

  /** Needs the remove topic of every entity not needed yet. */
  private _follow(): void {
    for (const entity of lookupSources.entities()) {
      const topic = entityNames.eventTopic(entity, 'record-removed');
      if (!this._needs.has(topic)) {
        this._needs.set(
          topic,
          hub.need('entity', topic, (data) => this.handle(topic, data as OutboxEvent['data']), {
            mode: 'shared',
          }),
        );
      }
    }
  }
}
