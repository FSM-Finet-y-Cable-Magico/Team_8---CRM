import { useEffect, useId, useState, type FormEvent } from 'react';
import { Check, Circle, Eye, EyeOff, LockKeyhole } from 'lucide-react';
import { api } from '../../api';
import { LOGIN_PATH } from '../../lib/session';
import './public-user-access.css';

const apiRoot = String(api.defaults.baseURL || '/api').replace(/\/$/, '');
const minimumLength = 12;

function PasswordField({ label, value, onChange, disabled, describedBy, invalid }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  describedBy?: string;
  invalid?: boolean;
}) {
  const [visible, setVisible] = useState(false);
  const id = useId();
  return (
    <div className="user-access-field">
      <label htmlFor={id}>{label}</label>
      <div className="password-field">
        <input id={id} type={visible ? 'text' : 'password'} required minLength={minimumLength} maxLength={72}
          autoComplete="new-password" aria-describedby={describedBy} aria-invalid={invalid || undefined}
          value={value} onChange={event => onChange(event.target.value)} disabled={disabled} />
        <button type="button" className="password-toggle" aria-controls={id}
          aria-label={(visible ? 'Ocultar: ' : 'Mostrar: ') + label.toLowerCase()}
          onClick={() => setVisible(current => !current)} disabled={disabled}>
          {visible ? <EyeOff size={20} aria-hidden="true" /> : <Eye size={20} aria-hidden="true" />}
        </button>
      </div>
    </div>
  );
}

function PasswordStrength({ password }: { password: string }) {
  const checks = [
    { label: 'Una mayúscula', met: /\p{Lu}/u.test(password) },
    { label: 'Una minúscula', met: /\p{Ll}/u.test(password) },
    { label: 'Un carácter especial', met: /[\p{P}\p{S}]/u.test(password) },
    { label: 'Al menos ' + minimumLength + ' caracteres', met: [...password].length >= minimumLength },
  ];
  const score = checks.filter(check => check.met).length;
  const level = !password ? 'Sin evaluar' : score <= 2 ? 'Débil' : score === 3 ? 'Media' : 'Fuerte';
  return (
    <div className="user-access-strength" id="user-access-password-help">
      <div className="user-access-strength-label">
        <span>Fortaleza estimada</span>
        <strong aria-live="polite">{level}</strong>
      </div>
      <div className="user-access-meter" role="meter" aria-label="Fortaleza estimada de la contraseña"
        aria-valuemin={0} aria-valuemax={checks.length} aria-valuenow={score} aria-valuetext={level}>
        <span className={score === 4 ? 'is-strong' : score === 3 ? 'is-medium' : 'is-weak'}
          style={{ width: score / checks.length * 100 + '%' }} />
      </div>
      <ul className="user-access-checks" aria-label="Pautas para una contraseña fuerte">
        {checks.map(({ label, met }) => (
          <li key={label} className={met ? 'is-met' : undefined}>
            {met ? <Check size={15} aria-hidden="true" /> : <Circle size={13} aria-hidden="true" />}
            <span>{label}</span>
            <span className="user-access-sr-only">{met ? ' (cumplido)' : ' (pendiente)'}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function PublicUserAccessPage() {
  const [token] = useState(() => window.location.hash.slice(1));
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const validLink = /^[A-Za-z0-9_-]{43}$/.test(token);
  const confirmationMismatch = confirmation.length > 0 && confirmation !== password;

  useEffect(() => {
    if (window.location.hash) window.history.replaceState(null, '', window.location.pathname);
  }, []);

  useEffect(() => {
    if (!done) return;
    const timeout = window.setTimeout(() => window.location.replace(LOGIN_PATH), 2200);
    return () => window.clearTimeout(timeout);
  }, [done]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !validLink || password !== confirmation) return;
    if (new TextEncoder().encode(password).length > 72) {
      setMessage('Acorta la contraseña o usa menos caracteres especiales.');
      return;
    }
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch(apiRoot + '/user-access/complete', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, password }), credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        setMessage(typeof data.message === 'string' && response.status === 400
          ? data.message : 'No pudimos guardar tu contraseña. Intenta nuevamente.');
        return;
      }
      setPassword('');
      setConfirmation('');
      setDone(true);
    } catch {
      setMessage('No pudimos conectar con el CRM. Intenta nuevamente.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="public-user-access">
      <section className={'user-access-content' + (done ? ' is-complete' : '')}>
        {done ? (
          <>
            <div className="user-access-success" role="status">
              <Check className="user-access-success-icon" size={96} strokeWidth={2} aria-hidden="true" />
              <h1>Tu contraseña ha sido creada</h1>
              <p>Te estamos llevando al inicio de sesión.</p>
            </div>
            <a className="user-access-login" href={LOGIN_PATH}>Iniciar sesión</a>
          </>
        ) : (
          <>
            <header className="user-access-heading">
              <div><LockKeyhole size={18} aria-hidden="true" />Acceso al CRM</div>
              <h1>Define tu contraseña</h1>
            </header>
            {!validLink ? (
              <p role="alert" className="user-access-notice">Abre el enlace que recibiste por correo para continuar.</p>
            ) : (
              <form className="user-access-form" onSubmit={submit}>
                <PasswordStrength password={password} />
                <PasswordField label="Nueva contraseña" value={password} onChange={setPassword}
                  disabled={busy} describedBy="user-access-password-help" />
                <div className="user-access-confirmation">
                  <PasswordField label="Confirma tu contraseña" value={confirmation} onChange={setConfirmation}
                    disabled={busy} invalid={confirmationMismatch}
                    describedBy={confirmationMismatch ? 'user-access-confirmation-error' : undefined} />
                  <div aria-live="polite">
                    {confirmationMismatch && <p id="user-access-confirmation-error" className="user-access-notice">
                      Las contraseñas deben coincidir.
                    </p>}
                  </div>
                </div>
                {message && <p role="alert" className="user-access-notice">{message}</p>}
                <button type="submit" disabled={busy}>{busy ? 'Guardando…' : 'Guardar contraseña'}</button>
              </form>
            )}
          </>
        )}
      </section>
    </main>
  );
}
