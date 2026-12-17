# Parastatès — the Koryphaios companion app

*παραστάτης*, the chorus member who stands beside the leader: Koryphaios leads
the chorus, Parastatès stands next to it.

One app, **two features that must not be confused** (PLAN N5).

|  | Companion | Approvals |
|---|---|---|
| What it is | the Deck's UI, mirrored on the phone | answering a waiting session |
| Reaches you | on the **same Wi-Fi** as that Deck | **anywhere**, through the broker + ntfy |
| Needs a Deck running | yes — it serves the UI | **no** |
| Paired with | one entry **per Deck** | one **operator identity** |
| Pairing lives in | `koryphaios.companion.*` | `koryphaios.approvals.*` |

A device can do both. They are still two pairings, two lifecycles and two
threat models: forgetting every Deck must not cost you your approvals, and
unpairing approvals must not forget your Decks. A test holds that property
(`tests/mobile-shell-approvals.test.ts`).

## This directory is a scaffold, not an APK

Building needs the Android SDK + Gradle, which are not present in the CI/dev
container. What *is* verified here is everything that decides anything:

```bash
bun test tests/mobile-shell-*.test.ts       # no device needed
bunx tsc --noEmit -p desktop/mobile-shell/tsconfig.json
cd desktop/mobile-shell && npm run build    # proves the bundle builds
```

The wire format is not restated in this directory: `src/` imports
`notify/ntfy-protocol.ts` — the module the **broker** uses — so the two ends
cannot drift. That import is why `stripControl`/`truncate` live in a
dependency-free `shared/text.ts`: the protocol has to bundle into a WebView,
where `node:crypto` does not exist. The built bundle is ~14 KB and pulls in no
Node builtin.

## Layout

```
src/            decision logic — pure, under `bun test`
  storage.ts          the persistence seam (Preferences / localStorage / Map)
  paired-hosts.ts     COMPANION: the Deck registry, code filter and error texts
  approval-pairing.ts APPROVALS: the ntfy pairing
  approval-inbox.ts   APPROVALS: the reducer over received messages
  ntfy-client.ts      the phone's two legs to ntfy (foreground)
  platform.ts         the native seam, with a fallback where a browser has one
  app.ts              DOM wiring only
www/            index.html + the built bundle (www/dist is gitignored)
android/        the native Android project, Kotlin and its tests included -- see its README
```

## Companion mode: several Decks

Pairing starts from the v2 code the Deck shows. A native screen proposes this
phone's device key over mutual TLS, the operator compares the key's 16 groups
and types on the Deck the number the phone shows, and the Deck admits the key.
The shell keeps only the public description of each Deck (`deckId`, `armEpoch`,
endpoints, date). What the Deck grants stays in a native file that is not exposed
through Preferences or a PluginCall; only the native admission store and viewer
read it. The shell opens a Deck by `{deckId, armEpoch}`.

A code lists one or more endpoints, each an address with its certificate pin
(one certificate serves them all, and the phone refuses a code saying otherwise):
the Wi-Fi address first, then optionally the PC's address on a VPN. Pairing uses
the first. **Open** tries them in order, three seconds each, so a Deck paired at
home opens from a mobile network through the VPN with no new code. The VPN itself
is set up outside the app, on the PC and on the phone.

What is easy to get wrong:

- **An entry is a `deckId`, not an address.** Two Decks may answer at the same
  address, and a `deckId` lasts one run of the desktop app.
- **The name shown is not the identity.** The code may carry a project and a
  host name: the list shows the project, then the host and address. Anyone can
  print a code, so nothing is decided from those names. Without them the
  address is the title.
- **Restarting the APP does not ask for a new code; restarting the companion
  server does.** Each start is a new arm that ends every admission. After a
  restart of the desktop app the port and the `deckId` change too, so the old
  entry is dead: forget it, or let the phone drop its oldest pairing when it is
  full. The native side alone picks it, and the shell names it.
- **Opening reports only what fails before the viewer starts.** `openHost`
  resolves once the viewer is launched. After that the viewer shows a progress
  indicator while it tries the addresses. When none answers it stays on an error
  with a "Back to list" button; a connection that could not be verified, a
  refusal or an unusable key still show a message and close it.
- **Only an address that does not answer leads to the next one.** A certificate
  that does not match, or a TLS error of any other kind, ends the opening. Once
  an address is verified the viewer stays on it: losing the network later does
  not switch to another, so close the viewer and open the Deck again.
- **Only a private IP literal is accepted from a code.** A host name is refused
  even when it looks local.
- **The device key is one per phone.** "Reset this phone's key" deletes it and
  every admission.
- **A phone that paired by URL loses that pairing at first start** and is told
  to scan each Deck again. Companion stays off until the old keys are erased.
  The approvals pairing is untouched.

## Approvals mode: reachable anywhere

Scanning the QR from `Settings > Notifications > Parastatès` stores the
ntfy relay and the two topics, then publishes the pairing code so the broker
binds the topic to your operator identity. From then on:

- questions arrive on the notification topic — as an Android notification when
  the foreground service is running, in the app's list either way;
- **Approve / Reject** are one tap, from the notification or the list;
- **choices** of a question with up to three options are one tap each in the
  app's list. Past three, the options are listed in the text and the answer is
  typed;
- **free text** is typed in the app. It cannot be a notification action: an
  ntfy action button carries a *fixed* body (EXPLORATION §4.3c). That single
  constraint is why this screen exists rather than leaning on the official
  ntfy app.

Answering is publishing on the replies topic. Whether the answer *wins* is the
broker's decision, never the phone's (C-1); a request answered elsewhere is
retired by the closing message the broker publishes, because ntfy cannot edit
a delivered one.

**Update order: install the APK before updating the broker.** An APK without
choice support reads any action button as Approve / Reject, so on a question
with options it hides the text box and the broker refuses the verdict.

## What is native, and why it has to be

| Capability | Why a WebView cannot |
|---|---|
| Foreground service (`connectedDevice`) | Doze suspends network access and ignores wakelocks. `dataSync` is capped at 6 h/24 h since Android 15 — it would die overnight, silently |
| Notification actions | the app is not running when the request arrives |
| Certificate pinning | the WebView's only hook is `onReceivedSslError`, and its default is to cancel |
| Device key and mutual TLS | a page cannot hold an AndroidKeyStore key |
| Hidden recent-apps thumbnail (`FLAG_SECURE` below API 33) + biometric gate | a terminal leaks paths and sometimes secrets into the recent-apps thumbnail |
| Battery-optimisation exemption | OEM skins kill beyond AOSP rules (dontkillmyapp.com) |
| QR scanning | camera access |

Without the plugin, the approvals flow can still be walked through in a plain
browser: `scanQr` falls back to a prompt and `startApprovalService` returns
false (foreground-only operation). Companion mode only explains that it needs
the Android app.

## Building it

The toolchain (JDK 21, Android SDK, the two Gradle dependencies Capacitor does
not bring) and the step-by-step are in **[`BUILDING.md`](../../BUILDING.md) §5**
— one place, so they cannot drift from the desktop instructions next to them.

Field checks that need a real phone are listed in `BACKLOG.md` §3.2; the
companion pairing campaign is `runbooks/companion-mtls-validation.md`.
