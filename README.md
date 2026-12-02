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

# @leyyo/delayed-mono

Delayed jobs of the Leyyo platform: one-off jobs that run at a time, wait in a store the application attaches (the system records of any entity store), and can be tied to records

Workspaces (each versions on its own):

- `workspaces/base`: `@leyyo/delayed`, the base package (`x-be-component`).
- `workspaces/testing`: `@leyyo/delayed-testing`, the shared store tests on Vitest, a dev dependency
  of tests only (`x-be-component`).
- `workspaces/records`: `@leyyo/delayed-records`, the store on the system records of
  `@leyyo/entity-records`, on any entity store (`x-be-component`). It replaced `@leyyo/delayed-sql`
  and `@leyyo/delayed-document` (2026-12-02); its README says how the jobs of 0.x move.
- `workspaces/entity`: `@leyyo/delayed-entity`, jobs tied to records of `@leyyo/entity` (`x-be-component`).

## Commands

- `npm run check`: types, lint, format, unused code (knip) and tests; it must pass before a commit.
- `npm run fix`: formats and fixes what lint can.
- `leyyo commit "<message>"`, `leyyo publish`: the global leyyo CLI (`npm i -g @leyyo/cli-runner`).
- `leyyo generate <kind> <Name>` (`leyyo g`): new files of the leyyo kinds; `leyyo generate help`.
