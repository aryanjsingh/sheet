const params = new URLSearchParams(location.search);
const callbackUrl = params.get('callback') || '';
const stateNonce = params.get('state') || '';

const el = id => document.getElementById(id);
const show = (id, visible) => el(id).classList.toggle('hidden', !visible);

const savedTheme = localStorage.getItem('sheet-auth-theme');
if (savedTheme === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
el('theme-toggle').addEventListener('click', () => {
  const dark = document.documentElement.getAttribute('data-theme') === 'dark';
  if (dark) {
    document.documentElement.removeAttribute('data-theme');
    localStorage.setItem('sheet-auth-theme', 'light');
  } else {
    document.documentElement.setAttribute('data-theme', 'dark');
    localStorage.setItem('sheet-auth-theme', 'dark');
  }
});

let session = null;
let teams = [];
let createdTeam = null;

function setError(msg) {
  el('error').textContent = msg || '';
  show('error', Boolean(msg));
}
function setNotice(msg) {
  el('notice').textContent = msg || '';
  show('notice', Boolean(msg));
}
function setStatus(label) {
  el('status-text').textContent = label;
}

async function api(url, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function setTeamTab(tab) {
  el('tab-create').classList.toggle('active', tab === 'create');
  el('tab-join').classList.toggle('active', tab === 'join');
  el('tab-create').setAttribute('aria-selected', String(tab === 'create'));
  el('tab-join').setAttribute('aria-selected', String(tab === 'join'));
  show('create-team-form', tab === 'create');
  show('join-team-form', tab === 'join');
  setError('');
}
el('tab-create').addEventListener('click', () => setTeamTab('create'));
el('tab-join').addEventListener('click', () => setTeamTab('join'));

el('github-btn').addEventListener('click', () => {
  const target = new URL('/api/auth/oauth/github', location.origin);
  if (callbackUrl) target.searchParams.set('callback', callbackUrl);
  if (stateNonce) target.searchParams.set('state', stateNonce);
  setStatus('Redirecting…');
  location.href = target.toString();
});

async function finishToDesktop(team) {
  if (callbackUrl) {
    setStatus('Connecting…');
    setNotice(`Connecting Sheet to ${team.name}…`);
    const { code } = await api('/api/auth/code', {
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      expiresAt: session.expiresAt,
      teamId: team.id,
      teamName: team.name,
    }, session.accessToken);
    const dest = new URL(callbackUrl);
    dest.searchParams.set('code', code);
    if (stateNonce) dest.searchParams.set('state', stateNonce);
    location.href = dest.toString();
    return;
  }
  show('view-auth', false);
  show('view-teams', false);
  show('view-created', false);
  show('view-done', true);
  setStatus('Connected');
  el('heading').textContent = `Welcome to ${team.name}`;
  el('subtitle').textContent = team.teamCode ? `Team ID: ${team.teamCode}` : 'Your team membership is active.';
  el('done-text').textContent = `You're in "${team.name}" as ${session.user.email || session.user.name}. Open the Sheet app and click "Sign in" in Team settings to start syncing.`;
}

function renderTeams() {
  show('view-auth', false);
  show('view-teams', true);
  show('view-created', false);
  show('view-done', false);
  setStatus('Signed in');
  el('kicker').textContent = 'STEP 2 · TEAM';
  el('heading').textContent = teams.length ? 'Select, create, or join a team' : 'Create or join a team';
  el('subtitle').textContent = 'Create a new team for a Team ID & passcode, or join with one from your team owner.';
  el('whoami').textContent = session.user.email
    ? `${session.user.name} · ${session.user.email}`
    : session.user.name;

  const list = el('teams-list');
  list.innerHTML = '';
  show('teams-list-wrap', teams.length > 0);
  for (const team of teams) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'team-btn';
    const left = document.createElement('span');
    left.textContent = team.teamCode ? `${team.name} (${team.teamCode})` : team.name;
    const roleSpan = document.createElement('span');
    roleSpan.className = 'team-role';
    roleSpan.textContent = team.role;
    btn.append(left, roleSpan);
    btn.addEventListener('click', async () => {
      setError('');
      try { await finishToDesktop(team); } catch (e) { setError(e.message); }
    });
    list.append(btn);
  }
  if (!el('input-team-name').value) {
    el('input-team-name').placeholder = `${session.user.name}'s Team`;
  }
}

function renderCreated(team) {
  createdTeam = team;
  show('view-auth', false);
  show('view-teams', false);
  show('view-created', true);
  show('view-done', false);
  setStatus('Team created');
  el('kicker').textContent = 'TEAM READY';
  el('heading').textContent = team.name;
  el('subtitle').textContent = 'Your Team ID and first one-time passcode are ready.';
  el('created-team-code').textContent = team.teamCode || '';
  el('created-passcode').textContent = team.passcode || '';
}

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
    const prev = btn.textContent;
    btn.textContent = 'Copied';
    setTimeout(() => { btn.textContent = prev; }, 1400);
  } catch {}
}

