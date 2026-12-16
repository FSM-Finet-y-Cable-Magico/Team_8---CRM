import { FormEvent, useEffect, useState } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { api, apiErrorMessage, type Company, type Role, type UserRow, type ModuleUserAccess, type UserModuleCatalog } from '../../api';
import { Modal, StatusBadge } from '../../shared/components';
import { ToastNotice } from '../../shared/components/ToastNotice';
import { useTransientMessage } from '../../shared/hooks/useTransientMessage';

const blank = { nombreCompleto: '', email: '', idEmpresa: '', roleId: '', activo: true, nombreUsuario: '', rut: '' };
const moduleLabel: Record<string, string> = { CRM: 'CRM', INVENTARIO: 'Inventario', TERRENO: 'Terreno' };
const profileLabel: Record<string, string> = {
  ADMIN: 'Administrador', ADMIN_BODEGA: 'Administrador de bodega', TECNICO_TERRENO: 'Técnico en terreno',
  Terreno: 'Técnico en terreno', TECNICO: 'Técnico en terreno', JEFE_TECNICO: 'Jefe de Terreno',
};
type AccessMailStatus = 'sent' | 'not_configured' | 'failed' | 'simulated'
  | 'auth_failed' | 'connection_failed' | 'rejected' | 'delivery_unknown';
type NoticeTone = 'success' | 'warning' | 'error';

function accessNotice(correo: AccessMailStatus, pending: boolean) {
  if (correo === 'sent') return pending
    ? 'Correo de activación enviado.'
    : 'Correo de restablecimiento enviado.';
  if (correo === 'simulated') return 'El envío está en modo de prueba. No se envió el correo.';
  if (correo === 'not_configured') return 'El correo de acceso aún no está configurado.';
  if (correo === 'auth_failed') return 'El servidor de correo rechazó las credenciales del remitente.';
  if (correo === 'connection_failed') return 'No se pudo conectar con el servidor de correo.';
  if (correo === 'rejected') return 'El servidor de correo rechazó el envío.';
  if (correo === 'delivery_unknown') return 'No se pudo confirmar el envío. Revisa tu correo antes de reenviar.';
  return 'No se pudo enviar el correo.';
}

