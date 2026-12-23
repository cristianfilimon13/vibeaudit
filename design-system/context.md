# Design System Context

## Stack
- Framework: Next.js 16 App Router, TypeScript strict
- Styling: Tailwind CSS v4 + shadcn/ui (radix-mira) + Radix UI
- Icons: lucide-react
- Dark mode: `.dark` class on `<html>`

## Dev server
dev_command: npm run dev
port: 3135
url: http://localhost:3135

## Design tokens
> Source of truth: `src/app/globals.css`

### Ink scale (warm graphite — text & surfaces)
```
--ink-1000: #0B0A09   --ink-900: #171513   --ink-800: #252220
--ink-700:  #3A3733   --ink-600: #5A5550   --ink-500: #807A73
--ink-400:  #A8A29A   --ink-300: #CFC9C0   --ink-200: #E8E3DA
--ink-100:  #F2EEE6   --ink-50:  #F8F5EF   --ink-0:   #FBFAF6
```

### Amber scale (brand accent)
```
--amber-700: #7A4A0A   --amber-600: #A86915   --amber-500: #D08A1F
--amber-400: #E5A23A   --amber-300: #F2BC65   --amber-200: #F7D49A
--amber-100: #FCEAC7   --amber-50:  #FDF5E6
```

### Grade scale (A→F)
```
--grade-a: #3F8F5C   --grade-b: #7BAE3A   --grade-c: #D4A526
--grade-d: #D87029   --grade-f: #C0382B
```

### Severity (finding pills)
```
--severity-info:     #5A8FAE   --severity-low:    #3F8F5C
--severity-medium:   #D4A526   --severity-high:   #D87029
--severity-critical: #C0382B
(+ -alpha variants at 12% opacity for pill backgrounds)
```

### Spacing (4px base)
```
--sp-1: 4px  --sp-2: 8px   --sp-3: 12px  --sp-4: 16px  --sp-5: 20px
--sp-6: 24px --sp-8: 32px  --sp-10: 40px --sp-12: 48px --sp-16: 64px
--sp-20: 80px --sp-24: 96px
```

### Radius
```
--r-sm / --r-severity: 4px    --r-md / --r-button: 6px
--r-input: 7px                --r-card: 8px
--r-lg / --r-card-md: 10px    --r-xl / --r-card-lg: 12px
--r-2xl / --r-hero: 16px      --r-full / --r-pill: 999px
```

### Elevation
```
--e-1: 0 1px 2px rgba(0,0,0,.2)
--e-2 / --e-hero-card: 0 18px 50px rgba(11,10,9,.16)
dark: rgba(0,0,0,.45)
```

### Motion
```
--dur-fast: 120ms   --dur-standard: 220ms   --dur-deliberate: 480ms
--ease-out: cubic-bezier(.4,0,.2,1)
--ease-pop: cubic-bezier(.2,.7,.3,1)
--ease-grade: cubic-bezier(.16,1,.3,1)
```

## Key files & surfaces
- `src/app/globals.css` — design tokens & global styles
- `src/app/layout.tsx` — root layout, font wiring
- `src/app/(dashboard)/` — protected routes (auth required, per-user scoped)
- `src/app/auth/` — sign-in and register pages (public)
- `src/app/help/` — in-app help pages (auth required)
- `src/components/ui/` — shadcn/ui primitives (don't edit directly — extend)
- `src/components/` — project-specific components

## Component location rules
- Prefer editing existing components before creating new ones
- New reusable components → `src/components/`
- shadcn/ui primitives in `src/components/ui/` — extend, don't modify in place
- Inline JSX in page files only for truly one-off, non-reusable markup
