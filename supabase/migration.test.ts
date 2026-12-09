import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';

// Runs the real migration on an in-memory Postgres with the bits of Supabase it relies on stubbed
// (auth.users / auth.uid(), storage, the realtime publication, the portal's profiles table).

const SUPABASE_STUBS = `
  create role anon; create role authenticated; create role service_role;
  create schema auth;
  create table auth.users (id uuid primary key, email text);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create function auth.role() returns text language sql stable as $$ select nullif(current_setting('request.jwt.claim.role', true), '') $$;
  create schema storage;
  create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
  create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text);
  alter table storage.objects enable row level security;
  create publication supabase_realtime;
  grant usage on schema public, auth, storage to anon, authenticated;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  create type public.user_role as enum ('client', 'team', 'admin');
  create table public.profiles (id uuid primary key references auth.users(id), role public.user_role not null default 'client', email text, client_names text[] not null default '{}');
  alter table public.profiles enable row level security;
  create policy "Users can view own profile" on public.profiles for select to authenticated using (auth.uid() = id);
`;

const ADMIN = '00000000-0000-0000-0000-00000000000a';
const TEAM1 = '00000000-0000-0000-0000-000000000001';
const TEAM2 = '00000000-0000-0000-0000-000000000002';
const CLIENT = '00000000-0000-0000-0000-00000000000c';
const CAMPAIGN = '10000000-0000-0000-0000-000000000001';
const OTHER_CAMPAIGN = '10000000-0000-0000-0000-000000000002';

let pg: PGlite;

async function as<T>(userId: string | null, fn: () => Promise<T>): Promise<T> {
  await pg.exec(userId ? `set role authenticated; set request.jwt.claim.sub = '${userId}';` : 'reset role;');
  try {
    return await fn();
  } finally {
    await pg.exec(`reset role; set request.jwt.claim.sub = '';`);
  }
}

const rows = async <T>(sql: string, params: unknown[] = []) => (await pg.query<T>(sql, params)).rows;

/** As the Netlify functions: the service role. */
async function asServer<T>(fn: () => Promise<T>): Promise<T> {
  await pg.exec(`set role service_role; set request.jwt.claim.role = 'service_role';`);
  try {
    return await fn();
  } finally {
    await pg.exec(`reset role; set request.jwt.claim.role = '';`);
  }
}

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(SUPABASE_STUBS);
  const migration = readFileSync(new URL('./migrations/20261022000000_dialer.sql', import.meta.url), 'utf8');
  await pg.exec(migration);
  // Re-running must be safe.
  await pg.exec(migration);

  await pg.exec(`
    insert into auth.users (id, email) values ('${ADMIN}', 'admin@x'), ('${TEAM1}', 't1@x'), ('${TEAM2}', 't2@x'), ('${CLIENT}', 'c@x');
    insert into profiles (id, role, email) values ('${ADMIN}', 'admin', 'admin@x'), ('${TEAM1}', 'team', 't1@x'), ('${TEAM2}', 'team', 't2@x'), ('${CLIENT}', 'client', 'c@x');
    insert into dialer_campaigns (id, name, client_name, airtable_client_id) values
      ('${CAMPAIGN}', 'Kintell Oct', 'Kintell', 'recKintell'),
      ('${OTHER_CAMPAIGN}', 'Other', 'Morfless', 'recMorfless');
    -- Two team members on one campaign, as campaigns assigned before the one-team-member rule can still have.
    alter table dialer_campaign_members disable trigger dialer_campaign_members_one_team;
    insert into dialer_campaign_members (campaign_id, user_id) values ('${CAMPAIGN}', '${TEAM1}'), ('${CAMPAIGN}', '${TEAM2}');
    alter table dialer_campaign_members enable trigger dialer_campaign_members_one_team;
    insert into dialer_contacts (campaign_id, full_name, phone_e164, created_at) values
      ('${CAMPAIGN}', 'A', '+61411111111', now() - interval '3 hours'),
      ('${CAMPAIGN}', 'B', '+61422222222', now() - interval '2 hours'),
      ('${CAMPAIGN}', 'C', '+61433333333', now() - interval '1 hour');
    insert into dialer_contacts (campaign_id, full_name, phone_e164, status) values ('${CAMPAIGN}', 'Done', '+61444444444', 'done');
    insert into dialer_contacts (campaign_id, full_name, phone_e164, status, next_attempt_at) values ('${CAMPAIGN}', 'Later', '+61466666666', 'callback', now() + interval '1 day');
    insert into dialer_contacts (campaign_id, full_name, phone_e164) values ('${OTHER_CAMPAIGN}', 'Elsewhere', '+64211234567');
  `);
});

describe('pickup status trigger', () => {
  const newCall = async () => (await rows<{ id: string }>(`insert into dialer_calls (twilio_status) values ('initiated') returning id`))[0].id;
  const pickup = async (id: string) => (await rows<{ pickup_status: string | null }>('select pickup_status from dialer_calls where id = $1', [id]))[0].pickup_status;

  it('stays empty while ringing', async () => {
    const id = await newCall();
    await pg.query(`update dialer_calls set twilio_status = 'ringing' where id = $1`, [id]);
    expect(await pickup(id)).toBeNull();
  });

  it('uses AMD whichever callback arrives first', async () => {
    const a = await newCall();
    await pg.query(`update dialer_calls set twilio_status = 'in-progress', answered_at = now() where id = $1`, [a]);
    await pg.query(`update dialer_calls set answered_by = 'human' where id = $1`, [a]);
    await pg.query(`update dialer_calls set twilio_status = 'completed' where id = $1`, [a]);
    expect(await pickup(a)).toBe('Human Pickup');

    const b = await newCall();
    await pg.query(`update dialer_calls set twilio_status = 'completed', answered_at = now() where id = $1`, [b]);
    expect(await pickup(b)).toBe('Unclassified Pickup');
    await pg.query(`update dialer_calls set answered_by = 'machine_end_beep' where id = $1`, [b]);
    expect(await pickup(b)).toBe('Machine Pickup');
    // AMD 'unknown' is in practice a carrier voicemail message ("your call has been forwarded…").
    const c = await newCall();
    await pg.query(`update dialer_calls set twilio_status = 'completed', answered_at = now(), answered_by = 'unknown' where id = $1`, [c]);
    expect(await pickup(c)).toBe('Machine Pickup');
  });

  it('labels a "human" answer that lasted under 10 seconds a voicemail', async () => {
    const quick = await newCall();
    await pg.query(`update dialer_calls set twilio_status = 'in-progress', answered_at = now(), answered_by = 'human' where id = $1`, [quick]);
    expect(await pickup(quick)).toBe('Human Pickup');
    await pg.query(`update dialer_calls set twilio_status = 'completed', duration_s = 7 where id = $1`, [quick]);
    expect(await pickup(quick)).toBe('Machine Pickup');
    // Detection arriving after the hang-up gives the same answer.
    const late = await newCall();
    await pg.query(`update dialer_calls set twilio_status = 'completed', answered_at = now(), duration_s = 4 where id = $1`, [late]);
    await pg.query(`update dialer_calls set answered_by = 'human' where id = $1`, [late]);
    expect(await pickup(late)).toBe('Machine Pickup');
    const talked = await newCall();
    await pg.query(`update dialer_calls set twilio_status = 'completed', answered_at = now(), answered_by = 'human', duration_s = 12 where id = $1`, [talked]);
    expect(await pickup(talked)).toBe('Human Pickup');
  });

  it('maps unanswered outcomes', async () => {
    for (const [status, expected] of [['no-answer', 'Unanswered'], ['canceled', 'Unanswered'], ['busy', 'Busy'], ['failed', 'Failed']]) {
      const id = await newCall();
      await pg.query(`update dialer_calls set twilio_status = $2 where id = $1`, [id, status]);
      expect(await pickup(id)).toBe(expected);
    }
  });

  it("never overrides the rep's correction", async () => {
    const id = await newCall();
    await pg.query(`update dialer_calls set pickup_status = 'Human Pickup', pickup_source = 'agent' where id = $1`, [id]);
    await pg.query(`update dialer_calls set answered_by = 'machine_start', twilio_status = 'completed' where id = $1`, [id]);
    expect(await pickup(id)).toBe('Human Pickup');
  });

  it('leaves imported JustCall rows alone', async () => {
    const [{ pickup_status }] = await rows<{ pickup_status: string }>(
      `insert into dialer_calls (source, pickup_source, pickup_status, twilio_status) values ('justcall', 'import', 'Machine Pickup', 'completed') returning pickup_status`,
    );
    expect(pickup_status).toBe('Machine Pickup');
  });
});

