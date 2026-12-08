/**
 * 20261107_phase2_3_1_gate2_regeneration_operation.mjs
 * 
 * FillFlow Phase 2.3.1 - Gate 2 Migration
 * 
 * Creates the relational AiRegenerationOperation model with:
 * - Tenant-safe composite foreign key referencing AiApprovalItem(id, companyId)
 * - Composite unique constraint on (companyId, approvalItemId, regenerationKey)
 * - Composite unique constraint on (id, companyId)
 * - BigInt leaseGeneration for fencing
 * - Indexes on (companyId, status), (approvalItemId, status), (leaseExpiresAt)
 * 
 * Safety invariants:
 * - 100% additive
 * - Zero drops, zero table recreations
 * - Transaction-wrapped DDL
 * - Exact PostgreSQL catalog verification
 * - Zero data loss on existing AiApprovalItem records
 */

import { Pool, neonConfig } from '@neondatabase/serverless';
import ws from 'ws';
import { config } from 'dotenv';
import path from 'path';

config({ path: path.resolve(process.cwd(), '.env') });

neonConfig.webSocketConstructor = ws;

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('DATABASE_URL is not defined in environment');
}

// Redact credentials for logging
const sanitizedHost = connectionString.match(/@([^/:]+)/)?.[1] || 'unknown-host';
const dbName = connectionString.split('/').pop()?.split('?')[0] || 'unknown-db';

console.log('====================================================');
console.log('FillFlow Phase 2.3.1 — Gate 2 Staging Migration');
console.log(`Target Database Host: ${sanitizedHost}`);
console.log(`Target Database Name: ${dbName}`);
console.log('====================================================\n');

const pool = new Pool({ connectionString });

