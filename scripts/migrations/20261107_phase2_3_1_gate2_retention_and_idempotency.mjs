/**
 * scripts/migrations/20261107_phase2_3_1_gate2_retention_and_idempotency.mjs
 * 
 * FillFlow Phase 2.3.1 Gate 2 Fix:
 * 1. Adds immutable "approvalItemIdSnapshot" column to "AiRegenerationOperation".
 * 2. Makes live "approvalItemId" nullable with ON DELETE SET NULL ("approvalItemId").
 * 3. Updates idempotency unique constraint to (companyId, approvalItemIdSnapshot, regenerationKey).
 * 
 * Guarantees:
 * - Atomic and idempotent.
 * - Non-destructive to existing rows.
 * - Verifies constraints via PostgreSQL system catalogs.
 */

import dotenv from 'dotenv';
dotenv.config();
import { Pool } from '@neondatabase/serverless';

function getTargetDbHost() {
  const url = process.env.DATABASE_URL || '';
  try {
    const parsed = new URL(url);
    return parsed.host;
  } catch {
    return 'UNKNOWN';
  }
}

async function runMigration() {
  const host = getTargetDbHost();
  console.log(`[Migration] Target DB Host: ${host}`);

  if (!host.includes('neon.tech') || !host.includes('ep-red-shadow-b342whyc')) {
    throw new Error(`SAFETY HALT: Connection does not target verified staging database (ep-red-shadow-b342whyc). Found: ${host}`);
  }

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    console.log('[Migration] Step 1: Adding approvalItemIdSnapshot column if not exists...');
    await client.query(`
      ALTER TABLE "AiRegenerationOperation"
      ADD COLUMN IF NOT EXISTS "approvalItemIdSnapshot" text;
    `);

    console.log('[Migration] Step 2: Backfilling approvalItemIdSnapshot from approvalItemId...');
    await client.query(`
      UPDATE "AiRegenerationOperation"
      SET "approvalItemIdSnapshot" = "approvalItemId"
      WHERE "approvalItemIdSnapshot" IS NULL;
    `);

    console.log('[Migration] Step 3: Setting approvalItemIdSnapshot NOT NULL...');
    await client.query(`
      ALTER TABLE "AiRegenerationOperation"
      ALTER COLUMN "approvalItemIdSnapshot" SET NOT NULL;
    `);

    console.log('[Migration] Step 4: Making live approvalItemId nullable...');
    await client.query(`
      ALTER TABLE "AiRegenerationOperation"
      ALTER COLUMN "approvalItemId" DROP NOT NULL;
    `);

    console.log('[Migration] Step 5: Updating composite foreign key to ON DELETE SET NULL (approvalItemId)...');
    await client.query(`
      ALTER TABLE "AiRegenerationOperation"
      DROP CONSTRAINT IF EXISTS "AiRegenerationOperation_approvalItemId_companyId_fkey";
    `);

    await client.query(`
      ALTER TABLE "AiRegenerationOperation"
      ADD CONSTRAINT "AiRegenerationOperation_approvalItemId_companyId_fkey"
      FOREIGN KEY ("approvalItemId", "companyId")
      REFERENCES "AiApprovalItem"("id", "companyId")
      ON DELETE SET NULL ("approvalItemId");
    `);

    console.log('[Migration] Step 6: Updating idempotency unique constraint to (companyId, approvalItemIdSnapshot, regenerationKey)...');
    // Drop old constraint variants
    await client.query(`
      ALTER TABLE "AiRegenerationOperation"
      DROP CONSTRAINT IF EXISTS "AiRegenerationOperation_companyId_approvalItemId_regenerationKe",
      DROP CONSTRAINT IF EXISTS "AiRegenerationOperation_companyId_approvalItemId_regenerationKey_key";
    `);

    // Add new unique constraint (truncated to 63 bytes if needed: AiRegenerationOperation_companyId_approvalItemIdSnapshot_rege)
    const newConstraintName = 'AiRegenerationOperation_companyId_approvalItemIdSnapshot_rege';
    const checkUniq = await client.query(`
      SELECT conname FROM pg_constraint
      WHERE conrelid = '"AiRegenerationOperation"'::regclass
        AND conname = $1;
    `, [newConstraintName]);

    if (checkUniq.rows.length === 0) {
      await client.query(`
        ALTER TABLE "AiRegenerationOperation"
        ADD CONSTRAINT "${newConstraintName}"
        UNIQUE ("companyId", "approvalItemIdSnapshot", "regenerationKey");
      `);
    }

    console.log('[Migration] Step 7: Verifying PostgreSQL system catalogs...');
    const catalogCheck = await client.query(`
      SELECT
        c.conname,
        c.contype,
        pg_get_constraintdef(c.oid) as definition
      FROM pg_constraint c
      JOIN pg_class t ON c.conrelid = t.oid
      WHERE t.relname = 'AiRegenerationOperation'
      ORDER BY c.conname;
    `);

    console.log('[Migration] Active Constraints on AiRegenerationOperation:');
    let fkFound = false;
    let uniqFound = false;

    for (const row of catalogCheck.rows) {
      console.log(` - ${row.conname} (${row.contype}): ${row.definition}`);
      if (row.conname === 'AiRegenerationOperation_approvalItemId_companyId_fkey' && row.definition.includes('SET NULL')) {
        fkFound = true;
      }
      if (row.conname === newConstraintName && row.contype === 'u') {
        uniqFound = true;
      }
    }

    if (!fkFound) {
      throw new Error('VERIFICATION FAILED: Foreign key with ON DELETE SET NULL not verified in pg_constraint!');
    }
    if (!uniqFound) {
      throw new Error('VERIFICATION FAILED: Unique constraint on (companyId, approvalItemIdSnapshot, regenerationKey) not verified!');
    }

    await client.query('COMMIT');
    console.log('✅ [Migration] Audit retention & snapshot migration committed successfully.');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('❌ [Migration] Failed:', err);
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

runMigration().catch(() => process.exit(1));

