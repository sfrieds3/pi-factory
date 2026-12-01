# Job: {{spec.title}}

## Goal
{{spec.goal}}

{{#spec.acceptance}}
## Acceptance criteria
{{spec.acceptance}}
{{/spec.acceptance}}

{{#spec.verify}}
## Verification
The factory runs these after you finish; all must exit 0. Run them yourself first.
{{spec.verify}}
{{/spec.verify}}

{{#spec.paths}}
## Scope
Change files only under these paths; changes elsewhere fail the job:
{{spec.paths}}
{{/spec.paths}}

Make the smallest change that meets every acceptance criterion. Finish with a short summary: what you changed, decisions you made, and anything a reviewer should check.
