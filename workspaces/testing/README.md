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

   ░██                        ░██   ░██
   ░██                        ░██
░████████░███████  ░███████░████████░██░████████  ░████████
   ░██  ░██    ░██░██         ░██   ░██░██    ░██░██    ░██
   ░██  ░█████████ ░███████   ░██   ░██░██    ░██░██    ░██
   ░██  ░██              ░██  ░██   ░██░██    ░██░██   ░███
    ░████░███████  ░███████    ░████░██░██    ░██ ░█████░██
                                                        ░██
                                                  ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 delayed
🟩 testing
🟩 stable
🟩 node-only

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

Runtime: Node.js only (test tooling).

# @leyyo/delayed-testing

The shared tests of the stores of delayed jobs, on Vitest: every store built on `@leyyo/delayed`
runs them from its own test file, so all of them keep the same behaviour.

```bash
npm install --save-dev vitest @leyyo/delayed-testing
```

```ts
import { delayedStoreSuite } from '@leyyo/delayed-testing';

delayedStoreSuite('records', () => openedStore());
```

It is a test package: a dev dependency of tests only, never a dependency of production code, so
an application installed with `npm ci --omit=dev` carries neither it nor Vitest. The fakes that
need no Vitest (memory drivers and helpers) stay in `@leyyo/delayed/testing`.

## Exports

- `delayedStoreSuite`: the tests every store of delayed jobs passes; the factory gives an empty, opened store for every test.
