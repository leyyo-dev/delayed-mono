import {
  catalog,
  compileHandler,
  container as globalContainer,
  DeveloperError,
  nameOf,
  registry,
  Timeout,
  type AnyClass,
  type Container,
  type HandlerPlan,
} from '@leyyo/core';
import { BaseDelayedJob, delayedJobDef, type DelayedJobOptions } from './job.ts';

/** A job class the engine knows, compiled once. */
export interface KnownJob {
  readonly id: string;
  readonly cls: AnyClass;
  readonly options: DelayedJobOptions;
  readonly run: HandlerPlan;
  readonly check: HandlerPlan;
  /** The `@Timeout` of its `run`, else of the class; `undefined` without one. */
  readonly timeoutMs: number | undefined;
}

/** The job classes the engine knows, by their FQN. */
export interface JobCatalog {
  /**
   * The job class, compiled the first time.
   * @throws {DeveloperError} `leyyo.delayed.not-a-job`, `leyyo.delayed.duplicate-job`.
   */
  know(cls: AnyClass): KnownJob;
  /**
   * A job by its FQN: compiled already, or found among the `@DelayedJob` classes of the container
   * the runner started with (`use`; the global one before), never of the whole process.
   */
  findByName(id: string): KnownJob | undefined;
  /**
   * A job whose class is not loaded yet, by its FQN: the unit that lists it (`defineUnit`, a
   * `lazyEntry`; `catalog` of `@leyyo/core`) is loaded into the runner's container. `undefined`
   * when no unit lists it.
   * @throws {unknown} the errors of the unit's load, `leyyo.delayed.not-a-job`,
   * `leyyo.delayed.duplicate-job`.
   */
  load(id: string): Promise<KnownJob | undefined>;
  /** Whether a job class of the FQN is loaded in the process, of whatever container. */
  isLoaded(id: string): boolean;
  /** The container whose job classes `findByName` looks among; the runner's start sets it. */
  use(container: Container): void;
  /** The FQNs of the compiled jobs. */
  readonly ids: readonly string[];
  /** Forgets the compiled jobs and the container. */
  clear(): void;
}

class JobCatalogImpl implements JobCatalog {
  private readonly _jobs = new Map<string, KnownJob>();
  private _container: Container | undefined;

  get ids(): readonly string[] {
    return [...this._jobs.keys()];
  }

  clear(): void {
    this._jobs.clear();
    this._container = undefined;
  }

  use(container: Container): void {
    this._container = container;
  }

  know(cls: AnyClass): KnownJob {
    const id = nameOf(cls);
    const known = this._jobs.get(id);
    if (known !== undefined) {
      if (known.cls !== cls) {
        throw new DeveloperError(
          'leyyo.delayed.duplicate-job',
          `Two delayed jobs are known as ${id}; give one of them an @Fqn`,
          {
            job: id,
            hint: "A delayed job is stored under its class's FQN, so two classes cannot share one.",
            fix: "Give one of the classes its own FQN with @Fqn('<another fqn>') above @DelayedJob(...), or rename it.",
          },
        );
      }
      return known;
    }
    if (!registry.has(cls, delayedJobDef) || !(cls.prototype instanceof BaseDelayedJob)) {
      throw new DeveloperError(
        'leyyo.delayed.not-a-job',
        `${cls.name} is not a delayed job; it needs @DelayedJob() and to extend BaseDelayedJob`,
        {
          target: cls.name,
          hint: 'Only a class of @DelayedJob that extends BaseDelayedJob can be scheduled; the runner calls its run(ctx).',
          fix: `@DelayedJob()\nclass ${cls.name} extends BaseDelayedJob<Data> {\n  override async run(ctx: DelayedJobContext<Data>) { ... }\n}`,
        },
      );
    }
    const [host] = registry.decoratorsOf(cls, { def: delayedJobDef });
    const compiled: KnownJob = {
      id,
      cls,
      options: (host?.options as DelayedJobOptions | undefined) ?? {},
      run: compileHandler(cls, 'run'),
      check: compileHandler(cls, 'findSkipReason'),
      timeoutMs: this._timeoutOf(cls),
    };
    this._jobs.set(id, compiled);
    return compiled;
  }

  /** The nearest `@Timeout` of the job's work: on `run`, else on the class. */
  private _timeoutOf(cls: AnyClass): number | undefined {
    const uses = registry.decoratorsOf(cls, { def: Timeout });
    const use = uses.find((e) => e.member === 'run') ?? uses.find((e) => e.member === undefined);
    return use?.options as number | undefined;
  }

  findByName(id: string): KnownJob | undefined {
    const known = this._jobs.get(id);
    if (known !== undefined) {
      return known;
    }
    const cls = (this._container ?? globalContainer)
      .classesBy(delayedJobDef)
      .find((i) => nameOf(i) === id);
    return cls === undefined ? undefined : this.know(cls);
  }

  async load(id: string): Promise<KnownJob | undefined> {
    const unit = catalog.unitOf(id);
    if (unit === undefined) {
      return undefined;
    }
    await unit.load({ container: this._container ?? globalContainer });
    return this.findByName(id);
  }

  isLoaded(id: string): boolean {
    return registry.classesBy(delayedJobDef).some((i) => nameOf(i) === id);
  }
}

/** The job classes of the process; not exported from the package. */
export const jobCatalog: JobCatalog = new JobCatalogImpl();
