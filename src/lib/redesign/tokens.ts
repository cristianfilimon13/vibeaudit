export const ink = {
  1000: "#0B0A09",
  900: "#171513",
  800: "#252220",
  700: "#3A3733",
  600: "#5A5550",
  500: "#807A73",
  400: "#A8A29A",
  300: "#CFC9C0",
  200: "#E8E3DA",
  100: "#F2EEE6",
  50: "#F8F5EF",
  0: "#FBFAF6",
} as const;

export const amber = {
  700: "#7A4A0A",
  600: "#A86915",
  500: "#D08A1F",
  400: "#E5A23A",
  300: "#F2BC65",
  200: "#F7D49A",
  100: "#FCEAC7",
  50: "#FDF5E6",
} as const;

export const gradeColors = {
  A: "#3F8F5C",
  B: "#7BAE3A",
  C: "#D4A526",
  D: "#D87029",
  E: "#C0382B",
  F: "#C0382B",
} as const;

export const severityColors = {
  info: "#5A8FAE",
  low: "#3F8F5C",
  medium: "#D4A526",
  high: "#D87029",
  critical: "#C0382B",
} as const;

export const severityAlphaColors = {
  info: "rgb(90 143 174 / 12%)",
  low: "rgb(63 143 92 / 12%)",
  medium: "rgb(212 165 38 / 12%)",
  high: "rgb(216 112 41 / 12%)",
  critical: "rgb(192 56 43 / 12%)",
} as const;

export const radii = {
  pill: 999,
  severity: 4,
  button: 6,
  input: 7,
  card: 8,
  cardMd: 10,
  cardLg: 12,
  hero: 16,
} as const;

export const shadows = {
  toggleThumb: "0 1px 2px rgba(0,0,0,.2)",
  heroCard: "0 18px 50px rgba(11,10,9,.16)",
} as const;

export type Grade = keyof typeof gradeColors;
export type Severity = keyof typeof severityColors;
