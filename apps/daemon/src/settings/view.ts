import {
  type LocalSendStatus,
  type SettingsUpdateParams,
  type SettingsView,
} from "@hyprlink/protocol";
import type { Phase4Config } from "../config/schema.ts";
import { DaemonConfigSchema, type DaemonConfig } from "../config/schema.ts";

/**
 * Projects the daemon configuration for local clients.
 *
 * The receive directory shows the configured override, or the engine's actual
 * directory when no override is set. An empty value while the engine is down
 * means "unknown/default", which the UI must show honestly.
 */
export function settingsView(
  config: DaemonConfig,
  engineStatus: LocalSendStatus | null,
): SettingsView {
  return {
    share: {
      screenshotDirectory: config.share.screenshot_directory,
      downloadsDirectory: config.share.downloads_directory,
      defaultRecipientFingerprint: config.share.default_recipient_fingerprint,
      localShortcutsEnabled: config.share.quick_share.local_shortcuts_enabled,
    },
    localsend: {
      receiveDir:
        config.localsend.receive_directory !== ""
          ? config.localsend.receive_directory
          : (engineStatus?.receiveDir ?? ""),
      autoAcceptPaired: config.localsend.auto_accept_paired,
      offerTimeoutSecs: config.localsend.offer_timeout_seconds,
    },
    phase4: {
      inputEnabled: config.phase4.inputEnabled,
      powerEnabled: config.phase4.powerEnabled,
    },
  };
}

/**
 * Applies a validated partial update to the configuration.
 *
 * The result is re-validated by the schema, so an update can never produce a
 * configuration the daemon would refuse to load after a restart.
 */
export function applySettingsUpdate(
  config: DaemonConfig,
  patch: SettingsUpdateParams,
): DaemonConfig {
  const share = patch.share;
  const localsend = patch.localsend;
  const phase4 = patch.phase4;
  return DaemonConfigSchema.parse({
    ...config,
    share: {
      ...config.share,
      screenshot_directory:
        share?.screenshotDirectory ?? config.share.screenshot_directory,
      downloads_directory: share?.downloadsDirectory ?? config.share.downloads_directory,
      quick_share: {
        ...config.share.quick_share,
        local_shortcuts_enabled:
          share?.localShortcutsEnabled ??
          config.share.quick_share.local_shortcuts_enabled,
      },
    },
    localsend: {
      ...config.localsend,
      receive_directory:
        localsend?.receiveDir ?? config.localsend.receive_directory,
      auto_accept_paired:
        localsend?.autoAcceptPaired ?? config.localsend.auto_accept_paired,
      offer_timeout_seconds:
        localsend?.offerTimeoutSecs ?? config.localsend.offer_timeout_seconds,
    },
    phase4: {
      ...config.phase4,
      inputEnabled: phase4?.inputEnabled ?? config.phase4.inputEnabled,
      powerEnabled: phase4?.powerEnabled ?? config.phase4.powerEnabled,
    },
  });
}

/**
 * Sets or clears the default quick-share recipient.
 *
 * Kept separate from {@link applySettingsUpdate}: the generic settings path
 * must never be able to select a recipient without the verified/paired check
 * the daemon performs in `localsend.setDefaultPeer`.
 */
export function setDefaultPeerInConfig(
  config: DaemonConfig,
  fingerprint: string,
): DaemonConfig {
  return DaemonConfigSchema.parse({
    ...config,
    share: { ...config.share, default_recipient_fingerprint: fingerprint },
  });
}

/**
 * Persists the phone API enable switch.
 *
 * Kept separate from {@link applySettingsUpdate}: enabling the phone API binds
 * a LAN listener, so it has its own explicit daemon command and never rides
 * along with an unrelated settings patch.
 */
export function setPhoneEnabledInConfig(
  config: DaemonConfig,
  enabled: boolean,
): DaemonConfig {
  return DaemonConfigSchema.parse({
    ...config,
    phone: { ...config.phone, enabled },
  });
}
