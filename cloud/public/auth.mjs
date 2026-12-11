const params = new URLSearchParams(location.search);
const callbackUrl = params.get('callback') || '';
const stateNonce = params.get('state') || '';
const inviteToken = params.get('invite') || '';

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

let pwMode = 'login';
let session = null;
let teams = [];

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

function setPwMode(next) {
  pwMode = next;
  el('tab-login').classList.toggle('active', pwMode === 'login');
  el('tab-signup').classList.toggle('active', pwMode === 'signup');
  el('tab-login').setAttribute('aria-selected', String(pwMode === 'login'));
  el('tab-signup').setAttribute('aria-selected', String(pwMode === 'signup'));
  show('pw-name-wrap', pwMode === 'signup');
  el('pw-password').setAttribute('autocomplete', pwMode === 'signup' ? 'new-password' : 'current-password');
  el('pw-submit-label').textContent = pwMode === 'signup' ? 'Create account' : 'Sign in';
  setError('');
}

el('tab-login').addEventListener('click', () => setPwMode('login'));
el('tab-signup').addEventListener('click', () => setPwMode('signup'));

el('github-btn').addEventListener('click', () => {
  const target = new URL('/api/auth/oauth/github', location.origin);
  if (callbackUrl) target.searchParams.set('callback', callbackUrl);
  if (stateNonce) target.searchParams.set('state', stateNonce);
  if (inviteToken) target.searchParams.set('invite', inviteToken);
  location.href = target.toString();
});

el('password-form').addEventListener('submit', async e => {
  e.preventDefault();
  setError('');
  setNotice('');
  const btn = el('pw-submit');
  btn.disabled = true;
  setStatus(pwMode === 'signup' ? 'Creating…' : 'Signing in…');
  try {
    const email = el('pw-email').value.trim();
    const password = el('pw-password').value;
    const name = el('pw-name').value.trim();
    session = pwMode === 'signup'
      ? await api('/api/auth/signup', { email, password, name })
      : await api('/api/auth/login', { email, password });
    await afterAuth();
  } catch (err) {
    setStatus('Ready');
    setError(err.message);
  } finally {
    btn.disabled = false;
  }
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
  show('view-done', true);
  setStatus('Connected');
  el('heading').textContent = `Welcome to ${team.name}`;
  el('subtitle').textContent = 'Your team membership is active.';
  el('done-text').textContent = `You're in "${team.name}" as ${session.user.email}. Open the Sheet app and click "Sign in" in Team settings to start syncing.`;
}

function renderTeams() {
  show('view-auth', false);
  show('view-teams', true);
  show('view-done', false);
  setStatus('Signed in');
  el('kicker').textContent = 'STEP 2 · CHOOSE TEAM';
  el('heading').textContent = teams.length ? 'Select a workspace' : 'Create your first team';
  el('subtitle').textContent = teams.length
    ? 'Pick a team to sync with Sheet, or create a new one.'
    : 'Give your team a name. You can invite teammates right inside Sheet.';
  el('whoami').textContent = `${session.user.name} · ${session.user.email}`;
  const list = el('teams-list');
  list.innerHTML = '';
  for (const team of teams) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'team-btn';
    const nameSpan = document.createElement('span');
    nameSpan.textContent = team.name;
    const roleSpan = document.createElement('span');
    roleSpan.className = 'team-role';
    roleSpan.textContent = team.role;
    btn.append(nameSpan, roleSpan);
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

async function afterAuth() {
  if (inviteToken) {
    try {
      const accepted = await api('/api/cloud/invites/accept', { token: inviteToken }, session.accessToken);
      if (accepted.team) {
        await finishToDesktop(accepted.team);
        return;
      }
    } catch (e) {
      setError(e.message);
    }
  }
  const me = await api('/api/cloud/me', undefined, session.accessToken);
  session.user = me.user || session.user;
  teams = me.teams || [];
  if (teams.length === 1 && callbackUrl && !inviteToken) {
    await finishToDesktop(teams[0]);
    return;
  }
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
  show('view-teams', false);
  show('view-auth', true);
  el('kicker').textContent = 'AUTH · WORKSPACE';
  el('heading').textContent = 'Sign in to Sheet';
  el('subtitle').textContent = 'Sync designs, live cursors, and team files across every device.';
  setStatus('Ready');
  setError('');
  setNotice('');
});

// Check enabled OAuth providers (shows GitHub button automatically once enabled in Supabase)
api('/api/auth/providers').then(p => {
  if (p?.github) show('github-wrap', true);
}).catch(() => {});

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

if (inviteToken) {
  api(`/api/auth/invite-info?token=${encodeURIComponent(inviteToken)}`).then(info => {
    if (!info || info.error) return;
    const banner = el('invite-banner');
    if (info.expired) banner.textContent = 'This team invite link has expired.';
    else if (info.accepted) banner.textContent = 'This team invite link has already been used.';
    else {
      banner.textContent = info.email
        ? `You've been invited to join "${info.teamName}" as ${info.email}.`
        : `You've been invited to join "${info.teamName}". Sign in to join.`;
      setStatus(`Invited · ${info.teamName}`);
      if (info.email) el('pw-email').value = info.email;
    }
    show('invite-banner', true);
  }).catch(() => {});
}