async function run() {
  const client = await pool.connect();
  try {
    // 1. Verify database version and identity
    const { rows: versionRows } = await client.query('SELECT version(), current_database(), current_user');
    console.log('Connected to PostgreSQL:', versionRows[0].version.split(',')[0]);
    console.log(`Database: ${versionRows[0].current_database} | User: ${versionRows[0].current_user}`);

    // 2. Pre-migration check: Verify AiApprovalItem row count
    const { rows: approvalCountRows } = await client.query('SELECT count(*)::int as count FROM "AiApprovalItem"');
    const approvalCountBefore = approvalCountRows[0].count;
    console.log(`Pre-migration AiApprovalItem row count: ${approvalCountBefore}`);

    // Verify parent table AiApprovalItem has the required composite unique key
    const { rows: parentKeyCheck } = await client.query(`
      SELECT conname, contype
      FROM pg_constraint c
      JOIN pg_class cl ON cl.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = cl.relnamespace
      WHERE n.nspname = 'public'
        AND cl.relname = 'AiApprovalItem'
        AND c.conname = 'AiApprovalItem_id_companyId_key'
        AND c.contype = 'u';
    `);
    if (parentKeyCheck.length === 0) {
      throw new Error('Prerequisite check failed: AiApprovalItem_id_companyId_key does not exist on AiApprovalItem');
    }
    console.log('✅ Prerequisite verified: AiApprovalItem has composite unique key (id, companyId).');

    // 3. Execute additive DDL in a transaction
    console.log('\nExecuting additive DDL in transaction...');
    await client.query('BEGIN');

    // 3a. Create table AiRegenerationOperation
    await client.query(`
      CREATE TABLE IF NOT EXISTS "AiRegenerationOperation" (
        "id"              TEXT NOT NULL DEFAULT gen_random_uuid()::text,
        "companyId"       TEXT NOT NULL,
        "approvalItemId"  TEXT NOT NULL,
        "regenerationKey" TEXT NOT NULL,
        "requestHash"     TEXT NOT NULL,
        "status"          TEXT NOT NULL DEFAULT 'PENDING',
        "leaseExpiresAt"  TIMESTAMP(3),
        "leaseGeneration" BIGINT NOT NULL DEFAULT 0,
        "ownerToken"      TEXT,
        "baseDraftHash"   TEXT NOT NULL,
        "resultDraftHash" TEXT,
        "resultDraftText" TEXT,
        "attemptCount"    INTEGER NOT NULL DEFAULT 0,
        "errorClass"      TEXT,
        "errorMessage"    TEXT,
        "startedAt"       TIMESTAMP(3),
        "completedAt"     TIMESTAMP(3),
        "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "AiRegenerationOperation_pkey" PRIMARY KEY ("id")
      );
    `);
    console.log('  ✅ Table "AiRegenerationOperation" created or verified.');

    // 3b. Foreign key to Company
    await client.query(`
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint c
          JOIN pg_class cl ON cl.oid = c.conrelid
          JOIN pg_namespace n ON n.oid = cl.relnamespace
          WHERE n.nspname = 'public'
            AND cl.relname = 'AiRegenerationOperation'
            AND c.conname = 'AiRegenerationOperation_companyId_fkey'
        ) THEN
          ALTER TABLE "AiRegenerationOperation"
            ADD CONSTRAINT "AiRegenerationOperation_companyId_fkey"
            FOREIGN KEY ("companyId") REFERENCES "Company"("id")
            ON DELETE CASCADE ON UPDATE CASCADE;
        END IF;
      END $$;
    `);

    // 3c. Tenant-safe composite foreign key referencing AiApprovalItem(id, companyId)
    await client.query(`
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint c
          JOIN pg_class cl ON cl.oid = c.conrelid
          JOIN pg_namespace n ON n.oid = cl.relnamespace
          WHERE n.nspname = 'public'
            AND cl.relname = 'AiRegenerationOperation'
            AND c.conname = 'AiRegenerationOperation_approvalItemId_companyId_fkey'
        ) THEN
          ALTER TABLE "AiRegenerationOperation"
            ADD CONSTRAINT "AiRegenerationOperation_approvalItemId_companyId_fkey"
            FOREIGN KEY ("approvalItemId", "companyId")
            REFERENCES "AiApprovalItem"("id", "companyId")
            ON DELETE CASCADE ON UPDATE CASCADE;
        END IF;
      END $$;
    `);

    // 3d. Unique constraint on (companyId, approvalItemId, regenerationKey)
    await client.query(`
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint c
          JOIN pg_class cl ON cl.oid = c.conrelid
          JOIN pg_namespace n ON n.oid = cl.relnamespace
          WHERE n.nspname = 'public'
            AND cl.relname = 'AiRegenerationOperation'
            AND c.conname = 'AiRegenerationOperation_companyId_approvalItemId_regenerationKey_key'
        ) THEN
          ALTER TABLE "AiRegenerationOperation"
            ADD CONSTRAINT "AiRegenerationOperation_companyId_approvalItemId_regenerationKey_key"
            UNIQUE ("companyId", "approvalItemId", "regenerationKey");
        END IF;
      END $$;
    `);

    // 3e. Unique constraint on (id, companyId)
    await client.query(`
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint c
          JOIN pg_class cl ON cl.oid = c.conrelid
          JOIN pg_namespace n ON n.oid = cl.relnamespace
          WHERE n.nspname = 'public'
            AND cl.relname = 'AiRegenerationOperation'
            AND c.conname = 'AiRegenerationOperation_id_companyId_key'
        ) THEN
          ALTER TABLE "AiRegenerationOperation"
            ADD CONSTRAINT "AiRegenerationOperation_id_companyId_key"
            UNIQUE ("id", "companyId");
        END IF;
      END $$;
    `);

    // 3f. Indexes
    await client.query(`
      CREATE INDEX IF NOT EXISTS "AiRegenerationOperation_companyId_status_idx"
        ON "AiRegenerationOperation"("companyId", "status");
      CREATE INDEX IF NOT EXISTS "AiRegenerationOperation_approvalItemId_status_idx"
        ON "AiRegenerationOperation"("approvalItemId", "status");
      CREATE INDEX IF NOT EXISTS "AiRegenerationOperation_leaseExpiresAt_idx"
        ON "AiRegenerationOperation"("leaseExpiresAt");
    `);

    await client.query('COMMIT');
    console.log('✅ Transaction committed successfully.');

    // 4. Exact catalog verification using pg_constraint, pg_class, pg_namespace, pg_attribute, and conkey
    console.log('\nVerifying exact constraint definitions in PostgreSQL catalogs...');

    const getConstraintInfo = async (conname) => {
      const { rows } = await client.query(`
        SELECT
          c.conname,
          n.nspname AS schema_name,
          cl.relname AS table_name,
          c.contype,
          ARRAY(
            SELECT a.attname::text
            FROM unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord)
            JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum
            ORDER BY u.ord
          ) AS column_names
        FROM pg_constraint c
        JOIN pg_class cl ON cl.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = cl.relnamespace
        WHERE c.conname = $1 OR c.conname = SUBSTRING($1 FROM 1 FOR 63);
      `, [conname]);
      return rows;
    };

    const parseColumns = (raw) => {
      if (Array.isArray(raw)) return raw;
      if (typeof raw === 'string') {
        return raw.replace(/^\{|\}$/g, '').split(',').map(s => s.trim().replace(/^"|"$/g, ''));
      }
      return [];
    };

    // Verify idempotency constraint
    const idempRows = await getConstraintInfo('AiRegenerationOperation_companyId_approvalItemId_regenerationKey_key');
    if (idempRows.length === 0) {
      throw new Error('Verification failed: Idempotency unique constraint not found');
    }
    const idempCon = idempRows[0];
    const idempCols = parseColumns(idempCon.column_names);
    if (
      idempCon.schema_name !== 'public' ||
      idempCon.table_name !== 'AiRegenerationOperation' ||
      idempCon.contype !== 'u' ||
      idempCols.length !== 3 ||
      idempCols[0] !== 'companyId' ||
      idempCols[1] !== 'approvalItemId' ||
      idempCols[2] !== 'regenerationKey'
    ) {
      throw new Error(`Verification failed for idempotency constraint: ${JSON.stringify(idempCon)}`);
    }
    console.log('✅ Verified Idempotency Key Constraint:', {
      conname: idempCon.conname,
      schema: idempCon.schema_name,
      table: idempCon.table_name,
      columns: idempCols,
    });

    // Verify tenant composite key
    const tenantRows = await getConstraintInfo('AiRegenerationOperation_id_companyId_key');
    if (tenantRows.length === 0) {
      throw new Error('Verification failed: Tenant unique constraint not found');
    }
    const tenantCon = tenantRows[0];
    const tenantCols = parseColumns(tenantCon.column_names);
    if (
      tenantCon.schema_name !== 'public' ||
      tenantCon.table_name !== 'AiRegenerationOperation' ||
      tenantCon.contype !== 'u' ||
      tenantCols.length !== 2 ||
      tenantCols[0] !== 'id' ||
      tenantCols[1] !== 'companyId'
    ) {
      throw new Error(`Verification failed for tenant constraint: ${JSON.stringify(tenantCon)}`);
    }
    console.log('✅ Verified Tenant Composite Key Constraint:', {
      conname: tenantCon.conname,
      schema: tenantCon.schema_name,
      table: tenantCon.table_name,
      columns: tenantCols,
    });

    // Verify composite foreign key to AiApprovalItem
    const { rows: fkRows } = await client.query(`
      SELECT
        c.conname,
        n.nspname AS schema_name,
        cl.relname AS table_name,
        c.contype,
        confrelid::regclass::text AS target_table
      FROM pg_constraint c
      JOIN pg_class cl ON cl.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = cl.relnamespace
      WHERE c.conname = 'AiRegenerationOperation_approvalItemId_companyId_fkey';
    `);
    if (fkRows.length === 0 || fkRows[0].contype !== 'f' || !fkRows[0].target_table.includes('AiApprovalItem')) {
      throw new Error(`Verification failed for composite foreign key: ${JSON.stringify(fkRows)}`);
    }
    console.log('✅ Verified Composite Foreign Key to AiApprovalItem:', {
      conname: fkRows[0].conname,
      sourceTable: fkRows[0].table_name,
      targetTable: fkRows[0].target_table,
    });

    // 5. Post-migration check: Verify existing data intact
    const { rows: approvalCountAfterRows } = await client.query('SELECT count(*)::int as count FROM "AiApprovalItem"');
    const approvalCountAfter = approvalCountAfterRows[0].count;
    if (approvalCountBefore !== approvalCountAfter) {
      throw new Error(`Data corruption detected! AiApprovalItem count before (${approvalCountBefore}) != after (${approvalCountAfter})`);
    }
    console.log(`\n✅ Data integrity verified: AiApprovalItem row count remains ${approvalCountAfter} (0 lost).`);

    const { rows: opCountRows } = await client.query('SELECT count(*)::int as count FROM "AiRegenerationOperation"');
    console.log(`Initial AiRegenerationOperation row count: ${opCountRows[0].count}`);

    console.log('\n🎉 GATE 2 MIGRATION COMPLETE AND VERIFIED.');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

run().catch((err) => {
  console.error('❌ Migration failed:', err);
  pool.end();
  process.exit(1);
});