describe('claim_next_contact', () => {
  const claim = (user: string, campaign = CAMPAIGN) =>
    as(user, () => rows<{ full_name: string; locked_by: string }>('select full_name, locked_by from dialer_claim_next_contact($1)', [campaign]));

  it('gives two reps different contacts, oldest first, skipping finished and not-yet-due ones', async () => {
    const [first] = await claim(TEAM1);
    const [second] = await claim(TEAM2);
    expect(first).toMatchObject({ full_name: 'A', locked_by: TEAM1 });
    expect(second).toMatchObject({ full_name: 'B', locked_by: TEAM2 });

    // Claiming again first lets go of what you held, so rep 1 gets A back rather than piling up locks.
    const [third] = await claim(TEAM1);
    expect(third.full_name).toBe('A');
    const remaining = await claim(TEAM2);
    expect(remaining.map((r) => r.full_name)).not.toContain('Done');
    expect(remaining.map((r) => r.full_name)).not.toContain('Later');
  });

  it('skips numbers marked Do Not Call in any campaign', async () => {
    await pg.exec(`insert into dialer_contacts (campaign_id, full_name, phone_e164, status) values ('${OTHER_CAMPAIGN}', 'DNC elsewhere', '+61411111111', 'do_not_call')`);
    const names = [...(await claim(TEAM1)), ...(await claim(TEAM2))].map((r) => r.full_name);
    expect(names).not.toContain('A');
    await pg.exec(`delete from dialer_contacts where full_name = 'DNC elsewhere'`);
  });

  it('returns nothing when the queue is empty', async () => {
    await as(null, () => pg.exec(`update dialer_contacts set locked_by = '${ADMIN}', locked_at = now() where campaign_id = '${CAMPAIGN}'`));
    expect(await claim(TEAM1)).toEqual([]);
    await as(null, () => pg.exec(`update dialer_contacts set locked_by = null, locked_at = null`));
  });

  it('takes over abandoned locks', async () => {
    await as(null, () => pg.exec(`update dialer_contacts set locked_by = '${TEAM2}', locked_at = now() - interval '31 minutes' where campaign_id = '${CAMPAIGN}'`));
    const [c] = await claim(TEAM1);
    expect(c.locked_by).toBe(TEAM1);
    await as(null, () => pg.exec(`update dialer_contacts set locked_by = null, locked_at = null`));
  });

  it('refuses reps who are not on the campaign, and paused campaigns', async () => {
    await expect(claim(TEAM1, OTHER_CAMPAIGN)).rejects.toThrow(/not assigned/);
    await expect(claim(CLIENT)).rejects.toThrow(/not assigned/);
    await as(null, () => pg.exec(`update dialer_campaigns set status = 'paused' where id = '${CAMPAIGN}'`));
    await expect(claim(TEAM1)).rejects.toThrow(/paused/);
    await as(null, () => pg.exec(`update dialer_campaigns set status = 'active' where id = '${CAMPAIGN}'`));
  });

  it('skip takes the contact out of the queue as skipped, recording who and when', async () => {
    const [c] = await as(TEAM1, () => rows<{ id: string }>('select id from dialer_claim_next_contact($1)', [CAMPAIGN]));
    await as(TEAM1, () => pg.query('select dialer_release_contact($1, true)', [c.id]));
    const [after] = await rows<{ locked_by: string | null; status: string; skipped_by: string | null; skipped_at: string | null }>(
      'select locked_by, status, skipped_by, skipped_at from dialer_contacts where id = $1',
      [c.id],
    );
    expect(after).toMatchObject({ locked_by: null, status: 'skipped', skipped_by: TEAM1 });
    expect(after.skipped_at).not.toBeNull();
    const [next] = await as(TEAM1, () => rows<{ id: string }>('select id from dialer_claim_next_contact($1)', [CAMPAIGN]));
    expect(next.id).not.toBe(c.id);
    const [s] = await rows<{ contacts_skipped: number }>('select contacts_skipped from dialer_campaign_stats where campaign_id = $1', [CAMPAIGN]);
    expect(s.contacts_skipped).toBe(1);
    // Releasing without skip (Stop) leaves the contact in the queue.
    await as(TEAM1, () => pg.query('select dialer_release_contact($1, false)', [next.id]));
    expect((await rows<{ status: string }>('select status from dialer_contacts where id = $1', [next.id]))[0].status).toBe('new');
    await as(null, () =>
      pg.exec(`update dialer_contacts set locked_by = null, locked_at = null, next_attempt_at = null, status = 'new', skipped_at = null, skipped_by = null where status = 'skipped'`),
    );
  });

  it('back of the queue keeps the contact new and brings it up after everyone already waiting', async () => {
    const waiting = (await rows<{ n: number }>(`select count(*)::int as n from dialer_contacts where campaign_id = $1 and status = 'new'`, [CAMPAIGN]))[0].n;
    const [c] = await as(TEAM1, () => rows<{ id: string }>('select id from dialer_claim_next_contact($1)', [CAMPAIGN]));
    // Only the rep holding the contact can requeue it.
    await as(TEAM2, () => pg.query('select dialer_requeue_contact($1)', [c.id]));
    expect((await rows<{ locked_by: string | null }>('select locked_by from dialer_contacts where id = $1', [c.id]))[0].locked_by).toBe(TEAM1);
    await as(TEAM1, () => pg.query('select dialer_requeue_contact($1)', [c.id]));
    const [after] = await rows<{ locked_by: string | null; status: string; skipped_at: string | null }>(
      'select locked_by, status, skipped_at from dialer_contacts where id = $1',
      [c.id],
    );
    expect(after).toMatchObject({ locked_by: null, status: 'new', skipped_at: null });
    // Claiming one at a time (each handed to someone else to hold), the requeued contact comes last.
    const order: string[] = [];
    for (let i = 0; i < waiting; i++) {
      const [n] = await as(TEAM1, () => rows<{ id: string }>('select id from dialer_claim_next_contact($1)', [CAMPAIGN]));
      if (!n) break;
      order.push(n.id);
      await as(null, () => pg.query(`update dialer_contacts set locked_by = $1, locked_at = now() where id = $2`, [ADMIN, n.id]));
    }
    expect(order).toHaveLength(waiting);
    expect(order.at(-1)).toBe(c.id);
    await as(null, () => pg.exec(`update dialer_contacts set locked_by = null, locked_at = null, next_attempt_at = null where campaign_id = '${CAMPAIGN}'`));
  });
});

