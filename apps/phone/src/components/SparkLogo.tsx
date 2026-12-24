import type { SVGProps } from "react";

/**
 * HyprLink Spark mark: two asymmetric four-point sparks drawn as monochrome
 * outlines and joined by a flowing connection.
 *
 * Pure `currentColor` geometry with no enclosing shape, gradients or effects.
 * The same geometry is mirrored in `public/icon.svg` and rasterized in
 * `scripts/build.ts`, so update all three together.
 */
export function SparkLogo({
  title,
  ...props
}: Omit<SVGProps<SVGSVGElement>, "viewBox" | "children"> & { title?: string }) {
  const labelled = title !== undefined;
  return (
    <svg
      viewBox="-4 -4 88 112"
      xmlns="http://www.w3.org/2000/svg"
      role={labelled ? "img" : undefined}
      aria-label={title}
      aria-hidden={labelled ? undefined : true}
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
    >
      {labelled ? <title>{title}</title> : null}
      <path d="M20 2C22.24 16 35 22.82 49 17.5C35 22.82 16.52 39.76 7 56C16.52 39.76 13.88 23.7 1 19.5C13.88 23.7 22.24 16 20 2Z" />
      <path d="M73 45C65.16 59 67.8 73.08 79 77C67.8 73.08 60.32 84.08 62 102C60.32 84.08 47.56 76.6 33 85C47.56 76.6 65.16 59 73 45Z" />
      <path d="M19.5 40.5C32 42 40 62 55 64.5" />
    </svg>
  );
}
