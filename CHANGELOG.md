# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.0] - 2026-12-14

### Added

- **`textBlock` built-in effect.** It manages one text block inside a shared file and reverts it byte for byte. The effect owns only the bytes it inserted, including its whole end-marker line. Markers are whole lines and a block is adopted once. A file the installer created is removed when only installer bytes remain. The effect keeps its original ownership across marker and id migrations, validates the whole plan before it mutates anything, and refuses what it cannot revert exactly.
- **Canonical locks and atomic transaction persistence**, with journal v2 (stable effect ids and a retry when the effect is already in the desired state).
- **No-follow path safety for every installer mutation**, with portable backends for macOS, Linux and Windows (Windows uses a no-reparse backend, without a fake `O_NOFOLLOW`).

### Fixed

- **Locks: a live lock is never stolen.** Stale-lock thieves are serialized with claims published by link, and orphaned claims are swept. A lock is created complete through a link, so no temp file leaks. Partial JSON reads no longer count as a stale lock.
- **Locks: lock-root pruning stays inside `.minimalist-installer`**, retries on an `ENOENT` race and prunes the empty default root after release.
- **Durable per-effect journal flush.**

## [0.1.0] - 2026-06-22

- First published version.

[Unreleased]: https://github.com/henryavila/minimalist-installer/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/henryavila/minimalist-installer/releases/tag/v0.2.0
