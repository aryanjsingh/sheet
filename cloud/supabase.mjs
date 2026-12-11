// Zero-dependency Supabase client for Sheet Cloud Auth, Teams (PostgREST), and Design Storage.
import { createHash, randomBytes } from 'node:crypto';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ROLES = new Set(['admin', 'member']);

export const validUuid = v => typeof v === 'string' && UUID.test(v);
export const validEmail = v => typeof v === 'string' && v.length <= 254 && EMAIL.test(v.trim());
export const validTeamName = v => typeof v === 'string' && v.trim().length >= 1 && v.trim().length <= 80 && !/[\u0000-\u001f\u007f]/.test(v);

const fail = (message, status = 400) => Object.assign(Error(message), { status });

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const randomChars = len => {
  const bytes = randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
};
const generateTeamCode = () => `TM-${randomChars(6)}`;
const generatePasscode = () => `${randomChars(4)}-${randomChars(4)}`;
const normalizeTeamCode = v => {
  const raw = String(v || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!raw) return '';
  return raw.startsWith('TM-') ? raw : `TM-${raw.replace(/^TM/, '')}`;
};
const normalizePasscode = v => {
  const raw = String(v || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (raw.length !== 8) return '';
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
};

const slugify = name => {
  const base = String(name || 'team')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 44) || 'team';
  return `${base}-${randomBytes(3).toString('hex')}`;
};

const userDisplayName = u => {
  const meta = u?.user_metadata || {};
  const candidate = meta.name || meta.full_name || meta.display_name || '';
  if (typeof candidate === 'string' && candidate.trim()) return candidate.trim().slice(0, 100);
  const email = typeof u?.email === 'string' ? u.email : '';
  return (email.split('@')[0] || 'User').slice(0, 100);
};

const normalizeUser = u => ({
  id: u.id,
  email: u.email || '',
  name: userDisplayName(u),
});

const normalizeSession = data => {
  if (!data?.access_token || !data?.user?.id) throw fail('Invalid authentication response', 502);
  const expiresAt = typeof data.expires_at === 'number'
    ? data.expires_at
    : Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600);
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || '',
    expiresAt,
    user: normalizeUser(data.user),
  };
};

async function readErrorMessage(response, fallback) {
  try {
    const data = await response.json();
    const msg = data?.msg || data?.error_description || data?.message || data?.error;
    if (typeof msg === 'string' && msg.trim()) return msg.trim().slice(0, 200);
  } catch {}
  return fallback;
}

