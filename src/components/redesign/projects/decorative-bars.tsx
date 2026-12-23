export function DecorativeBars() {
  const heights = [38, 58, 78, 116, 86, 68, 48, 34];
  return (
    <svg viewBox="0 0 220 140" className="h-28 w-44" aria-hidden="true">
      {heights.map((height, index) => (
        <rect
          key={index}
          x={18 + index * 24}
          y={128 - height}
          width="12"
          height={height}
          rx="6"
          fill={index === 3 ? "var(--amber-500)" : "var(--ink-800)"}
        />
      ))}
    </svg>
  );
}
