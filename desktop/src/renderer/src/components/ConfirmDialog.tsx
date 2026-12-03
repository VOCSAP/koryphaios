import { useT } from '../i18n'

export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  tone = 'danger',
  details,
  monoDetails,
  onConfirm,
  onCancel
}: {
  title: string
  message: string
  confirmLabel?: string
  /** The objects the confirmation acts on, listed under the message. */
  details?: string[]
  /** For details that carry identifiers the operator compares character by character. */
  monoDetails?: boolean
  // 'danger' (default) keeps every existing call site's red destructive
  // confirm button unchanged. 'neutral' is for confirmations that are
  // reversible / delete nothing (e.g. clearing a queue) -- it reuses the
  // plain .primary blue accept/validate archetype (DESIGN.md section 2)
  // instead of inventing a new colour, so it needs no styles.css change.
  tone?: 'danger' | 'neutral'
  onConfirm: () => void
  onCancel: () => void
}): React.JSX.Element {
  const t = useT()
  return (
    <div className="modal-backdrop" onMouseDown={onCancel}>
      <div className="modal modal-confirm" onMouseDown={(e) => e.stopPropagation()}>
        <h2>{title}</h2>
        <p className="confirm-msg">{message}</p>
        {details && details.length > 0 && (
          <ul className={monoDetails ? 'confirm-details is-mono' : 'confirm-details'}>
            {details.map((d, i) => (
              <li key={i}>{d}</li>
            ))}
          </ul>
        )}
        <div className="modal-actions">
          <button onClick={onCancel} autoFocus>
            {t('common.cancel')}
          </button>
          <button
            className={tone === 'neutral' ? 'primary' : 'primary danger'}
            onClick={onConfirm}
          >
            {confirmLabel ?? t('common.delete')}
          </button>
        </div>
      </div>
    </div>
  )
}
