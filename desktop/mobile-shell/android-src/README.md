# Native Android sources

`npx cap add android` **generates** the Gradle project under `android/` (which
is gitignored — it is a build artefact, not source). The files in this
directory are the parts Capacitor does not generate: they are copied into the
generated project, as documented in each file's header.

**They are not compiled here.** The container that builds this repository has
no Android SDK, so nothing under `android-src/` is checked by `bun test` or by
a typecheck. What *is* checked is everything they call into: the pairing
parsing, the host registry, the inbox reducer and the wire format all live in
`../src/` and in `notify/ntfy-protocol.ts`, under test.

The approvals side of the Kotlin here is deliberately thin for that reason: it
moves bytes and manages Android lifecycles. The companion files are the
exception. The device key and the credential never pass through the shell's
JavaScript, and an admitted Deck's endpoints and pins are read from the native
store, so those files decide, and their decisions have JVM tests under `test/`
(command in [`BUILDING.md`](../../../BUILDING.md) §5.4).

The shell's own JavaScript can destroy the device key: `resetDeviceKey` asks for
no native gesture, and every Deck then has to be paired again. The page a Deck
serves cannot reach it, since it runs in a separate WebView with no Capacitor
bridge.

A pairing is stored when the pairing screen delivers its result, and not before.
If Android kills the process between that write and the answer reaching the
shell, the phone keeps an admission the shell does not list, and the Deck it
evicted to make room shows as not admitted: scan that Deck again.

## Install

The full toolchain and the step-by-step live in
**[`BUILDING.md`](../../../BUILDING.md) §5**, including the four edits §5.2
walks through on top of `cap add android`'s output: the Kotlin plugin (added
first, or the `.kt` files here are never compiled and the build goes green
with none of the app's native capabilities), the `minSdkVersion` bump, the two
Gradle dependencies Capacitor does not bring (`androidx.biometric`,
`androidx.webkit`), and the manifest merge.

The short version: `npx cap add android` generates the project, then the files
here are copied into it and the manifest blocks merged.

## What each file is for

| File | Covers |
|---|---|
| `java/io/koryphaios/parastates/MainActivity.kt` | hidden recent-apps thumbnail (`FLAG_SECURE` below API 33), biometric gate on launch and on resume |
| `java/io/koryphaios/parastates/ApprovalTapActivity.kt` | the non-exported activity a notification tap lands on; hands the approval id to `MainActivity` |
| `java/io/koryphaios/parastates/ParastatesShellPlugin.kt` | the `ParastatesShell` bridge `platform.ts` calls |
| `java/io/koryphaios/parastates/ApprovalService.kt` | the foreground service that keeps listening in Doze |
| `java/io/koryphaios/parastates/CompanionIdentity.kt` | the device key every Deck enrols, its fingerprint, and the check that an existing key can serve TLS |
| `java/io/koryphaios/parastates/CompanionEnrollment.kt` | `propose` and `status` over pinned mTLS, and the validation of every answer |
| `java/io/koryphaios/parastates/CompanionPairingActivity.kt` | the pairing screen: the number to type on the Deck and the 16 fingerprint groups, then polling until the Deck confirms |
| `java/io/koryphaios/parastates/CompanionAdmissionStore.kt` | what each Deck granted (endpoints with their pins, credential), bound to its `armEpoch`; keeps the 12 most recently used |
| `java/io/koryphaios/parastates/CompanionWebView.kt` | the admitted-Deck viewer: endpoints tried in order behind a progress indicator, an error screen with a way back when none answers, certificate pin, client key, credential seeded into the pinned page alone |
| `AndroidManifest-additions.xml` | permissions, the service type declaration and the non-exported activities |
| `jvm-test.init.gradle` | adds `test/` to the generated project's unit tests |

The server pin is enforced twice, once per TLS client: `CompanionEnrollment`
pins its own `HttpsURLConnection` with a trust manager, and `CompanionWebView`
pins in `onReceivedSslError`, the only trust hook a WebView offers.

The admission file is versioned. An entry written by an earlier build, with one
`origin` and one pin, reads as a single endpoint and is rewritten at the next
write; the device key is untouched, so no Deck has to be paired again.

## The two traps these files exist to avoid

**Doze cuts the network with the screen off.** A WebView cannot listen
passively: Android suspends network access and ignores wakelocks. Only a
foreground service survives, and since Android 15 the `dataSync` type is capped
at 6 h per 24 h — a cap that would silently kill approvals overnight, which is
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