describe('server call steps', () => {
  const CALL = '20000000-0000-0000-0000-000000000001';
  const contactId = async (name: string) => (await rows<{ id: string }>('select id from dialer_contacts where full_name = $1', [name]))[0].id;
  const start = (callId: string, contact: string, user: string) =>
    asServer(async () => (await rows<{ r: Record<string, string> }>('select dialer_start_call($1, $2, $3, $4) as r', [callId, contact, user, `CA-${callId}`]))[0].r);
  const wrapUp = (callId: string, user: string, disposition: string, status: string, pickup = 'Human Pickup') =>
    asServer(async () => (await rows<{ r: Record<string, string> }>('select dialer_save_wrap_up($1, $2, $3, $4, $5, $6) as r', [callId, user, pickup, disposition, ' notes ', status]))[0].r);

  it('only the server can call them', async () => {
    await expect(as(TEAM1, () => pg.query('select dialer_start_call($1, $2, $3, $4)', [CALL, CALL, TEAM1, 'CA1']))).rejects.toThrow(/permission denied/);
    await expect(as(TEAM1, () => pg.query('select dialer_save_wrap_up($1, $2, $3, $4, $5, $6)', [CALL, TEAM1, 'x', 'x', 'x', 'done']))).rejects.toThrow(/permission denied/);
  });

  it('starts a call: checks the rep, picks the caller number and logs the call', async () => {
    await pg.exec(`insert into dialer_phone_numbers (e164, client_name) values ('+61400000099', 'Kintell'), ('+61400000098', null)`);
    const a = await contactId('A');
    expect(await start(CALL, a, TEAM1)).toEqual({ from: '+61400000099', to: '+61411111111' });
    const [call] = await rows<Record<string, unknown>>('select user_id, agent_name, client_name, campaign_name, full_name, from_number, twilio_status, twilio_call_sid from dialer_calls where id = $1', [CALL]);
    expect(call).toEqual({ user_id: TEAM1, agent_name: 't1@x', client_name: 'Kintell', campaign_name: 'Kintell Oct', full_name: 'A', from_number: '+61400000099', twilio_status: 'initiated', twilio_call_sid: `CA-${CALL}` });

    expect(await start('20000000-0000-0000-0000-000000000002', await contactId('Elsewhere'), TEAM1)).toEqual({ error: 'member' });
    expect(await start('20000000-0000-0000-0000-000000000003', a, CLIENT)).toEqual({ error: 'user' });
    expect(await start('20000000-0000-0000-0000-000000000004', '20000000-0000-0000-0000-0000000000ff', TEAM1)).toEqual({ error: 'contact' });
    // Admins can call any campaign. Morfless has no number of its own and there's no account-wide fallback, so the
    // call is logged as failed rather than going out from another client's number.
    expect(await start('20000000-0000-0000-0000-000000000005', await contactId('Elsewhere'), ADMIN)).toEqual({ from: null, to: '+64211234567' });
  });

  it('saves a wrap-up once, moves the contact on, and only lets the rep (or an admin) do it', async () => {
    expect(await wrapUp(CALL, TEAM2, 'No Answer', 'done')).toEqual({ error: 'forbidden' });
    expect(await wrapUp(CALL, TEAM1, 'Not Interested', 'done', 'Machine Pickup')).toMatchObject({ campaign_name: 'Kintell Oct', airtable_client_id: 'recKintell' });
    await wrapUp(CALL, TEAM1, 'Not Interested', 'done', 'Machine Pickup');
    const [call] = await rows<Record<string, unknown>>('select disposition, notes, pickup_status, pickup_source, wrapped_up_at is not null as saved from dialer_calls where id = $1', [CALL]);
    expect(call).toEqual({ disposition: 'Not Interested', notes: 'notes', pickup_status: 'Machine Pickup', pickup_source: 'agent', saved: true });
    const [contact] = await rows<Record<string, unknown>>(`select status, attempts, last_disposition, locked_by from dialer_contacts where full_name = 'A'`);
    expect(contact).toEqual({ status: 'done', attempts: 1, last_disposition: 'Not Interested', locked_by: null });
    expect(await wrapUp('20000000-0000-0000-0000-0000000000ff', TEAM1, 'No Answer', 'done')).toEqual({ error: 'not_found' });
  });

  it('Do Not Call blocks the number in every campaign', async () => {
    await pg.exec(`insert into dialer_contacts (campaign_id, full_name, phone_e164) values ('${OTHER_CAMPAIGN}', 'A elsewhere', '+61411111111')`);
    await wrapUp(CALL, TEAM1, 'Do Not Call', 'do_not_call');
    expect(await rows(`select status from dialer_contacts where phone_e164 = '+61411111111'`)).toEqual([{ status: 'do_not_call' }, { status: 'do_not_call' }]);
  });

  it('a Callback keeps the contact for the rep who booked it, first in their queue once it is due', async () => {
    const b = await contactId('B');
    const call = '20000000-0000-0000-0000-0000000000c1';
    await start(call, b, TEAM1);
    const book = (at: string) =>
      asServer(() => pg.query(`select dialer_save_wrap_up($1, $2, 'Human Pickup', 'Callback', 'Wants a call Tuesday', 'callback', null, null, ${at})`, [call, TEAM1]));
    await book(`now() + interval '1 day'`);
    const [booked] = await rows<Record<string, unknown>>(`select status, callback_user_id, next_attempt_at > now() as later from dialer_contacts where id = $1`, [b]);
    expect(booked).toEqual({ status: 'callback', callback_user_id: TEAM1, later: true });
    const names = async (user: string) => (await as(user, () => rows<{ full_name: string }>('select full_name from dialer_claim_next($1, null)', [CAMPAIGN])))[0]?.full_name;
    // Not due yet: nobody gets it.
    expect(await names(TEAM1)).not.toBe('B');
    // Due: the booking rep gets it before anyone else in the queue; a teammate never does.
    await book(`now() - interval '1 minute'`);
    await as(null, () => pg.exec(`update dialer_contacts set locked_by = null, locked_at = null`));
    expect(await names(TEAM2)).not.toBe('B');
    await as(null, () => pg.exec(`update dialer_contacts set locked_by = null, locked_at = null`));
    expect(await names(TEAM1)).toBe('B');
    // The callback call's outcome replaces it.
    await asServer(() => pg.query(`select dialer_save_wrap_up($1, $2, 'Human Pickup', 'Not Interested', '', 'done')`, [call, TEAM1]));
    expect(await rows(`select status, callback_user_id, next_attempt_at from dialer_contacts where id = $1`, [b])).toEqual([{ status: 'done', callback_user_id: null, next_attempt_at: null }]);
  });

  it('fetching the next contact can keep the one being wrapped up', async () => {
    await pg.exec(`
      delete from dialer_contacts where full_name = 'A elsewhere';
      update dialer_contacts set status = 'new', attempts = 0, last_disposition = null, locked_by = null, locked_at = null, next_attempt_at = null where full_name in ('A', 'B', 'C');
    `);
    const claim = (keep: string | null) => as(TEAM1, () => rows<{ full_name: string }>('select full_name from dialer_claim_next($1, $2)', [CAMPAIGN, keep]));
    expect((await claim(null))[0].full_name).toBe('A');
    const a = await contactId('A');
    expect((await claim(a))[0].full_name).toBe('B');
    expect(await rows(`select full_name from dialer_contacts where locked_by = '${TEAM1}' order by full_name`)).toEqual([{ full_name: 'A' }, { full_name: 'B' }]);
    // Without keep, claiming lets go of everything held.
    expect((await claim(null))[0].full_name).toBe('A');
    expect(await rows(`select full_name from dialer_contacts where locked_by = '${TEAM1}'`)).toEqual([{ full_name: 'A' }]);

    await pg.exec(`
      update dialer_contacts set locked_by = null, locked_at = null;
      delete from dialer_calls where id::text like '20000000-%';
      delete from dialer_phone_numbers;
    `);
  });
});

describe('re-run by disposition', () => {
  it('admins copy chosen contacts into a new campaign, never Do Not Call numbers; team members cannot', async () => {
    await pg.exec(`
      insert into dialer_contacts (campaign_id, full_name, phone_e164, status, last_disposition, attempts, custom) values
        ('${CAMPAIGN}', 'NA1', '+61470000001', 'done', 'No Answer', 1, '{"industry":"SaaS"}'),
        ('${CAMPAIGN}', 'NA2', '+61470000002', 'done', 'No Answer', 1, '{}'),
        ('${CAMPAIGN}', 'NI', '+61470000003', 'done', 'Not Interested', 1, '{}'),
        ('${CAMPAIGN}', 'NA but DNC', '+61470000004', 'done', 'No Answer', 1, '{}'),
        ('${CAMPAIGN}', 'Skipped one', '+61470000005', 'skipped', null, 0, '{}'),
        ('${OTHER_CAMPAIGN}', 'DNC', '+61470000004', 'do_not_call', 'Do Not Call', 1, '{}');
    `);
    const counts = await as(ADMIN, () => rows<{ disposition: string; contacts: number }>('select * from dialer_rerun_counts($1)', [CAMPAIGN]));
    expect(counts).toContainEqual({ disposition: 'No Answer', contacts: 2 });
    expect(counts).toContainEqual({ disposition: 'Skipped', contacts: 1 });
    expect(await as(TEAM1, () => rows('select * from dialer_rerun_counts($1)', [CAMPAIGN]))).toEqual([]);
    await expect(as(TEAM1, () => pg.query('select * from dialer_rerun_campaign($1, $2, $3, $4)', [CAMPAIGN, ['No Answer'], 'Again', 'active']))).rejects.toThrow(/Only admins/);

    await pg.exec(`insert into dialer_campaign_clay (campaign_id, table_id, table_url, contacts_total, contacts_matched, columns)
      values ('${CAMPAIGN}', 't_abc', 'https://app.clay.com/workspaces/1/tables/t_abc', 10, 8, '["LinkedIn Profile"]')
      on conflict (campaign_id) do update set table_id = excluded.table_id, table_url = excluded.table_url, contacts_total = 10, contacts_matched = 8`);
    const [made] = await as(ADMIN, () => rows<{ campaign_id: string; contacts: number }>('select * from dialer_rerun_campaign($1, $2, $3, $4)', [CAMPAIGN, ['No Answer'], ' Kintell re-run ', 'active']));
    expect(made.contacts).toBe(2);
    // The Clay table comes along, its match count scaled to the new campaign until it's checked again.
    const [clay] = await rows('select table_id, table_url, contacts_total, contacts_matched from dialer_campaign_clay where campaign_id = $1', [made.campaign_id]);
    expect(clay).toEqual({ table_id: 't_abc', table_url: 'https://app.clay.com/workspaces/1/tables/t_abc', contacts_total: 2, contacts_matched: 2 });
    const [camp] = await rows<{ name: string; client_name: string; status: string }>('select name, client_name, status from dialer_campaigns where id = $1', [made.campaign_id]);
    expect(camp).toEqual({ name: 'Kintell re-run', client_name: 'Kintell', status: 'active' });
    const copied = await rows<{ full_name: string; status: string; attempts: number; custom: unknown }>('select full_name, status, attempts, custom from dialer_contacts where campaign_id = $1 order by full_name', [made.campaign_id]);
    expect(copied).toEqual([
      { full_name: 'NA1', status: 'new', attempts: 0, custom: { industry: 'SaaS' } },
      { full_name: 'NA2', status: 'new', attempts: 0, custom: {} },
    ]);
    // The original has two team members from before the one-team-member rule; the copy gets one.
    const members = await rows('select user_id from dialer_campaign_members where campaign_id = $1', [made.campaign_id]);
    expect(members).toEqual([{ user_id: TEAM1 }]);
    // The original campaign is untouched.
    const [orig] = await rows<{ status: string }>(`select status from dialer_contacts where campaign_id = '${CAMPAIGN}' and full_name = 'NA1'`);
    expect(orig.status).toBe('done');

    await pg.exec(`delete from dialer_campaigns where id = '${made.campaign_id}'`);

    // Skipped contacts can be re-run too.
    const [again] = await as(ADMIN, () => rows<{ campaign_id: string; contacts: number }>('select * from dialer_rerun_campaign($1, $2, $3, $4)', [CAMPAIGN, ['Skipped'], 'Skipped re-run', 'draft']));
    expect(again.contacts).toBe(1);
    await pg.exec(`delete from dialer_campaigns where id = '${again.campaign_id}'`);

    // Saved as a draft: only admins see it.
    const [draft] = await as(ADMIN, () => rows<{ campaign_id: string }>('select * from dialer_rerun_campaign($1, $2, $3)', [CAMPAIGN, ['No Answer'], 'Draft re-run']));
    expect((await rows<{ status: string }>('select status from dialer_campaigns where id = $1', [draft.campaign_id]))[0].status).toBe('draft');
    expect(await as(TEAM1, () => rows('select id from dialer_campaigns where id = $1', [draft.campaign_id]))).toEqual([]);
    expect(await as(TEAM1, () => rows('select id from dialer_contacts where campaign_id = $1', [draft.campaign_id]))).toEqual([]);
    expect(await as(ADMIN, () => rows('select id from dialer_campaigns where id = $1', [draft.campaign_id]))).toHaveLength(1);
    await pg.exec(`delete from dialer_campaigns where id = '${draft.campaign_id}'`);
    await pg.exec(`delete from dialer_contacts where full_name in ('NA1', 'NA2', 'NI', 'NA but DNC', 'DNC')`);
  });
});

