# Troubleshooting and recovery

These risks were identified during code review. They are not all reproduced on live campaigns.

- **Legacy IndexedDB imports:** preserving IDs over an existing story can remove rival preparation before a later child insert fails. Import as a fresh copy, not in place. Keep a full database and asset backup.
- **Memory recovery:** a synchronous state update without an extraction job can look like a missing update. Reprocessing may replace the original receipt. Inspect the saved result before retrying.
- **Restart recovery:** an expired worker lease or delayed job can leave an extraction waiting or its status stale. Inspect the job itself rather than relying only on narration status.
- **Pending-state warnings:** newer narrations can displace unresolved failures from the warning window. Missing Classifier configuration and failed synchronous repair may leave no retry job. Check configuration and saved state; do not replay a committed turn.
- **Chapter summaries:** edits that preserve entry IDs may result in a rebuilt summary retaining outdated facts. Compare the text, not only the freshness indicator.
- **Experimental inline memory:** roll continuations can expose an internal footer in narration. Leave inline memory disabled.
- **Accounting:** successful fallback after a parsing or provider failure may lack a separate final success record.

Portable backups and checkpoints may be unavailable for stories with private delivery history, including closed agreements. This is an intentional guard against incomplete restoration; preserve the full database and associated assets.
