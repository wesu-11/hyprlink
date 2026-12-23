# Decision note 0002: LocalSend trust and verification lifecycle

Status: investigation record for Phase 2.1. It does not modify the frozen
architecture v3.6; it records verified behaviour and how to diagnose repeated
prompts.

## Trust stores and their lifetimes

| State | Location | Lifetime | Evidence |
|---|---|---|---|
| LocalSend certificate + key | `~/.local/state/hyprlink/localsend/identity.pem` (0600, dir 0700) | Persists across restarts; only generated when missing; never overwritten | `identity.rs`: `generated_identity_persists_across_loads`, `identity_is_not_replaced_by_a_second_generation`; engine-bridge integration test compares the fingerprint before and after a real engine restart |
| Paired peer fingerprints | `~/.local/state/hyprlink/localsend/paired-v2.json` (0600) | Persists across restarts | `pairing.rs`: `records_round_trip`, `remove_and_update_persist` |
| Discovery observation (`verified`, `transferable`, channels) | In memory | Ephemeral per engine run | `discovery.rs`; a peer is `verified` only from a live TLS-proved connection |
| Daemon projection | In memory, rebuilt from the engine snapshot | Ephemeral per daemon run | `apps/daemon/src/localsend/{state,service}.ts` |

The LocalSend fingerprint is the SHA-256 of the certificate DER. Normal
restarts reuse the same identity; deleting the state directory or losing
`identity.pem` creates a new device identity and invalidates peer trust.

Discovery is not pairing. A paired phone that has not contacted the engine
since it restarted may briefly appear "Unverified" in the UI until the first
TLS interaction. Nothing is ever trusted from discovery alone, and
verification is never persisted as a shortcut.

## Which prompt is occurring?

Three different prompts are commonly confused:

1. **HyprLink's incoming approval card (ours).** Shown for every offer from an
   unpaired sender, or from a paired sender when auto-accept is off. It can be
   suppressed only for a sender whose fingerprint was proved by TLS **and** is
   present in `paired-v2.json`, and only when
   `[localsend] auto_accept_paired = true` (Settings → Transfer policy). The
   development harness always asks; the installed service honours the setting.
2. **Android LocalSend's receive prompt (not ours).** Appears on the phone
   when the desktop sends files to it. HyprLink has no code on the phone and
   cannot answer, pre-accept or suppress it.
3. **An Android certificate/identity confirmation.** Usually means the phone
   sees the desktop as a new device: the desktop identity changed (state
   directory lost or restored elsewhere), or the Android app does not persist
   the peer. HyprLink cannot inspect or change Android's storage.

## Why a trusted device might seem to need verification again

- Auto-accept is off (the default): a per-transfer approval is by design.
- The transfer direction is desktop → phone: the prompt belongs to Android
  LocalSend.
- Quick-share reports the peer as unavailable: it was not currently
  discovered/verified, so the send fails closed instead of prompting or
  choosing another device.
- The phone's LocalSend identity changed (app data cleared or reinstalled):
  it is a new fingerprint and must be paired again explicitly.
- `identity.pem` was lost or regenerated: every peer sees a new desktop.
  Back up the state directory.
- The phone connected over plain HTTP (encryption disabled): the TLS-only
  engine rejects it and never marks it verified.

## Diagnosis

- The device card and the incoming approval card show `Verified TLS` and
  `Paired` separately. A prompt with `Paired` shown is HyprLink's policy
  prompt; enable auto-accept for paired devices if desired.
- Settings → LocalSend identity shows the current fingerprint. It must be
  identical after a restart.
- A prompt that appears on the phone while receiving cannot be seen by
  HyprLink: it is Android-side.

## Non-changes

No TLS verification was weakened, no fingerprint is trusted from discovery,
no new peer is silently trusted, and forgetting a paired device remains
available on the Devices page.

## First-contact trust (final Phase 2 policy)

Four states are kept distinct:

| State | Source |
|---|---|
| Transport reachable / HTTPS available | `DeviceView.verified` (pinned core observation) |
| Fingerprint observed | `DeviceView.fingerprint` (certificate-derived on TLS) |
| Identity explicitly trusted | the user's confirmation, persisted in `paired-v2.json` |
| Paired LocalSend device | `paired-v2.json` (the only persistent trust record) |

- A successful HTTPS probe, an announcement, an alias or an IP address never
  approves a device. The core's discovery probes are deliberately unpinned
  (trust on first use), so HyprLink treats their result as reachability only.
- Every outgoing transfer requires the exact certificate fingerprint in
  `paired-v2.json`, including manual-IP targets. `send` resolves the target,
  requires a TLS-verified observation, checks trust, and then pins the exact
  fingerprint for the connection. A mismatch fails the handshake.
- First contact is approved only from Quickshell: the device's complete
  SHA-256 fingerprint is shown in a confirmation dialog, and only the explicit
  "Trust device" action calls `localsend.pairDevice`.
- A changed identity at a previously paired address is shown as
  "Identity changed" and never inherits the old pairing; the old record stays
  until the user forgets it.
- Discovery never creates a pairing, and no code path converts a probe into
  trust automatically.

## Phase 2.2 investigation result

Observed on this machine (read-only inspection):

- `identity.pem` exists (2717 bytes, mode 0600) and `paired-v2.json` contained
  **zero devices**. The dashboard's "Not paired" was therefore accurate: there
  was no saved pairing to project. No projection bug was found in that path.
- "Unverified" is the discovery store's state. The pinned core marks a device
  verified only after a successful pinned HTTPS request
  (`Observation::Reached`); an inbound connection triggers a dial-back. A
  device that was only ever reached inbound (or is not reachable back) stays
  unverified. Discovery is never treated as pairing.
- The most likely reason no pairing existed: pairing is an explicit action,
  and the Phase 1 `engine-harness` had no pair command, so accepting a
  transfer never created a pairing record.

Fixes made from this investigation:

- Fingerprints are normalized to uppercase at every boundary (Rust pairing
  store on load/lookup/store/remove, daemon IPC params, UI comparisons), so a
  lowercase client or legacy file cannot create a pairing the discovery
  identity never matches.
- The daemon refreshes discovery after reconnecting to the engine, probing
  saved paired channels so a paired device is rediscovered after restarts.
- The dashboard refreshes the paired list when the engine reconnects and shows
  saved pairings even while the device is not discovered.
- A regression test seeds a pairing, restarts the engine and the daemon, and
  asserts it is still projected; it also verifies Forget is durable across a
  further engine restart.
