import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { startCloud } from '../cloud/server.mjs';
import { newFile } from '../src/core/document.mjs';

function createMockSupabase() {
  const users = new Map();       // email -> { id, email, password, name }
  const tokens = new Map();      // accessToken -> user
  const refreshes = new Map();   // refreshToken -> user
  const teams = new Map();       // teamId -> { id, name, slug, createdAt }
  const members = new Map();     // teamId -> Map(userId -> { userId, email, name, role, joinedAt })
  const invites = new Map();     // token -> { id, teamId, email, token, role, createdAt, expiresAt, acceptedAt }
  const objects = new Map();     // storage key -> Buffer

  const otps = new Map();        // email -> code
  const issue = user => {
    const accessToken = `tok_${randomUUID().replace(/-/g, '')}`;
    const refreshToken = `ref_${randomUUID().replace(/-/g, '')}`;
    tokens.set(accessToken, user);
    refreshes.set(refreshToken, user);
    return { accessToken, refreshToken, expiresAt: Math.floor(Date.now() / 1000) + 3600, user: { id: user.id, email: user.email, name: user.name } };
  };

  return {
    objects,
    async getUser(tok) { const u = tokens.get(tok); return u ? { id: u.id, email: u.email, name: u.name } : null; },
    async signUp(email, password, name) {
      const e = email.trim().toLowerCase();
      if (users.has(e)) throw Object.assign(Error('An account with this email already exists'), { status: 409 });
      const user = { id: randomUUID(), email: e, password, name: name || e.split('@')[0] };
      users.set(e, user);
      return issue(user);
    },
    async signInWithPassword(email, password) {
      const u = users.get(email.trim().toLowerCase());
      if (!u || u.password !== password) throw Object.assign(Error('Incorrect email or password'), { status: 401 });
      return issue(u);
    },
    async sendEmailOtp(email) {
      const e = email.trim().toLowerCase();
      otps.set(e, '123456');
      return { sent: true, email: e };
    },
    async verifyEmailOtp(email, token) {
      const e = email.trim().toLowerCase();
      if (otps.get(e) !== token) throw Object.assign(Error('Invalid code'), { status: 401 });
      otps.delete(e);
      let user = users.get(e);
      if (!user) { user = { id: randomUUID(), email: e, password: '', name: e.split('@')[0] }; users.set(e, user); }
      return issue(user);
    },
    async refreshSession(ref) {
      const u = refreshes.get(ref);
      if (!u) throw Object.assign(Error('Session expired'), { status: 401 });
      return issue(u);
    },
    async listUserTeams(userId) {
      const out = [];
      for (const [tid, m] of members) {
        const row = m.get(userId);
        if (row) { const t = teams.get(tid); out.push({ id: t.id, name: t.name, slug: t.slug, role: row.role, createdAt: t.createdAt }); }
      }
      return out;
    },
    async getMembership(teamId, userId) {
      const row = members.get(teamId)?.get(userId);
      const t = teams.get(teamId);
      if (!row || !t) return null;
      return { teamId, userId, role: row.role, email: row.email, displayName: row.name, teamName: t.name, teamSlug: t.slug };
    },
    async createTeam(user, name) {
      const id = randomUUID();
      const teamCode = `TM-${id.replace(/-/g, '').slice(0, 6).toUpperCase()}`;
      const passcode = `${id.replace(/-/g, '').slice(6, 10).toUpperCase()}-${id.replace(/-/g, '').slice(10, 14).toUpperCase()}`;
      const team = { id, name: name.trim(), slug: `${name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${id.slice(0, 6)}`, teamCode, passcode, createdAt: new Date().toISOString() };
      teams.set(id, team);
      members.set(id, new Map([[user.id, { userId: user.id, email: user.email, name: user.name, role: 'owner', joinedAt: team.createdAt }]]));
      return { ...team, role: 'owner' };
    },
    async regeneratePasscode(teamId, actorId) {
      const actor = await this.getMembership(teamId, actorId);
      if (!actor || (actor.role !== 'owner' && actor.role !== 'admin')) throw Object.assign(Error('Forbidden'), { status: 403 });
      const t = teams.get(teamId);
      const r = randomUUID().replace(/-/g, '').toUpperCase();
      t.passcode = `${r.slice(0, 4)}-${r.slice(4, 8)}`;
      return { teamId: t.id, teamCode: t.teamCode, passcode: t.passcode };
    },
    async joinTeamWithPasscode(user, { teamCode, passcode }) {
      const code = String(teamCode || '').trim().toUpperCase();
      const pass = String(passcode || '').trim().toUpperCase();
      const t = [...teams.values()].find(x => x.teamCode === code && x.passcode && x.passcode === pass);
      if (!t) throw Object.assign(Error('Invalid Team ID or passcode'), { status: 401 });
      t.passcode = null; // one-time use!
      members.get(t.id).set(user.id, { userId: user.id, email: user.email, name: user.name, role: 'member', joinedAt: new Date().toISOString() });
      return { id: t.id, name: t.name, slug: t.slug, teamCode: t.teamCode, role: 'member' };
    },
    async listTeamMembers(teamId, actorId) {
      const actor = await this.getMembership(teamId, actorId);
      if (!actor) throw Object.assign(Error('Not a member'), { status: 403 });
      const activeInvites = [...invites.values()].filter(i => i.teamId === teamId && !i.acceptedAt && Date.parse(i.expiresAt) > Date.now());
      return { team: { id: teamId, name: actor.teamName, slug: actor.teamSlug }, role: actor.role, members: [...members.get(teamId).values()], invites: activeInvites };
    },
    async createInvite(teamId, actorId, { email = null, role = 'member' } = {}) {
      const actor = await this.getMembership(teamId, actorId);
      if (!actor || (actor.role !== 'owner' && actor.role !== 'admin')) throw Object.assign(Error('Forbidden'), { status: 403 });
      const inv = { id: randomUUID(), teamId, teamName: actor.teamName, email: email ? email.toLowerCase() : null, token: `inv_${randomUUID().replace(/-/g, '')}`, role, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86400_000).toISOString(), acceptedAt: null };
      invites.set(inv.token, inv);
      return inv;
    },
    async getInviteInfo(token) {
      const inv = invites.get(token);
      if (!inv) return null;
      return { id: inv.id, teamId: inv.teamId, teamName: inv.teamName, email: inv.email, role: inv.role, expired: Date.parse(inv.expiresAt) <= Date.now(), accepted: Boolean(inv.acceptedAt) };
    },
    async acceptInvite(token, user) {
      const inv = invites.get(token);
      if (!inv) throw Object.assign(Error('Invite not found'), { status: 404 });
      if (inv.acceptedAt) throw Object.assign(Error('Already used'), { status: 410 });
      if (inv.email && inv.email !== user.email.toLowerCase()) throw Object.assign(Error('Wrong email'), { status: 403 });
      members.get(inv.teamId).set(user.id, { userId: user.id, email: user.email, name: user.name, role: inv.role, joinedAt: new Date().toISOString() });
      inv.acceptedAt = new Date().toISOString();
      const t = teams.get(inv.teamId);
      return { id: t.id, name: t.name, slug: t.slug, role: inv.role };
    },
    async revokeInvite(teamId, actorId, inviteId) {
      const actor = await this.getMembership(teamId, actorId);
      if (!actor || (actor.role !== 'owner' && actor.role !== 'admin')) throw Object.assign(Error('Forbidden'), { status: 403 });
      for (const [tok, inv] of invites) if (inv.id === inviteId && inv.teamId === teamId) invites.delete(tok);
    },
    async removeMember(teamId, actorId, targetUserId) {
      const actor = await this.getMembership(teamId, actorId);
      if (!actor || (actor.role !== 'owner' && actor.role !== 'admin')) throw Object.assign(Error('Forbidden'), { status: 403 });
      const target = members.get(teamId)?.get(targetUserId);
      if (!target) throw Object.assign(Error('Not found'), { status: 404 });
      if (target.role === 'owner') throw Object.assign(Error('Cannot remove owner'), { status: 403 });
      members.get(teamId).delete(targetUserId);
    },
    async getAuthSettings() { return { github: true, email: false }; },
    oauthUrl(provider, redirectTo) { return `https://supabase.test/auth/v1/authorize?provider=${provider}&redirect_to=${encodeURIComponent(redirectTo)}`; },
    async ping() {},
    storage: {
      async putObject(key, bytes) { objects.set(key, Buffer.from(bytes)); },
      async getObject(key) { return objects.get(key) || null; },
      async deleteObject(key) { objects.delete(key); },
      async listObjects(prefix) {
        const p = prefix.endsWith('/') ? prefix : `${prefix}/`;
        return [...objects.keys()].filter(k => k.startsWith(p)).map(k => k.slice(p.length)).filter(n => !n.includes('/'));
      },
    },
  };
}

