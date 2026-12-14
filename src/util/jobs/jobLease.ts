// Doc: Database leases that let only one server instance run a scheduled job at a time (#123).
// Doc: A lease is a JobLease row: its holder owns the job until lockedUntil. The holder renews it on every run;
// Doc: another instance takes it over only after it lapses (say, the holder was stopped). Times come from the
// Doc: database clock, so server clocks don't need to agree.
import { randomUUID } from 'crypto';
import prisma from '../../db/prisma.client';

// Doc: This process's holder id, fixed for its lifetime.
export const PROCESS_HOLDER_ID = randomUUID();

// Doc: Takes or renews the named lease for ttlMs. Returns true if this holder now owns it, false if another
// Doc: holder's lease hasn't lapsed. One atomic statement, so two instances can't both get it.
export const acquireJobLease = async (name: string, ttlMs: number, holder: string = PROCESS_HOLDER_ID): Promise<boolean> => {
    const ttlSeconds = ttlMs / 1000;
    const changed = await prisma.$executeRaw`
        INSERT INTO "JobLease" ("name", "holder", "lockedUntil")
        VALUES (${name}, ${holder}, (NOW() AT TIME ZONE 'UTC') + make_interval(secs => ${ttlSeconds}))
        ON CONFLICT ("name") DO UPDATE
            SET "holder" = EXCLUDED."holder", "lockedUntil" = EXCLUDED."lockedUntil"
            WHERE "JobLease"."lockedUntil" < (NOW() AT TIME ZONE 'UTC') OR "JobLease"."holder" = EXCLUDED."holder"`;
    return changed === 1;
};
