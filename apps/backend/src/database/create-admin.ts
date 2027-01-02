import { hashPhone as hashPhoneWithPepper } from '../modules/auth/auth.service';
import { AppDataSource } from './data-source';

/** Same keyed hash the login flow uses; a bare SHA-256 here would create an admin who cannot sign in. */
function hashPhone(phone: string): string {
  const pepper = process.env.PHONE_HASH_PEPPER;
  if (!pepper || pepper.length < 32) {
    throw new Error('PHONE_HASH_PEPPER (>= 32 chars) must be set so the admin phone hash matches login.');
  }
  return hashPhoneWithPepper(phone, pepper);
}

function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  const last4 = digits.slice(-4).padStart(4, 'X');
  return `+91-XXXXXX${last4}`;
}

async function createAdmin(): Promise<void> {
  const phone = process.env.ADMIN_PHONE?.trim();
  const fullName = process.env.ADMIN_NAME?.trim() || 'Platform Admin';
  const supabaseAuthId = process.env.ADMIN_SUPABASE_AUTH_ID?.trim() || null;

  if (!phone || !/^\+[1-9]\d{7,14}$/.test(phone)) {
    throw new Error('Set ADMIN_PHONE (E.164 format, e.g. +9198XXXXXXXX) before running create-admin.');
  }

  await AppDataSource.initialize();
  try {
    const res = await AppDataSource.query(
      `INSERT INTO users (role, phone_hash, phone_masked, full_name, gender, is_active, is_simulated, supabase_auth_id)
       VALUES ('admin', $1, $2, $3, 'unspecified', true, false, $4)
       ON CONFLICT (phone_hash) DO UPDATE
         SET role = 'admin',
             full_name = EXCLUDED.full_name,
             is_active = true,
             supabase_auth_id = COALESCE(EXCLUDED.supabase_auth_id, users.supabase_auth_id),
             updated_at = NOW()
       RETURNING id, role, phone_masked, full_name`,
      [hashPhone(phone), maskPhone(phone), fullName, supabaseAuthId],
    );
    console.log('Admin account provisioned:', res[0]);
  } finally {
    await AppDataSource.destroy();
  }
}

createAdmin().catch((err) => {
  console.error('create-admin failed:', err.message);
  process.exit(1);
});
