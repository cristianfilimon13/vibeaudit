const LANG_COLORS: Record<string, string> = {
  TypeScript: "#3178C6",
  TS: "#3178C6",
  JavaScript: "#F0DB4F",
  JS: "#F0DB4F",
  Swift: "#F05138",
  Kotlin: "#7F52FF",
  Go: "#00ADD8",
  Rust: "#DEA584",
  Python: "#3776AB",
};

export function LangDot({ language }: { language: string }) {
  const color = LANG_COLORS[language] ?? "#CFC9C0";
  return (
    <span
      className="inline-block h-2 w-2 flex-shrink-0 rounded-full align-middle"
      style={{ background: color }}
      aria-hidden="true"
    />
  );
}
