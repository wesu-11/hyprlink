import { SparkLogo } from "./SparkLogo.tsx";

export function Brand({ large = false }: { large?: boolean }) {
  return (
    <div className={large ? "brand large" : "brand"}>
      <SparkLogo className="brand-spark" />
      <span className="brand-name">HyprLink</span>
    </div>
  );
}
