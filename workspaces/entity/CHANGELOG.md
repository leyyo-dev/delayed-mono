# Changelog

## 0.1.21 (2026-12-28)

JobChangeOutcome names the outcome of a job change (common-2286); leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 0.1.20 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 0.1.19 (2026-12-25)

delayed: a delayed message is neither lost nor sent twice on a failure

## 0.1.18 (2026-12-23)

no recovery: a soft-deleted record's jobs end with its purge

## 0.1.17 (2026-12-23)

declare the lifecycle events this package reads (prd.11)

## 0.1.16 (2026-12-15)

Job isolation from entityContext.isolationValues(); test on EntityOutbox (entity-713)

## 0.1.15 (2026-12-15)

RecordRemovedCanceller: the example on EntityOutbox

## 0.1.14 (2026-12-11)

delayed-entity README: the canceller goes to EntityOutbox, not OutboxRelay

## 0.1.13 (2026-12-11)

delayed: stores on the store convention

## 0.1.12 (2026-12-07)

Move to @leyyo/record: record stores, drivers and RecordStoreHost replace the entity store names

## 0.1.11 (2026-12-07)

Start delayed jobs only after the lifecycle start completes
