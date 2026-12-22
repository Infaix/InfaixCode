---
name: database-development
description: Use when designing database schemas, writing migrations, optimising SQL queries or indexes, or working with ORMs such as Prisma, SQLAlchemy or TypeORM.
---

# Database Development

## When to use

- New tables or columns, schema changes, data migrations.
- Slow queries, missing indexes, N+1 problems.

## Procedure

1. Identify the database engine, ORM and migration tool already in use. Never hand-edit applied migrations.
2. Schema design: model the access patterns first, then normalise to remove update anomalies; denormalise only for a measured read need. Use proper types, NOT NULL by default, foreign keys and unique constraints for invariants.
3. Migrations must be reversible or explicitly marked irreversible, and safe on a live table:
   - add nullable column, backfill in batches, then add the constraint;
   - create indexes concurrently where the engine supports it;
   - never rename or drop in the same deploy that stops using the column.
4. Queries: parameterise everything. Select only needed columns. Batch or join instead of per-row queries.
5. Performance: run `EXPLAIN` (or `EXPLAIN ANALYZE` on a non-production copy). Add indexes that match filter and sort columns in order; check selectivity; remove unused indexes.
6. Transactions: keep them short; pick the isolation level deliberately; handle serialisation and deadlock retries.

## Validation

- Migration applies and rolls back cleanly on a fresh database.
- Query plans for changed queries use the intended indexes.
- Tests cover constraints (duplicate, null, foreign key violations).
