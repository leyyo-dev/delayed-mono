# Changelog

## 0.1.35 (2026-12-28)

JobChangeOutcome names the outcome of a job change (common-2286); leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 0.1.34 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 0.1.33 (2026-12-26)

delayed: a try ends after jobTimeoutMs, 15 minutes by default, with its signal and its outgoing calls (delayed-t159 to delayed-t161)

## 0.1.32 (2026-12-25)

delayed: a delayed message is neither lost nor sent twice on a failure

## 0.1.31 (2026-12-24)

delayed: a job whose class is loaded late runs or is parked with its reason; the runner starts again after a failed late start (record-39)

## 0.1.30 (2026-12-24)

a runner started late states its drain budget; a call made while a late run store opens waits for it (record-39)

## 0.1.29 (2026-12-24)

a store attached after the start is opened as it is attached (record-39)

## 0.1.28 (2026-12-23)

the memory reason: a blank option no longer hides the variable, and the first use checks a store that no start checked (prd.12)

## 0.1.27 (2026-12-14)

Know the delayed jobs of the application's container, not of the whole process (delayed-78)

## 0.1.26 (2026-12-14)

Start the delayed runner in @OnServe, after the checks of the start (common-1774)

## 0.1.25 (2026-12-11)

delayed: jobs run in the delayed call kind, apart from a broker's event (common-1760)

## 0.1.24 (2026-12-11)

memory refusal: the fix leads with the one-line reason for a single-pod application, the shared store second (common-1872)

## 0.1.23 (2026-12-11)

delayed: stores on the store convention

## 0.1.22 (2026-12-10)

delayed: stop within the lifecycle budget; abort with ServiceUnavailableError

## 0.1.21 (2026-12-10)

Delayed: bounded renewals and drain, partial claims restored, a job counted as started only when run

## 0.1.20 (2026-12-07)

Move to @leyyo/record: record stores, drivers and RecordStoreHost replace the entity store names

## 0.1.19 (2026-12-07)

Start delayed jobs only after the lifecycle start completes

## 0.1.18 (2026-12-03)

README: the scheduled entry starts with lifecycle.startOnce
