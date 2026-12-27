const fs = require('node:fs/promises');
const path = require('node:path');
const { Pool } = require('pg');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required to apply the extraction claim hot-path migration.');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  try {
    const sql = await fs.readFile(path.join(__dirname, 'extraction_claim_hot_path.sql'), 'utf8');
    await pool.query(sql);
    console.log('Extraction claim hot-path migration applied successfully.');
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
