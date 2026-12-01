# Migration history reconciliation

Production migration metadata was checked on 1 December 2026. No patient data was read or copied.

- Production version 20261201230000 belongs to flow_alignment_late_arrival_equipment. The existing local file with that version is left unchanged.
- Version 20261201230001 was confirmed absent from production. It is a compatibility record so the old cron definitions are not replayed over the live corrected scans.
- Versions 20261202090000 (audit_slim_and_case_purge) and 20261202100000 (stage_vs_task_substeps) already exist in production with comment-only history entries. Their missing local files are restored from those recorded comments exactly; the purge is not replayed.
- The approved Stage vs Task definitions are copied into the new forward migration 20261202100001_stage_vs_task_forward_repair.sql.
- New arrival-field dependencies let fresh databases compile the existing scan functions. Existing timestamp values and workspace settings remain intact.

Published migration files stay unchanged. Future corrections belong in new forward migrations.

The existing production case_step_of(uuid) returns JSONB, while the old local migration returns rows. The forward repair preserves the installed return type with an adapter and moves typed calculations to case_step_fields(uuid). The JSONB response keeps its step, holder and user keys. The compatibility test covers production JSONB and repeat application; the existing stage workflow covers the historical row adapter. No function is dropped.
