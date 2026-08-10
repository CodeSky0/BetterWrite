import type { ReactNode } from 'react';

export default function ParentLayout({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-screen bg-paper">
      <header className="h-16 border-b border-border bg-neutral-2 flex items-center justify-between px-4 lg:px-8">
        <span className="text-title-20 font-serif font-medium text-neutral-10">
          BetterWrite 家长端
        </span>
      </header>
      <main className="max-w-5xl mx-auto p-4 lg:p-8">{children}</main>
    </div>
  );
}
