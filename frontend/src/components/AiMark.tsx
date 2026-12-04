import { useId } from "react";

const STAR = "M12 2C12.8 7.2 16.8 11.2 22 12C16.8 12.8 12.8 16.8 12 22C11.2 16.8 7.2 12.8 2 12C7.2 11.2 11.2 7.2 12 2Z";

/**
 * GFL AI mark: a bright four-point spark with a companion spark, drawn in white so it sits on the
 * gradient tile (see {@link AiTile}). Decorative only: pair it with text or an aria-label.
 */
export function AiMark({ size = 20, className = "", tone = "light" }: { size?: number; className?: string; tone?: "light" | "color" }) {
  const id = useId().replace(/:/g, "");
  return (
    <svg width={size} height={size} viewBox="0 0 28 28" fill="none" aria-hidden="true" focusable="false" className={`shrink-0 ${className}`}>
      <defs>
        <linearGradient id={`${id}-g`} x1="4" y1="26" x2="24" y2="2" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor={tone === "color" ? "#ff8a3d" : "#ffe3cc"} />
          <stop offset="1" stopColor={tone === "color" ? "#a855f7" : "#ffffff"} />
        </linearGradient>
        <filter id={`${id}-b`} x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="1.6" />
        </filter>
      </defs>
      {tone === "light" && (
        <g transform="translate(0.2 4.4) scale(0.9)" filter={`url(#${id}-b)`} opacity="0.7">
          <path d={STAR} fill="#fff" />
        </g>
      )}
      <g transform="translate(0.2 4.4) scale(0.9)">
        <path d={STAR} fill={`url(#${id}-g)`} />
      </g>
      <g transform="translate(17.6 0.2) scale(0.42)">
        <path d={STAR} fill={tone === "color" ? `url(#${id}-g)` : "#fff"} />
      </g>
      <circle cx="4.2" cy="4.6" r="1.1" fill={tone === "color" ? `url(#${id}-g)` : "#fff"} opacity="0.85" />
    </svg>
  );
}

/** Gradient glass tile that carries the mark (chat header, navigation, command palette). */
export function AiTile({ size = 36, className = "" }: { size?: number; className?: string }) {
  return (
    <span className={`gfl-ai-tile ${className}`} style={{ width: size, height: size }}>
      <AiMark size={Math.round(size * 0.64)} />
    </span>
  );
}