describe('row level security', () => {
  it('portal clients see nothing', async () => {
    await as(CLIENT, async () => {
      expect(await rows('select * from dialer_campaigns')).toEqual([]);
      expect(await rows('select * from dialer_contacts')).toEqual([]);
      expect(await rows('select * from dialer_calls')).toEqual([]);
      expect(await rows('select * from dialer_phone_numbers')).toEqual([]);
      expect(await rows('select * from dialer_users()')).toEqual([]);
    });
  });

  it('team members only see their campaigns', async () => {
    await as(TEAM1, async () => {
      expect((await rows<{ name: string }>('select name from dialer_campaigns')).map((r) => r.name)).toEqual(['Kintell Oct']);
      expect((await rows<{ full_name: string }>('select full_name from dialer_contacts')).map((r) => r.full_name)).not.toContain('Elsewhere');
      expect((await rows('select * from dialer_users()')).length).toBe(3);
    });
  });

  it("team members can't read clients' phone numbers; admins can", async () => {
    await pg.exec(`insert into dialer_phone_numbers (e164, client_name) values ('+61400000097', 'Kintell')`);
    expect(await as(TEAM1, () => rows('select * from dialer_phone_numbers'))).toEqual([]);
    expect(await as(ADMIN, () => rows('select * from dialer_phone_numbers'))).toHaveLength(1);
    await pg.exec(`delete from dialer_phone_numbers`);
  });

  it('reps only see calls they made, even in a shared campaign; admins see all', async () => {
    await pg.exec(`
      insert into dialer_calls (campaign_id, user_id, agent_name, twilio_status) values
        ('${CAMPAIGN}', '${TEAM1}', 'T1', 'completed'), ('${CAMPAIGN}', '${TEAM2}', 'T2', 'completed')`);
    const agents = async (user: string) => (await as(user, () => rows<{ agent_name: string }>(`select distinct agent_name from dialer_calls where agent_name in ('T1', 'T2') order by 1`))).map((r) => r.agent_name);
    expect(await agents(TEAM1)).toEqual(['T1']);
    expect(await agents(TEAM2)).toEqual(['T2']);
    expect(await agents(ADMIN)).toEqual(['T1', 'T2']);
    await pg.exec(`delete from dialer_calls where agent_name in ('T1', 'T2')`);
  });

  it('admins see everything', async () => {
    await as(ADMIN, async () => {
      expect((await rows('select * from dialer_campaigns')).length).toBe(2);
    });
  });

  it("team members can't import, edit contacts or edit calls", async () => {
    await as(ADMIN, () => pg.query(`insert into dialer_contacts (campaign_id, phone_e164) values ($1, '+61477777777')`, [CAMPAIGN]));
    await as(TEAM1, async () => {
      await expect(pg.query(`insert into dialer_contacts (campaign_id, phone_e164) values ($1, '+61477777778')`, [CAMPAIGN])).rejects.toThrow();
      const updated = await pg.query(`update dialer_contacts set status = 'done' where campaign_id = $1`, [CAMPAIGN]);
      expect(updated.affectedRows).toBe(0);
      await expect(pg.query(`update dialer_calls set disposition = 'Do Not Call'`)).rejects.toThrow(/permission denied/);
      await expect(pg.query(`insert into dialer_calls (direction) values ('outbound')`)).rejects.toThrow(/permission denied/);
    });
  });

  it('signed-out visitors cannot call the queue functions', async () => {
    await pg.exec('set role anon');
    try {
      await expect(pg.query('select * from dialer_claim_next_contact($1)', [CAMPAIGN])).rejects.toThrow(/permission denied/);
      await expect(pg.query('select * from dialer_users()')).rejects.toThrow(/permission denied/);
      await expect(pg.query('select * from dialer_rerun_campaign($1, $2, $3, $4)', [CAMPAIGN, ['No Answer'], 'x', 'draft'])).rejects.toThrow(/permission denied/);
    } finally {
      await pg.exec('reset role');
    }
  });

  it('only AU/NZ mobiles can be stored', async () => {
    await expect(pg.query(`insert into dialer_contacts (campaign_id, phone_e164) values ($1, '+61298765432')`, [CAMPAIGN])).rejects.toThrow(/check/);
  });
});

describe('deleting a campaign', () => {
  it('only admins can; contacts and members go, calls stay with their snapshot', async () => {
    const DOOMED = '10000000-0000-0000-0000-0000000000dd';
    await pg.exec(`
      insert into dialer_campaigns (id, name, client_name, airtable_client_id) values ('${DOOMED}', 'Doomed', 'Kintell', 'recK');
      insert into dialer_campaign_members (campaign_id, user_id) values ('${DOOMED}', '${TEAM1}');
      insert into dialer_contacts (campaign_id, full_name, phone_e164) values ('${DOOMED}', 'Gone', '+61499999991');
      insert into dialer_calls (campaign_id, user_id, campaign_name, client_name, twilio_status) values ('${DOOMED}', '${TEAM1}', 'Doomed', 'Kintell', 'completed');
    `);
    const teamDelete = await as(TEAM1, () => pg.query(`delete from dialer_campaigns where id = $1`, [DOOMED]));
    expect(teamDelete.affectedRows).toBe(0);

    const adminDelete = await as(ADMIN, () => pg.query(`delete from dialer_campaigns where id = $1`, [DOOMED]));
    expect(adminDelete.affectedRows).toBe(1);
    expect(await rows(`select 1 from dialer_contacts where full_name = 'Gone'`)).toEqual([]);
    expect(await rows(`select 1 from dialer_campaign_members where campaign_id = $1`, [DOOMED])).toEqual([]);
    expect(await rows(`select campaign_id, campaign_name, client_name from dialer_calls where campaign_name = 'Doomed'`)).toEqual([
      { campaign_id: null, campaign_name: 'Doomed', client_name: 'Kintell' },
    ]);
    await pg.exec(`delete from dialer_calls where campaign_name = 'Doomed'`);
  });
});

describe('custom fields', () => {
  const save = (user: string | null, fields: object[]) => as(user, () => pg.query('select dialer_save_custom_fields($1)', [JSON.stringify(fields)]));

  it('team members save new fields and remember headers; nothing is renamed', async () => {
    await save(TEAM1, [{ key: 'industry', label: 'Industry', alias: 'industry' }]);
    await save(TEAM2, [{ key: 'industry', label: 'Renamed?', alias: 'sector' }, { key: 'industry', label: '', alias: 'sector' }]);
    const [f] = await as(TEAM1, () => rows<{ label: string; aliases: string[] }>(`select label, aliases from dialer_custom_fields where key = 'industry'`));
    expect(f.label).toBe('Industry');
    expect([...f.aliases].sort()).toEqual(['industry', 'sector']);
  });

  it('portal clients and signed-out visitors cannot', async () => {
    await expect(save(CLIENT, [{ key: 'x', label: 'X', alias: 'x' }])).rejects.toThrow(/Maronly team/);
    await pg.exec('set role anon');
    try {
      await expect(pg.query('select dialer_save_custom_fields($1)', ['[]'])).rejects.toThrow(/permission denied/);
    } finally {
      await pg.exec('reset role');
    }
    await expect(as(TEAM1, () => pg.query(`insert into dialer_custom_fields (key, label) values ('sneaky', 'S')`))).rejects.toThrow();
  });
});

