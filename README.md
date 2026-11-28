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

Delayed jobs of the Leyyo platform: one-off jobs that run at a time, wait in a store the application attaches, and can be tied to records

Workspaces (each versions on its own):

- `workspaces/base`: `@leyyo/delayed`, the base package (`x-be-component`).
- `workspaces/testing`: `@leyyo/delayed-testing`, the shared store tests on Vitest, a dev dependency
  of tests only (`x-be-component`).
- `workspaces/sql`: `@leyyo/delayed-sql`, the store on a SQL connection of `@leyyo/sql` (`x-be-component`).
- `workspaces/document`: `@leyyo/delayed-document`, the store on a store of `@leyyo/document` (`x-be-component`).
- `workspaces/entity`: `@leyyo/delayed-entity`, jobs tied to records of `@leyyo/entity` (`x-be-component`).

## Commands

- `npm run check`: types, lint, format, unused code (knip) and tests; it must pass before a commit.
- `npm run fix`: formats and fixes what lint can.
- `leyyo commit "<message>"`, `leyyo publish`: the global leyyo CLI (`npm i -g @leyyo/cli-runner`).
- `leyyo generate <kind> <Name>` (`leyyo g`): new files of the leyyo kinds; `leyyo generate help`.
