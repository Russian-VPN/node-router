import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { startAuthentication } from '@simplewebauthn/browser';
import { Action, DialogProvider, Form, api } from './ui.jsx';

function openPanel() {
  // A hash-only navigation would leave the login document mounted.
  if (['#/map', '#/flow', '#/flow/remnawave', '#/remna'].includes(location.hash)) location.reload();
  else location.replace('/');
}

function Login() {
  const [error, setError] = useState('');
  async function passkey() {
    setError('');
    const { id, options } = await api('/auth/passkey/options', 'POST', {});
    const response = await startAuthentication({ optionsJSON: options });
    await api('/auth/passkey/verify', 'POST', { id, response });
    openPanel();
  }
  return <section className="login">
    <div className="brand"><span className="mark" aria-hidden="true">NR</span><div>Node Router</div></div>
    <h1>Вход в панель</h1><p>Управление инфраструктурой и подключениями.</p>
    <Form onSave={async values => { await api('/auth/login', 'POST', values); openPanel(); }}>
      <label>Логин<input name="login" autoComplete="username" required /></label>
      <label>Пароль<input type="password" name="password" autoComplete="current-password" required /></label>
      <button className="primary">Войти</button>
      <Action onClick={passkey} onError={setError}>Войти с passkey</Action>
    </Form>
    {error && <p role="alert" className="dialog-error">{error}</p>}
  </section>;
}
createRoot(document.getElementById('root')).render(<DialogProvider><Login /></DialogProvider>);
