# Native Android project

The Capacitor Android project, tracked in git: the Gradle files, the manifest,
the resources, the Kotlin sources under `app/src/main/java/` and their JVM unit
tests under `app/src/test/java/`. `npx cap sync android` regenerates
`capacitor.settings.gradle`, `app/capacitor.build.gradle`, the web assets and
the Cordova plugin folder; everything else is edited here.

**Nothing in the repository's own gate compiles this.** `bun test` and the
typecheck need no Android SDK. What *is* checked there is everything the Kotlin
calls into: the pairing parsing, the host registry, the inbox reducer and the
wire format all live in `../src/` and in `notify/ntfy-protocol.ts`, under test.

The approvals side of the Kotlin here is deliberately thin for that reason: it
moves bytes and manages Android lifecycles. The companion files are the
exception. The device key and the credential never pass through the shell's
JavaScript, and an admitted Deck's endpoints and pins are read from the native
store, so those files decide, and their decisions have JVM tests.

The shell's own JavaScript can destroy the device key: `resetDeviceKey` asks for
no native gesture, and every Deck then has to be paired again. The page a Deck
serves cannot reach it, since it runs in a separate WebView with no Capacitor
bridge.

A pairing is stored when the pairing screen delivers its result, and not before.
If Android kills the process between that write and the answer reaching the
shell, the phone keeps an admission the shell does not list, and the Deck it
evicted to make room shows as not admitted: scan that Deck again.

## Build

The toolchain and the commands, JVM tests included, are in
**[`BUILDING.md`](../../../BUILDING.md) §5**.

## What each file is for

Kotlin files live in `app/src/main/java/io/koryphaios/parastates/`.

| File | Covers |
|---|---|
| `MainActivity.kt` | hidden recent-apps thumbnail (`FLAG_SECURE` below API 33), biometric gate on launch and on resume |
| `ApprovalTapActivity.kt` | the non-exported activity a notification tap lands on; hands the approval id to `MainActivity` |
| `ParastatesShellPlugin.kt` | the `ParastatesShell` bridge `platform.ts` calls |
| `ApprovalService.kt` | the foreground service that keeps listening in Doze |
| `CompanionIdentity.kt` | the device key every Deck enrols, its fingerprint, and the check that an existing key can serve TLS |
| `CompanionEnrollment.kt` | `propose` and `status` over pinned mTLS, and the validation of every answer |
| `CompanionPairingActivity.kt` | the pairing screen: the number to type on the Deck and the 16 fingerprint groups, then polling until the Deck confirms |
| `CompanionAdmissionStore.kt` | what each Deck granted (endpoints with their pins, credential), bound to its `armEpoch`; keeps the 12 most recently used |
| `CompanionWebView.kt` | the admitted-Deck viewer: endpoints tried in order behind a progress indicator, an error screen with a way back when none answers, certificate pin, client key, credential seeded into the pinned page alone |

`app/src/main/AndroidManifest.xml` holds the permissions, the service type
declaration and the non-exported activities.

The server pin is enforced twice, once per TLS client: `CompanionEnrollment`
pins its own `HttpsURLConnection` with a trust manager, and `CompanionWebView`
pins in `onReceivedSslError`, the only trust hook a WebView offers.

The admission file is versioned. An entry written by an earlier build, with one
`origin` and one pin, reads as a single endpoint and is rewritten at the next
write; the device key is untouched, so no Deck has to be paired again.

## Two platform limits that shape the code

**Doze cuts the network with the screen off.** A WebView cannot listen
passively: Android suspends network access and ignores wakelocks. Only a
foreground service survives, and since Android 15 the `dataSync` type is capped
at 6 h per 24 h, a cap that would silently kill approvals overnight, which is
exactly when they matter. `ApprovalService` therefore declares
`connectedDevice`, which has no such cap and is the honest description of what
it does (it maintains a link to the operator's broker on their behalf). OEM
skins kill beyond AOSP rules, so the app also asks for a battery-optimisation
exemption on first pair.

**ntfy action buttons carry a fixed body.** They can express a verdict or one
choice, never free text. So the notification posted by `ApprovalService` carries
Approve and Reject only when the message asks for a verdict, one button per
option when a choice question has at most two (the answer carries the button's
position, never a value read from the message), and always an "Answer…" action
that opens the app on the request, where the compose box lives and, past two
options, the choices.
