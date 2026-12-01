Review this change against the job's acceptance criteria. You can read files in the worktree; you cannot edit or run anything.

# Job: {{spec.title}}

## Goal
{{spec.goal}}

## Acceptance criteria
{{spec.acceptance}}

## Changed files
{{changedFiles}}

## Diff against the base commit
```diff
{{diff}}
```

Judge each acceptance criterion from the diff and the files, not from the author's claims. Also flag real defects: bugs, missed edge cases, unrelated changes, leaked secrets or debugging code. Ignore style nits.
