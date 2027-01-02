import { AppDataSource } from './data-source';

async function runMigrations(): Promise<void> {
  await AppDataSource.initialize();
  try {
    const executed = await AppDataSource.runMigrations();
    console.log(`Executed ${executed.length} migration(s).`);
    for (const m of executed) {
      console.log(`  - ${m.name}`);
    }
  } finally {
    await AppDataSource.destroy();
  }
}

runMigrations().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
