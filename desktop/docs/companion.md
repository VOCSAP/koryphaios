# Mobile companion (LAN and VPN access from a phone)

The **Companion** dialog lets the operator access the Deck from Parastatès
on a private network, either the LAN or a VPN installed on both devices.
It does not publish the Deck on the Internet.

> **Not to be confused with remote approvals.** Companion shows the Deck's
> window and requires a reachable, running Deck. Remote approvals reach a phone
> that is not connected to the Deck; they are a different feature with a
> different pairing, see [notifications.md](notifications.md). Parastatès pairs
> for each separately: unpairing one never affects the other.

## Pairing

1. Connect the phone to the Deck's Wi-Fi network. In **Companion**, select
   the LAN interface and, if needed, a VPN interface, then click
   **Start mobile access**. These choices apply to this start only.
2. Scan the QR with **Parastatès**. It contains the Deck's identity, its
   ordered LAN/VPN addresses, their certificate pins and a one-time pairing
   token. Scanning proposes the phone's device key; it does not grant access.
3. Compare the fingerprint groups shown on the phone with the candidate on
   the Deck. Enter the phone's confirmation code on the Deck to admit it.

Parastatès checks the pinned certificate from the first connection and uses
its native device key for mTLS. An ordinary browser cannot pair or access
the Deck: do not bypass a browser certificate warning to obtain access.
The same device key serves every paired Deck, while each Deck grants its
own admission. The credential stays native until it is seeded into that
Deck's pinned page; the shell's JavaScript never receives it.

Closing the Deck, stopping or restarting mobile access, or revoking the phone
invalidates its admission. Pair again with a new QR when access is rearmed.
A temporary network interruption alone does not require another QR: return
to the Parastatès Deck list and choose **Open** while the admission is live.

## Several Decks on one phone

Parastatès keeps a **list** of paired Decks with a selector. LAN and VPN
addresses of the same Deck are one entry, not separate pairings.

- Re-scanning the same Deck and arming must carry the same endpoint list.
  A new arming replaces that Deck's descriptor; restarting the Deck app
  creates a new Deck identity and can leave an older entry to forget.
- An existing mono-address admission remains usable on that address. An app
  update does not infer or trust an additional VPN address from shell storage;
  pair with a new QR containing both endpoints to use both.

## Away from the Wi-Fi

Install and configure **Tailscale or another VPN on both the PC and phone**
before pairing. The VPN and the PC's network policy must allow the phone to
reach the selected PC address and the companion's ephemeral TCP port.
Kory does not configure the VPN or modify firewall rules. No fixed companion
port, Internet port forwarding or router DMZ route is required.

Start mobile access with the LAN and VPN interfaces selected, then pair by
QR over Wi-Fi. When using the mobile network, enable the phone's VPN and
choose **Open** for that Deck in Parastatès. It tries the saved LAN endpoint
first, then the VPN endpoint if the LAN transport is unavailable. A wrong
certificate pin or TLS failure is reported, not bypassed. A compatible
multi-endpoint Deck and Parastatès app are both required; installing a VPN
alone does not add an endpoint to an existing pairing.

**Open without a new QR is supported while the admission lives. Transparent
handover of an already open page is not:** return to the Deck list and open
it again after changing networks. The page's Retry action does not choose
another endpoint.

If a selected PC interface disappears, its endpoint becomes unavailable;
the other endpoint and admissions remain active. Returning at the same
address and port permits reuse without another QR. If rebinding that port
fails, the endpoint stays unavailable with an error. A new PC address or an
additional interface requires an explicit restart of mobile access and a
new QR; saved addresses and pins are never changed silently.

## Device management

The dialog lists **paired devices** (address, first paired, last seen) with
per-device **Revoke** and **Revoke all** (the lost-phone kill switch).
Starting/stopping the companion and revoking devices are desktop-only,
physical-presence actions; a remote client cannot perform them.

## The mobile UI

The phone gets a touch-oriented view of the window: session/agent status, the
roadmap as swimlane columns (drag cards between statuses, with undo), and
basic interactions (paste into a session prompt, move cards, answer the
inbox). It is not a full replacement for the desktop window.

## Answering from the phone

A paired phone settles the same requests as the Deck: it answers a question
(an offered option or free text), allows or denies a permission, hands a
request back to the terminal, or acknowledges it, from the inbox or from the
panel on the session's terminal. The first answer wins: if another surface
answered first, the phone is told so.

This gives the phone your authority over what agents are allowed to do,
including letting the supervisor spawn sessions. Admit only a phone you
control, and **Revoke** it as soon as it is lost. A revocation stops the next
message; it cannot take back an answer already received by the Deck.

Each answer sent from a phone is recorded in the Deck's journal with the
device, its address and the request, never the text of the answer.