async function jsonApi(base, pathname, { method = 'GET', body, token } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${pathname}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function connectWs(base, token, teamId, deviceId) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/sync`, {
      headers: { Authorization: `Bearer ${token}`, 'X-Sheet-Team': teamId },
    });
    const messages = [];
    ws.on('message', b => messages.push(JSON.parse(b.toString())));
    ws.on('open', () => {
      ws.send(JSON.stringify({ t: 'hello', deviceId, site: deviceId, name: deviceId, color: '#0D99FF', app: 'Sheet' }));
      resolve({ ws, messages, send: m => ws.send(JSON.stringify(m)) });
    });
    ws.on('error', reject);
  });
}

async function until(fn, timeout = 3000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (fn()) return; await new Promise(r => setTimeout(r, 15)); }
  throw Error('Timed out waiting for condition');
}

test('Supabase multi-tenant auth, team invites, isolation, member removal, and storage hydration', async t => {
  const dir1 = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-auth-1-'));
  const dir2 = await fs.mkdtemp(path.join(os.tmpdir(), 'sheet-auth-2-'));
  t.after(() => fs.rm(dir1, { recursive: true, force: true }));
  t.after(() => fs.rm(dir2, { recursive: true, force: true }));
  const sb = createMockSupabase();
  let cloud = await startCloud({ port: 0, dataDir: dir1, key: '', supabase: sb, logger: () => {} });
  t.after(() => cloud?.stop());
  const base = `http://127.0.0.1:${cloud.port}`;

  // 1. Alice signs in via GitHub OAuth, creates Team Alpha, and exchanges a one-time desktop handoff code.
  const oauthRes = await fetch(`${base}/api/auth/oauth/github?callback=http://127.0.0.1:4317/auth/callback&state=abc`, { redirect: 'manual' });
  assert.equal(oauthRes.status, 302);
  assert.ok(oauthRes.headers.get('location').includes('provider=github'));
  assert.equal((await jsonApi(base, '/api/auth/signup', { method: 'POST', body: { email: 'x@example.com', password: 'password123' } })).status, 401);

  const alice = await sb.signUp('alice@example.com', 'github', 'Alice');
  const teamAlpha = (await jsonApi(base, '/api/cloud/teams', { method: 'POST', token: alice.accessToken, body: { name: 'Team Alpha' } })).data.team;
  const { data: codeRes } = await jsonApi(base, '/api/auth/code', { method: 'POST', token: alice.accessToken, body: { accessToken: alice.accessToken, refreshToken: alice.refreshToken, expiresAt: alice.expiresAt, teamId: teamAlpha.id } });
  const ex1 = await jsonApi(base, '/api/auth/exchange', { method: 'POST', body: { code: codeRes.code } });
  assert.equal(ex1.status, 200);
  assert.equal(ex1.data.team.id, teamAlpha.id);
  const ex2 = await jsonApi(base, '/api/auth/exchange', { method: 'POST', body: { code: codeRes.code } });
  assert.equal(ex2.status, 401, 'exchange code must be single-use');

  // 2. Bob signs in via GitHub OAuth and creates his own Team Beta (cannot access Team Alpha).
  const bob = await sb.signUp('bob@example.com', 'github', 'Bob');
  const teamBeta = (await jsonApi(base, '/api/cloud/teams', { method: 'POST', token: bob.accessToken, body: { name: 'Team Beta' } })).data.team;
  const denied = await jsonApi(base, `/api/cloud/teams/${teamAlpha.id}/members`, { token: bob.accessToken });
  assert.equal(denied.status, 403);

  // 3. Bob joins Team Alpha using Team ID + one-time passcode; Carol is rejected on reuse until Alice regenerates it.
  assert.ok(teamAlpha.teamCode.startsWith('TM-'));
  assert.ok(teamAlpha.passcode);
  const joinBob = await jsonApi(base, '/api/cloud/teams/join', { method: 'POST', token: bob.accessToken, body: { teamCode: teamAlpha.teamCode, passcode: teamAlpha.passcode } });
  assert.equal(joinBob.status, 200);
  assert.equal(joinBob.data.team.id, teamAlpha.id);

  const carol = await sb.signUp('carol@example.com', 'github', 'Carol');
  const reuse = await jsonApi(base, '/api/cloud/teams/join', { method: 'POST', token: carol.accessToken, body: { teamCode: teamAlpha.teamCode, passcode: teamAlpha.passcode } });
  assert.equal(reuse.status, 401, 'passcode must be strictly one-time use');

  const regen = await jsonApi(base, `/api/cloud/teams/${teamAlpha.id}/passcode`, { method: 'POST', token: alice.accessToken, body: {} });
  assert.equal(regen.status, 200);
  assert.notEqual(regen.data.passcode, teamAlpha.passcode);
  const joinCarol = await jsonApi(base, '/api/cloud/teams/join', { method: 'POST', token: carol.accessToken, body: { teamCode: teamAlpha.teamCode, passcode: regen.data.passcode } });
  assert.equal(joinCarol.status, 200);
  assert.equal(joinCarol.data.team.id, teamAlpha.id);

  // 4. Alice and Bob sync a design and asset inside Team Alpha; Team Beta cannot see it.
  const wsAlice = await connectWs(base, alice.accessToken, teamAlpha.id, 'd_alice');
  const wsBob = await connectWs(base, bob.accessToken, teamAlpha.id, 'd_bob');
  const wsBeta = await connectWs(base, bob.accessToken, teamBeta.id, 'd_beta');
  await until(() => wsAlice.messages.some(m => m.t === 'welcome') && wsBob.messages.some(m => m.t === 'welcome') && wsBeta.messages.some(m => m.t === 'welcome'));

  const file = newFile('Shared Alpha');
  wsAlice.send({ t: 'create', file });
  await until(() => wsBob.messages.some(m => m.t === 'file' && m.file.id === file.id));
  assert.equal(wsBeta.messages.some(m => m.t === 'file'), false, 'Team Beta must stay isolated');

  const assetBytes = Buffer.from('<svg></svg>');
  const assetName = `${createHash('sha256').update(assetBytes).digest('hex').slice(0, 24)}.svg`;
  const putAsset = await fetch(`${base}/assets/${file.id}/${assetName}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${alice.accessToken}`, 'X-Sheet-Team': teamAlpha.id, 'Content-Type': 'image/svg+xml' },
    body: assetBytes,
  });
  assert.equal(putAsset.status, 204);

  // 5. Removing Bob from Team Alpha immediately disconnects his live WebSocket.
  let bobClosedCode = null;
  wsBob.ws.on('close', code => { bobClosedCode = code; });
  const rmRes = await jsonApi(base, `/api/cloud/teams/${teamAlpha.id}/members/${bob.user.id}`, { method: 'DELETE', token: alice.accessToken });
  assert.equal(rmRes.status, 200);
  await until(() => bobClosedCode === 4003);
  wsAlice.ws.close();
  wsBeta.ws.close();

  // 6. Restart on a completely fresh disk (dir2): Team Alpha hydrates its design & asset from Supabase Storage!
  await cloud.stop();
  cloud = await startCloud({ port: 0, dataDir: dir2, key: '', supabase: sb, logger: () => {} });
  const base2 = `http://127.0.0.1:${cloud.port}`;
  const wsHydrated = await connectWs(base2, alice.accessToken, teamAlpha.id, 'd_alice2');
  await until(() => wsHydrated.messages.some(m => m.t === 'welcome'));
  const welcome = wsHydrated.messages.find(m => m.t === 'welcome');
  assert.equal(welcome.files.length, 1);
  assert.equal(welcome.files[0].id, file.id);
  const fetchedAsset = await fetch(`${base2}/assets/${file.id}/${assetName}`, {
    headers: { Authorization: `Bearer ${alice.accessToken}`, 'X-Sheet-Team': teamAlpha.id },
  });
  assert.equal(fetchedAsset.status, 200);
  assert.deepEqual(Buffer.from(await fetchedAsset.arrayBuffer()), assetBytes);
  wsHydrated.ws.close();
});
