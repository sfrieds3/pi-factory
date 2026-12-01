---
name: factory-commits
description: How to commit work inside a factory job worktree. Use before making a commit in a factory job.
---

# Committing in a factory job

The factory commits whatever you leave in the worktree after each step, so committing is optional.

If you do commit, use Conventional Commits (`fix(scope): ...`, `feat(scope): ...`) and describe the change, not the job. Never amend or rewrite commits that were already there when you started, and never push.