describe('contacts belong to a client', () => {
  it('take their client from the campaign, and follow it if the campaign changes client', async () => {
    const [a] = await rows<{ airtable_client_id: string; client_name: string }>(`select airtable_client_id, client_name from dialer_contacts where full_name = 'A'`);
    expect(a).toEqual({ airtable_client_id: 'recKintell', client_name: 'Kintell' });
    await pg.exec(`update dialer_campaigns set airtable_client_id = 'recOther', client_name = 'Other co' where id = '${OTHER_CAMPAIGN}'`);
    expect(await rows(`select client_name from dialer_contacts where full_name = 'Elsewhere'`)).toEqual([{ client_name: 'Other co' }]);
    await pg.exec(`update dialer_campaigns set airtable_client_id = 'recMorfless', client_name = 'Morfless' where id = '${OTHER_CAMPAIGN}'`);
  });

  it('flags numbers the same client already has, in any of its campaigns, but not other clients', async () => {
    const second = '10000000-0000-0000-0000-0000000000b1';
    await pg.exec(`insert into dialer_campaigns (id, name, client_name, airtable_client_id) values ('${second}', 'Kintell Nov', 'Kintell', 'recKintell')`);
    await pg.exec(`insert into dialer_campaign_members (campaign_id, user_id) values ('${second}', '${TEAM1}')`);
    // +61411111111 is A in Kintell Oct; +64211234567 is Elsewhere, a Morfless contact.
    const found = await as(TEAM1, () => rows<{ dialer_existing_phones: string }>('select * from dialer_existing_phones($1, $2)', [second, ['+61411111111', '+64211234567', '+61499000000']]));
    expect(found.map((r) => r.dialer_existing_phones)).toEqual(['+61411111111']);
    await expect(as(TEAM1, () => pg.query('select * from dialer_existing_phones($1, $2)', [OTHER_CAMPAIGN, ['+61411111111']]))).rejects.toThrow(/not assigned/);
    await pg.exec(`delete from dialer_campaigns where id = '${second}'`);
  });
});

describe('campaign assignment', () => {
  it('allows one team member per campaign, plus admins', async () => {
    const id = '10000000-0000-0000-0000-0000000000a1';
    await pg.exec(`insert into dialer_campaigns (id, name, client_name, airtable_client_id) values ('${id}', 'Solo', 'Kintell', 'recKintell')`);
    await pg.exec(`insert into dialer_campaign_members (campaign_id, user_id) values ('${id}', '${TEAM1}'), ('${id}', '${ADMIN}')`);
    await expect(pg.exec(`insert into dialer_campaign_members (campaign_id, user_id) values ('${id}', '${TEAM2}')`)).rejects.toThrow(/one team member/);
    // Swapping: remove the old one first, then add the new one.
    await pg.exec(`delete from dialer_campaign_members where campaign_id = '${id}' and user_id = '${TEAM1}'`);
    await pg.exec(`insert into dialer_campaign_members (campaign_id, user_id) values ('${id}', '${TEAM2}')`);
    await pg.exec(`delete from dialer_campaigns where id = '${id}'`);
  });
});

describe('campaign completion', () => {
  it('completes when every contact is wrapped up, and reopens when contacts are added', async () => {
    const id = '10000000-0000-0000-0000-0000000000c1';
    const status = async () => (await rows<{ status: string }>('select status from dialer_campaigns where id = $1', [id]))[0].status;
    await pg.exec(`
      insert into dialer_campaigns (id, name, client_name, airtable_client_id, status) values ('${id}', 'Small', 'Kintell', 'recKintell', 'active');
      insert into dialer_contacts (campaign_id, full_name, phone_e164) values ('${id}', 'X', '+61480000001'), ('${id}', 'Y', '+61480000002');
    `);
    await pg.exec(`update dialer_contacts set status = 'done' where campaign_id = '${id}' and full_name = 'X'`);
    expect(await status()).toBe('active');
    await pg.exec(`update dialer_contacts set status = 'skipped' where campaign_id = '${id}' and full_name = 'Y'`);
    expect(await status()).toBe('completed');
    await pg.exec(`update dialer_contacts set status = 'bad_number' where campaign_id = '${id}' and full_name = 'Y'`);
    expect(await status()).toBe('completed');
    await pg.exec(`insert into dialer_contacts (campaign_id, full_name, phone_e164) values ('${id}', 'Z', '+61480000003')`);
    expect(await status()).toBe('active');
    // Paused campaigns stay paused.
    await pg.exec(`update dialer_campaigns set status = 'paused' where id = '${id}'; update dialer_contacts set status = 'done' where campaign_id = '${id}'`);
    expect(await status()).toBe('paused');
    await pg.exec(`delete from dialer_campaigns where id = '${id}'`);
  });
});

describe('number health', () => {
  it('counts dials and human pickups per week for one number, leaving out failed calls', async () => {
    await pg.exec(`
      insert into dialer_calls (from_number, twilio_status, answered_by, user_id) values
        ('+61400000077', 'completed', 'human', '${TEAM1}'),
        ('+61400000077', 'completed', 'machine_start', '${TEAM1}'),
        ('+61400000077', 'no-answer', null, '${TEAM1}'),
        ('+61400000077', 'failed', null, '${TEAM1}'),
        ('+61400000066', 'completed', 'human', '${TEAM1}');
    `);
    const weeks = await as(ADMIN, () => rows<{ dials: number; answered: number; human: number }>(`select dials, answered, human from dialer_number_health('+61400000077', 'week', 4)`));
    expect(weeks).toEqual([{ dials: 3, answered: 2, human: 1 }]);
    expect(await as(TEAM2, () => rows(`select * from dialer_number_health('+61400000077')`))).toEqual([]);
    await pg.exec(`delete from dialer_calls where from_number in ('+61400000077', '+61400000066')`);
  });
});

describe('agent names', () => {
  it('follow the rep when their profile name changes', async () => {
    await pg.exec(`insert into dialer_calls (user_id, agent_name, twilio_status) values ('${TEAM1}', 't1@x', 'completed')`);
    await pg.exec(`update profiles set display_name = 'Tom Moore' where id = '${TEAM1}'`);
    const names = await rows<{ agent_name: string }>(`select distinct agent_name from dialer_calls where user_id = '${TEAM1}'`);
    expect(names).toEqual([{ agent_name: 'Tom Moore' }]);
    await pg.exec(`update profiles set display_name = null where id = '${TEAM1}'`);
    const [after] = await rows<{ agent_name: string }>(`select distinct agent_name from dialer_calls where user_id = '${TEAM1}'`);
    expect(after.agent_name).toBe('t1@x');
    await pg.exec(`delete from dialer_calls where user_id = '${TEAM1}'`);
  });

  it('only admins set profile pictures', async () => {
    await expect(as(TEAM1, () => pg.query('select dialer_set_avatar($1, $2)', [TEAM1, 'me.jpg']))).rejects.toThrow(/Only admins/);
    await as(ADMIN, () => pg.query('select dialer_set_avatar($1, $2)', [TEAM1, `${TEAM1}/1.jpg`]));
    await as(ADMIN, () => pg.query('select dialer_set_avatar($1, $2)', [CLIENT, 'nope.jpg']));
    const set = await rows<{ id: string; avatar_url: string | null }>('select id, avatar_url from profiles where id in ($1, $2) order by id', [TEAM1, CLIENT]);
    expect(set).toEqual([
      { id: TEAM1, avatar_url: `${TEAM1}/1.jpg` },
      { id: CLIENT, avatar_url: null },
    ]);
  });

  it('dialer_users includes profile pictures', async () => {
    await pg.exec(`update profiles set avatar_url = 'https://i.imgur.com/x.png' where id = '${TEAM2}'`);
    const users = await as(ADMIN, () => rows<{ id: string; avatar_url: string | null }>('select id, avatar_url from dialer_users()'));
    expect(users.find((u) => u.id === TEAM2)?.avatar_url).toBe('https://i.imgur.com/x.png');
  });
});

