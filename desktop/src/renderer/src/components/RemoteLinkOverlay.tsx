import React from 'react'
import { useDeck } from '../store'
import { useT } from '../i18n'
import { retryRemoteConnection } from '../remote-api'
import { GLYPH_BADGES } from './icons'

export function RemoteLinkOverlay(): React.JSX.Element | null {
  const t = useT()
  const remote = useDeck((s) => s.remote)
  const remoteLink = useDeck((s) => s.remoteLink)
  if (!remote || remoteLink === 'connected' || remoteLink === null) return null
  if (remoteLink === 'revoked') {
    return (
      <div className="remote-overlay remote-overlay-revoked" role="alert">
        <div className="remote-overlay-icon">{GLYPH_BADGES.torchOut}</div>
        <h2>{t('companion.revoked')}</h2>
        <p>{t('companion.revokedHint')}</p>
      </div>
    )
  }
  return (
    <div className="remote-overlay" role="alert">
      {remoteLink === 'connecting' ? (
        <>
          <div className="remote-overlay-icon">{GLYPH_BADGES.torchLit}</div>
          <h2>{t('companion.reconnecting')}</h2>
        </>
      ) : (
        <>
          <div className="remote-overlay-icon">{GLYPH_BADGES.torchOut}</div>
          <h2>{t('companion.hostGone')}</h2>
          <p>{t('companion.hostGoneHint')}</p>
          <button className="primary" onClick={() => retryRemoteConnection()}>
            {t('companion.retry')}
          </button>
        </>
      )}
    </div>
  )
}
