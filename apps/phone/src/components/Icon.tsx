import type { SVGProps } from "react";

export type IconName =
  | "monitor"
  | "layers"
  | "sliders"
  | "keyboard"
  | "chevron-up"
  | "chevron-down"
  | "focus"
  | "float"
  | "fullscreen"
  | "move"
  | "close"
  | "terminal";

/**
 * Small monochrome stroke icon set for the phone UI.
 *
 * Icons are presentational: interactive controls supply their own accessible
 * name and tooltip.
 */
export function Icon({
  name,
  size = 18,
  ...props
}: Omit<SVGProps<SVGSVGElement>, "width" | "height" | "viewBox" | "children"> & {
  name: IconName;
  size?: number;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...props}
    >
      {name === "monitor" ? (
        <>
          <rect x="3" y="4" width="18" height="13" rx="2" />
          <path d="M8 20h8" />
          <path d="M12 17v3" />
        </>
      ) : null}
      {name === "sliders" ? (
        <>
          <path d="M4 8h10M18 8h2M4 16h4M12 16h8" />
          <circle cx="16" cy="8" r="2" />
          <circle cx="10" cy="16" r="2" />
        </>
      ) : null}
      {name === "keyboard" ? (
        <>
          <rect x="2" y="6" width="20" height="12" rx="2" />
          <path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10" />
        </>
      ) : null}
      {name === "layers" ? (
        <>
          <path d="M12 3 3 8l9 5 9-5-9-5Z" />
          <path d="m3 12 9 5 9-5" />
          <path d="m3 16 9 5 9-5" />
        </>
      ) : null}
      {name === "chevron-up" ? <path d="m6 15 6-6 6 6" /> : null}
      {name === "chevron-down" ? <path d="m6 9 6 6 6-6" /> : null}
      {name === "focus" ? (
        <>
          <circle cx="12" cy="12" r="3" />
          <path d="M12 2v4M12 18v4M2 12h4M18 12h4" />
        </>
      ) : null}
      {name === "float" ? (
        <>
          <rect x="9" y="4" width="11" height="11" rx="2" />
          <path d="M5 8v9a2 2 0 0 0 2 2h9" />
        </>
      ) : null}
      {name === "fullscreen" ? (
        <>
          <path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5" />
        </>
      ) : null}
      {name === "move" ? (
        <>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M8 12h8M12 8l4 4-4 4" />
        </>
      ) : null}
      {name === "close" ? <path d="M6 6l12 12M18 6 6 18" /> : null}
      {name === "terminal" ? (
        <>
          <path d="m5 7 5 5-5 5" />
          <path d="M12 17h7" />
        </>
      ) : null}
    </svg>
  );
}
