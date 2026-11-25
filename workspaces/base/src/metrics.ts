import { metricFactory, testResets, type MetricCounter, type MetricHistogram } from '@leyyo/core';
import type { DelayedJobOutcome } from './delayed-job-outcome.ts';

/**
 * The Prometheus metrics of delayed jobs, created through `metricFactory` of `@leyyo/core` at their
 * first use. Nothing is measured until the application plugs a metrics package into the core.
 */
export interface DelayedMetrics {
  /** Counts a try that ended, by its outcome. */
  finished(job: string, outcome: DelayedJobOutcome): void;
  /** Measures how late a try started: now minus its `runAt`, in seconds. */
  started(job: string, lagSeconds: number): void;
  /** Only for tests: forgets the metrics; they are created again at their first use. */
  $testReset(): void;
}

/** The metrics, once created. */
interface DelayedMetricSet {
  readonly jobs: MetricCounter;
  readonly lag: MetricHistogram;
}

class DelayedMetricsImpl implements DelayedMetrics {
  private _metrics: DelayedMetricSet | undefined;

  finished(job: string, outcome: DelayedJobOutcome): void {
    this._create().jobs.inc({ job, outcome });
  }

  started(job: string, lagSeconds: number): void {
    this._create().lag.observe({ job }, Math.max(0, lagSeconds));
  }

  $testReset(): void {
    this._metrics = undefined;
  }

  /** Creates the metrics in `metricFactory` once. */
  private _create(): DelayedMetricSet {
    this._metrics ??= {
      jobs: metricFactory.createCounter({
        name: 'delayed_jobs_total',
        help: 'Tries of delayed jobs, by how they ended',
        labelNames: ['job', 'outcome'],
      }),
      lag: metricFactory.createHistogram({
        name: 'delayed_jobs_lag_seconds',
        help: 'How late a try of a delayed job started after its time',
        labelNames: ['job'],
      }),
    };
    return this._metrics;
  }
}

/** The metrics of delayed jobs. */
export const delayedMetrics: DelayedMetrics = new DelayedMetricsImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.delayed.metrics', () => {
  delayedMetrics.$testReset();
});
