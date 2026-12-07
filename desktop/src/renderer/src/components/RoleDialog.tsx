import { useEffect, useRef, useState } from 'react'
import { useT } from '../i18n'
import { RoleField } from './PeerOptionFields'

/** Enter is not bound at window level: RoleField's "Other..." input uses it to add a role. */
export function RoleDialog({
  name,
  role,
  exited,
  onConfirm,
  onCancel
}: {
  name: string
  role: string
  exited: boolean
  onConfirm: (role: string) => Promise<void>
  onCancel: () => void
}): React.JSX.Element {
  const t = useT()
  const [choice, setChoice] = useState(role)
  const [pending, setPending] = useState(false)
  // The state only disables the buttons on the next render; two clicks in one batch both see it false.
  const sentRef = useRef(false)
  const unchanged = choice === role

  const confirm = (): void => {
    if (sentRef.current || unchanged) return
    sentRef.current = true
    setPending(true)
    void onConfirm(choice)
  }

  const cancel = (): void => {
    if (!pending) onCancel()
  }
  const cancelRef = useRef(cancel)
  cancelRef.current = cancel

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      cancelRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  return (
    <div className="modal-backdrop" onMouseDown={cancel}>
      <div className="modal modal-confirm" onMouseDown={(e) => e.stopPropagation()}>
        <h2>{t('role.dialogTitle', { name })}</h2>
        <RoleField value={choice} disabled={pending} onChange={setChoice} />
        <p className="confirm-msg">
          {exited ? t('role.nextLaunchNote', { name }) : t('role.restartWarning', { name })}
        </p>
        <div className="modal-actions">
          <button onClick={cancel} disabled={pending}>
            {t('common.cancel')}
          </button>
          <button className="primary" onClick={confirm} disabled={pending || unchanged}>
            {exited ? t('role.save') : t('role.confirm')}
          </button>
        </div>
      </div>
    </div>
  )
}
