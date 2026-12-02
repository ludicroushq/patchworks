# patchworks

## 0.1.5

### Patch Changes

- c871054: Make template updates safer when a patch replaces a tracked directory or submodule, including restoring the working tree after a failed apply. Make the GitHub Action preserve staged submodule pointers and avoid overwriting concurrent edits to the update branch. Cancel `patchworks create` cleanly when interrupted at a prompt.

## 0.1.4

### Patch Changes

- 4621e1c: Modernize Patchworks with safer repository creation and deterministic, transactional template updates. Add structured conflict artifacts, stronger path and configuration validation, hardened GitHub Action automation, and comprehensive integration coverage.

## 0.1.3

### Patch Changes

- 9da2eed: Prevent `patchworks create` from failing when the shell environment contains git editor, pager, askpass, or config injection variables blocked by newer simple-git releases.

## 0.1.2

### Patch Changes

- 0495df3: fix bug with new files

## 0.1.1

### Patch Changes

- f9eeb77: fix issue when file doesnt exist

## 0.1.0

### Minor Changes

- c89fc96: add automatic prs

### Patch Changes

- 2b1a1be: add newline

## 0.0.3

### Patch Changes

- 07d52b1: fix commit bug

## 0.0.2

### Patch Changes

- d09bcc4: stop updating git settings

## 0.0.1

### Patch Changes

- a7cce79: initial poc
