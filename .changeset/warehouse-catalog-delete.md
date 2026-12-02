---
"thumbgate": minor
---

New warn-only check `warehouse-catalog-delete` in the db-write harness. It flags commands that wipe a whole data warehouse or lake catalog: `DROP DATABASE` / `DROP SCHEMA` (any case, including SQL sent through `aws athena`, `aws redshift-data`, `duckdb` or `psql`), `aws glue delete-*` and `batch-delete-*`, `aws redshift delete-cluster`, `aws redshift-serverless delete-namespace|workgroup`, `aws athena delete-work-group` and `bq rm`. Reads such as `SELECT`, `get-tables` and `describe-clusters` stay quiet. Warn only: the command still runs.
