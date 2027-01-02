import { hashPhone as hashPhoneWithPepper } from '../modules/auth/auth.service';
import { AppDataSource } from './data-source';

export function hashPhone(phone: string): string {
  const pepper = process.env.PHONE_HASH_PEPPER;
  if (!pepper || pepper.length < 32) {
    throw new Error('PHONE_HASH_PEPPER (>= 32 chars) must be set so seeded phone hashes match login.');
  }
  return hashPhoneWithPepper(phone, pepper);
}

export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  const last4 = digits.slice(-4).padStart(4, 'X');
  return `+91-XXXXXX${last4}`;
}

interface SeedPassenger {
  name: string;
  phone: string;
  gender: 'female' | 'male';
  womenOnly: boolean;
}

interface SeedDriver {
  name: string;
  phone: string;
  license: string;
  plate: string;
  model: string;
  color: string;
  lat: number;
  lng: number;
}

const PUNE_PASSENGERS: SeedPassenger[] = [
  { name: 'Aarav Kulkarni', phone: '+919822000001', gender: 'male', womenOnly: false },
  { name: 'Priya Deshmukh', phone: '+919822000002', gender: 'female', womenOnly: true },
  { name: 'Rohan Joshi', phone: '+919822000003', gender: 'male', womenOnly: false },
  { name: 'Sneha Patil', phone: '+919822000004', gender: 'female', womenOnly: false },
  { name: 'Vikram Gokhale', phone: '+919822000005', gender: 'male', womenOnly: false },
  { name: 'Ananya Chitale', phone: '+919822000006', gender: 'female', womenOnly: true },
  { name: 'Siddharth Bhosale', phone: '+919822000007', gender: 'male', womenOnly: false },
  { name: 'Meera Phadke', phone: '+919822000008', gender: 'female', womenOnly: false },
  { name: 'Karan Shinde', phone: '+919822000009', gender: 'male', womenOnly: false },
  { name: 'Neha Marathe', phone: '+919822000010', gender: 'female', womenOnly: true },
];

// Drivers positioned along Swargate (18.5018, 73.8636) -> Katraj (18.4529, 73.8548) corridor
const PUNE_DRIVERS: SeedDriver[] = [
  {
    name: 'Rajesh Pawar',
    phone: '+919822100001',
    license: 'MH12-DL-2021-0001',
    plate: 'MH12AB1001',
    model: 'Maruti WagonR',
    color: 'White',
    lat: 18.5018,
    lng: 73.8636, // Swargate
  },
  {
    name: 'Suresh Jadhav',
    phone: '+919822100002',
    license: 'MH12-DL-2021-0002',
    plate: 'MH12AB1002',
    model: 'Hyundai Aura',
    color: 'Silver',
    lat: 18.4915,
    lng: 73.8602, // Padmavati
  },
  {
    name: 'Mahesh Kadam',
    phone: '+919822100003',
    license: 'MH12-DL-2021-0003',
    plate: 'MH12AB1003',
    model: 'Tata Tigor',
    color: 'White',
    lat: 18.4792,
    lng: 73.8581, // Balajinagar
  },
  {
    name: 'Ganesh More',
    phone: '+919822100004',
    license: 'MH12-DL-2021-0004',
    plate: 'MH12AB1004',
    model: 'Maruti Dzire',
    color: 'Grey',
    lat: 18.4658,
    lng: 73.8565, // Bharati Vidyapeeth
  },
  {
    name: 'Amol Chavan',
    phone: '+919822100005',
    license: 'MH12-DL-2021-0005',
    plate: 'MH12AB1005',
    model: 'Toyota Etios',
    color: 'White',
    lat: 18.4529,
    lng: 73.8548, // Katraj
  },
];

export async function seedDatabase(): Promise<void> {
  // Demo data (fake people, simulated drivers) must never reach production, with no override.
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to run the demo seed script when NODE_ENV=production.');
  }
  // A DATABASE_URL means a managed (Supabase) database. Require explicit opt-in so demo users are
  // not written into a shared/real project by accident.
  if (process.env.DATABASE_URL?.trim() && process.env.ALLOW_SEED_ON_REMOTE_DB !== 'true') {
    throw new Error(
      'Refusing to seed a remote DATABASE_URL. Set ALLOW_SEED_ON_REMOTE_DB=true only for a disposable dev project.',
    );
  }
  await AppDataSource.initialize();
  const qr = AppDataSource.createQueryRunner();
  await qr.connect();
  await qr.startTransaction();

  try {
    // 1. Admin user
    const adminPhone = '+919822999999';
    await qr.query(
      `INSERT INTO users (role, phone_hash, phone_masked, full_name, gender, is_simulated)
       VALUES ('admin', $1, $2, 'Platform Admin', 'unspecified', false)
       ON CONFLICT (phone_hash) DO NOTHING`,
      [hashPhone(adminPhone), maskPhone(adminPhone)],
    );

    // 2. 10 Simulated Passengers
    for (const p of PUNE_PASSENGERS) {
      const pHash = hashPhone(p.phone);
      const userRes = await qr.query(
        `INSERT INTO users (role, phone_hash, phone_masked, full_name, gender, is_simulated)
         VALUES ('passenger', $1, $2, $3, $4, true)
         ON CONFLICT (phone_hash) DO UPDATE SET full_name = EXCLUDED.full_name
         RETURNING id`,
        [pHash, maskPhone(p.phone), p.name, p.gender],
      );
      const userId = userRes[0].id;
      await qr.query(
        `INSERT INTO passenger_profiles (user_id, women_only_preference, emergency_contact_masked)
         VALUES ($1, $2, '+91-XXXXXX9999')
         ON CONFLICT (user_id) DO NOTHING`,
        [userId, p.womenOnly],
      );
    }

    // 3. 5 Simulated Drivers + Vehicles
    for (const d of PUNE_DRIVERS) {
      const dHash = hashPhone(d.phone);
      const userRes = await qr.query(
        `INSERT INTO users (role, phone_hash, phone_masked, full_name, gender, is_simulated)
         VALUES ('driver', $1, $2, $3, 'male', true)
         ON CONFLICT (phone_hash) DO UPDATE SET full_name = EXCLUDED.full_name
         RETURNING id`,
        [dHash, maskPhone(d.phone), d.name],
      );
      const userId = userRes[0].id;
      const driverRes = await qr.query(
        `INSERT INTO driver_profiles (user_id, license_number, is_online, availability_status, current_location)
         VALUES ($1, $2, true, 'available', ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography)
         ON CONFLICT (user_id) DO UPDATE SET
           is_online = true,
           availability_status = 'available',
           current_location = ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography
         RETURNING id`,
        [userId, d.license, d.lng, d.lat],
      );
      const driverId = driverRes[0].id;
      await qr.query(
        `INSERT INTO vehicles (driver_id, plate_number, model, color, seat_capacity)
         VALUES ($1, $2, $3, $4, 3)
         ON CONFLICT (plate_number) DO NOTHING`,
        [driverId, d.plate, d.model, d.color],
      );
    }

    await qr.commitTransaction();
    console.log('Seed completed: 1 admin, 10 simulated passengers, 5 simulated drivers (Swargate-Katraj corridor).');
  } catch (err) {
    await qr.rollbackTransaction();
    throw err;
  } finally {
    await qr.release();
    await AppDataSource.destroy();
  }
}

if (require.main === module) {
  seedDatabase().catch((err) => {
    console.error('Seed failed:', err);
    process.exit(1);
  });
}
