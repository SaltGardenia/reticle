### Added

- **`@reticlehq/server` — `reticle verify <url> --expect … --storage-state <file>` now works while a daemon owns the bridge port.** The pair used to be refused because the one-shot verdict graded the tab the daemon already owned, so a check behind a login had no way to run and the storage state would have applied to whoever was signed in there. The daemon now leases a NEW tab, seeds it from the Playwright storage state, and grades the predicate there. Closes [#1714](https://github.com/reticlehq/reticle/issues/1714).
