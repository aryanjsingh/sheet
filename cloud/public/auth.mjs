const params = new URLSearchParams(location.search);
const callbackUrl = params.get('callback') || '';
const stateNonce = params.get('state') || '';
const inviteToken = params.get('invite') || '';

const el = id => document.getElementById(id);
const show = (id, visible) => el(id).classList.toggle('hidden', !visible);

let mode = 'login';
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

function setMode(next) {
  mode = next;
  el('tab-login').classList.toggle('active', mode === 'login');
  el('tab-signup').classList.toggle('active', mode === 'signup');
  el('tab-login').setAttribute('aria-selected', String(mode === 'login'));
  el('tab-signup').setAttribute('aria-selected', String(mode === 'signup'));
  show('name-wrap', mode === 'signup');
  el('input-password').setAttribute('autocomplete', mode === 'signup' ? 'new-password' : 'current-password');
  el('auth-submit').textContent = mode === 'signup' ? 'Create account' : 'Sign in';
  setError('');
}

el('tab-login').addEventListener('click', () => setMode('login'));
el('tab-signup').addEventListener('click', () => setMode('signup'));

async function finishToDesktop(team) {
  if (callbackUrl) {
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
  el('done-text').textContent = `You're in "${team.name}" as ${session.user.email}. Open the Sheet app and click "Sign in" in Team settings to sync this team.`;
  el('done-actions').innerHTML = '';
}

function renderTeams() {
  show('view-auth', false);
  show('view-teams', true);
  show('view-done', false);
  el('whoami').textContent = `Signed in as ${session.user.name} (${session.user.email})`;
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
  teams = me.teams || [];
  if (teams.length === 1 && callbackUrl && !inviteToken) {
    await finishToDesktop(teams[0]);
    return;
  }
  renderTeams();
}

el('auth-form').addEventListener('submit', async e => {
  e.preventDefault();
  setError('');
  setNotice('');
  const btn = el('auth-submit');
  btn.disabled = true;
  try {
    const email = el('input-email').value.trim();
    const password = el('input-password').value;
    const name = el('input-name').value.trim();
    session = mode === 'signup'
      ? await api('/api/auth/signup', { email, password, name })
      : await api('/api/auth/login', { email, password });
    await afterAuth();
  } catch (err) {
    setError(err.message);
  } finally {
    btn.disabled = false;
  }
});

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
  setError('');
  setNotice('');
});

if (inviteToken) {
  api(`/api/auth/invite-info?token=${encodeURIComponent(inviteToken)}`).then(info => {
    if (!info || info.error) return;
    const banner = el('invite-banner');
    if (info.expired) banner.textContent = 'This team invite link has expired.';
    else if (info.accepted) banner.textContent = 'This team invite link has already been used.';
    else {
      banner.textContent = info.email
        ? `You've been invited to join "${info.teamName}" as ${info.email}.`
        : `You've been invited to join "${info.teamName}". Sign in or create an account to join.`;
      if (info.email) el('input-email').value = info.email;
    }
    show('invite-banner', true);
  }).catch(() => {});
}
