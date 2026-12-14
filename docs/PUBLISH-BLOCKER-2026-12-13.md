# Publish blocker, 2026-12-13

## Symptom
npm is at 1.93.0. main is at 1.101.1. Publish workflow runs #1295-#1299 failed in succession, so eight versions of gate logic never reached npm.

## Cause
scripts/publish-decision.js contains a guard that throws when the release tag's commit differs from current main HEAD and the exact version is not yet on npm. The message reads: 'Tag v<version> already exists at <tagSha>, not <currentSha>, and npm does not have that version yet. Refusing to publish from an ambiguous commit.'

main legitimately advances after a tag is created, so the condition fires on correct input. Tag v1.101.1 is at a4c43e51ee9e28e4f354ae635457b8a1db62ac46.

## Fix required
Accept the publish when the release tag's version equals the package version and npm does not already have that exact version, logging that commit provenance was not verified. Continue to refuse when the tag's version differs from the package version. All other guards unchanged.

## Status
Not fixed. This document records the defect so the next run has the analysis without re-deriving it. File and line numbers to be filled in from the real source, not guessed.