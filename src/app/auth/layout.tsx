import { LogoMark } from "@/components/redesign/chrome/logo-mark";

export default function AuthLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-muted/50">
      <div className="w-full max-w-md px-4">
        {/* Decorative: the card title of each page names the product. On the
            dark background the graphite bars swap to light ink to stay visible. */}
        <LogoMark className="mx-auto mb-6 h-12 w-12 dark:[--ink-700:var(--ink-300)] dark:[--ink-900:var(--ink-100)]" />
        {children}
      </div>
    </main>
  );
}
