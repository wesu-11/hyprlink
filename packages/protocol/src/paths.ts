/**
 * Well-known local names shared by the daemon and the CLI.
 *
 * Kept free of Node imports so the phone PWA can import the protocol package
 * without pulling in filesystem code.
 */
export const HYPRLINK_RUNTIME_DIR_NAME = "hyprlink";
export const DAEMON_SOCKET_NAME = "daemon.sock";
export const ENGINE_SOCKET_NAME = "localsend.sock";
export const HYPRLINK_CONFIG_DIR_NAME = "hyprlink";
export const HYPRLINK_CONFIG_FILE_NAME = "config.toml";