describe('stats', () => {
  it('campaign_stats and call_stats run', async () => {
    await pg.exec(`insert into dialer_calls (campaign_id, user_id, agent_name, twilio_status, answered_by) values ('${CAMPAIGN}', '${TEAM1}', 'T1', 'completed', 'human')`);
    const [s] = await as(TEAM1, () => rows<{ dials_today: number; connects_today: number }>('select * from dialer_campaign_stats where campaign_id = $1', [CAMPAIGN]));
    expect(s).toMatchObject({ dials_today: 1, connects_today: 1 });
    const daily = await as(TEAM1, () => rows<{ dials: number; connects: number }>(`select * from dialer_call_stats(now() - interval '1 day', now() + interval '1 day')`));
    expect(daily[0]).toMatchObject({ dials: 1, connects: 1 });
    await pg.exec(`update dialer_calls set client_name = 'Kintell' where campaign_id = '${CAMPAIGN}'`);
    const kintell = await as(TEAM1, () => rows<{ dials: number }>(`select * from dialer_call_stats(now() - interval '1 day', now() + interval '1 day', null, 'Kintell')`));
    expect(kintell[0]).toMatchObject({ dials: 1 });
    expect(await as(TEAM1, () => rows(`select * from dialer_call_stats(now() - interval '1 day', now() + interval '1 day', null, 'Morfless')`))).toEqual([]);
    // The Campaigns metrics are the caller's own calls, even for admins.
    expect(await as(ADMIN, () => rows(`select * from dialer_call_stats(now() - interval '1 day', now() + interval '1 day')`))).toEqual([]);
    const perf = await as(ADMIN, () => rows<{ user_id: string; client_name: string; dials: number; connects: number }>(`select * from dialer_performance_stats(now() - interval '1 day', now() + interval '1 day')`));
    expect(perf).toContainEqual(expect.objectContaining({ user_id: TEAM1, client_name: 'Kintell', dials: 1, connects: 1 }));
    expect(await as(TEAM2, () => rows(`select * from dialer_performance_stats(now() - interval '1 day', now() + interval '1 day')`))).toEqual([]);
  });

  it('rep activity splits sessions on a 15-minute gap; pickup by time is admin-only', async () => {
    const at = (min: number) => `timestamptz '2026-10-20 09:00+11' + interval '${min} minutes'`;
    // Session 1: three calls 09:00, 09:02, 09:05 (each 60s). Session 2: one call at 10:00 (30s).
    await pg.exec(`insert into dialer_calls (campaign_id, user_id, started_at, ended_at, pickup_status) values
      ('${CAMPAIGN}', '${TEAM2}', ${at(0)}, ${at(1)}, 'Human Pickup'),
      ('${CAMPAIGN}', '${TEAM2}', ${at(2)}, ${at(3)}, 'Unanswered'),
      ('${CAMPAIGN}', '${TEAM2}', ${at(5)}, ${at(6)}, 'Failed'),
      ('${CAMPAIGN}', '${TEAM2}', ${at(60)}, ${at(60.5)}, 'Human Pickup')`);
    const range = `timestamptz '2026-10-20 00:00+11', timestamptz '2026-10-21 00:00+11'`;
    const [a] = await as(ADMIN, () => rows<{ user_id: string; dials: number; sessions: number; active_seconds: number }>(`select * from dialer_rep_activity(${range})`));
    // (6 min + 1 min wrap-up) + (30s + 1 min) = 510s.
    expect(a).toEqual({ user_id: TEAM2, dials: 4, sessions: 2, active_seconds: 510 });
    const byTime = await as(ADMIN, () => rows<{ dow: number; hour: number; dials: number; human: number }>(`select * from dialer_pickup_times(${range}) order by hour`));
    // Tuesday (isodow 2); the failed call is left out.
    expect(byTime).toEqual([
      { dow: 2, hour: 9, dials: 2, human: 1 },
      { dow: 2, hour: 10, dials: 1, human: 1 },
    ]);
    expect(await as(TEAM2, () => rows(`select * from dialer_rep_activity(${range})`))).toEqual([]);
    expect(await as(TEAM2, () => rows(`select * from dialer_pickup_times(${range})`))).toEqual([]);
    // The Performance page's team member filter.
    expect(await as(ADMIN, () => rows(`select * from dialer_pickup_times(${range}, null, '${TEAM2}') order by hour`))).toEqual(byTime);
    expect(await as(ADMIN, () => rows(`select * from dialer_pickup_times(${range}, null, '${ADMIN}')`))).toEqual([]);
    const trend = await as(ADMIN, () => rows(`select * from dialer_activity_trend(${range}, 'day', null, '${TEAM2}')`));
    expect(trend).toEqual([{ bucket: '2026-10-20', dials: 4, connects: 2, leads: 0, appointments: 0 }]);
    await pg.exec(`delete from dialer_calls where user_id = '${TEAM2}' and started_at::date = '2026-10-20'`);
  });
});

describe('editing a saved call', () => {
  it("re-saving an older call doesn't undo a newer call on the contact", async () => {
    const [k] = await rows<{ id: string }>(`insert into dialer_contacts (campaign_id, full_name, phone_e164) values ('${CAMPAIGN}', 'Edit me', '+61477700001') returning id`);
    const older = '20000000-0000-0000-0000-0000000000e1';
    const newer = '20000000-0000-0000-0000-0000000000e2';
    await pg.exec(`insert into dialer_calls (id, contact_id, campaign_id, user_id, started_at, phone_e164) values
      ('${older}', '${k.id}', '${CAMPAIGN}', '${TEAM1}', now() - interval '10 minutes', '+61477700001'),
      ('${newer}', '${k.id}', '${CAMPAIGN}', '${TEAM1}', now() - interval '5 minutes', '+61477700001')`);
    const save = (call: string, disposition: string, status: string, pickup: string) =>
      asServer(() => pg.query('select dialer_save_wrap_up($1, $2, $3, $4, $5, $6)', [call, TEAM1, pickup, disposition, 'n', status]));
    await save(older, 'No Answer', 'new', 'Machine Pickup');
    await save(newer, 'Not Interested', 'done', 'Human Pickup');
    // Correcting the older call's pickup status updates that call only.
    await save(older, 'No Answer', 'new', 'Unanswered');
    expect(await rows(`select pickup_status from dialer_calls where id = '${older}'`)).toEqual([{ pickup_status: 'Unanswered' }]);
    expect(await rows(`select status, last_disposition, attempts from dialer_contacts where id = '${k.id}'`)).toEqual([
      { status: 'done', last_disposition: 'Not Interested', attempts: 2 },
    ]);
    // The latest call can be edited, and moves the contact; attempts don't go up again.
    await save(newer, 'Callback', 'callback', 'Human Pickup');
    expect(await rows(`select status, last_disposition, attempts from dialer_contacts where id = '${k.id}'`)).toEqual([
      { status: 'callback', last_disposition: 'Callback', attempts: 2 },
    ]);
  });
});

describe('same-company history and scripts', () => {
  it('finds human pickups at the same company for the same client, by name or website', async () => {
    const add = async (campaign: string, name: string, phone: string, company: string | null, website: string | null) =>
      (await rows<{ id: string }>('insert into dialer_contacts (campaign_id, full_name, phone_e164, company, website, title) values ($1, $2, $3, $4, $5, $6) returning id', [campaign, name, phone, company, website, 'CEO']))[0].id;
    const shaun = await add(CAMPAIGN, 'Shaun', '+61477700011', 'Hunt St Pty Ltd', null);
    const viaSite = await add(CAMPAIGN, 'Sam', '+61477700012', 'Something else', 'https://www.huntst.com/about');
    const next = await add(CAMPAIGN, 'Next', '+61477700013', 'hunt st', 'huntst.com');
    const otherClient = await add(OTHER_CAMPAIGN, 'Morf', '+61477700014', 'Hunt St', null);
    await pg.exec(`insert into dialer_contacts (campaign_id, full_name, phone_e164, website) values ('${CAMPAIGN}', 'Sam site', '+61477700015', 'huntst.com')`);
    await pg.exec(`insert into dialer_calls (contact_id, campaign_id, user_id, agent_name, pickup_status, disposition, notes, started_at) values
      ('${shaun}', '${CAMPAIGN}', '${TEAM2}', 'T2', 'Human Pickup', 'Not Interested', 'Has self-recorded testimonials', now() - interval '2 days'),
      ('${viaSite}', '${CAMPAIGN}', '${TEAM2}', 'T2', 'Human Pickup', 'Callback', 'Call back Friday', now() - interval '1 day'),
      ('${shaun}', '${CAMPAIGN}', '${TEAM2}', 'T2', 'Machine Pickup', 'No Answer', null, now()),
      ('${otherClient}', '${OTHER_CAMPAIGN}', '${ADMIN}', 'A', 'Human Pickup', 'Not Interested', 'other client', now())`);
    // TEAM1 sees TEAM2's calls here (they can't read them directly), newest first; machine pickups and other clients are left out.
    const history = await as(TEAM1, () => rows<{ full_name: string; notes: string }>('select full_name, notes from dialer_company_history($1)', [next]));
    expect(history).toEqual([
      { full_name: 'Sam', notes: 'Call back Friday' },
      { full_name: 'Shaun', notes: 'Has self-recorded testimonials' },
    ]);
    // Shaun's company matches Next's name, but Next has no calls; Sam matches by website only, which Shaun has none of.
    expect(await as(TEAM1, () => rows('select * from dialer_company_history($1)', [shaun]))).toEqual([]);
    const [samSite] = await rows<{ id: string }>(`select id from dialer_contacts where full_name = 'Sam site'`);
    expect(await as(TEAM1, () => rows('select * from dialer_company_history($1)', [samSite.id]))).toEqual([
      { started_at: expect.anything(), agent_name: 'T2', full_name: 'Sam', title: 'CEO', disposition: 'Callback', notes: 'Call back Friday' },
    ]);
    await expect(as(TEAM1, () => pg.query('select * from dialer_company_history($1)', [otherClient]))).rejects.toThrow(/not assigned/);
  });

  it("scripts: admins manage them, reps read their clients' scripts only", async () => {
    await as(ADMIN, () => pg.query(`insert into dialer_scripts (airtable_client_id, client_name, name, body) values ('recKintell', 'Kintell', 'Opener', 'Hi {{first_name}}'), ('recMorfless', 'Morfless', 'M', 'x')`));
    expect(await as(TEAM1, () => rows<{ name: string }>('select name from dialer_scripts'))).toEqual([{ name: 'Opener' }]);
    await expect(as(TEAM1, () => pg.query(`insert into dialer_scripts (airtable_client_id, client_name, name) values ('recKintell', 'Kintell', 'Mine')`))).rejects.toThrow(/row-level security/);
    const [s] = await rows<{ id: string }>(`select id from dialer_scripts where name = 'Opener'`);
    await as(ADMIN, () => pg.query(`update dialer_campaigns set script_id = $1 where id = $2`, [s.id, CAMPAIGN]));
    await as(ADMIN, () => pg.query('delete from dialer_scripts where id = $1', [s.id]));
    expect(await rows(`select script_id from dialer_campaigns where id = '${CAMPAIGN}'`)).toEqual([{ script_id: null }]);
  });
});

