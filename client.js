window.__ModuleLoader__.load({ id: 'dsh-chatgpt-plan', factory: require => {
  const React = require('react'), h = React.createElement;

  function Panel() {
    const config = globalThis.__DSH_CHATGPT_PLAN__;
    const [state, setState] = React.useState(null), [error, setError] = React.useState('');
    React.useEffect(() => {
      let active = true;
      const refresh = async () => { try {
        const res = await fetch(config.origin + '/api/status', { headers: { 'X-DSH-CSRF': config.csrf } });
        if (!res.ok) throw Error('status request failed');
        const data = await res.json(); if (active) { setState(data); setError(''); }
      } catch { if (active) setError('Open the account page to check sign-in status.'); } };
      refresh(); const timer = setInterval(refresh, 5000);
      return () => { active = false; clearInterval(timer); };
    }, []);
    const current = state?.accounts.find(p => p.id === state.activeAccountId);
    const linkStyle = { display: 'inline-block', padding: '9px 15px', marginRight: 12, marginTop: 12, border: '1px solid #aaa7', borderRadius: 8, textDecoration: 'none', color: 'inherit' };
    const dismissHint = async () => { try {
      const res = await fetch(config.origin + '/api/welcomed', { method: 'POST', headers: { 'X-DSH-CSRF': config.csrf, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: current.id }) });
      const data = await res.json(); if (res.ok) setState(data); else setError(data.error || 'Could not dismiss the hint.');
    } catch { setError('Open the account page to check sign-in status.'); } };
    return h('section', { style: { maxWidth: 700, lineHeight: 1.7 } },
      h('h2', null, 'ChatGPT Plan'),
      h('p', null, 'Sign in with ChatGPT authorizes DeepSeek Harness independently.'),
      h('p', { role: 'status' }, current?.planEnabled ? `Using your ChatGPT plan · ${current.label || current.email || 'connected account'} · ${current.models.length} models` : 'No ChatGPT plan connected'),
      state && h('p', null, `${state.accounts.length} saved account registration(s) · current profile: ${state.profile || 'local'}`),
      current && h('p', { style: { fontSize: 12, opacity: .7 } }, 'App registration: ' + current.clientId),
      error && h('p', null, error),
      state?.notice && h('p', null, state.notice),
      h('a', { href: config?.origin, target: '_blank', rel: 'noreferrer', style: linkStyle }, current?.hasTokens ? 'Add / switch accounts and network settings' : 'Continue with ChatGPT'),
      h('a', { href: 'https://chatgpt.com/settings/usage', target: '_blank', rel: 'noreferrer', style: linkStyle }, 'Manage usage and limits'),
      current && !current.welcomed && h('p', { style: { fontSize: 12, opacity: .7 } },
        'After authorizing, pick the "ChatGPT Plan" model in the session model menu. ',
        h('button', { onClick: dismissHint, style: { fontSize: 12 } }, 'Dismiss')),
    );
  }

  return { inject: ['slots'], apply(ctx) {
    ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: 'chatgpt-plan', order: 11, label: () => 'ChatGPT Plan' }, Panel));
  } };
} });
