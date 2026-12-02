---
"patchworks": patch
---

Make template updates safer when a patch replaces a tracked directory or submodule, including restoring the working tree after a failed apply. Make the GitHub Action preserve staged submodule pointers and avoid overwriting concurrent edits to the update branch. Cancel `patchworks create` cleanly when interrupted at a prompt.
