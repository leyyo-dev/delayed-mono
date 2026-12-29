<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
       ░██          ░██                                    ░██
       ░██          ░██                                    ░██
 ░████████ ░███████ ░██ ░██████ ░██    ░██ ░███████  ░████████
░██    ░██░██    ░██░██      ░██░██    ░██░██    ░██░██    ░██
░██    ░██░█████████░██ ░███████░██    ░██░█████████░██    ░██
░██   ░███░██       ░██░██   ░██░██   ░███░██       ░██   ░███
 ░█████░██ ░███████ ░██ ░█████░██░█████░██ ░███████  ░█████░██
                                       ░██
                                 ░███████

░█████████████  ░███████ ░████████  ░███████
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██ ░███████ ░██    ░██ ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

_Persistent one-off jobs scheduled to run at a specified time._

# @leyyo/delayed-mono

Delayed jobs of the Leyyo platform: one-off jobs that run at a time, wait in a store the application attaches (the system records of any record store), and can be tied to records

Workspaces (each versions on its own):

| Workspace                                                                         | Package                                                                          | What it is                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [base](https://github.com/leyyo-dev/delayed-mono/tree/main/workspaces/base)       | [`@leyyo/delayed`](https://www.npmjs.com/package/@leyyo/delayed)                 | the base package (`x-be-component`).                                                                                                                                                                               |
| [testing](https://github.com/leyyo-dev/delayed-mono/tree/main/workspaces/testing) | [`@leyyo/delayed-testing`](https://www.npmjs.com/package/@leyyo/delayed-testing) | the shared store tests on Vitest, a dev dependency of tests only (`x-be-component`).                                                                                                                               |
| [records](https://github.com/leyyo-dev/delayed-mono/tree/main/workspaces/records) | [`@leyyo/delayed-records`](https://www.npmjs.com/package/@leyyo/delayed-records) | the store on the system records of `@leyyo/record`, on any record store (`x-be-component`). It replaced `@leyyo/delayed-sql` and `@leyyo/delayed-document` (2026-12-02); its README says how the jobs of 0.x move. |
| [entity](https://github.com/leyyo-dev/delayed-mono/tree/main/workspaces/entity)   | [`@leyyo/delayed-entity`](https://www.npmjs.com/package/@leyyo/delayed-entity)   | jobs tied to records of `@leyyo/entity` (`x-be-component`).                                                                                                                                                        |

## Commands

- `npm run check`: types, lint, format, unused code (knip) and tests; it must pass before a commit.
- `npm run fix`: formats and fixes what lint can.
- `leyyo commit "<message>"`, `leyyo publish`: the global leyyo CLI (`npm i -g @leyyo/cli-runner`).
- `leyyo generate <kind> <Name>` (`leyyo g`): new files of the leyyo kinds; `leyyo generate help`.