export function UsersPanel({
  users,
  roles,
  companies,
  currentUserId,
  onUpdated,
}: {
  users: UserRow[];
  roles: Role[];
  companies: Company[];
  currentUserId: number;
  onUpdated: () => void;
}) {
  const { message: status, showMessage, clearMessage: clearStatus } = useTransientMessage(5500);
  const [noticeTone, setNoticeTone] = useState<NoticeTone>('success');
  const [editing, setEditing] = useState<number | 'new' | null>(null);
  const [form, setForm] = useState(blank);
  const [modalError, setModalError] = useState('');
  const [deleting, setDeleting] = useState<UserRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [sendingAccess, setSendingAccess] = useState(false);
  const [rowBusy, setRowBusy] = useState<number | null>(null);
  const [deletedIds, setDeletedIds] = useState<number[]>([]);
  const [catalog, setCatalog] = useState<UserModuleCatalog | null>(null);
  const [grants, setGrants] = useState<ModuleUserAccess[]>([]);
  const [adopting, setAdopting] = useState(false);
  useEffect(() => { let mounted = true; void api.get<UserModuleCatalog>('/users/module-catalog').then(({ data }) => { if (mounted) setCatalog(data); }).catch(() => {}); return () => { mounted = false; }; }, []);
  const editedUser = typeof editing === 'number' ? users.find(row => row.idUsuario === editing) : undefined;
  const central = Boolean(adopting || editedUser?.accesos !== undefined || catalog?.enabled && editing === 'new');
  const currentRole = editedUser?.roles[0];
  const roleOptions = currentRole && !roles.some(role => role.idRol === currentRole.idRol) ? [...roles, currentRole] : roles;
  const selectedRole = roleOptions.find(role => String(role.idRol) === form.roleId)?.nombreRol;
  const newSharedAdmin = !central && ['ADMIN', 'ADMINISTRADOR'].includes(selectedRole?.trim().toUpperCase() ?? '')
    && !editedUser?.roles.some(role => String(role.idRol) === form.roleId);
  const needsAlias = central ? grants.some(g => g.modulo === 'TERRENO')
    : newSharedAdmin || ['Terreno', 'TECNICO', 'JEFE_TECNICO', 'TECNICO_TERRENO'].includes(selectedRole ?? '');
  const needsRut = grants.some(g => g.modulo === 'TERRENO' && g.perfil === 'TECNICO' || g.modulo === 'INVENTARIO' && g.perfil === 'TECNICO_TERRENO');

  function setStatus(message: string, tone: NoticeTone = 'success') {
    setNoticeTone(tone);
    showMessage(message);
  }

  function openEditor(row?: UserRow) {
    clearStatus();
    setModalError('');
    setEditing(row?.idUsuario ?? 'new');
    setAdopting(false);
    setGrants(row?.accesos?.map(g => ({ ...g })) ?? []);
    setForm(row ? {
      nombreCompleto: row.nombreCompleto,
      email: row.email ?? '',
      idEmpresa: row.idEmpresa ? String(row.idEmpresa) : '',
      roleId: String(row.roles[0]?.idRol ?? ''),
      activo: row.activo !== false,
      nombreUsuario: row.nombreUsuario ?? '', rut: row.rut ?? '',
    } : blank);
  }

  function closeEditor() {
    if (busy || sendingAccess) return;
    setEditing(null);
    setForm(blank);
    setModalError('');
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy || sendingAccess || editing === null) return;
    setBusy(true);
    setModalError('');
    const data = {
      nombreCompleto: form.nombreCompleto.trim(),
      email: form.email.trim(),
      idEmpresa: form.idEmpresa ? Number(form.idEmpresa) : undefined,
      nombreUsuario: central || !editedUser?.nombreUsuario ? form.nombreUsuario.trim() || undefined : undefined,
      ...(central ? { accesos: grants.map(g => ({ ...g, idEmpresa: form.idEmpresa ? Number(form.idEmpresa) : null })), accessVersion: editedUser?.accessVersion ?? 0, adoptLegacy: adopting, rut: form.rut || undefined } : { roleId: Number(form.roleId) }),
    };

    try {
      if (editing === 'new') {
        const { data: created } = await api.post<{ correo?: AccessMailStatus }>('/users', data);
        if (created?.correo && created.correo !== 'sent') {
          setStatus(`Usuario pendiente de activación. ${accessNotice(created.correo, true)}`, 'warning');
        } else {
          setStatus('Usuario pendiente de activación. Correo de activación enviado.', 'warning');
        }
      } else {
        await api.patch(`/users/${editing}`, { ...data, activo: form.activo });
        setStatus('Usuario actualizado.');
      }
      setEditing(null);
      setForm(blank);
      onUpdated();
    } catch (error) {
      setModalError(apiErrorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function revokeAccess(module: ModuleUserAccess['modulo']) {
    if (!editedUser || busy) return;
    setBusy(true); setModalError('');
    try {
      await api.delete(`/users/${editedUser.idUsuario}/accesses/${module}`, { data: { accessVersion: editedUser.accessVersion } });
      setEditing(null); setStatus('Acceso retirado.'); onUpdated();
    } catch (error) { setModalError(apiErrorMessage(error)); }
    finally { setBusy(false); }
  }

  async function sendAccessLink(row: UserRow) {
    if (busy || sendingAccess || !row.email || (row.activo === false && !row.accesoPendiente)) return;
    setSendingAccess(true);
    setModalError('');
    clearStatus();
    try {
      const { data } = await api.post<{ correo: AccessMailStatus }>(`/users/${row.idUsuario}/access-link`);
      const message = accessNotice(data.correo, Boolean(row.accesoPendiente));
      if (data.correo === 'sent') setStatus(message);
      else setModalError(message);
    } catch (error) {
      setModalError(apiErrorMessage(error));
    } finally {
      setSendingAccess(false);
    }
  }

  async function toggleUser(row: UserRow) {
    if (rowBusy !== null || row.idUsuario === currentUserId) return;
    setRowBusy(row.idUsuario);
    clearStatus();
    try {
      await api.patch(`/users/${row.idUsuario}/status`, {
        activo: row.activo === false,
      });
      setStatus(row.activo === false ? 'Usuario activado.' : 'Usuario desactivado.');
      onUpdated();
    } catch (error) {
      setStatus(apiErrorMessage(error), 'error');
    } finally {
      setRowBusy(null);
    }
  }

  async function deleteUser() {
    if (!deleting || busy || deleting.idUsuario === currentUserId) return;
    setBusy(true);
      clearStatus();
    try {
      await api.delete(`/users/${deleting.idUsuario}`);
      setDeletedIds(ids => [...ids, deleting.idUsuario]);
      setDeleting(null);
      setStatus('Usuario eliminado', 'error');
      onUpdated();
    } catch (error) {
      setStatus(apiErrorMessage(error), 'error');
      setDeleting(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="users-panel users-catalog stack">
      <div className="page-heading users-catalog-heading">
        <h1>Usuarios</h1>
        <button type="button" onClick={() => openEditor()}><Plus size={17} />Crear usuario</button>
      </div>

      <ToastNotice message={status} tone={noticeTone} onDismiss={clearStatus} />

      <section className="users-catalog-list">
        <div className="table-wrap">
          <table className="operational-table users-table">
            <thead>
              <tr><th>Nombre</th><th>Correo</th><th>Perfil</th><th>Empresa</th><th>Estado</th><th className="users-actions-heading">Acciones</th></tr>
            </thead>
            <tbody>
              {users.filter(row => !deletedIds.includes(row.idUsuario)).map((row) => {
                const isCurrentUser = row.idUsuario === currentUserId;
                const isActive = row.activo !== false;
                const pending = Boolean(row.accesoPendiente);
                return (
                  <tr key={row.idUsuario} className={isActive || pending ? undefined : 'user-row-inactive'}>
                    <td>{row.nombreCompleto}</td>
                    <td>{row.email}</td>
                    <td>{row.accesos ? row.accesos.map(g => `${moduleLabel[g.modulo]} · ${profileLabel[g.perfil] ?? g.perfil}`).join(', ') || 'Sin accesos' : row.roles.map((role) => profileLabel[role.nombreRol] ?? role.nombreRol).join(', ')}</td>
                    <td>{row.empresa ?? 'Todas'}</td>
                    <td>{pending ? <span className="status-badge warning">Pendiente de activación</span>
                      : <StatusBadge value={isActive ? 'Activo' : 'Inactivo'} />}</td>
                    <td>
                      <div className="table-actions user-table-actions">
                        <button
                          type="button"
                          className={isActive ? 'user-toggle active' : 'user-toggle'}
                          role="switch"
                          aria-checked={isActive}
                          aria-label={`${isActive ? 'Desactivar' : 'Activar'} a ${row.nombreCompleto}`}
                          title={pending ? 'La cuenta se activa desde el correo' : isCurrentUser ? 'No puedes desactivar tu propia cuenta' : undefined}
                          disabled={rowBusy !== null || isCurrentUser || pending}
                          onClick={() => void toggleUser(row)}
                        ><span /></button>
                        <button type="button" className="secondary compact user-edit-action" aria-label={`Editar a ${row.nombreCompleto}`} onClick={() => openEditor(row)}>
                          <Pencil size={15} />
                        </button>
                        <button
                          type="button"
                          className="secondary compact user-delete-action"
                          aria-label={`Eliminar a ${row.nombreCompleto}`}
                          title={isCurrentUser ? 'No puedes eliminar tu propia cuenta' : undefined}
                          disabled={isCurrentUser}
                          onClick={() => { clearStatus(); setDeleting(row); }}
                        ><Trash2 size={15} /></button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {!users.some(row => !deletedIds.includes(row.idUsuario)) && <p className="empty-state">No hay usuarios registrados para mostrar.</p>}
      </section>

      <Modal title={editing === 'new' ? 'Crear usuario' : 'Editar usuario'} open={editing !== null} onClose={closeEditor}>
        <form className="user-modal-form" onSubmit={save}>
          <div className="user-form-grid user-account-fields">
            <label className="user-field-wide">Nombre completo<input required maxLength={80} value={form.nombreCompleto} onChange={(event) => setForm({ ...form, nombreCompleto: event.target.value })} /></label>
            <label>
              Nombre de usuario
              <input required={editing === 'new' || needsAlias} pattern="[a-z]+[.][a-z0-9]+" maxLength={50}
                readOnly={Boolean(editedUser?.nombreUsuario)} autoCapitalize="none" spellCheck={false}
                placeholder="nombre.apellido" value={form.nombreUsuario}
                onChange={(event) => setForm({ ...form, nombreUsuario: event.target.value })} />
            </label>
            <label>Correo<input type="email" required maxLength={120} value={form.email} readOnly={editing !== 'new'} aria-readonly={editing !== 'new'} onChange={(event) => setForm({ ...form, email: event.target.value })} /></label>
            {!central && <label>Perfil<select required value={form.roleId} onChange={(event) => setForm({ ...form, roleId: event.target.value })}><option value="">Seleccionar</option>{roleOptions.map((role) => <option key={role.idRol} value={role.idRol}>{profileLabel[role.nombreRol] ?? role.nombreRol}</option>)}</select></label>}
            <label>Empresa<select required={newSharedAdmin} value={form.idEmpresa} onChange={(event) => setForm({ ...form, idEmpresa: event.target.value })}><option value="">{newSharedAdmin ? 'Seleccionar empresa' : 'Todas (solo administrador)'}</option>{companies.map((company) => <option key={company.idEmpresa} value={company.idEmpresa}>{company.nombre}</option>)}</select></label>
          </div>

          {editedUser && !central && catalog?.enabled && catalog.modules.length === 3 && catalog.modules.every(module => module.disponible) && <button type="button" className="secondary" onClick={() => { setAdopting(true); setGrants([]); }}>Gestionar accesos por módulo</button>}

          {central && <div className="stack">
            <fieldset className="user-module-accesses"><legend>Accesos</legend>
              {catalog?.modules.map(module => {
                const grant = grants.find(g => g.modulo === module.modulo);
                const previousGrant = editedUser?.accesos?.find(g => g.modulo === module.modulo);
                const profiles = previousGrant && !module.perfiles.includes(previousGrant.perfil)
                  ? [...module.perfiles, previousGrant.perfil] : module.perfiles;
                return <div className="user-form-grid" key={module.modulo}>
                  <label>{moduleLabel[module.modulo]}<select aria-label={`Perfil ${moduleLabel[module.modulo]}`} disabled={busy || !module.disponible} value={grant?.perfil ?? ''} onChange={event => {
                    const perfil = event.target.value;
                    setGrants(previous => [...previous.filter(g => g.modulo !== module.modulo), ...(perfil ? [{ modulo: module.modulo, perfil, idEmpresa: form.idEmpresa ? Number(form.idEmpresa) : null }] : [])]);
                  }}><option value="" disabled={Boolean(previousGrant)}>Sin acceso</option>{profiles.map(perfil => <option key={perfil} value={perfil}>{profileLabel[perfil] ?? perfil}</option>)}</select></label>
                  {previousGrant && <button type="button" className="secondary compact" disabled={busy} onClick={() => void revokeAccess(module.modulo)}>Retirar acceso {moduleLabel[module.modulo]}</button>}
                </div>;
              })}
            </fieldset>
            {(needsRut || form.rut) && <label>RUT del técnico<input required={needsRut} maxLength={12} readOnly={Boolean(editedUser?.rut)} value={form.rut} onChange={event => setForm({ ...form, rut: event.target.value })} /></label>}
          </div>}

          {modalError && <p role="alert" className="alert">{modalError}</p>}
          <div className="user-modal-actions">
            {editedUser && (
              <button type="button" className="secondary"
                title={!editedUser.email ? 'Usuario sin correo' : editedUser.activo === false && !editedUser.accesoPendiente ? 'Activa al usuario para restablecer su contraseña' : undefined}
                disabled={busy || sendingAccess || !editedUser.email || (editedUser.activo === false && !editedUser.accesoPendiente)}
                onClick={() => void sendAccessLink(editedUser)}
              >
                {sendingAccess ? 'Enviando…' : editedUser.accesoPendiente ? 'Reenviar activación' : 'Restablecer contraseña'}
              </button>
            )}
            <button type="submit" disabled={busy || sendingAccess || !form.nombreCompleto.trim() || (central ? !catalog?.enabled || (editing === 'new' || adopting) && !grants.length : !form.roleId)}>{busy ? 'Guardando…' : editing === 'new' ? 'Crear usuario' : 'Guardar'}</button>
          </div>
        </form>
      </Modal>

      <Modal title="Eliminar usuario" open={Boolean(deleting)} onClose={() => { if (!busy) setDeleting(null); }}>
        <section className="user-delete-dialog stack">
          <p>¿Seguro que quieres eliminar a <strong>{deleting?.nombreCompleto}</strong>?</p>
          <div className="user-modal-actions">
            <button type="button" className="secondary" onClick={() => setDeleting(null)}>Cancelar</button>
            <button type="button" className="user-delete-confirm" disabled={busy} onClick={() => void deleteUser()}>{busy ? 'Eliminando…' : 'Eliminar usuario'}</button>
          </div>
        </section>
      </Modal>
    </section>
  );
}
