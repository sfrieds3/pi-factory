# Job: {{spec.title}} — fix run {{run}}

## Goal
{{spec.goal}}

{{#spec.acceptance}}
## Acceptance criteria
{{spec.acceptance}}
{{/spec.acceptance}}

## What failed
The worktree already holds the previous work. Fix these findings without starting over:
{{findings}}

{{#spec.verify}}
## Verification
{{spec.verify}}
{{/spec.verify}}

{{#spec.paths}}
## Scope
Change files only under:
{{spec.paths}}
{{/spec.paths}}

Finish with a short summary of what you changed.