el('copy-team-code').addEventListener('click', e => copyText(el('created-team-code').textContent, e.currentTarget));
el('copy-passcode').addEventListener('click', e => copyText(el('created-passcode').textContent, e.currentTarget));
el('created-continue-btn').addEventListener('click', async () => {
  if (!createdTeam) return;
  setError('');
  try { await finishToDesktop(createdTeam); } catch (e) { setError(e.message); }
});

async function afterAuth() {
  const me = await api('/api/cloud/me', undefined, session.accessToken);
  session.user = me.user || session.user;
  teams = me.teams || [];
  renderTeams();
}

el('create-team-form').addEventListener('submit', async e => {
  e.preventDefault();
  setError('');
  const btn = el('create-team-btn');
  btn.disabled = true;
  try {
    const name = el('input-team-name').value.trim();
    const { team } = await api('/api/cloud/teams', { name }, session.accessToken);
    teams.push(team);
    renderCreated(team);
  } catch (err) {
    setError(err.message);
  } finally {
    btn.disabled = false;
  }
});

el('join-team-form').addEventListener('submit', async e => {
  e.preventDefault();
  setError('');
  const btn = el('join-team-btn');
  btn.disabled = true;
  try {
    const teamCode = el('input-join-code').value.trim();
    const passcode = el('input-join-passcode').value.trim();
    const { team } = await api('/api/cloud/teams/join', { teamCode, passcode }, session.accessToken);
    await finishToDesktop(team);
  } catch (err) {
    setError(err.message);
  } finally {
    btn.disabled = false;
  }
});

el('signout-btn').addEventListener('click', () => {
  session = null;
  teams = [];
  createdTeam = null;
  show('view-teams', false);
  show('view-created', false);
  show('view-auth', true);
  el('kicker').textContent = 'AUTH · WORKSPACE';
  el('heading').textContent = 'Sign in to Sheet';
  el('subtitle').textContent = 'Sync designs, live cursors, and team workspaces across every device.';
  setStatus('Ready');
  setError('');
  setNotice('');
});

// Handle Supabase OAuth return hash (#access_token=...&refresh_token=...)
(async function handleOAuthReturn() {
  if (!location.hash || location.hash.length < 2) return;
  const hash = new URLSearchParams(location.hash.slice(1));
  const oauthErr = hash.get('error_description') || hash.get('error');
  if (oauthErr) {
    history.replaceState(null, '', location.pathname + location.search);
    setError(oauthErr);
    return;
  }
  const accessToken = hash.get('access_token');
  if (!accessToken) return;
  const refreshToken = hash.get('refresh_token') || '';
  const expiresAt = Number(hash.get('expires_at') || (Math.floor(Date.now() / 1000) + Number(hash.get('expires_in') || 3600)));
  history.replaceState(null, '', location.pathname + location.search);
  setStatus('Signing in…');
  try {
    session = { accessToken, refreshToken, expiresAt, user: { id: '', email: '', name: '' } };
    await afterAuth();
  } catch (err) {
    setStatus('Ready');
    setError(err.message);
  }
})();
