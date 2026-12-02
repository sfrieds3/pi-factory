# Repair {{spec.title}}

Repair the failed check in the existing worktree without restarting the job. Reproduce the failure if the summary is incomplete. Make the smallest fix that preserves the acceptance criteria. Do not skip checks or weaken the factory's push guard.

## Goal
{{spec.goal}}

## Acceptance criteria
{{spec.acceptance}}

## Check failure
{{findings}}

## Verification (followed by `pnpm check`)
{{spec.verify}}

{{#spec.paths}}
## Allowed paths
Change files only under:
{{spec.paths}}
{{/spec.paths}}