describe('click-to-call', () => {
  it('logs a one-off call from the click-to-call number, for admins only', async () => {
    await pg.exec(`insert into dialer_phone_numbers (e164, is_click_to_call) values ('+61400000077', true)`);
    await expect(pg.query(`insert into dialer_phone_numbers (e164, is_click_to_call) values ('+61400000078', true)`)).rejects.toThrow(/unique/);
    const start = (id: string, user: string) =>
      asServer(async () => (await rows<{ r: Record<string, string> }>('select dialer_start_oneoff_call($1, $2, $3, $4, $5, $6, $7) as r', [id, user, '+61298765432', 'Jane Doe', 'Acme', 'Kintell', `CA-${id}`]))[0].r);
    const id = '20000000-0000-0000-0000-0000000000c1';
    expect(await start(id, ADMIN)).toEqual({ from: '+61400000077', to: '+61298765432' });
    expect(await start('20000000-0000-0000-0000-0000000000c2', TEAM1)).toEqual({ error: 'user' });
    const [call] = await rows<Record<string, unknown>>('select campaign_id, contact_id, campaign_name, client_name, full_name, company, from_number, user_id from dialer_calls where id = $1', [id]);
    expect(call).toEqual({ campaign_id: null, contact_id: null, campaign_name: 'Click-to-call', client_name: 'Kintell', full_name: 'Jane Doe', company: 'Acme', from_number: '+61400000077', user_id: ADMIN });
    await expect(as(TEAM1, () => pg.query('select dialer_start_oneoff_call($1, $2, $3, $4, $5, $6, $7)', [id, TEAM1, 'x', 'x', 'x', 'x', 'x']))).rejects.toThrow(/permission denied/);
  });
});

describe('AI call insights', () => {
  it('only admins can read them; only the server can queue and start runs', async () => {
    const [call] = await rows<{ id: string }>(
      `insert into dialer_calls (campaign_id, user_id, twilio_status, pickup_status, pickup_source, transcript) values ($1, $2, 'completed', 'Human Pickup', 'agent', 'Kai: Hi') returning id`,
      [CAMPAIGN, TEAM1],
    );
    await rows(`insert into dialer_calls (campaign_id, user_id, twilio_status, pickup_status, pickup_source) values ($1, $2, 'completed', 'Human Pickup', 'agent')`, [CAMPAIGN, TEAM1]);
    const queue = () => asServer(() => rows<{ call_id: string; has_transcript: boolean; analysed: boolean }>('select * from dialer_ai_insight_queue($1)', [CAMPAIGN]));
    const before = await queue();
    expect(before.filter((q) => q.has_transcript && !q.analysed).map((q) => q.call_id)).toContain(call.id);

    // Written by the server (service role, which bypasses RLS in Supabase; the stub role here doesn't, so insert directly).
    await pg.query(`insert into dialer_ai_call_insights (call_id, summary, positives, negatives, model) values ($1, 'S', '- good', '- bad', 'm')`, [call.id]);
    expect((await queue()).find((q) => q.call_id === call.id)?.analysed).toBe(true);
    expect(await as(ADMIN, () => rows('select summary from dialer_ai_call_insights where call_id = $1', [call.id]))).toEqual([{ summary: 'S' }]);
    expect(await as(TEAM1, () => rows('select * from dialer_ai_call_insights'))).toEqual([]);
    await expect(as(ADMIN, () => pg.query(`update dialer_ai_call_insights set summary = 'x'`))).resolves.toMatchObject({ affectedRows: 0 });
    expect(await as(ADMIN, () => rows('select * from dialer_ai_insight_runs'))).toEqual([]);
    await expect(as(ADMIN, () => pg.query('select dialer_ai_insight_queue($1)', [CAMPAIGN]))).rejects.toThrow(/permission denied/);

    // One run at a time per campaign.
    const start = () => asServer(async () => (await rows<{ ok: boolean }>('select dialer_ai_insight_start_run($1, $2, 3) as ok', [CAMPAIGN, ADMIN]))[0].ok);
    expect(await start()).toBe(true);
    expect(await start()).toBe(false);
    await pg.query(`update dialer_ai_insight_runs set finished_at = now() where campaign_id = $1`, [CAMPAIGN]);
    expect(await start()).toBe(true);
    await expect(as(ADMIN, () => pg.query('select dialer_ai_insight_start_run($1, $2, 1)', [CAMPAIGN, ADMIN]))).rejects.toThrow(/permission denied/);
  });
});

describe('caller numbers: rotation and warm-up', () => {
  const CAMP = '10000000-0000-0000-0000-0000000000a1';
  const OLD = '30000000-0000-0000-0000-0000000000a1';
  const NEW = '30000000-0000-0000-0000-0000000000a2';
  const pick = (to: string) => asServer(async () => (await rows<{ n: string | null }>('select dialer_pick_caller($1, $2) as n', [CAMP, to]))[0].n);
  // A dial from a number, `daysAgo` Sydney days back (0 = today).
  const dial = (from: string, to: string, daysAgo = 0) =>
    pg.query(
      `insert into dialer_calls (direction, campaign_id, from_number, to_number, started_at, twilio_status)
       values ('outbound', $1, $2, $3, ((now() at time zone 'Australia/Sydney')::date - $4::int)::timestamp at time zone 'Australia/Sydney' + interval '10 hours', 'completed')`,
      [CAMP, from, to, daysAgo],
    );

  it('rotates across the campaign numbers, caps new ones while they warm up, and never blocks', async () => {
    await pg.exec(`
      insert into dialer_campaigns (id, name, client_name, airtable_client_id) values ('${CAMP}', 'Rotation', 'Rotateco', 'recRot');
      insert into dialer_phone_numbers (id, e164, client_name, created_at) values
        ('${OLD}', '+61400000501', 'Rotateco', now() - interval '60 days'),
        ('${NEW}', '+61400000502', 'Rotateco', now());
    `);
    // No numbers chosen for the campaign: the client's oldest.
    expect(await pick('+61411000001')).toBe('+61400000501');

    await pg.exec(`insert into dialer_campaign_numbers (campaign_id, number_id) values ('${CAMP}', '${OLD}'), ('${CAMP}', '${NEW}')`);
    await dial('+61400000501', '+61411999999', 40); // the old number started dialling 40 days ago: warmed up
    for (let i = 0; i < 20; i++) await dial('+61400000501', `+614119000${String(i).padStart(2, '0')}`);
    // Old number: 20 today out of a nominal 150 (13%); new number: 0 of 30. The new one goes next.
    expect(await pick('+61411000002')).toBe('+61400000502');
    // The new number's usage counts against its cap of 30: after 4 dials (13%) it's level, after 5 the old one is next.
    for (let i = 0; i < 5; i++) await dial('+61400000502', `+614118000${i}`);
    expect(await pick('+61411000003')).toBe('+61400000501');

    // Same person, same number: someone last called from the new number is called from it again.
    expect(await pick('+6141180001')).toBe('+61400000502');

    const usage = await as(ADMIN, () => rows<{ e164: string; warmup_day: number; dials_today: number; daily_cap: number | null }>('select e164, warmup_day, dials_today, daily_cap from dialer_number_usage($1) order by e164', [[OLD, NEW]]));
    expect(usage).toEqual([
      { e164: '+61400000501', warmup_day: 41, dials_today: 20, daily_cap: null },
      { e164: '+61400000502', warmup_day: 1, dials_today: 5, daily_cap: 30 },
    ]);
    expect(await as(TEAM1, () => rows('select * from dialer_number_usage(null)'))).toEqual([]);

    // At its cap of 30 the new number is skipped, even for someone last called from it.
    for (let i = 5; i < 30; i++) await dial('+61400000502', `+614118100${String(i).padStart(2, '0')}`);
    expect(await pick('+6141180001')).toBe('+61400000501');

    // Every number at its cap: the oldest is used, so reps are never blocked.
    await pg.exec(`delete from dialer_campaign_numbers where campaign_id = '${CAMP}' and number_id = '${OLD}'`);
    expect(await pick('+61411000004')).toBe('+61400000502');
    await expect(as(ADMIN, () => pg.query('select dialer_pick_caller($1, $2)', [CAMP, 'x']))).rejects.toThrow(/permission denied/);
  });

  it('warms up over three weeks', async () => {
    expect((await rows<{ c: number[] }>('select array[dialer_warmup_cap(1), dialer_warmup_cap(7), dialer_warmup_cap(8), dialer_warmup_cap(14), dialer_warmup_cap(15), dialer_warmup_cap(21)] as c'))[0].c).toEqual([30, 30, 60, 60, 100, 100]);
    expect((await rows<{ c: number | null }>('select dialer_warmup_cap(22) as c'))[0].c).toBeNull();
  });
});

