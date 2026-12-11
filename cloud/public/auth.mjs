const params = new URLSearchParams(location.search);
const callbackUrl = params.get('callback') || '';
const stateNonce = params.get('state') || '';
const inviteToken = params.get('invite') || '';

const el = id => document.getElementById(id);
const show = (id, visible) => el(id).classList.toggle('hidden', !visible);

// Theme toggle (light by default like Detent, with persistent dark mode option)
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

let method = 'otp'; // 'otp' | 'password'
let pwMode = 'login'; // 'login' | 'signup'
let otpEmail = '';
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

function setMethod(next) {
  method = next;
  el('method-otp').classList.toggle('active', method === 'otp');
  el('method-password').classList.toggle('active', method === 'password');
  el('method-otp').setAttribute('aria-selected', String(method === 'otp'));
  el('method-password').setAttribute('aria-selected', String(method === 'password'));
  show('otp-request-form', method === 'otp' && !otpEmail);
  show('otp-verify-form', method === 'otp' && Boolean(otpEmail));
  show('password-form', method === 'password');
  setError('');
  setNotice('');
}

function setPwMode(next) {
  pwMode = next;
  show('pw-name-wrap', pwMode === 'signup');
  el('pw-password').setAttribute('autocomplete', pwMode === 'signup' ? 'new-password' : 'current-password');
  el('pw-submit-label').textContent = pwMode === 'signup' ? 'Create account' : 'Sign in';
  el('pw-toggle-hint').textContent = pwMode === 'signup' ? 'Already have an account?' : 'New to Sheet?';
  el('pw-toggle-mode').textContent = pwMode === 'signup' ? 'Sign in' : 'Create an account';
  setError('');
}

el('method-otp').addEventListener('click', () => setMethod('otp'));
el('method-password').addEventListener('click', () => setMethod('password'));
el('pw-toggle-mode').addEventListener('click', () => setPwMode(pwMode === 'login' ? 'signup' : 'login'));

// 6-digit OTP box navigation & paste handling
const otpInputs = [...el('otp-boxes').querySelectorAll('input')];
const readOtp = () => otpInputs.map(i => i.value.replace(/\D/g, '')).join('');
const clearOtp = () => { otpInputs.forEach(i => { i.value = ''; }); otpInputs[0]?.focus(); };

otpInputs.forEach((box, idx) => {
  box.addEventListener('input', () => {
    const digits = box.value.replace(/\D/g, '');
    if (!digits) { box.value = ''; return; }
    if (digits.length > 1) {
      for (let i = 0; i < digits.length && idx + i < otpInputs.length; i++) {
        otpInputs[idx + i].value = digits[i];
      }
      otpInputs[Math.min(idx + digits.length, otpInputs.length - 1)].focus();
    } else {
      box.value = digits;
      if (idx + 1 < otpInputs.length) otpInputs[idx + 1].focus();
    }
    if (readOtp().length === 6) el('otp-verify-form').requestSubmit();
  });
  box.addEventListener('keydown', e => {
    if (e.key === 'Backspace' && !box.value && idx > 0) {
      otpInputs[idx - 1].value = '';
      otpInputs[idx - 1].focus();
    } else if (e.key === 'ArrowLeft' && idx > 0) {
      otpInputs[idx - 1].focus();
    } else if (e.key === 'ArrowRight' && idx + 1 < otpInputs.length) {
      otpInputs[idx + 1].focus();
    }
  });
  box.addEventListener('paste', e => {
    const text = (e.clipboardData?.getData('text') || '').replace(/\D/g, '').slice(0, 6);
    if (!text) return;
    e.preventDefault();
    otpInputs.forEach((b, i) => { b.value = text[i] || ''; });
    otpInputs[Math.min(text.length, 5)].focus();
    if (text.length === 6) el('otp-verify-form').requestSubmit();
  });
});

async function sendOtp(email) {
  setError('');
  setNotice('');
  const btn = el('otp-send-btn');
  btn.disabled = true;
  setStatus('Sending…');
  try {
    await api('/api/auth/otp/send', { email });
    otpEmail = email;
    el('otp-sent-to').textContent = `Enter the 6-digit code sent to ${email}`;
    show('otp-request-form', false);
    show('otp-verify-form', true);
    setStatus('Code sent');
    clearOtp();
  } catch (err) {
    setStatus('Ready');
    setError(err.message);
  } finally {
    btn.disabled = false;
  }
}

el('otp-request-form').addEventListener('submit', e => {
  e.preventDefault();
  sendOtp(el('otp-email').value.trim());
});

el('otp-change-email').addEventListener('click', () => {
  otpEmail = '';
  show('otp-verify-form', false);
  show('otp-request-form', true);
  setStatus('Ready');
  setError('');
  setNotice('');
  el('otp-email').focus();
});

el('otp-resend-btn').addEventListener('click', () => {
  if (otpEmail) sendOtp(otpEmail);
});

el('otp-verify-form').addEventListener('submit', async e => {
  e.preventDefault();
  setError('');
  const code = readOtp();
  if (code.length < 6) { setError('Enter all 6 digits from your email.'); return; }
  const btn = el('otp-verify-btn');
  btn.disabled = true;
  setStatus('Verifying…');
  try {
    session = await api('/api/auth/otp/verify', { email: otpEmail, token: code });
    await afterAuth();
  } catch (err) {
    setStatus('Code sent');
    setError(err.message);
  } finally {
    btn.disabled = false;
  }
});

el('password-form').addEventListener('submit', async e => {
  e.preventDefault();
  setError('');
  setNotice('');
  const btn = el('pw-submit');
  btn.disabled = true;
  setStatus('Signing in…');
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
  otpEmail = '';
  show('view-teams', false);
  show('view-auth', true);
  setMethod(method);
  el('kicker').textContent = 'AUTH · WORKSPACE';
  el('heading').textContent = 'Sign in to Sheet';
  el('subtitle').textContent = 'Sync designs, live cursors, and team files across every device.';
  setStatus('Ready');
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
        : `You've been invited to join "${info.teamName}". Verify your email to join.`;
      setStatus(`Invited · ${info.teamName}`);
      if (info.email) {
        el('otp-email').value = info.email;
        el('pw-email').value = info.email;
      }
    }
    show('invite-banner', true);
  }).catch(() => {});
}