export function createSupabase({
  url = process.env.SUPABASE_URL,
  anonKey = process.env.SUPABASE_ANON_KEY,
  serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY,
  bucket = process.env.SUPABASE_STORAGE_BUCKET || 'sheet-designs',
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!url || !anonKey || !serviceRoleKey) return null;
  const base = url.replace(/\/+$/, '');
  const userCache = new Map();
  const membershipCache = new Map();
  const USER_TTL = 30_000;
  const MEMBER_TTL = 15_000;

  const restHeaders = (extra = {}) => ({
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json',
    ...extra,
  });

  async function rest(pathname, { method = 'GET', body, prefer } = {}) {
    const headers = restHeaders(prefer ? { Prefer: prefer } : {});
    const res = await fetchImpl(`${base}/rest/v1/${pathname}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const msg = await readErrorMessage(res, `Database request failed (HTTP ${res.status})`);
      throw fail(msg, res.status >= 400 && res.status < 500 ? res.status : 502);
    }
    if (res.status === 204) return null;
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  function invalidateMembership(teamId, userId) {
    if (teamId && userId) membershipCache.delete(`${teamId}:${userId}`);
    else if (teamId) {
      for (const k of membershipCache.keys()) if (k.startsWith(`${teamId}:`)) membershipCache.delete(k);
    } else {
      membershipCache.clear();
    }
  }

  async function getUser(accessToken) {
    if (typeof accessToken !== 'string' || accessToken.length < 20) return null;
    const key = createHash('sha256').update(accessToken).digest('hex');
    const cached = userCache.get(key);
    if (cached && cached.expires > Date.now()) return cached.user;
    const res = await fetchImpl(`${base}/auth/v1/user`, {
      headers: { apikey: anonKey, Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401 || res.status === 403) {
      userCache.delete(key);
      return null;
    }
    if (!res.ok) throw fail('Authentication service unavailable', 502);
    const raw = await res.json();
    if (!raw?.id) return null;
    const user = normalizeUser(raw);
    if (userCache.size > 2000) userCache.clear();
    userCache.set(key, { user, expires: Date.now() + USER_TTL });
    return user;
  }

  async function signInWithPassword(email, password) {
    if (!validEmail(email)) throw fail('Enter a valid email address', 400);
    if (typeof password !== 'string' || password.length < 8) throw fail('Password must be at least 8 characters', 400);
    const res = await fetchImpl(`${base}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { apikey: anonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: email.trim().toLowerCase(), password }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const msg = await readErrorMessage(res, 'Incorrect email or password');
      throw fail(msg, res.status === 400 || res.status === 401 ? 401 : res.status);
    }
    return normalizeSession(await res.json());
  }

  async function signUp(email, password, name) {
    if (!validEmail(email)) throw fail('Enter a valid email address', 400);
    if (typeof password !== 'string' || password.length < 8) throw fail('Password must be at least 8 characters', 400);
    const cleanEmail = email.trim().toLowerCase();
    const cleanName = typeof name === 'string' && name.trim()
      ? name.trim().slice(0, 100)
      : cleanEmail.split('@')[0].slice(0, 100);
    // Create confirmed account via admin API so free-tier 2-email/hr SMTP limits never block sign-ups.
    const createRes = await fetchImpl(`${base}/auth/v1/admin/users`, {
      method: 'POST',
      headers: restHeaders(),
      body: JSON.stringify({
        email: cleanEmail,
        password,
        email_confirm: true,
        user_metadata: { name: cleanName },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!createRes.ok) {
      const msg = await readErrorMessage(createRes, 'Could not create account');
      const status = createRes.status === 422 || /already|exists|registered/i.test(msg) ? 409 : 400;
      throw fail(status === 409 ? 'An account with this email already exists. Try signing in.' : msg, status);
    }
    return signInWithPassword(cleanEmail, password);
  }

  async function sendEmailOtp(email, name) {
    if (!validEmail(email)) throw fail('Enter a valid email address', 400);
    const cleanEmail = email.trim().toLowerCase();
    const cleanName = typeof name === 'string' && name.trim() ? name.trim().slice(0, 100) : undefined;
    const res = await fetchImpl(`${base}/auth/v1/otp`, {
      method: 'POST',
      headers: { apikey: anonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: cleanEmail,
        create_user: true,
        ...(cleanName ? { data: { name: cleanName } } : {}),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const msg = await readErrorMessage(res, 'Could not send verification code');
      const status = res.status === 429 ? 429 : res.status >= 400 && res.status < 500 ? res.status : 502;
      throw fail(
        status === 429
          ? 'Email rate limit reached. Connect custom SMTP (e.g. Resend) in Supabase or sign in with password.'
          : msg,
        status
      );
    }
    return { sent: true, email: cleanEmail };
  }

  async function verifyEmailOtp(email, token) {
    if (!validEmail(email)) throw fail('Enter a valid email address', 400);
    const code = String(token || '').replace(/\s+/g, '');
    if (!/^\d{6,8}$/.test(code)) throw fail('Enter the 6-digit code from your email', 400);
    const res = await fetchImpl(`${base}/auth/v1/verify`, {
      method: 'POST',
      headers: { apikey: anonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: email.trim().toLowerCase(),
        token: code,
        type: 'email',
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const msg = await readErrorMessage(res, 'Invalid or expired verification code');
      throw fail(msg, res.status === 400 || res.status === 401 || res.status === 403 ? 401 : res.status);
    }
    return normalizeSession(await res.json());
  }

  async function getAuthSettings() {
    const res = await fetchImpl(`${base}/auth/v1/settings`, {
      headers: { apikey: anonKey },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { github: false, email: true };
    const data = await res.json().catch(() => ({}));
    return {
      github: Boolean(data?.external?.github),
      email: data?.external?.email !== false,
    };
  }

  function oauthUrl(provider, redirectTo) {
    const u = new URL(`${base}/auth/v1/authorize`);
    u.searchParams.set('provider', provider);
    if (redirectTo) u.searchParams.set('redirect_to', redirectTo);
    return u.toString();
  }

  async function refreshSession(refreshToken) {
    if (typeof refreshToken !== 'string' || refreshToken.length < 8) throw fail('Invalid refresh token', 401);
    const res = await fetchImpl(`${base}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: { apikey: anonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: refreshToken }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const msg = await readErrorMessage(res, 'Session expired. Sign in again.');
      throw fail(msg, 401);
    }
    return normalizeSession(await res.json());
  }

  async function listUserTeams(userId) {
    if (!validUuid(userId)) return [];
    const rows = await rest(
      `team_members?user_id=eq.${encodeURIComponent(userId)}&select=role,joined_at,team:teams(id,name,slug,team_code,created_at)&order=joined_at.asc`
    );
    return (rows || [])
      .filter(r => r.team)
      .map(r => ({
        id: r.team.id,
        name: r.team.name,
        slug: r.team.slug,
        teamCode: r.team.team_code,
        role: r.role,
        createdAt: r.team.created_at,
        joinedAt: r.joined_at,
      }));
  }

  async function getMembership(teamId, userId) {
    if (!validUuid(teamId) || !validUuid(userId)) return null;
    const key = `${teamId}:${userId}`;
    const cached = membershipCache.get(key);
    if (cached && cached.expires > Date.now()) return cached.value;
    const rows = await rest(
      `team_members?team_id=eq.${encodeURIComponent(teamId)}&user_id=eq.${encodeURIComponent(userId)}&select=team_id,user_id,role,email,display_name,team:teams(id,name,slug,team_code,passcode)&limit=1`
    );
    const row = rows?.[0];
    const value = row && row.team ? {
      teamId: row.team_id,
      userId: row.user_id,
      role: row.role,
      email: row.email,
      displayName: row.display_name,
      teamName: row.team.name,
      teamSlug: row.team.slug,
      teamCode: row.team.team_code,
    } : null;
    if (membershipCache.size > 4000) membershipCache.clear();
    membershipCache.set(key, { value, expires: Date.now() + MEMBER_TTL });
    return value;
  }

  async function createTeam(user, name) {
    const cleanName = typeof name === 'string' && name.trim() ? name.trim() : `${user.name || 'My'}'s Team`;
    if (!validTeamName(cleanName)) throw fail('Team name must be 1–80 characters', 400);
    const teamCode = generateTeamCode();
    const passcode = generatePasscode();
    const created = await rest('teams', {
      method: 'POST',
      prefer: 'return=representation',
      body: {
        name: cleanName,
        slug: slugify(cleanName),
        team_code: teamCode,
        passcode,
        passcode_created_at: new Date().toISOString(),
        created_by: user.id,
      },
    });
    const team = created?.[0];
    if (!team?.id) throw fail('Failed to create team', 502);
    await rest('team_members', {
      method: 'POST',
      prefer: 'return=minimal',
      body: {
        team_id: team.id,
        user_id: user.id,
        email: user.email || '',
        display_name: user.name || '',
        role: 'owner',
      },
    });
    invalidateMembership(team.id, user.id);
    return {
      id: team.id,
      name: team.name,
      slug: team.slug,
      teamCode: team.team_code,
      passcode: team.passcode,
      role: 'owner',
      createdAt: team.created_at,
    };
  }

  async function listTeamMembers(teamId, actorId) {
    const actor = await getMembership(teamId, actorId);
    if (!actor) throw fail('Not a member of this team', 403);
    const canManage = actor.role === 'owner' || actor.role === 'admin';
    const [teamRows, members, invites] = await Promise.all([
      rest(`teams?id=eq.${encodeURIComponent(teamId)}&select=id,name,slug,team_code,passcode,passcode_used_at&limit=1`),
      rest(`team_members?team_id=eq.${encodeURIComponent(teamId)}&select=user_id,email,display_name,role,joined_at&order=joined_at.asc`),
      rest(`team_invites?team_id=eq.${encodeURIComponent(teamId)}&accepted_at=is.null&expires_at=gt.${encodeURIComponent(new Date().toISOString())}&select=id,email,token,role,created_at,expires_at&order=created_at.desc`),
    ]);
    const teamRow = teamRows?.[0];
    return {
      team: {
        id: actor.teamId,
        name: teamRow?.name || actor.teamName,
        slug: teamRow?.slug || actor.teamSlug,
        teamCode: teamRow?.team_code || actor.teamCode || '',
      },
      passcode: canManage ? (teamRow?.passcode || null) : null,
      passcodeUsedAt: canManage ? (teamRow?.passcode_used_at || null) : null,
      role: actor.role,
      members: (members || []).map(m => ({
        userId: m.user_id,
        email: m.email,
        name: m.display_name || m.email.split('@')[0] || 'Member',
        role: m.role,
        joinedAt: m.joined_at,
      })),
      invites: (invites || []).map(i => ({
        id: i.id,
        email: i.email,
        token: i.token,
        role: i.role,
        createdAt: i.created_at,
        expiresAt: i.expires_at,
      })),
    };
  }

  async function regeneratePasscode(teamId, actorId) {
    const actor = await getMembership(teamId, actorId);
    if (!actor || (actor.role !== 'owner' && actor.role !== 'admin')) {
      throw fail('Only team owners and admins can regenerate the passcode', 403);
    }
    const passcode = generatePasscode();
    const updated = await rest(`teams?id=eq.${encodeURIComponent(teamId)}`, {
      method: 'PATCH',
      prefer: 'return=representation',
      body: {
        passcode,
        passcode_created_at: new Date().toISOString(),
        passcode_used_at: null,
      },
    });
    const row = updated?.[0];
    if (!row?.id) throw fail('Team not found', 404);
    return { teamId: row.id, teamCode: row.team_code, passcode: row.passcode };
  }

  async function joinTeamWithPasscode(user, { teamCode, passcode }) {
    const code = normalizeTeamCode(teamCode);
    const pass = normalizePasscode(passcode);
    if (!/^TM-[A-Z0-9]{6}$/.test(code)) throw fail('Enter a valid Team ID (e.g. TM-XXXXXX)', 400);
    if (!pass) throw fail('Enter a valid 8-character Team Passcode', 400);
    // Atomically consume the one-time passcode so at most one member can join per passcode.
    const consumed = await rest(
      `teams?team_code=eq.${encodeURIComponent(code)}&passcode=eq.${encodeURIComponent(pass)}&passcode=not.is.null`,
      {
        method: 'PATCH',
        prefer: 'return=representation',
        body: { passcode: null, passcode_used_at: new Date().toISOString() },
      }
    );
    const team = consumed?.[0];
    if (!team?.id) {
      throw fail('Invalid Team ID or passcode. Passcodes are one-time use — ask your team owner to regenerate one.', 401);
    }
    const existing = await getMembership(team.id, user.id);
    if (!existing) {
      await rest('team_members', {
        method: 'POST',
        prefer: 'return=minimal',
        body: {
          team_id: team.id,
          user_id: user.id,
          email: user.email || '',
          display_name: user.name || '',
          role: 'member',
        },
      });
    }
    invalidateMembership(team.id, user.id);
    return {
      id: team.id,
      name: team.name,
      slug: team.slug,
      teamCode: team.team_code,
      role: existing?.role || 'member',
    };
  }

  async function createInvite(teamId, actorId, { email = null, role = 'member' } = {}) {
    const actor = await getMembership(teamId, actorId);
    if (!actor) throw fail('Not a member of this team', 403);
    if (actor.role !== 'owner' && actor.role !== 'admin') throw fail('Only team owners and admins can invite members', 403);
    const cleanRole = ROLES.has(role) ? role : 'member';
    const cleanEmail = email && String(email).trim() ? String(email).trim().toLowerCase() : null;
    if (cleanEmail && !validEmail(cleanEmail)) throw fail('Enter a valid email address', 400);
    const token = randomBytes(24).toString('base64url');
    const created = await rest('team_invites', {
      method: 'POST',
      prefer: 'return=representation',
      body: {
        team_id: teamId,
        email: cleanEmail,
        token,
        role: cleanRole,
        created_by: actorId,
      },
    });
    const invite = created?.[0];
    if (!invite?.id) throw fail('Could not create invite', 502);
    return {
      id: invite.id,
      teamId: invite.team_id,
      teamName: actor.teamName,
      email: invite.email,
      token: invite.token,
      role: invite.role,
      createdAt: invite.created_at,
      expiresAt: invite.expires_at,
    };
  }

  async function getInviteInfo(token) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(token)) return null;
    const rows = await rest(
      `team_invites?token=eq.${encodeURIComponent(token)}&select=id,team_id,email,role,expires_at,accepted_at,team:teams(id,name,slug)&limit=1`
    );
    const row = rows?.[0];
    if (!row || !row.team) return null;
    const expired = new Date(row.expires_at).getTime() <= Date.now();
    return {
      id: row.id,
      teamId: row.team.id,
      teamName: row.team.name,
      email: row.email,
      role: row.role,
      expired,
      accepted: Boolean(row.accepted_at),
    };
  }

  async function acceptInvite(token, user) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(token)) throw fail('Invalid invite link', 400);
    const rows = await rest(
      `team_invites?token=eq.${encodeURIComponent(token)}&select=id,team_id,email,role,expires_at,accepted_at,team:teams(id,name,slug)&limit=1`
    );
    const invite = rows?.[0];
    if (!invite || !invite.team) throw fail('Invite link was not found', 404);
    if (invite.accepted_at) throw fail('This invite has already been used', 410);
    if (new Date(invite.expires_at).getTime() <= Date.now()) throw fail('This invite link has expired', 410);
    if (invite.email && invite.email.toLowerCase() !== (user.email || '').toLowerCase()) {
      throw fail(`This invite was sent to ${invite.email}`, 403);
    }
    const existing = await getMembership(invite.team_id, user.id);
    if (!existing) {
      await rest('team_members', {
        method: 'POST',
        prefer: 'return=minimal',
        body: {
          team_id: invite.team_id,
          user_id: user.id,
          email: user.email || '',
          display_name: user.name || '',
          role: ROLES.has(invite.role) ? invite.role : 'member',
        },
      });
    }
    await rest(`team_invites?id=eq.${encodeURIComponent(invite.id)}`, {
      method: 'PATCH',
      prefer: 'return=minimal',
      body: { accepted_at: new Date().toISOString(), accepted_by: user.id },
    });
    invalidateMembership(invite.team_id, user.id);
    return {
      id: invite.team.id,
      name: invite.team.name,
      slug: invite.team.slug,
      role: existing?.role || invite.role,
    };
  }

  async function revokeInvite(teamId, actorId, inviteId) {
    if (!validUuid(inviteId)) throw fail('Invalid invite ID', 400);
    const actor = await getMembership(teamId, actorId);
    if (!actor || (actor.role !== 'owner' && actor.role !== 'admin')) {
      throw fail('Only team owners and admins can revoke invites', 403);
    }
    await rest(`team_invites?id=eq.${encodeURIComponent(inviteId)}&team_id=eq.${encodeURIComponent(teamId)}`, {
      method: 'DELETE',
      prefer: 'return=minimal',
    });
  }

  async function removeMember(teamId, actorId, targetUserId) {
    if (!validUuid(targetUserId)) throw fail('Invalid user ID', 400);
    const actor = await getMembership(teamId, actorId);
    if (!actor) throw fail('Not a member of this team', 403);
    const target = await getMembership(teamId, targetUserId);
    if (!target) throw fail('Member not found', 404);
    if (target.role === 'owner') throw fail('Team owners cannot be removed', 403);
    if (actorId !== targetUserId && actor.role !== 'owner' && actor.role !== 'admin') {
      throw fail('Only team owners and admins can remove members', 403);
    }
    await rest(`team_members?team_id=eq.${encodeURIComponent(teamId)}&user_id=eq.${encodeURIComponent(targetUserId)}`, {
      method: 'DELETE',
      prefer: 'return=minimal',
    });
    invalidateMembership(teamId, targetUserId);
  }

  async function ping() {
    await rest('teams?select=id&limit=1');
  }

  // Storage helpers (bucket: sheet-designs)
  const encodePath = key => key.split('/').map(encodeURIComponent).join('/');

  async function putObject(key, bytes, contentType = 'application/octet-stream') {
    const res = await fetchImpl(`${base}/storage/v1/object/${encodeURIComponent(bucket)}/${encodePath(key)}`, {
      method: 'POST',
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        'Content-Type': contentType,
        'x-upsert': 'true',
      },
      body: bytes,
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const msg = await readErrorMessage(res, `Storage upload failed (HTTP ${res.status})`);
      throw fail(msg, 502);
    }
  }

  async function getObject(key) {
    const res = await fetchImpl(`${base}/storage/v1/object/${encodeURIComponent(bucket)}/${encodePath(key)}`, {
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 404 || res.status === 400) return null;
    if (!res.ok) throw fail(`Storage read failed (HTTP ${res.status})`, 502);
    return Buffer.from(await res.arrayBuffer());
  }

  async function deleteObject(key) {
    const res = await fetchImpl(`${base}/storage/v1/object/${encodeURIComponent(bucket)}/${encodePath(key)}`, {
      method: 'DELETE',
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok && res.status !== 404 && res.status !== 400) {
      throw fail(`Storage delete failed (HTTP ${res.status})`, 502);
    }
  }

  async function listObjects(prefix) {
    const out = [];
    let offset = 0;
    const limit = 100;
    while (true) {
      const res = await fetchImpl(`${base}/storage/v1/object/list/${encodeURIComponent(bucket)}`, {
        method: 'POST',
        headers: restHeaders(),
        body: JSON.stringify({ prefix, limit, offset, sortBy: { column: 'name', order: 'asc' } }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw fail(`Storage list failed (HTTP ${res.status})`, 502);
      const batch = await res.json();
      if (!Array.isArray(batch) || batch.length === 0) break;
      for (const item of batch) {
        if (item?.name && item.id) out.push(item.name);
      }
      if (batch.length < limit) break;
      offset += limit;
    }
    return out;
  }

  return {
    getUser,
    signUp,
    signInWithPassword,
    sendEmailOtp,
    verifyEmailOtp,
    getAuthSettings,
    oauthUrl,
    refreshSession,
    listUserTeams,
    getMembership,
    createTeam,
    listTeamMembers,
    regeneratePasscode,
    joinTeamWithPasscode,
    createInvite,
    getInviteInfo,
    acceptInvite,
    revokeInvite,
    removeMember,
    ping,
    storage: { putObject, getObject, deleteObject, listObjects },
  };
}
