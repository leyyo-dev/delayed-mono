# Limits

- A `schedule` without a `key` is never deduplicated: a caller that runs it again (a retry after a lost answer, a redelivered message) adds a second job, so give work that must exist once a `key` (delayed-t23).