describe('companies', () => {
  const one = async <T>(sql: string, params: unknown[] = []) => (await rows<T>(sql, params))[0];

  it('reads domains, LinkedIn pages and headcounts', async () => {
    const r = await one<Record<string, string | null>>(`select
      dialer_domain('https://www.Acme.com.au/about?x=1') a, dialer_domain('acme.io') b, dialer_domain('not a site') c,
      dialer_linkedin_slug('https://www.linkedin.com/company/Acme-Co/about/') d, dialer_linkedin_slug('linkedin.com/in/jane') e`);
    expect(r).toEqual({ a: 'acme.com.au', b: 'acme.io', c: null, d: 'acme-co', e: null });
    const brackets = await one<{ b: (string | null)[] }>(`select array[
      dialer_size_bracket('7'), dialer_size_bracket('54'), dialer_size_bracket('1,200'), dialer_size_bracket('51-200'),
      dialer_size_bracket('11 to 50 employees'), dialer_size_bracket('10,001+'), dialer_size_bracket('50-100'),
      dialer_size_bracket('2.5k'), dialer_size_bracket('unknown'), dialer_size_bracket(null)] as b`);
    expect(brackets.b).toEqual(['1-10', '51-200', '1001-5000', '51-200', '11-50', '10001+', '51-200', '1001-5000', null, null]);
  });

  it('links contacts to one shared company by domain, else LinkedIn page, and keeps uploaded headcount', async () => {
    await pg.exec(`
      insert into dialer_contacts (campaign_id, full_name, phone_e164, company, website, company_linkedin, employee_count) values
        ('${CAMPAIGN}', 'Co A', '+61490000001', 'Acme', 'https://www.acme.com.au', 'https://linkedin.com/company/acme', '54'),
        ('${OTHER_CAMPAIGN}', 'Co B', '+61490000002', 'Acme Pty Ltd', 'acme.com.au/contact', null, null),
        ('${CAMPAIGN}', 'Co C', '+61490000003', 'Acme', null, 'https://www.linkedin.com/company/acme/', null),
        ('${CAMPAIGN}', 'Co D', '+61490000004', 'Nobody', null, null, null);
    `);
    const linked = await rows<{ full_name: string; company_id: string | null }>(`select full_name, company_id from dialer_contacts where full_name like 'Co %' order by full_name`);
    expect(linked[0].company_id).not.toBeNull();
    expect(linked[1].company_id).toBe(linked[0].company_id);
    expect(linked[2].company_id).toBe(linked[0].company_id);
    expect(linked[3].company_id).toBeNull();
    const co = await one<Record<string, unknown>>('select domain, linkedin_slug, name, headcount_raw, size_bracket, ai_status from dialer_companies where id = $1', [linked[0].company_id]);
    expect(co).toEqual({ domain: 'acme.com.au', linkedin_slug: 'acme', name: 'Acme', headcount_raw: '54', size_bracket: '51-200', ai_status: 'pending' });

    // A later upload with a range replaces the headcount.
    await pg.exec(`update dialer_contacts set employee_count = '11-50' where full_name = 'Co B'`);
    expect((await one<{ s: string }>('select size_bracket s from dialer_companies where id = $1', [linked[0].company_id])).s).toBe('11-50');
  });

  it('only the server takes companies to label, and admins alone can read them', async () => {
    await expect(as(ADMIN, () => pg.query('select * from dialer_claim_companies(5)'))).rejects.toThrow();
    const claimed = await asServer(() => rows<{ domain: string; ai_status: string }>('select domain, ai_status from dialer_claim_companies(50)'));
    expect(claimed).toContainEqual({ domain: 'acme.com.au', ai_status: 'working' });
    expect(claimed.every((c) => c.ai_status === 'working')).toBe(true);
    // Taken companies aren't handed out again (until a run has held them 20 minutes).
    expect(await asServer(() => rows('select * from dialer_claim_companies(50)'))).toEqual([]);
    expect((await as(ADMIN, () => rows('select id from dialer_companies'))).length).toBe(claimed.length);
    expect(await as(TEAM1, () => rows('select id from dialer_companies'))).toEqual([]);
    await pg.exec(`delete from dialer_contacts where full_name like 'Co %'; update dialer_companies set ai_status = 'pending';`);
  });
});

describe('company headcount', () => {
  it('marks uploaded headcounts, and the headcount job only takes LinkedIn companies without one (server only)', async () => {
    await pg.exec(`
      insert into dialer_contacts (campaign_id, full_name, phone_e164, company, website, company_linkedin, employee_count) values
        ('${CAMPAIGN}', 'Hc A', '+61491000001', 'Alpha', 'alpha.io', 'https://linkedin.com/company/alpha', '12'),
        ('${CAMPAIGN}', 'Hc B', '+61491000002', 'Beta', 'beta.io', 'https://linkedin.com/company/beta', null),
        ('${CAMPAIGN}', 'Hc C', '+61491000003', 'Gamma', 'gamma.io', null, null);
    `);
    const src = await rows<{ domain: string; headcount_source: string | null }>(`select domain, headcount_source from dialer_companies where domain in ('alpha.io','beta.io') order by domain`);
    expect(src).toEqual([{ domain: 'alpha.io', headcount_source: 'upload' }, { domain: 'beta.io', headcount_source: null }]);
    await expect(as(ADMIN, () => pg.query('select * from dialer_claim_headcount(5)'))).rejects.toThrow();
    const claimed = await asServer(() => rows<{ domain: string }>('select domain from dialer_claim_headcount(50)'));
    expect(claimed.map((c) => c.domain)).toContain('beta.io');
    expect(claimed.map((c) => c.domain)).not.toContain('alpha.io');
    expect(claimed.map((c) => c.domain)).not.toContain('gamma.io');
    expect(await asServer(() => rows('select * from dialer_claim_headcount(50)'))).toEqual([]);
    await pg.exec(`delete from dialer_contacts where full_name like 'Hc %'`);
  });

  it('looks up headcounts for one campaign when asked, and reports its coverage to admins', async () => {
    const one = async <T>(sql: string) => (await rows<T>(sql))[0];
    const coverage = () => as(ADMIN, () => one<Record<string, number>>(`select * from dialer_company_coverage('${CAMPAIGN}')`));
    const before = await coverage();
    await pg.exec(`
      insert into dialer_contacts (campaign_id, full_name, phone_e164, company, website, company_linkedin, employee_count) values
        ('${CAMPAIGN}', 'Cv A', '+61492000001', 'Delta', 'delta.io', 'https://linkedin.com/company/delta', '40'),
        ('${CAMPAIGN}', 'Cv B', '+61492000002', 'Echo', 'echo.io', 'https://linkedin.com/company/echo', null),
        ('${CAMPAIGN}', 'Cv C', '+61492000003', 'Nobody', null, null, null),
        ('${OTHER_CAMPAIGN}', 'Cv D', '+61492000004', 'Fox', 'fox.io', 'https://linkedin.com/company/fox', null);
      update dialer_companies set ai_status = 'done', summary = 'x' where domain in ('delta.io', 'echo.io');
      update dialer_companies set icypeas_status = null where domain in ('echo.io', 'fox.io');
    `);
    const after = await coverage();
    const added = Object.fromEntries(Object.keys(after).map((k) => [k, after[k] - before[k]]));
    expect(added).toMatchObject({ contacts: 3, contacts_with_company: 2, companies: 2, summarised: 2, sized: 1, complete: 1, headcount_lookable: 1 });
    await expect(as(TEAM1, () => pg.query(`select * from dialer_company_coverage('${CAMPAIGN}')`))).rejects.toThrow();
    // Only this campaign's companies are taken (not Fox, from the other campaign).
    const claimed = await asServer(() => rows<{ domain: string }>(`select domain from dialer_claim_headcount(50, '${CAMPAIGN}')`));
    expect(claimed.map((c) => c.domain)).toContain('echo.io');
    expect(claimed.map((c) => c.domain)).not.toContain('fox.io');
    expect((await coverage()).headcount_running).toBe(claimed.length);
    await pg.exec(`delete from dialer_contacts where full_name like 'Cv %'`);
  });
});
